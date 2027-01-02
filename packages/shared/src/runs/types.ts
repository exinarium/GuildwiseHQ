import { z } from 'zod';
import { CommitAsSchema } from '../repo/commit-identity.ts';
import { PostAsPlanSchema } from '../repo/post-as.ts';
import { RebaseErrorInfoSchema } from '../repo/rebase-error.ts';
import { RunDockerAccessSchema } from './docker.ts';
import { RunPlanSchema, RunSettingsSchema } from './plan.ts';

/**
 * Run environments (docs/design/run-and-integration-tests.md): a branch of a project running on a workstation, supervised
 * by the runner. The runner reports state with `run.status`; the server keeps it in `run_environments` (operational
 * data) and sends only the start, stop and end as events.
 */

export const RUN_ENV_STATES = [
  'requested',
  'preparing',
  'queued',
  'starting',
  'healthy',
  'degraded',
  'stopping',
  'stopped',
  'failed',
] as const;
export const RunEnvStateSchema = z.enum(RUN_ENV_STATES);
export type RunEnvState = z.infer<typeof RunEnvStateSchema>;
/** States of an environment that still holds a worktree, ports or processes (counts against the cap). */
export const LIVE_RUN_STATES: readonly RunEnvState[] = [
  'requested',
  'preparing',
  'queued',
  'starting',
  'healthy',
  'degraded',
  'stopping',
];
export const isLiveRunState = (s: string): boolean => (LIVE_RUN_STATES as readonly string[]).includes(s);

export const RUN_SERVICE_STATES = [
  'pending',
  'starting',
  'healthy',
  'unhealthy',
  'exited',
  'stopped',
  'failed',
] as const;
export const RunServiceStateSchema = z.enum(RUN_SERVICE_STATES);
export type RunServiceState = z.infer<typeof RunServiceStateSchema>;

export const RunPortStatusSchema = z.object({
  name: z.string(),
  port: z.number().int(),
  /** The port the plan asked for; differs from `port` when it was taken and another was allocated. */
  wanted: z.number().int().optional(),
  url: z.string().optional(),
});
export type RunPortStatus = z.infer<typeof RunPortStatusSchema>;

export const RunServiceStatusSchema = z.object({
  name: z.string(),
  state: RunServiceStateSchema,
  ports: z.array(RunPortStatusSchema).default([]),
  urls: z.array(z.string()).default([]),
  health: z.enum(['unknown', 'passing', 'failing', 'none']).default('unknown'),
  restarts: z.number().int().nonnegative().default(0),
  exitCode: z.number().int().nullable().optional(),
  lastError: z.string().max(2000).optional(),
  pid: z.number().int().optional(),
  /**
   * Where the process runs: `sandboxed` (the runner's service sandbox, D10), `docker` (outside the sandbox because it
   * uses Docker, which the project allowed) or `off` (no sandbox: bubblewrap is missing or the runner's sandbox is off).
   */
  sandbox: z.enum(['sandboxed', 'docker', 'off']).default('sandboxed'),
});
export type RunServiceStatus = z.infer<typeof RunServiceStatusSchema>;

/**
 * Why a repository of a test environment runs at its commit: the card's own repository runs at the card branch, a
 * repository that is a submodule of it at the commit the card's commit pins (`pin_changed` when the card moved that pin),
 * every other repository at its working branch.
 */
export const RunSourceReasonSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('card_branch') }),
  z.object({ kind: z.literal('working_branch'), branch: z.string().min(1).max(250) }),
  z.object({
    kind: z.literal('pinned'),
    byRepoId: z.uuid(),
    byRepoName: z.string().max(200),
    path: z.string().max(500),
  }),
  z.object({
    kind: z.literal('pin_changed'),
    byRepoId: z.uuid(),
    byRepoName: z.string().max(200),
    path: z.string().max(500),
    /** The pin before the card's change (at the merge base); null when it could not be read. */
    basePin: z.string().max(64).nullable(),
  }),
]);
export type RunSourceReason = z.infer<typeof RunSourceReasonSchema>;

/** The reason in words: one text for the web page, the tester's note and `aom run info`. */
export function runSourceReasonText(r: RunSourceReason): string {
  switch (r.kind) {
    case 'card_branch':
      return 'card branch';
    case 'working_branch':
      return `working branch ${r.branch}`;
    case 'pinned':
      return `pinned by ${r.byRepoName} at ${r.path}`;
    case 'pin_changed':
      return `pin changed by this card (${r.byRepoName} at ${r.path})`;
  }
}

