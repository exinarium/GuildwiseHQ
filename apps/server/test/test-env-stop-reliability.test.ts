import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  expireRuns,
  resendStuckStopsOnReconnect,
  STUCK_STOP_RECONNECT_MIN,
  sweepStuckStops,
} from '../src/commands/runs.ts';
import { currentTestEnv, testEnvironmentPass } from '../src/commands/test-environments.ts';
import { closeAdminPool, q as rawQ } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { cardRow, hireTeam, pipeline } from './helpers/pipeline.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

const q = async (sql: string, params?: unknown[]): Promise<any[]> => (await rawQ(sql, params)) as any[];
const MIN = 60_000;
const CAPS = ['runs:1', 'runs:2', 'runs:3'];
const HARD_STOP_TEXT = 'failed before the DevOps engineer could look at it';

let w: World;
let r: FakeRunner;
let p: ReturnType<typeof pipeline>;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' }, integrationTests: 'off' });
  r = await w.connectRunner({ capabilities: CAPS });
  p = pipeline(w, r);
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

const ctx = () => w.t.app.ctx;
const dispatcher = () => ctx().services.dispatcher;
const call = (method: string, url: string, body?: unknown, status = 200) =>
  ok<any>(w.t.req(method, url, { cookie: w.owner.cookie, ...(body !== undefined ? { body } : {}) }), status);
const now = () => w.t.clock.now().getTime();
const advance = (ms: number) => w.t.clock.advance(ms);
const envRow = async (id: string) => (await q('SELECT * FROM run_environments WHERE id=$1', [id]))[0];
const envOf = async (cardId: string) =>
  (await q(`SELECT * FROM run_environments WHERE card_id=$1 ORDER BY created_at DESC`, [cardId]))[0];
const stopsOf = async (envId: string) =>
  q(
    `SELECT payload, status FROM runner_commands WHERE type='run.stop' AND payload->>'envId'=$1 ORDER BY created_at`,
    [envId],
  );
const openStopsOf = async (envId: string) =>
  (await stopsOf(envId)).filter((s) => ['pending', 'sent'].includes(s.status));
const eventsOf = async (envId: string, type: string) =>
  q(`SELECT payload FROM events WHERE type=$2 AND payload->>'envId'=$1`, [envId, type]);
const status = async (envId: string, state: string, extra: Record<string, unknown> = {}) => {
  r.send('run.status', { envId, state, services: [], ...extra });
  await r.barrier();
};
const messagesOf = async (cardId: string) =>
  (await q(`SELECT body FROM thread_messages WHERE thread_id=$1`, [cardId])).map((m: any) => String(m.body));
/** The original run.stop was acknowledged but the runner's final status never arrived. */
const ackStops = (envId: string) =>
  q(`UPDATE runner_commands SET status='done' WHERE type='run.stop' AND payload->>'envId'=$1`, [envId]);
const reconnect = async () => {
  r.close();
  r = await w.connectRunner({ capabilities: CAPS });
  await r.barrier();
  await ctx().notifier.flush();
};

async function fresh() {
  await q(
    `TRUNCATE cards, card_dependencies, card_handoffs, card_transitions, shifts, threads, thread_messages,
       desk_items, card_blockers, ledger_entries, devops_requests, runner_commands, runner_inbox,
       run_environments, run_plans, test_suite_results CASCADE`,
  );
  await q('DELETE FROM agents WHERE NOT is_devops');
  dispatcher().cooldown.clear();
}
beforeEach(fresh);

