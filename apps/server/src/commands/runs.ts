import { createHash, randomUUID } from 'node:crypto';
import {
  cardBranchName,
  DEFAULT_MAX_RUN_ENVIRONMENTS,
  DEFAULT_RUN_IDLE_MINUTES,
  DEFAULT_RUN_PORT_RANGE,
  DESK_SUBKIND,
  type DevopsRun,
  ENV_LIMIT_CODE,
  type ExtendRunRequest,
  envUrls,
  expandEnvId,
  isLiveRunState,
  isOrgManager,
  isSafeGitRef,
  planDockerParts,
  type RestartRunRequest,
  RUN_STOP_TIMEOUT_REASON,
  RUN_WORKTREE_KEEP_HOURS,
  RunDockerAccessSchema,
  RunDockerPartSchema,
  type RunEnvironmentDto,
  type RunnerToServerOf,
  type RunPlan,
  type RunPlanDto,
  RunPlanSchema,
  type RunReplayFailedMsg,
  type RunRestartPayload,
  type RunSettingsResponse,
  RunSettingsSchema,
  RunStartAnswerSchema,
  type RunStartPayload,
  type RunStatus,
  RunStatusSchema,
  type RunStopCause,
  RunStopCauseSchema,
  RunStopProblemSchema,
  runEndReasonFor,
  type SetRunSettingsRequest,
  type StartRunRequest,
  stopCauseText,
  streamId,
  validateRunPlan,
  validateRunSettings,
} from '@aom/shared';
import { orgRoleOf } from '../auth/org-context.ts';
import type { AuthSession } from '../auth/sessions.ts';
import { loadVisibleCard, loadVisibleProject, visibleProjectIds } from '../authz/scope.ts';
import type { Ctx } from '../context.ts';
import { exec, iso, one, type Queryable, type Row, rows } from '../db/sql.ts';
import { afterCommit, type Tx, withAppendTx } from '../db/tx.ts';
import { badRequest, conflict, forbidden, notFound } from '../errors.ts';
import type { AppendInput } from '../eventstore/types.ts';
import { enqueueRunnerCommand } from '../runner-gateway/commands-queue.ts';
import { workstationServesOrg } from '../simulation/fit.ts';
import { cardMessage, projectScope, runnerActor, SYSTEM_ACTOR, userActor } from './common.ts';
import { raiseOrCoalesce } from './desk-coalesce.ts';
import { createDevOpsRequestIn, threadMessage } from './devops.ts';
import { isRealConflict, rebaseConflictEvents, rebaseErrorText } from './rebase.ts';
import { applyEnvLimitRefusal, envWaitAcceptedIn } from './test-environments.ts';
import { deliver } from './workstation-setup.ts';

/**
 * Run a branch (backlog #58, docs/design/run-and-integration-tests.md). A start creates the environment row, asks the
 * runner to prepare the run worktrees (`run.start`) and files a DevOps `run` request: the DevOps engineer of that
 * workstation works out how to run the project and starts the services through `aom run`, so the runner, not the
 * Claude session, owns the processes. Process state comes back as `run.status`.
 */

/** A `requested` environment the runner never answered is given up after this long. */
const REQUESTED_TIMEOUT_MS = 10 * 60_000;
/** A replay the runner reported nothing about for this long is given up (the runner reports at every step). */
const REPLAY_TIMEOUT_MS = 30 * 60_000;
/** A finished DevOps `run` request whose environment is still not ready is given up after this grace period. */
const REQUEST_DONE_GRACE_MS = 30_000;

// -------------------------------------------------------------------------------------------- DTOs

const ENV_SQL = `SELECT e.*, p.key AS project_key, p.name AS project_name, w.name AS workstation_name, w.user_id AS ws_user_id,
       c.ref AS card_ref, c.claim_id AS card_claim_id, p.run_settings AS project_run_settings, u.display_name AS requested_by_name,
       (SELECT jsonb_object_agg(r.id::text, r.name) FROM project_repos r WHERE r.project_id = e.project_id) AS repo_names,
       COALESCE((SELECT 'runs:2' = ANY(c2.capabilities) FROM workstation_capabilities c2 WHERE c2.workstation_id = e.workstation_id), false) AS ws_replay,
       q.status AS req_status, q.approval AS req_approval, q.result_summary AS req_summary
  FROM run_environments e JOIN projects p ON p.id = e.project_id JOIN workstations w ON w.id = e.workstation_id
  LEFT JOIN cards c ON c.id = e.card_id LEFT JOIN users u ON u.id = e.requested_by
  LEFT JOIN devops_requests q ON q.id = e.devops_request_id`;

/** A failed environment stays on the board, the card and the Workstations page this long (or until it is dismissed). */
const FAILED_VISIBLE_MS = 14 * 24 * 3600_000;

/** The DevOps engineer asked the owner (`aom devops-approval`) and waits for the answer: what and why. */
function waitingOf(r: Row): { action: string; reason: string } | null {
  if (!isLiveRunState(r.state) || r.req_status !== 'needs_approval') return null;
  const ap = r.req_approval as { action?: string; reason?: string; resolution?: string | null } | null;
  if (!ap || ap.resolution) return null;
  return { action: String(ap.action ?? 'DevOps needs an answer'), reason: String(ap.reason ?? '') };
}

/** Why a failed environment failed: the DevOps engineer's report, else the last error the runner saw. */
function failureReasonOf(r: Row): string | null {
  if (r.state !== 'failed') return null;
  if (r.stop_timed_out_at) return RUN_STOP_TIMEOUT_REASON;
  const summary = typeof r.req_summary === 'string' ? r.req_summary.trim() : '';
  return summary || (r.last_error as string | null) || null;
}

/** Who may stop and extend an environment: its starter, the workstation's owner, and the organization's Owners and Admins. */
async function mayManage(db: Queryable, userId: string, r: Row): Promise<boolean> {
  if (r.requested_by === userId || r.ws_user_id === userId) return true;
  return isOrgManager({ orgRole: await orgRoleOf(db, userId, r.org_id) });
}

/** A stopped manual environment keeps its run worktrees (and can be revived) for this long. */
const KEEP_MS = RUN_WORKTREE_KEEP_HOURS * 3600_000;

/** Can this environment be restarted now: running and ready, or stopped, manual, with a plan and its worktrees still kept? */
function restartable(r: Row, now: Date): 'live' | 'revive' | null {
  if (!r.ws_replay) return null;
  if (['healthy', 'degraded'].includes(r.state)) return 'live';
  if (
    r.state === 'stopped' &&
    r.purpose === 'manual' &&
    r.plan_version !== null &&
    (['stopped', 'ttl'].includes(r.stop_reason ?? '') ||
      ['stopped_by_owner', 'idle', 'panel_closed'].includes(r.stop_cause ?? '')) &&
    r.stopped_at &&
    now.getTime() - new Date(r.stopped_at).getTime() < KEEP_MS
  )
    return 'revive';
  return null;
}

async function toDto(
  db: Queryable,
  userId: string,
  r: Row,
  now: Date = new Date(),
): Promise<RunEnvironmentDto> {
  const names = (r.repo_names ?? {}) as Record<string, string>;
  const manage = await mayManage(db, userId, r);
  const live = isLiveRunState(r.state);
  const stopProblem = r.stop_problem ? (RunStopProblemSchema.safeParse(r.stop_problem).data ?? null) : null;
  const manual = r.purpose === 'manual';
  return {
    id: r.id,
    projectId: r.project_id,
    projectKey: r.project_key,
    projectName: r.project_name,
    workstationId: r.workstation_id,
    workstationName: r.workstation_name,
    purpose: r.purpose,
    cardId: r.card_id ?? null,
    cardRef: r.card_ref ?? null,
    sources: ((r.sources ?? []) as Array<{ repoId: string; branch: string; commit?: string | null }>).map(
      (s) => ({
        repoId: s.repoId,
        repoName: names[s.repoId] ?? 'repository',
        branch: s.branch,
        commit: s.commit ?? null,
      }),
    ),
    services: r.services ?? [],
    state: r.state,
    servicesStatus: r.services_status ?? [],
    activity: r.activity ?? null,
    planVersion: r.plan_version ?? null,
    requestedBy: { id: r.requested_by ?? null, name: r.requested_by_name ?? null },
    devopsRequestId: r.devops_request_id ?? null,
    createdAt: iso(r.created_at) as string,
    healthyAt: iso(r.healthy_at),
    expiresAt: iso(r.expires_at),
    stoppedAt: iso(r.stopped_at),
    stopReason: r.stop_reason ?? null,
    lastError: r.last_error ?? null,
    canStop: ((live && r.state !== 'stopping') || (r.state === 'failed' && !!stopProblem)) && manage,
    canExtend: live && r.state !== 'stopping' && manage && r.expires_at !== null,
    canRestart: manage && restartable(r, now) !== null,
    replayed: r.replayed === true,
    failureReason: failureReasonOf(r),
    waiting: waitingOf(r),
    canRetry: manage && r.state === 'failed' && r.purpose === 'manual',
    canDismiss: manage && (r.state === 'failed' || r.state === 'stopped') && r.dismissed_at == null,
    docker: r.docker ? (RunDockerAccessSchema.safeParse(r.docker).data ?? null) : null,
    dockerUse: r.docker_use ? (RunDockerPartSchema.array().max(40).safeParse(r.docker_use).data ?? []) : [],
    dockerRefused: r.docker_refused ? (RunDockerPartSchema.safeParse(r.docker_refused).data ?? null) : null,
    origin: manual && ['branch', 'try', 'try_keep'].includes(r.origin) ? r.origin : null,
    stopCause: r.stop_cause ?? null,
    stopProblem,
    inUse: r.purpose === 'test' && live && r.verdict_at == null && r.card_claim_id != null,
    idleMinutes: manual ? RunSettingsSchema.parse(r.project_run_settings ?? {}).idleMinutes : null,
    canTouch: manual && live && r.state !== 'stopping' && manage,
    urls: envUrls(
      (
        (r.services_status ?? []) as Array<{ name: string; ports?: Array<{ name: string; port: number }> }>
      ).map((s) => ({ name: s.name, ports: s.ports ?? [] })),
    ),
    queue:
      r.state === 'queued' && r.waiting_for
        ? {
            label: String((r.waiting_for as { label?: string }).label ?? ''),
            envId: ((r.waiting_for as { envId?: string }).envId as string | undefined) ?? null,
            ports: ((r.waiting_for as { ports?: number[] }).ports ?? []) as number[],
            since: iso(r.queued_at),
          }
        : null,
    stoppingSince: r.state === 'stopping' ? iso(r.stopping_since ?? r.stop_requested_at) : null,
    stopResentAt: r.state === 'stopping' ? iso(r.stop_resent_at) : null,
    stopTimedOut: r.stop_timed_out_at != null,
  };
}

export async function listRuns(
  ctx: Ctx,
  userId: string,
  q: { projectId?: string; cardId?: string; workstationId?: string; live?: boolean },
): Promise<RunEnvironmentDto[]> {
  const visible = await visibleProjectIds(ctx.pool, userId);
  const list = await rows(
    ctx.pool,
    `${ENV_SQL} WHERE (e.project_id = ANY($1::uuid[]) OR w.user_id = $2)
        AND ($3::uuid IS NULL OR e.project_id = $3) AND ($4::uuid IS NULL OR e.card_id = $4)
        AND ($5::uuid IS NULL OR e.workstation_id = $5)
        AND ($6::boolean IS NOT TRUE OR e.state NOT IN ('stopped','failed')
             OR (e.state = 'failed' AND e.purpose = 'manual' AND e.dismissed_at IS NULL AND e.created_at > $7)
             OR (e.state = 'failed' AND e.stop_timed_out_at IS NOT NULL AND e.dismissed_at IS NULL AND e.created_at > $7))
      ORDER BY (e.state NOT IN ('stopped','failed')) DESC, e.created_at DESC, e.id LIMIT 100`,
    [
      visible,
      userId,
      q.projectId ?? null,
      q.cardId ?? null,
      q.workstationId ?? null,
      q.live ?? true,
      new Date(ctx.clock.now().getTime() - FAILED_VISIBLE_MS),
    ],
  );
  return Promise.all(list.map((r) => toDto(ctx.pool, userId, r, ctx.clock.now())));
}

