import { randomUUID } from 'node:crypto';
import {
  CI_JOB_TIMEOUT_MIN_DEFAULT,
  CI_RUN_CAPABILITY,
  CI_RUN_STARTED_CAPABILITY,
  type CiDefinition,
  type CiJobResult,
  type CiRunDto,
  type CiRunPayload,
  CiRunResultSchema,
  ciFilePath,
  streamId,
} from '@aom/shared';
import { projectScope, runnerActor, SYSTEM_ACTOR, userActor } from '../commands/common.ts';
import { vaultAudience } from '../commands/vaults.ts';
import type { Ctx } from '../context.ts';
import { exec, iso, one, type Queryable, type Row, rows } from '../db/sql.ts';
import { withAppendTx } from '../db/tx.ts';
import { completeCommand, enqueueRunnerCommand } from '../runner-gateway/commands-queue.ts';
import { wsServesOrgSql } from '../simulation/fit.ts';
import { NO_PROJECT_VAULT, projectVault } from './recipes.ts';

/**
 * CI runs: a repository's approved CI checks on one exact commit, sent to a workstation as `ci.run` and recorded per job.
 * Results are keyed by (project, CI file, commit, approved sha256): a passed or failed result for the same key is reused,
 * an `error` never is. This is the stable surface for the CI gate (`latestCiResult`, `requestCiRuns`, `onCiRunFinished`)
 * and for manual mode (`requestCiRun`).
 */

/** How long a `ci.run` waits to be picked up by its workstation. */
export const CI_RUN_DELIVERY_MS = 60 * 60 * 1000;
/** Start-up and services on top of the jobs' own limits. */
export const CI_RUN_SLACK_MS = 10 * 60 * 1000;
/**
 * How long a picked-up run may wait in the workstation's own CI queue before it starts. Only for a runner that reports
 * its start (`ci-run-started:1`): its deadline then moves to start + the run's own budget.
 */
export const CI_RUN_QUEUE_MS = 6 * 60 * 60 * 1000;

export type CiResultState =
  | { state: 'not_checked' }
  | { state: 'not_approved'; status: 'awaiting_approval' | 'changed' | 'removed' }
  | { state: 'none'; sha256: string }
  | { state: 'running' | 'passed' | 'failed' | 'error'; run: CiRunDto };

export type CiRunRequest = {
  projectId: string;
  repoId: string;
  /** A full sha. */
  commit: string;
  trigger: 'manual' | 'auto';
  /** Run even when the key already has a passed or failed result. */
  force?: boolean;
  by: string | null;
};

export type CiRunAnswer =
  | { kind: 'reused' | 'started' | 'in_flight'; run: CiRunDto }
  | { kind: 'not_checked' | 'not_approved'; message: string }
  | { kind: 'unavailable'; message: string };

interface RepoRow {
  id: string;
  name: string;
  remote_url_normalized: string;
  working_branch: string | null;
}

export async function ciRepo(db: Queryable, projectId: string, repoId: string): Promise<RepoRow | undefined> {
  return one<RepoRow>(
    db,
    `SELECT id, name, remote_url_normalized, working_branch FROM project_repos
      WHERE id=$1 AND project_id=$2 AND removed_at IS NULL`,
    [repoId, projectId],
  );
}

export function ciRunDto(row: Row, approvedSha256: string | null = null): CiRunDto {
  return {
    id: row.id,
    repoId: row.repo_id ?? null,
    repoName: row.repo_name,
    path: row.path,
    commit: row.commit,
    shortCommit: String(row.commit).slice(0, 7),
    definitionSha256: row.definition_sha256,
    current: approvedSha256 !== null && row.definition_sha256 === approvedSha256,
    trigger: row.trigger,
    status: row.status,
    error: row.error ?? null,
    // Per-test-file results are evidence for the CI comparison, not for the browser: only their count is sent.
    jobs: (Array.isArray(row.jobs) ? (row.jobs as CiJobResult[]) : []).map(
      ({ testFiles: _files, ...job }) => ({ ...job, ...(_files ? { testFileCount: _files.length } : {}) }),
    ) as CiJobResult[],
    workstationName: row.workstation_name ?? null,
    requestedAt: iso(row.requested_at) ?? '',
    finishedAt: iso(row.finished_at),
    durationMs: row.duration_ms ?? null,
  };
}

const RUN_SELECT = `SELECT r.*, w.name AS workstation_name FROM ci_runs r LEFT JOIN workstations w ON w.id = r.workstation_id`;

