import { z } from 'zod';
import { isValidReportPath } from '../cards/fields.ts';
import { E2eAreaMapSchema, OwnerApprovalPolicySchema } from '../cards/lean-v6.ts';
import {
  AccountKeySchema,
  ClaudeAccountEnsureResultSchema,
  ClaudeAccountInfoSchema,
  ClaudeAccountKeySchema,
} from '../claude/accounts.ts';
import { EnvironmentReportSchema, EnvStateSchema, RepoCloneStateSchema } from '../devops/environment.ts';
import { ConvertCardDecision, ProjectChangesSchema } from '../events/project.ts';
import {
  createFullNameError,
  detectForgeKind,
  ForgeKindSchema,
  GitAccessMethodSchema,
} from '../forge/index.ts';
import { CARD_BRANCH_PREFIX } from '../hygiene/index.ts';
import { ProjectKeySchema } from '../ids.ts';
import { McpServerCandidateDtoSchema } from '../mcp/index.ts';
import {
  ReviewSettingsSchema,
  ReviewSettingsStatusSchema,
  SizeUnitSchema,
  StoredRiskMapSchema,
} from '../projects/review-settings.ts';
import { LocalTestServicesSchema } from '../projects/test-services.ts';
import { StopLossSettingsSchema } from '../questions/index.ts';
import { ReleaseDocsPrepGateViewSchema } from '../release/docs-prep-dto.ts';
import { CommitAsSchema } from '../repo/commit-identity.ts';
import {
  ComponentRulesSchema,
  RepoDescriptionSchema,
  RepoNameSchema,
  RepoVisibilitySchema,
  repoNameError,
} from '../repo/index.ts';
import { SignOffOverrideSchema } from '../repo/sign-off.ts';
import { PrReviewProblemSchema } from '../review/pr-review.ts';
import { ReviewTargetsDtoSchema } from '../review/replay.ts';
import { PrReviewRepoSettingsShapeSchema } from '../review/repo-settings.ts';
import { ReviewerTokenStateSchema } from '../review/reviewer-run.ts';
import { KnownEnvFailuresSchema } from '../runs/post-merge.ts';
import { RegressionCatalogSchema, RegressionScopeSchema } from '../runs/regression-scope.ts';
import {
  BranchPrefixSchema,
  GitRefSchema,
  ProjectPathSchema,
  RemoteUrlSchema,
  VaultFolderSchema,
} from '../safe.ts';
import { IsoTime } from './common.ts';
import { BudgetDtoSchema } from './costs.ts';
import { RepoSyncDtoSchema } from './workstations.ts';

export const REPO_MOVE_STATUS = [
  'waiting_for_host',
  'waiting_for_team',
  'moving',
  'moved',
  'failed',
] as const;
export type RepoMoveStatus = (typeof REPO_MOVE_STATUS)[number];
export const RepoMoveDtoSchema = z.object({
  id: z.uuid(),
  status: z.enum(REPO_MOVE_STATUS),
  error: z.string().nullable(),
  targetName: z.string().nullable(),
  at: z.string(),
});
export type RepoMoveDto = z.infer<typeof RepoMoveDtoSchema>;

