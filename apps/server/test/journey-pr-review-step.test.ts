import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { prNumberOf, settleJourneyReviewSteps, stepOutcomeOf } from '../src/journeys/pr-review-step.ts';
import { journeyTick } from '../src/journeys/tick.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

let w: World;
const ctx = () => w.t.app.ctx;
const asOwner = (method: string, url: string, body?: unknown, expected = 200) =>
  ok<any>(
    w.t.req(method, url, { cookie: w.owner.cookie, ...(body !== undefined ? { body } : {}) }),
    expected,
  );
const tick = async (n = 2) => {
  for (let i = 0; i < n; i++) await journeyTick(ctx(), { projectId: w.projectId });
};
const manual = (id: string) => ({ kind: 'wait', id, label: id });
const create = async (first: string, steps: unknown[], handoffs: unknown[]) =>
  (
    await asOwner(
      'POST',
      '/api/journeys',
      {
        projectId: w.projectId,
        definition: { name: 'Review', recordType: 'client', firstStepId: first, steps, handoffs },
      },
      201,
    )
  ).id as string;
const start = async (journeyId: string) =>
  (
    await asOwner(
      'POST',
      '/api/journey-instances',
      { journeyId, record: { type: 'client', displayName: 'Ann' } },
      201,
    )
  ).id as string;
const inst = async (id: string) => (await q('SELECT * FROM journey_instances WHERE id=$1', [id]))[0] as any;
const handoffs = (from: string) => [
  { id: 'h1', from, on: 'done', to: 'after' },
  { id: 'h2', from, on: 'failed', to: 'failed' },
];
const linkRequest = async (instanceId: string, state: string) => {
  const id = randomUUID();
  await q(
    `INSERT INTO pr_review_requests (id, project_id, project_repo_id, dedupe_key, source, pickup, cap_class, target,
       state, journey_instance_id, journey_visit, requested_at, ended_at)
     VALUES ($1,$2,$3,$4,'journey_step','direct','auto',$5,$6,$7,1,now(),now())`,
    [
      id,
      w.projectId,
      w.repoId,
      `${w.repoId}:range:main:${randomUUID()}`,
      JSON.stringify({
        kind: 'commit_range',
        branch: 'main',
        baseSha: null,
        headSha: 'a'.repeat(40),
        mergedPr: null,
      }),
      state,
      instanceId,
    ],
  );
  await q(
    `INSERT INTO pr_review_step_waits (instance_id, visit, request_id, project_id, created_at)
     VALUES ($1,1,$2,$3,now())`,
    [instanceId, id, w.projectId],
  );
};
const reviewStep = (id: string) => ({
  kind: 'pr_review',
  id,
  label: 'Review',
  source: { from: 'branch', repoId: w.repoId, branch: 'main' },
});

beforeAll(async () => {
  w = await createWorld();
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});