async function loadEnv(db: Queryable, userId: string, id: string, forUpdate = false): Promise<Row> {
  const r = await one(db, `${ENV_SQL} WHERE e.id=$1${forUpdate ? ' FOR UPDATE OF e' : ''}`, [id]);
  if (!r) throw notFound('environment not found');
  const visible = new Set(await visibleProjectIds(db, userId));
  if (!visible.has(r.project_id) && r.ws_user_id !== userId) throw notFound('environment not found');
  return r;
}

export async function getRun(ctx: Ctx, userId: string, id: string): Promise<RunEnvironmentDto> {
  return toDto(ctx.pool, userId, await loadEnv(ctx.pool, userId, id), ctx.clock.now());
}

/**
 * "Dismiss": the owner has seen the failed (or stopped) environment; it leaves the board, the card and the Workstations
 * page. Idempotent; nothing runs any more.
 */
export async function dismissRun(
  ctx: Ctx,
  user: AuthSession['user'],
  id: string,
): Promise<RunEnvironmentDto> {
  await withAppendTx(ctx.pool, async (tx) => {
    const r = await loadEnv(tx, user.id, id, true);
    if (!(await mayManage(tx, user.id, r))) throw notFound('environment not found');
    if (!['failed', 'stopped'].includes(r.state))
      throw conflict('still_running', 'this environment still runs: stop it first');
    await exec(tx, 'UPDATE run_environments SET dismissed_at = COALESCE(dismissed_at, $2) WHERE id=$1', [
      id,
      ctx.clock.now(),
    ]);
  });
  ctx.services.browser.runChanged(id);
  return getRun(ctx, user.id, id);
}

/**
 * "Dismiss" for a group of tries: every id must be an ended environment the user may manage, else nothing is dismissed.
 * Only the ids sent are touched.
 */
export async function dismissRuns(
  ctx: Ctx,
  user: AuthSession['user'],
  ids: string[],
): Promise<{ ids: string[] }> {
  const unique = [...new Set(ids)];
  await withAppendTx(ctx.pool, async (tx) => {
    for (const id of unique) {
      const r = await loadEnv(tx, user.id, id, true);
      if (!(await mayManage(tx, user.id, r))) throw notFound('environment not found');
      if (!['failed', 'stopped'].includes(r.state))
        throw conflict('still_running', 'one of these environments still runs: stop it first');
    }
    await exec(
      tx,
      'UPDATE run_environments SET dismissed_at = COALESCE(dismissed_at, $2) WHERE id = ANY($1::uuid[])',
      [unique, ctx.clock.now()],
    );
  });
  for (const id of unique) ctx.services.browser.runChanged(id);
  return { ids: unique };
}

/**
 * "Try again": a failed manual environment is started anew with the same repositories, branches and services. The
 * failed one stays (undismissed): the lists show it among the earlier tries of the new one.
 */
export async function retryRun(ctx: Ctx, user: AuthSession['user'], id: string): Promise<RunEnvironmentDto> {
  const r = await loadEnv(ctx.pool, user.id, id);
  if (!(await mayManage(ctx.pool, user.id, r))) throw notFound('environment not found');
  if (r.state !== 'failed' || r.purpose !== 'manual')
    throw conflict('not_failed', 'only a failed environment can be tried again');
  const sources = (r.sources ?? []) as Array<{ repoId: string; branch: string }>;
  const fresh = await startRun(ctx, user, {
    projectId: r.project_id,
    workstationId: r.workstation_id,
    ...(r.card_id ? { cardId: r.card_id } : {}),
    sources: sources.map((s) => ({ repoId: s.repoId, branch: s.branch })),
    ...((r.services ?? []).length ? { services: r.services } : {}),
  });
  return fresh;
}

// ------------------------------------------------------------------------------------------- settings

export async function getRunSettings(
  ctx: Ctx,
  user: AuthSession['user'],
  projectId: string,
): Promise<RunSettingsResponse> {
  const p = await loadVisibleProject(ctx.pool, user.id, projectId);
  const repos = await rows(
    ctx.pool,
    'SELECT id, name, run_instructions FROM project_repos WHERE project_id=$1 AND removed_at IS NULL ORDER BY name, id',
    [projectId],
  );
  const plans = await rows(
    ctx.pool,
    `SELECT rp.*, w.name AS workstation_name FROM run_plans rp JOIN workstations w ON w.id = rp.workstation_id
      WHERE rp.project_id=$1 AND rp.status <> 'superseded' AND w.status='active' ORDER BY w.name`, // project-wide plans: run-plans.ts
    [projectId],
  );
  return {
    runInstructions: p.run_instructions ?? '',
    repos: repos.map((r) => ({ repoId: r.id, name: r.name, runInstructions: r.run_instructions ?? '' })),
    settings: RunSettingsSchema.parse(p.run_settings ?? {}),
    plans: plans.map(
      (r): RunPlanDto => ({
        id: r.id,
        workstationId: r.workstation_id,
        workstationName: r.workstation_name,
        version: r.version,
        status: r.status,
        plan: RunPlanSchema.parse(r.plan),
        savedAt: iso(r.created_at) as string,
      }),
    ),
  };
}

/** Run settings (Environments > Your app): same permission as the other Project settings (the project owner). */
export async function setRunSettings(
  ctx: Ctx,
  user: AuthSession['user'],
  projectId: string,
  req: SetRunSettingsRequest,
): Promise<void> {
  const problems = validateRunSettings(req.settings);
  if (problems.length) throw badRequest('invalid_run_settings', problems.join('; '));
  await withAppendTx(ctx.pool, async (tx) => {
    const p = await loadVisibleProject(tx, user.id, projectId);
    if (p.my_role !== 'owner') throw forbidden('only the project owner can do this');
    const repoIds = new Set(
      (
        await rows<{ id: string }>(
          tx,
          'SELECT id FROM project_repos WHERE project_id=$1 AND removed_at IS NULL',
          [projectId],
        )
      ).map((r) => r.id),
    );
    for (const s of req.settings.services)
      if (!repoIds.has(s.repoId))
        throw badRequest('unknown_repo', `service "${s.name}" names a repository that is not in the project`);
    for (const r of req.repoInstructions)
      if (!repoIds.has(r.repoId))
        throw badRequest('unknown_repo', 'run instructions name a repository that is not in the project');
    await ctx.store.append(
      [
        {
          streamId: streamId.project(projectId),
          event: {
            type: 'ProjectRunSettingsSet',
            payload: {
              projectId,
              runInstructions: req.runInstructions,
              repoInstructions: req.repoInstructions.filter((r) => r.runInstructions.trim() !== ''),
              settings: req.settings,
              by: user.id,
            },
          },
          actor: userActor(user.id),
          scope: projectScope(p.org_id, projectId),
        },
      ],
      { tx },
    );
    await staleCheck(ctx, tx, projectId);
  });
}

// ------------------------------------------------------------------------------------------ fingerprint

/**
 * The server's half of a plan's fingerprint: the run instructions (project and per repository) and the structured
 * fields. The runner's half is the hash of BUILD.md. A change to either makes the plan stale (design section 2.2).
 */
export async function settingsHashOf(db: Queryable, projectId: string): Promise<string> {
  const project = await one(db, 'SELECT run_instructions, run_settings FROM projects WHERE id=$1', [
    projectId,
  ]);
  const repos = await rows(
    db,
    'SELECT id, run_instructions FROM project_repos WHERE project_id=$1 ORDER BY id',
    [projectId],
  );
  return createHash('sha256')
    .update(
      JSON.stringify([
        project?.run_instructions ?? '',
        repos.map((x) => [x.id, x.run_instructions ?? '']),
        project?.run_settings ?? {},
      ]),
    )
    .digest('hex');
}

/** Does the plan cover this start: every repository it uses is among the chosen ones, and every wanted service is in it? */
function planCovers(plan: RunPlan, repoIds: string[], wanted: string[]): boolean {
  if (plan.services.length === 0) return false;
  const have = new Set(repoIds);
  if ([...plan.setup, ...plan.services].some((x) => !have.has(x.repoId))) return false;
  return wanted.every((w) => plan.services.some((s) => s.name.toLowerCase() === w.toLowerCase()));
}

/** Marks a plan stale (an event: `RunPlanMarkedStale`); the next start goes through the DevOps engineer. */
async function markPlanStale(ctx: Ctx, tx: Tx, plan: Row, reason: 'settings' | 'build_doc'): Promise<void> {
  if (plan.status !== 'active') return;
  // The owner's word wins: a plan the owner saved (or confirmed from a scan) never goes stale by itself, only a failed start flags it.
  if (plan.source && plan.source !== 'devops') return;
  await ctx.store.append(
    [
      {
        streamId: streamId.project(plan.project_id),
        event: {
          type: 'RunPlanMarkedStale',
          payload: {
            planId: plan.id,
            projectId: plan.project_id,
            workstationId: plan.workstation_id,
            reason,
          },
        },
        actor: SYSTEM_ACTOR,
        scope: projectScope(plan.org_id, plan.project_id),
      },
    ],
    { tx },
  );
}

/** After the settings changed: every active plan whose settings half no longer matches is stale. */
async function staleCheck(ctx: Ctx, tx: Tx, projectId: string): Promise<void> {
  const hash = await settingsHashOf(tx, projectId);
  const plans = await rows(tx, `SELECT * FROM run_plans WHERE project_id=$1 AND status='active'`, [
    projectId,
  ]);
  for (const pl of plans)
    if (pl.settings_hash !== null && pl.settings_hash !== hash) await markPlanStale(ctx, tx, pl, 'settings');
}

// ------------------------------------------------------------------------------------------ start

export const branchKey = (sources: Array<{ repoId: string; branch: string }>): string =>
  createHash('sha1')
    .update(
      sources
        .map((s) => `${s.repoId}:${s.branch}`)
        .sort()
        .join('|'),
    )
    .digest('hex');

export async function capsOf(db: Queryable, workstationId: string) {
  const c = await one(
    db,
    'SELECT capabilities, max_run_environments, env_full_at FROM workstation_capabilities WHERE workstation_id=$1',
    [workstationId],
  );
  return {
    runs: ((c?.capabilities ?? []) as string[]).includes('runs:1'),
    /** `runs:2`: plan replay, Restart and the service sandbox. */
    replay: ((c?.capabilities ?? []) as string[]).includes('runs:2'),
    /** `runs:3`: test environments for cards (rebase of the card branch, forwarders, suites). */
    testEnv: ((c?.capabilities ?? []) as string[]).includes('runs:3'),
    max: (c?.max_run_environments as number | null) ?? DEFAULT_MAX_RUN_ENVIRONMENTS,
    /** When the runner last refused a start because it was full (`env_limit`); absent: it never did. */
    envFullAt: (c?.env_full_at as Date | null) ?? null,
  };
}

/**
 * The saved plan the runner may replay for these repositories and services (no model call), or nothing: no runner
 * support, no plan, a stale one (marked here when the settings changed), or a plan that does not cover what is asked.
 */