export const ProjectRepoDtoSchema = z.object({
  id: z.uuid(),
  projectId: z.uuid(),
  name: z.string(),
  remoteUrl: z.string(),
  remoteUrlNormalized: z.string(),
  /** The confirmed working branch; null until the manager named one (hygiene commits nothing then). */
  workingBranch: z.string().nullable(),
  removedAt: IsoTime.nullable(),
  /** The sub directory of the repository the project lives in; null: the repository root. */
  projectPath: z.string().nullable().optional(),
  /** The owner's access method for this repository (`ssh` or `https`); null: the workstation default of the host. */
  accessMethod: GitAccessMethodSchema.nullable().optional(),
  /** PR-only review: open pull requests of this repository are recorded for review and no card is built for them. */
  prOnly: z.boolean().optional(),
  /** Set when the code is kept on a computer (no git host): which computer holds it. Null/absent: a hosted repository. */
  local: z.object({ workstationId: z.uuid(), workstationName: z.string() }).nullable().optional(),
  /** The latest move to a git host, when one was asked for. */
  move: RepoMoveDtoSchema.nullable().optional(),
  /** The repository's "Sign off commits (DCO)" override: null = inherit the project value. */
  signOff: SignOffOverrideSchema.optional(),
  /** The "Sign off commits (DCO)" value in effect for this repository (override, else the project value). */
  signOffEffective: z.boolean().optional(),
  /**
   * While PR-only: pull requests waiting for review (`waiting`), the last time the open list was read, and why the
   * repository is not being read (`problem`; null when it works). Null when the repository is not PR-only.
   */
  prReview: z
    .object({
      waiting: z.number().int().nonnegative(),
      checkedAt: IsoTime.nullable(),
      problem: PrReviewProblemSchema.nullable(),
    })
    .nullable()
    .optional(),
  /** While PR-only: whether a workstation holds the comment-only reviewer token. Null when the repository is not PR-only. */
  reviewerToken: ReviewerTokenStateSchema.nullable().optional(),
  /** The main branch (where pull requests go) when the owner named one; null: the repository's default branch. */
  mainBranch: z.string().nullable().optional(),
  /** Per-repository PR review settings; null: none (reviewed as before). */
  prReviewSettings: PrReviewRepoSettingsShapeSchema.nullable().optional(),
  /** The component version rules (expert mode); empty: a release only gets the release version. */
  componentRules: ComponentRulesSchema.optional(),
  /** When the runner created the missing working branch, from which branch, and whether it was pushed; null: not (yet). */
  workingBranchCreated: z
    .object({ at: IsoTime, from: z.string(), pushed: z.boolean() })
    .nullable()
    .optional(),
  /** The pull request from the working branch to the main branch, the last time one was asked for. */
  releasePr: z
    .object({
      state: z.enum(['pending', 'opened', 'nothing', 'failed']),
      url: z.string().nullable(),
      message: z.string().nullable(),
      at: IsoTime,
    })
    .nullable()
    .optional(),
  /** A "Ship release" proposal waiting on the desk for this repository (state and the item to open); null: none. */
  releaseProposal: z
    .object({
      state: z.enum(['proposed', 'approved']),
      deskItemId: z.uuid(),
      version: z.string().nullable(),
      /** Release prep (docs and videos): only present when the project's switch is on. */
      docsPrep: ReleaseDocsPrepGateViewSchema.optional(),
      /** The release commit of an approved proposal: preparing, pushed, or stopped at a step. */
      ship: z
        .object({
          version: z.string(),
          status: z.enum(['committing', 'committed', 'tagged', 'published', 'failed']),
          step: z.string().nullable(),
          commit: z.string().nullable(),
          error: z.string().nullable(),
          branch: z.string().nullable(),
          updatedAt: IsoTime,
          landMode: z.enum(['pr', 'merge']).nullable().optional(),
          prUrl: z.string().nullable().optional(),
          /** Why the release is waiting (for example for the release pull request to be merged). */
          message: z.string().nullable().optional(),
          tag: z.string().nullable().optional(),
          tagUrl: z.string().nullable().optional(),
          /** The failure alert on the desk (for Retry). */
          alertDeskItemId: z.uuid().nullable().optional(),
        })
        .nullable()
        .optional(),
    })
    .nullable()
    .optional(),
  /** The newest release of this repository: published through Guildwise, else the newest release tag. */
  lastRelease: z
    .object({
      version: z.string(),
      tag: z.string(),
      tagUrl: z.string().nullable(),
      releaseUrl: z.string().nullable(),
      /** False: the forge has no release pages; null: not known (tagged outside Guildwise). */
      releasePage: z.boolean().nullable(),
      at: IsoTime,
      source: z.enum(['guildwise', 'tag']),
    })
    .nullable()
    .optional(),
  /** The name used in the release tag message and title; empty: the project name. */
  releaseName: z.string().nullable().optional(),
  /** The git provider in force: the manual choice, else detected from the URL. */
  forge: ForgeKindSchema.optional(),
  /** The manual choice (null: detected). */
  forgeOverride: ForgeKindSchema.nullable().optional(),
  /** Branches of the clone, as the last hygiene run saw them (the options of the working-branch question). */
  knownBranches: z.array(z.string()).optional(),
  /** When that list was last refreshed (absent: unknown, so it proves nothing about a branch missing). */
  knownBranchesAt: IsoTime.nullable().optional(),
  workingBranchSetAt: IsoTime.nullable().optional(),
  /** The open desk question that asks for this repository's working branch. */
  branchQuestionId: z.uuid().nullable().optional(),
  /** Where the DevOps engineers put this repository: one entry per workstation of the project (clone state). */
  setup: z
    .array(
      z.object({
        workstationId: z.uuid(),
        workstationName: z.string(),
        state: RepoCloneStateSchema,
        detail: z.string().nullable(),
        localPath: z.string().nullable(),
        updatedAt: IsoTime,
      }),
    )
    .optional(),
  /** The working branch against origin, per workstation that holds a clone (the runner's last check). */
  syncs: z
    .array(
      RepoSyncDtoSchema.extend({
        workstationId: z.uuid(),
        workstationName: z.string(),
        canSync: z.boolean(),
      }),
    )
    .optional(),
});
export type ProjectRepoDto = z.infer<typeof ProjectRepoDtoSchema>;

/** A repository of another project that this project's agents may read (or that could be picked). */
export const ReferenceRepoDtoSchema = z.object({
  repoId: z.uuid(),
  name: z.string(),
  projectId: z.uuid(),
  projectName: z.string(),
  /** Credentials are scrubbed from the URL. */
  remoteUrl: z.string(),
});
export type ReferenceRepoDto = z.infer<typeof ReferenceRepoDtoSchema>;