describe('a test environment that could not stop cleanly is not a failed start', () => {
  /** A card queued at Test with its test environment requested on the workstation. */
  async function queuedWithEnv(title: string) {
    await call('PUT', `/api/projects/${w.projectId}/integration-tests`, { settings: { mode: 'local' } });
    await hireTeam(w);
    const card = await w.card({ title });
    await p.toTest('Bea', ['Rex']);
    await dispatcher().run();
    const env = await envOf(card.id);
    expect(env).toBeTruthy();
    // no DevOps request behind it: a real failed start would be a hard stop
    await q('UPDATE run_environments SET devops_request_id=NULL WHERE id=$1', [env.id]);
    expect(await cardRow(card.id)).toMatchObject({ stage: 'test', status: 'queued' });
    return { card, env };
  }
  const stopProblem = { ports: [{ port: 4100, pid: 123, command: 'node' }], checkedAt: 1 };

  for (const endReason of ['stopped', 'ttl'] as const) {
    it(`ended '${endReason}' with ports still held: a card note, no hard stop, the card stays queued`, async () => {
      const { card, env } = await queuedWithEnv(`Ports held (${endReason})`);
      await status(env.id, 'failed', { endReason, error: 'ports still held', stopProblem });
      const row = await envRow(env.id);
      expect(row.state).toBe('failed');
      expect(row.stop_problem).not.toBeNull();

      await testEnvironmentPass(ctx());

      expect((await envRow(env.id)).failure_handled).toBe(true);
      const c = await cardRow(card.id);
      expect(c.status).not.toBe('blocked');
      expect(c.status).not.toBe('waiting');
      expect(c.park_problem).toBeNull();
      expect(
        await q(`SELECT 1 FROM events WHERE type='TestEnvironmentParked' AND payload->>'cardId'=$1`, [
          card.id,
        ]),
      ).toHaveLength(0);
      expect(await q(`SELECT 1 FROM desk_items WHERE subkind='test_environment'`)).toHaveLength(0);
      const msgs = await messagesOf(card.id);
      const note = msgs.filter((m) => m.includes('could not stop cleanly'));
      expect(note).toHaveLength(1);
      expect(note[0]).toContain('4100');
      expect(msgs.some((m) => m.includes(HARD_STOP_TEXT))).toBe(false);

      // handled once: another pass adds nothing
      await testEnvironmentPass(ctx());
      expect((await messagesOf(card.id)).filter((m) => m.includes('could not stop cleanly'))).toHaveLength(1);
    });
  }

  it('a real failed start (no stop problem) is still a hard stop', async () => {
    const { card, env } = await queuedWithEnv('Did not come up');
    await status(env.id, 'failed', { endReason: 'failed', error: 'the plan did not come up' });
    await testEnvironmentPass(ctx());
    expect((await envRow(env.id)).failure_handled).toBe(true);
    expect((await cardRow(card.id)).status).toBe('blocked');
    const items = await q(`SELECT * FROM desk_items WHERE subkind='test_environment'`);
    expect(items).toHaveLength(1);
    expect(items[0].body).toContain(HARD_STOP_TEXT);
    expect((await messagesOf(card.id)).some((m) => m.includes('could not stop cleanly'))).toBe(false);
  });

  it('a failed start whose cleanup left ports held is still a hard stop', async () => {
    const { card, env } = await queuedWithEnv('Did not come up, ports held');
    await status(env.id, 'failed', { endReason: 'failed', error: 'the plan did not come up', stopProblem });
    expect((await envRow(env.id)).stop_problem).not.toBeNull();
    await testEnvironmentPass(ctx());
    expect((await cardRow(card.id)).status).toBe('blocked');
    const items = await q(`SELECT * FROM desk_items WHERE subkind='test_environment'`);
    expect(items).toHaveLength(1);
    expect(items[0].body).toContain(HARD_STOP_TEXT);
  });
});

