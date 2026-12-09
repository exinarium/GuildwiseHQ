import { randomUUID } from 'node:crypto';
import { POST_MERGE_IMAGES_CAPABILITY, POST_MERGE_UNITS_CAPABILITY } from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  applyPostMergeRunResult,
  imageSinceSha,
  onPostMergeRunFinished,
  postMergeRunOutcome,
  postMergeRunsOf,
  queuePostMergeRun,
} from '../src/commands/post-merge-suites.ts';
import { closeAdminPool, q as rawQ } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { freshState, hireDevopsEngineer } from './helpers/shifts.ts';
import { createWorld, type World } from './helpers/world.ts';

const q = async (sql: string, params?: unknown[]): Promise<any[]> => (await rawQ(sql, params)) as any[];

let w: World;
let r: FakeRunner;
let orgId: string;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  r = await w.connectRunner({
    capabilities: ['runs:1', POST_MERGE_UNITS_CAPABILITY, POST_MERGE_IMAGES_CAPABILITY],
  });
  orgId = (await q('SELECT org_id FROM projects WHERE id=$1', [w.projectId]))[0].org_id;
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

const ctx = () => w.t.app.ctx;
const IMAGE = () => ({
  name: 'video-worker',
  repoId: w.repoId,
  source: { from: 'dockerfile', dockerfile: 'Dockerfile', context: '.', buildArgs: {}, buildContexts: {} },
  minFreeGb: 10,
  timeoutMin: 30,
  checks: [{ name: 'weights', script: 'scripts/check.sh', args: [], files: [], shell: 'sh', timeoutMin: 5 }],
  confirmed: true,
});

const setConfig = (suites: unknown[], images: unknown[]) =>
  q(
    `UPDATE projects SET post_merge_units=true, post_merge_known_failures='[]'::jsonb,
        integration_tests = COALESCE(integration_tests, '{}'::jsonb) || jsonb_build_object('suites', $2::jsonb, 'images', $3::jsonb)
      WHERE id=$1`,
    [w.projectId, JSON.stringify(suites), JSON.stringify(images)],
  );

beforeEach(async () => {
  await freshState();
  await q('DELETE FROM post_merge_runs');
  await q('DELETE FROM post_merge_suite_bugs');
  await q('DELETE FROM test_suite_results WHERE post_merge_run_id IS NOT NULL');
  await setConfig([], [IMAGE()]);
});

const image = (
  outcome: 'passed' | 'failed' | 'could_not_run' | 'skipped',
  failing: { file: string; name: string; message?: string }[] = [],
  reason?: string,
) => ({
  name: 'video-worker',
  outcome,
  reason: reason ?? (outcome === 'passed' ? null : 'the image failed'),
  environment: null,
  durationMs: 100,
  sizeBytes: outcome === 'passed' ? 1000 : null,
  failing,
  outputTail: null,
  command: 'docker buildx build --iidfile x .',
});
const BUILD = { file: 'Dockerfile', name: 'build', message: 'RUN pip install failed' };
const WEIGHT = { file: 'scripts/check.sh', name: 'check weights', message: 'distutils-precedence.pth' };

let clock = 0;
async function finishedRun(o: { cardId: string; commit: string; images: unknown[] }) {
  const id = randomUUID();
  const at = new Date(Date.UTC(2026, 11, 1) + ++clock * 60_000);
  await q(
    `INSERT INTO post_merge_runs (id, org_id, project_id, repo_id, branch, card_id, card_ids, commit, ran_commit, status,
        workstation_id, suites, images, requested_at, finished_at)
     VALUES ($1,$2,$3,$4,'development',$5,ARRAY[$5]::uuid[],$6,$6,'done',$7,'[]'::jsonb,$8::jsonb,$9,$9)`,
    [id, orgId, w.projectId, w.repoId, o.cardId, o.commit, w.workstationId, JSON.stringify(o.images), at],
  );
  const outcome = await postMergeRunOutcome(ctx().pool, id);
  if (!outcome) throw new Error('no outcome');
  return outcome;
}
const run = async (o: Parameters<typeof finishedRun>[0]) => {
  const outcome = await finishedRun(o);
  await onPostMergeRunFinished(ctx(), outcome);
  return outcome;
};
const bugCards = () => q(`SELECT * FROM cards WHERE origin='post_merge_suite' ORDER BY created_at`);
const messages = (cardId: string) =>
  q(`SELECT body, data FROM thread_messages WHERE thread_id=$1 ORDER BY created_at`, [cardId]);