/** A repository cloned on a workstation (any clone under its repoRoots) that is, or could be, a reference repository. */
export const WorkstationRepoDtoSchema = z.object({
  workstationId: z.uuid(),
  workstationName: z.string(),
  localKey: z.string(),
  name: z.string(),
  /** Normalized remote (no credentials); null: the clone has no remote. */
  remoteUrl: z.string().nullable(),
});
export type WorkstationRepoDto = z.infer<typeof WorkstationRepoDtoSchema>;

/**
 * `PUT /api/projects/:id/reference-repos` (project owner): the whole list of reference repositories. `workstationRepos`
 * absent: the workstation clones already picked stay as they are.
 */
export const MAX_REFERENCE_REPOS = 20;
export const SetReferenceReposRequestSchema = z
  .object({
    repoIds: z.array(z.uuid()).max(MAX_REFERENCE_REPOS),
    workstationRepos: z
      .array(z.object({ workstationId: z.uuid(), localKey: z.string().min(1).max(500) }))
      .max(MAX_REFERENCE_REPOS)
      .optional(),
  })
  .refine((v) => v.repoIds.length + (v.workstationRepos?.length ?? 0) <= MAX_REFERENCE_REPOS, {
    message: `at most ${MAX_REFERENCE_REPOS} reference repositories`,
  });
export type SetReferenceReposRequest = z.infer<typeof SetReferenceReposRequestSchema>;