/** A repository of the environment: the branch asked for and the commit it ran at. */
export const RunSourceSchema = z.object({
  repoId: z.uuid(),
  branch: z.string().min(1).max(250),
  commit: z.string().max(64).nullable().optional(),
  /** Why it runs at that commit (test environments of a card; absent for manual environments and older rows). */
  reason: RunSourceReasonSchema.optional(),
});
export type RunSource = z.infer<typeof RunSourceSchema>;

export const RUN_PURPOSES = ['manual', 'test'] as const;
export const RunPurposeSchema = z.enum(RUN_PURPOSES);
export type RunPurpose = z.infer<typeof RunPurposeSchema>;

export const RUN_END_REASONS = ['stopped', 'ttl', 'failed', 'verdict', 'runner_restarted'] as const;
export const RunEndReasonSchema = z.enum(RUN_END_REASONS);
export type RunEndReason = z.infer<typeof RunEndReasonSchema>;

/**
 * Why the server stopped an environment, in detail. Server bookkeeping only: it never crosses the wire to the runner
 * (an older runner would refuse an unknown reason); `run.stop` carries `runEndReasonFor(cause)`.
 */
export const RUN_STOP_CAUSES = [
  'verdict',
  'card_left_test',
  'shift_ended',
  'not_ready',
  'idle',
  'panel_closed',
  'stopped_by_owner',
  'swept',
  'ttl',
  'failed',
  /** The runner refused the start because the workstation was full: the card waits for a free environment. */
  'env_limit',
] as const;
export const RunStopCauseSchema = z.enum(RUN_STOP_CAUSES);
export type RunStopCause = z.infer<typeof RunStopCauseSchema>;

const END_REASON_FOR: Record<RunStopCause, RunEndReason> = {
  verdict: 'verdict',
  card_left_test: 'verdict',
  shift_ended: 'stopped',
  not_ready: 'failed',
  idle: 'ttl',
  panel_closed: 'stopped',
  stopped_by_owner: 'stopped',
  swept: 'ttl',
  ttl: 'ttl',
  failed: 'failed',
  env_limit: 'stopped',
};

/** Why the server ended an environment whose stop the runner never confirmed (after one re-send). */
export const RUN_STOP_TIMEOUT_REASON = 'no stop confirmation from the Guildwise app';

/** The runner's end reason for a stop cause (what `run.stop` sends). */
export function runEndReasonFor(cause: RunStopCause): RunEndReason {
  return END_REASON_FOR[cause];
}

/** The ports an environment could not free when it stopped (a process outside its group, or one that would not die). */
export const RunStopProblemSchema = z.object({
  ports: z
    .array(
      z.object({
        port: z.number().int(),
        pid: z.number().int().optional(),
        command: z.string().max(200).optional(),
      }),
    )
    .max(50),
  /** Containers of the environment that could not be removed (older runners never send it). */
  containers: z
    .array(z.object({ name: z.string().max(200), error: z.string().max(300) }))
    .max(20)
    .optional(),
  checkedAt: z.number(),
});
export type RunStopProblem = z.infer<typeof RunStopProblemSchema>;

/** True when a stop problem still holds something (a port or a container). */
export function hasStopProblem(p: RunStopProblem | null | undefined): boolean {
  return !!p && (p.ports.length > 0 || (p.containers?.length ?? 0) > 0);
}

/** "port 5173 held by node (pid 1234)" for each port of a stop problem, then each container that is left. */
export function stopProblemText(p: RunStopProblem): string {
  return p.ports
    .map((h) => {
      const who =
        h.command && h.pid ? `${h.command} (pid ${h.pid})` : (h.command ?? (h.pid ? `pid ${h.pid}` : ''));
      return `port ${h.port} is still held${who ? ` by ${who}` : ''}`;
    })
    .concat((p.containers ?? []).map((c) => `container ${c.name} could not be removed: ${c.error}`))
    .join('; ');
}

