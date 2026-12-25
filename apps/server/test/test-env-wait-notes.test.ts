import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { stageEnvironmentOf } from '../src/commands/test-environments.ts';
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
import { cardRow } from './helpers/pipeline.ts';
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
const parked = (cardId: string) =>
  q(`SELECT 1 FROM events WHERE type='TestEnvironmentParked' AND payload->>'cardId'=$1`, [cardId]);
const waitRow = async (cardId: string) =>
  (await q('SELECT * FROM test_env_waits WHERE card_id=$1', [cardId]))[0];
const workabilityOf = async (cardId: string) =>
  (await cardWorkability(w.t.app.ctx, [await cardRow(cardId)])).get(cardId);
const waitNotes = (cardId: string) =>
  q(
    `SELECT body FROM thread_messages WHERE thread_id=$1 AND body LIKE '%waits for a free test environment%'
      ORDER BY created_at`,
    [cardId],
  );
/** The runner accepted the `run.start` of the environment: the card no longer waits. */
const ack = async (envId: string) => {
  const f = (await r.waitFor(
    'command',
    (x) => x.command === 'run.start' && x.payload.envId === envId,
  )) as any;
  r.send('command.result', { commandId: f.commandId, ok: true, result: { ok: true } });
  await r.barrier();
};

/**
 * A copy of the card's workflow version whose `test_deploy` server stage does not declare the project environment.
 * Every `workflow_stages` column is copied (as the catalogue projection writes them), so only `test_deploy` differs.
 */
async function customTestDeployWorkflow(baseId: string): Promise<string> {
  const base = (await q('SELECT * FROM workflow_versions WHERE id=$1', [baseId]))[0];
  const def = structuredClone(base.definition);
  const td = def.stages.find((s: any) => s.id === 'test_deploy');
  expect(td?.server?.action).toBe('test_deploy');
  td.environment = 'none';
  const id = randomUUID();
  await q(
    `INSERT INTO workflow_versions (id, org_id, key, version, name, department, definition, status, created_at)
     VALUES ($1,$2,$3,1,$4,$5,$6,'active',now())`,
    [id, base.org_id, `custom-td-${id.slice(0, 8)}`, base.name, base.department, JSON.stringify(def)],
  );
  await q(
    `INSERT INTO workflow_stages (workflow_version_id, stage_id, ordinal, kind, claim_role, senior_only, column_key, fallback_role, environment, env_strict)
     SELECT $1, stage_id, ordinal, kind, claim_role, senior_only, column_key, fallback_role, environment, env_strict
       FROM workflow_stages WHERE workflow_version_id=$2`,
    [id, baseId],
  );
  await q(
    `UPDATE workflow_stages SET environment='none' WHERE workflow_version_id=$1 AND stage_id='test_deploy'`,
    [id],
  );
  return id;
}

describe('a tester rejects run_failed while other cards hold every test environment', () => {
  it('the card waits for a free one: a message naming the holders, no Desk item, back in the queue', async () => {
    await setMax(2);
    const a = await cardInTestDeploy();
    await pass();
    const envA = await envOf(a.id);
    await status(envA.id, 'healthy', { sources: [{ repoId: w.repoId, commit: SHA1 }] });
    await pass();
    await until(async () => (await cardRow(a.id)).stage === 'test', 5000, 'A in Test');
    const c = await cardInTestDeploy();
    await pass();
    expect(await envOf(c.id)).toMatchObject({ purpose: 'test', state: 'requested' });
    const requestsBefore = (await requests(a.id)).length;
    // the owner lowers the limit: C alone now fills the workstation
    await setMax(1);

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

    // the card is told why it waits, naming who holds the environments
    const notes = await waitNotes(a.id);
    expect(notes).toHaveLength(1);
    expect(notes[0].body).toContain(c.ref);
    const limitMsg = await q(
      `SELECT 1 FROM thread_messages WHERE thread_id=$1 AND body LIKE '%runs its limit of test environments%'`,
      [a.id],
    );
    expect(limitMsg).toHaveLength(1);
    // no fault: no Desk item, no DevOps request, not parked
    expect(await desk(a.id)).toHaveLength(0);
    expect(await requests(a.id)).toHaveLength(requestsBefore);
    expect(await parked(a.id)).toHaveLength(0);
    // back in the queue in Test, not failed or blocked
    const row = await cardRow(a.id);
    expect(row).toMatchObject({ stage: 'test', status: 'queued', claim_id: null, park_problem: null });
    expect(Number(row.env_parks)).toBe(0);
    expect(await waitRow(a.id)).toMatchObject({ env_id: null, env_limit: 1 });
    expect((await workabilityOf(a.id))?.reason).toContain('Waits for a free test environment');
    // the broken environment is stopped: the stop is queued and goes out with the runner's next delivery
    expect((await envOf(a.id)).stop_requested_at).not.toBeNull();
    await w.t.app.ctx.services.gateway.deliverPending(w.workstationId);
    await r.waitFor('command', (f) => f.command === 'run.stop' && f.payload.envId === envA.id);

    // when the slots are free again, the card gets a new environment by itself
    await status(envA.id, 'stopped');
    await q(`UPDATE cards SET status='cancelled' WHERE id=$1`, [c.id]);
    await pass();
    await status((await envOf(c.id)).id, 'stopped');
    await pass();
    const fresh = await envOf(a.id);
    expect(fresh.id).not.toBe(envA.id);
    expect(fresh).toMatchObject({ purpose: 'test', state: 'requested' });
    expect(await desk(a.id)).toHaveLength(0);
  });
});