export const ProjectDtoSchema = z.object({
  id: z.uuid(),
  orgId: z.uuid(),
  /** The organization that owns the project (guests see it as a label). */
  orgName: z.string().optional(),
  key: z.string(),
  name: z.string(),
  workflowKey: z.string(),
  /** New cards of the project run the lean team workflow (`code` version 6 and later): the owner approval and full suite settings apply. */
  leanTeam: z.boolean().optional(),
  /** M10: the department of the project's workflow (its type). */
  department: z.string().nullable().optional(),
  /** The place in the organization's ranking (1 = most important); null for a project that is not ranked (archived ones keep theirs). */
  rank: z.number().int().nullable().optional(),
  branchPrefix: z.string(),
  workingBranch: z.string(),
  /** How finished work lands unless a card says otherwise: `merge` (after review and test) or `pr`. */
  defaultCompletion: z.enum(['merge', 'pr']).optional(),
  /** Repository hygiene removes the branches of finished cards once their work is merged elsewhere (default on). */
  removeFinishedBranches: z.boolean().optional(),
  /** Prefix of pull request branches on the git host, `<prefix>/<ticket>`; empty means the default `feature`. */
  prBranchPrefix: z.string().optional(),
  subCategories: z.array(z.string()),
  vaultFolder: z.string().nullable(),
  /** The project has a knowledge vault (its own or the organization's); a vault report location needs one. */
  hasVault: z.boolean().optional(),
  architecturalGlobs: z.array(z.string()),
  e2eGlobs: z.array(z.string()),
  status: z.enum(['active', 'archived']),
  /** Owner-only setting: large-tier merges finalize without the manager's desk approval (default off). */
  mergeLargeWithoutApproval: z.boolean().optional(),
  /** Who last changed the setting and when (null: never). */
  mergeLargeChanged: z.object({ byName: z.string(), at: IsoTime }).nullable().optional(),
  /** Owner-only switch: high-risk cards wait for the owner approval (default on). */
  ownerApprovalHighRisk: z.boolean().optional(),
  /** Who last changed the high-risk switch and when (null: never). */
  ownerApprovalHighRiskChanged: z.object({ byName: z.string(), at: IsoTime }).nullable().optional(),
  /** Whether finishing a card automatically starts a full end-to-end test run card (default true). */
  fullSuiteAfterFinalize: z.boolean().optional(),
  /** Run the full unit suites after each merge (default on). */
  postMergeUnits: z.boolean().optional(),
  /** Test every card before it lands (the merge check, default on); only the project owner changes it. */
  mergeCheck: z.boolean().optional(),
  /** Tests that always fail in a known environment: never a bug card after a merge. */
  postMergeKnownFailures: KnownEnvFailuresSchema.optional(),
  /** A failed regression run is redeployed by DevOps and run again once its bugs are merged (default false). */
  regressionLoop: z.boolean().optional(),
  /** "What the regression runs" (always the effective scope: the defaults until changed). */
  regressionScope: RegressionScopeSchema.optional(),
  /** Who last changed the scope and when (null: never). */
  regressionScopeChanged: z.object({ byName: z.string(), at: IsoTime }).nullable().optional(),
  /** The owner's targets for reviewer precision and baseline review effort (set after the 20-PR replay). */
  reviewTargets: ReviewTargetsDtoSchema.optional(),
  /** lean team: when the owner approves a card after the review (large and high-risk cards by default). */
  ownerApprovalPolicy: OwnerApprovalPolicySchema.optional(),
  /** lean team (code v7): every design stops for the owner's approval before Build (default false; high risk always stops). */
  designGate: z.boolean().optional(),
  /** lean team: the project's mapping of changed paths to E2E specs; null: derived from the E2E folders. */
  e2eAreas: E2eAreaMapSchema.nullable().optional(),
  /** Answers and orders of this project stay at project scope (the platform project): no org-wide promotion (default off). */
  decisionsProjectOnly: z.boolean().optional(),
  /** Test a card without a test environment: the tester runs what it can and records that none was used (default off). */
  testWithoutEnvironment: z.boolean().optional(),
  /** Manual QA after Finalize: the person who started a card tests it before it is done (default true). */
  manualQa: z.boolean().optional(),
  /** Local test services (loopback host and port) that build, review and test shifts may reach; empty by default. */
  testServices: LocalTestServicesSchema.optional(),
  /** Architect settings: run Investigate & design before build by default (off unless the project opts in). */
  designStep: z.boolean().optional(),
  /** Merge the latest main branch into the working branch before work starts (default on). */
  mergeMainFirst: z.boolean().optional(),
  /** Where the architect's reports go: a folder in the repository (`repo`) or in the project vault (`vault`). */
  investigationPath: z.string().optional(),
  investigationLocation: z.enum(['repo', 'vault']).optional(),
  /** Optional cap on shifts running at once on this project; null: no cap (the default). */
  maxConcurrentShifts: z.number().int().nullable().optional(),
  /** Automatic PR reviews per day (default 20). */
  prReviewDailyCap: z.number().int().optional(),
  /** Second reviewer (Opus) on live PR-only pull requests: the switch, and the replay that allows it. */
  secondReviewer: z
    .object({
      enabled: z.boolean(),
      replayId: z.uuid().nullable(),
      replayRecordedAt: z.string().nullable(),
      precision: z.object({ first: z.number().nullable(), second: z.number().nullable() }).nullable(),
    })
    .optional(),
  /** Stop-loss budget by card size: build passes, review rounds and shifts before a card is parked for its architect. */
  stopLoss: StopLossSettingsSchema.optional(),
  /** Review settings (owner only, no defaults): every value null until set, with what the dependent checks miss. */
  reviewSettings: z
    .object({
      sizeBudget: z.number().int().nullable(),
      sizeUnit: SizeUnitSchema.nullable(),
      riskMap: StoredRiskMapSchema.nullable(),
      status: ReviewSettingsStatusSchema,
    })
    .optional(),
  /** The hard size check on pull requests (a commit status, read-only here); absent in lists that do not compute it. */
  sizeStatus: z
    .object({
      context: z.string(),
      state: z.enum(['inactive', 'active', 'no_token', 'no_runner']),
      /** Pull requests whose status is failing now. */
      failing: z.number().int(),
      lastPostedAt: IsoTime.nullable(),
    })
    .optional(),
  /** The monthly budget and this month's spend (amounts hidden from guests); absent in lists that do not compute it. */
  budget: BudgetDtoSchema.optional(),
  /**
   * Backlog #73: the project's work is paused because the model usage limit was hit on the workstation(s) that run it;
   * work resumes at `until`. Absent when nothing is paused.
   */
  usageLimit: z
    .object({
      until: IsoTime,
      workstationName: z.string(),
      label: z.string().nullable(),
      /** The account concerned (the project's, or main). Absent on legacy values. */
      accountKey: AccountKeySchema.optional(),
      /** `paused`: nothing runs until `until`. `fallback`: the project's account is out and shifts use main. Absent = paused. */
      mode: z.enum(['paused', 'fallback']).optional(),
      /** The runtime whose subscription is out (S-A): `claude-code` (absent), `codex` or `gemini`. */
      scope: z.string().optional(),
    })
    .nullable()
    .optional(),
  /** The project's account per other provider or runtime (S-A): `{ codex: { key, fallbackToMain }, anthropic: ... }`. Absent scopes = main. */
  providerAccounts: z
    .record(z.string(), z.object({ key: AccountKeySchema.nullable(), fallbackToMain: z.boolean() }))
    .optional(),
  /** The project's Claude account (docs/design/claude-accounts.md). Absent = main, no fallback. */
  claudeAccount: z.object({ key: ClaudeAccountKeySchema.nullable(), fallbackToMain: z.boolean() }).optional(),
  /** Manual pause by an organization Owner or Admin: nothing new starts until one resumes it. Null/absent: running. */
  paused: z
    .object({ at: IsoTime, byUserId: z.uuid().nullable(), byName: z.string(), reason: z.string().nullable() })
    .nullable()
    .optional(),
  /** Cards that are not done or cancelled, and the blocked ones among them (the projects list; absent elsewhere). */
  cardCounts: z.object({ open: z.number().int(), blocked: z.number().int() }).optional(),
  /**
   * The project's setup job while it is not done (the projects list; absent otherwise). `jobId` and `needsYou` only for
   * whoever may continue it (its starter and the organization's Owner and Admins); everyone else gets an empty object.
   */
  setup: z.object({ jobId: z.uuid().optional(), needsYou: z.boolean().optional() }).optional(),
  createdAt: IsoTime,
  /** The workflow the project was created with (`research` for research-first projects). */
  startedAs: z.string().nullable().optional(),
  convertedAt: IsoTime.nullable().optional(),
  /** Published research notes of the project (the Research tab shows when there are some, or it started as research). */
  publishedNotes: z.number().int().optional(),
  /** A conversion that waits for its new repositories. */
  pendingConversion: z
    .lazy(() => PendingConversionSchema)
    .nullable()
    .optional(),
  /** The requesting user's relation to the project. */
  myRole: z.enum(['owner', 'manager']),
});
export type ProjectDto = z.infer<typeof ProjectDtoSchema>;