/** Not checked / not approved / the approved hash, from the repository's CI row. */
function definitionState(
  row: Row | undefined,
):
  | { state: 'not_checked' }
  | { state: 'not_approved'; status: 'awaiting_approval' | 'changed' | 'removed' }
  | { state: 'approved'; sha256: string; vaultCommit: string | null; definition: CiDefinition } {
  if (!row || (row.status === 'none' && !row.approved_sha256)) return { state: 'not_checked' };
  if (row.status === 'awaiting_approval' || row.status === 'changed' || row.status === 'removed')
    return { state: 'not_approved', status: row.status };
  if (row.status !== 'approved' || !row.approved_sha256 || !row.approved_parsed)
    return { state: 'not_checked' };
  return {
    state: 'approved',
    sha256: row.approved_sha256,
    vaultCommit: row.approved_commit ?? null,
    definition: row.approved_parsed as CiDefinition,
  };
}

/** The newest run for (repository, commit) with the CURRENT approved hash: a run with an older hash does not count. */
export async function latestCiResult(
  db: Queryable,
  projectId: string,
  repoId: string,
  commit: string,
): Promise<CiResultState> {
  const repo = await ciRepo(db, projectId, repoId);
  if (!repo) return { state: 'not_checked' };
  const path = ciFilePath(repo.name);
  const def = definitionState(
    await one(db, 'SELECT * FROM ci_definitions WHERE project_id=$1 AND path=$2', [projectId, path]),
  );
  if (def.state !== 'approved') return def;
  const run = await one(
    db,
    `${RUN_SELECT} WHERE r.project_id=$1 AND r.path=$2 AND r.commit=$3 AND r.definition_sha256=$4
      ORDER BY r.requested_at DESC LIMIT 1`,
    [projectId, path, commit, def.sha256],
  );
  if (!run) return { state: 'none', sha256: def.sha256 };
  return { state: run.status, run: ciRunDto(run, def.sha256) };
}

/** The workstation that runs CI for the project: the local vault's computer, else a capable one of the vault's audience. */
export async function ciRunWorkstation(
  db: Queryable,
  projectId: string,
  orgId: string,
): Promise<string | null> {
  const vault = await projectVault(db, projectId);
  if (!vault) return null;
  if (vault.storage === 'local') {
    const w = await one<{ id: string }>(
      db,
      `SELECT w.id FROM workstations w JOIN workstation_capabilities c ON c.workstation_id = w.id
        WHERE w.id=$1 AND w.status='active' AND $2 = ANY(c.capabilities)`,
      [vault.workstationId, CI_RUN_CAPABILITY],
    );
    return w?.id ?? null;
  }
  const audience = await vaultAudience(db, { org_id: orgId, project_id: projectId });
  const w = await one<{ id: string }>(
    db,
    `SELECT w.id FROM workstations w JOIN workstation_capabilities c ON c.workstation_id = w.id
      WHERE w.status='active' AND w.user_id = ANY($1::uuid[]) AND ${wsServesOrgSql('w', '$2::uuid')}
        AND $3 = ANY(c.capabilities)
      ORDER BY w.connected DESC, w.last_seen_at DESC NULLS LAST, w.paired_at LIMIT 1`,
    [audience, orgId, CI_RUN_CAPABILITY],
  );
  return w?.id ?? null;
}

export const NO_CI_WORKSTATION =
  'no computer of the project can run CI checks: it needs an up-to-date Guildwise on Linux with bubblewrap';

