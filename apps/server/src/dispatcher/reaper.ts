import { getStage, streamId } from '@aom/shared';
import { sweepIdempotency } from '../api-keys/idempotency.ts';
import { loadWorkflowById } from '../catalogue/loader.ts';
import { endCeoShift } from '../ceo/shift.ts';
import { endBaTaskShift } from '../commands/ba-tasks.ts';
import { SYSTEM_ACTOR, userScope } from '../commands/common.ts';
import { endDevopsShift } from '../commands/devops.ts';
import { endQuestionShift } from '../commands/escalation.ts';
import { sweepRepoMoves } from '../commands/local-repo.ts';
import { expirePackRequests } from '../commands/pack-hire.ts';
import { releaseClaimEvents } from '../commands/shifts.ts';
import { expireWorkstationHolds } from '../commands/workstation-holds.ts';
import type { Ctx } from '../context.ts';
import { rows } from '../db/sql.ts';
import { withAppendTx } from '../db/tx.ts';
import { endReleasePrepShift } from '../release/docs-prep-tasks.ts';
import { pruneRunnerInbox } from '../runner-gateway/inbox-prune.ts';
import { pruneRelayRequests } from '../webhook-relay/hub.ts';

const ACCEPT_TIMEOUT_MS = 30_000;
const STALE_HEARTBEAT_MS = 45_000;
const OVERRUN_SLACK_MS = 10 * 60_000;

/**
 * Periodic housekeeping (docs/ARCHITECTURE.md section 8.3): shifts the runner never accepted (30 s), expired
 * leases (1 h), stale presence (45 s) and shifts that overran their maximum duration.
 */
export class Reaper {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> = Promise.resolve();
  private lastInboxPrune = 0;
  private intervalMs = 10_000;
  /** When the timer last fired (ctx.clock ms): the next tick measures how late it fires. 0 before the first tick. */
  private tickAt = 0;

  constructor(private readonly ctx: Ctx) {}

  start(intervalMs = 10_000): void {
    this.intervalMs = intervalMs;
    this.tickAt = this.ctx.clock.now().getTime();
    this.timer = setInterval(() => {
      this.tick().catch((err) => this.ctx.log.error({ err }, 'reaper failed'));
    }, intervalMs);
    this.timer.unref();
  }

  /**
   * One timer run. It measures how late the timer fired (actual minus scheduled time): a run at least one whole interval
   * late means this server's own event loop was blocked, so the stale-presence check reads the runner frames that waited.
   */
  tick(): Promise<void> {
    const now = this.ctx.clock.now().getTime();
    const lateMs = this.tickAt ? now - (this.tickAt + this.intervalMs) : 0;
    this.tickAt = now;
    return this.run({ lateMs });
  }

  run(opts: { lateMs?: number } = {}): Promise<void> {
    const next = this.running.then(async () => {
      await this.markStalePresence(opts.lateMs ?? 0);
      await this.releaseUnaccepted();
      await this.releaseExpiredLeases();
      await this.stopOverrunShifts();
      await sweepRepoMoves(this.ctx).catch((err) => this.ctx.log.error({ err }, 'repo move sweep failed'));
      // a direct chat whose workstation did not come back in time for its one retry is not answered
      await this.ctx.services.chat
        .expireRetries()
        .catch((err) => this.ctx.log.error({ err }, 'chat retry sweep failed'));
      await expirePackRequests(this.ctx).catch((err) =>
        this.ctx.log.error({ err }, 'could not expire stale pack requests'),
      );
      // Housekeeping once an hour: the runner inbox keeps 7 days of idempotency records.
      const t = this.ctx.clock.now().getTime();
      if (t - this.lastInboxPrune > 3_600_000) {
        this.lastInboxPrune = t;
        await pruneRunnerInbox(this.ctx).catch((err) =>
          this.ctx.log.error({ err }, 'runner inbox prune failed'),
        );
        await sweepIdempotency(this.ctx).catch((err) =>
          this.ctx.log.error({ err }, 'idempotency sweep failed'),
        );
        await pruneRelayRequests(this.ctx).catch((err) =>
          this.ctx.log.error({ err }, 'relay requests prune failed'),
        );
        await expireWorkstationHolds(this.ctx).catch((err) =>
          this.ctx.log.error({ err }, 'workstation holds expiry failed'),
        );
      }
    });
    this.running = next.catch(() => {});
    return next;
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await this.running.catch(() => {});
  }

