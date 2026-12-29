import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sweep } from '../src/ceo/signals.ts';
import { cardWorkability } from '../src/queries/workability.ts';
import { closeAdminPool, q as rawQ } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import {
  designed,
  freshKeepDevops,
  handoffEv,
  hireLeanTeam,
  leanAttach,
  leanPipeline,
  planned,
  SHA1,
  verdict,
} from './helpers/lean.ts';
import { cardRow, testPass } from './helpers/pipeline.ts';
import { createWorld, ok, until, type World } from './helpers/world.ts';

const q = async (sql: string, params?: unknown[]): Promise<any[]> => (await rawQ(sql, params)) as any[];

let w: World;
let r: FakeRunner;
let p: ReturnType<typeof leanPipeline>;
// Cards go through the whole lean pipeline here, several in a test.
vi.setConfig({ testTimeout: 240_000, hookTimeout: 240_000 });
beforeAll(async () => {
  w = await createWorld({
    env: { AOM_FIRST_RUN_HIRE_CAP: 'false' },
    project: { workflowKey: 'code' },
    lean: true,
    integrationTests: 'off',
  });
  r = await w.connectRunner({ capabilities: ['runs:1', 'runs:2', 'runs:3'] });
  p = leanPipeline(w, r);
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

const dispatcher = () => w.t.app.ctx.services.dispatcher;
const call = (method: string, url: string, body?: unknown, status = 200) =>
  ok<any>(w.t.req(method, url, { cookie: w.owner.cookie, ...(body !== undefined ? { body } : {}) }), status);
const setMax = (n: number) => q('UPDATE workstation_capabilities SET max_run_environments=$1', [n]);

beforeEach(async () => {
  await freshKeepDevops();
  await call('PUT', `/api/projects/${w.projectId}/policy`, { testWithoutEnvironment: false });
  await call('PUT', `/api/projects/${w.projectId}/integration-tests`, { settings: { mode: 'local' } });
  dispatcher().cooldown.clear();
  await hireLeanTeam(w);
  await q('UPDATE workstation_capabilities SET env_full_at=NULL');
  await setMax(3);
});

const envOf = async (cardId: string) =>
  (await q(`SELECT * FROM run_environments WHERE card_id=$1 ORDER BY created_at DESC`, [cardId]))[0];
const status = async (envId: string, state: string, extra: Record<string, unknown> = {}) => {
  r.send('run.status', { envId, state, services: [], ...extra });
  await r.barrier();
};
const startFrames = () => r.of('command').filter((f) => f.command === 'run.start');
const stopFrames = () => r.of('command').filter((f) => f.command === 'run.stop');
const pass = async () => {
  await dispatcher().run();
  await r.barrier();
};

/** A card through Build and the reviews, waiting in the server-run Test deploy. */
async function cardInTestDeploy() {
  const card = await w.card({ title: 'Needs the app' });
  await p.run('Pia', planned());
  await p.run('Arc', designed(card.ref));
  await p.runAt('Bea', handoffEv(), leanAttach(SHA1), SHA1);
  await p.runAt('Pre', verdict('approve'), {}, SHA1);
  await p.runAt('Rex', verdict('approve'), {}, SHA1);
  expect((await cardRow(card.id)).stage).toBe('test_deploy');
  return card;
}

const desk = (cardId: string) => q(`SELECT 1 FROM desk_items WHERE card_id=$1`, [cardId]);
const requests = (cardId: string) => q(`SELECT * FROM devops_requests WHERE card_id=$1`, [cardId]);
const waitRow = async (cardId: string) =>
  (await q('SELECT * FROM test_env_waits WHERE card_id=$1', [cardId]))[0];
const workabilityOf = async (cardId: string) =>
  (await cardWorkability(w.t.app.ctx, [await cardRow(cardId)])).get(cardId);

/** Gives the card's environment to the runner and returns the id of the `run.start` command. */
async function startedCommand(cardId: string) {
  await pass();
  const env = await envOf(cardId);
  const frame = (await r.waitFor(
    'command',
    (f) => f.command === 'run.start' && f.payload.envId === env.id,
  )) as any;
  return { env, commandId: frame.commandId as string };
}
const refuse = async (commandId: string, answer: Record<string, unknown>) => {
  r.send('command.result', { commandId, ok: true, result: { ok: false, ...answer } });
  await r.barrier();
};

describe('a full workstation makes the card wait', () => {
  it('limit 1, two cards: the second waits with nothing on the Desk and starts by itself when the first is done', async () => {
    await setMax(1);
    const a = await cardInTestDeploy();
    await pass();
    const envA = await envOf(a.id);
    expect(envA.state).toBe('requested');
    const b = await cardInTestDeploy();
    w.t.clock.advance(60_000);
    await pass();

    // B has no environment, shows why, and costs nothing: no Desk item, DevOps request or attempt
    expect(await envOf(b.id)).toBeUndefined();
    expect(await waitRow(b.id)).toMatchObject({ live: 1, env_limit: 1, env_id: null });
    const view = await workabilityOf(b.id);
    expect(view).toMatchObject({ ok: false, level: 'waiting' });
    expect(view?.reason).toContain('Waits for a free test environment');
    expect(view?.envWait).toMatchObject({ limit: 1, live: 1, holders: [a.ref] });
    expect(await desk(b.id)).toHaveLength(0);
    expect(await requests(b.id)).toHaveLength(0);
    expect(Number((await cardRow(b.id)).env_parks)).toBe(0);
    const note = await q(
      `SELECT body FROM thread_messages WHERE thread_id=$1 AND body LIKE '%waits for a free test environment%'`,
      [b.id],
    );
    expect(note).toHaveLength(1);
    // more passes say nothing more
    await pass();
    expect(
      await q(
        `SELECT 1 FROM thread_messages WHERE thread_id=$1 AND body LIKE '%waits for a free test environment%'`,
        [b.id],
      ),
    ).toHaveLength(1);
    // A waiting card is no shift rejection
    expect(await q(`SELECT 1 FROM shifts WHERE card_id=$1 AND outcome='rejected'`, [b.id])).toHaveLength(0);

    // A goes through Test; its environment stops at the verdict, and B starts by itself
    await status(envA.id, 'healthy', { sources: [{ repoId: w.repoId, commit: SHA1 }] });
    await pass();
    await until(async () => (await cardRow(a.id)).stage === 'test', 5000, 'A in Test');
    const start = await p.next('Tess');
    await p.startShift(r, start, SHA1);
    await p.report(r, start.shiftId, testPass());
    await r.waitFor('command', (f) => f.command === 'run.stop' && f.payload.envId === envA.id);
    // the stop is not reported yet: the slot is still held
    await pass();
    expect(await envOf(b.id)).toBeUndefined();
    await status(envA.id, 'stopped');
    await pass();
    const envB = await envOf(b.id);
    expect(envB).toMatchObject({ purpose: 'test', state: 'requested' });
    await r.waitFor('command', (f) => f.command === 'run.start' && f.payload.envId === envB.id);
    expect(await desk(b.id)).toHaveLength(0);
  });

  it('waiting cards start in queue order, one per freed slot', async () => {
    await setMax(1);
    const a = await cardInTestDeploy();
    await pass();
    const b = await cardInTestDeploy();
    w.t.clock.advance(60_000);
    await pass();
    const c = await cardInTestDeploy();
    w.t.clock.advance(60_000);
    await pass();
    expect(await waitRow(b.id)).toBeTruthy();
    expect(await waitRow(c.id)).toBeTruthy();
    expect((await waitRow(b.id)).since.getTime()).toBeLessThan((await waitRow(c.id)).since.getTime());

    const finish = async (cardId: string) => {
      await q(`UPDATE cards SET status='cancelled' WHERE id=$1`, [cardId]);
      await pass(); // the sweep stops the environment of a card that left
      const env = await envOf(cardId);
      await status(env.id, 'stopped');
      await pass();
    };
    await finish(a.id);
    const envB = await envOf(b.id);
    expect(envB).toMatchObject({ state: 'requested' });
    expect(await envOf(c.id)).toBeUndefined();
    await finish(b.id);
    expect(await envOf(c.id)).toMatchObject({ state: 'requested' });
    const live = await q(`SELECT 1 FROM run_environments WHERE state NOT IN ('stopped','failed')`);
    expect(live).toHaveLength(1);
  });
});

describe('the runner refuses with its own code', () => {
  for (const text of ['', 'completely different words']) {
    it(`recognised by the code alone (text: "${text}"): a wait, not a failure`, async () => {
      const card = await cardInTestDeploy();
      const { env, commandId } = await startedCommand(card.id);
      expect(await requests(card.id)).toHaveLength(1); // no saved plan: a DevOps request was filed with the start
      await refuse(commandId, { error: text, code: 'env_limit', live: 3, limit: 3, liveEnvIds: [] });

      expect(await envOf(card.id)).toMatchObject({
        id: env.id,
        state: 'stopped',
        stop_cause: 'env_limit',
        failure_handled: true,
      });
      expect((await requests(card.id))[0]).toMatchObject({ status: 'cancelled' });
      await pass();
      expect(await desk(card.id)).toHaveLength(0);
      expect(
        await q(`SELECT 1 FROM events WHERE type='TestEnvironmentParked' AND payload->>'cardId'=$1`, [
          card.id,
        ]),
      ).toHaveLength(0);
      expect(await cardRow(card.id)).toMatchObject({
        stage: 'test_deploy',
        status: 'queued',
        park_problem: null,
      });
      expect(Number((await cardRow(card.id)).env_parks)).toBe(0);
      expect(await waitRow(card.id)).toMatchObject({ live: 3, env_limit: 3 });
      expect((await workabilityOf(card.id))?.reason).toContain('Waits for a free test environment');
      expect((await q(`SELECT env_full_at FROM workstation_capabilities`))[0].env_full_at).not.toBeNull();

      // held while the runner said full and nothing stopped: no start on every pass
      const before = startFrames().length;
      await pass();
      expect(startFrames().length).toBe(before);
      // the safety net: tried again after ten minutes
      w.t.clock.advance(11 * 60_000);
      await pass();
      // the pass writes the start and sends it after it returns (the delivery is not awaited): wait for that frame
      const retry = await envOf(card.id);
      expect(retry).toMatchObject({ purpose: 'test', state: 'requested' });
      expect(retry.id).not.toBe(env.id);
      await r.waitFor('command', (f) => f.command === 'run.start' && f.payload.envId === retry.id);
      expect(startFrames().length).toBe(before + 1);
    });
  }

  it('stops what the runner still counts although the server has it as ended, and leaves live ones alone', async () => {
    const card = await cardInTestDeploy();
    const { commandId } = await startedCommand(card.id);
    const row = (state: string) =>
      q(
        `INSERT INTO run_environments (id, org_id, project_id, workstation_id, purpose, sources, services, state, branch_key, created_at, updated_at)
         SELECT $1::uuid, org_id, project_id, workstation_id, 'manual', '[]'::jsonb, '{}', $2::text, 'x-' || $4::text, now(), now()
           FROM run_environments WHERE card_id=$3 LIMIT 1`,
        [state === 'stopped' ? ghost : live, state, card.id, state],
      );
    const ghost = randomUUID();
    const live = randomUUID();
    await row('stopped');
    await row('healthy');
    const from = r.received.length;
    await refuse(commandId, {
      error: 'full',
      code: 'env_limit',
      live: 2,
      limit: 2,
      liveEnvIds: [ghost, live],
    });
    await r.waitFor('command', (f) => f.command === 'run.stop' && f.payload.envId === ghost, 5000, from);
    expect(r.of('command').filter((f) => f.command === 'run.stop' && f.payload.envId === live)).toHaveLength(
      0,
    );
    expect((await q('SELECT state FROM run_environments WHERE id=$1', [live]))[0].state).toBe('healthy');
  });

  it("a refusal with the limit wording but no code (an older runner) keeps today's failed path", async () => {
    const card = await cardInTestDeploy();
    const { env, commandId } = await startedCommand(card.id);
    await refuse(commandId, {
      error: 'this workstation already runs 3 environments (limit 3); stop one first',
    });
    expect(await envOf(card.id)).toMatchObject({ id: env.id, state: 'failed' });
    await pass();
    const row = await cardRow(card.id);
    expect(row).toMatchObject({ stage: 'test_deploy', status: 'waiting', park_problem: 'run_failed' });
    expect(Number(row.env_parks)).toBeGreaterThanOrEqual(0);
    expect(await waitRow(card.id)).toBeUndefined();
  });

  it('a real fault (the environment fails) still parks the card on a DevOps request', async () => {
    const card = await cardInTestDeploy();
    const { env } = await startedCommand(card.id);
    await status(env.id, 'failed', { error: 'the container did not start', endReason: 'failed' });
    await pass();
    const row = await cardRow(card.id);
    expect(row).toMatchObject({ stage: 'test_deploy', status: 'waiting', park_problem: 'run_failed' });
    expect(
      await q(`SELECT 1 FROM events WHERE type='TestEnvironmentParked' AND payload->>'cardId'=$1`, [card.id]),
    ).toHaveLength(1);
    expect(await waitRow(card.id)).toBeUndefined();
  });
});

describe('environments nobody needs are stopped first', () => {
  it('an idle manual environment holds no slot for a waiting card', async () => {
    await setMax(1);
    await q(
      `INSERT INTO run_environments (id, org_id, project_id, workstation_id, purpose, sources, services, state, branch_key, created_at, updated_at, healthy_at, expires_at)
       SELECT gen_random_uuid(), p.org_id, p.id, ws.id, 'manual', '[]'::jsonb, '{}', 'healthy', 'idle-manual', $3, $3, $3, $3::timestamptz - interval '1 hour'
         FROM projects p, workstations ws WHERE p.id=$1 AND ws.id=$2`,
      [w.projectId, w.workstationId, w.t.clock.now()],
    );
    const idle = (await q(`SELECT id FROM run_environments WHERE branch_key='idle-manual'`))[0];
    const card = await cardInTestDeploy();
    await pass();
    // the stale one is stopped, and the card waits for its stop (the runner counts it until it is gone)
    await r.waitFor('command', (f) => f.command === 'run.stop' && f.payload.envId === idle.id);
    expect(await envOf(card.id)).toBeUndefined();
    expect(await waitRow(card.id)).toBeTruthy();
    expect(await desk(card.id)).toHaveLength(0);
    await status(idle.id, 'stopped');
    await pass();
    expect(await envOf(card.id)).toMatchObject({ state: 'requested' });
  });

  it('an environment a card in test still uses is never stopped for a waiting card', async () => {
    await setMax(1);
    const a = await cardInTestDeploy();
    await pass();
    const envA = await envOf(a.id);
    await status(envA.id, 'healthy', { sources: [{ repoId: w.repoId, commit: SHA1 }] });
    await pass();
    await until(async () => (await cardRow(a.id)).stage === 'test', 5000, 'A in Test');
    const b = await cardInTestDeploy();
    await pass();
    expect(await waitRow(b.id)).toBeTruthy();
    expect(stopFrames().filter((f) => f.payload.envId === envA.id)).toHaveLength(0);
    expect((await envOf(a.id)).state).toBe('healthy');
  });
});

describe('a wait that no pass reaches, and a tester that finds the environment broken', () => {
  it('a waiter the passes no longer pick up is pruned and holds no place in the queue', async () => {
    await setMax(1);
    const a = await cardInTestDeploy();
    await pass();
    const b = await cardInTestDeploy();
    await pass();
    expect(await waitRow(b.id)).toBeTruthy();
    // the project is paused: no pass reaches the waiter, so it must not keep a place for other cards
    await q(`UPDATE projects SET paused_at=$2 WHERE id=$1`, [w.projectId, w.t.clock.now()]);
    await pass();
    expect(await waitRow(b.id)).toBeUndefined();
    await q(`UPDATE projects SET paused_at=NULL WHERE id=$1`, [w.projectId]);
    await pass();
    expect(await waitRow(b.id)).toBeTruthy();
    expect(await envOf(a.id)).toBeTruthy();
  });

  it('a tester that rejects run_failed at limit 1 parks the card on a DevOps request, no Desk item', async () => {
    await setMax(1);
    const card = await cardInTestDeploy();
    await pass();
    const env = await envOf(card.id);
    await status(env.id, 'healthy', { sources: [{ repoId: w.repoId, commit: SHA1 }] });
    await pass();
    await until(async () => (await cardRow(card.id)).stage === 'test', 5000, 'in Test');
    const start = await p.next('Tess');
    await p.startShift(r, start, SHA1);
    r.rejected(start.shiftId, 'environment_not_ready', {
      detail: 'gone',
      environment: { problem: 'run_failed', detail: 'gone' },
    });
    await until(async () => Number((await cardRow(card.id)).env_parks) === 1, 5000, 'parked');
    expect(await desk(card.id)).toHaveLength(0);
    expect(await envOf(card.id)).toMatchObject({ devops_request_id: expect.any(String) });
  });
});

describe('a tester that finds the environment broken on a full workstation', () => {
  const rejectRunFailed = async (cardId: string) => {
    const env = await envOf(cardId);
    await status(env.id, 'healthy', { sources: [{ repoId: w.repoId, commit: SHA1 }] });
    await pass();
    await until(async () => (await cardRow(cardId)).stage === 'test', 5000, 'in Test');
    const start = await p.next('Tess');
    await p.startShift(r, start, SHA1);
    r.rejected(start.shiftId, 'environment_not_ready', {
      detail: 'gone',
      environment: { problem: 'run_failed', detail: 'gone' },
    });
    await until(
      async () => (await q('SELECT 1 FROM shifts WHERE id=$1 AND status=$2', [start.shiftId, 'ended']))[0],
      5000,
      'shift ended',
    );
  };

  it('with another card already waiting: no Desk item', async () => {
    await setMax(1);
    const a = await cardInTestDeploy();
    await pass();
    const b = await cardInTestDeploy();
    await pass();
    expect(await waitRow(b.id)).toBeTruthy();
    await rejectRunFailed(a.id);
    expect(await desk(a.id)).toHaveLength(0);
  });

  it('with the runner recently full and nobody waiting: no Desk item', async () => {
    await setMax(1);
    const a = await cardInTestDeploy();
    await pass();
    await q('UPDATE workstation_capabilities SET env_full_at=$1', [w.t.clock.now()]);
    await rejectRunFailed(a.id);
    expect(await desk(a.id)).toHaveLength(0);
  });
});

describe('a long wait is reported to Ada once', () => {
  it('one signal per wait, none more on later passes or after a restart, a new one for a new wait', async () => {
    await setMax(1);
    await q(
      `UPDATE projects SET integration_tests = COALESCE(integration_tests,'{}'::jsonb) || '{"envWaitAlertMin":10}'::jsonb WHERE id=$1`,
      [w.projectId],
    );
    const a = await cardInTestDeploy();
    await pass();
    const b = await cardInTestDeploy();
    await pass();
    const raised = () =>
      q(`SELECT 1 FROM events WHERE type='BaSignalRaised' AND payload->>'kind'='env_wait'`);
    await sweep(w.t.app.ctx);
    expect(await raised()).toHaveLength(0);

    for (let i = 0; i < 3; i++) {
      w.t.clock.advance(6 * 60_000);
      await pass();
      await sweep(w.t.app.ctx);
    }
    expect(await raised()).toHaveLength(1);
    const sig = (await q(`SELECT * FROM ba_signals WHERE kind='env_wait'`))[0];
    expect(sig.subject).toMatchObject({ cardRef: b.ref });
    expect(sig.evidence).toMatchObject({ limit: 1, live: 1, holders: [a.ref] });
    // the 30-minute "unclaimed" report never fires for it
    expect(await q(`SELECT 1 FROM ba_signals WHERE kind='unclaimed'`)).toHaveLength(0);

    // the wait ends (A is gone) and B has its environment: the signal resolves
    await q(`UPDATE cards SET status='cancelled' WHERE id=$1`, [a.id]);
    await pass();
    await status((await envOf(a.id)).id, 'stopped');
    await pass();
    await sweep(w.t.app.ctx);
    expect((await q(`SELECT status FROM ba_signals WHERE kind='env_wait'`))[0].status).toBe('resolved');
    expect(await raised()).toHaveLength(1);
  });
});
