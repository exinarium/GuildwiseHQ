import { z } from 'zod';
import { nextDay, zonedDayStart } from '../costs/index.ts';
import { Usage } from '../events/define.ts';
import { PostAsPlanSchema } from '../repo/post-as.ts';
import { localParts } from '../reporter/index.ts';
import { GitRefSchema } from '../safe.ts';
import { INTENT_LIMITS, ReviewAssessmentSchema, ReviewWorkItemSchema } from './assessment.ts';
import { FINDING_KINDS, FindingKindSchema } from './findings.ts';
import { ReviewerRunSpecSchema, ReviewFindingSchema } from './reviewer-run.ts';

/**
 * PR-only review: a project repository whose open pull requests are reviewed by reviewers instead of being built by
 * cards. A pull request seen on such a repository is recorded with a review state.
 */

/**
 * Review states of a recorded pull request. `not_reviewed` until a reviewer run completes; `needs_split`: over the size
 * budget, sent back to its author, and not reviewed until it is within the budget again; `size_exception_pending`: a size
 * exception was asked for and waits for the owner.
 */
export const PR_REVIEW_STATES = [
  'not_reviewed',
  'reviewed',
  'needs_split',
  'size_exception_pending',
] as const;
export const PrReviewStateSchema = z.enum(PR_REVIEW_STATES);
export type PrReviewState = z.infer<typeof PrReviewStateSchema>;

export const PR_REVIEW_TRIGGERS = ['auto', 'manual'] as const;
export const PrReviewTriggerSchema = z.enum(PR_REVIEW_TRIGGERS);
export type PrReviewTrigger = z.infer<typeof PrReviewTriggerSchema>;

/** today: inside today's admission window; later: waits for a following day; blocked: no ready reviewer workstation. */
export const PrReviewQueueSlotSchema = z.enum(['today', 'later', 'blocked']);
export type PrReviewQueueSlot = z.infer<typeof PrReviewQueueSlotSchema>;

/** At most this many open pull requests are listed per repository and poll; above it the list is not complete. */
export const PR_LIST_LIMIT = 200;

/** One open pull request (merge request) as the git host reports it. */
export const OpenChangeSchema = z.object({
  id: z.string().min(1).max(40),
  url: z.string().max(500),
  title: z.string().max(300),
  author: z.string().max(100).nullable(),
  head: z.string().max(200),
  base: z.string().max(200),
  createdAt: z.iso.datetime({ offset: true }),
  /** Added + removed lines as the forge reports them; null/absent when it does not say. */
  changedLines: z.number().int().nonnegative().nullable().optional(),
  /** Files changed as the forge reports them; absent from an older runner (the size is then unknown). */
  changedFiles: z.number().int().nonnegative().nullable().optional(),
  /** Opened from a fork: no pull request can be stacked on its head branch. */
  crossRepo: z.boolean().optional(),
  headSha: z
    .string()
    .regex(/^[0-9a-f]{40}$/)
    .optional(),
});
export type OpenChange = z.infer<typeof OpenChangeSchema>;

/**
 * The head of a branch the list was asked about (the merge trigger and the schedule), and the pull request whose merge
 * commit it is, when the git host links one.
 */
export const BranchHeadSchema = z.object({
  name: z.string().min(1).max(200),
  headSha: z.string().regex(/^[0-9a-f]{40}$/),
  mergedPr: z.number().int().positive().nullable(),
});
export type BranchHead = z.infer<typeof BranchHeadSchema>;

/**
 * The visibility of a repository as its git host reports it. `internal` (readable across an enterprise) is not
 * `private`: a fork pull request there is treated like one on a public repository.
 */
export const PrRepoVisibilitySchema = z.enum(['public', 'private', 'internal']);
export type PrRepoVisibility = z.infer<typeof PrRepoVisibilitySchema>;

/** `command.result` of `repo.list_prs`. `complete: false`: there were more open pull requests than listed. */
export const RepoListPrsResultSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    complete: z.boolean(),
    changes: z.array(OpenChangeSchema).max(PR_LIST_LIMIT),
    /** The heads of the branches asked for (`pr-list:2` runners); a branch that could not be read is left out. */
    branches: z.array(BranchHeadSchema).max(10).optional(),
    /** The base repository's visibility; absent when the runner could not read it (treated as public). */
    visibility: PrRepoVisibilitySchema.optional(),
  }),
  z.object({
    ok: z.literal(false),
    reason: z.enum(['no_clone', 'unsupported', 'not_connected', 'error']),
    error: z.string().max(400).optional(),
  }),
]);
export type RepoListPrsResult = z.infer<typeof RepoListPrsResultSchema>;

