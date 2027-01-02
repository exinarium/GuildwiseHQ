import { z } from 'zod';
import { CommitAsSchema } from '../repo/commit-identity.ts';
import { isSafeGitRef } from '../safe.ts';

/**
 * Repository hygiene and the working branch (docs/design/phases.md, "DevOps repository hygiene and the working branch"
 * and "Worktree and branch cleanup once work is merged"). Contract shared by the server, the runner and the web app:
 * the sweep of stale worktrees, the hygiene request a workstation's DevOps engineer receives, its structured report,
 * and the desk question that confirms a repository's working branch.
 */

// ------------------------------------------------------------------------------------------- runner-owned branches

/** Branch name prefixes the runner creates for itself (saved work, conflict attempts, integration branches). */
export const RUNNER_OWNED_BRANCH_PREFIXES = [
  'guildwise/saved-work/',
  'conflict/',
  'guildwise/integration/',
  /** Temporary integration branches of runners before the rename. */
  'aom-integration/',
] as const;
/** Agent card branches (the default branch prefix of new projects; a project can choose another one). */
export const CARD_BRANCH_PREFIX = 'guildwise/';
/** The default card branch prefix before the rename: projects created earlier keep it. */
export const LEGACY_CARD_BRANCH_PREFIX = 'aom/';
/** Every default card branch prefix, current first. */
export const CARD_BRANCH_PREFIXES = [CARD_BRANCH_PREFIX, LEGACY_CARD_BRANCH_PREFIX] as const;

/** A branch the runner owns: never the agent's doing, never a candidate working branch. */
export const isRunnerOwnedBranch = (name: string): boolean =>
  RUNNER_OWNED_BRANCH_PREFIXES.some((p) => name.startsWith(p));

/** A branch that is not a sensible working branch: runner-owned, or an agent card branch (`guildwise/`, legacy `aom/`). */
export const isNotWorkingBranchCandidate = (name: string): boolean =>
  isRunnerOwnedBranch(name) || CARD_BRANCH_PREFIXES.some((p) => name.startsWith(p));

// ------------------------------------------------------------------------------------------- cadence

/** Hours between two scheduled hygiene runs of a workstation; 0 turns the schedule off. Owner decision 1: daily. */
export const HYGIENE_CADENCES_HOURS = [0, 1, 6, 12, 24, 168] as const;
export const DEFAULT_HYGIENE_HOURS = 24;
export const HygieneHoursSchema = z
  .number()
  .int()
  .refine((n) => (HYGIENE_CADENCES_HOURS as readonly number[]).includes(n), {
    message: `hours between runs: one of ${HYGIENE_CADENCES_HOURS.join(', ')} (0 = off)`,
  });

export const hygieneCadenceLabel = (hours: number): string =>
  hours === 0
    ? 'Off'
    : hours === 1
      ? 'Every hour'
      : hours === 24
        ? 'Daily'
        : hours === 168
          ? 'Weekly'
          : `Every ${hours} hours`;

export const UpdateHygieneRequestSchema = z.object({ intervalHours: HygieneHoursSchema });
export type UpdateHygieneRequest = z.infer<typeof UpdateHygieneRequestSchema>;

/** `POST /api/workstations/:id/hygiene/run` */
export const RunHygieneResponseSchema = z.object({
  requestId: z.uuid(),
  /** True when a hygiene run of this workstation was already queued or running (no second one is started). */
  alreadyRunning: z.boolean(),
});
export type RunHygieneResponse = z.infer<typeof RunHygieneResponseSchema>;

// -------------------------------------------------------------------------------------- worktree sweep

/** Runner -> server (`worktrees.query`): which of these card worktrees still belong to a live card? */
export const SWEEP_QUERY_MAX_PATHS = 2000;

// ------------------------------------------------------------------------------------- routine housekeeping

/** Why a worktree removal was refused (the runner's removal guard, git/worktree-guard.ts). */
export const RemovalRule = z.enum([
  'outside_roots',
  'held_by_shift',
  'card_not_finished',
  'uncommitted',
  'status_unreadable',
  'unpushed',
  'origin_unreadable',
  'protected',
]);
export type RemovalRule = z.infer<typeof RemovalRule>;