export async function findReplay(
  ctx: Ctx,
  tx: Tx,
  projectId: string,
  workstationId: string,
  runnerReplays: boolean,
  repoIds: string[],
  services: string[],
): Promise<{ replay?: NonNullable<RunStartPayload['replay']>; planRow?: Row; consentNeeded?: Row }> {
  if (!runnerReplays) return {};
  const owner = await one<{ user_id: string }>(tx, 'SELECT user_id FROM workstations WHERE id=$1', [
    workstationId,
  ]);
  let consentNeeded: Row | undefined;
  // The workstation's own plan first, then the project-wide one (owner or scan), as design section 7.2 says.
  const candidates = await rows(
    tx,
    `SELECT * FROM run_plans WHERE project_id=$1 AND status='active' AND (workstation_id=$2 OR workstation_id IS NULL)
      ORDER BY (workstation_id IS NULL)`,
    [projectId, workstationId],
  );
  for (const planRow of candidates) {
    const fromOwner = planRow.source !== 'devops';
    if (!fromOwner) {
      if (planRow.settings_hash === null || planRow.build_hash === null) continue;
      if (planRow.settings_hash !== (await settingsHashOf(tx, projectId))) {
        await markPlanStale(ctx, tx, planRow, 'settings');
        continue;
      }
    }
    const plan = RunPlanSchema.safeParse(planRow.plan);
    if (!plan.success || !planCovers(plan.data, repoIds, services)) continue;
    // A project-wide plan written by someone else runs on this computer only after its owner allowed this version.
    if (planRow.workstation_id === null && fromOwner && planRow.saved_by !== owner?.user_id) {
      const ok = await one(
        tx,
        'SELECT 1 AS x FROM run_plan_consents WHERE plan_id=$1 AND workstation_id=$2',
        [planRow.id, workstationId],
      );
      if (!ok) {
        consentNeeded ??= planRow;
        continue;
      }
    }
    return {
      planRow,
      replay: {
        planId: planRow.id,
        version: planRow.version,
        plan: plan.data,
        // null: do not compare with BUILD.md (an owner's plan is not made from it)
        buildHash: fromOwner ? null : planRow.build_hash,
      },
    };
  }
  return consentNeeded ? { consentNeeded } : {};
}

/** Starts a branch on a workstation: the environment row, `run.start` for the runner and a DevOps `run` request. */
/**
 * The body of `startRun`, in the caller's transaction and with the environment id chosen by the caller (the bootstrap
 * job's test copy step). The caller delivers to `wsId` after the commit.
 */
export async function startRunIn(
  ctx: Ctx,
  tx: Tx,
  user: AuthSession['user'],
  req: StartRunRequest,
  opts: {
    testPlan?: RunPlan;
    keep?: boolean;
  },
  envId: string,
): Promise<{ wsId: string; swept: string[] }> {
  const now = ctx.clock.now();
  const project = await loadVisibleProject(tx, user.id, req.projectId);
  if (project.status === 'archived') throw conflict('project_archived', 'this project is archived');
  const card = req.cardId ? (await loadVisibleCard(tx, user.id, req.cardId)).card : undefined;
  if (card && card.project_id !== project.id) throw notFound('card not found');

  // The workstation: named, else the card's own, else the user's only connected one that holds the repositories.
  let wsId = req.workstationId ?? (card?.home_workstation_id as string | undefined);
  if (!wsId) {
    const mine = await rows<{ id: string }>(
      tx,
      `SELECT w.id FROM workstations w WHERE w.user_id=$1 AND w.status='active' ORDER BY w.connected DESC, w.paired_at`,
      [user.id],
    );
    wsId = mine[0]?.id;
  }
  if (!wsId) throw conflict('no_workstation', 'you have no computer to run it on');
  const ws = await one(
    tx,
    `SELECT id, user_id, name, connected FROM workstations WHERE id=$1 AND status='active'`,
    [wsId],
  );
  if (!ws) throw notFound('computer not found');
  const manager = isOrgManager({ orgRole: await orgRoleOf(tx, user.id, project.org_id) });
  if (ws.user_id !== user.id && !manager) throw notFound('computer not found');
  // R9 (audit F4): a branch runs only on a workstation whose user switched this organization on ("Works for").
  if (!(await workstationServesOrg(tx, ws.id, project.org_id)))
    throw conflict(
      'workstation_not_serving',
      `${ws.name} does not work for this organization: its owner switches it on under Works for on the Computers page`,
    );
  const caps = await capsOf(tx, ws.id);
  if (!caps.runs)
    throw conflict(
      'runs_not_supported',
      `the Guildwise app on ${ws.name} is too old to run a branch: update it on that computer`,
    );
  if (!ws.connected) throw conflict('workstation_offline', `${ws.name} is offline`);
  // Environments of this project on that workstation that are past their purpose or idle timeout go first.
  const swept = await sweepPastPurposeIn(ctx, tx, { workstationId: ws.id, projectId: project.id });

  // Repositories: the project's, cloned on this workstation.
  const repos = await rows(
    tx,
    `SELECT pr.id, pr.name, pr.remote_url_normalized, pr.working_branch, pr.project_path
       FROM project_repos pr JOIN workstation_repos wr ON wr.project_repo_id = pr.id AND wr.workstation_id = $2
      WHERE pr.project_id=$1 AND pr.removed_at IS NULL ORDER BY pr.name, pr.id`,
    [project.id, ws.id],
  );
  const wcard = card?.worktree_card_id
    ? ((await one(tx, 'SELECT branch_name, ref, title, fields FROM cards WHERE id=$1', [
        card.worktree_card_id,
      ])) ?? card)
    : card;
  const cardBranch = wcard
    ? (wcard.branch_name ?? cardBranchName(project.branch_prefix ?? '', wcard as never).name)
    : null;
  const wanted = new Map((req.sources ?? []).map((s) => [s.repoId, s.branch]));
  for (const id of wanted.keys())
    if (!repos.some((r) => r.id === id))
      throw conflict(
        'repo_not_cloned',
        'a chosen repository is not part of the project or not cloned on this computer',
      );
  const sources = repos.map((r) => {
    const branch =
      wanted.get(r.id) ??
      (card && card.repo_id === r.id && cardBranch ? cardBranch : null) ??
      r.working_branch ??
      project.working_branch;
    return { repo: r, branch: branch as string };
  });
  // With explicit sources only those repositories run; otherwise every cloned repository does.
  const chosen = wanted.size ? sources.filter((s) => wanted.has(s.repo.id)) : sources;
  if (card && card.repo_id && !chosen.some((s) => s.repo.id === card.repo_id))
    throw conflict('repo_not_cloned', 'the card repository is not cloned on this computer');
  if (chosen.length === 0)
    throw conflict('repo_not_cloned', 'no repository of this project is cloned on this computer');
  for (const s of chosen)
    if (!isSafeGitRef(s.branch))
      throw badRequest('invalid_branch', `"${s.branch}" is not a valid branch name`);

  const key = branchKey(chosen.map((s) => ({ repoId: s.repo.id, branch: s.branch })));
  const same = await one(
    tx,
    `SELECT id, state FROM run_environments WHERE workstation_id=$1 AND project_id=$2 AND branch_key=$3
        AND purpose='manual' AND state NOT IN ('stopped','failed') AND stop_requested_at IS NULL`,
    [ws.id, project.id, key],
  );
  if (same)
    throw conflict('already_running', 'this branch is already running on that computer', {
      envId: same.id,
    });
  const live = await rows(
    tx,
    `SELECT e.id, p.key AS project_key, e.sources FROM run_environments e JOIN projects p ON p.id = e.project_id
      WHERE e.workstation_id=$1 AND e.state NOT IN ('stopped','failed') AND e.stop_requested_at IS NULL
      ORDER BY e.created_at`,
    [ws.id],
  );
  if (live.length >= caps.max)
    throw conflict(
      'run_cap',
      `${ws.name} already runs ${live.length} environment${live.length === 1 ? '' : 's'} (the limit is ${caps.max}): stop one first`,
      { running: live.map((l) => ({ id: l.id, projectKey: l.project_key })) },
    );

  const settings = RunSettingsSchema.parse(project.run_settings ?? {});
  // Until it is ready the longest run applies (a DevOps engineer may take a while); from healthy on it stops after the
  // idle timeout, and an open panel moves that (touch), at most to the longest run.
  const expiresAt = new Date(now.getTime() + settings.ttlHours * 3600_000);
  const origin = opts.testPlan ? (opts.keep ? 'try_keep' : 'try') : 'branch';
  const sourcesJson = chosen.map((s) => ({ repoId: s.repo.id, branch: s.branch, commit: null }));
  const summary = `Run ${chosen.map((s) => `${s.repo.name}@${s.branch}`).join(', ')} of ${project.name}${card ? ` (card ${card.ref})` : ''}`;

  // A current saved plan is replayed by the runner with no model call; anything else goes through the DevOps engineer.
  if (opts.testPlan && !caps.replay)
    throw conflict(
      'runs_not_supported',
      `the Guildwise app on ${ws.name} is too old to test steps: update it on that computer`,
    );
  const found = opts.testPlan
    ? {
        replay: {
          planId: randomUUID(),
          version: 1,
          plan: opts.testPlan,
          buildHash: null,
        } as NonNullable<RunStartPayload['replay']>,
        planRow: undefined,
        consentNeeded: undefined,
      }
    : await findReplay(
        ctx,
        tx,
        project.id,
        ws.id,
        caps.replay,
        chosen.map((c) => c.repo.id),
        req.services ?? [],
      );
  if (found.consentNeeded && !found.replay)
    throw conflict(
      'plan_needs_consent',
      `The run steps (version ${found.consentNeeded.version}) were written by someone else. The owner of ${ws.name} has to allow them on that computer first.`,
      { planId: found.consentNeeded.id, workstationId: ws.id },
    );
  const replayPlanRow = found.planRow;
  // every environment gets its own names (compose project, ...)
  const replay = found.replay ? { ...found.replay, plan: expandEnvId(found.replay.plan, envId) } : undefined;
  await exec(
    tx,
    `INSERT INTO run_environments (id, org_id, project_id, workstation_id, purpose, card_id, sources, services, state,
        requested_by, branch_key, created_at, updated_at, expires_at, replayed, plan_id, plan_version, origin, touched_at, started_at,
        docker_use)
     VALUES ($1,$2,$3,$4,'manual',$5,$6::jsonb,$7::text[],'requested',$8,$9,$10,$10,$11,$12,$13,$14,$15,$10,$10,$16::jsonb)`,
    [
      envId,
      project.org_id,
      project.id,
      ws.id,
      card?.id ?? null,
      JSON.stringify(sourcesJson),
      req.services ?? [],
      user.id,
      key,
      now,
      expiresAt,
      !!replay,
      replayPlanRow?.id ?? null,
      replayPlanRow?.version ?? null,
      origin,
      replay ? JSON.stringify(planDockerParts(replay.plan)) : null,
    ],
  );
  let requestId: string | null = null;
  if (!replay) {
    requestId = (
      await createDevOpsRequestIn(ctx, tx, {
        workstationId: ws.id,
        orgId: project.org_id,
        summary: req.note ? `${summary}\n\n${req.note}` : summary,
        requestedBy: { kind: 'user', id: user.id, name: user.displayName },
        ...(card ? { cardId: card.id } : {}),
        origin: card ? 'card' : 'workstation',
        context: {
          projectId: project.id,
          workstationId: ws.id,
          ...(card ? { cardId: card.id } : {}),
          requestKind: 'run',
          envId,
        },
      })
    ).requestId;
    await exec(tx, 'UPDATE run_environments SET devops_request_id=$2 WHERE id=$1', [envId, requestId]);
  }
  await ctx.store.append(
    [
      {
        streamId: streamId.run(envId),
        event: {
          type: 'RunEnvironmentRequested',
          payload: {
            envId,
            projectId: project.id,
            workstationId: ws.id,
            purpose: 'manual',
            ...(card ? { cardId: card.id } : {}),
            sources: sourcesJson,
            services: req.services ?? [],
            requestedBy: user.id,
            requestId,
            expiresAt: expiresAt.toISOString(),
          },
        },
        actor: userActor(user.id),
        scope: projectScope(project.org_id, project.id),
      },
    ],
    { tx },
  );
  const payload: RunStartPayload = {
    envId,
    projectId: project.id,
    projectKey: project.key,
    projectName: project.name,
    purpose: 'manual',
    requestId,
    sources: chosen.map((s) => ({
      repoId: s.repo.id,
      name: s.repo.name,
      remoteUrlNormalized: s.repo.remote_url_normalized,
      branch: s.branch,
      ...(s.repo.project_path ? { projectPath: s.repo.project_path } : {}),
    })),
    services: req.services ?? [],
    portRange: { ...DEFAULT_RUN_PORT_RANGE },
    ttlAt: expiresAt.toISOString(),
    allowDocker: settings.allowDocker,
    ...(settings.buildGuides.length ? { buildGuides: settings.buildGuides } : {}),
    ...(replay ? { replay } : {}),
  };
  await enqueueRunnerCommand(tx, ws.id, 'run.start', payload);
  return { wsId: ws.id, swept };
}