describe('a stop stuck in stopping is sent again when the runner reconnects', () => {
  /** A healthy test copy of a card, inserted as the dispatcher would. */
  async function testEnvFor(cardId: string, workstationId = w.workstationId) {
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
        workstationId,
        cardId,
        `k-${id}`,
        new Date(now()),
        new Date(now() + 4 * 3600_000),
      ],
    );
    return id;
  }
  /** A test copy whose card was cancelled: the sweep stops it; the runner took the stop, its final status got lost. */
  async function stuckTestEnv(title: string) {
    const card = await w.card({ title });
    const id = await testEnvFor(card.id);
    await q(`UPDATE cards SET status='cancelled' WHERE id=$1`, [card.id]);
    await expireRuns(ctx());
    expect((await envRow(id)).state).toBe('stopping');
    expect(await stopsOf(id)).toHaveLength(1);
    await ackStops(id);
    return { id, card };
  }

  it('the threshold is a few minutes, below the stop timeout', () => {
    expect(STUCK_STOP_RECONNECT_MIN).toBe(5);
    expect(STUCK_STOP_RECONNECT_MIN).toBeLessThan(ctx().config.runStopTimeoutMin);
  });

  it('sends run.stop once more after the threshold, and the final status frees the test slot', async () => {
    const { id, card } = await stuckTestEnv('Final status lost');
    advance((STUCK_STOP_RECONNECT_MIN + 1) * MIN);
    await reconnect();

    const stops = await stopsOf(id);
    expect(stops).toHaveLength(2);
    expect(stops[1].payload.reason).toBe(stops[0].payload.reason);
    expect(['pending', 'sent']).toContain(stops[1].status);
    expect(r.of('command').some((f) => f.command === 'run.stop' && f.payload.envId === id)).toBe(true);
    expect(await eventsOf(id, 'RunEnvironmentStopResent')).toHaveLength(1);
    const row = await envRow(id);
    expect(row.state).toBe('stopping');
    expect(row.stop_resent_at).not.toBeNull();

    await status(id, 'stopped', { endReason: 'verdict' });
    expect((await envRow(id)).state).toBe('stopped');
    expect(await currentTestEnv(ctx().pool, card.id)).toBeUndefined();
  });

  it('an environment stopping for less than the threshold gets no new run.stop', async () => {
    const { id } = await stuckTestEnv('Just stopping');
    advance(2 * MIN);
    await reconnect();
    expect(await stopsOf(id)).toHaveLength(1);
    expect(await eventsOf(id, 'RunEnvironmentStopResent')).toHaveLength(0);
  });

  it("another workstation's stuck environment is never touched", async () => {
    const ws2 = randomUUID();
    await q(
      `INSERT INTO workstations (id, user_id, name, token_hash, status, paired_at, connected)
       SELECT $1, user_id, 'Other', $2, 'active', now(), false FROM workstations WHERE id=$3`,
      [ws2, randomUUID(), w.workstationId],
    );
    const card = await w.card({ title: 'Elsewhere' });
    const id = await testEnvFor(card.id, ws2);
    const long = new Date(now() - 30 * MIN);
    await q(
      `UPDATE run_environments SET state='stopping', stopping_since=$2, stop_requested_at=$2, stop_cause='card_left_test'
        WHERE id=$1`,
      [id, long],
    );
    await reconnect();
    expect(await stopsOf(id)).toHaveLength(0);
    expect(await resendStuckStopsOnReconnect(ctx(), w.workstationId)).not.toContain(id);
    expect(await stopsOf(id)).toHaveLength(0);
    expect((await envRow(id)).stop_resent_at).toBeNull();
  });

  it('two reconnects in a row leave one open run.stop, and the timer sends no extra one', async () => {
    const { id } = await stuckTestEnv('Flapping runner');
    advance((STUCK_STOP_RECONNECT_MIN + 1) * MIN);
    await reconnect();
    await reconnect();
    expect(await stopsOf(id)).toHaveLength(2);
    expect(await openStopsOf(id)).toHaveLength(1);
    expect(await eventsOf(id, 'RunEnvironmentStopResent')).toHaveLength(1);

    // the timer shares the guard: no third stop, and the end comes runStopTimeoutMin after the reconnect re-send
    const n = ctx().config.runStopTimeoutMin;
    advance((n - 1) * MIN);
    const early = await sweepStuckStops(ctx());
    expect(early.resent).not.toContain(id);
    expect(early.ended).not.toContain(id);
    expect(await stopsOf(id)).toHaveLength(2);
    advance(MIN);
    expect((await sweepStuckStops(ctx())).ended).toEqual([id]);
  });
});
