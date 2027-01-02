import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { failedReason, settleJourneyReviewSteps } from '../src/journeys/pr-review-step.ts';
import { journeyTick } from '../src/journeys/tick.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

/** A failed 'Review on GitHub' journey step keeps its (redacted) reason, and the instance API returns it. */

let w: World;
const ctx = () => w.t.app.ctx;
const TOKEN = `ghp_${'Z'.repeat(36)}`;
const asOwner = (method: string, url: string, body?: unknown, expected = 200) =>
  ok<any>(
    w.t.req(method, url, { cookie: w.owner.cookie, ...(body !== undefined ? { body } : {}) }),
    expected,
  );
const manual = (id: string) => ({ kind: 'wait', id, label: id });
const reviewStep = (id: string) => ({
  kind: 'pr_review',
  id,
  label: 'Review on GitHub',
  source: { from: 'branch', repoId: w.repoId, branch: 'main' },
});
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
const handoffs = (from: string) => [
  { id: 'h1', from, on: 'done', to: 'after' },
  { id: 'h2', from, on: 'failed', to: 'failed' },
];
const historyOf = async (id: string) =>
  (await asOwner('GET', `/api/journey-instances/${id}`)).history as any[];

beforeAll(async () => {
  w = await createWorld();
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});

describe('the reason of a failed Review on GitHub step', () => {
  it('a step that cannot start is stored failed with its reason and returned by the instance API', async () => {
    // the head of main has never been seen in this world: the step fails at once
    const id = await start(
      await create('r', [reviewStep('r'), manual('after'), manual('failed')], handoffs('r')),
    );
    await journeyTick(ctx(), { projectId: w.projectId });
    const step = (await historyOf(id)).find((h) => h.stepId === 'r');
    expect(step).toMatchObject({ status: 'cancelled', outcome: 'failed', failed: true });
    expect(step.failureReason).toContain('the head of main has not been seen yet');
    const row = (await q(
      'SELECT outcome, failure_reason FROM journey_step_runs WHERE instance_id=$1 AND step_id=$2',
      [id, 'r'],
    )) as any[];
    expect(row[0].outcome).toBe('failed');
    expect(row[0].failure_reason).toBe(step.failureReason);

    // a row from before this change (no outcome, no reason) is still a failed step, with no reason
    await q(
      `UPDATE journey_step_runs SET outcome=NULL, failure_reason=NULL WHERE instance_id=$1 AND step_id='r'`,
      [id],
    );
    expect((await historyOf(id)).find((h) => h.stepId === 'r')).toMatchObject({
      status: 'cancelled',
      outcome: null,
      failed: true,
      failureReason: null,
    });
  });

  it('a failed post keeps the HTTP status of the run error and never the token', async () => {
    // a manual wait stands in for the waiting review visit
    const id = await start(
      await create('a', [manual('a'), manual('after')], [{ id: 'h1', from: 'a', on: 'done', to: 'after' }]),
    );
    await journeyTick(ctx(), { projectId: w.projectId });
    const prReviewId = randomUUID();
    const runId = randomUUID();
    const roundId = randomUUID();
    await q(
      `INSERT INTO pr_review_runs (id, pr_review_id, project_id, reviewer, runtime, model, state, timeout_ms, started_at, error)
       VALUES ($1,$2,$3,'r','mock','mock','failed',600000,now(),$4)`,
      [runId, prReviewId, w.projectId, `GitHub answered HTTP 403 for Authorization: token ${TOKEN}`],
    );
    await q(
      `INSERT INTO pr_review_rounds (id, pr_review_id, project_id, reviewers, state, started_at, end_code, cause_run_id)
       VALUES ($1,$2,$3,ARRAY['r'],'failed',now(),'forbidden',$4)`,
      [roundId, prReviewId, w.projectId, runId],
    );
    const requestId = randomUUID();
    await q(
      `INSERT INTO pr_review_requests (id, project_id, project_repo_id, dedupe_key, source, pickup, cap_class, target,
         state, reason, round_id, journey_instance_id, journey_visit, requested_at, ended_at)
       VALUES ($1,$2,$3,$4,'journey_step','direct','auto',$5,'failed','failed: forbidden',$6,$7,1,now(),now())`,
      [
        requestId,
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
        roundId,
        id,
      ],
    );
    await q(
      `INSERT INTO pr_review_step_waits (instance_id, visit, request_id, project_id, created_at) VALUES ($1,1,$2,$3,now())`,
      [id, requestId, w.projectId],
    );
    expect(await settleJourneyReviewSteps(ctx(), w.projectId)).toBe(1);
    const step = (await historyOf(id)).find((h) => h.stepId === 'a');
    expect(step).toMatchObject({ outcome: 'failed', failed: true });
    expect(step.failureReason).toContain('GitHub refused the review (no access)');
    expect(step.failureReason).toContain('403');
    expect(step.failureReason).not.toContain(TOKEN);
    // the event keeps the same redacted text
    const ev = (await q(
      `SELECT payload->>'reason' AS reason FROM events WHERE type='JourneyStepCompleted' AND payload->>'instanceId'=$1`,
      [id],
    )) as any[];
    expect(ev[0].reason).not.toContain(TOKEN);
  });

  it('failedReason puts the plain text first and redacts the run error', () => {
    expect(failedReason('failed: not_found')).toBe('the pull request could not be found on GitHub');
    expect(failedReason('failed: post_unfinished', `HTTP 422 ${TOKEN}`)).toBe(
      'posting to GitHub did not finish (HTTP 422 ***)',
    );
    expect(failedReason(undefined)).toBe('the review could not run or be posted (unknown reason)');
  });
});