/** Why a PR-only repository is not being polled (shown to the owner next to the switch). */
export const PR_REVIEW_PROBLEMS = [
  'no_clone',
  'old_runner',
  'unsupported',
  'not_connected',
  'error',
] as const;
export const PrReviewProblemSchema = z.enum(PR_REVIEW_PROBLEMS);
export type PrReviewProblem = z.infer<typeof PrReviewProblemSchema>;

/** The reviewers a pull request can have; the first is the smaller model. */
export const PR_REVIEWERS = ['first', 'second'] as const;
export const PrReviewerSchema = z.enum(PR_REVIEWERS);
export type PrReviewer = z.infer<typeof PrReviewerSchema>;

/** Boardroom: the first run uses the smaller model. */
export const REVIEWER_MODEL: Record<PrReviewer, { runtime: string; model: string }> = {
  first: { runtime: 'claude-code', model: 'sonnet' },
  second: { runtime: 'claude-code', model: 'opus' },
};

/**
 * The reviewers of every live review round. The second reviewer (Opus) is added per project, by the owner's switch and
 * only after a replay has been recorded (`reviewersFor` on the server).
 */
export const LIVE_REVIEWERS = ['first'] as const satisfies readonly PrReviewer[];

/** Announced by a runner that can stop a live reviewer run (`pr_review.cancel`). A two-reviewer round needs it. */
export const PR_REVIEW_PAIR_CAPABILITY = 'pr-review-pair:1';

/** A review round: one or two reviewer runs on one pull request, merged and posted once. */
export const PR_REVIEW_ROUND_STATES = [
  'running',
  'posting',
  'posted',
  'timed_out',
  'failed',
  'unchanged',
] as const;
export const PrReviewRoundStateSchema = z.enum(PR_REVIEW_ROUND_STATES);
export type PrReviewRoundState = z.infer<typeof PrReviewRoundStateSchema>;

/** `pr_review.cancel`: stops a live run whose partner timed out or failed. */
export const PrReviewCancelPayloadSchema = z
  .object({ runId: z.uuid(), reason: z.enum(['partner_timeout', 'partner_failed']) })
  .strict();
export type PrReviewCancelPayload = z.infer<typeof PrReviewCancelPayloadSchema>;
export const PrReviewCancelResultSchema = z.object({ found: z.boolean() });
export type PrReviewCancelResult = z.infer<typeof PrReviewCancelResultSchema>;

export const SetSecondReviewerRequestSchema = z.object({ enabled: z.boolean() }).strict();
export type SetSecondReviewerRequest = z.infer<typeof SetSecondReviewerRequestSchema>;

/** A reviewer run stops after this long, whatever it is doing. */
export const PR_REVIEW_TIMEOUT_MS = 10 * 60_000;

/** Announced by a runner that understands `pr_review.run` and `pr_review.post`. */
export const PR_REVIEW_CAPABILITY = 'pr-review:1';

/** Announced by a runner that takes a follow-up round (`previous`), posts commit comments and marks findings fixed. */
export const PR_REVIEW_FOLLOWUP_CAPABILITY = 'pr-review-followup:1';

/** Announced by a runner that reviews a commit range on a branch (`range` in `pr_review.run`, `prNumber` 0). */
export const PR_REVIEW_RANGE_CAPABILITY = 'pr-review-range:1';

/** A commit range on a branch: `baseSha..headSha`; a null base is the first parent of the head. */
export const PrReviewRunRangeSchema = z
  .object({
    branch: GitRefSchema,
    baseSha: z
      .string()
      .regex(/^[0-9a-f]{40}$/)
      .nullable(),
    headSha: z.string().regex(/^[0-9a-f]{40}$/),
  })
  .strict();
export type PrReviewRunRange = z.infer<typeof PrReviewRunRangeSchema>;

