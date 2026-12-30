import { z } from 'zod';
import { HostedCiEvidenceSchema } from '../testing/test-file-results.ts';
import { E2E_CHANGES_PER_CARD_MAX, E2eChangeClaimSchema, E2eChangeResultSchema } from './e2e-changes.ts';
import { RequirementChecklistSchema } from './requirement-checklist.ts';

export const CardType = z.enum([
  'feature',
  'bug',
  'support',
  'refactor',
  'docs',
  'research',
  'feed',
  'regression',
  // Business mode (no repository): the default workflows are in workflows/business.ts.
  'enquiry',
  'follow_up',
  'document_request',
  'reminder',
  'report',
  'quote',
]);
export type CardType = z.infer<typeof CardType>;

/** The card types of business organizations. They never use a repository. */
export const BUSINESS_CARD_TYPES = [
  'enquiry',
  'follow_up',
  'document_request',
  'reminder',
  'report',
  'quote',
] as const;
export type BusinessCardType = (typeof BUSINESS_CARD_TYPES)[number];
export const isBusinessCardType = (t: string | null | undefined): t is BusinessCardType =>
  (BUSINESS_CARD_TYPES as readonly string[]).includes(t ?? '');
/** UI labels of the business types (the developer types keep showing their raw value). */
export const BUSINESS_CARD_TYPE_LABELS: Record<BusinessCardType, string> = {
  enquiry: 'Enquiry',
  follow_up: 'Follow-up',
  document_request: 'Document request',
  reminder: 'Reminder',
  report: 'Report',
  quote: 'Quote',
};

export const CardStatus = z.enum([
  'draft',
  'queued',
  'claimed',
  'blocked',
  'waiting',
  'held',
  'done',
  'cancelled',
]);
export type CardStatus = z.infer<typeof CardStatus>;

/**
 * The completion actions a command may set. `push_branch` was retired (backlog #61: no card or agent branch is pushed
 * unless the goal is a pull request); it is only kept in the Stored* variants below so old events, rows and
 * finalized cards still parse.
 */
export const CompletionAction = z.enum(['pr', 'merge']);
export type CompletionAction = z.infer<typeof CompletionAction>;

/** Every completion action ever stored, including the retired `push_branch`. Events and responses use this. */
export const StoredCompletionAction = z.enum(['pr', 'push_branch', 'merge']);
export type StoredCompletionAction = z.infer<typeof StoredCompletionAction>;

/** A completion action, or `none`: an investigation-only card whose report lives in the vault ends without any git step. */
export const FinalizeAction = z.enum(['pr', 'merge', 'none']);
export type FinalizeAction = z.infer<typeof FinalizeAction>;

/** Like `FinalizeAction`, plus the retired `push_branch`: old `FinalizeRequested` / `CardFinalized` events. */
export const StoredFinalizeAction = z.enum(['pr', 'push_branch', 'merge', 'none']);
export type StoredFinalizeAction = z.infer<typeof StoredFinalizeAction>;

/**
 * What each completion action means, in the words of the UI and the docs. Two branches per repository: the **main
 * branch** (where pull requests go) and the **working branch** (where card work is integrated; may be the same).
 * The stored values are unchanged: `merge` is "commit and push to the working branch".
 */
export const COMPLETION_ACTION_LABELS: Record<
  StoredCompletionAction,
  { label: string; description: string }
> = {
  merge: {
    label: 'Commit and push to the working branch',
    description:
      'No pull request. The card branch is merged into the working branch and the working branch is pushed. A missing working branch is created from the main branch first.',
  },
  pr: {
    label: 'Pull request',
    description:
      'The card branch is pushed and a pull request is opened for review into the working branch (the main branch when you use one branch). Pull requests from the working branch to the main branch are opened from the project settings.',
  },
  push_branch: {
    label: 'Push the card branch only (retired)',
    description:
      'No longer offered: a card branch is only pushed for a pull request. Cards that finished this way keep the label.',
  },
};

export const RiskTier = z.enum(['small', 'large']);
export type RiskTier = z.infer<typeof RiskTier>;

export const DecisionPolicy = z.enum(['owner_only', 'any_manager']);
export type DecisionPolicy = z.infer<typeof DecisionPolicy>;

export const CardOrigin = z.enum([
  'manual',
  'intake',
  'schedule',
  'test_failure',
  'full_suite',
  'regression',
  /** Opened by a failing unit suite of the full run after a merge. */
  'post_merge_suite',
  'interest',
  /** Started by a `subworkflow` stage of a parent card. */
  'subworkflow',
  /** Started by an automation trigger (a card stage, an intake ticket, ...). */
  'trigger',
  /** Started by an inbound e-mail. */
  'email',
  /** Started by a step of a journey instance. */
  'journey',
  /** Started by a public form submission. */
  'form',
]);
export type CardOrigin = z.infer<typeof CardOrigin>;

