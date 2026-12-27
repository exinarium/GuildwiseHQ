import { randomUUID } from 'node:crypto';
import {
  makeEnvelope,
  RUNNER_LEAVE_PATH,
  RUNNER_SUBPROTOCOL,
  UNPAIRED_CLOSE_REASON,
  WS_CLOSE,
} from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { setSecuritySetting } from '../src/auth/security-settings.ts';
import { enqueueRunnerCommand } from '../src/runner-gateway/commands-queue.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { FakeRunner } from './helpers/fake-runner.ts';
import { proofFor, releaseDirWith, TEST_PUBKEY } from './helpers/signed-release.ts';
import { createWorld, markOnline, ok, type World } from './helpers/world.ts';

/**
 * Uninstall leaves Guildwise: the one-shot leave socket. A signed runner's `workstation.leave` unlinks its own workstation
 * like an Unpair (by `uninstall`); the socket never gets work; every refusal unlinks nothing, with "Only signed runners"
 * on and off.
 */
afterAll(closeAdminPool);

const env = () => ({
  AOM_RUNNER_RELEASE_PUBKEY: TEST_PUBKEY,
  AOM_RUNNER_RELEASE_DIR: releaseDirWith(),
  AOM_FIRST_RUN_HIRE_CAP: 'false',
});
const VERSION = '1.10.0';

interface LeaveRun {
  frames: Array<Record<string, unknown>>;
  closed: { code: number; reason: string };
}

/** Opens the leave socket, sends `messages` in order and collects every frame until the server closes it. */
function leave(
  w: World,
  token: string | null,
  messages: Array<{ type: string; payload?: Record<string, unknown> } | string>,
  during?: () => Promise<void>,
): Promise<LeaveRun> {
  const url = `${w.baseUrl.replace(/^http/, 'ws')}${RUNNER_LEAVE_PATH}`;
  const ws = new WebSocket(
    url,
    [RUNNER_SUBPROTOCOL],
    token ? { headers: { Authorization: `Bearer ${token}` } } : {},
  );
  const frames: Array<Record<string, unknown>> = [];
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('leave socket never closed')), 10_000);
    ws.on('message', (d) => frames.push(JSON.parse(d.toString())));
    ws.on('error', () => undefined);
    ws.on('close', (code, reason) => {
      clearTimeout(timer);
      resolve({ frames, closed: { code, reason: reason.toString() } });
    });
    ws.on('open', async () => {
      for (const [i, m] of messages.entries()) {
        ws.send(typeof m === 'string' ? m : JSON.stringify(makeEnvelope(m.type, m.payload ?? {})));
        if (i === 0 && during) await during();
      }
    });
  });
}

const leaveHello = (extra: Record<string, unknown> = {}) => ({
  type: 'hello',
  payload: {
    runnerVersion: VERSION,
    protocol: 1,
    platform: 'linux',
    hostname: 'host',
    runtimes: [],
    repos: [],
    vaults: [],
    activeShifts: [],
    outboxPending: 0,
    purpose: 'leave',
    release: proofFor(VERSION),
    ...extra,
  },
});
const LEAVE = { type: 'workstation.leave' };

async function pairSigned(w: World, name: string) {
  const { code } = await ok<{ code: string }>(
    w.t.req('POST', '/api/workstations/pairing-codes', { cookie: w.owner.cookie }),
    201,
  );
  const r = await ok<{ workstationId: string; runnerToken: string }>(
    w.t.req('POST', '/api/runner/pair', {
      body: {
        code,
        name,
        platform: 'linux',
        hostname: `host-${name}`,
        runnerVersion: VERSION,
        release: proofFor(VERSION),
      },
    }),
  );
  await markOnline(w.t, r.workstationId);
  return r;
}

const status = async (id: string) =>
  (await q('SELECT status FROM workstations WHERE id=$1', [id]))[0]!.status;
const unlinkedEvents = (id: string) =>
  q(`SELECT payload, actor_kind, actor_id FROM events WHERE type='WorkstationUnlinked' AND stream_id=$1`, [
    `workstation-${id}`,
  ]);