export const PR_REVIEW_RUN_STATES = [
  'running',
  'completed',
  'posted',
  'timed_out',
  'failed',
  'offline_completed',
  'cancelled',
  'unchanged',
] as const;
export const PrReviewRunStateSchema = z.enum(PR_REVIEW_RUN_STATES);
export type PrReviewRunState = z.infer<typeof PrReviewRunStateSchema>;

const Sha40 = z.string().regex(/^[0-9a-f]{40}$/);

/** The replay block of an offline run: the merged pull request to review at its recorded head. */
export const ReplayRunBlockSchema = z
  .object({
    replayId: z.uuid(),
    replayPrId: z.uuid(),
    headSha: Sha40,
    mergeCommitSha: Sha40,
  })
  .strict();
export type ReplayRunBlock = z.infer<typeof ReplayRunBlockSchema>;

/** The kinds of a finding, in the order the summary lists them. */
export const REVIEW_FINDING_KINDS = FINDING_KINDS;

/** Why a finding needs a second opinion: a high-risk area, or the reviewer is unsure. */
export const SECOND_OPINION_AREAS = [
  'security',
  'data',
  'money',
  'auth',
  'concurrency',
  'migration',
  'large_deletion',
  'unsure',
] as const;
export const SecondOpinionAreaSchema = z.enum(SECOND_OPINION_AREAS);
export type SecondOpinionArea = z.infer<typeof SecondOpinionAreaSchema>;

/** What the model writes (validated on the runner). The kind and second-opinion fields default for older output. */
export const ReviewerFindingSchema = z.object({
  path: z.string().min(1).max(500),
  /** A line in the new file; null: the finding is about the file or the pull request. */
  line: z.number().int().positive().nullable(),
  severity: z.enum(['high', 'medium', 'low']),
  title: z.string().min(1).max(200),
  body: z.string().min(1).max(4000),
  /** Absent (older output, stored events): `defect`. */
  kind: FindingKindSchema.optional(),
  /** Worth a second look: a high-risk area or an uncertain finding. Area and reason are set whenever this is true. */
  secondOpinion: z.boolean().optional(),
  secondOpinionArea: SecondOpinionAreaSchema.nullable().optional(),
  /** One sentence. */
  secondOpinionReason: z.string().max(240).nullable().optional(),
});
export type ReviewerFinding = z.infer<typeof ReviewerFindingSchema>;

/** A reference to an earlier open finding in a follow-up round's prompt. */
export const EarlierFindingRefSchema = z.string().regex(/^E\d{1,2}$/);

/** The reviewer's answer per acceptance criterion (`C1`, `C2`, … as the prompt numbered them). */
export const ReviewerCriterionSchema = z.object({
  id: z.string().min(1).max(8),
  status: z.enum(['met', 'not_met', 'unclear']),
  evidence: z.string().max(500).default(''),
  /** Nothing ran or checked the criterion (status `unclear`): told apart from a check that failed. */
  neverRan: z.boolean().optional(),
});
export const ReviewerFileSchema = z.object({
  path: z.string().min(1).max(500),
  role: z.enum(['needed', 'supporting', 'unrelated']),
  reason: z.string().max(200).default(''),
});
export const ReviewerLeanerSchema = z.object({
  note: z.string().max(1000),
  linesSaved: z.number().int().nonnegative().nullable().default(null),
});
export const ReviewerTestSchema = z.object({
  behaviour: z.string().min(1).max(300),
  covered: z.boolean(),
  test: z.string().max(300).default(''),
});

export const ReviewerOutputSchema = z.object({
  summary: z.string().max(2000),
  findings: z.array(ReviewerFindingSchema).max(50),
  /** Follow-up only: earlier findings the new commits fix, by their prompt ref (E1..En). */
  resolved: z
    .array(z.object({ ref: EarlierFindingRefSchema, note: z.string().max(300) }))
    .max(50)
    .optional(),
  criteria: z.array(ReviewerCriterionSchema).max(30).optional(),
  files: z.array(ReviewerFileSchema).max(300).optional(),
  leaner: ReviewerLeanerSchema.nullable().optional(),
  tests: z.array(ReviewerTestSchema).max(20).optional(),
});
export type ReviewerOutput = z.infer<typeof ReviewerOutputSchema>;

/** `anchored`: the line is in a diff hunk (right side), so the host accepts it as an inline comment. */
export const PrReviewFindingSchema = ReviewerFindingSchema.extend({ anchored: z.boolean() });
export type PrReviewFinding = z.infer<typeof PrReviewFindingSchema>;