const envItems = () =>
  q(`SELECT * FROM desk_items WHERE subject_key LIKE 'post-merge-env:%' ORDER BY created_at`);

describe('an image-only repository', () => {
  it('queues a run with the image, a budget that includes its build and checks, and no sinceSha yet', async () => {
    const from = r.received.length;
    await queuePostMergeRun(ctx(), {
      orgId,
      projectId: w.projectId,
      repoId: w.repoId,
      branch: 'development',
      cardId: randomUUID(),
      commit: 'aaaa1111',
      workstationId: w.workstationId,
    });
    const cmd = (await r.waitFor('command', (f) => f.command === 'postmerge.run', 3000, from)) as any;
    expect(cmd.payload.suites).toEqual([]);
    expect(cmd.payload.images.map((i: any) => i.name)).toEqual(['video-worker']);
    expect(cmd.payload.images[0].sinceSha).toBeNull();
    const [row] = await q('SELECT run_budget_ms FROM post_merge_runs WHERE id=$1', [cmd.payload.runId]);
    expect(Number(row.run_budget_ms)).toBeGreaterThanOrEqual((30 + 5) * 60_000);
  });

  it('nothing is queued when the repository has neither suites nor images', async () => {
    await setConfig([], []);
    await queuePostMergeRun(ctx(), {
      orgId,
      projectId: w.projectId,
      repoId: w.repoId,
      branch: 'development',
      cardId: randomUUID(),
      commit: 'bbbb2222',
      workstationId: w.workstationId,
    });
    expect(await q('SELECT 1 FROM post_merge_runs')).toHaveLength(0);
  });
});

describe('sinceSha', () => {
  it('starts at the newest evaluated build of the image, else the previous finished run', async () => {
    const c = randomUUID();
    expect(
      await imageSinceSha(ctx().pool, w.projectId, w.repoId, 'development', 'video-worker', c),
    ).toBeNull();
    await finishedRun({ cardId: c, commit: 'c1', images: [image('passed')] });
    await finishedRun({ cardId: c, commit: 'c2', images: [image('skipped')] });
    // c2 never evaluated the image: the range starts at c1
    expect(await imageSinceSha(ctx().pool, w.projectId, w.repoId, 'development', 'Video-Worker', c)).toBe(
      'c1',
    );
    await finishedRun({ cardId: c, commit: 'c3', images: [image('failed', [BUILD])] });
    expect(await imageSinceSha(ctx().pool, w.projectId, w.repoId, 'development', 'video-worker', c)).toBe(
      'c3',
    );
    // an image never evaluated falls back to the previous finished run
    expect(await imageSinceSha(ctx().pool, w.projectId, w.repoId, 'development', 'other', c)).toBe('c3');
  });
});

describe('results are recorded as kind image rows', () => {
  it('a failed image writes one row; a skipped image writes none', async () => {
    const from = r.received.length;
    await queuePostMergeRun(ctx(), {
      orgId,
      projectId: w.projectId,
      repoId: w.repoId,
      branch: 'development',
      cardId: randomUUID(),
      commit: 'dddd4444',
      workstationId: w.workstationId,
    });
    const cmd = (await r.waitFor('command', (f) => f.command === 'postmerge.run', 3000, from)) as any;
    await applyPostMergeRunResult(ctx(), w.workstationId, cmd.commandId, cmd.payload, true, {
      runId: cmd.payload.runId,
      status: 'done',
      commit: 'dddd4444',
      reason: null,
      reasonKind: null,
      durationMs: 10,
      suites: [],
      images: [image('failed', [WEIGHT])],
    });
    const rows = await q(
      'SELECT kind, status, outcome, failures FROM test_suite_results WHERE post_merge_run_id=$1',
      [cmd.payload.runId],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'image', status: 'failed', outcome: 'failed' });
    expect(rows[0].failures).toEqual(['scripts/check.sh > check weights']);
  });
});