/** Asks for a CI run of one repository on one exact commit: reused, in flight, started, or why not. */
export async function requestCiRun(ctx: Ctx, r: CiRunRequest): Promise<CiRunAnswer> {
  const project = await one(ctx.pool, 'SELECT id, org_id, key FROM projects WHERE id=$1', [r.projectId]);
  if (!project) return { kind: 'unavailable', message: 'the project is gone' };
  const vault = await projectVault(ctx.pool, r.projectId);
  if (!vault) return { kind: 'unavailable', message: NO_PROJECT_VAULT };
  let ws: string | null = null;
  const answer = await withAppendTx(ctx.pool, async (tx): Promise<CiRunAnswer> => {
    const repo = await ciRepo(tx, r.projectId, r.repoId);
    if (!repo) return { kind: 'unavailable', message: 'this repository is not attached to the project' };
    const path = ciFilePath(repo.name);
    // FOR UPDATE: requests for one repository are serialized, so one key never gets two runs
    const row = await one(tx, 'SELECT * FROM ci_definitions WHERE project_id=$1 AND path=$2 FOR UPDATE', [
      r.projectId,
      path,
    ]);
    const def = definitionState(row);
    if (def.state === 'not_checked')
      return { kind: 'not_checked', message: `${repo.name} has no CI checks: it is not checked` };
    if (def.state === 'not_approved')
      return {
        kind: 'not_approved',
        message: `the CI checks of ${repo.name} wait for the Owner's approval: nothing ran`,
      };
    const key = [r.projectId, path, r.commit, def.sha256];
    const running = await one(
      tx,
      `${RUN_SELECT} WHERE r.project_id=$1 AND r.path=$2 AND r.commit=$3 AND r.definition_sha256=$4 AND r.status='running'
        ORDER BY r.requested_at DESC LIMIT 1`,
      key,
    );
    if (running) return { kind: 'in_flight', run: ciRunDto(running, def.sha256) };
    if (!r.force) {
      const done = await one(
        tx,
        `${RUN_SELECT} WHERE r.project_id=$1 AND r.path=$2 AND r.commit=$3 AND r.definition_sha256=$4
            AND r.status IN ('passed','failed')
          ORDER BY r.requested_at DESC LIMIT 1`,
        key,
      );
      if (done) return { kind: 'reused', run: ciRunDto(done, def.sha256) };
    }
    ws = await ciRunWorkstation(tx, r.projectId, project.org_id);
    if (!ws) return { kind: 'unavailable', message: NO_CI_WORKSTATION };
    const grantRows = await rows(
      tx,
      'SELECT job, secret FROM ci_secret_grants WHERE project_id=$1 AND path=$2',
      [r.projectId, path],
    );
    // only grants the approved definition still asks for
    const grants = grantRows
      .filter((g) => def.definition.jobs.some((j) => j.name === g.job && j.secrets.includes(g.secret)))
      .map((g) => ({ job: g.job as string, secret: g.secret as string }));
    const now = ctx.clock.now();
    const jobsMs = def.definition.jobs.reduce(
      (n, j) => n + (j.timeoutMin ?? CI_JOB_TIMEOUT_MIN_DEFAULT) * 60_000,
      0,
    );
    const runBudgetMs = jobsMs + CI_RUN_SLACK_MS;
    // A runner that reports its start: a generous queue deadline, replaced by start + budget when it starts. An older
    // runner never reports a start, so it keeps the deadline counted from the request.
    const reportsStart = !!(await one(
      tx,
      `SELECT 1 FROM workstation_capabilities WHERE workstation_id=$1 AND $2 = ANY(capabilities)`,
      [ws, CI_RUN_STARTED_CAPABILITY],
    ));
    const deadlineAt = new Date(
      now.getTime() + CI_RUN_DELIVERY_MS + runBudgetMs + (reportsStart ? CI_RUN_QUEUE_MS : 0),
    );
    const runId = randomUUID();
    const payload: CiRunPayload = {
      runId,
      projectId: r.projectId,
      projectKey: String(project.key ?? '').slice(0, 40),
      repo: {
        id: repo.id,
        name: repo.name,
        remoteUrlNormalized: repo.remote_url_normalized,
        workingBranch: repo.working_branch,
      },
      commit: r.commit,
      vault: { vaultId: vault.vaultId, storage: vault.storage, folder: vault.folder },
      vaultCommit: vault.storage === 'local' ? null : def.vaultCommit,
      path,
      sha256: def.sha256,
      grants,
    };
    const commandId = await enqueueRunnerCommand(
      tx,
      ws,
      'ci.run',
      payload as unknown as Record<string, unknown>,
      new Date(now.getTime() + CI_RUN_DELIVERY_MS),
    );
    await ctx.store.append(
      [
        {
          streamId: streamId.project(r.projectId),
          event: {
            type: 'CiRunRequested',
            payload: {
              runId,
              orgId: project.org_id,
              projectId: r.projectId,
              repoId: repo.id,
              repoName: repo.name,
              path,
              commit: r.commit,
              sha256: def.sha256,
              vaultCommit: payload.vaultCommit,
              trigger: r.trigger,
              workstationId: ws,
              commandId,
              by: r.by,
              deadlineAt: deadlineAt.toISOString(),
              runBudgetMs,
            },
          },
          actor: r.by ? userActor(r.by) : SYSTEM_ACTOR,
          scope: projectScope(project.org_id, r.projectId),
        },
      ],
      { tx },
    );
    const run = await one(tx, `${RUN_SELECT} WHERE r.id=$1`, [runId]);
    return { kind: 'started', run: ciRunDto(run as Row, def.sha256) };
  });
  if (answer.kind === 'started' && ws) {
    const target: string = ws;
    void Promise.resolve(ctx.services.gateway.deliverPending(target)).catch(() => undefined);
  }
  return answer;
}