/** One open finding of an earlier round, sent with a follow-up run as `E1..En`. */
export const PreviousFindingSchema = z
  .object({
    findingId: z.uuid(),
    ref: EarlierFindingRefSchema,
    path: z.string().max(500),
    line: z.number().int().positive().nullable(),
    kind: FindingKindSchema,
    severity: z.enum(['high', 'medium', 'low']),
    title: z.string().max(200),
    body: z.string().max(4000),
    commentId: z.number().int().positive().nullable(),
  })
  .strict();
export type PreviousFinding = z.infer<typeof PreviousFindingSchema>;

/** The last posted round of the pull request: its head and its findings that are still open. */
export const PreviousRoundSchema = z
  .object({
    roundId: z.uuid(),
    headSha: Sha40,
    findings: z.array(PreviousFindingSchema).max(50),
  })
  .strict();
export type PreviousRound = z.infer<typeof PreviousRoundSchema>;

/** `pr_review.run`: no commit ids (the server has none: the runner looks them up). Never a token. */
export const PrReviewRunPayloadSchema = z
  .object({
    runId: z.uuid(),
    projectId: z.uuid(),
    prReviewId: z.uuid(),
    projectRepoId: z.uuid(),
    remoteUrlNormalized: z.string().max(500),
    /** 0 exactly when `range` is set. */
    prNumber: z.number().int().nonnegative(),
    baseRef: GitRefSchema,
    /** A commit range on a branch instead of a pull request; sent only to `pr-review-range:1` runners. */
    range: PrReviewRunRangeSchema.optional(),
    title: z.string().max(300),
    reviewer: PrReviewerSchema,
    runtime: z.string().max(40),
    model: z.string().max(120),
    /** The reviewer's effort; sent only to `pr-review-settings:1` runners (absent: the model's default). */
    effort: z.string().max(20).optional(),
    timeoutMs: z.number().int().positive().max(PR_REVIEW_TIMEOUT_MS),
    /** Offline run (20-PR replay): nothing is posted and no reviewer token is needed. `prReviewId` is the replay PR id. */
    offline: z.literal(true).optional(),
    replay: ReplayRunBlockSchema.optional(),
    /** The project's "post as" plan (absent: no app selected, today's credentials). */
    postAs: PostAsPlanSchema.optional(),
    /** Follow-up round: only for `pr-review-followup:1` runners. */
    previous: PreviousRoundSchema.optional(),
    /** The card the pull request was made for; sent only to `pr-review-intent:1` runners (an older runner refuses it). */
    workItem: ReviewWorkItemSchema.optional(),
    /** The pull request description, used instead of fetching it (benchmark and offline use only). */
    prBody: z.string().max(INTENT_LIMITS.prBody).optional(),
  })
  .strict()
  .refine((p) => !p.replay || p.offline === true, { message: 'replay requires offline' })
  .refine((p) => (p.prNumber === 0) === (p.range !== undefined), {
    message: 'a range run has pull request number 0, a pull request run has none',
  });
export type PrReviewRunPayload = z.infer<typeof PrReviewRunPayloadSchema>;

/** A runner that announces this takes `workItem` and `prBody` in `pr_review.run` and answers with kinds and an assessment. */
export const PR_REVIEW_INTENT_CAPABILITY = 'pr-review-intent:1';

export const PR_REVIEW_FAILURE_CODES = [
  'model_error',
  'bad_output',
  'no_checkout',
  'head_moved',
  'no_token',
  'unsupported',
  'runtime_unavailable',
  'cancelled',
  'error',
] as const;
export const PrReviewFailureCodeSchema = z.enum(PR_REVIEW_FAILURE_CODES);
export type PrReviewFailureCode = z.infer<typeof PrReviewFailureCodeSchema>;