describe('a failing image goes through the bug-card rule with the image as the suite', () => {
  it('opens one card; a second failing build only comments; green again comments', async () => {
    const m = await w.card({ title: 'Touches Dockerfile' });
    await run({ cardId: m.id, commit: 'e1', images: [image('failed', [BUILD])] });
    let cards = await bugCards();
    expect(cards).toHaveLength(1);
    expect(String(cards[0].fields.context)).toContain('video-worker');
    await run({ cardId: m.id, commit: 'e2', images: [image('failed', [BUILD])] });
    cards = await bugCards();
    expect(cards).toHaveLength(1);
    const before = (await messages(cards[0].id)).length;
    await run({ cardId: m.id, commit: 'e3', images: [image('failed', [BUILD, WEIGHT])] });
    expect(await bugCards()).toHaveLength(1);
    const msgs = await messages(cards[0].id);
    expect(msgs.length).toBe(before + 1);
    expect(msgs[msgs.length - 1].body).toContain('check weights');
    await run({ cardId: m.id, commit: 'e4', images: [image('passed')] });
    const last = (await messages(cards[0].id)).pop();
    expect(last?.body).toContain('e4');
    expect(await bugCards()).toHaveLength(1);
  });

  it('an image that could not run raises one DevOps Desk item and no bug card', async () => {
    await hireDevopsEngineer(w);
    const m = await w.card({ title: 'Touches Dockerfile' });
    await run({
      cardId: m.id,
      commit: 'f1',
      images: [image('could_not_run', [], 'Docker did not answer: cannot connect')],
    });
    expect(await bugCards()).toHaveLength(0);
    const items = await envItems();
    expect(items).toHaveLength(1);
    expect(items[0].subject_key).toBe(`post-merge-env:${w.projectId}:${w.repoId}:video-worker`);
    expect(items[0].body).toContain('Docker did not answer');
  });

  it('a skipped image raises nothing', async () => {
    const m = await w.card({ title: 'x' });
    await run({ cardId: m.id, commit: 'g1', images: [image('skipped', [], 'Docker is off')] });
    expect(await bugCards()).toHaveLength(0);
    expect(await envItems()).toHaveLength(0);
  });
});

describe('the project page', () => {
  it('shows the newest entry per image, else not built yet', async () => {
    let page = await postMergeRunsOf(ctx().pool, w.projectId);
    expect(page.repos[0]?.latest).toBeNull();
    const m = await w.card({ title: 'x' });
    await run({ cardId: m.id, commit: 'h1', images: [image('failed', [BUILD])] });
    await run({ cardId: m.id, commit: 'h2', images: [image('skipped', [], 'Docker is off')] });
    page = await postMergeRunsOf(ctx().pool, w.projectId);
    const dev = page.repos.find((x) => x.branch === 'development');
    expect(dev?.latest?.images ?? []).toHaveLength(1);
    expect(dev?.latest?.images?.[0]).toMatchObject({
      name: 'video-worker',
      outcome: 'failed',
      shortCommit: 'h1',
    });
    await setConfig([], [IMAGE(), { ...IMAGE(), name: 'renderer' }]);
    page = await postMergeRunsOf(ctx().pool, w.projectId);
    const imgs = page.repos.find((x) => x.branch === 'development')?.latest?.images ?? [];
    expect(imgs.find((i) => i.name === 'renderer')?.outcome).toBe('not_built');
  });
});
