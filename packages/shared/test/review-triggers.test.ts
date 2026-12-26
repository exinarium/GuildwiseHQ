import { describe, expect, it } from 'vitest';
import { PrReviewRunPayloadSchema } from '../src/review/pr-review.ts';
import { PR_REVIEW_REPO_SETTINGS_TODAY, type PrReviewRepoSettings } from '../src/review/repo-settings.ts';
import {
  branchHeadMove,
  capClassOf,
  configuredForPrReview,
  isFollowUpSource,
  PR_REVIEW_SOURCES,
  PrReviewTargetSchema,
  rangeChangeId,
  rangeTitle,
  reviewDedupeKey,
  triggerMatches,
  watchedBranches,
} from '../src/review/triggers.ts';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const REPO = '11111111-1111-4111-8111-111111111111';

const settings = (over: Partial<PrReviewRepoSettings> = {}): PrReviewRepoSettings => ({
  ...PR_REVIEW_REPO_SETTINGS_TODAY,
  ...over,
  triggers: { ...PR_REVIEW_REPO_SETTINGS_TODAY.triggers, ...(over.triggers ?? {}) },
});
const allOn = { pullRequest: true, merge: true, schedule: true, manual: true };
const allOff = { pullRequest: false, merge: false, schedule: false, manual: false };

describe('PrReviewTargetSchema', () => {
  it('accepts a pull request at a head and a commit range with or without a base', () => {
    expect(PrReviewTargetSchema.safeParse({ kind: 'pull_request', prNumber: 7, headSha: A }).success).toBe(
      true,
    );
    for (const baseSha of [A, null])
      expect(
        PrReviewTargetSchema.safeParse({
          kind: 'commit_range',
          branch: 'main',
          baseSha,
          headSha: B,
          mergedPr: null,
        }).success,
      ).toBe(true);
  });

  it('refuses a short head, PR number 0 and unknown fields', () => {
    expect(
      PrReviewTargetSchema.safeParse({ kind: 'pull_request', prNumber: 7, headSha: 'abc' }).success,
    ).toBe(false);
    expect(PrReviewTargetSchema.safeParse({ kind: 'pull_request', prNumber: 0, headSha: A }).success).toBe(
      false,
    );
    expect(
      PrReviewTargetSchema.safeParse({ kind: 'pull_request', prNumber: 1, headSha: A, x: 1 }).success,
    ).toBe(false);
  });
});

describe('reviewDedupeKey', () => {
  it('is the same for a webhook and a poll of the same pull request head', () => {
    const t = { kind: 'pull_request' as const, prNumber: 4, headSha: A };
    expect(reviewDedupeKey(REPO, t)).toBe(reviewDedupeKey(REPO, { ...t }));
    expect(reviewDedupeKey(REPO, t)).toBe(`${REPO}:pr:4:${A}`);
  });

  it('differs per head, per pull request and per repository', () => {
    const t = { kind: 'pull_request' as const, prNumber: 4, headSha: A };
    const keys = new Set([
      reviewDedupeKey(REPO, t),
      reviewDedupeKey(REPO, { ...t, headSha: B }),
      reviewDedupeKey(REPO, { ...t, prNumber: 5 }),
      reviewDedupeKey('22222222-2222-4222-8222-222222222222', t),
    ]);
    expect(keys.size).toBe(4);
  });

  it('keys a range on branch and head only: a wider base with the same head is the same review', () => {
    const r = { kind: 'commit_range' as const, branch: 'main', baseSha: A, headSha: B, mergedPr: null };
    expect(reviewDedupeKey(REPO, r)).toBe(reviewDedupeKey(REPO, { ...r, baseSha: null }));
    expect(reviewDedupeKey(REPO, r)).not.toBe(reviewDedupeKey(REPO, { ...r, branch: 'release' }));
  });
});

describe('triggerMatches', () => {
  it('pull request opened and updated follow the pull request trigger and branch filter', () => {
    for (const source of ['pr_opened', 'pr_updated'] as const) {
      expect(triggerMatches(settings(), { source, baseBranch: 'feature' }, 'main')).toBe(true);
      expect(triggerMatches(settings({ triggers: allOff }), { source, baseBranch: 'main' }, 'main')).toBe(
        false,
      );
      const toMain = settings({ pullRequestBranches: 'default' });
      expect(triggerMatches(toMain, { source, baseBranch: 'main' }, 'main')).toBe(true);
      expect(triggerMatches(toMain, { source, baseBranch: 'dev' }, 'main')).toBe(false);
      expect(triggerMatches(toMain, { source, baseBranch: 'main' }, null)).toBe(false);
      const listed = settings({ pullRequestBranches: ['dev', 'release'] });
      expect(triggerMatches(listed, { source, baseBranch: 'release' }, 'main')).toBe(true);
      expect(triggerMatches(listed, { source, baseBranch: 'main' }, 'main')).toBe(false);
      expect(triggerMatches(settings(), { source }, 'main')).toBe(false);
    }
  });

  it('a merge matches only the configured merge branch with the merge trigger on', () => {
    const on = settings({ triggers: allOn });
    expect(triggerMatches(on, { source: 'merge', branch: 'main' }, 'main')).toBe(true);
    expect(triggerMatches(on, { source: 'merge', branch: 'dev' }, 'main')).toBe(false);
    expect(triggerMatches(on, { source: 'merge', branch: 'main' }, null)).toBe(false);
    expect(
      triggerMatches(
        settings({ triggers: allOn, mergeBranch: 'release' }),
        { source: 'merge', branch: 'release' },
        'main',
      ),
    ).toBe(true);
    expect(triggerMatches(settings(), { source: 'merge', branch: 'main' }, 'main')).toBe(false);
  });

  it('a schedule needs the trigger and a cron', () => {
    expect(
      triggerMatches(
        settings({ triggers: allOn, scheduleCron: '0 6 * * *' }),
        { source: 'schedule' },
        'main',
      ),
    ).toBe(true);
    expect(
      triggerMatches(settings({ triggers: allOn, scheduleCron: null }), { source: 'schedule' }, 'main'),
    ).toBe(false);
    expect(triggerMatches(settings({ scheduleCron: '0 6 * * *' }), { source: 'schedule' }, 'main')).toBe(
      false,
    );
  });

  it('by hand follows the manual trigger', () => {
    expect(triggerMatches(settings(), { source: 'manual' }, null)).toBe(true);
    expect(triggerMatches(settings({ triggers: allOff }), { source: 'manual' }, null)).toBe(false);
  });

  it('steps are explicit requests and always match', () => {
    for (const source of ['journey_step', 'workflow_step'] as const)
      expect(triggerMatches(settings({ triggers: allOff }), { source }, null)).toBe(true);
  });
});