/** Why routine housekeeping left something alone. */
export const HousekeepingSkipRule = z.union([
  RemovalRule,
  z.enum([
    'sync_conflict',
    'sync_diverged',
    'pr_open',
    'pr_declined_unmerged',
    'not_runner_branch',
    'deferred_shift_running',
    'error',
  ]),
]);
export type HousekeepingSkipRule = z.infer<typeof HousekeepingSkipRule>;

/** One thing routine housekeeping did not do, and why. `needsPerson`: it becomes a DevOps request (or a Desk item). */
export const HousekeepingSkipSchema = z.object({
  kind: z.enum(['worktree', 'branch', 'sync']),
  cardId: z.uuid().optional(),
  ref: z.string().max(40).optional(),
  branch: z.string().max(300).optional(),
  path: z.string().max(1000).optional(),
  /** The project repository the worktree belongs to (a card worktree lives outside its clone). */
  repoId: z.uuid().optional(),
  /** The clone the worktree belongs to, when the runner could not name its repository. */
  repoPath: z.string().max(1000).optional(),
  rule: HousekeepingSkipRule,
  detail: z.string().max(400),
  needsPerson: z.boolean(),
});
export type HousekeepingSkip = z.infer<typeof HousekeepingSkipSchema>;

/** Runner capability: the runner takes `housekeeping.run` (routine branch sync and worktree removal, no agent shift). */
export const HOUSEKEEPING_CAPABILITY = 'housekeeping.v1';

export const WorktreeSweepResultSchema = z.object({
  /** Why nothing was swept (server unreachable, messages still in the outbox, ...). */
  skipped: z.string().optional(),
  scanned: z.number().int().nonnegative().default(0),
  /** Worktrees of live cards (or of a running shift), left alone. */
  kept: z.number().int().nonnegative().default(0),
  removed: z.array(z.string()).default([]),
  /** The removed git worktrees with the clone (and repository, when known) each belonged to. */
  removedWorktrees: z
    .array(
      z.object({
        path: z.string().max(1000),
        repoPath: z.string().max(1000).optional(),
        repoId: z.uuid().optional(),
        branch: z.string().max(300).optional(),
      }),
    )
    .max(500)
    .optional(),
  /** Dead card, uncommitted changes: reported and not deleted. */
  dirty: z
    .array(z.object({ path: z.string(), branch: z.string().nullable(), files: z.array(z.string()) }))
    .default([]),
  /** Worktrees the removal guard refused (held by a shift, unpushed commits, unreadable status ...). */
  refused: z.array(HousekeepingSkipSchema).max(200).optional(),
  emptyDirsRemoved: z.array(z.string()).default([]),
  /** Repositories `git worktree prune` ran in. */
  pruned: z.number().int().nonnegative().default(0),
});
export type WorktreeSweepResult = z.infer<typeof WorktreeSweepResultSchema>;

export const WorktreesSweepPayloadSchema = z.object({
  /** The hygiene request the sweep belongs to (its result is posted on the request's thread). */
  requestId: z.uuid().optional(),
});
export type WorktreesSweepPayload = z.infer<typeof WorktreesSweepPayloadSchema>;

export function summarizeSweep(r: WorktreeSweepResult): string {
  if (r.skipped) return `Worktree sweep skipped: ${r.skipped}.`;
  const parts = [
    `${r.removed.length} stale worktree${r.removed.length === 1 ? '' : 's'} removed`,
    `${r.kept} kept`,
    ...(r.emptyDirsRemoved.length ? [`${r.emptyDirsRemoved.length} empty folder(s) removed`] : []),
    ...(r.dirty.length ? [`${r.dirty.length} with uncommitted changes left in place`] : []),
  ];
  return `Worktree sweep: ${parts.join(', ')}.`;
}

// ------------------------------------------------------------------------------------- hygiene request

/** `branch_confirmed`: the manager just named the working branch of a repository with uncommitted changes. */
export const HygieneTrigger = z.enum(['schedule', 'manual', 'branch_confirmed', 'card_finalized']);
export type HygieneTrigger = z.infer<typeof HygieneTrigger>;

