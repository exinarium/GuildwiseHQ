import { randomUUID } from 'node:crypto';
import {
  PR_LIST_CAPABILITY,
  PR_REVIEW_CAPABILITY,
  PR_REVIEW_REPO_SETTINGS_TODAY,
  type PrReviewRepoSettings,
} from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { applyPrListResult, listReviewEligiblePrs, prTriggerAllows } from '../src/commands/pr-only.ts';
import { dispatchPrReviews } from '../src/commands/pr-review-runs.ts';
import { closeAdminPool } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, REPO_SSH, type World } from './helpers/world.ts';

/**
 * The repository's PR review settings decide what the review queue starts, not only which requests are recorded: with
 * room under the daily cap and a ready reviewer workstation, a pull request into a filtered branch, or on a repository
 * whose pull request trigger is off, starts no round; a matching one does.
 */

const A = 'a'.repeat(40);

let w: World;
let r: FakeRunner;
let seq = 100;
const db = () => w.t.app.ctx.pool;
const settings = (over: Partial<PrReviewRepoSettings> = {}): PrReviewRepoSettings => ({
  ...PR_REVIEW_REPO_SETTINGS_TODAY,
  ...over,
});
const allOff = { pullRequest: false, merge: false, schedule: false, manual: false };
const configure = async (s: PrReviewRepoSettings | null, prOnly = false) =>
  db().query(
    `UPDATE project_repos SET pr_review_settings=$2, main_branch='main', pr_review_since=$3, pr_only=$4,
            pr_only_since=$5
      WHERE id=$1`,
    [w.repoId, s === null ? null : JSON.stringify(s), new Date(0), prOnly, prOnly ? new Date(0) : null],
  );
const listAnswer = async (changes: unknown[]): Promise<void> => {
  const requestId = randomUUID();
  await db().query(
    `INSERT INTO pr_review_polls (project_repo_id, request_id, workstation_id, state, detail, requested_at, checked_at, reason)
     VALUES ($1,$2,NULL,'pending',NULL,now(),NULL,'poll')
     ON CONFLICT (project_repo_id) DO UPDATE SET request_id=EXCLUDED.request_id, state='pending', reason='poll'`,
    [w.repoId, requestId],
  );
  await applyPrListResult(
    w.t.app.ctx,
    { requestId, repoId: w.repoId },
    true,
    { ok: true, complete: false, changes },
    undefined,
  );
};
const change = (base: string) => {
  const id = String(seq++);
  return {
    id,
    url: `https://github.com/acme/toy/pull/${id}`,
    title: `Change ${id}`,
    author: 'dev',
    head: `feature/${id}`,
    base,
    createdAt: new Date().toISOString(),
    headSha: A,
  };
};
/** The pull requests (change ids) that have a review round. */
const reviewed = async () =>
  (
    await db().query(
      `SELECT DISTINCT p.change_id FROM pr_review_rounds x JOIN pr_reviews p ON p.id = x.pr_review_id
        WHERE p.project_repo_id=$1 ORDER BY 1`,
      [w.repoId],
    )
  ).rows.map((x) => x.change_id as string);

beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  r = await w.connectRunner({ capabilities: [PR_LIST_CAPABILITY, PR_REVIEW_CAPABILITY] });
  r.send('repos.report', {
    repos: [
      { remoteUrl: REPO_SSH, localPath: '/tmp/toy', headBranch: 'main', reviewerToken: { present: true } },
    ],
  });
  await r.barrier();
});
beforeEach(async () => {
  // room for every review today, and no earlier round holding the one-per-repository slot
  await db().query('UPDATE projects SET pr_review_daily_cap=20 WHERE id=$1', [w.projectId]);
  await db().query(`UPDATE pr_reviews SET closed_at=now() WHERE project_repo_id=$1`, [w.repoId]);
  await db().query(
    `UPDATE pr_review_rounds SET state='posted' WHERE state IN ('running','posting') AND project_id=$1`,
    [w.projectId],
  );
  await db().query(
    `UPDATE pr_review_runs SET state='posted' WHERE state IN ('running','posting') AND project_id=$1`,
    [w.projectId],
  );
});
afterAll(async () => {
  r?.close();
  await w?.t.close();
  await closeAdminPool();
});

describe('the review queue follows the trigger settings', () => {
  it('a pull request into a branch outside the filter starts no round; one into a listed branch does', async () => {
    await configure(
      settings({ triggers: { ...allOff, pullRequest: true }, pullRequestBranches: ['release'] }),
    );
    const off = change('main');
    const on = change('release');
    await listAnswer([off, on]);
    await dispatchPrReviews(w.t.app.ctx);
    const got = await reviewed();
    expect(got).toContain(on.id);
    expect(got).not.toContain(off.id);
    expect((await listReviewEligiblePrs(db(), w.projectId)).map((p) => p.changeId)).not.toContain(off.id);
  });

  it('on a repository with only the merge trigger on, a new pull request starts no round', async () => {
    await configure(settings({ triggers: { ...allOff, merge: true } }));
    const pr = change('main');
    await listAnswer([pr]);
    await dispatchPrReviews(w.t.app.ctx);
    expect(await reviewed()).not.toContain(pr.id);
  });

  it('a PR-only repository whose pull request trigger is off starts no round by itself', async () => {
    await configure(settings({ triggers: { ...allOff, manual: true } }), true);
    const pr = change('main');
    await listAnswer([pr]);
    await dispatchPrReviews(w.t.app.ctx);
    expect(await reviewed()).not.toContain(pr.id);
  });

  it('a PR-only repository without settings keeps today’s behaviour: a new pull request starts', async () => {
    await configure(null, true);
    const pr = change('feature-base');
    await listAnswer([pr]);
    await dispatchPrReviews(w.t.app.ctx);
    expect(await reviewed()).toContain(pr.id);
  });
});

describe('prTriggerAllows', () => {
  const row = (over: Record<string, unknown>) => ({
    base_branch: 'main',
    main_branch: 'main',
    pr_review_settings: null,
    asked: false,
    ...over,
  });
  it('follows the pull request trigger and the branch filter, and lets an explicit request through', () => {
    expect(prTriggerAllows(row({}))).toBe(true);
    const mergeOnly = settings({ triggers: { ...allOff, merge: true } });
    expect(prTriggerAllows(row({ pr_review_settings: mergeOnly }))).toBe(false);
    expect(prTriggerAllows(row({ pr_review_settings: mergeOnly, asked: true }))).toBe(true);
    const release = settings({
      triggers: { ...allOff, pullRequest: true },
      pullRequestBranches: ['release'],
    });
    expect(prTriggerAllows(row({ pr_review_settings: release }))).toBe(false);
    expect(prTriggerAllows(row({ pr_review_settings: release, base_branch: 'release' }))).toBe(true);
    const byDefault = settings({
      triggers: { ...allOff, pullRequest: true },
      pullRequestBranches: 'default',
    });
    expect(prTriggerAllows(row({ pr_review_settings: byDefault, main_branch: null }))).toBe(false);
  });
});