  private async markStalePresence(lateMs = 0): Promise<void> {
    const { ctx } = this;
    if (lateMs >= this.intervalMs) {
      // A whole interval late means this server's own loop was blocked. Decide one turn of the loop later, so the frames
      // already queued on the runner sockets are read first (each one refreshes `aliveAt` the moment it is read). Once
      // per check, never repeated.
      ctx.log.warn(
        { lateMs },
        'the reaper ran late (server event loop blocked); reading runner frames first',
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    const cutoff = ctx.clock.now().getTime() - STALE_HEARTBEAT_MS;
    const stale = await rows(
      ctx.pool,
      `SELECT id, user_id FROM workstations WHERE connected AND status='active' AND (last_seen_at IS NULL OR last_seen_at < $1)`,
      [new Date(cutoff)],
    );
    for (const w of stale) {
      // A sign of life in memory (a frame or a pong read within the limit) keeps the runner: its `last_seen_at` write may
      // simply not have landed yet, and a pong-only runner refreshes the column only every 20 s.
      const conn = ctx.services.runners.get(w.id);
      if (conn && conn.socket.readyState === 1 && (conn.aliveAt ?? 0) >= cutoff) continue;
      ctx.services.runners.close(w.id, 4408, 'heartbeat timeout');
      await ctx.store.append([
        {
          streamId: streamId.workstation(w.id),
          event: { type: 'WorkstationDisconnected', payload: { workstationId: w.id } },
          actor: SYSTEM_ACTOR,
          scope: userScope(w.user_id),
        },
      ]);
    }
  }

  /** `shift.accepted` not received within 30 s of the claim: ClaimReleased(runner_rejected). */
  private async releaseUnaccepted(): Promise<void> {
    const { ctx } = this;
    const cutoff = new Date(ctx.clock.now().getTime() - ACCEPT_TIMEOUT_MS);
    const pending = await rows(
      ctx.pool,
      `SELECT id FROM shifts WHERE status='starting' AND accepted_at IS NULL AND started_at < $1`,
      [cutoff],
    );
    for (const s of pending) {
      await withAppendTx(ctx.pool, async (tx) => {
        const shift = (
          await tx.query(`SELECT * FROM shifts WHERE id=$1 AND status='starting' AND accepted_at IS NULL`, [
            s.id,
          ])
        ).rows[0];
        if (!shift) return;
        if (shift.kind === 'devops') {
          ctx.services.dispatcher.cooldown.set(shift.agent_id, ctx.clock.now().getTime() + 30_000);
          await ctx.store.append(
            await endDevopsShift(tx, shift, 'rejected', {
              finalText: 'The Guildwise app did not accept the DevOps shift within 30 seconds.',
            }),
            { tx },
          );
          return;
        }
        if (shift.kind === 'question') {
          ctx.services.dispatcher.cooldown.set(shift.agent_id, ctx.clock.now().getTime() + 30_000);
          await ctx.store.append(endQuestionShift(shift, 'rejected'), { tx });
          return;
        }
        if (shift.kind === 'ba_task') {
          ctx.services.dispatcher.cooldown.set(shift.agent_id, ctx.clock.now().getTime() + 30_000);
          await ctx.store.append(await endBaTaskShift(tx, shift, 'rejected'), { tx });
          return;
        }
        if (shift.kind === 'release_prep') {
          ctx.services.dispatcher.cooldown.set(shift.agent_id, ctx.clock.now().getTime() + 30_000);
          await endReleasePrepShift(ctx, tx, shift, 'rejected', {
            rejection: {
              reason: 'not_accepted',
              detail: 'the Guildwise app did not accept the shift within 30 seconds',
            },
          });
          return;
        }
        if (shift.kind === 'ceo') {
          ctx.services.dispatcher.cooldown.set(shift.agent_id, ctx.clock.now().getTime() + 30_000);
          ctx.log.warn({ shiftId: shift.id }, 'the runner did not accept the CEO shift within 30 seconds');
          await ctx.store.append(
            await endCeoShift(tx, shift, 'rejected', {
              error: 'the Guildwise app did not accept the shift within 30 seconds',
              at: ctx.clock.now(),
            }),
            { tx },
          );
          return;
        }
        const card = shift.card_id
          ? (await tx.query('SELECT * FROM cards WHERE id=$1 FOR UPDATE', [shift.card_id])).rows[0]
          : undefined;
        if (card && card.claim_shift_id === shift.id) {
          const agent = shift.agent_id;
          ctx.services.dispatcher.cooldown.set(agent, ctx.clock.now().getTime() + 30_000);
          await ctx.store.append(
            await releaseClaimEvents(
              tx,
              card,
              'runner_rejected',
              'The Guildwise app did not accept the shift within 30 seconds; the card is back in the queue.',
              'rejected',
            ),
            { tx },
          );
        }
      });
    }
  }

  private async releaseExpiredLeases(): Promise<void> {
    const { ctx } = this;
    const expired = await rows(
      ctx.pool,
      'SELECT id FROM cards WHERE claim_id IS NOT NULL AND lease_expires_at < $1',
      [ctx.clock.now()],
    );
    for (const c of expired) {
      await withAppendTx(ctx.pool, async (tx) => {
        const card = (
          await tx.query(
            'SELECT * FROM cards WHERE id=$1 AND claim_id IS NOT NULL AND lease_expires_at < $2 FOR UPDATE SKIP LOCKED',
            [c.id, ctx.clock.now()],
          )
        ).rows[0];
        if (!card) return;
        await ctx.store.append(
          await releaseClaimEvents(
            tx,
            card,
            'lease_expired',
            'Released after the computer was offline for 1h; the last handoff is attached.',
            'lost',
          ),
          { tx },
        );
      });
    }
  }

  /** Server-side maximum: claimed_at + stage.maxShiftMinutes + 10 min -> `shift.stop{timeout}`. */
  private async stopOverrunShifts(): Promise<void> {
    const { ctx } = this;
    const claimed = await rows(
      ctx.pool,
      `SELECT id, workflow_version_id, stage, claimed_at, claim_shift_id, claim_workstation_id FROM cards WHERE claim_id IS NOT NULL`,
    );
    const now = ctx.clock.now().getTime();
    for (const c of claimed) {
      const wf = await loadWorkflowById(ctx.pool, c.workflow_version_id);
      const stage = wf ? getStage(wf.definition, c.stage) : undefined;
      const max = (stage?.maxShiftMinutes ?? 60) * 60_000 + OVERRUN_SLACK_MS;
      if (c.claimed_at && now > new Date(c.claimed_at).getTime() + max) {
        ctx.services.gateway.stopShift(c.claim_workstation_id, c.claim_shift_id, 'timeout');
      }
    }
  }
}
