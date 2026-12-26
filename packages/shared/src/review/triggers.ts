import { z } from 'zod';
import { GitRefSchema } from '../safe.ts';
import type { PrReviewTrigger } from './pr-review.ts';
import { mergeBranchOf, type PrReviewRepoSettings, prBranchMatches } from './repo-settings.ts';

/**
 * What starts a PR review and how a request is identified. Every trigger (a pull request opened or updated, a merge, a
 * schedule, a person, a journey or workflow step) becomes one review request; the dedupe key makes a webhook delivery
 * and a poll of the same head one review.
 */

/** Where a review request came from (shown on the pull requests page; not the cap class). */
export const PR_REVIEW_SOURCES = [
  'pr_opened',
  'pr_updated',
  'merge',
  'schedule',
  'manual',
  'journey_step',
  'workflow_step',
] as const;
export const PrReviewSourceSchema = z.enum(PR_REVIEW_SOURCES);
export type PrReviewSource = z.infer<typeof PrReviewSourceSchema>;

/** How it was picked up: a webhook hint, the 5-minute poll, or neither (a person, a step, a schedule). */
export const PR_REVIEW_PICKUPS = ['webhook', 'poll', 'direct'] as const;
export const PrReviewPickupSchema = z.enum(PR_REVIEW_PICKUPS);
export type PrReviewPickup = z.infer<typeof PrReviewPickupSchema>;

/** The states of a request. A step waiting on a request treats `posted` as done and the others as failed. */
export const PR_REVIEW_REQUEST_STATES = ['queued', 'started', 'skipped', 'posted', 'failed'] as const;
export const PrReviewRequestStateSchema = z.enum(PR_REVIEW_REQUEST_STATES);
export type PrReviewRequestState = z.infer<typeof PrReviewRequestStateSchema>;

/** Cap class: every source except a person's manual run counts toward the daily automatic-review cap. */
export const capClassOf = (s: PrReviewSource): PrReviewTrigger => (s === 'manual' ? 'manual' : 'auto');

/** An `updated` pull request is a follow-up round on the new commits, never a fresh full review. */
export const isFollowUpSource = (s: PrReviewSource): boolean => s === 'pr_updated';

const Sha40 = z.string().regex(/^[0-9a-f]{40}$/, 'a full commit hash');

/** What a request reviews: a pull request at a head, or a commit range on a branch (a merge or a scheduled range). */
export const PrReviewTargetSchema = z.discriminatedUnion('kind', [
  z
    .object({ kind: z.literal('pull_request'), prNumber: z.number().int().positive(), headSha: Sha40 })
    .strict(),
  z
    .object({
      kind: z.literal('commit_range'),
      branch: GitRefSchema,
      /** null: the first parent of `headSha` (the runner resolves it). */
      baseSha: Sha40.nullable(),
      headSha: Sha40,
      /** The pull request the merge came from, when the git host links one. */
      mergedPr: z.number().int().positive().nullable(),
    })
    .strict(),
]);
export type PrReviewTarget = z.infer<typeof PrReviewTargetSchema>;

/**
 * The one dedupe rule: repository + pull request or commit range + head. A range keys on its branch and head only, so a
 * later poll that sees a wider base..head with the same head is the same review.
 */
export function reviewDedupeKey(repoId: string, t: PrReviewTarget): string {
  return t.kind === 'pull_request'
    ? `${repoId}:pr:${t.prNumber}:${t.headSha}`
    : `${repoId}:range:${t.branch}:${t.headSha}`;
}

/** The change id of a range subject row in `pr_reviews` (unique per repository, like a pull request number). */
export function rangeChangeId(branch: string, headSha: string): string {
  return `range:${branch}:${headSha}`;
}

/** The title of a range subject: "Merge into main: abc1234..def5678" (a null base is the head's first parent). */
export function rangeTitle(
  source: PrReviewSource,
  branch: string,
  baseSha: string | null,
  headSha: string,
): string {
  const what = source === 'schedule' ? `Scheduled review of ${branch}` : `Changes on ${branch}`;
  const range = `${baseSha ? baseSha.slice(0, 7) : `${headSha.slice(0, 7)}^`}..${headSha.slice(0, 7)}`;
  return `${source === 'merge' ? `Merge into ${branch}` : what}: ${range}`.slice(0, 300);
}

/** The event a trigger is checked for. */
export interface PrReviewTriggerEvent {
  source: PrReviewSource;
  /** Pull request events: the branch the pull request targets. */
  baseBranch?: string;
  /** Merge events: the branch the merge landed on. */
  branch?: string;
}

/**
 * Does this event start a review under these settings? `mainBranch` is the repository's main branch (null when it is
 * not known: then 'default' matches nothing). Steps are explicit requests and always match; the settings still decide
 * the finding kinds, caps, model and effort of the review.
 */
export function triggerMatches(
  s: PrReviewRepoSettings,
  ev: PrReviewTriggerEvent,
  mainBranch: string | null,
): boolean {
  switch (ev.source) {
    case 'pr_opened':
    case 'pr_updated':
      if (!s.triggers.pullRequest || ev.baseBranch === undefined) return false;
      if (s.pullRequestBranches === 'default' && mainBranch === null) return false;
      return prBranchMatches(s.pullRequestBranches, ev.baseBranch, mainBranch ?? '');
    case 'merge':
      return (
        s.triggers.merge &&
        mainBranch !== null &&
        ev.branch !== undefined &&
        ev.branch === mergeBranchOf(s.mergeBranch, mainBranch)
      );
    case 'schedule':
      return s.triggers.schedule && !!s.scheduleCron;
    case 'manual':
      return s.triggers.manual;
    case 'journey_step':
    case 'workflow_step':
      return true;
  }
}

/**
 * Is the repository configured for PR review: PR-only, or settings that turn on the pull request, merge or schedule
 * trigger.
 */
export function configuredForPrReview(
  prOnly: boolean,
  settings: PrReviewRepoSettings | null | undefined,
): boolean {
  if (prOnly) return true;
  if (!settings) return false;
  return settings.triggers.pullRequest || settings.triggers.merge || settings.triggers.schedule;
}

/**
 * The branches whose heads the pull request list also reads: the merge branch, when the merge trigger or the schedule
 * is on. None without a known main branch when the setting is 'default'.
 */
export function watchedBranches(
  settings: PrReviewRepoSettings | null | undefined,
  mainBranch: string | null,
): string[] {
  if (!settings || !(settings.triggers.merge || settings.triggers.schedule)) return [];
  if (settings.mergeBranch === 'default' && mainBranch === null) return [];
  return [mergeBranchOf(settings.mergeBranch, mainBranch ?? '')];
}

/**
 * A branch head seen by the list. The first sight stores it and reviews nothing; a different head is a merge (a
 * review of the previous head..the new head). The same head is nothing new.
 */
export function branchHeadMove(
  previous: string | null | undefined,
  head: string,
): { kind: 'first_sight' } | { kind: 'unchanged' } | { kind: 'moved'; baseSha: string } {
  if (!previous) return { kind: 'first_sight' };
  if (previous === head) return { kind: 'unchanged' };
  return { kind: 'moved', baseSha: previous };
}
