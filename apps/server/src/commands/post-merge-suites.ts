import { randomUUID } from 'node:crypto';
import {
  failingTestLabel,
  knownFailureOf,
  knownFailuresOf,
  LocalTestServicesSchema,
  POST_MERGE_DELIVERY_MS,
  POST_MERGE_QUEUE_MS,
  POST_MERGE_SLACK_MS,
  POST_MERGE_UNITS_CAPABILITY,
  type PostMergeReasonKind,
  type PostMergeRepo,
  type PostMergeRunPayload,
  PostMergeRunResultSchema,
  type PostMergeRunsResponse,
  type PostMergeSuiteResult,
  PostMergeSuiteResultSchema,
  postMergeVerdict,
  streamId,
  unitSuites,
} from '@aom/shared';
import type { Ctx } from '../context.ts';
import { exec, iso, one, type Queryable, type Row, rows } from '../db/sql.ts';
import { type Tx, withAppendTx } from '../db/tx.ts';
import type { AppendInput } from '../eventstore/types.ts';
import { completeCommand, enqueueRunnerCommand } from '../runner-gateway/commands-queue.ts';
import { projectScope, runnerActor, SYSTEM_ACTOR } from './common.ts';
import { integrationTestsOf } from './integration-tests.ts';
import { applyPostMergeOutcome } from './post-merge-bugs.ts';
import { projectWorkstations } from './workstation-setup.ts';

/**
 * The full unit run after a merge: every confirmed unit suite of the merged repository, run whole on the merged head by a
 * workstation of the project (`postmerge.run`). Coalesced per repository and branch: at most one running and one waiting
 * run (unique partial indexes); merges during a run fold into the waiting one, which always holds the newest head. It
 * never holds a card, a finalize or a release.
 */

/** A merge that landed: what the finalize remembers for the run. */
export interface PostMergeMerge {
  orgId: string;
  projectId: string;
  repoId: string;
  branch: string;
  cardId: string;
  /** The merge commit; null: the branch tip when the run starts. */
  commit: string | null;
  /** The merging workstation: the preferred one to run it. */
  workstationId: string | null;
}

/** What a finished run hands to the next step (bug cards and Desk items). */
export interface PostMergeRunOutcome {
  runId: string;
  orgId: string;
  projectId: string;
  repoId: string;
  repoName: string;
  branch: string;
  /** What was checked out. */
  commit: string | null;
  cardId: string;
  cardIds: string[];
  /** The workstation the run went to (null: it never reached one). */
  workstationId: string | null;
  workstationName: string | null;
  /** Set when the whole run did not run: `kind` tells transient ones (never_picked_up, interrupted) apart. */
  runError: { reason: string; kind: string } | null;
  suites: PostMergeSuiteResult[];
}

/**
 * Called once per finished run (done or not_run, never cancelled), after its results are stored: failing suites become
 * bug cards (or a comment on the open one), suites that could not run become a Desk item (post-merge-bugs.ts).
 */
export async function onPostMergeRunFinished(ctx: Ctx, o: PostMergeRunOutcome): Promise<void> {
  await applyPostMergeOutcome(ctx, o);
}

const lockKey = (repoId: string, branch: string): string => `post-merge:${repoId}:${branch}`;
const lock = (tx: Queryable, repoId: string, branch: string) =>
  exec(tx, 'SELECT pg_advisory_xact_lock(hashtext($1))', [lockKey(repoId, branch)]);

const NO_WORKSTATION =
  'no workstation of the project can run the unit suites after a merge (it needs an up-to-date runner)';