/** Plain words for why an environment stopped (the cause when the server knows it, else the runner's reason). */
export function stopCauseText(
  cause: string | null | undefined,
  reason: string | null | undefined,
  opts: { idleMinutes?: number | null; by?: string | null; problem?: RunStopProblem | null } = {},
): string {
  if (opts.problem && hasStopProblem(opts.problem)) return `could not stop: ${stopProblemText(opts.problem)}`;
  switch (cause ?? reason) {
    case 'verdict':
      return 'stopped at the verdict';
    case 'card_left_test':
      return 'the card left Test';
    case 'shift_ended':
      return "the tester's shift ended without a verdict";
    case 'not_ready':
      return 'it did not become ready';
    case 'idle':
      return `nobody used it for ${opts.idleMinutes ?? DEFAULT_RUN_IDLE_MINUTES_TEXT} min`;
    case 'panel_closed':
      return 'its panel was closed';
    case 'stopped_by_owner':
      return opts.by ? `stopped by ${opts.by}` : 'stopped by the owner';
    case 'swept':
      return 'stopped before a new environment started';
    case 'ttl':
      return 'it reached its time limit';
    case 'failed':
      return 'it failed';
    case 'env_limit':
      return 'the computer already ran its limit of environments; the card waits for a free one';
    case 'runner_restarted':
      return 'the Guildwise app restarted';
    case 'stopped':
      return 'stopped';
    default:
      return 'stopped';
  }
}
const DEFAULT_RUN_IDLE_MINUTES_TEXT = 30;

/** Default range for allocated ports, and the workstation cap on environments. */
export const DEFAULT_RUN_PORT_RANGE = { from: 20000, to: 29999 } as const;
export const DEFAULT_MAX_RUN_ENVIRONMENTS = 3;
/** Ports the sandbox proxy bridges use: never given to a service. */
export const RESERVED_RUN_PORTS: readonly number[] = [3128, 1080];

// ------------------------------------------------------------------------------------------ runner protocol

/** The code a runner sends when it refuses to start an environment because the workstation runs its limit already. */
export const ENV_LIMIT_CODE = 'env_limit' as const;

/** The runner's answer to `run.start`. `code` is additive (an older runner sends text only) and a plain string, so a newer runner's code never fails an older server's parsing. */
export const RunStartAnswerSchema = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
  code: z.string().max(40).optional(),
  live: z.number().int().min(0).optional(),
  limit: z.number().int().min(0).optional(),
  liveEnvIds: z.array(z.uuid()).max(50).optional(),
});
export type RunStartAnswer = z.infer<typeof RunStartAnswerSchema>;

/** `run.start`: prepare the environment's run worktrees. The services are started by DevOps through `aom run`. */
export const RunStartPayloadSchema = z.object({
  envId: z.uuid(),
  projectId: z.uuid(),
  projectKey: z.string(),
  projectName: z.string(),
  purpose: RunPurposeSchema,
  /** The card this environment is for (its ref), named in the queue text of other environments. */
  cardRef: z.string().max(60).optional(),
  /** The DevOps request working this environment (`aom run` only answers its shift). */
  requestId: z.uuid().nullable(),
  sources: z
    .array(
      z.object({
        repoId: z.uuid(),
        name: z.string().min(1).max(200),
        remoteUrlNormalized: z.string().min(1).max(500),
        branch: z.string().min(1).max(250),
        /** The sub directory of the repository the project lives in (BUILD.md is looked for there first). */
        projectPath: z.string().optional(),
      }),
    )
    .min(1)
    .max(20),
  /** The services to start (empty: all of the plan). */
  services: z.array(z.string()).default([]),
  portRange: z.object({ from: z.number().int(), to: z.number().int() }),
  ttlAt: z.iso.datetime(),
  allowDocker: z.boolean().default(false),
  /** The project's "Build guide" setting (absolute paths on this workstation): replaces the discovery of BUILD.md. */
  buildGuides: z.array(z.string().min(1).max(500)).max(5).optional(),
  /**
   * A test environment for a card (#59, D9): before the run worktrees are cut, the runner rebases the card branch onto its
   * base branch (the `test` stage's `rebaseBefore`) and the environment runs the rebased commit. A conflict fails the start.
   */
  rebaseCard: z
    .object({
      repoId: z.uuid(),
      cardWorktreePath: z.string().min(1),
      baseBranch: z.string().min(1).max(250),
      commitAs: CommitAsSchema.nullable().optional(),
      /** The project's post-as plan per repository; absent when the project has no app selected. */
      postAs: PostAsPlanSchema.optional(),
    })
    .optional(),
  /**
   * A test environment of a card: the card's repository. A repository of the environment that is a submodule of it runs
   * at the commit the card's commit pins (never its branch); absent (manual runs, older servers): every source at its branch.
   */
  cardRepo: z.object({ repoId: z.uuid(), baseBranch: z.string().min(1).max(250) }).optional(),
  /**
   * A current saved plan (P2): the runner replays it with no model call after it prepared the worktrees. `buildHash` is
   * the hash of the BUILD.md files the plan was made from; when the worktrees' BUILD.md differs the plan is stale.
   * Absent: the DevOps engineer works out how to run (a request is filed with the start).
   */
  replay: z
    .object({
      planId: z.uuid(),
      version: z.number().int().positive(),
      plan: RunPlanSchema,
      buildHash: z.string().max(100).nullable().optional(),
    })
    .optional(),
});
export type RunStartPayload = z.infer<typeof RunStartPayloadSchema>;