describe.each([false, true])('the leave socket (Only signed runners: %s)', (requireSigned) => {
  let w: World;
  let orgId: string;
  let n = 0;
  beforeAll(async () => {
    w = await createWorld({ env: env() });
    orgId = (await q('SELECT org_id FROM projects WHERE id=$1', [w.projectId]))[0]!.org_id;
    if (requireSigned) {
      const admin = await w.t.superAdminSession();
      await setSecuritySetting(w.t.app.ctx, { id: admin.id }, 'requireSignedRunners', true, {
        confirmUnlink: true,
      });
    }
  });
  afterAll(async () => {
    await w.t.close();
  });

  /** A signed workstation with a builder that holds a claimed card and an open shift, and a pending command. */
  async function busyStation() {
    const box = await pairSigned(w, `box${++n}`);
    const agent = await w.hire(`Leaver${n}`, 'builder', 'junior', { workstationId: box.workstationId });
    const card = await w.card();
    const claimId = randomUUID();
    await q(
      `UPDATE cards SET claim_id=$2, claimed_by_agent_id=$3, claim_workstation_id=$4, claim_shift_id=gen_random_uuid(),
              claimed_at=now(), lease_expires_at=now() + interval '1 hour', status='claimed' WHERE id=$1`,
      [card.id, claimId, agent.id, box.workstationId],
    );
    const shiftId = randomUUID();
    await q(
      `INSERT INTO shifts (id, org_id, agent_id, workstation_id, kind, status, runtime, model, started_at)
       VALUES ($1,$2,$3,$4,'chat','running','mock','mock',now())`,
      [shiftId, orgId, agent.id, box.workstationId],
    );
    const commandId = await enqueueRunnerCommand(w.t.app.ctx.pool, box.workstationId, 'shifts.limit', {
      shiftLimit: null,
      maxConcurrentShifts: 1,
    });
    return { ...box, agent, card, claimId, shiftId, commandId };
  }

  it('AC1/AC6: a signed leave unlinks the workstation by uninstall: claims released, shifts lost, token refused', async () => {
    const s = await busyStation();
    const r = await leave(w, s.runnerToken, [leaveHello(), LEAVE]);
    expect(r.frames).toHaveLength(1);
    expect(r.frames[0]).toMatchObject({ type: 'workstation.left', ok: true });
    expect(r.frames[0]!.alreadyUnlinked).toBeUndefined();
    expect(r.closed.code).toBe(1000);

    expect(await status(s.workstationId)).toBe('unlinked');
    const ev = await unlinkedEvents(s.workstationId);
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({
      payload: { workstationId: s.workstationId, by: 'uninstall' },
      actor_kind: 'runner',
      actor_id: s.workstationId,
    });
    const released = await q(
      `SELECT payload FROM events WHERE type='ClaimReleased' AND payload->>'claimId'=$1`,
      [s.claimId],
    );
    expect(released).toHaveLength(1);
    expect(released[0]!.payload.reason).toBe('workstation_unlinked');
    expect((await q('SELECT claim_id FROM cards WHERE id=$1', [s.card.id]))[0]!.claim_id).toBeNull();
    const ended = await q(`SELECT payload FROM events WHERE type='ShiftEnded' AND stream_id=$1`, [
      `shift-${s.shiftId}`,
    ]);
    expect(ended[0]!.payload.outcome).toBe('lost');
    expect((await q('SELECT status FROM runner_commands WHERE id=$1', [s.commandId]))[0]!.status).toBe(
      'failed',
    );

    // the token no longer works on the runner socket
    const again = await FakeRunner.connect(w.baseUrl, s.runnerToken);
    expect(await again.waitClosed()).toEqual({ code: WS_CLOSE.forbidden, reason: UNPAIRED_CLOSE_REASON });
    // nor on the leave socket: the runner reads this as "already unlinked"
    const twice = await leave(w, s.runnerToken, [leaveHello(), LEAVE]);
    expect(twice.frames).toHaveLength(0);
    expect(twice.closed).toEqual({ code: WS_CLOSE.forbidden, reason: UNPAIRED_CLOSE_REASON });
    expect(await unlinkedEvents(s.workstationId)).toHaveLength(1);
  });

  it('AC2: the leave socket never gets work, is never registered and does not supersede a live runner', async () => {
    const s = await busyStation();
    const live = await FakeRunner.connect(w.baseUrl, s.runnerToken);
    live.hello({ runnerVersion: VERSION, release: proofFor(VERSION) });
    await live.waitFor('welcome');
    const liveConn = w.t.app.ctx.services.runners.get(s.workstationId);
    expect(liveConn).toBeTruthy();
    const connectedBefore = (
      await q(`SELECT count(*)::int AS n FROM events WHERE type='WorkstationConnected' AND stream_id=$1`, [
        `workstation-${s.workstationId}`,
      ])
    )[0]!.n;

    const r = await leave(w, s.runnerToken, [leaveHello(), LEAVE], async () => {
      // between the hello and the leave: work for this workstation goes out
      await enqueueRunnerCommand(w.t.app.ctx.pool, s.workstationId, 'shifts.limit', {
        shiftLimit: null,
        maxConcurrentShifts: 2,
      });
      await w.t.app.ctx.services.gateway.deliverPending(s.workstationId);
      w.t.app.ctx.services.dispatcher.cooldown.clear();
      await w.t.app.ctx.services.dispatcher.run();
      // the live runner is still the registered one: the leave socket did not take its place
      expect(w.t.app.ctx.services.runners.get(s.workstationId)).toBe(liveConn);
    });
    expect(r.frames.map((f) => f.type)).toEqual(['workstation.left']);
    expect(r.frames[0]).toMatchObject({ ok: true });
    // the live runner is closed by the unlink (4403 unpaired), never superseded (4409)
    expect(await live.waitClosed()).toEqual({ code: WS_CLOSE.forbidden, reason: UNPAIRED_CLOSE_REASON });
    const connectedAfter = (
      await q(`SELECT count(*)::int AS n FROM events WHERE type='WorkstationConnected' AND stream_id=$1`, [
        `workstation-${s.workstationId}`,
      ])
    )[0]!.n;
    expect(connectedAfter).toBe(connectedBefore);
  });

  it('AC2: a leave hello on the runner socket is closed and changes nothing', async () => {
    const s = await busyStation();
    const before = (await q('SELECT release_signed FROM workstations WHERE id=$1', [s.workstationId]))[0]!;
    const r = await FakeRunner.connect(w.baseUrl, s.runnerToken);
    r.send('hello', leaveHello().payload);
    expect(await r.waitClosed()).toEqual({
      code: WS_CLOSE.forbidden,
      reason: 'leave hello on the runner socket',
    });
    expect(r.received).toHaveLength(0);
    expect(await status(s.workstationId)).toBe('active');
    expect((await q('SELECT release_signed FROM workstations WHERE id=$1', [s.workstationId]))[0]).toEqual(
      before,
    );
  });

  const tampered = () => {
    const p = proofFor(VERSION);
    return { manifest: p.manifest.replace('"version"', ' "version"'), minisig: p.minisig };
  };
  it.each([
    ['an unsigned hello', [leaveHello({ release: undefined }), LEAVE], 'not_signed'],
    ['a bad signature', [leaveHello({ release: tampered() }), LEAVE], 'not_signed'],
    ['a proof of another version', [leaveHello({ runnerVersion: '1.10.1' }), LEAVE], 'not_signed'],
    ['a leave before the hello', [LEAVE, leaveHello()], 'hello_first'],
    ['a hello without the leave purpose', [leaveHello({ purpose: undefined }), LEAVE], 'not_leave_hello'],
    ['a frame that is not JSON', ['nope', LEAVE], 'not_leave_hello'],
  ] as const)('AC5: %s is refused and unlinks nothing', async (_name, messages, reason) => {
    const s = await busyStation();
    const before = (
      await q('SELECT release_signed, release_key_id FROM workstations WHERE id=$1', [s.workstationId])
    )[0];
    const r = await leave(w, s.runnerToken, messages as never);
    expect(r.frames).toHaveLength(1);
    expect(r.frames[0]).toMatchObject({ type: 'workstation.left', ok: false, reason });
    expect(r.closed.code).toBe(WS_CLOSE.forbidden);
    expect(await status(s.workstationId)).toBe('active');
    expect(await unlinkedEvents(s.workstationId)).toHaveLength(0);
    // read-only: no release write, no sweep
    expect(
      (await q('SELECT release_signed, release_key_id FROM workstations WHERE id=$1', [s.workstationId]))[0],
    ).toEqual(before);
    expect((await q('SELECT claim_id FROM cards WHERE id=$1', [s.card.id]))[0]!.claim_id).toBe(s.claimId);
  });

  it('AC5: a token only unlinks its own workstation; an unknown or missing token unlinks nothing', async () => {
    const a = await busyStation();
    const b = await busyStation();
    const r = await leave(w, b.runnerToken, [leaveHello(), LEAVE]);
    expect(r.frames[0]).toMatchObject({ ok: true });
    expect(await status(b.workstationId)).toBe('unlinked');
    expect(await status(a.workstationId)).toBe('active');

    const unknown = await leave(w, 'aomr_not-a-real-token', [leaveHello(), LEAVE]);
    expect(unknown.frames).toHaveLength(0);
    expect([WS_CLOSE.unauthorized, 4403]).toContain(unknown.closed.code);
    const none = await leave(w, null, [leaveHello(), LEAVE]);
    expect(none.frames).toHaveLength(0);
    expect(none.closed.code).toBe(WS_CLOSE.unauthorized);
    expect(await status(a.workstationId)).toBe('active');
  });

  it('AC6/AC7: the reason is listed with the removed workstation and its agents can be handed over like after Unpair', async () => {
    const s = await busyStation();
    const target = await pairSigned(w, `target${++n}`);
    const r = await leave(w, s.runnerToken, [leaveHello(), LEAVE]);
    expect(r.frames[0]).toMatchObject({ ok: true });
    const headers = { 'x-aom-org': orgId };
    const homes = await w.t.req('GET', '/api/agents/workstations', { cookie: w.owner.cookie, headers });
    expect(homes.status).toBe(200);
    const home = homes.body.workstations.find((h: { id: string }) => h.id === s.workstationId);
    expect(home).toMatchObject({ status: 'unlinked', unlinkedBy: 'uninstall' });
    const active = homes.body.workstations.find((h: { id: string }) => h.id === target.workstationId);
    if (active) expect(active.unlinkedBy ?? null).toBeNull();

    const moved = await w.t.req('POST', `/api/workstations/${s.workstationId}/retire`, {
      cookie: w.owner.cookie,
      headers,
      body: { handover: 'move', targetWorkstationId: target.workstationId },
    });
    expect(moved.status).toBe(200);
    expect(moved.body).toMatchObject({ unlinked: false, handover: 'move' });
    const row = (await q('SELECT workstation_id, status FROM agents WHERE id=$1', [s.agent.id]))[0]!;
    expect(row).toEqual({ workstation_id: target.workstationId, status: 'active' });
  });
});