/** One project repository on the workstation, as the DevOps engineer receives it. */
export const HygieneRepoSpecSchema = z.object({
  /** `project_repos.id`. */
  repoId: z.uuid(),
  projectId: z.uuid(),
  projectKey: z.string(),
  projectName: z.string(),
  name: z.string(),
  localPath: z.string(),
  remoteUrl: z.string(),
  /** The confirmed working branch; null while nobody confirmed one (nothing is committed or pushed then). */
  workingBranch: z.string().nullable(),
  /** Where `workingBranch` came from: the active phase, or the repository. */
  branchSource: z.enum(['phase', 'repo']).nullable(),
  phaseRef: z.string().optional(),
  /** The project's agent-branch prefix (`guildwise/`, or `aom/` for older projects): only branches under it are ever deleted. */
  branchPrefix: z.string().default(CARD_BRANCH_PREFIX),
  /** Branches of finished or cancelled cards: deleted locally when merged into the working branch. */
  finishedBranches: z.array(z.string()).default([]),
  /** The repository's main branch when the project named one (a branch whose patches are all there counts as migrated). */
  mainBranch: z.string().nullable().default(null),
  /**
   * Cards that are done or cancelled and whose branch hygiene may remove (empty when the project turned "Remove
   * finished card branches" off): from origin, the clone and the card's worktree, once the work is in the working
   * branch (merged or rebased/cherry-picked) or its pull request is merged (a declined one keeps a branch with unmerged commits).
   */
  finishedCards: z
    .array(
      z.object({
        cardId: z.uuid(),
        ref: z.string(),
        branch: z.string(),
        /** The pull request the card was finalized with, when it was one. */
        prUrl: z.string().optional(),
        /** The name the card's pull request branch has on origin when it differs from the local branch (`<prefix>/<ticket>`). */
        remoteBranch: z.string().optional(),
      }),
    )
    .default([]),
  /**
   * The project's "Commit as" setting: the identity of the stash commits hygiene makes (saved work, kept commits).
   * null = the project has none. Absent = an older server: only the clone's and the workstation's git config, as before.
   */
  commitAs: CommitAsSchema.nullable().optional(),
});
export type HygieneRepoSpec = z.infer<typeof HygieneRepoSpecSchema>;

export const HygieneSpecSchema = z.object({
  trigger: HygieneTrigger,
  repos: z.array(HygieneRepoSpecSchema),
  /** The runner's routine housekeeping does the git work: a DevOps hygiene request then only does the containers. */
  gitByRunner: z.boolean().optional(),
  /** A run after this card was finalized. */
  focusCardId: z.uuid().optional(),
});
export type HygieneSpec = z.infer<typeof HygieneSpecSchema>;

// -------------------------------------------------------------------------------------- hygiene report

export const HygieneProblemKind = z.enum([
  'needs_branch',
  'dirty_other_branch',
  'conflict',
  'auth_failed',
  'missing',
  'branch_missing',
  'app_identity_failed',
  'error',
]);
export type HygieneProblemKind = z.infer<typeof HygieneProblemKind>;

export const HYGIENE_PROBLEM_LABEL: Record<HygieneProblemKind, string> = {
  needs_branch: 'Working branch not confirmed',
  dirty_other_branch: 'Uncommitted changes on another branch',
  conflict: 'Conflict while updating',
  auth_failed: 'Authentication failed',
  missing: 'Clone not found',
  branch_missing: 'Working branch not found',
  app_identity_failed: 'App could not be used',
  error: 'Git error',
};