export const RunStopPayloadSchema = z.object({
  envId: z.uuid(),
  reason: RunEndReasonSchema.default('stopped'),
});
export type RunStopPayload = z.infer<typeof RunStopPayloadSchema>;

/**
 * `run.restart`: stop the services and start them again from the environment's plan (same worktrees). `update`
 * fast-forwards the run worktrees to the head of their branches first. Also revives a stopped manual environment whose
 * worktrees the runner still keeps (24 hours after the stop).
 */
export const RunRestartPayloadSchema = z.object({
  envId: z.uuid(),
  update: z.boolean().default(false),
  ttlAt: z.iso.datetime(),
  /** Server bookkeeping: the environment was stopped and is revived (the runner decides from its own state). */
  revive: z.boolean().default(false),
});
export type RunRestartPayload = z.infer<typeof RunRestartPayloadSchema>;

/** How long a manual environment keeps its run worktrees after it stopped (fast restarts, incremental builds). */
export const RUN_WORKTREE_KEEP_HOURS = 24;

export const RunExtendPayloadSchema = z.object({ envId: z.uuid(), ttlAt: z.iso.datetime() });
export type RunExtendPayload = z.infer<typeof RunExtendPayloadSchema>;

/** The answer to `run.start` (the command result): the worktrees are being prepared, or why not. */
export const RunStartResultSchema = z.object({
  ok: z.boolean(),
  error: z.string().max(2000).optional(),
});

/** A queued environment waits for the environment (or process) that holds a fixed port. */
export const RunWaitingForSchema = z.object({
  envId: z.uuid().optional(),
  /** "GWP-77", "manual (main)" or "a process outside the environments (node, pid 12)". */
  label: z.string().max(300),
  ports: z.array(z.number().int()).max(50).default([]),
  external: z.boolean().optional(),
});
export type RunWaitingFor = z.infer<typeof RunWaitingForSchema>;

/** What the runner knows of the environment, sent on every change (`run.status` message). */
export const RunStatusSchema = z.object({
  envId: z.uuid(),
  state: RunEnvStateSchema,
  services: z.array(RunServiceStatusSchema).default([]),
  /** The commit each repository runs at (known once the run worktrees exist). */
  sources: z
    .array(
      z.object({
        repoId: z.uuid(),
        commit: z.string().max(64).nullable(),
        /** Why it runs at that commit (absent: a manual environment or an older runner). */
        reason: RunSourceReasonSchema.optional(),
      }),
    )
    .optional(),
  /** What it is doing right now ("npm ci", "waiting for api"). */
  activity: z.string().max(300).optional(),
  error: z.string().max(4000).optional(),
  /** For `stopped` and `failed`: why. */
  endReason: RunEndReasonSchema.optional(),
  /** A test environment whose card branch conflicted with its base branch while rebasing: the files. The card goes to Rework. */
  rebaseConflictFiles: z.array(z.string().max(500)).max(200).optional(),
  /** A test environment whose card branch could not be rebased for a reason other than a conflict (never a conflict). */
  rebaseError: RebaseErrorInfoSchema.optional(),
  /** Whether docker/compose steps may run in this environment and which switch is off (absent: an older runner). */
  docker: RunDockerAccessSchema.optional(),
  /**
   * With `state: 'failed'`: the services were stopped but these ports are still held, so the environment does not count
   * as stopped. Optional (an older server strips it; the error text names the ports too).
   */
  stopProblem: RunStopProblemSchema.optional(),
  /** With `state: 'queued'`: what the environment waits for (it never touches it). */
  waitingFor: RunWaitingForSchema.optional(),
});
export type RunStatus = z.infer<typeof RunStatusSchema>;

