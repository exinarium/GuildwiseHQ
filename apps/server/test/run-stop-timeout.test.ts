import { randomUUID } from 'node:crypto';
import { RUN_STOP_TIMEOUT_REASON } from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { expireRuns, sweepStuckStops } from '../src/commands/runs.ts';
import { currentTestEnv, testEnvironmentPass } from '../src/commands/test-environments.ts';
import { rebuildProjections } from '../src/projections/rebuild.ts';
import { closeAdminPool, q as rawQ } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

const q = async (sql: string, params?: unknown[]): Promise<any[]> => (await rawQ(sql, params)) as any[];
const N = 10;
const MIN = 60_000;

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

const ctx = () => w.t.app.ctx;
const call = (method: string, url: string, body?: unknown, status = 200) =>
  ok<any>(w.t.req(method, url, { cookie: w.owner.cookie, ...(body !== undefined ? { body } : {}) }), status);
const envRow = async (id: string) => (await q('SELECT * FROM run_environments WHERE id=$1', [id]))[0];
const stopsOf = async (envId: string) =>
  q(`SELECT payload FROM runner_commands WHERE type='run.stop' AND payload->>'envId'=$1`, [envId]);
const eventsOf = async (envId: string, type: string) =>
  q(`SELECT payload FROM events WHERE type=$2 AND payload->>'envId'=$1`, [envId, type]);
const alertsOf = async (envId: string) =>
  q(`SELECT * FROM desk_items WHERE subject_key=$1`, [`run_stop_timeout:${envId}`]);
const status = async (envId: string, state: string, extra: Record<string, unknown> = {}) => {
  r.send('run.status', { envId, state, services: [], ...extra });
  await r.barrier();
};
const now = () => w.t.clock.now().getTime();
const advance = (ms: number) => w.t.clock.advance(ms);
/** The test clock keeps running in real time: a timestamp written a moment ago is within a few seconds. */
const near = (t: string | Date, expected: number) => Math.abs(new Date(t).getTime() - expected) < 5000;

/** A healthy test copy of a card, inserted as the dispatcher would. */
async function testEnvFor(cardId: string) {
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
  return id;
}

/** A test copy whose card was cancelled: the sweep asks the runner to stop it (one run.stop). */
async function stuckTestEnv(title: string) {
  const card = await w.card({ title });
  const id = await testEnvFor(card.id);
  await q(`UPDATE cards SET status='cancelled' WHERE id=$1`, [card.id]);
  await expireRuns(ctx());
  const row = await envRow(id);
  expect(row.state).toBe('stopping');
  expect(near(row.stopping_since, now())).toBe(true);
  expect(await stopsOf(id)).toHaveLength(1);
  return { id, card };
}

beforeEach(async () => {
  await q(
    `UPDATE run_environments SET state='stopped', stopped_at=now() WHERE state NOT IN ('stopped','failed')`,
  );
  await q(`DELETE FROM runner_commands WHERE type IN ('run.start','run.stop','run.extend')`);
  await q(`UPDATE devops_requests SET status='done' WHERE status IN ('queued','running')`);
});