export const HygieneRepoResultSchema = z.object({
  repoId: z.uuid(),
  /** What was done, one line each ("fetched", "committed 3 files on main (abc1234)", "pushed main"). */
  actions: z.array(z.string()).default([]),
  /** What could not be resolved; null: the repository is in order. */
  problem: z.object({ kind: HygieneProblemKind, detail: z.string() }).nullable().default(null),
  /** The branches that exist in the clone (local and origin, agent branches left out): the question's options. */
  branches: z.array(z.string()).default([]),
  /** Paths with uncommitted changes that were reported and not committed (first 50). */
  uncommitted: z.array(z.string()).default([]),
  commit: z.string().optional(),
  pushed: z.boolean().default(false),
  removedBranches: z.array(z.string()).default([]),
  /** Card branches removed because the card is finished and its work is elsewhere; one entry per branch. */
  cleaned: z
    .array(
      z.object({
        cardId: z.uuid(),
        ref: z.string(),
        branch: z.string(),
        /** Why it was safe: "merged into alex/dev", "all commits already in ...", "pull request merged". */
        reason: z.string(),
        origin: z.boolean().default(false),
        local: z.boolean().default(false),
        worktree: z.boolean().default(false),
      }),
    )
    .default([]),
  /** What was left alone and why (a refused worktree removal, a kept branch, a sync conflict). */
  skipped: z.array(HousekeepingSkipSchema).max(200).optional(),
  /**
   * gate-fixes-2 F6a: local steps that waited because a card shift runs in the clone (fixed strings: `stash unsaved
   * edits`, `migrate saved-work branches`, `realign rewritten <wb>`, `update <wb> from origin`, `worktree prune`). The
   * next run does them; fetch, conflict detection and the push ran anyway.
   */
  deferred: z.array(z.string()).optional(),
  /**
   * gate-fixes-2 P1: the working branch was not pushed because the runner did not make or record its tip (an agent
   * session could write the clone); the problem is an `error` finding saying NOT PUSHED.
   */
  notPushed: z.string().optional(),
  /** gate-fixes-4 R7: the working branch's tip that was not pushed (with `notPushed`): one Desk item per sha. */
  notPushedSha: z
    .string()
    .regex(/^[0-9a-f]{40,64}$/)
    .optional(),
  /**
   * gate-fixes-4 R7: the working branch's tip got a push verdict in this run (online, origin's tip read: in order,
   * behind, pushed, or NOT PUSHED by Rule A). Absent when hygiene was offline, deferred the update while a card shift
   * runs, was held up by unsaved edits, or followed a rewritten remote: an open NOT PUSHED item then stays open.
   */
  pushChecked: z.boolean().optional(),
  /**
   * The user's uncommitted edits were stored in a local stash entry (`stash` = its message, see `git stash list`); their
   * checkout is untouched and nothing is pushed. `branch` is empty (older runners used a saved-work branch).
   */
  savedWork: z
    .object({
      branch: z.string().default(''),
      stash: z.string().optional(),
      files: z.array(z.string()).default([]),
      /** Left out because they look like secrets (`.env*`, `*.pem`, `*key*` ...). */
      skipped: z.array(z.string()).default([]),
      /** Always false: saved work is never pushed. */
      pushed: z.boolean().default(false),
    })
    .optional(),
  /**
   * The remote force-updated the working branch (commits were dropped) and the local branch was realigned to it.
   * `commits` are local commits that were never on the remote ("<sha> <subject>"), kept on `savedBranch`.
   */
  rewritten: z
    .object({
      branch: z.string(),
      realigned: z.boolean().default(true),
      savedStash: z.string().optional(),
      /** Older runners: a saved-work branch. */
      savedBranch: z.string().optional(),
      commits: z.array(z.string()).default([]),
      pushed: z.boolean().default(false),
    })
    .optional(),
});
export type HygieneRepoResult = z.infer<typeof HygieneRepoResultSchema>;

/** Containers on the shared daemon that hygiene found (and the ones it removed through the request teardown). */
export const HygieneContainersSchema = z.object({
  skipped: z.string().max(300).optional(),
  removed: z
    .array(
      z.object({
        id: z.string().max(80),
        name: z.string().max(200),
        image: z.string().max(300),
        requestId: z.string().max(80).optional(),
        reason: z.string().max(300),
        /** The run (test) environment the container belonged to, when hygiene removed it for that environment. */
        envId: z.string().max(80).optional(),
        cardRef: z.string().max(40).optional(),
        /** The published ports the removal freed. */
        ports: z.array(z.string().max(60)).max(20).optional(),
      }),
    )
    .max(100)
    .default([]),
  findings: z
    .array(
      z.object({
        id: z.string().max(80),
        name: z.string().max(200),
        image: z.string().max(300),
        createdAt: z.iso.datetime(),
        state: z.string().max(40),
        ports: z.array(z.string().max(60)).max(20),
        labels: z.record(z.string(), z.string().max(300)),
        why: z.enum(['unlabelled', 'request_ended', 'keep_expired', 'run_env_ended']),
        detail: z.string().max(300),
      }),
    )
    .max(100)
    .default([]),
  /** Leftover test containers removed under the maintenance permission (absent when it is off). */
  maintenance: z
    .object({
      removed: z
        .array(
          z.object({
            id: z.string().max(80),
            name: z.string().max(200),
            image: z.string().max(300),
            ageDays: z.number().int().min(0),
            requestId: z.string().max(80).optional(),
            envId: z.string().max(80).optional(),
            cardRef: z.string().max(40).optional(),
            ok: z.boolean(),
            error: z.string().max(300).optional(),
          }),
        )
        .max(100)
        .default([]),
      refused: z.string().max(300).optional(),
    })
    .optional(),
});
export type HygieneContainers = z.infer<typeof HygieneContainersSchema>;

