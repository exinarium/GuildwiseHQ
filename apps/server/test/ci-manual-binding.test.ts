import {
  CI_CHECKS_CAPABILITY,
  CI_RUN_CAPABILITY,
  type CiDefinition,
  type CiInspectResult,
  type CiJobResult,
  ciFileHash,
  ciFilePath,
  serializeCiDefinition,
} from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { observeCi } from '../src/delivery/ci-checks.ts';
import { applyCiRunResult } from '../src/delivery/ci-runs.ts';
import { requestDeployRun } from '../src/delivery/runs.ts';
import { keepOnline } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { type DeliveryWorld, deliveryWorld, P5_RECIPE_YAML, parseFixture } from './helpers/delivery.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { ok } from './helpers/world.ts';

/**
 * Run CI now and the fix card for an environment whose recipe has no CI gate of its own, but an organization rule (a
 * gate binding) requires CI. Its own world: the organization-wide binding must not reach other test files.
 */
let d: DeliveryWorld;
let r: FakeRunner;
let repoName: string;
const SHA_A = 'e1'.repeat(20);
const SHA_B = 'f2'.repeat(20);

// the recipe's own gate stays `none`
const RECIPE = P5_RECIPE_YAML.replace('trigger: after_merge', 'trigger: on_request');

beforeAll(async () => {
  d = await deliveryWorld();
  r = await d.w.connectRunner({
    capabilities: ['ceo:1', 'delivery:1', CI_CHECKS_CAPABILITY, CI_RUN_CAPABILITY],
  });
  await keepOnline(d.w);
  await q(`UPDATE workstation_capabilities SET capabilities=$2::text[] WHERE workstation_id=$1`, [
    d.w.workstationId,
    ['ceo:1', 'delivery:1', CI_CHECKS_CAPABILITY, CI_RUN_CAPABILITY],
  ]);
  const o = await d.observe(parseFixture(RECIPE));
  await ok(d.approve(o.hash));
  await ok(
    d.w.t.req('PUT', `/api/projects/${d.w.projectId}/delivery/mode`, {
      cookie: d.w.owner.cookie,
      body: { mode: 'recipe' },
    }),
  );
  repoName = (await q('SELECT name FROM project_repos WHERE id=$1', [d.w.repoId]))[0]!.name as string;
  const def: CiDefinition = {
    version: 1,
    repo: repoName,
    jobs: [{ name: 'test', services: [], secrets: [], steps: [{ name: 'Unit tests', run: 'pnpm test' }] }],
  };
  const sha256 = ciFileHash(serializeCiDefinition(def));
  const inspected: CiInspectResult = {
    ok: true,
    vaultCommit: null,
    files: [{ path: ciFilePath(repoName), sha256, definition: def, secret: null }],
  };
  await observeCi(ctx(), d.w.projectId, inspected, d.w.workstationId);
  await ok(
    d.w.t.req('POST', `/api/projects/${d.w.projectId}/ci-checks/${d.w.repoId}/approve`, {
      cookie: d.w.owner.cookie,
      body: { sha256 },
    }),
  );
  vi.spyOn(ctx().services.commitProbe, 'probe').mockImplementation(async (_ws, req) => ({
    kind: 'commit',
    sha: req.sha ?? SHA_A,
    shortSha: (req.sha ?? SHA_A).slice(0, 7),
    subject: null,
    author: null,
    committedAt: null,
    ...(req.submodules ? { submodules: [] } : {}),
  }));
});
afterAll(async () => {
  vi.restoreAllMocks();
  r.close();
  await d.w.t.close();
  await closeAdminPool();
});

const ctx = () => d.w.t.app.ctx;
const owner = (method: string, url: string, body?: unknown) =>
  d.w.t.req(method, url, { cookie: d.w.owner.cookie, ...(body === undefined ? {} : { body }) });
const base = () => `/api/projects/${d.w.projectId}/delivery/environments/local/ci`;
const status = async () =>
  (await ok(owner('GET', `/api/projects/${d.w.projectId}/environments/status`))).environments.find(
    (e: any) => e.env === 'local',
  );
const ciCommands = async (commit: string) =>
  (await q(`SELECT id, payload FROM runner_commands WHERE type='ci.run' ORDER BY created_at`)).filter(
    (c: any) => c.payload.commit === commit,
  ) as any[];

const job = (status: 'passed' | 'failed'): CiJobResult => ({
  name: 'test',
  status,
  durationMs: 1500,
  summary: status === 'failed' ? '1 test failed' : 'ok',
  failingStep: status === 'failed' ? { index: 0, name: 'Unit tests', command: 'pnpm test' } : null,
  steps: [{ name: 'Unit tests', status, exitCode: status === 'passed' ? 0 : 1, durationMs: 1500 }],
  logTail: ['FAIL src/a.test.ts'],
  logPath: '/tmp/x.log',
  services: [],
  secrets: [],
});

async function finish(commit: string, outcome: 'passed' | 'failed') {
  const cmd = (await ciCommands(commit)).at(-1);
  expect(cmd).toBeDefined();
  await applyCiRunResult(ctx(), d.w.workstationId, cmd.id, cmd.payload, true, {
    runId: cmd.payload.runId,
    outcome,
    error: null,
    commit: cmd.payload.commit,
    sha256: cmd.payload.sha256,
    jobs: [job(outcome)],
    durationMs: 2000,
  });
}

describe('CI required only by an organization rule', () => {
  it('without the rule, the environment offers no Run CI now', async () => {
    expect((await status()).ciManual).toBeNull();
  });

  it('with a gate binding that requires CI, Run CI now and the fix card are offered and work', async () => {
    await ok(
      owner('PUT', '/api/delivery/presets', {
        name: 'ci_required',
        gate: { requires: [{ checksPassed: 'ci', sameCommit: true }] },
      }),
    );
    await ok(
      owner('PUT', '/api/delivery/bindings', {
        projectId: d.w.projectId,
        envMatch: '*',
        preset: 'ci_required',
      }),
    );
    const s = await status();
    expect(s.ciManual).toMatchObject({ requiresCi: true, canRunCi: true });

    const run = await ok(owner('POST', `${base()}/run`), 202);
    expect(run).toMatchObject({ alreadyRunning: false });
    expect(run.targets[0]).toMatchObject({ repoName, state: 'started' });
    await finish(run.commit, 'passed');

    // a held deploy whose CI fails: the fix card is created
    await requestDeployRun(ctx(), {
      projectId: d.w.projectId,
      env: 'local',
      commit: SHA_B,
      trigger: 'request',
      requester: { kind: 'owner', id: d.w.owner.id, name: 'Owner', provenance: 'session' },
    });
    await finish(SHA_B, 'failed');
    expect((await status()).ciManual.streak).not.toBeNull();
    const card = await ok(owner('POST', `${base()}/fix-card`, {}), 201);
    expect(card.created).toBe(true);
    expect(card.cards).toHaveLength(1);
  });
});