/** `POST /api/projects/:id/pause` (organization Owner and Admins only). */
export const PauseProjectRequestSchema = z.object({ reason: z.string().trim().max(500).optional() });
export type PauseProjectRequest = z.infer<typeof PauseProjectRequestSchema>;

/** `PUT /api/projects/:id/stop-loss`: the budget by card size, or null for the defaults (small 2/2/10, medium 3/2/15, large 4/3/25). */
export const SetStopLossRequestSchema = z.object({ settings: StopLossSettingsSchema.nullable() });
export type SetStopLossRequest = z.infer<typeof SetStopLossRequestSchema>;

/** `PUT /api/projects/:id/review-settings` (project owner only): the whole value, each field null for not set. */
export const SetReviewSettingsRequestSchema = ReviewSettingsSchema;
export type SetReviewSettingsRequest = z.input<typeof SetReviewSettingsRequestSchema>;

/** `PUT /api/projects/:id/concurrency-cap`: a number of shifts, or null to remove the cap. */
export const SetConcurrencyCapRequestSchema = z.object({ cap: z.number().int().min(1).max(50).nullable() });
export const SetClaudeAccountRequestSchema = z.object({
  accountKey: ClaudeAccountKeySchema.nullable(),
  fallbackToMain: z.boolean().default(false),
});
export type SetClaudeAccountRequest = z.infer<typeof SetClaudeAccountRequestSchema>;
export const ProjectClaudeAccountsViewSchema = z.object({
  setting: z.object({ key: ClaudeAccountKeySchema.nullable(), fallbackToMain: z.boolean() }),
  /** Keys reported by any workstation serving the org (for the picker). */
  knownKeys: z.array(ClaudeAccountKeySchema),
  workstations: z.array(
    z.object({
      workstationId: z.uuid(),
      name: z.string(),
      connected: z.boolean(),
      /** The runner announced CLAUDE_ACCOUNTS_CAPABILITY. */
      supportsAccounts: z.boolean(),
      main: ClaudeAccountInfoSchema.optional(),
      /** The project's key on this workstation; absent = missing. */
      account: ClaudeAccountInfoSchema.optional(),
      /** Last ensure result. */
      provisioning: ClaudeAccountEnsureResultSchema.shape.state.optional(),
    }),
  ),
});
export type ProjectClaudeAccountsView = z.infer<typeof ProjectClaudeAccountsViewSchema>;
export type SetConcurrencyCapRequest = z.infer<typeof SetConcurrencyCapRequestSchema>;

export const ProjectMemberDtoSchema = z.object({
  userId: z.uuid(),
  displayName: z.string(),
  email: z.string(),
  role: z.enum(['owner', 'manager']),
  status: z.enum(['invited', 'active', 'removed']),
});

