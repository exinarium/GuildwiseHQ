import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { RunnerHandlers } from '../src/runner-gateway/handlers.ts';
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
const CAPS = ['runs:1', 'runs:2', 'runs:3'];

let w: World;
let r: FakeRunner;
let p: ReturnType<typeof leanPipeline>;
vi.setConfig({ testTimeout: 240_000, hookTimeout: 240_000 });
beforeAll(async () => {
  w = await createWorld({
    env: { AOM_FIRST_RUN_HIRE_CAP: 'false' },
    project: { workflowKey: 'code' },
    lean: true,
    integrationTests: 'off',
  });
  r = await w.connectRunner({ capabilities: CAPS });
  p = leanPipeline(w, r);
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});
afterEach(() => {
  vi.restoreAllMocks();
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
const stopsOf = (envId: string) =>
  r.of('command').filter((f) => f.command === 'run.stop' && f.payload.envId === envId);
const stopRows = (envId: string) =>
  q(`SELECT status FROM runner_commands WHERE type='run.stop' AND payload->>'envId'=$1`, [envId]);
const RUN_FAILED = { detail: 'gone', environment: { problem: 'run_failed', detail: 'gone' } };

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

/** A card in Test with a healthy environment and a started tester shift. */
async function testerOnHealthyEnv() {
  const a = await cardInTestDeploy();
  await pass();
  const env = await envOf(a.id);
  await status(env.id, 'healthy', { sources: [{ repoId: w.repoId, commit: SHA1 }] });
  await pass();
  await until(async () => (await cardRow(a.id)).stage === 'test', 5000, 'A in Test');
  const start = await p.next('Tess');
  await p.startShift(r, start, SHA1);
  return { a, env, start };
}

describe('a tester rejection delivers what it queued, at once', () => {
  it('a full workstation: run.stop goes out with the rejection, no other trigger', async () => {
    await setMax(2);
    const a = await cardInTestDeploy();
    await pass();
    const envA = await envOf(a.id);
    await status(envA.id, 'healthy', { sources: [{ repoId: w.repoId, commit: SHA1 }] });
    await pass();
    await until(async () => (await cardRow(a.id)).stage === 'test', 5000, 'A in Test');
    const c = await cardInTestDeploy();
    await pass();
    expect(await envOf(c.id)).toMatchObject({ state: 'requested' });
    await setMax(1);
    const start = await p.next('Tess');
    await p.startShift(r, start, SHA1);

    const from = r.received.length;
    r.rejected(start.shiftId, 'environment_not_ready', RUN_FAILED);
    // nothing else is sent: no report, no reconnect, no scheduler tick
    await r.waitFor('command', (f) => f.command === 'run.stop' && f.payload.envId === envA.id, 5000, from);
    expect(stopsOf(envA.id)).toHaveLength(1);
    expect((await stopRows(envA.id)).map((x) => x.status)).toEqual(['sent']);
  });

  it('the DevOps path: the stop of the old environment and the start of the new one both go out', async () => {
    const { a, env, start } = await testerOnHealthyEnv();
    const from = r.received.length;
    r.rejected(start.shiftId, 'environment_not_ready', RUN_FAILED);
    await r.waitFor('command', (f) => f.command === 'run.stop' && f.payload.envId === env.id, 5000, from);
    const fresh = await until(
      async () => {
        const e = await envOf(a.id);
        return e && e.id !== env.id ? e : undefined;
      },
      5000,
      'a new environment',
    );
    await r.waitFor('command', (f) => f.command === 'run.start' && f.payload.envId === fresh.id, 5000, from);
    expect(stopsOf(env.id)).toHaveLength(1);
  });

  it('an empty repository on the same rejection: each command is sent once', async () => {
    const { env, start } = await testerOnHealthyEnv();
    const from = r.received.length;
    r.rejected(start.shiftId, 'environment_not_ready', {
      ...RUN_FAILED,
      branchProblem: { base: 'main', defaultBranch: 'master', branches: [], emptyRepository: true },
    });
    await r.waitFor('command', (f) => f.command === 'run.stop' && f.payload.envId === env.id, 5000, from);
    await r.barrier();
    expect(stopsOf(env.id)).toHaveLength(1);
  });

  it('a rejection that queues no command makes no delivery call', async () => {
    const { start } = await testerOnHealthyEnv();
    const spy = vi.spyOn(RunnerHandlers.prototype, 'deliverPending');
    const from = r.received.length;
    r.rejected(start.shiftId, 'internal', { detail: 'boom' });
    await until(
      async () => (await q('SELECT 1 FROM shifts WHERE id=$1 AND status=$2', [start.shiftId, 'ended']))[0],
      5000,
      'shift ended',
    );
    await r.barrier();
    expect(spy).not.toHaveBeenCalled();
    expect(
      r.received.slice(from).filter((f: any) => f.type === 'command' && f.command === 'run.stop'),
    ).toEqual([]);
  });

  it('a rejection that fails to commit sends no run.stop', async () => {
    const { env, start } = await testerOnHealthyEnv();
    await q(`CREATE OR REPLACE FUNCTION reject_delivery_test_refuse() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.type = 'ShiftEnded' AND NEW.payload->>'shiftId' = '${start.shiftId}' THEN
          RAISE EXCEPTION 'refused by the test';
        END IF;
        RETURN NEW;
      END $$`);
    await q(`CREATE TRIGGER reject_delivery_test_refuse BEFORE INSERT ON events
      FOR EACH ROW EXECUTE FUNCTION reject_delivery_test_refuse()`);
    try {
      const from = r.received.length;
      r.rejected(start.shiftId, 'environment_not_ready', RUN_FAILED);
      await r.barrier();
      expect(
        r.received.slice(from).filter((f: any) => f.type === 'command' && f.command === 'run.stop'),
      ).toEqual([]);
      expect(await stopRows(env.id)).toEqual([]);
      expect((await envOf(env.card_id)).stop_requested_at).toBeNull();
      expect((await q('SELECT status FROM shifts WHERE id=$1', [start.shiftId]))[0].status).not.toBe('ended');
    } finally {
      await q('DROP TRIGGER IF EXISTS reject_delivery_test_refuse ON events');
      await q('DROP FUNCTION IF EXISTS reject_delivery_test_refuse()');
    }
  });

  it('a delivery that fails does not undo the rejection; the stop stays pending and goes out on reconnect', async () => {
    const { env, start } = await testerOnHealthyEnv();
    vi.spyOn(RunnerHandlers.prototype, 'deliverPending').mockRejectedValueOnce(new Error('offline'));
    r.rejected(start.shiftId, 'environment_not_ready', RUN_FAILED);
    await until(
      async () => (await q('SELECT 1 FROM shifts WHERE id=$1 AND status=$2', [start.shiftId, 'ended']))[0],
      5000,
      'shift ended',
    );
    await r.barrier();
    expect((await stopRows(env.id)).map((x) => x.status)).toEqual(['pending']);
    expect(stopsOf(env.id)).toHaveLength(0);

    vi.restoreAllMocks();
    r.close();
    r = await w.connectRunner({ capabilities: CAPS });
    await r.barrier();
    await r.waitFor('command', (f) => f.command === 'run.stop' && f.payload.envId === env.id);
  });
});