/** `command.result` of `pr_review.run`. The run never posts. */
export const PrReviewRunResultSchema = z.discriminatedUnion('outcome', [
  z.object({
    outcome: z.literal('completed'),
    headSha: Sha40,
    baseSha: Sha40,
    durationMs: z.number().int().nonnegative(),
    summary: z.string().max(2000),
    findings: z.array(PrReviewFindingSchema).max(50),
    /** Added + removed lines of the change; absent when the runner could not count them (the cap is then 5). */
    changedLines: z.number().int().nonnegative().optional(),
    usage: Usage.optional(),
    /** Criteria, file roles, leaner note and tests; absent from an older runner. */
    assessment: ReviewAssessmentSchema.optional(),
    /** Follow-up only: earlier findings the new commits fix (mapped from the prompt refs). */
    resolved: z
      .array(z.object({ findingId: z.uuid(), note: z.string().max(300) }))
      .max(50)
      .optional(),
    /** Follow-up only: the head the round reviewed from; `rewritten`: history changed, the whole change was reviewed. */
    followUp: z.object({ sinceSha: Sha40, rewritten: z.boolean() }).optional(),
    /** The REVIEW.md the run read (never its text); absent: none, or an older runner. */
    houseRules: z
      .object({
        source: z.enum(['head', 'base']),
        bytes: z.number().int().nonnegative(),
        truncated: z.boolean(),
        changed: z.boolean(),
      })
      .optional(),
  }),
  /** Follow-up: the head is the one already reviewed. Nothing was checked out or reviewed. */
  z.object({
    outcome: z.literal('unchanged'),
    headSha: Sha40,
    durationMs: z.number().int().nonnegative(),
  }),
  z.object({
    outcome: z.literal('timeout'),
    durationMs: z.number().int().nonnegative(),
    phase: z.enum(['checkout', 'review']),
  }),
  z.object({
    outcome: z.literal('failed'),
    durationMs: z.number().int().nonnegative(),
    code: PrReviewFailureCodeSchema,
    error: z.string().max(400),
    retryable: z.boolean(),
  }),
]);
export type PrReviewRunResult = z.infer<typeof PrReviewRunResultSchema>;

/** `pr_review.post`: what the poster takes, plus finding ids for the result. Never a token. */
export const PrReviewPostPayloadSchema = z
  .object({
    /** The posting id: the round id (for a round of one it equals the run id). */
    runId: z.uuid(),
    /** `prNumber` is 0 only for a commit target (a commit range without a pull request). */
    spec: ReviewerRunSpecSchema.extend({ prNumber: z.number().int().nonnegative() }),
    /** Ends with the run marker (`prReviewMarker`), which makes a repeated post harmless. */
    summary: z.string().max(60_000),
    findings: z.array(z.object({ findingId: z.uuid(), finding: ReviewFindingSchema })).max(50),
    /** The project's "post as" plan (absent: no app selected, today's credentials). */
    postAs: PostAsPlanSchema.optional(),
    /** `reviewHeadMarker(head)`, also in the summary: no second review is posted on a head already reviewed. */
    headMarker: z.string().max(100).optional(),
    /** Earlier inline findings to mark fixed on the pull request. */
    fixed: z
      .array(
        z
          .object({
            findingId: z.uuid(),
            commentId: z.number().int().positive(),
            sha: Sha40,
            note: z.string().max(300),
          })
          .strict(),
      )
      .max(50)
      .optional(),
    /** A commit range without a pull request: posted as a commit comment on `sha`, never on a pull request. */
    target: z
      .object({ kind: z.literal('commit'), sha: Sha40 })
      .strict()
      .optional(),
  })
  .strict()
  .refine((p) => p.spec.prNumber > 0 || p.target?.kind === 'commit', {
    message: 'a pull request post needs its pull request number',
    path: ['spec', 'prNumber'],
  })
  .refine((p) => p.target?.kind !== 'commit' || !p.fixed?.length, {
    message: 'a commit comment marks no earlier findings fixed',
    path: ['fixed'],
  });
export type PrReviewPostPayload = z.infer<typeof PrReviewPostPayloadSchema>;

export const PrReviewPostResultSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    reviewUrl: z.string().max(500),
    alreadyPosted: z.boolean(),
    /** The inline comment of each posted finding, found by its finding marker. */
    comments: z
      .array(z.object({ findingId: z.uuid(), commentId: z.number().int().positive() }))
      .max(50)
      .optional(),
    /** Earlier findings whose comment now shows them fixed. */
    fixedMarked: z.array(z.uuid()).max(50).optional(),
  }),
  z.object({
    ok: z.literal(false),
    code: z.enum(['no_token', 'forbidden', 'not_found', 'stale_head', 'unsupported', 'unreachable', 'error']),
    error: z.string().max(400),
  }),
]);
export type PrReviewPostResult = z.infer<typeof PrReviewPostResultSchema>;