/** `status` defaults to `active`: archived projects never appear unless asked for (`archived`, or `all`). */
export const ProjectsQuerySchema = z.object({
  department: z.string().optional(),
  status: z.enum(['active', 'archived', 'all']).optional(),
});
/** What archiving a project stops (shown in the confirmation dialog). */
export const ProjectImpactSchema = z.object({
  activeShifts: z.number().int(),
  openCards: z.number().int(),
  schedules: z.number().int(),
  openDeskItems: z.number().int(),
});
export type ProjectImpact = z.infer<typeof ProjectImpactSchema>;
/** Permanent delete: the caller types the project key, the server checks it matches. */
export const DeleteProjectRequestSchema = z.object({ confirmKey: z.string().min(1) });
export type DeleteProjectRequest = z.infer<typeof DeleteProjectRequestSchema>;
export const ProjectsResponseSchema = z.object({ projects: z.array(ProjectDtoSchema) });
export const ProjectDetailResponseSchema = z.object({
  project: ProjectDtoSchema,
  repos: z.array(ProjectRepoDtoSchema),
  /** The development environment of the project per workstation (toolchain installed, ready to build). */
  environments: z
    .array(
      z.object({
        workstationId: z.uuid(),
        workstationName: z.string(),
        state: EnvStateSchema,
        summary: z.string().nullable(),
        report: EnvironmentReportSchema.nullable(),
        updatedAt: IsoTime,
      }),
    )
    .default([]),
  members: z.array(ProjectMemberDtoSchema),
  /** Reference repositories: other projects' repositories this project's agents may read (read-only). */
  referenceRepos: z.array(ReferenceRepoDtoSchema).default([]),
  /** What the owner could still pick: repositories of the organization's other active projects (all of them for org owners and admins, else those the caller is an active member of; [] for non-owners). */
  referenceRepoCandidates: z.array(ReferenceRepoDtoSchema).default([]),
  /** Clones on workstations picked as reference repositories. */
  referenceWorkstationRepos: z.array(WorkstationRepoDtoSchema).default([]),
  /** Clones on the caller's own workstations they could pick ([] for non-owners). */
  workstationRepoCandidates: z.array(WorkstationRepoDtoSchema).default([]),
  /** Plugin MCP servers granted to the project's agents (names; everyone who can see the project reads them). */
  mcpServers: z.array(z.string()).default([]),
  /** The organization's Owner may change the grant; others read it. */
  canGrantMcpServers: z.boolean().default(false),
  /** What the Owner could grant: the plugin MCP servers their workstations report ([] for everyone else). */
  mcpServerCandidates: z.array(McpServerCandidateDtoSchema).default([]),
  /** The setting's change history, newest first (who turned it on or off, when). */
  mergePolicyHistory: z
    .array(z.object({ enabled: z.boolean(), byName: z.string(), at: IsoTime }))
    .default([]),
  /** Changes of the two owner-approval switches, newest first: which one, old and new value, who and when. */
  ownerApprovalHistory: z
    .array(
      z.object({
        setting: z.enum(['high_risk', 'large']),
        from: z.boolean(),
        to: z.boolean(),
        byName: z.string(),
        at: IsoTime,
      }),
    )
    .default([]),
  /** The E2E areas of each repository as the runner last listed them (empty before the first full-suite run). */
  regressionCatalogs: z.array(RegressionCatalogSchema.extend({ repoName: z.string() })).default([]),
});
export type ProjectDetailResponse = z.infer<typeof ProjectDetailResponseSchema>;

export const LocalCodeSchema = z.object({ kind: z.literal('local'), workstationId: z.uuid() }).strict();
export type LocalCode = z.infer<typeof LocalCodeSchema>;

export const CreateProjectRequestSchema = z.object({
  key: ProjectKeySchema,
  name: z.string().min(1).max(120),
  /** Absent: the server's default workflow (lean team for new projects). */
  workflowKey: z.string().min(1).optional(),
  branchPrefix: BranchPrefixSchema.default(CARD_BRANCH_PREFIX),
  workingBranch: GitRefSchema.default('main'),
  subCategories: z.array(z.string()).default([]),
  vaultFolder: VaultFolderSchema.nullable().default(null),
  /**
   * uat-runner-fixes-3 finding 6: "Commit as", asked up front for a project with repositories, so the first shifts do not
   * stop on `no_commit_identity`. Absent: the clone's or the workstation's git identity (Project settings > Commit as).
   */
  commitAs: CommitAsSchema.optional(),
  /**
   * "Keep it on {computer} for now": the code starts in a git repository on that computer, made by its runner. Strict:
   * no URL or credential can ride along. Absent: unchanged.
   */
  code: LocalCodeSchema.optional(),
});
export type CreateProjectRequest = z.infer<typeof CreateProjectRequestSchema>;

/** `POST /api/projects/:id/repos/:repoId/move-to-host` (project owner, or an organization Owner or Admin). */
export const MoveRepoToHostRequestSchema = z
  .object({
    provider: z.literal('github'),
    /** `owner/repo` or a bare name (the computer's default owner is filled in by its runner). */
    name: z.string().min(1).max(200).optional(),
    visibility: z.enum(['private', 'public']).default('private'),
  })
  .strict();
export type MoveRepoToHostRequest = z.infer<typeof MoveRepoToHostRequestSchema>;

/** `POST /api/projects/:id/repos/:repoId/initial-commit` (project owner): the first commit of an empty repository. */
export const InitialCommitRequestSchema = z.object({ workstationId: z.uuid() });
export type InitialCommitRequest = z.infer<typeof InitialCommitRequestSchema>;

/** `PUT /api/projects/:id/merge-policy` (owner only). */
/** `PUT /api/projects/:id/policy` (organization Owner, Admins and the project owner). At least one field. */
export const SetProjectPolicyRequestSchema = z
  .object({ decisionsProjectOnly: z.boolean().optional(), testWithoutEnvironment: z.boolean().optional() })
  .refine((v) => v.decisionsProjectOnly !== undefined || v.testWithoutEnvironment !== undefined, {
    message: 'nothing to change',
  });
