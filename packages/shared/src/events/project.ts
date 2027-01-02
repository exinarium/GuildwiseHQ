import { z } from 'zod';
import { AccountKeySchema, ClaudeAccountKeySchema } from '../claude/accounts.ts';
import { ForgeKindSchema, GitAccessMethodSchema } from '../forge/index.ts';
import { WorkingBranchReason } from '../hygiene/index.ts';
import { ProjectKeySchema } from '../ids.ts';
import { SizeUnitSchema, StoredRiskMapSchema } from '../projects/review-settings.ts';
import { LocalTestServicesSchema } from '../projects/test-services.ts';
import { CommitAsSchema } from '../repo/commit-identity.ts';
import { ComponentRulesSchema } from '../repo/component-rules.ts';
import { PostAsAppRefSchema } from '../repo/post-as.ts';
import { ReviewAssessmentSchema } from '../review/assessment.ts';
import { FindingDispositionSchema, FindingKindSchema } from '../review/findings.ts';
import { FindingMarkSchema } from '../review/marks.ts';
import {
  PR_REVIEW_FAILURE_CODES,
  PrReviewerSchema,
  PrReviewFindingSchema,
  PrReviewStateSchema,
  PrReviewTriggerSchema,
} from '../review/pr-review.ts';
import { SPLIT_REASONS } from '../review/size-check.ts';
import { KnownEnvFailuresSchema } from '../runs/post-merge.ts';
import { RegressionCatalogSchema, RegressionScopeSchema } from '../runs/regression-scope.ts';
import {
  BranchPrefixSchema,
  GitRefSchema,
  PrBranchPrefixSchema,
  ProjectPathSchema,
  VaultFolderSchema,
} from '../safe.ts';
import { defineEvent, Id, IsoDate } from './define.ts';

/**
 * The work/personal domain and the priority tier of a project were dropped (the organization ranks its projects; see
 * `ProjectsRanked`). Old events still carry them, so the schemas accept and ignore both.
 */
const LegacyDomain = z.enum(['work', 'personal']).optional();
const LegacyTier = z.number().int().min(1).max(4).optional();

export const ProjectKind = z.enum(['project', 'interest']);
export type ProjectKind = z.infer<typeof ProjectKind>;

/** Mutable project columns (also the body of PATCH /api/projects/:id). */
export const ProjectChangesSchema = z
  .object({
    name: z.string().min(1).max(120),
    workflowKey: z.string().min(1),
    branchPrefix: BranchPrefixSchema,
    workingBranch: GitRefSchema,
    /** How finished work lands by default: merge into the working branch after review and test, or a pull request. */
    defaultCompletion: z.enum(['merge', 'pr']),
    /** Repository hygiene deletes the branches of done or cancelled cards once their work is elsewhere (default on). */
    removeFinishedBranches: z.boolean(),
    /** Prefix of the branch a pull request is pushed under, `<prefix>/<ticket>` (empty: `feature`). */
    prBranchPrefix: PrBranchPrefixSchema,
    subCategories: z.array(z.string()),
    vaultFolder: VaultFolderSchema.nullable(),
    architecturalGlobs: z.array(z.string()),
    e2eGlobs: z.array(z.string()),
  })
  .partial();
export type ProjectChanges = z.infer<typeof ProjectChangesSchema>;

/** What the event log may still carry in a `ProjectUpdated` from before the ranking: accepted, never applied. */
const ProjectUpdatedChangesSchema = ProjectChangesSchema.extend({
  domain: LegacyDomain,
  priorityTier: LegacyTier,
});

/** What happens to an open card the new workflow cannot place: it finishes where it is, or it is cancelled. */
export const ConvertCardDecision = z.enum(['keep', 'cancel']);
export type ConvertCardDecision = z.infer<typeof ConvertCardDecision>;

