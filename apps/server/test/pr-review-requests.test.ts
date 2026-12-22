import { randomUUID } from 'node:crypto';
import { PR_REVIEW_REPO_SETTINGS_TODAY, type PrReviewRepoSettings } from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { listReviewEligiblePrs } from '../src/commands/pr-only.ts';
import {
  commitUrlOf,
  dispatchPrReviews,
  listPrReviews,
  resolveRangeSubjects,
} from '../src/commands/pr-review-runs.ts';
import {
  endRequestsOfRound,
  linkQueuedRequestsToRound,
  listQueuedRequests,
  markRequestStarted,
  requestReview,
  requestStateOfRound,
  settleEndedRequests,
  skipRequest,
} from '../src/review/requests.ts';
import { closeAdminPool } from './helpers/db.ts';
import { createWorld, type World } from './helpers/world.ts';

/** Review requests: one per repository + pull request or range + head, and only for triggers the settings enable. */

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const now = new Date('2026-12-22T10:00:00Z');
const later = new Date('2026-12-22T10:01:00Z');

describe('requestReview', () => {
  let w: World;
  const db = () => w.t.app.ctx.pool;
  const setSettings = async (s: PrReviewRepoSettings | null, main: string | null = 'main') =>
    db().query('UPDATE project_repos SET pr_review_settings=$2, main_branch=$3 WHERE id=$1', [
      w.repoId,
      s === null ? null : JSON.stringify(s),
      main,
    ]);
  const setPrOnly = async (on: boolean) =>
    db().query('UPDATE project_repos SET pr_only=$2 WHERE id=$1', [w.repoId, on]);
  const pr = (headSha = A, prNumber = 7) => ({ kind: 'pull_request' as const, prNumber, headSha });
  const base = () => ({ projectId: w.projectId, repoId: w.repoId });

  beforeAll(async () => {
    w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  });
  beforeEach(async () => {
    await db().query('DELETE FROM pr_review_requests WHERE project_repo_id=$1', [w.repoId]);
    await setSettings(null);
    await setPrOnly(false);
  });
  afterAll(async () => {
    await w?.t.close();
    await closeAdminPool();
  });

  it('a webhook and a poll of the same head give one request', async () => {
    const first = await requestReview(
      db(),
      { ...base(), target: pr(), source: 'pr_opened', pickup: 'webhook', baseBranch: 'main' },
      now,
    );
    expect(first.kind).toBe('created');
    const second = await requestReview(
      db(),
      { ...base(), target: pr(), source: 'pr_opened', pickup: 'poll', baseBranch: 'main' },
      now,
    );
    expect(second).toEqual({
      kind: 'existing',
      requestId: (first as { requestId: string }).requestId,
      state: 'queued',
    });
    const queued = await listQueuedRequests(db(), w.projectId);
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({
      source: 'pr_opened',
      pickup: 'webhook',
      capClass: 'auto',
      followUp: false,
    });
  });

  it('a new head is a new request; an updated pull request is a follow-up', async () => {
    await requestReview(
      db(),
      { ...base(), target: pr(A), source: 'pr_opened', pickup: 'poll', baseBranch: 'x' },
      now,
    );
    const upd = await requestReview(
      db(),
      { ...base(), target: pr(B), source: 'pr_updated', pickup: 'poll', baseBranch: 'x' },
      later,
    );
    expect(upd.kind).toBe('created');
    const queued = await listQueuedRequests(db(), w.projectId);
    expect(queued.map((q) => [q.source, q.followUp])).toEqual([
      ['pr_opened', false],
      ['pr_updated', true],
    ]);
  });

  it('a manual request is outside the cap; a step request counts', async () => {
    await setPrOnly(true);
    await requestReview(db(), { ...base(), target: pr(A), source: 'manual', pickup: 'direct' }, now);
    await requestReview(db(), { ...base(), target: pr(B), source: 'journey_step', pickup: 'direct' }, later);
    const caps = (await listQueuedRequests(db(), w.projectId)).map((q) => [q.source, q.capClass]);
    expect(caps).toEqual([
      ['manual', 'manual'],
      ['journey_step', 'auto'],
    ]);
  });

  it('triggers and branches that are not enabled start nothing', async () => {
    await setSettings({
      ...PR_REVIEW_REPO_SETTINGS_TODAY,
      triggers: { pullRequest: true, merge: false, schedule: false, manual: false },
      pullRequestBranches: 'default',
    });
    const other = await requestReview(
      db(),
      { ...base(), target: pr(), source: 'pr_opened', pickup: 'poll', baseBranch: 'feature' },
      now,
    );
    expect(other).toEqual({ kind: 'trigger_off' });
    const manual = await requestReview(
      db(),
      { ...base(), target: pr(), source: 'manual', pickup: 'direct' },
      now,
    );
    expect(manual).toEqual({ kind: 'trigger_off' });
    const merge = await requestReview(
      db(),
      {
        ...base(),
        target: { kind: 'commit_range', branch: 'main', baseSha: null, headSha: A, mergedPr: null },
        source: 'merge',
        pickup: 'poll',
      },
      now,
    );
    expect(merge).toEqual({ kind: 'trigger_off' });
    expect(await listQueuedRequests(db(), w.projectId)).toEqual([]);
    const ok = await requestReview(
      db(),
      { ...base(), target: pr(), source: 'pr_opened', pickup: 'poll', baseBranch: 'main' },
      now,
    );
    expect(ok.kind).toBe('created');
  });

  it('a step on a repository not configured for PR review is refused at once, never queued', async () => {
    const step = (source: 'journey_step' | 'workflow_step', headSha: string) =>
      requestReview(db(), { ...base(), target: pr(headSha), source, pickup: 'direct' }, now);
    // no settings and not PR-only: the reviewer gate would never start the round
    expect(await step('journey_step', A)).toEqual({ kind: 'trigger_off' });
    expect(await step('workflow_step', A)).toEqual({ kind: 'trigger_off' });
    // settings with every automatic trigger off (manual only): still not configured
    await setSettings({
      ...PR_REVIEW_REPO_SETTINGS_TODAY,
      triggers: { pullRequest: false, merge: false, schedule: false, manual: true },
    });
    expect(await step('journey_step', A)).toEqual({ kind: 'trigger_off' });
    expect(await listQueuedRequests(db(), w.projectId)).toEqual([]);
    // PR-only, or an automatic trigger on: the step's request is recorded
    await setPrOnly(true);
    expect((await step('journey_step', A)).kind).toBe('created');
    await setPrOnly(false);
    await setSettings({
      ...PR_REVIEW_REPO_SETTINGS_TODAY,
      triggers: { pullRequest: false, merge: true, schedule: false, manual: false },
    });
    expect((await step('workflow_step', B)).kind).toBe('created');
  });

  it('a merge into the configured branch records one request per head', async () => {
    await setSettings({
      ...PR_REVIEW_REPO_SETTINGS_TODAY,
      triggers: { pullRequest: false, merge: true, schedule: false, manual: true },
    });
    const range = (baseSha: string | null) => ({
      kind: 'commit_range' as const,
      branch: 'main',
      baseSha,
      headSha: B,
      mergedPr: null,
    });
    const first = await requestReview(
      db(),
      { ...base(), target: range(A), source: 'merge', pickup: 'poll' },
      now,
    );
    const wider = await requestReview(
      db(),
      { ...base(), target: range(null), source: 'merge', pickup: 'webhook' },
      now,
    );
    expect(first.kind).toBe('created');
    expect(wider.kind).toBe('existing');
  });

  it('start, end and skip move the state; findings never decide it', async () => {
    const a = await requestReview(
      db(),
      { ...base(), target: pr(A), source: 'manual', pickup: 'direct' },
      now,
    );
    const b = await requestReview(
      db(),
      { ...base(), target: pr(B), source: 'manual', pickup: 'direct' },
      now,
    );
    const roundId = '019e3f6a-7b1c-7a2d-8c3e-0123456789a1';
    await markRequestStarted(db(), (a as { requestId: string }).requestId, roundId, now);
    expect(await endRequestsOfRound(db(), roundId, 'posted', 'unchanged', now)).toEqual([
      (a as { requestId: string }).requestId,
    ]);
    await skipRequest(db(), (b as { requestId: string }).requestId, 'closed', now);
    const states = await db().query(
      'SELECT state, reason FROM pr_review_requests WHERE project_repo_id=$1 ORDER BY state',
      [w.repoId],
    );
    expect(states.rows).toEqual([
      { state: 'posted', reason: 'unchanged' },
      { state: 'skipped', reason: 'closed' },
    ]);
  });

  const addPr = async (n: number, state = 'not_reviewed') => {
    const id = randomUUID();
    await db().query(
      `INSERT INTO pr_reviews (id, project_id, project_repo_id, change_id, url, title, author, head_branch, base_branch,
                               opened_at, recorded_at, review_state, changed_lines)
       VALUES ($1,$2,$3,$4,$5,$6,'dev',$7,'main',$8,$8,$9,10)`,
      [
        id,
        w.projectId,
        w.repoId,
        String(n),
        `https://github.com/acme/toy/pull/${n}`,
        `Change ${n}`,
        `feature/${n}`,
        now,
        state,
      ],
    );
    return id;
  };
  const addRound = async (prReviewId: string, state: string, code: string | null = null) => {
    const id = randomUUID();
    await db().query(
      `INSERT INTO pr_review_rounds (id, pr_review_id, project_id, reviewers, trigger, workstation_id, state, started_at, end_code)
       VALUES ($1,$2,$3,ARRAY['first'],'auto',$4,$5,$6,$7)`,
      [id, prReviewId, w.projectId, w.workstationId, state, now, code],
    );
    return id;
  };
  const stateOf = async (requestId: string) =>
    (await db().query('SELECT state, reason, round_id FROM pr_review_requests WHERE id=$1', [requestId]))
      .rows[0];

  it('a started round answers every queued request of its pull request, and ends them when it ends', async () => {
    const prId = await addPr(301);
    const opened = await requestReview(
      db(),
      {
        ...base(),
        prReviewId: prId,
        target: pr(A, 301),
        source: 'pr_opened',
        pickup: 'webhook',
        baseBranch: 'main',
      },
      now,
    );
    const moved = await requestReview(
      db(),
      {
        ...base(),
        prReviewId: prId,
        target: pr(B, 301),
        source: 'pr_opened',
        pickup: 'poll',
        baseBranch: 'main',
      },
      now,
    );
    const roundId = await addRound(prId, 'running');
    const linked = await linkQueuedRequestsToRound(db(), prId, roundId, now);
    expect(linked.sort()).toEqual(
      [(opened as { requestId: string }).requestId, (moved as { requestId: string }).requestId].sort(),
    );
    // still running: nothing ends
    expect(await settleEndedRequests(db(), w.projectId, later)).toBe(0);
    await db().query(`UPDATE pr_review_rounds SET state='posted' WHERE id=$1`, [roundId]);
    expect(await settleEndedRequests(db(), w.projectId, later)).toBe(2);
    expect(await stateOf((opened as { requestId: string }).requestId)).toMatchObject({
      state: 'posted',
      reason: null,
      round_id: roundId,
    });
  });

  it('a round that failed or timed out ends its requests as failed with the reason', async () => {
    const prId = await addPr(302);
    const r = await requestReview(
      db(),
      {
        ...base(),
        prReviewId: prId,
        target: pr(A, 302),
        source: 'pr_opened',
        pickup: 'poll',
        baseBranch: 'main',
      },
      now,
    );
    const roundId = await addRound(prId, 'timed_out', 'checkout');
    await linkQueuedRequestsToRound(db(), prId, roundId, now);
    await settleEndedRequests(db(), w.projectId, later);
    expect(await stateOf((r as { requestId: string }).requestId)).toMatchObject({
      state: 'failed',
      reason: 'timed_out: checkout',
    });
  });

  it('the dispatcher skips a follow-up with no posted review, and holds one past the daily cap', async () => {
    const prId = await addPr(303, 'reviewed');
    const r = await requestReview(
      db(),
      {
        ...base(),
        prReviewId: prId,
        target: pr(B, 303),
        source: 'pr_updated',
        pickup: 'poll',
        baseBranch: 'main',
      },
      now,
    );
    const requestId = (r as { requestId: string }).requestId;
    await db().query('UPDATE projects SET pr_review_daily_cap=0 WHERE id=$1', [w.projectId]);
    try {
      await dispatchPrReviews(w.t.app.ctx);
      expect(await stateOf(requestId)).toMatchObject({ state: 'queued' });
    } finally {
      await db().query('UPDATE projects SET pr_review_daily_cap=20 WHERE id=$1', [w.projectId]);
    }
    await dispatchPrReviews(w.t.app.ctx);
    expect(await stateOf(requestId)).toMatchObject({
      state: 'skipped',
      reason: 'no posted review to follow up',
    });
  });

  it('a merge range gets its own subject, kept out of the pull request list, and waits under the cap', async () => {
    await setPrOnly(true);
    const C = 'c'.repeat(40);
    const r = await requestReview(
      db(),
      {
        ...base(),
        target: { kind: 'commit_range', branch: 'main', baseSha: null, headSha: C, mergedPr: null },
        source: 'journey_step',
        pickup: 'direct',
      },
      now,
    );
    const requestId = (r as { requestId: string }).requestId;
    await db().query('UPDATE projects SET pr_review_daily_cap=0 WHERE id=$1', [w.projectId]);
    try {
      await dispatchPrReviews(w.t.app.ctx);
    } finally {
      await db().query('UPDATE projects SET pr_review_daily_cap=20 WHERE id=$1', [w.projectId]);
    }
    const q = (
      await db().query('SELECT state, pr_review_id FROM pr_review_requests WHERE id=$1', [requestId])
    ).rows[0];
    // past the cap: still queued, but linked to a range subject row
    expect(q.state).toBe('queued');
    const subject = (
      await db().query(
        'SELECT subject_kind, change_id, base_branch, range_base_sha, range_head_sha, title FROM pr_reviews WHERE id=$1',
        [q.pr_review_id],
      )
    ).rows[0];
    expect(subject).toMatchObject({
      subject_kind: 'commit_range',
      change_id: `range:main:${C}`,
      base_branch: 'main',
      range_base_sha: null,
      range_head_sha: C,
    });
    expect(subject.title).toContain('main');
    // the pull requests page and the review queue list pull requests only
    const list = await listPrReviews(db(), w.projectId, w.t.app.ctx, { canTrigger: true });
    expect(list.some((p) => p.id === q.pr_review_id)).toBe(false);
    const eligible = await listReviewEligiblePrs(db(), w.projectId);
    expect(eligible.some((p) => p.id === q.pr_review_id)).toBe(false);
    // inside the cap, with no range-capable workstation, it keeps waiting (not skipped)
    await dispatchPrReviews(w.t.app.ctx);
    expect(await stateOf(requestId)).toMatchObject({ state: 'queued' });
  });

  it('a merge from a recorded open pull request is reviewed as that pull request', async () => {
    await setPrOnly(true);
    const prId = await addPr(304);
    const D = 'd'.repeat(40);
    const r = await requestReview(
      db(),
      {
        ...base(),
        target: { kind: 'commit_range', branch: 'main', baseSha: null, headSha: D, mergedPr: 304 },
        source: 'journey_step',
        pickup: 'direct',
      },
      now,
    );
    const requestId = (r as { requestId: string }).requestId;
    await resolveRangeSubjects(w.t.app.ctx, db() as never, w.projectId, now);
    const q = (
      await db().query('SELECT pr_review_id, follow_up FROM pr_review_requests WHERE id=$1', [requestId])
    ).rows[0];
    expect(q).toMatchObject({ pr_review_id: prId, follow_up: false });
  });
});

describe('commitUrlOf', () => {
  it('is the GitHub commit page, and empty for another host', () => {
    expect(commitUrlOf('github.com/acme/app', 'a'.repeat(40))).toBe(
      `https://github.com/acme/app/commit/${'a'.repeat(40)}`,
    );
    expect(commitUrlOf('gitlab.com/acme/app', 'a'.repeat(40))).toBe('');
  });
});

describe('requestStateOfRound', () => {
  it('posted and unchanged are posted; any other end is failed; running is not an end', () => {
    expect(requestStateOfRound('posted')).toEqual({ state: 'posted', reason: null });
    expect(requestStateOfRound('unchanged')).toEqual({ state: 'posted', reason: 'unchanged' });
    expect(requestStateOfRound('model_error')).toEqual({ state: 'failed', reason: 'model_error' });
    expect(requestStateOfRound('running')).toBeNull();
    expect(requestStateOfRound('posting')).toBeNull();
  });
});