export type SetProjectPolicyRequest = z.infer<typeof SetProjectPolicyRequestSchema>;
export const SetFullSuiteRequestSchema = z.object({ enabled: z.boolean() });
/** `PUT /api/projects/:id/regression-loop` (the project Owner, organization Owners and Admins). */
/** `PUT /api/projects/:id/regression-scope` (the project Owner, organization Owners and Admins). */
/** Only the request takes longer off-area names, so the server refuses them with a clear 422 instead of a 400. */
export const SetRegressionScopeRequestSchema = z.object({
  scope: RegressionScopeSchema.extend({
    e2eAreasOff: z.array(z.string().trim().min(1).max(1000)).max(200).default([]),
  }),
});
export const SetRegressionLoopRequestSchema = z.object({ enabled: z.boolean() });
/** `PUT /api/projects/:id/architect-settings` (organization Owner, Admins and the project owner). */
export const SetArchitectSettingsRequestSchema = z.object({
  designStep: z.boolean(),
  mergeMainFirst: z.boolean(),
  investigationPath: z
    .string()
    .trim()
    .refine((p) => !p.startsWith('vault:') && isValidReportPath(p), 'a relative folder without ..'),
  investigationLocation: z.enum(['repo', 'vault']),
});
export type SetArchitectSettingsRequest = z.infer<typeof SetArchitectSettingsRequestSchema>;
export const SetMergePolicyRequestSchema = z.object({ mergeLargeWithoutApproval: z.boolean() });
export type SetMergePolicyRequest = z.infer<typeof SetMergePolicyRequestSchema>;

/** Owner approval for high-risk cards (true = on, the default). */
export const SetHighRiskApprovalRequestSchema = z.object({ required: z.boolean() });
export type SetHighRiskApprovalRequest = z.infer<typeof SetHighRiskApprovalRequestSchema>;

export const PatchProjectRequestSchema = ProjectChangesSchema;
export type PatchProjectRequest = z.infer<typeof PatchProjectRequestSchema>;

/**
 * `PUT /api/projects/ranking` (Owner and Admins): the organization's active projects in the new order, most important
 * first. It must name every active project of the organization once (a stale list is refused with 409 and the page reloads).
 */
export const RankProjectsRequestSchema = z.object({ projectIds: z.array(z.uuid()).min(1).max(500) });
export type RankProjectsRequest = z.infer<typeof RankProjectsRequestSchema>;

export const AddRepoRequestSchema = z
  .object({
    name: z.string().min(1).max(120),
    remoteUrl: RemoteUrlSchema,
    workingBranch: GitRefSchema.optional(),
    /** The sub directory of the repository the project lives in (empty: the repository root). */
    projectPath: ProjectPathSchema.optional(),
    /** `ssh` or `https` for this repository; absent: the workstation default of the git host. */
    accessMethod: GitAccessMethodSchema.optional(),
    /** The main branch (where pull requests go); absent: the repository's default branch. */
    mainBranch: GitRefSchema.optional(),
    /** The git provider, when it cannot be detected from the URL (the manual override). */
    forge: ForgeKindSchema.optional(),
    /**
     * "Create new": the repository does not exist yet. `remoteUrl` is where it will live; the DevOps engineer creates it
     * on the code host (its CLI or API) and clones it. Without this the repository is cloned (it must exist).
     */
    create: z
      .object({
        name: z.string().min(3).max(400),
        visibility: RepoVisibilitySchema.default('private'),
        description: RepoDescriptionSchema.optional(),
      })
      .optional(),
  })
  .superRefine((v, ctx) => {
    if (!v.create) return;
    const kind = v.forge ?? detectForgeKind(v.remoteUrl);
    const err =
      kind === 'github' || kind === 'git'
        ? repoNameError(v.create.name)
        : createFullNameError(kind, v.create.name);
    if (err) ctx.addIssue({ code: 'custom', path: ['create', 'name'], message: err });
  });
export type AddRepoRequest = z.infer<typeof AddRepoRequestSchema>;
export const RepoParamsSchema = z.object({ id: z.uuid(), repoId: z.uuid() });

// ------------------------------------------------------------------------------------- conversion

/** A repository the conversion adds: an existing remote, or a new one the owner approves and the runner creates. */
export const ConvertRepoSchema = z.union([
  z.object({
    name: z.string().min(1).max(120),
    remoteUrl: RemoteUrlSchema,
    workingBranch: GitRefSchema.optional(),
  }),
  z.object({
    create: z.object({
      /** `owner/repo` as `aom repo create` takes it. */
      name: RepoNameSchema,
      visibility: RepoVisibilitySchema.default('private'),
      description: RepoDescriptionSchema.optional(),
    }),
  }),
]);
export type ConvertRepo = z.infer<typeof ConvertRepoSchema>;