export async function startRun(
  ctx: Ctx,
  user: AuthSession['user'],
  req: StartRunRequest,
  opts: {
    /** "Test these steps": replay this (maybe unsaved) plan instead of the saved one; a failure is reported, never repaired by DevOps. */
    testPlan?: RunPlan;
    /** A try that keeps running after its verdict (so it can be opened). */
    keep?: boolean;
  } = {},
): Promise<RunEnvironmentDto> {
  const envId = randomUUID();
  const result = await withAppendTx(ctx.pool, (tx) => startRunIn(ctx, tx, user, req, opts, envId));
  deliver(ctx, [result.wsId]);
  for (const id of result.swept) ctx.services.browser.runChanged(id);
  ctx.services.dispatcher.trigger();
  return getRun(ctx, user.id, envId);
}

// ----------------------------------------------------------------------------------- stop and extend

/**
 * Records the stop request and tells the runner. `by` null: the server itself (TTL, a finished request). `cause` is kept
 * on the row (the first cause wins) and mapped to one of the runner's end reasons for `run.stop`. Idempotent: an
 * environment that is already being stopped is left alone, unless it could not free its ports (then the stop is sent
 * again: "Stop again"). Returns whether a stop was sent.
 */
export async function requestStopIn(
  ctx: Ctx,
  tx: Tx,
  r: Row,
  by: string | null,
  cause: RunStopCause,
): Promise<boolean> {
  const now = ctx.clock.now();
  const upd = await one(
    tx,
    `UPDATE run_environments SET state = CASE WHEN state IN ('stopped','failed') THEN state ELSE 'stopping' END,
            stop_requested_at=$2, updated_at=$2, stop_cause = COALESCE(stop_cause, $3::text),
            stopping_since = CASE WHEN state IN ('stopped','failed') THEN stopping_since
                                  WHEN state = 'stopping' THEN COALESCE(stopping_since, $2) ELSE $2 END,
            stop_resent_at = CASE WHEN state IN ('stopped','failed','stopping') THEN stop_resent_at ELSE NULL END
      WHERE id=$1 AND (stop_requested_at IS NULL OR (state = 'failed' AND stop_problem IS NOT NULL))
      RETURNING id`,
    [r.id, now, cause],
  );
  if (!upd) return false;
  await ctx.store.append(
    [
      {
        streamId: streamId.run(r.id),
        event: { type: 'RunEnvironmentStopRequested', payload: { envId: r.id, by, cause } },
        actor: by ? userActor(by) : SYSTEM_ACTOR,
        scope: projectScope(r.org_id, r.project_id),
      },
    ],
    { tx },
  );
  await enqueueRunnerCommand(tx, r.workstation_id, 'run.stop', {
    envId: r.id,
    reason: runEndReasonFor(cause),
  });
  // A DevOps request that has not started yet has nothing left to do.
  if (r.devops_request_id) {
    const req = await one(tx, 'SELECT status, thread_id, org_id FROM devops_requests WHERE id=$1', [
      r.devops_request_id,
    ]);
    if (req?.status === 'queued')
      await ctx.store.append(
        [
          {
            streamId: streamId.thread(r.devops_request_id),
            event: {
              type: 'DevOpsRequestCompleted',
              payload: {
                requestId: r.devops_request_id,
                status: 'failed',
                summary: 'The environment was stopped before the DevOps engineer started.',
              },
            },
            actor: SYSTEM_ACTOR,
            scope: { orgId: req.org_id, projectId: null, audience: 'org' },
          },
        ],
        { tx },
      );
  }
  return true;
}

export async function stopRun(ctx: Ctx, user: AuthSession['user'], id: string): Promise<RunEnvironmentDto> {
  const wsId = await withAppendTx(ctx.pool, async (tx) => {
    const r = await loadEnv(tx, user.id, id, true);
    if (!(await mayManage(tx, user.id, r)))
      throw forbidden(
        'only the person who started it, the owner of the computer or an organization Owner or Admin can stop it',
      );
    const stopAgain = r.state === 'failed' && r.stop_problem != null;
    if (!stopAgain && (!isLiveRunState(r.state) || r.state === 'stopping')) return null;
    if (!(await requestStopIn(ctx, tx, r, user.id, 'stopped_by_owner'))) return null;
    return r.workstation_id as string;
  });
  if (wsId) deliver(ctx, [wsId]);
  ctx.services.browser.runChanged(id);
  return getRun(ctx, user.id, id);
}

/** Extend: moves the expiry `hours` (default: the project's TTL) past the later of now and the current expiry. */
export async function extendRun(
  ctx: Ctx,
  user: AuthSession['user'],
  id: string,
  req: ExtendRunRequest,
): Promise<RunEnvironmentDto> {
  const now = ctx.clock.now();
  const wsId = await withAppendTx(ctx.pool, async (tx) => {
    const r = await loadEnv(tx, user.id, id, true);
    if (!(await mayManage(tx, user.id, r))) throw forbidden('you cannot extend this environment');
    if (!isLiveRunState(r.state) || r.state === 'stopping')
      throw conflict('not_running', 'this environment is not running');
    if (!r.expires_at) throw conflict('no_expiry', 'this environment does not expire');
    const project = await one(tx, 'SELECT run_settings FROM projects WHERE id=$1', [r.project_id]);
    const hours = req.hours ?? RunSettingsSchema.parse(project?.run_settings ?? {}).ttlHours;
    const from = Math.max(now.getTime(), new Date(r.expires_at).getTime());
    const next = new Date(from + hours * 3600_000);
    await exec(tx, 'UPDATE run_environments SET expires_at=$2, updated_at=$3 WHERE id=$1', [r.id, next, now]);
    await enqueueRunnerCommand(tx, r.workstation_id, 'run.extend', {
      envId: r.id,
      ttlAt: next.toISOString(),
    });
    return r.workstation_id as string;
  });
  deliver(ctx, [wsId]);
  ctx.services.browser.runChanged(id);
  return getRun(ctx, user.id, id);
}

/**
 * Restart (same commit) or Update & restart (fast-forward the run worktrees to the branch head) of a running
 * environment, or of a stopped manual one whose worktrees the runner still keeps (a day). The runner may refuse (no plan,
 * a rewritten branch, the worktrees gone): its answer lands in `last_error`.
 */
export async function restartRun(
  ctx: Ctx,
  user: AuthSession['user'],
  id: string,
  req: RestartRunRequest,
): Promise<RunEnvironmentDto> {
  const now = ctx.clock.now();
  const wsId = await withAppendTx(ctx.pool, async (tx) => {
    const r = await loadEnv(tx, user.id, id, true);
    if (!(await mayManage(tx, user.id, r))) throw forbidden('you cannot restart this environment');
    if (!r.ws_replay)
      throw conflict(
        'runs_not_supported',
        'the Guildwise app on that computer is too old to restart: update it on that computer',
      );
    const how = restartable(r, now);
    if (!how)
      throw conflict(
        'not_restartable',
        r.state === 'stopped'
          ? 'this environment can no longer be restarted (its worktrees are kept for a day after a stop): start the branch again'
          : 'only a running environment can be restarted',
      );
    const ws = await one(tx, 'SELECT connected, name FROM workstations WHERE id=$1', [r.workstation_id]);
    // R9 / release-readiness O1: no restart or revive on a workstation that no longer works for the organization.
    if (!(await workstationServesOrg(tx, r.workstation_id, r.org_id)))
      throw conflict(
        'workstation_not_serving',
        `${ws?.name ?? 'that computer'} does not work for this organization: its owner switches it on under Works for on the Computers page`,
      );
    if (!ws?.connected) throw conflict('workstation_offline', `${ws?.name ?? 'the workstation'} is offline`);
    if (how === 'revive') {
      const other = await one(
        tx,
        `SELECT id FROM run_environments WHERE workstation_id=$1 AND project_id=$2 AND branch_key=$3
            AND purpose='manual' AND state NOT IN ('stopped','failed') AND stop_requested_at IS NULL AND id <> $4`,
        [r.workstation_id, r.project_id, r.branch_key, r.id],
      );
      if (other)
        throw conflict('already_running', 'this branch is already running on that computer', {
          envId: other.id,
        });
      const caps = await capsOf(tx, r.workstation_id);
      const live = await one(
        tx,
        `SELECT count(*)::int AS n FROM run_environments
          WHERE workstation_id=$1 AND state NOT IN ('stopped','failed') AND stop_requested_at IS NULL`,
        [r.workstation_id],
      );
      if (Number(live?.n ?? 0) >= caps.max)
        throw conflict('run_cap', `that computer already runs ${live?.n} environments: stop one first`);
    }
    const project = await one(tx, 'SELECT run_settings FROM projects WHERE id=$1', [r.project_id]);
    const rs = RunSettingsSchema.parse(project?.run_settings ?? {});
    // The idle deadline of a manual environment starts again when it is healthy (applyRunStatus).
    const expiresAt = new Date(now.getTime() + rs.ttlHours * 3600_000);
    await exec(
      tx,
      `UPDATE run_environments SET state='starting', activity=$2, expires_at=$3, healthy_at=NULL, stop_requested_at=NULL,
              stop_cause=NULL, stop_problem=NULL, stopping_since=NULL, stop_resent_at=NULL, stop_timed_out_at=NULL,
              touched_at=$4, started_at=$4,
              devops_request_id=NULL, replayed=true, updated_at=$4 WHERE id=$1`,
      [r.id, req.update ? 'updating and restarting' : 'restarting', expiresAt, now],
    );
    await ctx.store.append(
      [
        {
          streamId: streamId.run(r.id),
          event: {
            type: 'RunEnvironmentRestarted',
            payload: { envId: r.id, by: user.id, update: !!req.update, revived: how === 'revive' },
          },
          actor: userActor(user.id),
          scope: projectScope(r.org_id, r.project_id),
        },
      ],
      { tx },
    );
    const payload: RunRestartPayload = {
      envId: r.id,
      update: !!req.update,
      ttlAt: expiresAt.toISOString(),
      revive: how === 'revive',
    };
    await enqueueRunnerCommand(tx, r.workstation_id, 'run.restart', payload);
    return r.workstation_id as string;
  });
  deliver(ctx, [wsId]);
  ctx.services.browser.runChanged(id);
  return getRun(ctx, user.id, id);
}