/** Queues the run of a merge (or folds it into the waiting one); sends it at once when nothing runs. */
export async function queuePostMergeRun(ctx: Ctx, m: PostMergeMerge): Promise<void> {
  const sent: string[] = [];
  await withAppendTx(ctx.pool, async (tx) => {
    await lock(tx, m.repoId, m.branch);
    const project = await one(tx, 'SELECT post_merge_units, integration_tests FROM projects WHERE id=$1', [
      m.projectId,
    ]);
    if (!project || project.post_merge_units === false) return;
    if (unitSuites(integrationTestsOf(project), m.repoId).length === 0) return;
    const waiting = await one(
      tx,
      `SELECT id FROM post_merge_runs WHERE project_id=$1 AND repo_id=$2 AND branch=$3 AND status='waiting'`,
      [m.projectId, m.repoId, m.branch],
    );
    const scope = projectScope(m.orgId, m.projectId);
    if (waiting) {
      await ctx.store.append(
        [
          {
            streamId: streamId.project(m.projectId),
            event: {
              type: 'PostMergeRunCoalesced',
              payload: {
                runId: waiting.id,
                projectId: m.projectId,
                cardId: m.cardId,
                commit: m.commit,
                workstationHint: m.workstationId,
              },
            },
            actor: SYSTEM_ACTOR,
            scope,
          },
        ],
        { tx },
      );
      return;
    }
    await ctx.store.append(
      [
        {
          streamId: streamId.project(m.projectId),
          event: {
            type: 'PostMergeRunQueued',
            payload: {
              runId: randomUUID(),
              orgId: m.orgId,
              projectId: m.projectId,
              repoId: m.repoId,
              branch: m.branch,
              cardId: m.cardId,
              commit: m.commit,
              workstationHint: m.workstationId,
              requestedAt: ctx.clock.now().toISOString(),
            },
          },
          actor: SYSTEM_ACTOR,
          scope,
        },
      ],
      { tx },
    );
    const ws = await dispatchWaiting(ctx, tx, m.projectId, m.repoId, m.branch);
    if (ws) sent.push(ws);
  });
  deliver(ctx, sent);
}

function deliver(ctx: Ctx, wss: string[]): void {
  for (const ws of wss) void Promise.resolve(ctx.services.gateway.deliverPending(ws)).catch(() => undefined);
}

async function capableWorkstation(
  tx: Queryable,
  projectId: string,
  hint: string | null,
): Promise<string | null> {
  const capable = async (id: string) =>
    !!(await one(
      tx,
      `SELECT 1 FROM workstations w JOIN workstation_capabilities c ON c.workstation_id = w.id
        WHERE w.id=$1 AND w.status='active' AND $2 = ANY(c.capabilities)`,
      [id, POST_MERGE_UNITS_CAPABILITY],
    ));
  if (hint && (await capable(hint))) return hint;
  for (const w of await projectWorkstations(tx, projectId)) if (await capable(w.id)) return w.id as string;
  return null;
}

/**
 * Sends the waiting run of (project, repository, branch) when none runs. Returns the workstation it went to. Must run
 * under the repository and branch lock.
 */
export async function dispatchWaiting(
  ctx: Ctx,
  tx: Tx,
  projectId: string,
  repoId: string,
  branch: string,
): Promise<string | null> {
  const running = await one(
    tx,
    `SELECT 1 FROM post_merge_runs WHERE project_id=$1 AND repo_id=$2 AND branch=$3 AND status='running'`,
    [projectId, repoId, branch],
  );
  if (running) return null;
  const run = await one(
    tx,
    `SELECT * FROM post_merge_runs WHERE project_id=$1 AND repo_id=$2 AND branch=$3 AND status='waiting'`,
    [projectId, repoId, branch],
  );
  if (!run) return null;
  const project = await one(tx, 'SELECT * FROM projects WHERE id=$1', [projectId]);
  const repo = await one(
    tx,
    'SELECT id, name, remote_url_normalized, project_path FROM project_repos WHERE id=$1 AND removed_at IS NULL',
    [repoId],
  );
  const suites = project ? unitSuites(integrationTestsOf(project), repoId) : [];
  const finish = (status: 'not_run' | 'cancelled', reasonKind: PostMergeReasonKind, reason: string) =>
    appendFinished(ctx, tx, run, { status, reasonKind, reason, ranCommit: null, suites: [] });
  if (!project || project.post_merge_units === false || !repo || suites.length === 0) {
    await finish(
      'cancelled',
      'setting_off',
      'the unit suites after a merge are switched off for the project',
    );
    return null;
  }
  const ws = await capableWorkstation(tx, projectId, run.workstation_id ?? null);
  if (!ws) {
    await finish('not_run', 'no_workstation', NO_WORKSTATION);
    const outcome = await postMergeRunOutcome(tx, run.id);
    if (outcome) void onPostMergeRunFinished(ctx, outcome).catch(() => undefined);
    return null;
  }
  const now = ctx.clock.now();
  const runBudgetMs = suites.reduce((n, s) => n + s.timeoutMin * 60_000, 0) + POST_MERGE_SLACK_MS;
  const deadlineAt = new Date(now.getTime() + POST_MERGE_DELIVERY_MS + POST_MERGE_QUEUE_MS + runBudgetMs);
  const payload: PostMergeRunPayload = {
    runId: run.id,
    projectId,
    projectKey: String(project.key ?? '').slice(0, 40),
    repo: { id: repo.id, name: repo.name, remoteUrlNormalized: repo.remote_url_normalized },
    branch,
    commit: run.commit ?? null,
    suites,
    testServices: LocalTestServicesSchema.safeParse(project.test_services).data ?? [],
    ...(repo.project_path ? { projectPath: repo.project_path as string } : {}),
  };
  const commandId = await enqueueRunnerCommand(
    tx,
    ws,
    'postmerge.run',
    payload as unknown as Record<string, unknown>,
    new Date(now.getTime() + POST_MERGE_DELIVERY_MS),
  );
  await ctx.store.append(
    [
      {
        streamId: streamId.project(projectId),
        event: {
          type: 'PostMergeRunDispatched',
          payload: {
            runId: run.id,
            projectId,
            workstationId: ws,
            commandId,
            runBudgetMs,
            deadlineAt: deadlineAt.toISOString(),
            at: now.toISOString(),
          },
        },
        actor: SYSTEM_ACTOR,
        scope: projectScope(run.org_id, projectId),
      },
    ],
    { tx },
  );
  return ws;
}

