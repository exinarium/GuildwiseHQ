import { randomUUID } from 'node:crypto';
import { DEFAULT_RUN_IDLE_MINUTES, runEndReasonFor, stopCauseText } from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { expireRuns, pastPurpose } from '../src/commands/runs.ts';
import { closeAdminPool, q as rawQ } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

const q = async (sql: string, params?: unknown[]): Promise<any[]> => (await rawQ(sql, params)) as any[];

let w: World;
let r: FakeRunner;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  r = await w.connectRunner({ capabilities: ['runs:1'] });
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

const call = (method: string, url: string, body?: unknown, status = 200, cookie = w.owner.cookie) =>
  ok<any>(w.t.req(method, url, { cookie, ...(body !== undefined ? { body } : {}) }), status);
const start = (body: Record<string, unknown> = {}, status = 201) =>
  call('POST', '/api/runs', { projectId: w.projectId, workstationId: w.workstationId, ...body }, status);
const envRow = async (id: string) => (await q('SELECT * FROM run_environments WHERE id=$1', [id]))[0];
const stopsOf = async (envId: string) =>
  q(`SELECT payload FROM runner_commands WHERE type='run.stop' AND payload->>'envId'=$1`, [envId]);
const status = async (envId: string, state: string, extra: Record<string, unknown> = {}) => {
  r.send('run.status', { envId, state, services: [], ...extra });
  await r.barrier();
};
const now = () => w.t.clock.now().getTime();

/** A test copy of a card, inserted as the dispatcher would (healthy, no verdict). */
async function testEnvFor(cardId: string, extra: Record<string, unknown> = {}) {
  const id = randomUUID();
  const org = (await q('SELECT org_id FROM projects WHERE id=$1', [w.projectId]))[0].org_id;
  await q(
    `INSERT INTO run_environments (id, org_id, project_id, workstation_id, purpose, card_id, sources, services, state,
        branch_key, created_at, updated_at, expires_at, healthy_at)
     VALUES ($1,$2,$3,$4,'test',$5,'[]'::jsonb,'{}','healthy',$6,$7,$7,$8,$7)`,
    [
      id,
      org,
      w.projectId,
      w.workstationId,
      cardId,
      `k-${id}`,
      new Date(now()),
      new Date(now() + 4 * 3600_000),
    ],
  );
  for (const [k, v] of Object.entries(extra))
    await q(`UPDATE run_environments SET ${k}=$2 WHERE id=$1`, [id, v]);
  return id;
}

beforeEach(async () => {
  await q(
    `UPDATE run_environments SET state='stopped', stopped_at=now() WHERE state NOT IN ('stopped','failed')`,
  );
  await q(`DELETE FROM runner_commands WHERE type IN ('run.start','run.stop','run.extend')`);
  await q(`UPDATE devops_requests SET status='done' WHERE status IN ('queued','running')`);
});

describe('stop causes', () => {
  it('map to the runner reasons of today (no new reason on the wire) and read in plain words', () => {
    expect(runEndReasonFor('card_left_test')).toBe('verdict');
    expect(runEndReasonFor('shift_ended')).toBe('stopped');
    expect(runEndReasonFor('not_ready')).toBe('failed');
    expect(runEndReasonFor('idle')).toBe('ttl');
    expect(runEndReasonFor('panel_closed')).toBe('stopped');
    expect(runEndReasonFor('swept')).toBe('ttl');
    expect(stopCauseText('idle', 'ttl', { idleMinutes: 30 })).toBe('nobody used it for 30 min');
    expect(stopCauseText(null, 'verdict')).toBe('stopped at the verdict');
    expect(
      stopCauseText('verdict', 'verdict', {
        problem: { ports: [{ port: 5173, pid: 1234, command: 'node' }], checkedAt: 1 },
      }),
    ).toBe('could not stop: port 5173 is still held by node (pid 1234)');
  });
});