/** `command.result` of `run.restart`: a refusal puts the environment back as it was and says why. */
export async function applyRunRestartResult(
  ctx: Ctx,
  workstationId: string,
  payload: Record<string, any>,
  ok: boolean,
  result: unknown,
  error: string | undefined,
): Promise<void> {
  const res = (result ?? {}) as { ok?: boolean; error?: string };
  if (ok && res.ok !== false) return;
  const reason = (res.error ?? error ?? 'the Guildwise app could not restart the environment').slice(0, 2000);
  const now = ctx.clock.now();
  await withAppendTx(ctx.pool, async (tx) => {
    const r = await one(tx, 'SELECT * FROM run_environments WHERE id=$1 AND workstation_id=$2 FOR UPDATE', [
      String(payload.envId),
      workstationId,
    ]);
    if (!r) return;
    // A revived environment goes back to stopped; a running one was never touched by the runner (it keeps its state
    // until its next report), so only the reason is recorded.
    await exec(
      tx,
      `UPDATE run_environments SET last_error=$2, updated_at=$3,
              state = CASE WHEN $4::boolean AND state = 'starting' THEN 'stopped' ELSE state END
        WHERE id=$1`,
      [r.id, reason, now, payload.revive === true],
    );
  });
  ctx.services.browser.runChanged(String(payload.envId));
}

/**
 * `run.replay.failed`: the saved plan did not bring the environment up (or BUILD.md changed). The plan is marked stale
 * when its fingerprint no longer matches; a DevOps `run` request is filed to repair it, with the failure log tail.
 */
export async function applyRunReplayFailed(
  ctx: Ctx,
  tx: Tx,
  workstationId: string,
  msg: RunReplayFailedMsg,
): Promise<void> {
  const r = await one(tx, `${ENV_SQL} WHERE e.id=$1 AND e.workstation_id=$2 FOR UPDATE OF e`, [
    msg.envId,
    workstationId,
  ]);
  if (!r || !isLiveRunState(r.state) || r.state === 'stopping' || r.stop_requested_at) return;
  // "Test these steps" replayed a plan nobody saved yet: say what failed, never file a DevOps repair for it.
  if (r.replayed && !r.plan_id) {
    const reason = `${msg.reason}${msg.logTail ? `\n\nLast output:\n${msg.logTail}` : ''}`.slice(0, 4000);
    const now = ctx.clock.now();
    await exec(
      tx,
      `UPDATE run_environments SET state='failed', last_error=$2, activity=$3, updated_at=$4, stopped_at=$4, stop_reason='failed' WHERE id=$1`,
      [r.id, reason, 'the steps did not start the app', now],
    );
    await ctx.store.append(
      [
        {
          streamId: streamId.run(r.id),
          event: {
            type: 'RunEnvironmentEnded',
            payload: { envId: r.id, reason: 'failed', detail: msg.reason.slice(0, 4000) },
          },
          actor: runnerActor(workstationId),
          scope: projectScope(r.org_id, r.project_id),
        },
      ],
      { tx },
    );
    // whatever the runner started before the replay failed must not keep running
    await enqueueRunnerCommand(tx, workstationId, 'run.stop', { envId: r.id, reason: 'failed' });
    return;
  }
  if (r.plan_id) {
    const plan = await one(tx, 'SELECT * FROM run_plans WHERE id=$1', [r.plan_id]);
    if (plan && msg.stale) await markPlanStale(ctx, tx, plan, 'build_doc');
    // An owner or scan plan stays in force; the failure is flagged on it and DevOps repairs it for this workstation.
    if (plan && plan.status === 'active' && plan.source !== 'devops')
      await ctx.store.append(
        [
          {
            streamId: streamId.project(plan.project_id),
            event: {
              type: 'RunPlanFailureNoted',
              payload: { planId: plan.id, projectId: plan.project_id, reason: msg.reason.slice(0, 4000) },
            },
            actor: runnerActor(workstationId),
            scope: projectScope(plan.org_id, plan.project_id),
          },
        ],
        { tx },
      );
  }
  // One DevOps request at a time: a repair already queued or running for this environment is enough.
  if (r.devops_request_id) {
    const open = await one(
      tx,
      `SELECT 1 AS x FROM devops_requests WHERE id=$1 AND status IN ('queued','running','needs_approval')`,
      [r.devops_request_id],
    );
    if (open) return;
  }
  const sources = (r.sources ?? []) as Array<{ repoId: string; branch: string }>;
  const names = (r.repo_names ?? {}) as Record<string, string>;
  const summary = `Run ${sources.map((s) => `${names[s.repoId] ?? 'repository'}@${s.branch}`).join(', ')} of ${r.project_name}${r.card_ref ? ` (card ${r.card_ref})` : ''}. The saved run plan failed (see the replay failure under the run request): repair it.`;
  // 1.10.0 (R18-T): the failure text holds the program's own output, so it never goes into the summary (shown as the
  // requester's words); it travels as `replayFailure`, which the prompt fences.
  const requester = r.requested_by
    ? {
        kind: 'user' as const,
        id: r.requested_by as string,
        name: (r.requested_by_name as string) ?? 'a user',
      }
    : { kind: 'system' as const, id: null };
  const { requestId } = await createDevOpsRequestIn(ctx, tx, {
    workstationId,
    orgId: r.org_id,
    summary,
    requestedBy: requester,
    ...(r.card_id ? { cardId: r.card_id } : {}),
    origin: r.card_id ? 'card' : 'workstation',
    context: {
      projectId: r.project_id,
      workstationId,
      ...(r.card_id ? { cardId: r.card_id } : {}),
      requestKind: 'run',
      envId: r.id,
      replayFailure: `${msg.reason}${msg.logTail ? `\n\nLast output:\n${msg.logTail}` : ''}`.slice(0, 12000),
    },
  });
  await exec(
    tx,
    `UPDATE run_environments SET devops_request_id=$2, state='starting', activity=$3, last_error=$4, updated_at=$5 WHERE id=$1`,
    [
      r.id,
      requestId,
      'the saved plan failed: waiting for the DevOps engineer',
      msg.reason.slice(0, 2000),
      ctx.clock.now(),
    ],
  );
}

// ------------------------------------------------------------------------------- runner reports

/** The branch a card's rebase targets: its repository's working branch, else the project's. */
async function workingBranchOf(tx: Tx, card: Row): Promise<string> {
  const repo = card.repo_id
    ? await one(tx, 'SELECT working_branch FROM project_repos WHERE id=$1', [card.repo_id])
    : undefined;
  const proj = await one(tx, 'SELECT working_branch FROM projects WHERE id=$1', [card.project_id]);
  return (repo?.working_branch ?? proj?.working_branch ?? '') as string;
}

/** `run.status` from the runner: the state of an environment of this workstation. */
export async function applyRunStatus(ctx: Ctx, workstationId: string, raw: RunStatus): Promise<void> {
  const parsed = RunStatusSchema.safeParse(raw);
  if (!parsed.success) return;
  const msg = parsed.data;
  const now = ctx.clock.now();
  const changed = await withAppendTx(ctx.pool, async (tx) => {
    const r = await one(tx, `${ENV_SQL} WHERE e.id=$1 AND e.workstation_id=$2 FOR UPDATE OF e`, [
      msg.envId,
      workstationId,
    ]);
    if (!r) return false;
    if (r.state === 'failed' && r.stop_problem) {
      // An environment that could not free its ports: a later report says whether they are free now (the only change
      // to "final means final").
      if (msg.state === 'stopped') {
        await exec(
          tx,
          `UPDATE run_environments SET state='stopped', stop_problem=NULL, last_error=NULL, stopped_at=$2, updated_at=$2,
                  services_status=$3::jsonb WHERE id=$1`,
          [r.id, now, JSON.stringify(msg.services)],
        );
        if (r.devops_request_id)
          await ctx.store.append(
            [
              threadMessage(
                r.devops_request_id,
                r.org_id,
                { kind: 'system' },
                'system',
                (r.stop_problem as { containers?: unknown[] } | null)?.containers?.length
                  ? 'The environment stopped: its ports are free and its containers are removed.'
                  : 'The environment stopped: its ports are free again.',
              ),
            ],
            { tx },
          );
        return true;
      }
      if (msg.state === 'failed' && msg.stopProblem) {
        await exec(
          tx,
          'UPDATE run_environments SET stop_problem=$2::jsonb, last_error=$3, updated_at=$4 WHERE id=$1',
          [r.id, JSON.stringify(msg.stopProblem), msg.error ?? r.last_error, now],
        );
        return true;
      }
      return false;
    }
    if (r.state === 'stopped' || r.state === 'failed') return false; // final
    const stopping = r.stop_requested_at !== null;
    // The server's `stopping` wins over late reports of a running state.
    const state = stopping && msg.state !== 'stopped' && msg.state !== 'failed' ? 'stopping' : msg.state;
    const sources = (
      (r.sources ?? []) as Array<{ repoId: string; branch: string; commit: string | null }>
    ).map((s) => ({
      ...s,
      commit: msg.sources?.find((x) => x.repoId === s.repoId)?.commit ?? s.commit ?? null,
    }));
    const terminal = state === 'stopped' || state === 'failed';
    await exec(
      tx,
      `UPDATE run_environments SET state=$2::text, services_status=$3::jsonb, activity=$4::text, sources=$5::jsonb, updated_at=$6,
              last_error = CASE WHEN $7::text IS NOT NULL THEN $7::text WHEN $2::text = 'healthy' THEN NULL ELSE last_error END,
              healthy_at = CASE WHEN $2::text = 'healthy' AND healthy_at IS NULL THEN $6 ELSE healthy_at END,
              stopped_at = CASE WHEN $8::boolean THEN $6 ELSE stopped_at END,
              stop_reason = CASE WHEN $8::boolean THEN $9::text ELSE stop_reason END,
              docker = COALESCE($10::jsonb, docker),
              docker_refused = COALESCE(docker_refused, $13::jsonb),
              stop_problem = CASE WHEN $8::boolean THEN $11::jsonb ELSE stop_problem END,
              waiting_for = CASE WHEN $2::text = 'queued' THEN $12::jsonb ELSE NULL END,
              queued_at = CASE WHEN $2::text = 'queued' THEN COALESCE(queued_at, $6) ELSE NULL END,
              stopping_since = CASE WHEN $2::text = 'stopping' THEN COALESCE(stopping_since, $6)
                                    WHEN $8::boolean THEN stopping_since ELSE NULL END,
              stop_resent_at = CASE WHEN $2::text = 'stopping' OR $8::boolean THEN stop_resent_at ELSE NULL END
        WHERE id=$1`,
      [
        r.id,
        state,
        JSON.stringify(msg.services),
        msg.activity ?? null,
        JSON.stringify(sources),
        now,
        msg.error ?? null,
        terminal,
        msg.endReason ?? (state === 'failed' ? 'failed' : 'stopped'),
        msg.docker ? JSON.stringify(msg.docker) : null,
        state === 'failed' && msg.stopProblem ? JSON.stringify(msg.stopProblem) : null,
        state === 'queued' && msg.waitingFor ? JSON.stringify(msg.waitingFor) : null,
        msg.dockerRefused ? JSON.stringify(msg.dockerRefused) : null,
      ],
    );
    const events: AppendInput[] = [];
    // Leaving the queue: the time spent waiting counts neither against the idle ceiling nor the longest run.
    if (r.state === 'queued' && state !== 'queued' && !terminal) {
      await exec(tx, 'UPDATE run_environments SET started_at=$2 WHERE id=$1', [r.id, now]);
      if (r.purpose === 'manual' && r.expires_at !== null) {
        const ttlHours = RunSettingsSchema.parse(r.project_run_settings ?? {}).ttlHours;
        await exec(tx, 'UPDATE run_environments SET expires_at=$2 WHERE id=$1', [
          r.id,
          new Date(now.getTime() + ttlHours * 3600_000),
        ]);
      }
    }
    if (state === 'queued' && r.state !== 'queued' && msg.waitingFor) {
      const w = msg.waitingFor;
      const ports = w.ports.join(', ');
      const text = w.external
        ? `The test environment waits for port ${ports}, which ${w.label} holds. The app has a fixed port, so it cannot move. It starts by itself once the port is free.`
        : `The test environment waits for the environment of ${w.label} to stop: the app has a fixed port${ports ? ` (${ports})` : ''}. It starts by itself afterwards.`;
      if (r.card_id) {
        const card = await one(tx, 'SELECT * FROM cards WHERE id=$1', [r.card_id]);
        if (card) events.push(cardMessage(card, { kind: 'system' }, 'system', text));
      } else if (r.devops_request_id)
        events.push(threadMessage(r.devops_request_id, r.org_id, { kind: 'system' }, 'system', text));
    }
    // A try of the run steps has answered its question once the app is healthy: it is stopped to free its ports
    // (unless the owner ticked "keep it running"). A failed try is already stopped by the runner.
    let tryVerdict = false;
    if (state === 'healthy' && r.purpose === 'manual' && r.origin === 'try' && !stopping) {
      await exec(tx, 'UPDATE run_environments SET verdict_at=$2 WHERE id=$1', [r.id, now]);
      tryVerdict = await requestStopIn(ctx, tx, r, null, 'verdict');
    } else if (state === 'healthy' && r.purpose === 'manual' && r.healthy_at == null && !stopping) {
      // Ready: from now on it stops after the idle timeout (never past the longest run).
      const rs = RunSettingsSchema.parse(r.project_run_settings ?? {});
      const next = new Date(Math.min(now.getTime() + idleMsOf(rs), idleCeilingOf(r, rs)));
      await exec(tx, 'UPDATE run_environments SET expires_at=$2, touched_at=$3 WHERE id=$1', [
        r.id,
        next,
        now,
      ]);
      await enqueueRunnerCommand(tx, workstationId, 'run.extend', { envId: r.id, ttlAt: next.toISOString() });
      tryVerdict = true; // deliver
    }
    const scope = projectScope(r.org_id, r.project_id);
    // The plan this environment replayed started the app: a failure flagged on it earlier is history.
    if (state === 'healthy' && r.plan_id) {
      const flagged = await one(tx, 'SELECT 1 AS x FROM run_plans WHERE id=$1 AND last_failure IS NOT NULL', [
        r.plan_id,
      ]);
      if (flagged)
        events.push({
          streamId: streamId.project(r.project_id),
          event: { type: 'RunPlanFailureCleared', payload: { planId: r.plan_id, projectId: r.project_id } },
          actor: runnerActor(workstationId),
          scope,
        });
    }
    const note = (text: string) =>
      r.devops_request_id
        ? events.push(threadMessage(r.devops_request_id, r.org_id, { kind: 'system' }, 'system', text))
        : undefined;
    const testCardFailed = terminal && state === 'failed' && r.purpose === 'test' && !!r.card_id;
    if (testCardFailed && isRealConflict(msg.rebaseConflictFiles)) {
      // The card branch conflicts with its base branch: no environment can run it, the card goes to Rework (like a tester
      // shift whose rebase conflicted).
      const card = await one(tx, 'SELECT * FROM cards WHERE id=$1 FOR UPDATE', [r.card_id]);
      if (card && card.status === 'queued' && !card.claim_id) {
        events.push(
          ...rebaseConflictEvents(
            card,
            workstationId,
            card.stage,
            await workingBranchOf(tx, card),
            msg.rebaseConflictFiles,
          ),
        );
      }
      await exec(tx, 'UPDATE run_environments SET failure_handled=true WHERE id=$1', [r.id]);
    } else if (testCardFailed && (msg.rebaseError || msg.rebaseConflictFiles)) {
      // The rebase failed without conflicting files: not a conflict, the environment stays on the normal failed route
      // (handleFailedEnvironments); the card thread names the base branch and quotes git.
      const card = await one(tx, 'SELECT * FROM cards WHERE id=$1', [r.card_id]);
      if (card) {
        const base = await workingBranchOf(tx, card);
        events.push(
          cardMessage(
            card,
            { kind: 'system' },
            'system',
            rebaseErrorText(card.stage, base, {
              rebaseError: msg.rebaseError ?? null,
              detail: msg.error ?? null,
              fileLessConflict: !msg.rebaseError,
            }),
          ),
        );
      }
    }
    if (terminal) {
      events.push({
        streamId: streamId.run(r.id),
        event: {
          type: 'RunEnvironmentEnded',
          payload: {
            envId: r.id,
            reason: msg.endReason ?? (state === 'failed' ? 'failed' : 'stopped'),
            ...(msg.error ? { detail: msg.error.slice(0, 4000) } : {}),
          },
        },
        actor: runnerActor(workstationId),
        scope,
      });
      const why = stopCauseText(r.stop_cause, msg.endReason ?? null, {
        idleMinutes: RunSettingsSchema.parse(r.project_run_settings ?? {}).idleMinutes,
        problem: state === 'failed' ? (msg.stopProblem ?? null) : null,
      });
      note(
        state === 'failed'
          ? msg.stopProblem
            ? `The environment could not stop: ${why.replace(/^could not stop: /, '')}.`
            : `The environment failed${msg.error ? `: ${msg.error}` : '.'}`
          : `The environment stopped (${why}).`,
      );
    } else if (state === 'healthy' && r.state !== 'healthy') {
      const urls = msg.services.flatMap((s) => s.urls);
      note(`The environment is running${urls.length ? `: ${urls.join(', ')}` : '.'}`);
    }
    if (events.length) await ctx.store.append(events, { tx });
    if (tryVerdict) afterCommit(tx, () => deliver(ctx, [workstationId]));
    return true;
  });
  if (changed) {
    ctx.services.browser.runChanged(msg.envId);
    ctx.services.copyAddresses?.envChanged(msg.envId);
    // A card may be waiting for its test environment (healthy), or need a new one (failed, stopped): look again.
    if (['healthy', 'failed', 'stopped'].includes(msg.state)) ctx.services.dispatcher.trigger();
  }
}