/** The hidden line a posted review ends with, so a resent post command finds the review it already made. */
export const prReviewMarker = (runId: string): string => `<!-- review-run:${runId} -->`;

/** Body of POST /api/projects/:id/pull-requests/:prReviewId/review. An empty body reviews the PR as it is now. */
export const PrReviewTriggerRequestSchema = z
  .object({
    /** The timed-out run this re-run replaces, as the page showed it. The server checks it is still the latest run. */
    previousRunId: z.uuid().optional(),
  })
  .strict();
export type PrReviewTriggerRequest = z.infer<typeof PrReviewTriggerRequestSchema>;

/** What the viewer may start by hand on a PR; null = nothing (not a spend owner, reviewed, closed, run active). */
export const PrReviewManualActionSchema = z
  .object({ kind: z.enum(['review_now', 'rerun', 'review_again']), previousRunId: z.uuid().nullable() })
  .nullable();
export type PrReviewManualAction = z.infer<typeof PrReviewManualActionSchema>;

/** `pr_review.notice`: a body-only comment review that tells the author to split the pull request. Never a token. */
export const PrReviewNoticePayloadSchema = z
  .object({
    noticeId: z.uuid(),
    projectRepoId: z.uuid(),
    remoteUrlNormalized: z.string().max(500),
    prNumber: z.number().int().positive(),
    headSha: Sha40.optional(),
    body: z.string().max(5000),
    /** The project's "post as" plan; sent only to `post-as:2` runners (an older runner refuses the field). */
    postAs: PostAsPlanSchema.optional(),
  })
  .strict();
export type PrReviewNoticePayload = z.infer<typeof PrReviewNoticePayloadSchema>;

export const PrReviewNoticeResultSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), reviewUrl: z.string().max(500), alreadyPosted: z.boolean() }),
  z.object({
    ok: z.literal(false),
    code: z.enum([
      'no_token',
      'unsupported',
      'unreachable',
      'forbidden',
      'not_found',
      'app_identity_failed',
      'error',
    ]),
    error: z.string().max(400),
  }),
]);
export type PrReviewNoticeResult = z.infer<typeof PrReviewNoticeResultSchema>;

