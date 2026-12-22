import { PR_REVIEW_REPO_SETTINGS_TODAY, type PrReviewRepoSettings } from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  endRequestsOfRound,
  listQueuedRequests,
  markRequestStarted,
  requestReview,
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
  const pr = (headSha = A, prNumber = 7) => ({ kind: 'pull_request' as const, prNumber, headSha });
  const base = () => ({ projectId: w.projectId, repoId: w.repoId });

  beforeAll(async () => {
    w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  });
  beforeEach(async () => {
    await db().query('DELETE FROM pr_review_requests WHERE project_repo_id=$1', [w.repoId]);
    await setSettings(null);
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
});