/** `run.plan.saved` from `aom run ready`: the next version of the project's plan on this workstation. */
export async function applyRunPlanSaved(
  ctx: Ctx,
  tx: Tx,
  workstationId: string,
  msg: RunnerToServerOf<'run.plan.saved'>,
): Promise<void> {
  const r = await one(tx, 'SELECT * FROM run_environments WHERE id=$1 AND workstation_id=$2 FOR UPDATE', [
    msg.envId,
    workstationId,
  ]);
  if (!r) return;
  const plan = RunPlanSchema.safeParse(msg.plan);
  if (!plan.success || validateRunPlan(plan.data).length) {
    ctx.log.warn({ envId: msg.envId }, 'run.plan.saved: the plan is invalid, dropped');
    return;
  }
  const project = await one(tx, 'SELECT run_instructions, run_settings FROM projects WHERE id=$1', [
    r.project_id,
  ]);
  const repos = await rows(
    tx,
    'SELECT id, run_instructions FROM project_repos WHERE project_id=$1 ORDER BY id',
    [r.project_id],
  );
  // Fingerprint: BUILD.md (hash from the runner), the run instructions and the structured fields at this moment.
  const fingerprint = createHash('sha256')
    .update(
      JSON.stringify([
        msg.buildHash ?? '',
        project?.run_instructions ?? '',
        repos.map((x) => [x.id, x.run_instructions ?? '']),
        project?.run_settings ?? {},
      ]),
    )
    .digest('hex');
  const last = await one(
    tx,
    'SELECT COALESCE(max(version), 0) AS v FROM run_plans WHERE project_id=$1 AND workstation_id=$2',
    [r.project_id, workstationId],
  );
  const version = Number(last?.v ?? 0) + 1;
  const planId = randomUUID();
  await ctx.store.append(
    [
      {
        streamId: streamId.project(r.project_id),
        event: {
          type: 'RunPlanSaved',
          payload: {
            planId,
            projectId: r.project_id,
            workstationId,
            version,
            plan: plan.data,
            fingerprint,
            requestId: r.devops_request_id ?? null,
            envId: r.id,
            ...(msg.buildHash ? { buildHash: msg.buildHash } : { buildHash: '' }),
            settingsHash: await settingsHashOf(tx, r.project_id),
          },
        },
        actor: runnerActor(workstationId),
        scope: projectScope(r.org_id, r.project_id),
      },
    ],
    { tx },
  );
  await exec(
    tx,
    'UPDATE run_environments SET plan_id=$2, plan_version=$3, docker_use=$4::jsonb WHERE id=$1',
    [r.id, planId, version, JSON.stringify(planDockerParts(plan.data))],
  );
}

/** `command.result` of `run.start`: a refusal ends the environment as failed. */
export async function applyRunStartResult(
  ctx: Ctx,
  workstationId: string,
  payload: Record<string, any>,
  ok: boolean,
  result: unknown,
  error: string | undefined,
): Promise<void> {
  const answer = RunStartAnswerSchema.safeParse(result ?? {}).data;
  const res = (result ?? {}) as { ok?: boolean; error?: string };
  if (ok && res.ok !== false) {
    await envWaitAcceptedIn(ctx, String(payload.envId));
    return;
  }
  // The workstation is full: a test environment of a card waits for a free one. Only the code decides, never the text.
  if (
    answer?.code === ENV_LIMIT_CODE &&
    (await applyEnvLimitRefusal(ctx, workstationId, String(payload.envId), answer))
  ) {
    await applyRunStatus(ctx, workstationId, {
      envId: String(payload.envId),
      state: 'stopped',
      services: [],
      error: (answer.error ?? 'the computer runs its limit of environments').slice(0, 2000),
      endReason: 'stopped',
    });
    return;
  }
  const reason = (res.error ?? error ?? 'the Guildwise app could not prepare the environment').slice(0, 2000);
  await applyRunStatus(ctx, workstationId, {
    envId: String(payload.envId),
    state: 'failed',
    services: [],
    error: reason,
    endReason: 'failed',
  });
}

// ---------------------------------------------------------------------------------- scheduler tick

/**
 * Environments past their purpose (idle manual ones, test copies whose card left Test or whose tester's shift ended,
 * ones that did not become ready), and the TTL. Idempotent; called from the scheduler's main pass. A test copy whose
 * card is claimed by a tester and has no verdict is never stopped here: its expiry is moved instead (with `run.extend`,
 * so the runner's own safety net does not fire either).
 */
export async function expireRuns(ctx: Ctx): Promise<{ stopped: string[] }> {
  const now = ctx.clock.now();
  const stopped: string[] = [];
  const wss = new Set<string>();
  const due = await pastPurpose(ctx, ctx.pool, {});
  // Test copies at their TTL while a tester works on them: kept.
  const inUse = await rows<{ id: string }>(
    ctx.pool,
    `SELECT e.id FROM run_environments e JOIN cards c ON c.id = e.card_id
      WHERE e.purpose='test' AND e.state NOT IN ('stopped','failed','stopping') AND e.stop_requested_at IS NULL
        AND e.verdict_at IS NULL AND c.claim_id IS NOT NULL AND e.expires_at IS NOT NULL AND e.expires_at <= $1`,
    [now],
  );
  for (const { id } of inUse) {
    try {
      await withAppendTx(ctx.pool, async (tx) => {
        const cur = await one(tx, 'SELECT * FROM run_environments WHERE id=$1 FOR UPDATE', [id]);
        if (!cur || cur.stop_requested_at || !isLiveRunState(cur.state)) return;
        const next = new Date(now.getTime() + TEST_ENV_KEEP_MS);
        await exec(tx, 'UPDATE run_environments SET expires_at=$2, updated_at=$3 WHERE id=$1', [
          cur.id,
          next,
          now,
        ]);
        await enqueueRunnerCommand(tx, cur.workstation_id, 'run.extend', {
          envId: cur.id,
          ttlAt: next.toISOString(),
        });
        wss.add(cur.workstation_id);
      });
    } catch (err) {
      ctx.log.warn({ err, envId: id }, 'could not extend a test environment in use');
    }
  }
  for (const d of due) {
    try {
      await withAppendTx(ctx.pool, async (tx) => {
        const cur = await one(tx, 'SELECT * FROM run_environments WHERE id=$1 FOR UPDATE', [d.id]);
        if (!cur || cur.stop_requested_at || !isLiveRunState(cur.state) || cur.state === 'stopping') return;
        if (!(await stillPastPurpose(tx, cur, d.cause))) return;
        if (!(await requestStopIn(ctx, tx, cur, null, d.cause))) return;
        if (d.cause === 'not_ready' && d.why)
          await exec(tx, 'UPDATE run_environments SET last_error=$2 WHERE id=$1', [cur.id, d.why]);
        wss.add(cur.workstation_id);
        stopped.push(cur.id);
      });
    } catch (err) {
      ctx.log.warn({ err, envId: d.id }, 'run environment expiry failed');
    }
  }
  deliver(ctx, [...wss]);
  for (const id of stopped) ctx.services.browser.runChanged(id);
  return { stopped };
}