/** What the owner sees for one recorded pull request (project view, Pull requests tab). */
export const PrReviewDtoSchema = z.object({
  id: z.uuid(),
  repoId: z.uuid(),
  repoName: z.string(),
  changeId: z.string(),
  url: z.string(),
  title: z.string(),
  author: z.string().nullable(),
  openedAt: z.string(),
  state: PrReviewStateSchema,
  reviewedAt: z.string().nullable(),
  /** Null while `reviewersHidden` (blind marking). */
  reviewer: PrReviewerSchema.nullable(),
  /** Every reviewer of the posted round; null while hidden or before a review. */
  reviewers: z.array(PrReviewerSchema).nullable().optional(),
  /** True while the pull request has posted findings the owner has not marked: the reviewer is not shown. */
  reviewersHidden: z.boolean().optional(),
  unmarkedCount: z.number().optional(),
  /** `missing`: the repository's workstation holds no comment-only token, so no run starts. */
  reviewerToken: z.enum(['present', 'missing']).nullable(),
  /** Place in the run queue and why it waits; null when the pull request is not waiting in the queue. */
  queuePosition: z.number().int().positive().nullable().optional(),
  queueSlot: PrReviewQueueSlotSchema.nullable().optional(),
  /** What the viewer may start by hand now; null unless the viewer is a spend owner. */
  manualAction: PrReviewManualActionSchema.optional(),
  /** The live size check result; null when the size check does not apply to this pull request. */
  size: z
    .object({
      state: z.enum(['inactive', 'unknown', 'within', 'over']),
      total: z.number().optional(),
      budget: z.number().optional(),
      unit: z.enum(['changed_lines', 'changed_files']).optional(),
      members: z.array(z.object({ changeId: z.string(), size: z.number() })).optional(),
      complete: z.boolean().optional(),
      reason: z.string().optional(),
    })
    .nullable()
    .optional(),
  /** Why and when the pull request was sent back to its author, and whether the author was told. */
  split: z
    .object({
      reason: z.string(),
      total: z.number().nullable(),
      budget: z.number().nullable(),
      unit: z.enum(['changed_lines', 'changed_files']).nullable(),
      members: z.array(z.object({ changeId: z.string(), size: z.number() })),
      at: z.string().nullable(),
      notice: z
        .object({
          state: z.enum(['pending', 'queued', 'posted', 'failed']),
          postedAt: z.string().nullable(),
          url: z.string().nullable(),
          error: z.string().nullable(),
        })
        .nullable(),
    })
    .nullable()
    .optional(),
  /** A size exception: asked for and waiting for the owner, or approved (the pull request is reviewed over budget). */
  sizeException: z
    .object({
      id: z.uuid(),
      state: z.enum(['pending', 'approved']),
      dueAt: z.string(),
      size: z.number(),
    })
    .nullable()
    .optional(),
  /** `timed_out_twice`: a re-run timed out again within the budget; the owner decides. */
  attention: z.literal('timed_out_twice').nullable().optional(),
  reminder: z.object({ dueAt: z.string(), remindedAt: z.string().nullable() }).nullable().optional(),
  lastRun: z
    .object({
      state: PrReviewRunStateSchema,
      startedAt: z.string(),
      finishedAt: z.string().nullable(),
      durationMs: z.number().nullable(),
      timeoutMs: z.number(),
      error: z.string().nullable(),
      code: z.string().nullable(),
      postedCount: z.number(),
      reviewUrl: z.string().nullable(),
      trigger: PrReviewTriggerSchema.optional(),
      /** The timed-out run this run is a re-run of. */
      rerunOf: z.object({ runId: z.uuid(), startedAt: z.string() }).nullable().optional(),
      /** Findings the run produced, how many were held back by the cap, the cap, and the lines it came from. */
      findingsCount: z.number().optional(),
      heldBackCount: z.number().optional(),
      findingsCap: z.number().nullable().optional(),
      changedLines: z.number().nullable().optional(),
      /** The latest review round: how many runs it had, duplicates combined, and each run. Reviewer and model are null while hidden. */
      runCount: z.number().optional(),
      mergedCount: z.number().nullable().optional(),
      runs: z
        .array(
          z.object({
            state: PrReviewRunStateSchema,
            durationMs: z.number().nullable(),
            reviewer: PrReviewerSchema.nullable(),
            model: z.string().nullable(),
          }),
        )
        .optional(),
      /** Posted findings of the round that are worth a second look. */
      secondOpinionCount: z.number().optional(),
      /** A follow-up round: earlier findings it closed (null before it is posted). */
      closedCount: z.number().nullable().optional(),
      /** A follow-up round: the head reviewed before. */
      followUp: z.object({ sinceSha: z.string() }).nullable().optional(),
      /** The newest review posted on the pull request by any round (a later round may not have posted yet). */
      lastPostedReviewUrl: z.string().nullable().optional(),
      /** Findings posted on the pull request by every round, open and fixed. */
      allPostedCount: z.number().optional(),
    })
    .nullable(),
});
export type PrReviewDto = z.infer<typeof PrReviewDtoSchema>;

// ---- daily cap on automatic reviews (PRD v22 F1.4) --------------------------------------------------------------

/** Boardroom default; the owner sets the cap per project. */
export const PR_REVIEW_DAILY_CAP_DEFAULT = 20;
export const PR_REVIEW_DAILY_CAP_MAX = 100;
export const PrReviewDailyCapSchema = z.number().int().min(1).max(PR_REVIEW_DAILY_CAP_MAX);
export const SetPrReviewCapRequestSchema = z.object({ cap: PrReviewDailyCapSchema });
export type SetPrReviewCapRequest = z.infer<typeof SetPrReviewCapRequestSchema>;

/** The local calendar day of `at` in `timeZone` (UTC when unknown or unset), with its [start, next) instants. */
export function reviewDayOf(
  at: Date,
  timeZone: string | null | undefined,
): { day: string; start: Date; next: Date } {
  const day = localParts(at, timeZone).date;
  return { day, start: zonedDayStart(day, timeZone), next: zonedDayStart(nextDay(day), timeZone) };
}

export interface QueueCandidate {
  id: string;
  openedAt: Date;
  changedLines: number | null;
}