async function appendFinished(
  ctx: Ctx,
  tx: Tx,
  run: Row,
  f: {
    status: 'done' | 'not_run' | 'cancelled';
    reasonKind: PostMergeReasonKind | null;
    reason: string | null;
    ranCommit: string | null;
    suites: PostMergeSuiteResult[];
  },
  workstationId: string | null = null,
): Promise<void> {
  const ev: AppendInput = {
    streamId: streamId.project(run.project_id),
    event: {
      type: 'PostMergeRunFinished',
      payload: {
        runId: run.id,
        projectId: run.project_id,
        status: f.status,
        ranCommit: f.ranCommit,
        reason: f.reason ? f.reason.slice(0, 500) : null,
        reasonKind: f.reasonKind,
        suites: f.suites,
        at: ctx.clock.now().toISOString(),
      },
    },
    actor: workstationId ? runnerActor(workstationId) : SYSTEM_ACTOR,
    scope: projectScope(run.org_id, run.project_id),
  };
  await ctx.store.append([ev], { tx });
}

/** Ends a running run and sends the waiting one of its repository and branch, in one transaction; then the hook. */
async function finishAndNext(
  ctx: Ctx,
  runId: string,
  f: Parameters<typeof appendFinished>[3],
  workstationId: string | null,
): Promise<void> {
  const sent: string[] = [];
  let finished = false;
  await withAppendTx(ctx.pool, async (tx) => {
    const head = await one(tx, 'SELECT repo_id, branch FROM post_merge_runs WHERE id=$1', [runId]);
    if (!head) return;
    await lock(tx, head.repo_id, head.branch);
    const run = await one(tx, 'SELECT * FROM post_merge_runs WHERE id=$1', [runId]);
    if (!run || run.status !== 'running') return;
    await appendFinished(ctx, tx, run, f, workstationId);
    finished = true;
    const ws = await dispatchWaiting(ctx, tx, run.project_id, run.repo_id, run.branch);
    if (ws) sent.push(ws);
  });
  deliver(ctx, sent);
  if (!finished) return;
  const outcome = await postMergeRunOutcome(ctx.pool, runId);
  if (outcome)
    await onPostMergeRunFinished(ctx, outcome).catch((err) =>
      ctx.log.warn({ err, runId }, 'post-merge run finished hook failed'),
    );
}

/** The workstation's answer to `postmerge.run` (ok:false: it could not take the command at all). */
export async function applyPostMergeRunResult(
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
      ? await one(ctx.pool, 'SELECT id, status FROM post_merge_runs WHERE id=$1', [runId])
      : await one(ctx.pool, 'SELECT id, status FROM post_merge_runs WHERE command_id=$1', [commandId]);
  if (!run || run.status !== 'running') return;
  const parsed = PostMergeRunResultSchema.safeParse(result);
  if (!ok || !parsed.success || parsed.data.runId !== run.id) {
    await finishAndNext(
      ctx,
      run.id,
      {
        status: 'not_run',
        reasonKind: 'runner_error',
        reason: !ok
          ? `the workstation could not run it: ${error ?? 'unknown error'}`
          : "the workstation's answer could not be read",
        ranCommit: null,
        suites: [],
      },
      workstationId,
    );
    return;
  }
  const r = parsed.data;
  await finishAndNext(
    ctx,
    run.id,
    { status: r.status, reasonKind: r.reasonKind, reason: r.reason, ranCommit: r.commit, suites: r.suites },
    workstationId,
  );
}