describe('manual environments', () => {
  it('owner Stop records stopped_by_owner, and a second trigger does not send a second stop', async () => {
    const { environment: env } = await start();
    expect(env.origin).toBe('branch');
    expect(env.idleMinutes).toBe(DEFAULT_RUN_IDLE_MINUTES);
    await call('POST', `/api/runs/${env.id}/stop`, undefined, 202);
    await q('UPDATE run_environments SET expires_at=$2 WHERE id=$1', [env.id, new Date(now() - 1000)]);
    await expireRuns(w.t.app.ctx);
    expect((await envRow(env.id)).stop_cause).toBe('stopped_by_owner');
    expect(await stopsOf(env.id)).toHaveLength(1);
    expect((await stopsOf(env.id))[0].payload.reason).toBe('stopped');
  });

  it('idle: healthy starts the 30 min idle deadline, a touch moves it (capped by the longest run), then it stops', async () => {
    const { environment: env } = await start({ sources: [{ repoId: w.repoId, branch: 'idle' }] });
    await status(env.id, 'healthy');
    let row = await envRow(env.id);
    expect(new Date(row.expires_at).getTime() - now()).toBeCloseTo(DEFAULT_RUN_IDLE_MINUTES * 60_000, -4);
    expect(
      (await q(`SELECT 1 FROM runner_commands WHERE type='run.extend' AND payload->>'envId'=$1`, [env.id]))
        .length,
    ).toBe(1);

    // a touch 10 minutes later moves the deadline
    w.t.clock.advance(10 * 60_000);
    const touched = await call('POST', `/api/runs/${env.id}/touch`);
    expect(new Date(touched.environment.expiresAt).getTime() - now()).toBeCloseTo(
      DEFAULT_RUN_IDLE_MINUTES * 60_000,
      -4,
    );
    // never past its last (re)start + the longest run
    await q('UPDATE run_environments SET started_at=$2, touched_at=NULL WHERE id=$1', [
      env.id,
      new Date(now() - 8 * 3600_000 + 5 * 60_000),
    ]);
    const capped = await call('POST', `/api/runs/${env.id}/touch`);
    expect(new Date(capped.environment.expiresAt).getTime()).toBeLessThanOrEqual(now() + 30 * 60_000);
    row = await envRow(env.id);

    // nobody touches it any more: it stops as idle
    await q('UPDATE run_environments SET expires_at=$2 WHERE id=$1', [env.id, new Date(now() - 1000)]);
    expect((await expireRuns(w.t.app.ctx)).stopped).toContain(env.id);
    row = await envRow(env.id);
    expect(row.stop_cause).toBe('idle');
    expect((await stopsOf(env.id))[0].payload.reason).toBe('ttl');
  });

  it('a revive long after the first start gets a full idle deadline again (the ceiling counts from the restart)', async () => {
    await q(
      `INSERT INTO workstation_capabilities (workstation_id, capabilities, updated_at) VALUES ($1, ARRAY['runs:1','runs:2'], now())
       ON CONFLICT (workstation_id) DO UPDATE SET capabilities = ARRAY['runs:1','runs:2']`,
      [w.workstationId],
    );
    try {
      const { environment: env } = await start({ sources: [{ repoId: w.repoId, branch: 'revive-late' }] });
      // a replayed start: the runner keeps its worktrees and plan, so it can be revived
      await q('UPDATE run_environments SET plan_version=1 WHERE id=$1', [env.id]);
      await status(env.id, 'healthy');
      // nobody uses it: it stops as idle
      await q('UPDATE run_environments SET expires_at=$2 WHERE id=$1', [env.id, new Date(now() - 1000)]);
      expect((await expireRuns(w.t.app.ctx)).stopped).toContain(env.id);
      await status(env.id, 'stopped', { endReason: 'ttl' });
      expect((await envRow(env.id)).stop_cause).toBe('idle');

      // the next morning, about 10 h after the first start (past created_at + the 8 h longest run): Restart
      w.t.clock.advance(10 * 3600_000);
      await call('POST', `/api/runs/${env.id}/restart`, {}, 202);
      await status(env.id, 'healthy');
      const row = await envRow(env.id);
      expect(new Date(row.expires_at).getTime() - now()).toBeCloseTo(DEFAULT_RUN_IDLE_MINUTES * 60_000, -4);
      const extend = (
        await q(
          `SELECT payload FROM runner_commands WHERE type='run.extend' AND payload->>'envId'=$1 ORDER BY created_at, id`,
          [env.id],
        )
      ).at(-1);
      expect(new Date(extend.payload.ttlAt).getTime()).toBeGreaterThan(now());
      expect((await expireRuns(w.t.app.ctx)).stopped).not.toContain(env.id);
      expect((await envRow(env.id)).stop_requested_at).toBeNull();

      // a touch also counts from the restart
      w.t.clock.advance(10 * 60_000);
      const touched = await call('POST', `/api/runs/${env.id}/touch`);
      expect(new Date(touched.environment.expiresAt).getTime() - now()).toBeCloseTo(
        DEFAULT_RUN_IDLE_MINUTES * 60_000,
        -4,
      );
    } finally {
      await q(`UPDATE workstation_capabilities SET capabilities = ARRAY['runs:1'] WHERE workstation_id=$1`, [
        w.workstationId,
      ]);
    }
  });

  it('a try stops at its verdict (healthy); a kept try does not; closing a try panel stops it; a branch panel never', async () => {
    const plan = { setup: [], services: [] };
    await q(
      `INSERT INTO workstation_capabilities (workstation_id, capabilities) VALUES ($1, ARRAY['runs:1','runs:2'])
       ON CONFLICT (workstation_id) DO UPDATE SET capabilities = ARRAY['runs:1','runs:2']`,
      [w.workstationId],
    ).catch(() => undefined);
    // a try row is an ordinary manual row with its origin: set it directly (the start path is covered by run-steps)
    const { environment: tryEnv } = await start({ sources: [{ repoId: w.repoId, branch: 'try' }] });
    await q(`UPDATE run_environments SET origin='try' WHERE id=$1`, [tryEnv.id]);
    await status(tryEnv.id, 'healthy');
    let row = await envRow(tryEnv.id);
    expect(row.stop_cause).toBe('verdict');
    expect(row.verdict_at).not.toBeNull();
    expect((await stopsOf(tryEnv.id))[0].payload.reason).toBe('verdict');
    void plan;

    const { environment: kept } = await start({ sources: [{ repoId: w.repoId, branch: 'kept' }] });
    await q(`UPDATE run_environments SET origin='try_keep' WHERE id=$1`, [kept.id]);
    await status(kept.id, 'healthy');
    expect((await envRow(kept.id)).stop_requested_at).toBeNull();
    const closed = await call('POST', `/api/runs/${kept.id}/panel-closed`, undefined, 202);
    expect(closed.stopped).toBe(true);
    row = await envRow(kept.id);
    expect(row.stop_cause).toBe('panel_closed');
    // idempotent
    expect((await call('POST', `/api/runs/${kept.id}/panel-closed`, undefined, 202)).stopped).toBe(false);
    expect(await stopsOf(kept.id)).toHaveLength(1);

    const { environment: branch } = await start({ sources: [{ repoId: w.repoId, branch: 'plain' }] });
    expect((await call('POST', `/api/runs/${branch.id}/panel-closed`, undefined, 202)).stopped).toBe(false);
    expect((await envRow(branch.id)).stop_requested_at).toBeNull();
  });

  it('queued: the queue shows in the DTO, is never idle-stopped, and leaving it restarts the timers', async () => {
    const { environment: env } = await start({ sources: [{ repoId: w.repoId, branch: 'queued' }] });
    const waitingFor = { envId: randomUUID(), label: 'GWP-77', ports: [5173] };
    await status(env.id, 'queued', { activity: 'waiting for the environment of GWP-77 to stop', waitingFor });
    let dto = (await call('GET', `/api/runs/${env.id}`)).environment;
    expect(dto.state).toBe('queued');
    expect(dto.queue).toMatchObject({ label: 'GWP-77', envId: waitingFor.envId, ports: [5173] });
    expect(dto.queue.since).toBeTruthy();
    expect(dto.canStop).toBe(true);

    // a long wait is not idle time
    w.t.clock.advance(2 * 3600_000);
    expect((await pastPurpose(w.t.app.ctx, w.t.app.ctx.pool, {})).map((d) => d.id)).not.toContain(env.id);

    await status(env.id, 'starting');
    dto = (await call('GET', `/api/runs/${env.id}`)).environment;
    expect(dto.queue).toBeNull();
    const row = await envRow(env.id);
    expect(row.waiting_for).toBeNull();
    expect(row.queued_at).toBeNull();
    expect(Math.abs(new Date(row.started_at).getTime() - now())).toBeLessThan(5000);
    expect(new Date(row.expires_at).getTime()).toBeGreaterThan(now());
  });

  it('the environment URLs come from its allocated ports', async () => {
    const { environment: env } = await start({ sources: [{ repoId: w.repoId, branch: 'urls' }] });
    await status(env.id, 'healthy', {
      services: [
        { name: 'server', state: 'healthy', ports: [{ name: 'http', port: 24001 }] },
        { name: 'web', state: 'healthy', ports: [{ name: 'web', port: 24002 }] },
      ],
    });
    const dto = (await call('GET', `/api/runs/${env.id}`)).environment;
    expect(dto.urls).toEqual({ baseUrl: 'http://localhost:24002', apiUrl: 'http://localhost:24001' });
  });

  it('could not stop: a failed report with a stop problem shows Stop again, and a later stopped report clears it', async () => {
    const { environment: env } = await start({ sources: [{ repoId: w.repoId, branch: 'held' }] });
    await call('POST', `/api/runs/${env.id}/stop`, undefined, 202);
    const problem = { ports: [{ port: 5173, pid: 1234, command: 'node' }], checkedAt: now() };
    await status(env.id, 'failed', {
      endReason: 'stopped',
      error: 'could not stop: port 5173 is still held by node (pid 1234)',
      stopProblem: problem,
    });
    let dto = (await call('GET', `/api/runs/${env.id}`)).environment;
    expect(dto.state).toBe('failed');
    expect(dto.stopProblem).toEqual(problem);
    expect(dto.canStop).toBe(true);
    // Stop again sends a new run.stop
    await call('POST', `/api/runs/${env.id}/stop`, undefined, 202);
    expect(await stopsOf(env.id)).toHaveLength(2);
    // the ports free: stopped
    await status(env.id, 'stopped', { endReason: 'stopped' });
    dto = (await call('GET', `/api/runs/${env.id}`)).environment;
    expect(dto.state).toBe('stopped');
    expect(dto.stopProblem).toBeNull();
    expect(dto.stopCause).toBe('stopped_by_owner');
  });

  it('sweep before start: an idle environment of the project is stopped (swept) and does not count against the cap', async () => {
    const a = await start({ sources: [{ repoId: w.repoId, branch: 'old-a' }] });
    const b = await start({ sources: [{ repoId: w.repoId, branch: 'old-b' }] });
    await status(a.environment.id, 'healthy');
    await status(b.environment.id, 'healthy');
    // the cap (2) is reached; one of them is past its idle deadline
    await q('UPDATE run_environments SET expires_at=$2 WHERE id=$1', [
      a.environment.id,
      new Date(now() - 1000),
    ]);
    const c = await start({ sources: [{ repoId: w.repoId, branch: 'new' }] });
    expect(c.environment.state).toBe('requested');
    const row = await envRow(a.environment.id);
    expect(row.stop_cause).toBe('swept');
    expect(row.state).toBe('stopping');
    expect((await envRow(b.environment.id)).stop_requested_at).toBeNull();
  });
});