/**
 * Run order of the queue: oldest first by the local day the pull request was opened; the same day: fewer changed lines
 * first (unknown size last); then the earlier open time; then the id (stable).
 */
export function compareQueue(tz: string | null | undefined) {
  return (a: QueueCandidate, b: QueueCandidate): number => {
    const da = localParts(a.openedAt, tz).date;
    const db = localParts(b.openedAt, tz).date;
    if (da !== db) return da < db ? -1 : 1;
    const la = a.changedLines ?? Number.POSITIVE_INFINITY;
    const lb = b.changedLines ?? Number.POSITIVE_INFINITY;
    if (la !== lb) return la < lb ? -1 : 1;
    if (a.openedAt.getTime() !== b.openedAt.getTime()) return a.openedAt.getTime() - b.openedAt.getTime();
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  };
}

/** How many automatic reviews may still start today (never negative: the owner may lower the cap mid-day). */
export const autoReviewsLeft = (used: number, cap: number): number => Math.max(0, cap - used);

export const PR_REVIEW_BLOCKED_REASONS = [
  'reviewer_token_missing',
  'runner_outdated',
  'workstation_offline',
] as const;
export const PrReviewBlockedReasonSchema = z.enum(PR_REVIEW_BLOCKED_REASONS);
export type PrReviewBlockedReason = z.infer<typeof PrReviewBlockedReasonSchema>;

export const PrReviewQueueItemSchema = z.object({
  prReviewId: z.uuid(),
  /** 1 = runs next; blocked pull requests keep their place in run order. */
  position: z.number().int().positive(),
  repoId: z.uuid(),
  repoName: z.string(),
  changeId: z.string(),
  title: z.string(),
  url: z.string(),
  author: z.string().nullable(),
  openedAt: z.string(),
  openedDay: z.string(),
  changedLines: z.number().int().nullable(),
  slot: PrReviewQueueSlotSchema,
  blockedReason: PrReviewBlockedReasonSchema.nullable(),
  blockedProblem: z.string().nullable(),
});
export type PrReviewQueueItem = z.infer<typeof PrReviewQueueItemSchema>;

export const PrReviewQueueDtoSchema = z.object({
  day: z.string(),
  timeZone: z.string(),
  resetsAt: z.string(),
  used: z.number().int().nonnegative(),
  cap: z.number().int().positive(),
  /** Reviews the owner started by hand today: shown, never counted. */
  manualToday: z.number().int().nonnegative(),
  items: z.array(PrReviewQueueItemSchema),
});
export type PrReviewQueueDto = z.infer<typeof PrReviewQueueDtoSchema>;

/** Plain words for the codes a PR review request's reason carries (`<round state>: <code>`, for example `failed: forbidden`). */
const PR_REVIEW_FAILURE_TEXT: Record<string, string> = {
  not_found: 'the pull request could not be found on GitHub',
  forbidden: 'GitHub refused the review (no access)',
  unreachable: 'GitHub could not be reached',
  timeout: 'the review took too long and was stopped',
  timed_out: 'the review took too long and was stopped',
  no_token: 'no comment-only GitHub token is set for this repository',
  head_moved: 'the pull request changed while it was reviewed',
  stale_head: 'the pull request changed while it was reviewed',
  heads_differ: 'the pull request changed while it was reviewed',
  runtime_unavailable: 'no reviewer workstation could run the review',
  no_checkout: 'no reviewer workstation could run the review',
  post_unfinished: 'posting to GitHub did not finish',
  model_error: 'the reviewer model failed',
  bad_output: 'the reviewer model failed',
  cancelled: 'the review was cancelled',
};

/**
 * The plain sentence for why a PR review could not run or be posted, from a request reason. The most specific known code
 * wins (`failed: forbidden` is "GitHub refused the review"); an unknown reason is kept in brackets. Always a sentence.
 */
export function prReviewFailureText(reason: string | null | undefined): string {
  const r = (reason ?? '').trim();
  if (!r) return 'the review could not run or be posted (unknown reason)';
  const codes = r.split(/[^A-Za-z_]+/).filter(Boolean);
  // the end code comes after the round state: look from the end
  for (const c of [...codes].reverse()) {
    if (Object.hasOwn(PR_REVIEW_FAILURE_TEXT, c)) return PR_REVIEW_FAILURE_TEXT[c] as string;
  }
  return `the review could not run or be posted (${r})`;
}