/** `postmerge.progress started`: the workstation was idle and started; the deadline now counts from here. */
export async function applyPostMergeRunProgress(
  ctx: Ctx,
  workstationId: string,
  msg: { runId: string; phase: string },
): Promise<void> {
  if (msg.phase !== 'started') return;
  const run = await one(
    ctx.pool,
    `SELECT id, org_id, project_id, run_budget_ms FROM post_merge_runs
      WHERE id=$1 AND status='running' AND workstation_id=$2 AND started_at IS NULL`,
    [msg.runId, workstationId],
  );
  if (!run) return;
  const now = ctx.clock.now();
  await ctx.store.append([
    {
      streamId: streamId.project(run.project_id),
      event: {
        type: 'PostMergeRunStarted',
        payload: {
          runId: run.id,
          projectId: run.project_id,
          workstationId,
          deadlineAt: new Date(now.getTime() + Number(run.run_budget_ms ?? 0)).toISOString(),
          at: now.toISOString(),
        },
      },
      actor: runnerActor(workstationId),
      scope: projectScope(run.org_id, run.project_id),
    },
  ]);
}

/**
 * A running run past its deadline, or whose command expired without being picked up: not run, its command failed, and
 * the waiting run of that repository and branch goes next.
 */
export async function sweepStalePostMergeRuns(ctx: Ctx): Promise<number> {
  const now = ctx.clock.now();
  const stale = await rows(
    ctx.pool,
    `SELECT r.id, r.command_id, r.started_at, w.name AS workstation_name, c.status AS command_status,
            c.attempts AS command_attempts
       FROM post_merge_runs r
       LEFT JOIN workstations w ON w.id = r.workstation_id
       LEFT JOIN runner_commands c ON c.id = r.command_id
      WHERE r.status='running'
        AND (r.deadline_at < $1 OR (r.started_at IS NULL AND c.status='pending' AND c.attempts = 0 AND c.expires_at < $1))`,
    [now],
  );
  for (const r of stale) {
    const computer = r.workstation_name ?? 'the workstation';
    const pickedUp = r.command_status && (r.command_status !== 'pending' || r.command_attempts > 0);
    await finishAndNext(
      ctx,
      r.id,
      {
        status: 'not_run',
        reasonKind: pickedUp ? 'timed_out' : 'never_picked_up',
        reason: pickedUp ? `no answer from ${computer} in time` : `${computer} never picked it up`,
        ranCommit: null,
        suites: [],
      },
      null,
    );
    await exec(
      ctx.pool,
      `UPDATE runner_commands SET status='failed', last_error='expired' WHERE id=$1 AND status IN ('pending','sent')`,
      [r.command_id],
    );
  }
  return stale.length;
}

/** The outcome of a finished run, built from its row (the hook's input). */
export async function postMergeRunOutcome(db: Queryable, runId: string): Promise<PostMergeRunOutcome | null> {
  const r = await one(
    db,
    `SELECT r.*, pr.name AS repo_name, w.name AS workstation_name FROM post_merge_runs r
       LEFT JOIN project_repos pr ON pr.id = r.repo_id
       LEFT JOIN workstations w ON w.id = r.workstation_id
      WHERE r.id=$1`,
    [runId],
  );
  if (!r || (r.status !== 'done' && r.status !== 'not_run')) return null;
  return {
    runId: r.id,
    orgId: r.org_id,
    projectId: r.project_id,
    repoId: r.repo_id,
    repoName: r.repo_name ?? '',
    branch: r.branch,
    commit: r.ran_commit ?? null,
    cardId: r.card_id,
    cardIds: (r.card_ids ?? []) as string[],
    workstationId: r.workstation_id ?? null,
    workstationName: r.workstation_name ?? null,
    runError:
      r.status === 'not_run'
        ? { reason: r.reason ?? 'it did not run', kind: r.reason_kind ?? 'runner_error' }
        : null,
    suites: suitesOf(r.suites),
  };
}

function suitesOf(raw: unknown): PostMergeSuiteResult[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((s) => {
    const p = PostMergeSuiteResultSchema.safeParse(s);
    return p.success ? [p.data] : [];
  });
}