export const RunLogLinesSchema = z.object({
  envId: z.uuid(),
  service: z.string(),
  lines: z.array(z.string().max(4000)).max(2000),
  /** The first batch after a browser started following: the buffered tail, not new output. */
  history: z.boolean().optional(),
});
export type RunLogLines = z.infer<typeof RunLogLinesSchema>;

/** A plan saved by `aom run ready`: the setup steps and services that worked. */
export const RunPlanSavedMsgSchema = z.object({
  envId: z.uuid(),
  plan: RunPlanSchema,
  /** Hash of the BUILD.md files the plan was made from (part of the plan's fingerprint). */
  buildHash: z.string().max(100).optional(),
});

/**
 * The saved plan could not bring the environment up (a step or service failed, or the plan is out of date): the runner
 * stopped what it started and asks the server to file a DevOps `run` request that repairs the plan. Acked.
 */
export const RunReplayFailedMsgSchema = z.object({
  envId: z.uuid(),
  reason: z.string().max(4000),
  /** Last lines of the failing step or service (secrets redacted). */
  logTail: z.string().max(8000).default(''),
  /** The plan's fingerprint no longer matches (BUILD.md changed): the plan is marked stale. */
  stale: z.boolean().default(false),
});
export type RunReplayFailedMsg = z.infer<typeof RunReplayFailedMsgSchema>;

// ------------------------------------------------------------------------------------------------------ API

export const RunSourceDtoSchema = z.object({
  repoId: z.uuid(),
  repoName: z.string(),
  branch: z.string(),
  commit: z.string().nullable(),
  /** Why it runs at that commit; absent (never null) when unknown. */
  reason: RunSourceReasonSchema.optional(),
});
export type RunSourceDto = z.infer<typeof RunSourceDtoSchema>;

export const RunEnvironmentDtoSchema = z.object({
  id: z.uuid(),
  projectId: z.uuid(),
  projectKey: z.string(),
  projectName: z.string(),
  workstationId: z.uuid(),
  workstationName: z.string(),
  purpose: RunPurposeSchema,
  cardId: z.uuid().nullable(),
  cardRef: z.string().nullable(),
  sources: z.array(RunSourceDtoSchema),
  /** The services asked for (empty: all). */
  services: z.array(z.string()),
  state: RunEnvStateSchema,
  servicesStatus: z.array(RunServiceStatusSchema),
  activity: z.string().nullable(),
  planVersion: z.number().int().nullable(),
  requestedBy: z.object({ id: z.uuid().nullable(), name: z.string().nullable() }),
  devopsRequestId: z.uuid().nullable(),
  createdAt: z.iso.datetime(),
  healthyAt: z.iso.datetime().nullable(),
  expiresAt: z.iso.datetime().nullable(),
  stoppedAt: z.iso.datetime().nullable(),
  stopReason: z.string().nullable(),
  lastError: z.string().nullable(),
  canStop: z.boolean(),
  canExtend: z.boolean(),
  /** Restart / Update & restart: a running environment, or a stopped manual one whose worktrees are still kept. */
  canRestart: z.boolean().default(false),
  /** The environment started from a saved plan (no model call) rather than through the DevOps engineer. */
  replayed: z.boolean().default(false),
  /**
   * Why a failed (or stopped-as-failed) environment failed: the DevOps engineer's report, else the last error the runner
   * saw. Null while nothing went wrong.
   */
  failureReason: z.string().nullable().default(null),
  /**
   * The DevOps engineer is blocked and asked the owner (the request waits for an answer on the desk): what it needs and
   * why. The environment stays in a visible "waiting for you" state meanwhile.
   */
  waiting: z.object({ action: z.string(), reason: z.string() }).nullable().default(null),
  /** "Try again" (same selection) and "Dismiss" are offered on a failed environment. */
  canRetry: z.boolean().default(false),
  canDismiss: z.boolean().default(false),
  /** Docker for this environment's steps and which switch is off; null when the runner did not say. */
  docker: RunDockerAccessSchema.nullable().default(null),
  /** A manual environment: started for a branch, as a try of the run steps, or a try kept running. */
  origin: z.enum(['branch', 'try', 'try_keep']).nullable().default(null),
  /** Why the server stopped it (a RunStopCause), null when the runner ended it on its own. */
  stopCause: z.string().nullable().default(null),
  /** The ports still held after the stop: shown as "Could not stop" with Stop again. */
  stopProblem: RunStopProblemSchema.nullable().default(null),
  /** A card test environment whose tester is working on it (never idle-stopped). */
  inUse: z.boolean().default(false),
  /** A manual environment stops after this many minutes without use. */
  idleMinutes: z.number().int().nullable().default(null),
  /** An open panel keeps this environment alive (POST /runs/:id/touch). */
  canTouch: z.boolean().default(false),
  /** The environment's own URLs (the web app and the API), from its allocated ports. */
  urls: z
    .object({ baseUrl: z.string().nullable(), apiUrl: z.string().nullable() })
    .default({ baseUrl: null, apiUrl: null }),
  /** Set while the environment waits in the queue for a fixed port. */
  queue: z
    .object({
      label: z.string(),
      envId: z.string().nullable(),
      ports: z.array(z.number().int()),
      since: z.string().nullable(),
    })
    .nullable()
    .default(null),
  /** While stopping: since when (the server's request or the runner's own stop). */
  stoppingSince: z.iso.datetime().nullable().default(null),
  /** While stopping: when the server sent run.stop a second time (null: not yet). */
  stopResentAt: z.iso.datetime().nullable().default(null),
  /** Failed because the runner never confirmed the stop (failureReason is RUN_STOP_TIMEOUT_REASON). */
  stopTimedOut: z.boolean().default(false),
});
export type RunEnvironmentDto = z.infer<typeof RunEnvironmentDtoSchema>;
export const RunEnvironmentsResponseSchema = z.object({ environments: z.array(RunEnvironmentDtoSchema) });
export const RunEnvironmentResponseSchema = z.object({ environment: RunEnvironmentDtoSchema });