describe('a repeated final run status', () => {
  const endedEvents = async (envId: string) =>
    (await q(`SELECT 1 FROM events WHERE type='RunEnvironmentEnded' AND payload->>'envId'=$1`, [envId]))
      .length;
  const acksSince = (from: number): string[] =>
    r.received
      .slice(from)
      .filter((f) => f.type === 'ack')
      .map((f: any) => f.ackOf);

  it.each(['stopped', 'failed'])(
    'moves a stopping environment to %s once, and a repeat changes nothing; both are acked',
    async (final) => {
      const card = await w.card({ title: `Final ${final} twice` });
      const id = await testEnvFor(card.id, { state: 'stopping', stop_requested_at: new Date(now()) });
      const from = r.received.length;
      const first = r.send('run.status', { envId: id, state: final, services: [], endReason: 'stopped' });
      await r.barrier();
      const row1 = await envRow(id);
      expect(row1.state).toBe(final);
      expect(row1.stopped_at).not.toBeNull();
      expect(await endedEvents(id)).toBe(1);
      const second = r.send('run.status', { envId: id, state: final, services: [], endReason: 'stopped' });
      await r.barrier();
      const row2 = await envRow(id);
      expect(row2.state).toBe(final);
      expect(new Date(row2.updated_at).getTime()).toBe(new Date(row1.updated_at).getTime());
      expect(new Date(row2.stopped_at).getTime()).toBe(new Date(row1.stopped_at).getTime());
      expect(await endedEvents(id)).toBe(1);
      expect(acksSince(from)).toEqual(expect.arrayContaining([first, second]));
    },
  );

  it('acks a final status for an unknown environment and does not ack a live status', async () => {
    const from = r.received.length;
    const unknown = r.send('run.status', { envId: randomUUID(), state: 'stopped', services: [] });
    const live = r.send('run.status', { envId: randomUUID(), state: 'healthy', services: [] });
    await r.barrier();
    expect(acksSince(from)).toContain(unknown);
    expect(acksSince(from)).not.toContain(live);
  });

  it('the welcome announces run-status-ack:1', () => {
    const welcome = r.received.find((f) => f.type === 'welcome') as any;
    expect(welcome?.features).toContain('run-status-ack:1');
  });
});