export const ReworkReason = z.enum([
  'missed_requirement',
  'broke_convention',
  'weak_tests',
  'poor_structure',
  'spec_unclear',
  'out_of_scope_test_change',
  /** A likely break of existing behaviour outside the card. */
  'regression_risk',
]);
export type ReworkReason = z.infer<typeof ReworkReason>;

export const DiffStats = z.object({
  files: z.number().int().nonnegative(),
  added: z.number().int().nonnegative(),
  removed: z.number().int().nonnegative(),
  architecturalPaths: z.array(z.string()).default([]),
  /** M9: how many of the changed files are test files (null/absent when the runner does not report it). */
  testFiles: z.number().int().nonnegative().optional(),
});
export type DiffStats = z.infer<typeof DiffStats>;

export const ClaimReleaseReason = z.enum([
  'handoff',
  'question',
  'agent_retired',
  'lease_expired',
  'runner_rejected',
  'runner_lost_shift',
  'shift_failed',
  'manual',
  'workstation_unlinked',
  'member_removed',
  'org_cancelled',
  'agent_moved',
  /** A builder's unfinished shift (`aom continue`): the card stays queued in Build on the same branch. */
  'continue',
]);
export type ClaimReleaseReason = z.infer<typeof ClaimReleaseReason>;

export const ThreadMessageKind = z.enum([
  'comment',
  'question',
  'answer',
  'handoff',
  'review',
  'evidence',
  'chat',
  'system',
]);
export type ThreadMessageKind = z.infer<typeof ThreadMessageKind>;

export const TestEvidence = z.object({
  commands: z.array(z.string()).default([]),
  summary: z.string(),
  outputExcerpt: z.string().default(''),
  /** `aom test fail --title`: the bug title (failures only). */
  title: z.string().optional(),
  /**
   * `aom test fail --scope`: where the failure lives. `e2e_spec`: the E2E spec or its fixtures need changing, which only
   * the tester may do, so the card goes back to the tester instead of a bug card for a builder. Absent or `product`:
   * the product is wrong (a bug card for the builder).
   */
  failureScope: z.enum(['product', 'e2e_spec']).optional(),
  /**
   * The tester's result for each open "E2E change required" entry. The CLI sends `claims` (entry numbers); the runner
   * checks them, maps them to entry ids and finds the commit, and sends `e2eChanges` (any agent-sent value is replaced).
   */
  e2eChangeClaims: z.array(E2eChangeClaimSchema).max(E2E_CHANGES_PER_CARD_MAX).optional(),
  e2eChanges: z.array(E2eChangeResultSchema).max(E2E_CHANGES_PER_CARD_MAX).optional(),
  /**
   * What the runner measured on GitHub Actions for the commit the regression's unit suites ran at (GWP-385). Set by the
   * runner on a suite failure report; any agent-sent value is replaced.
   */
  hostedCi: HostedCiEvidenceSchema.optional(),
});
export type TestEvidence = z.infer<typeof TestEvidence>;

/** The reviewer's overall risk of the change (`aom review --risk`). `unknown`: an older runner reported none. */
export const ReviewRisk = z.enum(['low', 'medium', 'high']);
export type ReviewRisk = z.infer<typeof ReviewRisk>;
export const StoredReviewRisk = z.enum(['low', 'medium', 'high', 'unknown']);
export type StoredReviewRisk = z.infer<typeof StoredReviewRisk>;
/** Size caps of the reviewer's risk text. */
export const RISK_ANALYSIS_MAX = 20000;
export const QA_FOCUS_MAX = 2000;

export const ReviewData = z.object({
  score: z.number().int().min(1).max(5),
  reasons: z.array(ReworkReason).optional(),
  criteriaMissed: z.array(z.string()).optional(),
  /** Absent from an older runner: the server stores `unknown`. */
  risk: ReviewRisk.optional(),
  riskAnalysis: z.string().max(RISK_ANALYSIS_MAX).optional(),
  qaFocus: z.string().max(QA_FOCUS_MAX).optional(),
  /** The requirement checklist (GWP-114); absent from an older runner. */
  checklist: RequirementChecklistSchema.optional(),
});
export type ReviewData = z.infer<typeof ReviewData>;

/**
 * The priority of a card nobody prioritised (the API stays numeric, 1 = most urgent … 9). The labels in the UI are
 * Urgent 1, High 3, Normal 5, Low 8; before 2026-10 the default was 2, which now reads as Urgent, so it moved to 5.
 */
export const DEFAULT_CARD_PRIORITY = 5;
/** The old default: a `CardCreated` carrying it was never a conscious choice, so the projection reads it as the new default. */
export const LEGACY_DEFAULT_CARD_PRIORITY = 2;