/** One call for several repositories (the CI gate): each its own command, so the runner runs them in parallel. */
export async function requestCiRuns(ctx: Ctx, rs: CiRunRequest[]): Promise<CiRunAnswer[]> {
  const out: CiRunAnswer[] = [];
  for (const r of rs) out.push(await requestCiRun(ctx, r));
  return out;
}

/** Called after every finished run (passed, failed or error): re-checks the deploys of the project held by the CI gate. */
export async function onCiRunFinished(ctx: Ctx, projectId: string): Promise<void> {
  // imported here: the CI gate builds on this module
  const { reconcileCiHolds } = await import('./ci-gate.ts');
  await reconcileCiHolds(ctx, projectId);
  // after the gate: a manual check settles, and its failures go on the streak's fix cards
  const { settleManualChecks } = await import('./ci-manual.ts');
  await settleManualChecks(ctx, projectId);
}

async function finishRun(
  ctx: Ctx,
  run: Row,
  f: {
    outcome: 'passed' | 'failed' | 'error';
    error: string | null;
    jobs: CiJobResult[];
    durationMs: number | null;
    workstationId: string | null;
  },
): Promise<void> {
  await ctx.store.append([
    {
      streamId: streamId.project(run.project_id),
      event: {
        type: 'CiRunFinished',
        payload: {
          runId: run.id,
          orgId: run.org_id,
          projectId: run.project_id,
          outcome: f.outcome,
          error: f.error ? f.error.slice(0, 500) : null,
          jobs: f.jobs,
          durationMs: f.durationMs,
          workstationId: f.workstationId,
        },
      },
      actor: f.workstationId ? runnerActor(f.workstationId) : SYSTEM_ACTOR,
      scope: projectScope(run.org_id, run.project_id),
    },
  ]);
  if (run.requested_via) {
    // imported here: the maintenance re-run builds on this module
    const { logMaintenanceCiFinish } = await import('./ci-maintenance.ts');
    await logMaintenanceCiFinish(ctx.pool, run, f).catch((err) =>
      ctx.log.warn({ err }, 'writing the maintenance CI result to the DevOps log failed'),
    );
  }
  await onCiRunFinished(ctx, run.project_id).catch((err) =>
    ctx.log.warn({ err }, 'CI run finished hook failed'),
  );
}

/** The workstation's answer to `ci.run` (ok:false: the runner could not take the command at all). */
export async function applyCiRunResult(
  ctx: Ctx,
  workstationId: string,
  commandId: string,
  payload: unknown,
  ok: boolean,
  result: unknown,
  error?: string,
): Promise<void> {
  await completeCommand(ctx.pool, commandId, true, undefined, ctx.clock.now());
  const runId = (payload as { runId?: unknown } | null)?.runId;
  const run =
    typeof runId === 'string'
      ? await one(ctx.pool, `SELECT * FROM ci_runs WHERE id=$1`, [runId])
      : await one(ctx.pool, `SELECT * FROM ci_runs WHERE command_id=$1`, [commandId]);
  if (!run || run.status !== 'running') return;
  if (!ok) {
    await finishRun(ctx, run, {
      outcome: 'error',
      error: `the workstation could not run it: ${error ?? 'unknown error'}`,
      jobs: [],
      durationMs: null,
      workstationId,
    });
    return;
  }
  const parsed = CiRunResultSchema.safeParse(result);
  if (!parsed.success || parsed.data.runId !== run.id) {
    await finishRun(ctx, run, {
      outcome: 'error',
      error: "the workstation's answer could not be read",
      jobs: [],
      durationMs: null,
      workstationId,
    });
    return;
  }
  await finishRun(ctx, run, {
    outcome: parsed.data.outcome,
    error: parsed.data.error,
    jobs: parsed.data.jobs,
    durationMs: parsed.data.durationMs,
    workstationId,
  });
}

/** `ci.progress` from the workstation: the run left its CI queue, so its deadline now counts from here (server clock). */
export async function applyCiRunProgress(
  ctx: Ctx,
  workstationId: string,
  msg: { runId: string; phase: string },
): Promise<void> {
  if (msg.phase !== 'started') return;
  const run = await one(
    ctx.pool,
    `SELECT id, org_id, project_id, run_budget_ms FROM ci_runs
      WHERE id=$1 AND status='running' AND workstation_id=$2 AND started_at IS NULL`,
    [msg.runId, workstationId],
  );
  if (!run) return;
  const deadlineAt =
    run.run_budget_ms == null
      ? null
      : new Date(ctx.clock.now().getTime() + Number(run.run_budget_ms)).toISOString();
  await ctx.store.append([
    {
      streamId: streamId.project(run.project_id),
      event: {
        type: 'CiRunStarted',
        payload: { runId: run.id, orgId: run.org_id, projectId: run.project_id, workstationId, deadlineAt },
      },
      actor: runnerActor(workstationId),
      scope: projectScope(run.org_id, run.project_id),
    },
  ]);
}