/**
 * `POST /api/projects/:id/convert` (Owner and Admins). `cardDecisions` names the decision for single cards; every other
 * open card the new workflow cannot place gets `defaultDecision` (keep: it finishes on its own workflow).
 */
export const ConvertProjectRequestSchema = z.object({
  toWorkflowKey: z.string().min(1),
  repos: z.array(ConvertRepoSchema).max(10).default([]),
  defaultDecision: ConvertCardDecision.default('keep'),
  cardDecisions: z.record(z.uuid(), ConvertCardDecision).default({}),
  note: z.string().max(500).optional(),
});
export type ConvertProjectRequest = z.infer<typeof ConvertProjectRequestSchema>;

export const ConvertPreviewQuerySchema = z.object({ toWorkflowKey: z.string().min(1) });

/** An open card the target workflow cannot place, with what happens to it by default. */
export const ConvertCardDtoSchema = z.object({
  id: z.uuid(),
  ref: z.string(),
  title: z.string(),
  cardType: z.string(),
  workflowKey: z.string(),
  stage: z.string(),
  status: z.string(),
  claimed: z.boolean(),
});
export type ConvertCardDto = z.infer<typeof ConvertCardDtoSchema>;

/** `GET /api/projects/:id/convert-preview?toWorkflowKey=`: what the dialog shows before the Owner confirms. */
export const ConvertPreviewSchema = z.object({
  fromWorkflowKey: z.string(),
  toWorkflowKey: z.string(),
  toWorkflowName: z.string(),
  /** The target workflow needs repositories (at least one must be added or requested). */
  usesRepos: z.boolean(),
  activeRepos: z.number().int(),
  publishedNotes: z.number().int(),
  /** Open cards of other workflows than the target: each is kept or cancelled. */
  foreignCards: z.array(ConvertCardDtoSchema),
  placedCards: z.number().int(),
  /** The next step usually taken from the current workflow (research: code), for the dialog's guidance. */
  suggested: z.string().nullable(),
});
export type ConvertPreview = z.infer<typeof ConvertPreviewSchema>;

/** A conversion waiting for its repositories (shown on the project). */
export const PendingConversionSchema = z.object({
  conversionId: z.uuid(),
  toWorkflowKey: z.string(),
  requests: z.array(
    z.object({
      id: z.uuid(),
      name: z.string(),
      status: z.enum(['pending', 'approved', 'rejected', 'created', 'failed']),
      deskItemId: z.uuid(),
      error: z.string().nullable(),
    }),
  ),
});
export type PendingConversion = z.infer<typeof PendingConversionSchema>;

export const ConvertResultSchema = z.object({
  /** `converted`: done now. `waiting`: the repositories are requested; it completes when they exist. */
  status: z.enum(['converted', 'waiting']),
  cancelledCards: z.number().int(),
  keptCards: z.number().int(),
  repoRequests: z.array(z.object({ requestId: z.uuid(), name: z.string(), deskItemId: z.uuid() })),
});
export type ConvertResult = z.infer<typeof ConvertResultSchema>;

/** `PATCH /api/projects/:id/repos/:repoId`: the git provider of a repository (null: detect it from the URL again). */
/** Either field may be sent: the git provider (null: detect), the project path (null or empty: the repository root). */
export const PatchRepoRequestSchema = z
  .object({
    forge: ForgeKindSchema.nullable().optional(),
    projectPath: ProjectPathSchema.nullable().optional(),
    /** `ssh` or `https` for this repository; null: follow the workstation default of the git host. */
    accessMethod: GitAccessMethodSchema.nullable().optional(),
    /** The main branch (null: the repository's default branch). */
    mainBranch: GitRefSchema.nullable().optional(),
    /** The full list of component version rules (`[]` clears them). */
    componentRules: ComponentRulesSchema.optional(),
    /** The name in the release tag message and title (null or empty: the project name). */
    releaseName: z.string().trim().max(100).nullable().optional(),
    /** PR-only review on or off (owner only). */
    prOnly: z.boolean().optional(),
    /** "Sign off commits (DCO)" override for this repository: true, false, or null to inherit the project value. */
    signOff: SignOffOverrideSchema.optional(),
  })
  .refine(
    (b) =>
      b.forge !== undefined ||
      b.projectPath !== undefined ||
      b.accessMethod !== undefined ||
      b.mainBranch !== undefined ||
      b.componentRules !== undefined ||
      b.releaseName !== undefined ||
      b.prOnly !== undefined ||
      b.signOff !== undefined,
    {
      message:
        'send forge, projectPath, accessMethod, mainBranch, componentRules, releaseName, prOnly or signOff',
    },
  );

/** `POST /api/projects/:id/repos/:repoId/release-pr` answer: the request was queued for the repository's workstation. */
export const ReleasePrRequestedSchema = z.object({ requestId: z.uuid() });
export type ReleasePrRequested = z.infer<typeof ReleasePrRequestedSchema>;
export type PatchRepoRequest = z.infer<typeof PatchRepoRequestSchema>;