/**
 * Stops the runner never confirmed. An environment `stopping` for N minutes (`runStopTimeoutMin`) gets `run.stop` once
 * more; N minutes after that re-send, with still no answer, the server ends it as failed (RUN_STOP_TIMEOUT_REASON),
 * which frees the card's test slot, and raises one Desk alert naming the workstation and the card. Every step is a
 * guarded update on the row, so ticks and restarts never send a third stop, end a row twice or raise a second alert.
 */
export async function sweepStuckStops(ctx: Ctx): Promise<{ resent: string[]; ended: string[] }> {
  const now = ctx.clock.now();
  const timeoutMs = ctx.config.runStopTimeoutMin * 60_000;
  const cutoff = new Date(now.getTime() - timeoutMs);
  const resent: string[] = [];
  const ended: string[] = [];
  const wss = new Set<string>();
  const due = await rows<{ id: string }>(
    ctx.pool,
    `SELECT id FROM run_environments
      WHERE state='stopping' AND stopping_since IS NOT NULL
        AND ((stop_resent_at IS NULL AND stopping_since <= $1) OR stop_resent_at <= $1)
      ORDER BY stopping_since LIMIT 50`,
    [cutoff],
  );
  for (const { id } of due) {
    try {
      await withAppendTx(ctx.pool, async (tx) => {
        const r = await one(tx, `${ENV_SQL} WHERE e.id=$1 FOR UPDATE OF e`, [id]);
        if (!r || r.state !== 'stopping' || !r.stopping_since) return; // a report landed meanwhile
        const scope = projectScope(r.org_id, r.project_id);
        const cause = RunStopCauseSchema.safeParse(r.stop_cause).data;
        if (r.stop_resent_at) {
          if (new Date(r.stop_resent_at).getTime() > cutoff.getTime()) return;
          const upd = await one(
            tx,
            `UPDATE run_environments SET state='failed', stop_timed_out_at=$2, stopped_at=$2, updated_at=$2,
                    stop_reason='failed', last_error=$3, activity=NULL, failure_handled=TRUE
              WHERE id=$1 AND state='stopping' AND stop_resent_at IS NOT NULL AND stop_resent_at <= $4 RETURNING id`,
            [r.id, now, RUN_STOP_TIMEOUT_REASON, cutoff],
          );
          if (!upd) return;
          await ctx.store.append(
            [
              {
                streamId: streamId.run(r.id),
                event: {
                  type: 'RunEnvironmentEnded',
                  payload: { envId: r.id, reason: 'failed', detail: RUN_STOP_TIMEOUT_REASON },
                },
                actor: SYSTEM_ACTOR,
                scope,
              },
            ],
            { tx },
          );
          await raiseStopTimeoutAlert(ctx, tx, r);
          ended.push(r.id);
          return;
        }
        if (new Date(r.stopping_since).getTime() > cutoff.getTime()) return;
        const upd = await one(
          tx,
          `UPDATE run_environments SET stop_resent_at=$2, updated_at=$2
            WHERE id=$1 AND state='stopping' AND stop_resent_at IS NULL RETURNING id`,
          [r.id, now],
        );
        if (!upd) return;
        await ctx.store.append(
          [
            {
              streamId: streamId.run(r.id),
              event: {
                type: 'RunEnvironmentStopResent',
                payload: { envId: r.id, cause: cause ?? undefined },
              },
              actor: SYSTEM_ACTOR,
              scope,
            },
          ],
          { tx },
        );
        await enqueueRunnerCommand(tx, r.workstation_id, 'run.stop', {
          envId: r.id,
          reason: runEndReasonFor(cause ?? 'stopped_by_owner'),
        });
        wss.add(r.workstation_id);
        resent.push(r.id);
      });
    } catch (err) {
      ctx.log.warn({ err, envId: id }, 'stuck stop sweep failed');
    }
  }
  deliver(ctx, [...wss]);
  for (const id of [...resent, ...ended]) ctx.services.browser.runChanged(id);
  if (ended.length) ctx.services.dispatcher.trigger();
  return { resent, ended };
}

/** Minutes an environment must have been `stopping` before a runner reconnect sends `run.stop` again (below runStopTimeoutMin's default of 10). */
export const STUCK_STOP_RECONNECT_MIN = 5;

/**
 * A runner (re)connected: its environments that have been `stopping` for more than STUCK_STOP_RECONNECT_MIN get
 * `run.stop` once more (their final status may have been lost). Shares the timer's guard: `stop_resent_at` is set if
 * not set yet, so sweepStuckStops sends no extra re-send and still ends the row runStopTimeoutMin after the first re-send.
 * An environment that already has an open run.stop gets none. Only this workstation's rows. Returns the env ids. The
 * caller delivers the queued commands.
 */
export async function resendStuckStopsOnReconnect(ctx: Ctx, workstationId: string): Promise<string[]> {
  const now = ctx.clock.now();
  const cutoff = new Date(now.getTime() - STUCK_STOP_RECONNECT_MIN * 60_000);
  const resent: string[] = [];
  const due = await rows<{ id: string }>(
    ctx.pool,
    `SELECT id FROM run_environments
      WHERE workstation_id=$1 AND state='stopping' AND COALESCE(stopping_since, stop_requested_at) <= $2
      ORDER BY COALESCE(stopping_since, stop_requested_at) LIMIT 50`,
    [workstationId, cutoff],
  );
  for (const { id } of due) {
    try {
      await withAppendTx(ctx.pool, async (tx) => {
        const r = await one(tx, `${ENV_SQL} WHERE e.id=$1 AND e.workstation_id=$2 FOR UPDATE OF e`, [
          id,
          workstationId,
        ]);
        if (!r || r.state !== 'stopping') return; // a report landed meanwhile
        const since = r.stopping_since ?? r.stop_requested_at;
        if (!since || new Date(since).getTime() > cutoff.getTime()) return;
        const open = await one(
          tx,
          `SELECT 1 FROM runner_commands
            WHERE workstation_id=$1 AND type='run.stop' AND status IN ('pending','sent') AND payload->>'envId'=$2 LIMIT 1`,
          [workstationId, r.id],
        );
        if (open) return;
        await exec(
          tx,
          `UPDATE run_environments SET stop_resent_at=COALESCE(stop_resent_at,$2),
                  stopping_since=COALESCE(stopping_since,stop_requested_at,$2), updated_at=$2
            WHERE id=$1 AND state='stopping'`,
          [r.id, now],
        );
        const cause = RunStopCauseSchema.safeParse(r.stop_cause).data;
        await ctx.store.append(
          [
            {
              streamId: streamId.run(r.id),
              event: {
                type: 'RunEnvironmentStopResent',
                payload: { envId: r.id, cause: cause ?? undefined },
              },
              actor: SYSTEM_ACTOR,
              scope: projectScope(r.org_id, r.project_id),
            },
          ],
          { tx },
        );
        await enqueueRunnerCommand(tx, workstationId, 'run.stop', {
          envId: r.id,
          reason: runEndReasonFor(cause ?? 'stopped_by_owner'),
        });
        resent.push(r.id);
      });
    } catch (err) {
      ctx.log.warn({ err, envId: id }, 'stuck stop re-send on reconnect failed');
    }
  }
  for (const id of resent) ctx.services.browser.runChanged(id);
  return resent;
}

/** The Desk alert (and the card and request notes) for an environment the server ended after an unconfirmed stop. */
async function raiseStopTimeoutAlert(ctx: Ctx, tx: Tx, r: Row): Promise<void> {
  const ws = String(r.workstation_name ?? 'its computer');
  const isTest = r.purpose === 'test' && r.card_id;
  const names = (r.repo_names ?? {}) as Record<string, string>;
  const branches = ((r.sources ?? []) as Array<{ repoId: string; branch: string }>)
    .map((s) => `${names[s.repoId] ?? 'repository'}@${s.branch}`)
    .join(', ');
  const what = isTest
    ? `The test environment of ${r.card_ref}`
    : r.card_ref
      ? `The run of ${r.card_ref}`
      : `The run of ${branches || 'a branch'} (${r.project_key})`;
  const since = new Date(r.stopping_since).toISOString().slice(11, 16);
  const n = ctx.config.runStopTimeoutMin;
  const body = [
    `The server asked ${ws} to stop it at ${since} UTC, asked again ${n} min later and got no answer.`,
    `It marked the environment failed (${RUN_STOP_TIMEOUT_REASON})${isTest ? ` and freed its test slot, so the next test deploy of ${r.card_ref} can start` : ''}.`,
    `The Guildwise app on ${ws} may still hold processes or ports of it: check that the Guildwise app is connected and restart it if it is stuck.`,
  ].join(' ');
  const scope = projectScope(r.org_id, r.project_id);
  await raiseOrCoalesce(
    ctx,
    {
      subjectKey: `run_stop_timeout:${r.id}`,
      orgId: r.org_id,
      kind: 'alert',
      subkind: DESK_SUBKIND.runStopTimeout,
      title: `${what} on ${ws} was ended: ${RUN_STOP_TIMEOUT_REASON}`,
      body,
      pinned: true,
      blocking: false,
      projectId: r.project_id,
      cardId: r.card_id ?? undefined,
      data: { envId: r.id, workstationId: r.workstation_id, cardId: r.card_id ?? null },
      askedBy: { kind: 'system' },
      actor: SYSTEM_ACTOR,
      scope,
    },
    { tx },
  );
  const notes: AppendInput[] = [];
  if (r.card_id)
    notes.push(
      cardMessage(
        { id: r.card_id, org_id: r.org_id, project_id: r.project_id },
        { kind: 'system' },
        'system',
        `The ${isTest ? 'test environment' : 'environment'} on ${ws} never confirmed its stop, so the server ended it (${RUN_STOP_TIMEOUT_REASON}). A new one starts when it is needed.`,
      ),
    );
  if (r.devops_request_id)
    notes.push(
      threadMessage(
        r.devops_request_id,
        r.org_id,
        { kind: 'system' },
        'system',
        `The environment was ended: ${RUN_STOP_TIMEOUT_REASON}.`,
      ),
    );
  if (notes.length) await ctx.store.append(notes, { tx });
}

/** How long a test copy in use is kept from now on each pass that finds it at its expiry (the 4 h of a test copy). */
const TEST_ENV_KEEP_MS = 4 * 3600_000;

/** The idle timeout of a manual environment in ms. */
export function idleMsOf(settings: { idleMinutes?: number; ttlHours?: number }): number {
  return (settings.idleMinutes || DEFAULT_RUN_IDLE_MINUTES) * 60_000;
}

/**
 * The latest idle deadline of a manual environment (ms): its last start or restart + the longest run. A restart or
 * revive gets a full longest run again; rows from before `started_at` fall back to `created_at`.
 */
export function idleCeilingOf(r: Row, settings: { ttlHours: number }): number {
  return new Date(r.started_at ?? r.created_at).getTime() + settings.ttlHours * 3600_000;
}