describe('sources', () => {
  it('only a manual run is outside the daily cap', () => {
    for (const s of PR_REVIEW_SOURCES) expect(capClassOf(s)).toBe(s === 'manual' ? 'manual' : 'auto');
  });

  it('an updated pull request is a follow-up round', () => {
    for (const s of PR_REVIEW_SOURCES) expect(isFollowUpSource(s)).toBe(s === 'pr_updated');
  });
});

describe('configuredForPrReview', () => {
  it('is PR-only, or stored settings with the pull request or merge trigger', () => {
    expect(configuredForPrReview(true, null)).toBe(true);
    expect(configuredForPrReview(false, null)).toBe(false);
    expect(configuredForPrReview(false, settings())).toBe(true);
    expect(configuredForPrReview(false, settings({ triggers: { ...allOff, merge: true } }))).toBe(true);
    expect(configuredForPrReview(false, settings({ triggers: { ...allOff, schedule: true } }))).toBe(true);
    expect(configuredForPrReview(false, settings({ triggers: { ...allOff, manual: true } }))).toBe(false);
  });
});

describe('watched branches and head moves', () => {
  it('watches the merge branch only when the merge trigger or the schedule is on', () => {
    expect(watchedBranches(null, 'main')).toEqual([]);
    expect(watchedBranches(settings({ triggers: { ...allOff, pullRequest: true } }), 'main')).toEqual([]);
    expect(watchedBranches(settings({ triggers: { ...allOff, merge: true } }), 'main')).toEqual(['main']);
    expect(watchedBranches(settings({ triggers: { ...allOff, schedule: true } }), 'dev')).toEqual(['dev']);
    expect(
      watchedBranches(settings({ triggers: { ...allOff, merge: true }, mergeBranch: 'release' }), null),
    ).toEqual(['release']);
    expect(watchedBranches(settings({ triggers: { ...allOff, merge: true } }), null)).toEqual([]);
  });

  it('a first sight reviews nothing, the same head is unchanged, a new head is a move from the old one', () => {
    expect(branchHeadMove(null, A)).toEqual({ kind: 'first_sight' });
    expect(branchHeadMove(A, A)).toEqual({ kind: 'unchanged' });
    expect(branchHeadMove(B, A)).toEqual({ kind: 'moved', baseSha: B });
  });
});

describe('commit range subjects', () => {
  it('one change id per branch and head, and a short title', () => {
    expect(rangeChangeId('main', A)).toBe(`range:main:${A}`);
    expect(rangeTitle('merge', 'main', null, A)).toBe('Merge into main: aaaaaaa^..aaaaaaa');
    expect(rangeTitle('schedule', 'main', B, A)).toBe('Scheduled review of main: bbbbbbb..aaaaaaa');
    expect(rangeTitle('journey_step', 'dev', B, A)).toBe('Changes on dev: bbbbbbb..aaaaaaa');
  });

  it('a run payload has pull request number 0 exactly when it carries a range', () => {
    const run = {
      runId: REPO,
      projectId: REPO,
      prReviewId: REPO,
      projectRepoId: REPO,
      remoteUrlNormalized: 'github.com/acme/app',
      baseRef: 'main',
      title: 'Merge into main',
      reviewer: 'first',
      runtime: 'claude',
      model: 'm',
      timeoutMs: 60_000,
    };
    const range = { branch: 'main', baseSha: null, headSha: A };
    expect(PrReviewRunPayloadSchema.safeParse({ ...run, prNumber: 0, range }).success).toBe(true);
    expect(PrReviewRunPayloadSchema.safeParse({ ...run, prNumber: 7 }).success).toBe(true);
    expect(PrReviewRunPayloadSchema.safeParse({ ...run, prNumber: 0 }).success).toBe(false);
    expect(PrReviewRunPayloadSchema.safeParse({ ...run, prNumber: 7, range }).success).toBe(false);
    expect(
      PrReviewRunPayloadSchema.safeParse({ ...run, prNumber: 0, range: { ...range, branch: '--x' } }).success,
    ).toBe(false);
  });
});