export const projectEvents = [
  defineEvent(
    'ProjectCreated',
    z.object({
      projectId: Id,
      orgId: Id,
      /** Absent on events from before organizations (then the org's owner, `orgId`, created it). */
      createdByUserId: Id.optional(),
      key: ProjectKeySchema,
      name: z.string().min(1),
      /** Legacy: events from before the organization ranked its projects carry a domain and a tier; both are ignored. */
      domain: LegacyDomain,
      workflowKey: z.string().min(1),
      priorityTier: LegacyTier,
      branchPrefix: z.string(),
      workingBranch: z.string().min(1),
      subCategories: z.array(z.string()),
      vaultFolder: z.string().nullable(),
      /** `interest`: the hidden backing project of an interest (docs/design/restructure.md D1). Absent: a visible project. */
      kind: ProjectKind.optional(),
      /** The full vault-relative folder (`interests/<slug>`); absent: `projects/<vault folder or key>`. */
      vaultDir: z.string().min(1).optional(),
      /** People added with the project besides the Owners and Admins of the organization (a shared or private interest). */
      members: z.array(z.object({ userId: Id, role: z.enum(['owner', 'manager']) })).optional(),
    }),
  ),
  /** Data migration: a feed project became the backing project of an interest (hidden from every project list). */
  defineEvent(
    'ProjectKindChanged',
    z.object({ projectId: Id, kind: ProjectKind, interestId: Id, vaultDir: z.string().min(1).optional() }),
  ),
  defineEvent('ProjectUpdated', z.object({ projectId: Id, changes: ProjectUpdatedChangesSchema })),
  /**
   * The Owner or an Admin ordered the organization's projects (drag and drop on the Projects page, or the data migration):
   * `projectIds` is the whole order, first = most important. The projector gives each its position as `rank`. A new
   * project (`ProjectCreated`) goes to the bottom. Interest projects are never ranked.
   */
  defineEvent(
    'ProjectsRanked',
    z.object({
      orgId: Id,
      projectIds: z.array(Id).min(1),
      rankedBy: Id.optional(),
      /** `migration`: the "drop personal" data migration put personal projects below the work ones. */
      reason: z.enum(['manual', 'migration']).default('manual'),
    }),
  ),
  /** The data migration pointed a project at its folder in the organization vault (`personal/projects/<key>` after the merge). */
  defineEvent('ProjectVaultDirSet', z.object({ projectId: Id, vaultDir: z.string().min(1) })),
  defineEvent(
    'ProjectRepoAdded',
    z.object({
      projectId: Id,
      repoId: Id,
      name: z.string().min(1),
      remoteUrl: z.string().min(1),
      remoteUrlNormalized: z.string().min(1),
      workingBranch: z.string().optional(),
      /** The git provider chosen for the repository (absent: detected from the URL). */
      forge: ForgeKindSchema.optional(),
      /** The sub directory of the repository the project lives in (absent: the repository root). */
      projectPath: ProjectPathSchema.optional(),
      /** `ssh` or `https` for this repository (absent: the workstation default of the git host). */
      accessMethod: GitAccessMethodSchema.optional(),
      /** The main branch (where pull requests go); absent: the repository's default branch. */
      mainBranch: GitRefSchema.optional(),
      /** Set when the code is kept on that computer (a runner-made local repository, no git host). */
      localWorkstationId: Id.optional(),
    }),
  ),
  /**
   * The owner set (or cleared, `mainBranch: null`) the main branch of a repository: the branch pull requests go to and the
   * working branch is created from. Cleared: the repository's default branch.
   */
  defineEvent(
    'ProjectRepoMainBranchSet',
    z.object({ projectId: Id, repoId: Id, mainBranch: GitRefSchema.nullable(), setBy: Id.optional() }),
  ),
  /** The owner replaced the component version rules of a repository (empty: none); a release bumps those whose files changed. */
  defineEvent(
    'ProjectRepoComponentRulesSet',
    z.object({ projectId: Id, repoId: Id, rules: ComponentRulesSchema, setBy: Id.optional() }),
  ),
  /**
   * The owner set (or cleared, `commitAs: null`) the name and e-mail every commit of the project carries (backlog #65).
   * Not a secret. Cleared: the runner falls back to the identity of the clone or of the workstation.
   */
  defineEvent(
    'ProjectCommitAsSet',
    z.object({ projectId: Id, commitAs: CommitAsSchema.nullable(), setBy: Id.optional() }),
  ),
  /** The "Sign off commits (DCO)" project setting changed. */
  defineEvent('ProjectSignOffSet', z.object({ projectId: Id, signOff: z.boolean(), setBy: Id.optional() })),
  /** The "Sign off commits (DCO)" override of one repository changed (null: inherit the project value). */
  defineEvent(
    'ProjectRepoSignOffSet',
    z.object({ projectId: Id, repoId: Id, signOff: z.boolean().nullable(), by: Id }),
  ),
  /** The apps the project posts as changed (references only, never a key or token). Empty `apps` = none. */
  defineEvent(
    'ProjectPostAsAppsSet',
    z.object({
      projectId: Id,
      apps: z.array(PostAsAppRefSchema).max(8),
      previous: z.array(PostAsAppRefSchema).max(8),
      setBy: Id,
    }),
  ),
  /** The runner found the working branch missing in the repository and created it from `from` (pushed when `pushed`). */
  defineEvent(
    'ProjectRepoWorkingBranchCreated',
    z.object({
      projectId: Id,
      repoId: Id,
      workingBranch: z.string().min(1),
      from: z.string().min(1),
      pushed: z.boolean(),
    }),
  ),
  /** The runner fetched origin for a shift and saw these branches (agent branches left out): the repository's branch list. */
  defineEvent(
    'ProjectRepoBranchesObserved',
    z.object({ projectId: Id, repoId: Id, branches: z.array(z.string().min(1)).max(200) }),
  ),
  /** The owner chose (or cleared, `accessMethod: null`) how git reaches the repository: SSH key or API token / CLI login. */
  defineEvent(
    'ProjectRepoAccessSet',
    z.object({ projectId: Id, repoId: Id, accessMethod: GitAccessMethodSchema.nullable() }),
  ),
  /** The owner turned PR-only review on or off for a repository. On: open pull requests opened from `at` are recorded for review. */
  defineEvent(
    'ProjectRepoPrOnlySet',
    z.object({ projectId: Id, repoId: Id, prOnly: z.boolean(), at: IsoDate, by: Id }),
  ),
  /** An open pull request of a PR-only repository was seen for the first time; it waits for review. */
  defineEvent(
    'PrReviewRecorded',
    z.object({
      projectId: Id,
      repoId: Id,
      prReviewId: Id,
      changeId: z.string().min(1).max(40),
      url: z.string().max(500),
      title: z.string().max(300),
      author: z.string().max(100).nullable(),
      headBranch: z.string().max(200),
      baseBranch: z.string().max(200),
      openedAt: IsoDate,
      state: PrReviewStateSchema,
      changedLines: z.number().int().nonnegative().nullable().default(null),
    }),
  ),
  /** The size (added + removed lines) of a recorded pull request changed or became known. */
  defineEvent(
    'PrReviewSizeChanged',
    z.object({
      projectId: Id,
      repoId: Id,
      prReviewId: Id,
      changedLines: z.number().int().nonnegative().nullable(),
    }),
  ),
  /**
   * A commit range on a branch (a merge, or a range a step or schedule asked for) was recorded as a review subject. It is
   * reviewed like a pull request and posted as a commit comment on its head.
   */
  defineEvent(
    'PrReviewRangeRecorded',
    z.object({
      projectId: Id,
      repoId: Id,
      prReviewId: Id,
      branch: z.string().min(1).max(200),
      baseSha: z
        .string()
        .regex(/^[0-9a-f]{40}$/)
        .nullable(),
      headSha: z.string().regex(/^[0-9a-f]{40}$/),
      mergedPr: z.number().int().positive().nullable(),
      title: z.string().max(300),
      url: z.string().max(500),
      at: IsoDate,
    }),
  ),
  /** A recorded pull request is no longer open on the git host. */
  defineEvent('PrReviewClosed', z.object({ projectId: Id, repoId: Id, prReviewId: Id })),
  /** A reviewer run of a recorded pull request was sent to a workstation. */
  defineEvent(
    'PrReviewRunStarted',
    z.object({
      projectId: Id,
      repoId: Id,
      prReviewId: Id,
      runId: Id,
      /** The review round this run belongs to. Events from before rounds: the round is the run itself. */
      roundId: Id.optional(),
      reviewer: PrReviewerSchema,
      runtime: z.string().max(40),
      model: z.string().max(120),
      /** The effort sent to the runner (absent: none, the model's default). */
      effort: z.string().max(20).nullable().optional(),
      workstationId: Id,
      timeoutMs: z.number().int().positive(),
      /** Events from before the daily cap read as automatic. */
      trigger: PrReviewTriggerSchema.default('auto'),
      requestedBy: Id.nullable().default(null),
      /** The timed-out run a manual re-run replaces. */
      rerunOfRunId: Id.nullable().default(null),
      at: IsoDate,
    }),
  ),
  /** The run finished and handed back its findings. Nothing is on the pull request yet. */
  defineEvent(
    'PrReviewRunCompleted',
    z.object({
      projectId: Id,
      prReviewId: Id,
      runId: Id,
      headSha: z.string(),
      baseSha: z.string(),
      durationMs: z.number().int().nonnegative(),
      summary: z.string().max(2000),
      /** Optional: events from before the findings cap replay as all posted, line count unknown. */
      changedLines: z.number().int().nonnegative().nullable().optional(),
      findingsCap: z.number().int().min(1).max(5).optional(),
      findings: z
        .array(
          PrReviewFindingSchema.extend({
            findingId: Id,
            rank: z.number().int().positive().optional(),
            disposition: FindingDispositionSchema.optional(),
          }),
        )
        .max(50),
      /** Follow-up only: earlier findings the reviewer found fixed by the new commits. */
      resolved: z
        .array(z.object({ findingId: Id, note: z.string().max(300) }))
        .max(50)
        .optional(),
      /** Follow-up only: the head reviewed before; `rewritten`: the whole change was reviewed again. */
      followUp: z.object({ sinceSha: z.string(), rewritten: z.boolean() }).optional(),
      /** Criteria, file roles, leaner note and tests (absent from older runners and older events). */
      assessment: ReviewAssessmentSchema.optional(),
      /** The REVIEW.md the run read (never its text); absent: none, or an older runner. */
      houseRules: z
        .object({
          source: z.enum(['head', 'base']),
          bytes: z.number().int().nonnegative(),
          truncated: z.boolean(),
          changed: z.boolean(),
        })
        .optional(),
      at: IsoDate,
    }),
  ),
  /** A follow-up run found the head already reviewed: nothing was reviewed or posted. */
  defineEvent(
    'PrReviewRunUnchanged',
    z.object({
      projectId: Id,
      prReviewId: Id,
      runId: Id,
      roundId: Id,
      headSha: z.string(),
      durationMs: z.number().int().nonnegative(),
      at: IsoDate,
    }),
  ),
  /** The run hit its time limit. The pull request stays not reviewed and nothing is posted. */
  defineEvent(
    'PrReviewRunTimedOut',
    z.object({
      projectId: Id,
      prReviewId: Id,
      runId: Id,
      durationMs: z.number().int().nonnegative(),
      phase: z.enum(['checkout', 'review']),
      by: z.enum(['runner', 'server']),
      at: IsoDate,
    }),
  ),
  /** The size check found a pull request (or the chain it is stacked in) over the size budget: sent back to its author. */
  defineEvent(
    'PrReviewNeedsSplit',
    z.object({
      projectId: Id,
      repoId: Id,
      prReviewId: Id,
      /** One id per size check decision: the members of a chain share it. */
      checkId: Id,
      reason: z.enum(SPLIT_REASONS),
      unit: SizeUnitSchema,
      budget: z.number().int().nonnegative(),
      total: z.number().int().nonnegative(),
      members: z.array(z.object({ changeId: z.string(), size: z.number().int().nonnegative() })).max(200),
      runId: Id.optional(),
      /** The author notice that follows (one per member and decision). */
      noticeId: Id,
      at: IsoDate,
    }),
  ),
  /** A pull request that needed splitting is within the budget again (or the budget was removed): reviewable again. */
  defineEvent(
    'PrReviewSplitCleared',
    z.object({
      projectId: Id,
      repoId: Id,
      prReviewId: Id,
      checkId: Id,
      verdict: z.enum(['within', 'inactive']),
      total: z.number().int().nonnegative().optional(),
      budget: z.number().int().nonnegative().optional(),
      at: IsoDate,
    }),
  ),
  defineEvent(
    'PrReviewSplitNoticeQueued',
    z.object({
      projectId: Id,
      prReviewId: Id,
      noticeId: Id,
      workstationId: Id,
      attempt: z.number().int().positive(),
      at: IsoDate,
    }),
  ),
  defineEvent(
    'PrReviewSplitNoticePosted',
    z.object({
      projectId: Id,
      prReviewId: Id,
      noticeId: Id,
      reviewUrl: z.string().max(500),
      alreadyPosted: z.boolean(),
      at: IsoDate,
    }),
  ),
  defineEvent(
    'PrReviewSplitNoticeFailed',
    z.object({
      projectId: Id,
      prReviewId: Id,
      noticeId: Id,
      code: z.string().max(40),
      error: z.string().max(400),
      retryable: z.boolean(),
      at: IsoDate,
    }),
  ),
  /** A re-run timed out again while the pull request is within the budget: it stays not reviewed and the owner decides. */
  defineEvent(
    'PrReviewTimedOutTwice',
    z.object({
      projectId: Id,
      repoId: Id,
      prReviewId: Id,
      runId: Id,
      verdict: z.enum(['within', 'inactive', 'unknown']),
      total: z.number().int().nonnegative().optional(),
      budget: z.number().int().nonnegative().optional(),
      unit: SizeUnitSchema.optional(),
      deskItemId: Id,
      timerId: Id,
      at: IsoDate,
    }),
  ),
  /** The "timed out twice" mark of a pull request ended (the owner acted, or the pull request closed or needs a split). */
  defineEvent(
    'PrReviewAttentionCleared',
    z.object({ projectId: Id, prReviewId: Id, reason: z.enum(['owner_acted', 'closed']), at: IsoDate }),
  ),
  /** The run (or its posting) failed. The pull request stays not reviewed and the error is kept for the owner. */
  defineEvent(
    'PrReviewRunFailed',
    z.object({
      projectId: Id,
      prReviewId: Id,
      runId: Id,
      stage: z.enum(['run', 'post']),
      code: z.enum([...PR_REVIEW_FAILURE_CODES, 'forbidden', 'not_found', 'stale_head', 'unreachable']),
      error: z.string().max(400),
      retryable: z.boolean(),
      durationMs: z.number().int().nonnegative().optional(),
      at: IsoDate,
    }),
  ),
  /** The owner switched the second reviewer (Opus) on or off for live pull requests. `replayId`: the replay that allowed it. */
  defineEvent(
    'ProjectSecondReviewerSet',
    z.object({ projectId: Id, enabled: z.boolean(), by: Id, replayId: Id.nullable().default(null) }),
  ),
  /** The owner set (or, with null, cleared) a repository's PR review settings. Lenient: later rules never break old events. */
  defineEvent(
    'ProjectRepoPrReviewSettingsSet',
    z.object({
      projectId: Id,
      repoId: Id,
      settings: z.record(z.string(), z.unknown()).nullable(),
      by: Id,
    }),
  ),
  /** A review round started: the reviewers' runs follow as `PrReviewRunStarted` with this round id. */
  defineEvent(
    'PrReviewRoundStarted',
    z.object({
      projectId: Id,
      prReviewId: Id,
      roundId: Id,
      reviewers: z.array(PrReviewerSchema).min(1).max(2),
      trigger: PrReviewTriggerSchema.default('auto'),
      requestedBy: Id.nullable().default(null),
      workstationId: Id,
      /** A follow-up round: the posted round it follows and the head that round reviewed. */
      followUpOfRoundId: Id.nullable().optional(),
      sinceSha: z.string().nullable().optional(),
      at: IsoDate,
    }),
  ),
  /** The server stopped a run because its partner in the round timed out or failed. */
  defineEvent(
    'PrReviewRunCancelled',
    z.object({
      projectId: Id,
      prReviewId: Id,
      roundId: Id,
      runId: Id,
      reason: z.enum(['partner_timeout', 'partner_failed']),
      at: IsoDate,
    }),
  ),
  /** The runs of the round are merged and capped as one list. Overwrites rank and disposition of every finding of the round. */
  defineEvent(
    'PrReviewRoundMerged',
    z.object({
      projectId: Id,
      prReviewId: Id,
      roundId: Id,
      changedLines: z.number().int().nonnegative().nullable(),
      findingsCap: z.number().int().min(1).max(5),
      findings: z
        .array(
          z.object({
            findingId: Id,
            disposition: FindingDispositionSchema,
            rank: z.number().int().positive().nullable(),
            mergedInto: Id.nullable(),
            severity: z.enum(['high', 'medium', 'low']),
            /** The merged group's kind (absent in older events: the finding keeps its own). */
            kind: FindingKindSchema.optional(),
          }),
        )
        .max(100),
      at: IsoDate,
    }),
  ),
  /** The round ended without a post: a run timed out or failed, the heads differ, or the post did not finish. Nothing was posted. */
  defineEvent(
    'PrReviewRoundEnded',
    z.object({
      projectId: Id,
      prReviewId: Id,
      roundId: Id,
      outcome: z.enum(['timed_out', 'failed']),
      causeRunId: Id.nullable(),
      code: z.string().max(60).nullable(),
      at: IsoDate,
    }),
  ),
  /** The findings are on the pull request as one review: it now counts as reviewed. */
  defineEvent(
    'PrReviewPosted',
    z.object({
      projectId: Id,
      prReviewId: Id,
      runId: Id,
      /** The round that was posted (absent on events from before rounds: the round id is the run id). */
      roundId: Id.optional(),
      /** Every reviewer of the posted round. */
      reviewers: z.array(PrReviewerSchema).optional(),
      reviewer: PrReviewerSchema,
      reviewUrl: z.string().max(500),
      postedFindingIds: z.array(Id).max(50),
      /** The head the review is on. */
      headSha: z.string().optional(),
      /** The inline comment of each posted finding. */
      comments: z
        .array(z.object({ findingId: Id, commentId: z.number().int().positive() }))
        .max(50)
        .optional(),
      /** Earlier findings this round found fixed (shown as closed in the review). */
      fixed: z
        .array(z.object({ findingId: Id, note: z.string().max(300) }))
        .max(50)
        .optional(),
      at: IsoDate,
    }),
  ),
  /** The project owner marked a posted finding useful or noise. No reviewer in the payload (blind marking). */
  defineEvent(
    'PrReviewFindingMarked',
    z.object({
      projectId: Id,
      prReviewId: Id,
      runId: Id,
      findingId: Id,
      mark: FindingMarkSchema,
      previousMark: FindingMarkSchema.nullable(),
      markedBy: Id,
      at: IsoDate,
    }),
  ),
  /** The owner set (or cleared, `projectPath: null`) the sub directory of the repository the project lives in. */
  defineEvent(
    'ProjectRepoPathSet',
    z.object({ projectId: Id, repoId: Id, projectPath: ProjectPathSchema.nullable() }),
  ),
  /** The manager changed (or cleared, `forge: null`) the git provider of a repository. */
  defineEvent(
    'ProjectRepoForgeSet',
    z.object({ projectId: Id, repoId: Id, forge: ForgeKindSchema.nullable() }),
  ),
  defineEvent('ProjectRepoRemoved', z.object({ projectId: Id, repoId: Id })),
  /**
   * The project owner chose the reference repositories: other repositories (by project repository id) the project's
   * agents may read, read-only, in card work and in chats on the workstations that have them. `repoIds` is the whole
   * list (empty clears it). Nothing else on the workstation is ever opened.
   */
  /**
   * The organization's Owner chose which plugin MCP servers (Claude Code plugins on the Owner's workstations) this
   * project's agents may use; whole list, names only (`plugin_atlassian_atlassian`). A role still needs the
   * `mcp:<name>` permission to call the tools. The runner holds the configuration; nothing secret is in the event.
   */
  defineEvent(
    'ProjectMcpServersSet',
    z.object({ projectId: Id, servers: z.array(z.string().min(1).max(120)).max(50), by: Id }),
  ),
  defineEvent(
    'ProjectReferenceReposSet',
    z.object({
      projectId: Id,
      repoIds: z.array(Id),
      /**
       * Clones picked from a workstation (any repository under its repoRoots, not only project repositories), whole
       * list. Absent in events before this field existed: the list is then left as it was. `remoteUrlNormalized` null:
       * no remote, only that workstation can open it (by `localKey`, a path relative to its repoRoot).
       */
      workstationRepos: z
        .array(
          z.object({
            workstationId: Id,
            localKey: z.string(),
            name: z.string(),
            remoteUrlNormalized: z.string().nullable(),
          }),
        )
        .optional(),
      by: Id,
    }),
  ),
  /**
   * The Owner or an Admin converted the project to another workflow (docs/design/restructure.md section 8, any to any).
   * One append with the repositories it adds (`ProjectRepoAdded`) and, for each open card the new workflow cannot place,
   * the decision: kept (it finishes on its own workflow and shows in extra board columns) or cancelled
   * (`CardCancelled`, reason "Project converted"). `repoIds` are the repositories added now, for the working-branch
   * question. Cards, notes, history and the vault folder are untouched.
   */
  defineEvent(
    'ProjectConverted',
    z.object({
      projectId: Id,
      fromWorkflowKey: z.string().min(1),
      toWorkflowKey: z.string().min(1),
      cardDecisions: z.array(z.object({ cardId: Id, decision: ConvertCardDecision })).default([]),
      cancelledCardIds: z.array(Id).default([]),
      repoIds: z.array(Id).default([]),
      note: z.string().max(500).optional(),
      by: Id,
    }),
  ),
  /**
   * A conversion that needs a repository none of the entries can supply yet: the Owner asked for new repositories, which
   * wait for the owner's approval and the runner. The project stays as it is until they exist, then `ProjectConverted`
   * follows.
   */
  defineEvent(
    'ProjectConversionRequested',
    z.object({
      projectId: Id,
      conversionId: Id,
      toWorkflowKey: z.string().min(1),
      cardDecisions: z.array(z.object({ cardId: Id, decision: ConvertCardDecision })).default([]),
      repoRequestIds: z.array(Id).min(1),
      note: z.string().max(500).optional(),
      by: Id,
    }),
  ),
  /** The waiting conversion was cancelled (by the Owner, or because every repository request was declined). */
  defineEvent(
    'ProjectConversionCancelled',
    z.object({ projectId: Id, conversionId: Id, by: Id.optional(), reason: z.string().optional() }),
  ),
  /**
   * The manager confirmed (or changed) the repository's working branch: the answer to the DevOps engineer's question on
   * the desk, or a change in the project settings. Hygiene commits and pushes only to a confirmed branch.
   */
  defineEvent(
    'ProjectRepoWorkingBranchSet',
    z.object({
      projectId: Id,
      repoId: Id,
      workingBranch: GitRefSchema,
      previousBranch: z.string().nullable().default(null),
      reason: WorkingBranchReason,
      setBy: Id,
      deskItemId: Id.optional(),
    }),
  ),
  /**
   * The project owner turned the large-merge approval off or on: with it on, a large-tier `merge` finalizes without the
   * manager's desk approval (default off). Recorded with who and when; shown in the project settings.
   */
  defineEvent(
    'ProjectMergePolicyChanged',
    z.object({
      projectId: Id,
      mergeLargeWithoutApproval: z.boolean(),
      changedBy: Id,
      /** The value before the change (absent on older events). */
      previous: z.boolean().optional(),
    }),
  ),
  /** The project owner turned the owner approval of high-risk cards off or on (default on). Off needs a fresh step-up. */
  defineEvent(
    'ProjectHighRiskApprovalChanged',
    z.object({
      projectId: Id,
      /** The new value: true = owner approval for high-risk cards is on. */
      required: z.boolean(),
      previous: z.boolean(),
      changedBy: Id,
      /** When the session's step-up proof was given (only when turned off). */
      stepUpAt: IsoDate.optional(),
    }),
  ),
  /**
   * The project's Owner or an organization Owner/Admin turned the automatic "Full E2E suite after <card>" regression
   * card (spawned when a card is finalized) off or on. On by default.
   */
  /** Lean Team v3: the project's decision scope and whether it may be tested without a test environment. */
  defineEvent(
    'ProjectPolicySet',
    z.object({
      projectId: Id,
      decisionsProjectOnly: z.boolean().optional(),
      testWithoutEnvironment: z.boolean().optional(),
      by: Id.optional(),
    }),
  ),
  /**
   * The project's Claude account (docs/design/claude-accounts.md): `accountKey` null = the main account. With
   * `fallbackToMain`, shifts use the main account while the project's account is out (usage limit or expired login).
   */
  defineEvent(
    'ProjectClaudeAccountSet',
    z.object({
      projectId: Id,
      accountKey: ClaudeAccountKeySchema.nullable(),
      fallbackToMain: z.boolean(),
      changedBy: Id,
    }),
  ),
  /**
   * The project's account for a provider or runtime other than Claude Code (S-A): `scope` is `codex`, `gemini` or a provider key id
   * (`anthropic`, `openai`, `google`, `openai-compatible`, `bedrock`, `vertex`, `gateway`); `accountKey` is a named account, `org`
   * (the organization's key; key scopes only) or null for the main account. Claude Code keeps `ProjectClaudeAccountSet`.
   */
  defineEvent(
    'ProjectProviderAccountSet',
    z.object({
      projectId: Id,
      scope: z.string().min(1).max(40),
      accountKey: AccountKeySchema.nullable(),
      fallbackToMain: z.boolean(),
      changedBy: Id,
    }),
  ),
  defineEvent('ProjectFullSuiteSet', z.object({ projectId: Id, enabled: z.boolean(), by: Id })),
  /** "Run the full unit suites after each merge" turned on or off. */
  defineEvent('ProjectPostMergeUnitsSet', z.object({ projectId: Id, enabled: z.boolean(), by: Id })),
  /** "Test before the merge" (the merge check, projects.merge_check_enabled) turned on or off by the project owner. */
  defineEvent('ProjectMergeCheckSet', z.object({ projectId: Id, enabled: z.boolean(), by: Id })),
  /** The tests that always fail in a known environment: shown as known after a merge, never a bug card. */
  defineEvent(
    'ProjectPostMergeKnownFailuresSet',
    z.object({ projectId: Id, entries: KnownEnvFailuresSchema, by: Id }),
  ),
  /** "What the regression runs" changed: the whole scope, by whom (GWP-384). */
  defineEvent('ProjectRegressionScopeSet', z.object({ projectId: Id, scope: RegressionScopeSchema, by: Id })),
  /** The runner listed the E2E areas of a repository in a suite job (GWP-384). */
  defineEvent(
    'RegressionCatalogListed',
    z.object({ projectId: Id, repoId: Id, catalog: RegressionCatalogSchema }),
  ),
  /** The regression loop (redeploy and rerun a failed regression run once its bugs are merged) turned on or off. */
  defineEvent('ProjectRegressionLoopSet', z.object({ projectId: Id, enabled: z.boolean(), by: Id })),
  /** The owner typed the targets for reviewer precision and baseline review effort, based on a finished replay. */
  defineEvent(
    'ProjectReviewTargetsSet',
    z.object({
      projectId: Id,
      precisionTarget: z.number().min(0).max(1),
      effortTargetHoursPerWeek: z.number().min(0).max(168),
      replayId: Id,
      by: Id,
      at: IsoDate,
    }),
  ),
  /**
   * Manual QA after Finalize (docs/design/manual-qa.md) turned off or on for the project. On by default. Only cards
   * that have not yet passed Finalize are affected.
   */
  /** The project's local test services (the whole list) that build, review and test shifts may reach. */
  defineEvent(
    'ProjectTestServicesSet',
    z.object({ projectId: Id, services: LocalTestServicesSchema, by: Id }),
  ),
  defineEvent('ProjectManualQaSet', z.object({ projectId: Id, enabled: z.boolean(), by: Id })),
  /**
   * The project owner set the review settings (whole value; null = not set, there are no defaults): the size budget, the
   * unit it is measured in and the path-to-risk map. Lenient on purpose: the strict checks live in the request schema,
   * so a later rule change never makes an old event fail to parse.
   */
  defineEvent(
    'ProjectReviewSettingsSet',
    z.object({
      projectId: Id,
      sizeBudget: z.number().int().min(1).nullable(),
      sizeUnit: SizeUnitSchema.nullable(),
      riskMap: StoredRiskMapSchema.nullable(),
      by: Id,
    }),
  ),
  /**
   * The project's architect settings (docs/design/architect-and-workflows.md): whether new cards run the Investigate &
   * design step by default, whether the latest main branch is merged first, and where the architect's reports go.
   */
  defineEvent(
    'ProjectArchitectSettingsSet',
    z.object({
      projectId: Id,
      designStep: z.boolean(),
      mergeMainFirst: z.boolean(),
      investigationPath: z.string().min(1).max(300),
      investigationLocation: z.enum(['repo', 'vault']),
      by: Id,
    }),
  ),
  /**
   * A project member set (or cleared, with null) the cap on shifts that may run at once on this project, whatever the
   * number of agents. Off by default (restructure.md decision 11).
   */
  defineEvent(
    'ProjectPrReviewCapSet',
    z.object({ projectId: Id, cap: z.number().int().min(1).max(100), by: Id }),
  ),
  defineEvent(
    'ProjectConcurrencyCapSet',
    z.object({ projectId: Id, cap: z.number().int().min(1).max(50).nullable(), by: Id }),
  ),
  /**
   * A member archived the project: it disappears from boards, pickers, the dispatcher, schedules, intake mapping and the
   * desk; history, cards and the vault folder are kept. The same append closes the open cards (`CardCancelled` with
   * cause `project_archived`), disables the schedules and dismisses the open desk items.
   */
  defineEvent('ProjectArchived', z.object({ projectId: Id, archivedBy: Id.optional() })),
  /**
   * An organization Owner or Admin paused the project by hand: nothing new starts on it (no card claim, question, DevOps
   * or BA shift, schedule fire, interest scan, CEO wake) until an Owner or Admin resumes it. Shifts already running
   * finish. Indefinite; never raised by an agent, the CEO or the system. `reason` is shown on the banner.
   */
  defineEvent('ProjectPaused', z.object({ projectId: Id, by: Id, reason: z.string().max(500).optional() })),
  /** An Owner or Admin lifted the manual pause: queued work continues where it left off. */
  defineEvent('ProjectResumed', z.object({ projectId: Id, by: Id })),
  /**
   * The setup staffed the project with the crew the owner approved on the plan: the count per role, who joined from the
   * team and who was hired. Projected into `projects.approved_crew`. Hires that only complete this crew later do not
   * count against the CEO's daily and total hire limits.
   */
  defineEvent(
    'ProjectCrewApproved',
    z.object({
      projectId: Id,
      roles: z.array(
        z.object({ roleKey: z.string().min(1).max(40), count: z.number().int().min(0).max(20) }),
      ),
      reusedAgentIds: z.array(Id),
      hiredAgentIds: z.array(Id),
      by: Id,
    }),
  ),
  /** A member brought an archived project back. Closed cards stay closed and schedules stay disabled. */
  defineEvent('ProjectRestored', z.object({ projectId: Id, restoredBy: Id.optional() })),
  /**
   * The project owner deleted an archived project permanently. The projector removes every row of the project; the
   * event (with the key and name, for the audit trail) and the project's earlier events stay in the append-only log,
   * and a projection rebuild replays this tombstone after them so the project is not resurrected.
   */
  defineEvent(
    'ProjectDeleted',
    z.object({ projectId: Id, key: z.string(), name: z.string(), deletedBy: Id }),
  ),
] as const;
