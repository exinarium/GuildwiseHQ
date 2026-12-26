import { randomUUID } from 'node:crypto';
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
import { envLabelOf, refreshCiBlockNotice } from '../src/delivery/ci-gate.ts';
import { applyCiRunResult } from '../src/delivery/ci-runs.ts';
import { requestDeployRun } from '../src/delivery/runs.ts';
import { ciBlockedRepos, getDeskDto } from '../src/queries/desk.ts';
import { keepOnline } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { type DeliveryWorld, deliveryWorld, P5_RECIPE_YAML, parseFixture } from './helpers/delivery.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { ok } from './helpers/world.ts';

/** "<Env> is blocked: CI fails in …": the environment label of the guided setup, and the Desk item's structured data. */
let d: DeliveryWorld;
let r: FakeRunner;
let repoName: string;
const SHA_A = 'd4'.repeat(20);

const RECIPE = P5_RECIPE_YAML.replace(
  /releasedBy: auto\n {4}gate: none/,
  'releasedBy: auto\n    gate:\n      requires:\n        - { checksPassed: ci, sameCommit: true }',
).replace('trigger: after_merge', 'trigger: on_request');

const ctx = () => d.w.t.app.ctx;
const setSetup = (setup: unknown) =>
  q('UPDATE delivery_recipes SET setup=$2::jsonb WHERE project_id=$1', [
    d.w.projectId,
    setup === null ? null : JSON.stringify(setup),
  ]);
const setupWith = (environments: unknown[]) => ({ version: 1, generator: 'setup-1.4', environments });
const desk = async () =>
  (await ok<any>(d.w.t.req('GET', '/api/desk', { cookie: d.w.owner.cookie }))).items as any[];
const ciItem = async () => (await desk()).find((i) => i.subkind === 'ci_blocked');

const failedJob: CiJobResult = {
  name: 'test',
  status: 'failed',
  durationMs: 1500,
  summary: '1 test failed',
  failingStep: { index: 0, name: 'Unit tests', command: 'pnpm test' },
  steps: [{ name: 'Unit tests', status: 'failed', exitCode: 1, durationMs: 1500 }],
  logTail: ['FAIL src/a.test.ts'],
  logPath: '/tmp/x.log',
  services: [],
  secrets: [],
};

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

describe('envLabelOf', () => {
  it('returns the label of the environment in the guided setup, trimmed', async () => {
    await setSetup(
      setupWith([
        { name: 'prod', label: 'Live site' },
        { name: 'local', label: '  UAT ' },
      ]),
    );
    expect(await envLabelOf(ctx().pool, d.w.projectId, 'local')).toBe('UAT');
    expect(await envLabelOf(ctx().pool, d.w.projectId, 'prod')).toBe('Live site');
  });

  it('returns null when the setup lists only other environments, or this one without a label', async () => {
    await setSetup(setupWith([{ name: 'prod', label: 'Live site' }]));
    expect(await envLabelOf(ctx().pool, d.w.projectId, 'local')).toBeNull();
    await setSetup(setupWith([{ name: 'local' }]));
    expect(await envLabelOf(ctx().pool, d.w.projectId, 'local')).toBeNull();
    await setSetup(setupWith([{ name: 'local', label: '   ' }]));
    expect(await envLabelOf(ctx().pool, d.w.projectId, 'local')).toBeNull();
    await setSetup(setupWith([null, 'local', { name: 'local', label: 42 }]));
    expect(await envLabelOf(ctx().pool, d.w.projectId, 'local')).toBeNull();
  });

  it('returns null when the setup is empty or of an odd shape, or the project has no recipe', async () => {
    await setSetup(null);
    expect(await envLabelOf(ctx().pool, d.w.projectId, 'local')).toBeNull();
    await setSetup({ version: 1, environments: 'local' });
    expect(await envLabelOf(ctx().pool, d.w.projectId, 'local')).toBeNull();
    await setSetup(['local']);
    expect(await envLabelOf(ctx().pool, d.w.projectId, 'local')).toBeNull();
    expect(await envLabelOf(ctx().pool, randomUUID(), 'local')).toBeNull();
  });
});