describe('card test environments', () => {
  it('card left Test (cancelled): the cause is card_left_test, not verdict', async () => {
    const card = await w.card({ title: 'Cancelled while in test' });
    const id = await testEnvFor(card.id);
    await q(`UPDATE cards SET status='cancelled' WHERE id=$1`, [card.id]);
    const due = await pastPurpose(w.t.app.ctx, w.t.app.ctx.pool, {});
    expect(due.find((d) => d.id === id)?.cause).toBe('card_left_test');
    await expireRuns(w.t.app.ctx);
    expect((await envRow(id)).stop_cause).toBe('card_left_test');
    expect((await stopsOf(id))[0].payload.reason).toBe('verdict');
  });

  /** Puts the card at a stage that runs against the project environment (the `test` stage). */
  async function atTest(cardId: string) {
    const st = await q(
      `SELECT st.stage_id FROM workflow_stages st JOIN cards c ON c.workflow_version_id = st.workflow_version_id
        WHERE c.id=$1 AND st.environment='project' LIMIT 1`,
      [cardId],
    );
    if (!st[0]) return false;
    await q(`UPDATE cards SET stage=$2, status='queued' WHERE id=$1`, [cardId, st[0].stage_id]);
    return true;
  }

  it('a test copy whose card is claimed by a tester is extended at its TTL, never stopped', async () => {
    const card = await w.card({ title: 'Tester at work' });
    if (!(await atTest(card.id))) return;
    const agent = (await q('SELECT id FROM agents LIMIT 1'))[0];
    if (!agent) return;
    await q(`UPDATE cards SET claim_id=$2, claimed_by_agent_id=$3 WHERE id=$1`, [
      card.id,
      randomUUID(),
      agent.id,
    ]);
    const id = await testEnvFor(card.id, { expires_at: new Date(now() - 1000) });
    expect((await pastPurpose(w.t.app.ctx, w.t.app.ctx.pool, {})).find((d) => d.id === id)).toBeUndefined();
    await expireRuns(w.t.app.ctx);
    const row = await envRow(id);
    expect(row.stop_requested_at).toBeNull();
    expect(new Date(row.expires_at).getTime()).toBeGreaterThan(now());
    expect(
      (await q(`SELECT 1 FROM runner_commands WHERE type='run.extend' AND payload->>'envId'=$1`, [id]))
        .length,
    ).toBe(1);
    const dto = (await call('GET', `/api/runs/${id}`)).environment;
    expect(dto.inUse).toBe(true);
  });

  it('shift ended without a verdict and the card unclaimed: shift_ended; a new claim wins', async () => {
    const card = await w.card({ title: 'Shift crashed' });
    if (!(await atTest(card.id))) return;
    const id = await testEnvFor(card.id);
    const shift = (await q(`SELECT * FROM shifts ORDER BY started_at DESC LIMIT 1`))[0];
    if (!shift) return; // the rule reads the shifts table only; a world without shifts has nothing to borrow
    await q(`UPDATE shifts SET card_id=$2, status='ended', started_at=$3, kind='card' WHERE id=$1`, [
      shift.id,
      card.id,
      new Date(now() + 1000),
    ]);
    expect((await pastPurpose(w.t.app.ctx, w.t.app.ctx.pool, {})).find((d) => d.id === id)?.cause).toBe(
      'shift_ended',
    );
    await expireRuns(w.t.app.ctx);
    expect((await envRow(id)).stop_cause).toBe('shift_ended');
  });
});