export const HygieneReportSchema = z.object({
  repos: z.array(HygieneRepoResultSchema),
  containers: HygieneContainersSchema.optional(),
});
export type HygieneReport = z.infer<typeof HygieneReportSchema>;

/** What started a routine housekeeping run. */
export const HousekeepingTrigger = z.enum([
  'schedule',
  'card_finalized',
  'manual',
  'local_sweep',
  'local_sync',
]);
export type HousekeepingTrigger = z.infer<typeof HousekeepingTrigger>;

/** The answer to `housekeeping.run`, and the audit record of one run. */
export const HousekeepingResultSchema = z.object({
  runId: z.uuid(),
  trigger: HousekeepingTrigger,
  cardId: z.uuid().optional(),
  startedAt: z.iso.datetime(),
  finishedAt: z.iso.datetime(),
  report: HygieneReportSchema,
  sweep: WorktreeSweepResultSchema.optional(),
  error: z.string().max(400).optional(),
});
export type HousekeepingResult = z.infer<typeof HousekeepingResultSchema>;

/** The request text a hygiene run shows on its thread and to the DevOps engineer. */
export function renderHygieneRequest(spec: HygieneSpec, workstationName: string): string {
  const lines = [
    `Repository hygiene on ${workstationName} (${spec.trigger === 'schedule' ? 'scheduled' : spec.trigger === 'branch_confirmed' ? 'the working branch was just confirmed' : 'started by the manager'}).`,
    '',
    'For each repository below: fetch and pull, store uncommitted edits in a stash entry (never pushed, no branch; secret-looking files are skipped; nothing lands on the working branch), push unpushed commits the runner made or you made while no agent session ran (anything else shows as NOT PUSHED), and remove merged branches of finished cards. While a card shift runs in a clone, its local branch moves, stashes and pruning wait for the next run; fetching, conflict checks and pushes still run. The runner does this on its own as a fixed routine: it refuses to commit or push to a repository whose working branch is not confirmed, logs what it did and ends this request.',
    '',
    ...spec.repos.map(
      (r) =>
        `- ${r.projectKey} ${r.name}: ${r.localPath} (remote ${r.remoteUrl}), working branch ${r.workingBranch ?? 'NOT CONFIRMED'}${r.branchSource === 'phase' ? ` (phase ${r.phaseRef ?? ''})` : ''}`,
    ),
  ];
  return lines.join('\n');
}

// -------------------------------------------------------------------------------- working-branch question

export const WORKING_BRANCH_SUBKIND = 'working_branch';
/** The "name another branch" option of the question; the answer text is then the branch name. */
export const WORKING_BRANCH_OTHER_OPTION = 'other';
export const WORKING_BRANCH_KEEP_OPTION = 'keep';
export const branchOptionId = (branch: string): string => `branch:${branch}`;

/** `repo.working_branch` is changed by this event's command; why the question was asked. */
export const WorkingBranchReason = z.enum(['unconfirmed', 'phase', 'intake', 'manual', 'conversion']);
export type WorkingBranchReason = z.infer<typeof WorkingBranchReason>;

/** A working branch name the manager typed or picked: a safe git ref. */
export function parseBranchName(raw: string): string | null {
  const b = raw.trim();
  return b && isSafeGitRef(b) ? b : null;
}

/** `PUT /api/projects/:id/repos/:repoId/working-branch` */
export const SetWorkingBranchRequestSchema = z.object({
  branch: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .refine((b) => isSafeGitRef(b), { message: 'not a valid branch name' }),
});
export type SetWorkingBranchRequest = z.infer<typeof SetWorkingBranchRequestSchema>;

export const hygieneProblemTitle = (kind: HygieneProblemKind, repo: string): string =>
  `${HYGIENE_PROBLEM_LABEL[kind]}: ${repo}`;