export const RunsQuerySchema = z.object({
  projectId: z.uuid().optional(),
  cardId: z.uuid().optional(),
  workstationId: z.uuid().optional(),
  /** Only environments that still run (default true). */
  live: z.enum(['true', 'false']).optional(),
});

/** `POST /api/runs`: start a branch. Per repository a branch; absent: the card's branch / the working branch. */
export const StartRunRequestSchema = z.object({
  projectId: z.uuid(),
  workstationId: z.uuid().optional(),
  cardId: z.uuid().optional(),
  sources: z
    .array(z.object({ repoId: z.uuid(), branch: z.string().min(1).max(250) }))
    .max(20)
    .optional(),
  services: z.array(z.string()).max(20).optional(),
  note: z.string().max(2000).optional(),
});
export type StartRunRequest = z.infer<typeof StartRunRequestSchema>;

export const RestartRunRequestSchema = z.object({ update: z.boolean().optional() });
export type RestartRunRequest = z.infer<typeof RestartRunRequestSchema>;

export const ExtendRunRequestSchema = z.object({ hours: z.number().int().min(1).max(72).optional() });
export type ExtendRunRequest = z.infer<typeof ExtendRunRequestSchema>;

/** `PUT /api/projects/:id/run-settings`. */
export const SetRunSettingsRequestSchema = z.object({
  runInstructions: z.string().max(20000),
  repoInstructions: z.array(z.object({ repoId: z.uuid(), runInstructions: z.string().max(20000) })).max(50),
  settings: RunSettingsSchema,
});
export type SetRunSettingsRequest = z.infer<typeof SetRunSettingsRequestSchema>;

export const RunPlanDtoSchema = z.object({
  id: z.uuid(),
  workstationId: z.uuid(),
  workstationName: z.string(),
  version: z.number().int(),
  status: z.enum(['active', 'stale', 'superseded']),
  plan: RunPlanSchema,
  savedAt: z.iso.datetime(),
});
export type RunPlanDto = z.infer<typeof RunPlanDtoSchema>;

export const RunSettingsResponseSchema = z.object({
  runInstructions: z.string(),
  repos: z.array(z.object({ repoId: z.uuid(), name: z.string(), runInstructions: z.string() })),
  settings: RunSettingsSchema,
  /** The saved plans, one per workstation (read-only here: DevOps writes them). */
  plans: z.array(RunPlanDtoSchema),
});
export type RunSettingsResponse = z.infer<typeof RunSettingsResponseSchema>;
