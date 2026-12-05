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

/** The failing CI streak of an environment: one per streak, kept across failing commits, closed on a pass. */
let d: DeliveryWorld;
let r: FakeRunner;
let repoName: string;
const SHA_A = 'a7'.repeat(20);
const SHA_B = 'b8'.repeat(20);
const SHA_C = 'c9'.repeat(20);

const RECIPE = P5_RECIPE_YAML.replace(
  /releasedBy: auto\n {4}gate: none/,
  'releasedBy: auto\n    gate:\n      requires:\n        - { checksPassed: ci, sameCommit: true }',
).replace('trigger: after_merge', 'trigger: on_request');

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
const deploy = (commit: string) =>
  requestDeployRun(ctx(), {
    projectId: d.w.projectId,
    env: 'local',
    commit,
    trigger: 'request',
    requester: { kind: 'owner', id: d.w.owner.id, name: 'Owner', provenance: 'session' },
  });
const streaks = () =>
  q(
    `SELECT streak_id, desk_item_id, closed_at, close_reason FROM ci_streaks WHERE project_id=$1 ORDER BY opened_at`,
    [d.w.projectId],
  ) as Promise<any[]>;
const openItem = async () =>
  (
    await q(`SELECT id FROM desk_items WHERE subject_key=$1 AND status='open'`, [
      `ci_blocked:${d.w.projectId}:local`,
    ])
  )[0] as { id: string } | undefined;

const job = (status: 'passed' | 'failed'): CiJobResult => ({
  name: 'test',
  status,
  durationMs: 1500,
  summary: status,
  failingStep: status === 'failed' ? { index: 0, name: 'Unit tests', command: 'pnpm test' } : null,
  steps: [{ name: 'Unit tests', status, exitCode: status === 'passed' ? 0 : 1, durationMs: 1500 }],
  logTail: ['FAIL src/a.test.ts'],
  logPath: '/tmp/x.log',
  services: [],
  secrets: [],
});

async function finish(commit: string, outcome: 'passed' | 'failed') {
  const cmds = (
    await q(`SELECT id, payload FROM runner_commands WHERE type='ci.run' ORDER BY created_at`)
  ).filter((c: any) => c.payload.commit === commit) as any[];
  const cmd = cmds.at(-1);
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

describe('the failing CI streak', () => {
  it('a failing hold opens one streak linked to the Desk item', async () => {
    await deploy(SHA_A);
    expect(await streaks()).toHaveLength(0);
    await finish(SHA_A, 'failed');
    const s = await streaks();
    expect(s).toHaveLength(1);
    expect(s[0].closed_at).toBeNull();
    expect(s[0].desk_item_id).toBe((await openItem())?.id);
  });

  it('a further failing commit keeps the same streak', async () => {
    await deploy(SHA_B);
    await finish(SHA_B, 'failed');
    const s = await streaks();
    expect(s).toHaveLength(1);
    expect(s[0].closed_at).toBeNull();
  });

  it('an acknowledged Desk item raised again keeps the streak and follows the new item', async () => {
    const before = await openItem();
    await q(`UPDATE desk_items SET status='answered' WHERE id=$1`, [before!.id]);
    const { refreshCiBlockNotice } = await import('../src/delivery/ci-gate.ts');
    await refreshCiBlockNotice(ctx(), d.w.projectId, 'local');
    const after = await openItem();
    expect(after?.id).toBeDefined();
    expect(after?.id).not.toBe(before?.id);
    const s = await streaks();
    expect(s).toHaveLength(1);
    expect(s[0].desk_item_id).toBe(after?.id);
  });

  it('a pass closes the streak as passed, and the Desk item note is exactly "CI passes again" without a fix card', async () => {
    const item = await openItem();
    await deploy(SHA_C);
    await finish(SHA_C, 'passed');
    const s = await streaks();
    expect(s).toHaveLength(1);
    expect(s[0]).toMatchObject({ close_reason: 'passed' });
    expect(s[0].closed_at).not.toBeNull();
    const resolved = await q(
      `SELECT payload FROM events WHERE type='DeskItemResolved' AND payload->>'deskItemId'=$1`,
      [item!.id],
    );
    expect((resolved[0] as any).payload.note).toBe('CI passes again');
  });
});