/**
 * A running run past its deadline (the queue deadline until the workstation reports its start, then start + budget), or
 * one whose command was never picked up before it expired: closed as `error` with the reason, its command failed.
 */
export async function sweepStaleCiRuns(ctx: Ctx): Promise<number> {
  const now = ctx.clock.now();
  const stale = await rows(
    ctx.pool,
    `SELECT r.*, w.name AS workstation_name, c.status AS command_status, c.attempts AS command_attempts,
            EXISTS (SELECT 1 FROM workstation_capabilities wc
                     WHERE wc.workstation_id = r.workstation_id AND $2 = ANY(wc.capabilities)) AS reports_start
       FROM ci_runs r
       LEFT JOIN workstations w ON w.id = r.workstation_id
       LEFT JOIN runner_commands c ON c.id = r.command_id
      WHERE r.status='running'
        AND (r.deadline_at < $1 OR (r.started_at IS NULL AND c.status='pending' AND c.attempts = 0 AND c.expires_at < $1))`,
    [now, CI_RUN_STARTED_CAPABILITY],
  );
  for (const r of stale) {
    const computer = r.workstation_name ?? 'the workstation';
    const pickedUp = r.command_status && (r.command_status !== 'pending' || r.command_attempts > 0);
    await finishRun(ctx, r, {
      outcome: 'error',
      error: !pickedUp
        ? `${computer} never picked it up`
        : r.started_at || !r.reports_start
          ? `no answer from ${computer} in time`
          : `${computer} did not start it in time (it waited in its CI queue)`,
      jobs: [],
      durationMs: null,
      workstationId: null,
    });
    await exec(
      ctx.pool,
      `UPDATE runner_commands SET status='failed', last_error='expired' WHERE id=$1 AND status IN ('pending','sent')`,
      [r.command_id],
    );
  }
  return stale.length;
}

/** The newest run per CI file of a project (any commit), for the Environments page. */
export async function latestCiRunsByPath(db: Queryable, projectId: string): Promise<Map<string, Row>> {
  const rs = await rows(
    db,
    `SELECT DISTINCT ON (r.path) r.*, w.name AS workstation_name FROM ci_runs r
       LEFT JOIN workstations w ON w.id = r.workstation_id
      WHERE r.project_id=$1 ORDER BY r.path, r.requested_at DESC`,
    [projectId],
  );
  return new Map(rs.map((r) => [r.path as string, r]));
}

/** Run history (newest first). */
export async function listCiRuns(
  db: Queryable,
  projectId: string,
  repoId: string | null,
  limit: number,
  /** The public API's keyset page: after this run, with the id as tie-breaker, and no cap of 50. */
  page?: { afterId: string | null },
): Promise<CiRunDto[]> {
  let path: string | null = null;
  if (repoId) {
    const repo = await ciRepo(db, projectId, repoId);
    if (!repo) return [];
    path = ciFilePath(repo.name);
  }
  const [rs, defs] = await Promise.all([
    rows(
      db,
      page
        ? `${RUN_SELECT} WHERE r.project_id=$1 AND ($2::text IS NULL OR r.path=$2)
             AND ($4::uuid IS NULL OR (r.requested_at, r.id) < (SELECT x.requested_at, x.id FROM ci_runs x WHERE x.id=$4 AND x.project_id=$1))
            ORDER BY r.requested_at DESC, r.id DESC LIMIT $3`
        : `${RUN_SELECT} WHERE r.project_id=$1 AND ($2::text IS NULL OR r.path=$2) ORDER BY r.requested_at DESC LIMIT $3`,
      page
        ? [projectId, path, Math.max(1, limit), page.afterId]
        : [projectId, path, Math.min(50, Math.max(1, limit))],
    ),
    rows(db, 'SELECT path, approved_sha256 FROM ci_definitions WHERE project_id=$1', [projectId]),
  ]);
  const approved = new Map(defs.map((d) => [d.path as string, (d.approved_sha256 as string | null) ?? null]));
  return rs.map((r) => ciRunDto(r, approved.get(r.path) ?? null));
}