/** `GET /api/projects/:id/post-merge-runs`: the latest result per repository (and branch), and what runs now. */
export async function postMergeRunsOf(db: Queryable, projectId: string): Promise<PostMergeRunsResponse> {
  const project = await one(
    db,
    'SELECT post_merge_units, post_merge_known_failures, working_branch FROM projects WHERE id=$1',
    [projectId],
  );
  const knownList = knownFailuresOf(project?.post_merge_known_failures);
  const repos = await rows(
    db,
    'SELECT id, name, working_branch FROM project_repos WHERE project_id=$1 AND removed_at IS NULL ORDER BY name',
    [projectId],
  );
  const runs = await rows(
    db,
    `SELECT DISTINCT ON (r.repo_id, r.branch, r.status IN ('waiting','running'))
            r.*, w.name AS workstation_name, c.ref AS card_ref
       FROM post_merge_runs r
       LEFT JOIN workstations w ON w.id = r.workstation_id
       LEFT JOIN cards c ON c.id = r.card_id
      WHERE r.project_id=$1 AND r.status <> 'cancelled'
      ORDER BY r.repo_id, r.branch, r.status IN ('waiting','running'),
               (r.status = 'running') DESC, COALESCE(r.finished_at, r.requested_at) DESC`,
    [projectId],
  );
  const allCards = [...new Set(runs.flatMap((r) => (r.card_ids ?? []) as string[]))];
  const refs = new Map(
    (allCards.length
      ? await rows(db, 'SELECT id, ref FROM cards WHERE id = ANY($1::uuid[])', [allCards])
      : []
    ).map((c) => [c.id as string, c.ref as string]),
  );
  const out: PostMergeRepo[] = [];
  for (const repo of repos) {
    const working = (repo.working_branch as string | null) ?? (project?.working_branch as string) ?? 'main';
    const branches = [
      working,
      ...new Set(runs.filter((r) => r.repo_id === repo.id).map((r) => r.branch as string)),
    ];
    for (const branch of [...new Set(branches)]) {
      const mine = runs.filter((r) => r.repo_id === repo.id && r.branch === branch);
      if (branch !== working && mine.length === 0) continue;
      const fin = mine.find((r) => r.status === 'done' || r.status === 'not_run');
      const cur = mine.find((r) => r.status === 'running') ?? mine.find((r) => r.status === 'waiting');
      const suites = fin ? suitesOf(fin.suites) : [];
      const knownOf = (s: PostMergeSuiteResult, t: { file: string; name: string }) =>
        knownFailureOf(knownList, repo.id, s.name, t)?.reason ?? null;
      // a suite that fails only in known environment-only tests counts as passed for the verdict
      const judged = suites.map((s) =>
        s.outcome === 'failed' && s.failing.length > 0 && s.failing.every((t) => knownOf(s, t))
          ? { outcome: 'passed' as const }
          : { outcome: s.outcome },
      );
      out.push({
        repoId: repo.id,
        repoName: repo.name,
        branch,
        latest: fin
          ? {
              runId: fin.id,
              status: fin.status,
              verdict: postMergeVerdict(fin.status, judged),
              commit: fin.ran_commit ?? fin.commit ?? null,
              shortCommit:
                fin.ran_commit || fin.commit ? String(fin.ran_commit ?? fin.commit).slice(0, 7) : null,
              cardRef: fin.card_ref ?? null,
              cardRefs: ((fin.card_ids ?? []) as string[]).flatMap((id) =>
                refs.has(id) ? [refs.get(id)!] : [],
              ),
              workstationName: fin.workstation_name ?? null,
              finishedAt: iso(fin.finished_at),
              reason: fin.reason ?? null,
              suites: suites.map((s) => ({
                name: s.name,
                outcome: s.outcome,
                reason: s.reason,
                passed: s.passed,
                failed: s.failed,
                skipped: s.skipped,
                durationMs: s.durationMs,
                failing: s.failing
                  .slice(0, 20)
                  .map((t) => ({ label: failingTestLabel(t), known: knownOf(s, t) })),
                known: s.failing.filter((t) => knownOf(s, t)).length,
              })),
            }
          : null,
        current: cur
          ? {
              status: cur.status,
              commit: cur.commit ?? null,
              cardRef: cur.card_ref ?? null,
              startedAt: iso(cur.started_at),
            }
          : null,
      });
    }
  }
  return { enabled: project?.post_merge_units !== false, repos: out };
}