describe('a custom workflow whose test_deploy stage does not declare the project environment', () => {
  it('posts one wait note per wait, not one per pass', async () => {
    await setMax(1);
    const a = await cardInTestDeploy();
    const custom = await customTestDeployWorkflow((await cardRow(a.id)).workflow_version_id);
    const move = (cardId: string) =>
      q('UPDATE cards SET workflow_version_id=$2 WHERE id=$1', [cardId, custom]);
    await move(a.id);
    const b = await cardInTestDeploy();
    await move(b.id);
    expect(await stageEnvironmentOf(w.t.app.ctx.pool, await cardRow(b.id))).toBe('none');

    await pass();
    const envA = await envOf(a.id);
    expect(envA).toMatchObject({ purpose: 'test' });
    expect(await envOf(b.id)).toBeUndefined();
    const since0 = (await waitRow(b.id)).since.getTime();
    for (let i = 0; i < 4; i++) {
      w.t.clock.advance(60_000);
      await pass();
    }
    expect(await waitNotes(b.id)).toHaveLength(1);
    expect((await waitRow(b.id)).since.getTime()).toBe(since0);

    // the wait ends: A leaves and its environment stops, B gets one
    await q(`UPDATE cards SET status='cancelled' WHERE id=$1`, [a.id]);
    await pass();
    await status(envA.id, 'stopped');
    await pass();
    const envB = await envOf(b.id);
    expect(envB).toMatchObject({ purpose: 'test', state: 'requested' });
    await ack(envB.id);
    expect(await waitRow(b.id)).toBeUndefined();
    expect(await waitNotes(b.id)).toHaveLength(1);

    // a new wait: a manual run holds the only slot and B's environment is gone
    await q(
      `INSERT INTO run_environments (id, org_id, project_id, workstation_id, purpose, sources, services, state, branch_key, created_at, updated_at, healthy_at, expires_at)
       SELECT gen_random_uuid(), p.org_id, p.id, ws.id, 'manual', '[]'::jsonb, '{}', 'healthy', 'busy-manual', $3, $3, $3, $3::timestamptz + interval '1 hour'
         FROM projects p, workstations ws WHERE p.id=$1 AND ws.id=$2`,
      [w.projectId, w.workstationId, w.t.clock.now()],
    );
    await status(envB.id, 'stopped');
    await pass();
    expect(await waitRow(b.id)).toMatchObject({ env_id: null, env_limit: 1 });
    for (let i = 0; i < 3; i++) {
      w.t.clock.advance(60_000);
      await pass();
    }
    const notes = await waitNotes(b.id);
    expect(notes).toHaveLength(2);
    expect(notes[1].body).toContain(`a manual run of`);

    expect(await desk(b.id)).toHaveLength(0);
    expect((await cardRow(b.id)).status).toBe('queued');
  });
});
