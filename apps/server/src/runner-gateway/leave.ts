import { type LeaveRefusal, LeaveRunnerToServerSchema, makeEnvelope, WS_CLOSE } from '@aom/shared';
import type { WebSocket } from 'ws';
import { runnerActor } from '../commands/common.ts';
import { unlinkWorkstationIn } from '../commands/workstations.ts';
import type { Ctx } from '../context.ts';
import { one } from '../db/sql.ts';
import { withAppendTx } from '../db/tx.ts';
import { checkReleaseProof } from '../installer/release.ts';
import { lookupRunner } from './lookup.ts';

/** A leave socket that says nothing in this time is closed. */
export const LEAVE_IDLE_MS = 30_000;

/**
 * `RUNNER_LEAVE_PATH`: the one-shot socket a runner opens when it is uninstalled. The token says whose workstation it
 * is; the hello must carry `purpose: 'leave'` and a valid signed-release proof, always (with "Only signed runners" on
 * or off), and nothing is written before that. Then `workstation.leave` unlinks the workstation exactly like an Unpair
 * (`unlinkWorkstationIn`, by `uninstall`), the server answers `workstation.left` and closes. The socket is never put in
 * the runner registry and never runs the hello's start-up, so no work can reach it.
 */
export function handleLeaveSocket(ctx: Ctx, socket: WebSocket, authorization: string | undefined): void {
  let workstationId: string | null = null;
  let proven = false;
  let done = false;
  const timer = setTimeout(() => {
    if (!done) finish(WS_CLOSE.forbidden, 'leave timed out');
  }, LEAVE_IDLE_MS);
  timer.unref();

  function finish(code: number, reason: string): void {
    done = true;
    clearTimeout(timer);
    try {
      socket.close(code, reason);
    } catch {
      // already closed
    }
  }
  function reply(payload: { ok: boolean; alreadyUnlinked?: boolean; reason?: LeaveRefusal }): void {
    try {
      if (socket.readyState === 1)
        socket.send(JSON.stringify(makeEnvelope('workstation.left', payload, ctx.clock.now())));
    } catch {
      // the runner went away; the close below is all that is left
    }
  }
  function refuse(reason: LeaveRefusal): void {
    reply({ ok: false, reason });
    finish(WS_CLOSE.forbidden, `leave refused: ${reason}`);
  }

  // Frames are handled strictly in order, after the token lookup.
  let chain: Promise<unknown> = lookupRunner(ctx, authorization).then(
    (found) => {
      if (!found.ok) {
        finish(found.code, found.reason);
        return;
      }
      workstationId = found.ws.id;
    },
    (err) => {
      ctx.log.error({ err }, 'leave socket: token lookup failed');
      finish(1011, 'server error');
    },
  );

  socket.on('message', (data) => {
    chain = chain.then(async () => {
      if (done || !workstationId) return;
      let json: unknown;
      try {
        json = JSON.parse(data.toString());
      } catch {
        refuse('not_leave_hello');
        return;
      }
      const parsed = LeaveRunnerToServerSchema.safeParse(json);
      if (!parsed.success) {
        refuse('not_leave_hello');
        return;
      }
      const m = parsed.data;
      if (m.type === 'hello') {
        if (proven || m.purpose !== 'leave') {
          refuse('not_leave_hello');
          return;
        }
        const ws = await one<{ simulation_org_id: string | null }>(
          ctx.pool,
          'SELECT simulation_org_id FROM workstations WHERE id=$1',
          [workstationId],
        );
        if (ws?.simulation_org_id) {
          refuse('not_a_runner');
          return;
        }
        // Read-only on purpose: no `release_signed` write and no sweep, so a refused leave changes nothing.
        const verdict = checkReleaseProof(ctx.config, m.runnerVersion, m.release);
        if (!verdict.ok) {
          ctx.log.warn(
            { workstationId, reason: verdict.reason },
            'leave refused: not a signed runner release',
          );
          refuse('not_signed');
          return;
        }
        proven = true;
        return;
      }
      // workstation.leave
      if (!proven) {
        refuse('hello_first');
        return;
      }
      const id = workstationId;
      try {
        const already = await withAppendTx(ctx.pool, async (tx) => {
          const ws = await one<{ user_id: string; status: string }>(
            tx,
            'SELECT user_id, status FROM workstations WHERE id=$1 FOR UPDATE',
            [id],
          );
          if (!ws || ws.status !== 'active') return true;
          await unlinkWorkstationIn(ctx, tx, ws.user_id, id, ws.user_id, 'uninstall', runnerActor(id));
          return false;
        });
        ctx.log.info({ workstationId: id, alreadyUnlinked: already }, 'workstation left on uninstall');
        reply(already ? { ok: true, alreadyUnlinked: true } : { ok: true });
        finish(1000, 'left');
      } catch (err) {
        ctx.log.error({ err, workstationId: id }, 'leave failed');
        refuse('server_error');
      }
    });
  });
  socket.on('close', () => {
    done = true;
    clearTimeout(timer);
  });
  socket.on('error', (err) => ctx.log.debug({ err }, 'leave socket error'));
}