describe('a stop the runner never confirms', () => {
  it('is sent once more after N minutes, never a third time, and ended N minutes after the re-send', async () => {
    const { id, card } = await stuckTestEnv('Stop never confirmed');

    advance((N - 1) * MIN);
    expect((await sweepStuckStops(ctx())).resent).not.toContain(id);
    expect(await stopsOf(id)).toHaveLength(1);

    advance(MIN);
    expect((await sweepStuckStops(ctx())).resent).toEqual([id]);
    const stops = await stopsOf(id);
    expect(stops).toHaveLength(2);
    expect(stops[1].payload.reason).toBe('verdict'); // card_left_test, as the first stop
    let row = await envRow(id);
    expect(row.state).toBe('stopping');
    expect(near(row.stop_resent_at, now())).toBe(true);
    expect(await eventsOf(id, 'RunEnvironmentStopResent')).toHaveLength(1);

    // the page shows how long it has been stopping and that the stop was sent again
    let dto = (await call('GET', `/api/runs/${id}`)).environment;
    expect(near(dto.stoppingSince, now() - N * MIN)).toBe(true);
    expect(dto.stopResentAt).not.toBeNull();
    expect(dto.stopTimedOut).toBe(false);

    for (let i = 0; i < 5; i++) {
      advance(MIN);
      await sweepStuckStops(ctx());
    }
    expect(await stopsOf(id)).toHaveLength(2);
    expect((await envRow(id)).state).toBe('stopping');

    advance((N - 5) * MIN); // 2N
    expect((await sweepStuckStops(ctx())).ended).toEqual([id]);
    row = await envRow(id);
    expect(row).toMatchObject({
      state: 'failed',
      last_error: RUN_STOP_TIMEOUT_REASON,
      failure_handled: true,
    });
    expect(row.stop_timed_out_at).not.toBeNull();
    expect(row.stopped_at).not.toBeNull();
    const ended = await eventsOf(id, 'RunEnvironmentEnded');
    expect(ended).toHaveLength(1);
    expect(ended[0].payload).toMatchObject({ reason: 'failed', detail: RUN_STOP_TIMEOUT_REASON });

    // the slot is free: the card has no live test copy any more
    expect(await currentTestEnv(ctx().pool, card.id)).toBeUndefined();

    // exactly one Desk alert naming the workstation and the card
    const alerts = await alertsOf(id);
    expect(alerts).toHaveLength(1);
    const wsName = (await q('SELECT name FROM workstations WHERE id=$1', [w.workstationId]))[0].name;
    expect(alerts[0].title).toContain(wsName);
    expect(alerts[0].title).toContain(card.ref);
    expect(alerts[0].kind).toBe('alert');

    for (let i = 0; i < 3; i++) {
      advance(N * MIN);
      await sweepStuckStops(ctx());
    }
    expect(await alertsOf(id)).toHaveLength(1);
    expect(await eventsOf(id, 'RunEnvironmentEnded')).toHaveLength(1);
    expect(await stopsOf(id)).toHaveLength(2);
    expect(
      await q(
        `SELECT 1 FROM events e JOIN desk_items d ON d.id::text = e.payload->>'deskItemId'
                WHERE e.type='DeskItemRepeated' AND d.subject_key=$1`,
        [`run_stop_timeout:${id}`],
      ),
    ).toHaveLength(0);

    // listed (with the reason) on the Environments page
    const list = (await call('GET', `/api/runs?projectId=${w.projectId}`)).environments;
    dto = list.find((e: any) => e.id === id);
    expect(dto).toMatchObject({
      state: 'failed',
      failureReason: RUN_STOP_TIMEOUT_REASON,
      stopTimedOut: true,
    });
    expect(dto.stoppingSince).toBeNull();

    // the failed-start handling does not park the card: no "cannot be tested" item, the row stays handled
    await testEnvironmentPass(ctx());
    expect((await envRow(id)).failure_handled).toBe(true);
    expect(
      await q(`SELECT 1 FROM events WHERE type='TestEnvironmentParked' AND payload->>'cardId'=$1`, [card.id]),
    ).toHaveLength(0);

    // a late 'stopped' report changes nothing
    const before = await envRow(id);
    const evCount = (await q('SELECT count(*)::int AS n FROM events'))[0].n;
    await status(id, 'stopped');
    await status(id, 'failed', { stopProblem: { ports: [{ port: 5173 }], checkedAt: 1 } });
    const after = await envRow(id);
    expect(after.state).toBe('failed');
    expect(after.updated_at).toEqual(before.updated_at);
    expect(after.stop_problem).toBeNull();
    expect((await q('SELECT count(*)::int AS n FROM events'))[0].n).toBe(evCount);
    expect(await alertsOf(id)).toHaveLength(1);
  });

  it('a confirmation between N and 2N ends it normally: no failure, no alert', async () => {
    const { id } = await stuckTestEnv('Late but in time');
    advance(N * MIN);
    await sweepStuckStops(ctx());
    expect(await stopsOf(id)).toHaveLength(2);
    advance(3 * MIN);
    await status(id, 'stopped');
    expect((await envRow(id)).state).toBe('stopped');
    advance(2 * N * MIN);
    const res = await sweepStuckStops(ctx());
    expect(res.ended).not.toContain(id);
    const row = await envRow(id);
    expect(row.state).toBe('stopped');
    expect(row.stop_timed_out_at).toBeNull();
    expect(await alertsOf(id)).toHaveLength(0);
    expect((await call('GET', `/api/runs/${id}`)).environment.stopTimedOut).toBe(false);
  });

  it('survives a projection rebuild with the same row and exactly one Desk item', async () => {
    const { id } = await stuckTestEnv('Replayed');
    advance(N * MIN);
    await sweepStuckStops(ctx());
    advance(N * MIN);
    await sweepStuckStops(ctx());
    const before = await envRow(id);
    expect(before.state).toBe('failed');
    await rebuildProjections(ctx().pool, ctx().store);
    const after = await envRow(id);
    for (const k of ['state', 'stopping_since', 'stop_resent_at', 'stop_timed_out_at', 'last_error'])
      expect(after[k]).toEqual(before[k]);
    expect(await alertsOf(id)).toHaveLength(1);
  });

  it('after a long outage the first sweep only re-sends; the end follows N minutes later', async () => {
    const { id } = await stuckTestEnv('Server was down');
    advance(3 * N * MIN);
    const first = await sweepStuckStops(ctx());
    expect(first.resent).toEqual([id]);
    expect(first.ended).toEqual([]);
    expect((await envRow(id)).state).toBe('stopping');
    advance((N - 1) * MIN);
    expect((await sweepStuckStops(ctx())).ended).toEqual([]);
    advance(MIN);
    expect((await sweepStuckStops(ctx())).ended).toEqual([id]);
  });

  it('a row put into stopping before stopping_since existed (backfilled) is honoured', async () => {
    const { id } = await stuckTestEnv('Backfilled');
    await q('UPDATE run_environments SET stopping_since=$2 WHERE id=$1', [id, new Date(now() - 2 * N * MIN)]);
    expect((await sweepStuckStops(ctx())).resent).toEqual([id]);
  });

  it('a stop the runner started itself is timed out the same way; a restart clears the columns', async () => {
    const card = await w.card({ title: 'Runner stopped it' });
    const id = await testEnvFor(card.id);
    await status(id, 'stopping');
    let row = await envRow(id);
    expect(row.stop_requested_at).toBeNull();
    expect(near(row.stopping_since, now())).toBe(true);
    advance(N * MIN);
    expect((await sweepStuckStops(ctx())).resent).toEqual([id]);
    expect((await stopsOf(id))[0].payload.reason).toBe('stopped');
    // a running report (the runner changed its mind) clears the stopping columns
    await status(id, 'healthy');
    row = await envRow(id);
    expect(row.state).toBe('healthy');
    expect(row.stopping_since).toBeNull();
    expect(row.stop_resent_at).toBeNull();
  });

  it('a manual environment: the alert names the workstation and the run; restart clears the columns', async () => {
    const { environment: env } = await call(
      'POST',
      '/api/runs',
      { projectId: w.projectId, workstationId: w.workstationId },
      201,
    );
    await call('POST', `/api/runs/${env.id}/stop`, undefined, 202);
    advance(N * MIN);
    await sweepStuckStops(ctx());
    advance(N * MIN);
    expect((await sweepStuckStops(ctx())).ended).toEqual([env.id]);
    const alerts = await alertsOf(env.id);
    expect(alerts).toHaveLength(1);
    expect(alerts[0].title).toContain('The run of');
    expect(alerts[0].body).not.toContain('test slot');
    const dto = (await call('GET', `/api/runs?projectId=${w.projectId}`)).environments.find(
      (e: any) => e.id === env.id,
    );
    expect(dto).toMatchObject({ failureReason: RUN_STOP_TIMEOUT_REASON, stopTimedOut: true });
  });
});

describe('the stop timeout setting', () => {
  it('defaults to 10 minutes', () => {
    expect(ctx().config.runStopTimeoutMin).toBe(10);
  });

  it('a different N is honoured', async () => {
    const old = ctx().config.runStopTimeoutMin;
    (ctx().config as { runStopTimeoutMin: number }).runStopTimeoutMin = 3;
    try {
      const { id } = await stuckTestEnv('Short timeout');
      advance(2 * MIN);
      expect((await sweepStuckStops(ctx())).resent).toEqual([]);
      advance(MIN);
      expect((await sweepStuckStops(ctx())).resent).toEqual([id]);
      advance(3 * MIN);
      expect((await sweepStuckStops(ctx())).ended).toEqual([id]);
    } finally {
      (ctx().config as { runStopTimeoutMin: number }).runStopTimeoutMin = old;
    }
  });
});