/** An environment that is past its purpose, and why. */
export interface PastPurpose {
  id: string;
  workstationId: string;
  projectId: string;
  cause: RunStopCause;
  /** For `not_ready`: the text for `last_error`. */
  why?: string;
}

/**
 * The one definition of "past its purpose": live environments that are not being stopped and
 * - manual, at its idle deadline (`expires_at`): idle;
 * - test, its card done or cancelled, or at a stage without the project environment: card_left_test;
 * - test with a verdict, at the end of its keep-for-inspection window: verdict;
 * - test without a verdict, its card unclaimed, and a shift of that card that began after the environment was ready has
 *   ended: shift_ended;
 * - test without a verdict at its TTL with nobody working on it: ttl;
 * - not ready in time (the runner did not pick it up, the replay did not finish, the DevOps engineer finished): not_ready.
 * Filters: one workstation and/or project; `excludeId` leaves out the environment being created.
 */
export async function pastPurpose(
  ctx: Ctx,
  db: Queryable,
  f: { workstationId?: string; projectId?: string; excludeId?: string },
): Promise<PastPurpose[]> {
  const now = ctx.clock.now();
  const found = await rows(
    db,
    `SELECT e.id, e.workstation_id, e.project_id, e.purpose, e.state, e.devops_request_id, e.verdict_at,
            CASE
              WHEN e.purpose = 'manual' AND e.expires_at IS NOT NULL AND e.expires_at <= $1
                AND e.state NOT IN ('requested','preparing','queued','starting') THEN 'idle'
              WHEN e.purpose = 'test' AND c.id IS NOT NULL
                AND (c.status IN ('done','cancelled') OR st.environment IS DISTINCT FROM 'project') THEN 'card_left_test'
              WHEN e.purpose = 'test' AND e.verdict_at IS NOT NULL AND e.expires_at IS NOT NULL AND e.expires_at <= $1
                THEN 'verdict'
              WHEN e.purpose = 'test' AND e.verdict_at IS NULL AND c.claim_id IS NULL AND e.healthy_at IS NOT NULL
                AND EXISTS (SELECT 1 FROM shifts s WHERE s.card_id = e.card_id AND s.kind = 'card' AND s.status = 'ended'
                             AND s.started_at >= e.healthy_at)
                THEN 'shift_ended'
              WHEN e.state = 'requested' AND e.created_at <= $2 THEN 'not_ready'
              WHEN e.state IN ('preparing','starting') AND e.devops_request_id IS NULL AND e.replayed AND e.updated_at <= $4
                THEN 'not_ready'
              WHEN e.state IN ('requested','preparing','starting') AND e.devops_request_id IS NOT NULL AND EXISTS (
                     SELECT 1 FROM devops_requests q WHERE q.id = e.devops_request_id
                        AND q.status IN ('done','failed','cancelled') AND q.updated_at <= $3)
                THEN 'not_ready'
              WHEN e.expires_at IS NOT NULL AND e.expires_at <= $1
                AND NOT (e.purpose = 'test' AND e.verdict_at IS NULL AND c.claim_id IS NOT NULL) THEN 'ttl'
              WHEN e.purpose = 'manual' AND e.expires_at IS NOT NULL AND e.expires_at <= $1 THEN 'idle'
            END AS cause
       FROM run_environments e
       LEFT JOIN cards c ON c.id = e.card_id
       LEFT JOIN workflow_stages st ON st.workflow_version_id = c.workflow_version_id AND st.stage_id = c.stage
      WHERE e.state NOT IN ('stopped','failed','stopping') AND e.stop_requested_at IS NULL
        AND ($5::uuid IS NULL OR e.workstation_id = $5) AND ($6::uuid IS NULL OR e.project_id = $6)
        AND ($7::uuid IS NULL OR e.id <> $7)`,
    [
      now,
      new Date(now.getTime() - REQUESTED_TIMEOUT_MS),
      new Date(now.getTime() - REQUEST_DONE_GRACE_MS),
      new Date(now.getTime() - REPLAY_TIMEOUT_MS),
      f.workstationId ?? null,
      f.projectId ?? null,
      f.excludeId ?? null,
    ],
  );
  return found
    .filter((r) => r.cause)
    .map((r) => ({
      id: r.id,
      workstationId: r.workstation_id,
      projectId: r.project_id,
      cause: r.cause as RunStopCause,
      ...(r.cause === 'not_ready'
        ? {
            why:
              r.state === 'requested'
                ? 'The Guildwise app did not pick the environment up in time.'
                : r.devops_request_id === null
                  ? 'The saved plan did not finish starting in time.'
                  : 'The DevOps engineer finished without making the environment ready.',
          }
        : {}),
    }));
}

/**
 * Re-checks a test copy's card under its lock before a shift_ended stop: a claim that lands in the same moment wins.
 * Other causes need no re-check (the row itself is locked).
 */
export async function stillPastPurpose(tx: Tx, env: Row, cause: RunStopCause): Promise<boolean> {
  if (cause !== 'shift_ended' && cause !== 'ttl') return true;
  if (env.purpose !== 'test' || !env.card_id) return true;
  const card = await one(tx, 'SELECT claim_id FROM cards WHERE id=$1 FOR UPDATE', [env.card_id]);
  return !card?.claim_id;
}

/**
 * Sweep before start: stops the environments of a project on a workstation that are past their purpose (cause
 * `swept`), inside the transaction that starts the new one. Returns the stopped ids. The runner waits for environments
 * it is stopping before it checks its own cap.
 */
export async function sweepPastPurposeIn(
  ctx: Ctx,
  tx: Tx,
  f: { workstationId: string; projectId: string; excludeId?: string },
): Promise<string[]> {
  const out: string[] = [];
  for (const d of await pastPurpose(ctx, tx, f)) {
    const cur = await one(tx, 'SELECT * FROM run_environments WHERE id=$1 FOR UPDATE', [d.id]);
    if (!cur || cur.stop_requested_at || !isLiveRunState(cur.state) || cur.state === 'stopping') continue;
    if (!(await stillPastPurpose(tx, cur, d.cause))) continue;
    // A start that never became ready keeps that cause (its stop reads as failed); anything else was swept.
    if (!(await requestStopIn(ctx, tx, cur, null, d.cause === 'not_ready' ? 'not_ready' : 'swept'))) continue;
    if (d.cause === 'not_ready' && d.why)
      await exec(tx, 'UPDATE run_environments SET last_error=$2 WHERE id=$1', [cur.id, d.why]);
    out.push(cur.id);
  }
  return out;
}

// ---------------------------------------------------------------------------------- keep-alive and panel

/**
 * An open panel keeps a manual environment alive: the idle deadline moves to now + the idle timeout, never past
 * its last (re)start + the longest run. Light: a touch within a minute of the last one changes nothing.
 */
export async function touchRun(ctx: Ctx, user: AuthSession['user'], id: string): Promise<RunEnvironmentDto> {
  const now = ctx.clock.now();
  const wsId = await withAppendTx(ctx.pool, async (tx) => {
    const r = await loadEnv(tx, user.id, id, true);
    if (r.purpose !== 'manual' || !isLiveRunState(r.state) || r.state === 'stopping' || r.stop_requested_at)
      return null;
    if (!(await mayManage(tx, user.id, r))) return null;
    if (r.touched_at && new Date(r.touched_at).getTime() > now.getTime() - 60_000) return null;
    const rs = RunSettingsSchema.parse(r.project_run_settings ?? {});
    const next = new Date(Math.min(now.getTime() + idleMsOf(rs), idleCeilingOf(r, rs)));
    const cur = r.expires_at ? new Date(r.expires_at).getTime() : 0;
    if (next.getTime() <= cur + 60_000) {
      await exec(tx, 'UPDATE run_environments SET touched_at=$2 WHERE id=$1', [r.id, now]);
      return null;
    }
    await exec(tx, 'UPDATE run_environments SET expires_at=$2, touched_at=$3, updated_at=$3 WHERE id=$1', [
      r.id,
      next,
      now,
    ]);
    await enqueueRunnerCommand(tx, r.workstation_id, 'run.extend', {
      envId: r.id,
      ttlAt: next.toISOString(),
    });
    return r.workstation_id as string;
  });
  if (wsId) {
    deliver(ctx, [wsId]);
    ctx.services.browser.runChanged(id);
  }
  return getRun(ctx, user.id, id);
}

/** The panel of a try was closed: the try is stopped (only tries; a branch run or a test copy is never stopped by this). */
export async function closeRunPanel(
  ctx: Ctx,
  user: AuthSession['user'],
  id: string,
): Promise<{ stopped: boolean }> {
  const wsId = await withAppendTx(ctx.pool, async (tx) => {
    const r = await loadEnv(tx, user.id, id, true);
    if (r.purpose !== 'manual' || !['try', 'try_keep'].includes(r.origin ?? '')) return null;
    if (!isLiveRunState(r.state) || r.state === 'stopping') return null;
    if (!(await mayManage(tx, user.id, r))) return null;
    if (!(await requestStopIn(ctx, tx, r, user.id, 'panel_closed'))) return null;
    return r.workstation_id as string;
  });
  if (wsId) {
    deliver(ctx, [wsId]);
    ctx.services.browser.runChanged(id);
  }
  return { stopped: !!wsId };
}

// ------------------------------------------------------------------------------------- DevOps brief

/** The `run` part of the DevOps shift for a request that carries an environment (null: not a run request). */
export async function runBriefFor(ctx: Ctx, req: Row): Promise<DevopsRun | null> {
  const envId = (req.context as { envId?: string; requestKind?: string } | null)?.envId;
  if (!envId || (req.context as { requestKind?: string }).requestKind !== 'run') return null;
  const env = await one(ctx.pool, 'SELECT * FROM run_environments WHERE id=$1', [envId]);
  if (!env) return null;
  const project = await one(
    ctx.pool,
    'SELECT key, name, run_instructions, run_settings FROM projects WHERE id=$1',
    [env.project_id],
  );
  if (!project) return null;
  const repos = await rows(
    ctx.pool,
    'SELECT id, name, run_instructions, project_path, working_branch FROM project_repos WHERE project_id=$1',
    [env.project_id],
  );
  const settings = RunSettingsSchema.parse(project.run_settings ?? {});
  const plan = await one(
    ctx.pool,
    `SELECT plan, status FROM run_plans WHERE project_id=$1 AND (workstation_id=$2 OR workstation_id IS NULL) AND status <> 'superseded'
      ORDER BY (workstation_id IS NULL) LIMIT 1`,
    [env.project_id, env.workstation_id],
  );
  const sources = (env.sources ?? []) as Array<{ repoId: string; branch: string; commit?: string | null }>;
  return {
    envId,
    purpose: env.purpose,
    projectKey: project.key,
    projectName: project.name,
    sources: sources.map((s) => {
      const repo = repos.find((x) => x.id === s.repoId);
      return {
        repoId: s.repoId,
        name: repo?.name ?? 'repository',
        branch: s.branch,
        ...(repo?.project_path ? { projectPath: repo.project_path } : {}),
        commit: s.commit ?? null,
      };
    }),
    services: env.services ?? [],
    runInstructions: project.run_instructions ?? '',
    repoInstructions: repos
      .filter((r) => sources.some((s) => s.repoId === r.id) && (r.run_instructions ?? '').trim())
      .map((r) => ({ repoId: r.id, name: r.name, text: r.run_instructions })),
    declared: settings.services,
    ...((req.context as { replayFailure?: string } | null)?.replayFailure
      ? { replayFailure: (req.context as { replayFailure: string }).replayFailure }
      : {}),
    currentPlan: plan ? RunPlanSchema.parse(plan.plan) : null,
    planStatus: plan?.status ?? null,
    portRange: { ...DEFAULT_RUN_PORT_RANGE },
    allowDocker: settings.allowDocker,
    ttlAt: iso(env.expires_at),
    buildDocs: [],
    buildGuides: [],
    pathMap: [],
  };
}