describe('Review on GitHub step', () => {
  it('reads the pull request number from its URL', () => {
    expect(prNumberOf('https://github.com/o/r/pull/42')).toBe(42);
    expect(prNumberOf('https://github.com/o/r/pull/42/files')).toBe(42);
    expect(prNumberOf('https://github.com/o/r/commit/abc')).toBeNull();
  });

  it('findings never decide: posted (also unchanged) continues done, a run or post failure continues failed', () => {
    expect(stepOutcomeOf('posted')).toBe('done');
    expect(stepOutcomeOf('failed')).toBe('failed');
    expect(stepOutcomeOf('skipped')).toBe('failed');
    expect(stepOutcomeOf('queued')).toBeNull();
    expect(stepOutcomeOf('started')).toBeNull();
  });

  it('a change that cannot be reviewed fails the step with the failed outcome instead of waiting', async () => {
    const step = {
      kind: 'pr_review',
      id: 'r',
      label: 'Review',
      source: { from: 'branch', repoId: w.repoId, branch: 'main' },
    };
    const id = await start(await create('r', [step, manual('after'), manual('failed')], handoffs('r')));
    await tick();
    expect((await inst(id)).current_step_id).toBe('failed');
    const completed = (await q(
      `SELECT payload FROM events WHERE type='JourneyStepCompleted' AND payload->>'instanceId'=$1`,
      [id],
    )) as any[];
    expect(completed[0].payload).toMatchObject({ result: 'cancelled', outcome: 'failed' });
    expect(await q('SELECT 1 FROM pr_review_requests WHERE journey_instance_id=$1', [id])).toEqual([]);
  });

  it('a posted review request continues the waiting visit done; a failed one continues failed', async () => {
    // a manual wait stands in for the waiting review visit (a wait never ends 'failed', so only done is routed)
    const j = await create(
      'a',
      [manual('a'), manual('after')],
      [{ id: 'h1', from: 'a', on: 'done', to: 'after' }],
    );
    const posted = await start(j);
    const failed = await start(j);
    const queued = await start(j);
    await tick();
    await linkRequest(posted, 'posted');
    await linkRequest(failed, 'failed');
    await linkRequest(queued, 'queued');
    expect(await settleJourneyReviewSteps(ctx(), w.projectId)).toBe(2);
    expect((await inst(posted)).current_step_id).toBe('after');
    const done = (await q(
      `SELECT payload FROM events WHERE type='JourneyStepCompleted' AND payload->>'instanceId'=$1`,
      [failed],
    )) as any[];
    expect(done[0].payload).toMatchObject({ result: 'cancelled', outcome: 'failed' });
    expect((await inst(queued)).current_step_id).toBe('a');
    // a second pass moves nothing twice
    expect(await settleJourneyReviewSteps(ctx(), w.projectId)).toBe(0);
  });

  it('a repository not configured for PR review fails the step with the reason instead of waiting', async () => {
    // runs after the 'cannot be reviewed' case: from here on the head of main is known
    await q(
      `INSERT INTO pr_review_branch_heads (project_repo_id, branch, head_sha, seen_at) VALUES ($1,'main',$2,now())
       ON CONFLICT (project_repo_id, branch) DO UPDATE SET head_sha=EXCLUDED.head_sha`,
      [w.repoId, 'b'.repeat(40)],
    );
    // the default for a board-managed repository: not PR-only, no PR review settings
    await q('UPDATE project_repos SET pr_only=false, pr_review_settings=NULL WHERE id=$1', [w.repoId]);
    const id = await start(
      await create('r', [reviewStep('r'), manual('after'), manual('failed')], handoffs('r')),
    );
    await tick();
    expect((await inst(id)).current_step_id).toBe('failed');
    const completed = (await q(
      `SELECT payload FROM events WHERE type='JourneyStepCompleted' AND payload->>'instanceId'=$1`,
      [id],
    )) as any[];
    expect(completed[0].payload).toMatchObject({ result: 'cancelled', outcome: 'failed' });
    expect(completed[0].payload.reason).toContain('not configured for PR review');
    expect(await q('SELECT 1 FROM pr_review_requests WHERE journey_instance_id=$1', [id])).toEqual([]);
    expect(await q('SELECT 1 FROM pr_review_step_waits WHERE instance_id=$1', [id])).toEqual([]);
  });

  it('several visits on the same change wait on one request; a visit after it ended takes its outcome at once', async () => {
    await q(
      `INSERT INTO pr_review_branch_heads (project_repo_id, branch, head_sha, seen_at) VALUES ($1,'main',$2,now())
       ON CONFLICT (project_repo_id, branch) DO UPDATE SET head_sha=EXCLUDED.head_sha`,
      [w.repoId, 'b'.repeat(40)],
    );
    await q('UPDATE project_repos SET pr_only=true WHERE id=$1', [w.repoId]);
    const j = await create('r', [reviewStep('r'), manual('after'), manual('failed')], handoffs('r'));
    const first = await start(j);
    const second = await start(j);
    await tick();
    const requests = (await q(
      `SELECT id, journey_instance_id FROM pr_review_requests WHERE dedupe_key LIKE $1`,
      [`%${'b'.repeat(40)}`],
    )) as any[];
    expect(requests).toHaveLength(1);
    const waits = (await q('SELECT instance_id, request_id FROM pr_review_step_waits WHERE request_id=$1', [
      requests[0].id,
    ])) as any[];
    expect(waits.map((x) => x.instance_id).sort()).toEqual([first, second].sort());
    // both still wait, and a further tick does not enter the step again
    await tick();
    expect((await inst(first)).current_step_id).toBe('r');
    expect((await inst(second)).current_step_id).toBe('r');
    expect(
      await q('SELECT 1 FROM pr_review_requests WHERE dedupe_key LIKE $1', [`%${'b'.repeat(40)}`]),
    ).toHaveLength(1);

    await q(`UPDATE pr_review_requests SET state='posted', ended_at=now() WHERE id=$1`, [requests[0].id]);
    expect(await settleJourneyReviewSteps(ctx(), w.projectId)).toBe(2);
    expect((await inst(first)).current_step_id).toBe('after');
    expect((await inst(second)).current_step_id).toBe('after');

    // a later visit on the same head: the review already ended, so the step continues with its outcome
    const late = await start(j);
    await tick();
    expect((await inst(late)).current_step_id).toBe('after');

    // an ended failed request fails a later visit at once
    await q(`UPDATE pr_review_requests SET state='failed', reason='post failed' WHERE id=$1`, [
      requests[0].id,
    ]);
    const lateFailed = await start(j);
    await tick();
    expect((await inst(lateFailed)).current_step_id).toBe('failed');
    const failedPayload = (
      (await q(`SELECT payload FROM events WHERE type='JourneyStepCompleted' AND payload->>'instanceId'=$1`, [
        lateFailed,
      ])) as any[]
    )[0].payload;
    expect(failedPayload.reason).toContain('post failed');
  });
});