describe('GET /api/desk for a ci_blocked item', () => {
  it('titles the item with the setup label and forwards the project, environment and failing repositories', async () => {
    await setSetup(setupWith([{ name: 'local', label: 'UAT' }]));
    await requestDeployRun(ctx(), {
      projectId: d.w.projectId,
      env: 'local',
      commit: SHA_A,
      trigger: 'request',
      requester: { kind: 'owner', id: d.w.owner.id, name: 'Owner', provenance: 'session' },
    });
    const cmd = (
      (await q(`SELECT id, payload FROM runner_commands WHERE type='ci.run' ORDER BY created_at`)) as any[]
    )
      .filter((c) => c.payload.commit === SHA_A)
      .at(-1);
    expect(cmd).toBeDefined();
    await applyCiRunResult(ctx(), d.w.workstationId, cmd.id, cmd.payload, true, {
      runId: cmd.payload.runId,
      outcome: 'failed',
      error: null,
      commit: SHA_A,
      sha256: cmd.payload.sha256,
      jobs: [failedJob],
      durationMs: 2000,
    });

    const item = await ciItem();
    expect(item).toBeDefined();
    expect(item.title).toContain(`UAT is blocked: CI fails in ${repoName} on ${SHA_A.slice(0, 7)}`);
    expect(item.data).toMatchObject({ projectId: d.w.projectId, env: 'local' });
    expect(item.data.repos).toHaveLength(1);
    const repo = item.data.repos[0];
    expect(repo).toMatchObject({
      repoName,
      commit: SHA_A,
      state: expect.any(String),
      link: expect.stringMatching(/^\/p\/TOY\/environments#ci-/),
    });
    expect(repo.jobs).toEqual([
      {
        name: 'test',
        status: 'failed',
        summary: '1 test failed',
        failingStep: { name: 'Unit tests', command: 'pnpm test' },
        logTail: ['FAIL src/a.test.ts'],
      },
    ]);
    // internal ids stay on the server
    expect(item.data).not.toHaveProperty('runId');
    expect(repo).not.toHaveProperty('repoId');
    expect(repo).not.toHaveProperty('ciRunId');
  });

  it('without a label in the setup, the refreshed title uses the environment name', async () => {
    await setSetup(setupWith([{ name: 'local' }]));
    await refreshCiBlockNotice(ctx(), d.w.projectId, 'local');
    const item = await ciItem();
    expect(item.title).toContain(`: local is blocked: CI fails in ${repoName} on ${SHA_A.slice(0, 7)}`);
    expect(item.title).not.toContain('null');
    await setSetup(null);
    await refreshCiBlockNotice(ctx(), d.w.projectId, 'local');
    expect((await ciItem()).title).toContain(': local is blocked: CI fails in');
  });

  it('recommends the open fix card of the failing streak, and nothing once it is cancelled or absent', async () => {
    expect((await ciItem()).data.fixCards).toBeUndefined();
    let streak = (
      await q(`SELECT streak_id FROM ci_streaks WHERE project_id=$1 AND env='local' AND closed_at IS NULL`, [
        d.w.projectId,
      ])
    )[0]?.streak_id as string | undefined;
    if (!streak) {
      streak = randomUUID();
      await q(`INSERT INTO ci_streaks (streak_id, project_id, env, opened_at) VALUES ($1,$2,'local',now())`, [
        streak,
        d.w.projectId,
      ]);
    }
    const card = await d.w.card({ title: 'Fix CI: unit tests' });
    const ref = (await q('SELECT ref FROM cards WHERE id=$1', [card.id]))[0]!.ref as string;
    await q(
      `INSERT INTO ci_fix_cards (streak_id, project_id, env, card_id, created_at) VALUES ($1,$2,'local',$3,now())`,
      [streak, d.w.projectId, card.id],
    );
    const item = await ciItem();
    expect(item.data.fixCards).toEqual([{ ref, title: 'Fix CI: unit tests', status: expect.any(String) }]);
    const single = await getDeskDto(ctx().pool, d.w.owner.id, item.id);
    expect(single?.data?.fixCards).toHaveLength(1);
    await q(`UPDATE cards SET status='cancelled' WHERE id=$1`, [card.id]);
    expect((await ciItem()).data.fixCards).toBeUndefined();
  });

  it('leaves the data of other subkinds as before', async () => {
    const orgId = d.orgId;
    const withData = randomUUID();
    const without = randomUUID();
    await q(
      `INSERT INTO desk_items (id, org_id, project_id, kind, subkind, status, title, data, created_at, updated_at)
       VALUES ($1,$2,$3,'alert','workstation_offline','open','Workstation offline',$4::jsonb, now(), now())`,
      [
        withData,
        orgId,
        d.w.projectId,
        JSON.stringify({ workstationId: d.w.workstationId, repos: [{ x: 1 }] }),
      ],
    );
    await q(
      `INSERT INTO desk_items (id, org_id, project_id, kind, subkind, status, title, data, created_at, updated_at)
       VALUES ($1,$2,$3,'alert','some_notice','open','Some notice',$4::jsonb, now(), now())`,
      [
        without,
        orgId,
        d.w.projectId,
        JSON.stringify({ projectId: d.w.projectId, repos: [{ repoName: 'x' }] }),
      ],
    );
    const items = await desk();
    expect(items.find((i) => i.id === withData)?.data).toEqual({ workstationId: d.w.workstationId });
    const plain = items.find((i) => i.id === without);
    expect(plain).toBeDefined();
    expect(plain).not.toHaveProperty('data');
  });
});

describe('ciBlockedRepos', () => {
  it('keeps only the fields the block reads, with defaults for odd values, and caps the lists', () => {
    const out = ciBlockedRepos([
      null,
      'x',
      {
        repoName: 'core',
        commit: 'abc',
        state: 'failed',
        link: '/p/K/environments#ci-core',
        repoId: 'secret',
        jobs: [
          { name: 'Lint', status: 'failed', summary: 7, failingStep: 'odd', logTail: ['a', 3, 'b'] },
          ...Array.from({ length: 30 }, (_, i) => ({ name: `j${i}` })),
        ],
      },
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]).not.toHaveProperty('repoId');
    expect(out[0]!.jobs).toHaveLength(20);
    expect(out[0]!.jobs[0]).toEqual({
      name: 'Lint',
      status: 'failed',
      summary: '',
      failingStep: null,
      logTail: ['a', 'b'],
    });
    expect(out[0]!.jobs[1]).toEqual({ name: 'j0', status: '', summary: '', failingStep: null, logTail: [] });
    expect(ciBlockedRepos(undefined)).toEqual([]);
    expect(ciBlockedRepos(Array.from({ length: 40 }, () => ({})))).toHaveLength(20);
  });
});
