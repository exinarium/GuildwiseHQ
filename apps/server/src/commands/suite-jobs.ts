import { randomUUID } from 'node:crypto';
import {
  EXCLUSION_REASON_TEXT,
  excludedUnitSuites,
  isSuiteCard,
  LocalTestServicesSchema,
  REGRESSION_PART_LABEL,
  type RegressionScopeReport,
  RegressionScopeReportSchema,
  SUITE_JOB_CAPABILITY,
  SUITE_JOB_MAX_ATTEMPTS,
  SUITE_JOB_SCOPE_CAPABILITY,
  type SuiteJobE2eSuite,
  type SuiteJobPayload,
  SuiteJobProgressPayloadSchema,
  SuiteJobResultSchema,
  type SuiteJobSummary,
  type SuiteJobVerdict,
  streamId,
  nothingCouldRunReason,
  suiteJobVerdict,
} from '@aom/shared';
import type { Ctx } from '../context.ts';
import { exec, iso, one, type Queryable, type Row, rows } from '../db/sql.ts';
import { type Tx, withAppendTx } from '../db/tx.ts';
import { completeCommand, enqueueRunnerCommand } from '../runner-gateway/commands-queue.ts';
import { cardMessage, projectScope, runnerActor, SYSTEM_ACTOR } from './common.ts';
import { integrationTestsOf } from './integration-tests.ts';
import { effectiveScope } from './regression-scope.ts';
import { projectWorkstations } from './workstation-setup.ts';

/**
 * The regression suite job (docs/investigations/GWP-383): every suite card (a full suite or a regression run) gets a job
 * that a capable workstation runs outside any agent shift, in batches (`suite.run`). The tester claims the card only when
 * its job is final (`dispatcher/candidates.ts`) and reads the results; a lost job is sent again with `resume` up to
 * `SUITE_JOB_MAX_ATTEMPTS` times and is never reported as passed.
 */

export const SUITE_JOB_DELIVERY_MS = 2 * 60 * 60_000;
export const SUITE_JOB_QUEUE_MS = 6 * 60 * 60_000;
export const SUITE_JOB_SLACK_MS = 15 * 60_000;

const OLD_RUNNER_NOTE = 'is too old to run the suite as a job';
const OLD_RUNNER_TEXT = `The Guildwise app on the computer of this project ${OLD_RUNNER_NOTE}; update it. A tester runs the suite itself meanwhile.`;

const deliver = (ctx: Ctx, ws: string | null) => {
  if (ws) void Promise.resolve(ctx.services.gateway.deliverPending(ws)).catch(() => undefined);
};

async function capableWorkstation(
  tx: Queryable,
  projectId: string,
  hint: string | null,
): Promise<string | null> {
  const capable = async (id: string, cap: string) =>
    !!(await one(
      tx,
      `SELECT 1 FROM workstations w JOIN workstation_capabilities c ON c.workstation_id = w.id
        WHERE w.id=$1 AND w.status='active' AND $2 = ANY(c.capabilities)`,
      [id, cap],
    ));
  // a computer that applies "What the regression runs" is preferred over one that only runs the whole suite
  for (const cap of [SUITE_JOB_SCOPE_CAPABILITY, SUITE_JOB_CAPABILITY]) {
    if (hint && (await capable(hint, cap))) return hint;
    for (const w of await projectWorkstations(tx, projectId))
      if (await capable(w.id, cap)) return w.id as string;
  }
  return null;
}

/** Suite cards without a job get one (all start routes end in such a card). Returns how many jobs were queued. */
export async function suiteJobPass(ctx: Ctx): Promise<number> {
  const cards = await rows(
    ctx.pool,
    `SELECT c.id FROM cards c
      WHERE c.card_type = 'regression' AND c.origin IN ('full_suite','regression') AND c.stage = 'test'
        AND c.status = 'queued' AND c.claim_id IS NULL AND c.repo_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM suite_jobs j WHERE j.card_id = c.id)
      ORDER BY c.created_at LIMIT 20`,
  );
  let n = 0;
  for (const c of cards) {
    let ws: string | null = null;
    await withAppendTx(ctx.pool, async (tx) => {
      const card = await one(tx, 'SELECT * FROM cards WHERE id=$1 FOR UPDATE', [c.id]);
      if (!card || !isSuiteCard(card.card_type, card.origin) || card.status !== 'queued' || card.claim_id)
        return;
      if (await one(tx, 'SELECT 1 FROM suite_jobs WHERE card_id=$1', [card.id])) return;
      const target = await capableWorkstation(tx, card.project_id, card.home_workstation_id ?? null);
      if (!target) {
        // an older runner: the card runs the old way (a tester shift runs the suite); one note on the card says why
        const noted = await one(
          tx,
          `SELECT 1 FROM thread_messages WHERE thread_id=$1 AND author_kind='system' AND body LIKE $2 LIMIT 1`,
          [card.id, `%${OLD_RUNNER_NOTE}%`],
        );
        if (!noted)
          await ctx.store.append([cardMessage(card, { kind: 'system' }, 'system', OLD_RUNNER_TEXT)], { tx });
        return;
      }
      const repo = await one(tx, 'SELECT * FROM project_repos WHERE id=$1 AND removed_at IS NULL', [
        card.repo_id,
      ]);
      const project = await one(tx, 'SELECT working_branch FROM projects WHERE id=$1', [card.project_id]);
      if (!repo) return;
      const jobId = randomUUID();
      const now = ctx.clock.now();
      await ctx.store.append(
        [
          {
            streamId: streamId.project(card.project_id),
            event: {
              type: 'SuiteJobQueued',
              payload: {
                jobId,
                orgId: card.org_id,
                projectId: card.project_id,
                repoId: repo.id,
                cardId: card.id,
                branch: String(card.base_branch ?? repo.working_branch ?? project?.working_branch ?? 'main'),
                jobTimeoutMs: ctx.config.suiteJobTimeoutMinutes * 60_000,
                queuedAt: now.toISOString(),
              },
            },
            actor: SYSTEM_ACTOR,
            scope: projectScope(card.org_id, card.project_id),
          },
        ],
        { tx },
      );
      ws = await dispatchSuiteJob(ctx, tx, jobId, target, false);
      n++;
    });
    deliver(ctx, ws);
  }
  return n;
}

/** Does CI cover this repository's tests (an approved CI definition exists)? False when unknown. */
async function ciKnownFor(db: Queryable, projectId: string, repoName: string): Promise<boolean> {
  return !!(await one(
    db,
    `SELECT 1 FROM ci_definitions WHERE project_id=$1 AND repo_name=$2 AND status='approved' LIMIT 1`,
    [projectId, repoName],
  ));
}

/** What the server knows about the run when the runner did not report it: the scope and the unit suites it filtered. */
async function serverScopeReport(
  tx: Queryable,
  job: Row,
  notApplied: string | null,
): Promise<RegressionScopeReport> {
  const project = await one(tx, 'SELECT * FROM projects WHERE id=$1', [job.project_id]);
  const card = await one(tx, 'SELECT fields FROM cards WHERE id=$1', [job.card_id]);
  const repo = await one(tx, 'SELECT name FROM project_repos WHERE id=$1', [job.repo_id]);
  const scope = effectiveScope(card ?? {}, project);
  const excluded = excludedUnitSuites(
    integrationTestsOf(project),
    job.repo_id,
    scope,
    await ciKnownFor(tx, job.project_id, repo?.name ?? ''),
  );
  return RegressionScopeReportSchema.parse({
    scope,
    ran: [],
    ranAsSetup: [],
    excluded,
    ...(notApplied ? { notApplied } : {}),
  });
}

/** Builds the `suite.run` payload and sends it. Must run in a transaction that holds the card. */
export async function dispatchSuiteJob(
  ctx: Ctx,
  tx: Tx,
  jobId: string,
  ws: string,
  resume: boolean,
): Promise<string> {
  const job = await one(tx, 'SELECT * FROM suite_jobs WHERE id=$1', [jobId]);
  if (!job) throw new Error('unknown suite job');
  const project = await one(tx, 'SELECT * FROM projects WHERE id=$1', [job.project_id]);
  const repo = await one(
    tx,
    'SELECT id, name, remote_url_normalized, project_path FROM project_repos WHERE id=$1',
    [job.repo_id],
  );
  const card = await one(tx, 'SELECT id, fields FROM cards WHERE id=$1', [job.card_id]);
  const cfg = integrationTestsOf(project);
  const scope = effectiveScope(card ?? {}, project);
  const ciCovered = await ciKnownFor(tx, job.project_id, repo?.name ?? '');
  const serverExcluded = excludedUnitSuites(cfg, job.repo_id, scope, ciCovered);
  const suites: SuiteJobE2eSuite[] = cfg.suites
    .filter((s) => s.kind === 'e2e' && s.confirmed && s.repoId === job.repo_id)
    .slice(0, 10)
    .map((s) => ({
      name: s.name,
      cwd: s.cwd,
      kind: 'command' as const,
      cmd: s.cmd,
      timeoutMin: s.timeoutMin,
      ...(s.prepareCmd?.length && s.prepareCmd.length <= 40 && s.prepareCmd.every((a) => a.length <= 400)
        ? { prepareCmd: s.prepareCmd }
        : {}),
      ...(s.dockerProjects?.length ? { dockerProjects: s.dockerProjects } : {}),
    }));
  const targetUrl = (card?.fields as { targetUrl?: unknown } | null)?.targetUrl;
  const attempt = Number(job.attempt ?? 1);
  const payload: SuiteJobPayload = {
    jobId,
    cardId: job.card_id,
    projectId: job.project_id,
    projectKey: String(project?.key ?? '').slice(0, 40),
    repo: { id: repo?.id, name: repo?.name ?? '', remoteUrlNormalized: repo?.remote_url_normalized ?? '' },
    branch: job.branch,
    commit: job.commit ?? null,
    resume,
    attempt,
    jobTimeoutMin: Math.max(1, Math.round(Number(job.job_timeout_ms) / 60_000)),
    batchTargetMin: ctx.config.suiteJobBatchMinutes,
    ...(typeof targetUrl === 'string' && targetUrl ? { targetUrl: targetUrl.slice(0, 500) } : {}),
    allowDocker: (project?.run_settings as { allowDocker?: unknown } | null)?.allowDocker === true,
    testServices: LocalTestServicesSchema.safeParse(project?.test_services).data ?? [],
    ...(repo?.project_path ? { projectPath: repo.project_path as string } : {}),
    // the runner decides between Playwright and the command: a declared suite with a Playwright config is batched by it
    suites: [],
    excluded: serverExcluded.slice(0, 200).map((x) => ({
      name: (x.name ?? REGRESSION_PART_LABEL[x.part]).slice(0, 120),
      reason: EXCLUSION_REASON_TEXT[x.reason],
      part: x.part,
      reasonKind: x.reason,
      selected: x.selected,
    })),
    scope,
  };
  // Declared end-to-end suites come with their command; the runner turns one with a Playwright config into batches.
  payload.suites = suites;
  const now = ctx.clock.now();
  const timeout = Number(job.job_timeout_ms);
  const commandId = await enqueueRunnerCommand(
    tx,
    ws,
    'suite.run',
    payload as unknown as Record<string, unknown>,
    new Date(now.getTime() + SUITE_JOB_DELIVERY_MS),
  );
  await ctx.store.append(
    [
      {
        streamId: streamId.project(job.project_id),
        event: {
          type: 'SuiteJobDispatched',
          payload: {
            jobId,
            projectId: job.project_id,
            cardId: job.card_id,
            workstationId: ws,
            commandId,
            attempt,
            deadlineAt: new Date(
              now.getTime() + SUITE_JOB_DELIVERY_MS + SUITE_JOB_QUEUE_MS + timeout + SUITE_JOB_SLACK_MS,
            ).toISOString(),
            at: now.toISOString(),
          },
        },
        actor: SYSTEM_ACTOR,
        scope: projectScope(job.org_id, job.project_id),
      },
    ],
    { tx },
  );
  return ws;
}

/** `suite.progress`: stored on the job; `waiting`/`resumed` move the deadline. Ignored for another workstation's job. */
export async function applySuiteJobProgress(ctx: Ctx, workstationId: string, msg: unknown): Promise<void> {
  const parsed = SuiteJobProgressPayloadSchema.safeParse(msg);
  if (!parsed.success) return;
  const m = parsed.data;
  const job = await one(
    ctx.pool,
    `SELECT id, org_id, project_id, job_timeout_ms, started_at FROM suite_jobs
      WHERE id=$1 AND status='running' AND workstation_id=$2`,
    [m.jobId, workstationId],
  );
  if (!job) return;
  const now = ctx.clock.now();
  let deadlineAt: string | null = null;
  const started = job.started_at ? new Date(job.started_at).getTime() : null;
  if ((m.phase === 'waiting' || m.phase === 'resumed') && started !== null) {
    const timeout = Number(job.job_timeout_ms);
    const cap = started + SUITE_JOB_QUEUE_MS + timeout + SUITE_JOB_SLACK_MS;
    deadlineAt = new Date(
      m.phase === 'waiting' ? cap : Math.min(now.getTime() + timeout + SUITE_JOB_SLACK_MS, cap),
    ).toISOString();
  }
  await ctx.store.append([
    {
      streamId: streamId.project(job.project_id),
      event: {
        type: 'SuiteJobProgress',
        payload: {
          jobId: job.id,
          projectId: job.project_id,
          phase: m.phase,
          progress: { ...(m.batch ? { batch: m.batch } : {}), ...(m.counts ? { counts: m.counts } : {}) },
          deadlineAt,
          at: now.toISOString(),
        },
      },
      actor: runnerActor(workstationId),
      scope: projectScope(job.org_id, job.project_id),
    },
  ]);
}

async function appendFinished(
  ctx: Ctx,
  tx: Tx,
  job: Row,
  f: {
    status: 'done' | 'timed_out' | 'not_run' | 'lost' | 'cancelled';
    verdict: SuiteJobVerdict;
    commit: string | null;
    reason: string | null;
    reasonKind: string | null;
    summary: SuiteJobSummary | null;
    failures: unknown[];
    resultsSha256: string | null;
  },
): Promise<void> {
  await ctx.store.append(
    [
      {
        streamId: streamId.project(job.project_id),
        event: {
          type: 'SuiteJobFinished',
          payload: {
            jobId: job.id,
            projectId: job.project_id,
            cardId: job.card_id,
            status: f.status,
            verdict: f.verdict,
            commit: f.commit,
            reason: f.reason?.slice(0, 500) ?? null,
            reasonKind: f.reasonKind,
            summary: f.summary as unknown as Record<string, unknown> | null,
            failures: f.failures as Record<string, unknown>[],
            resultsSha256: f.resultsSha256,
            at: ctx.clock.now().toISOString(),
          },
        },
        actor: SYSTEM_ACTOR,
        scope: projectScope(job.org_id, job.project_id),
      },
    ],
    { tx },
  );
}

/** A job that lost its runner: sent again with `resume` while attempts remain, else `lost` (never passed). */
async function loseOrRequeue(
  ctx: Ctx,
  jobId: string,
  reason: string,
  workstationId: string | null,
): Promise<void> {
  let ws: string | null = null;
  await withAppendTx(ctx.pool, async (tx) => {
    const job = await one(tx, `SELECT * FROM suite_jobs WHERE id=$1 AND status='running' FOR UPDATE`, [
      jobId,
    ]);
    if (!job) return;
    const attempt = Number(job.attempt ?? 1);
    const target =
      attempt < SUITE_JOB_MAX_ATTEMPTS
        ? await capableWorkstation(tx, job.project_id, workstationId ?? job.workstation_id ?? null)
        : null;
    if (!target) {
      await appendFinished(ctx, tx, job, {
        status: 'lost',
        verdict: 'incomplete',
        commit: job.commit ?? null,
        reason,
        reasonKind: 'lost',
        summary: null,
        failures: [],
        resultsSha256: null,
      });
      return;
    }
    await ctx.store.append(
      [
        {
          streamId: streamId.project(job.project_id),
          event: {
            type: 'SuiteJobRequeued',
            payload: {
              jobId: job.id,
              projectId: job.project_id,
              attempt: attempt + 1,
              reason: reason.slice(0, 500),
              at: ctx.clock.now().toISOString(),
            },
          },
          actor: SYSTEM_ACTOR,
          scope: projectScope(job.org_id, job.project_id),
        },
      ],
      { tx },
    );
    ws = await dispatchSuiteJob(ctx, tx, job.id, target, true);
  });
  deliver(ctx, ws);
}

/** The terminal answer of `suite.run`. */
export async function applySuiteJobResult(
  ctx: Ctx,
  workstationId: string,
  commandId: string,
  payload: unknown,
  ok: boolean,
  result: unknown,
  error?: string,
): Promise<void> {
  await completeCommand(ctx.pool, commandId, true, undefined, ctx.clock.now());
  const jobId = (payload as { jobId?: unknown } | null)?.jobId;
  const job =
    typeof jobId === 'string'
      ? await one(ctx.pool, 'SELECT * FROM suite_jobs WHERE id=$1', [jobId])
      : await one(ctx.pool, 'SELECT * FROM suite_jobs WHERE command_id=$1', [commandId]);
  if (!job || job.status !== 'running') return;
  const parsed = SuiteJobResultSchema.safeParse(result);
  if (!ok || !parsed.success || parsed.data.jobId !== job.id) {
    await withAppendTx(ctx.pool, async (tx) =>
      appendFinished(ctx, tx, job, {
        status: 'not_run',
        verdict: 'incomplete',
        commit: null,
        reason: !ok
          ? `the workstation could not run it: ${error ?? 'unknown error'}`
          : "the workstation's answer could not be read",
        reasonKind: 'runner_error',
        summary: null,
        failures: [],
        resultsSha256: null,
      }),
    );
    return;
  }
  const r = parsed.data;
  if (r.status === 'not_run' && r.reasonKind === 'interrupted') {
    await loseOrRequeue(ctx, job.id, r.reason ?? 'the workstation restarted during the run', workstationId);
    return;
  }
  // the server's own reading of the summary: only a finished run with nothing failed or left over is `passed`
  let summary = r.summary;
  if (summary && !summary.scopeReport) {
    // a runner that does not apply the scope ran every area: the report says so
    const computer = (await one(ctx.pool, 'SELECT name FROM workstations WHERE id=$1', [workstationId]))
      ?.name;
    summary = {
      ...summary,
      scopeReport: await serverScopeReport(
        ctx.pool,
        job,
        `the Guildwise app on ${computer ?? 'the computer'} is too old to apply 'What the regression runs': every end-to-end area ran`,
      ),
    };
  }
  const verdict: SuiteJobVerdict =
    r.status === 'not_run'
      ? 'incomplete'
      : summary
        ? suiteJobVerdict(
            {
              status: r.status === 'timed_out' ? 'timed_out' : 'done',
              counts: summary.counts,
              batches: summary.batches,
              docker: summary.docker,
              scopeReport: summary.scopeReport,
            },
            { noSuite: summary.verdict === 'no_suite' },
          )
        : 'incomplete';
  // a runner that did not say why: nothing could run because every selected part was unavailable
  const nothingRan =
    r.status === 'done' && summary
      ? nothingCouldRunReason({
          status: 'done',
          counts: summary.counts,
          batches: summary.batches,
          docker: summary.docker,
          scopeReport: summary.scopeReport,
        })
      : null;
  await withAppendTx(ctx.pool, async (tx) => {
    await appendFinished(ctx, tx, job, {
      status: r.reasonKind === 'cancelled' ? 'cancelled' : r.status,
      verdict,
      commit: r.commit,
      reason: r.reason ?? nothingRan,
      reasonKind: r.reasonKind,
      summary,
      failures: r.tests,
      resultsSha256: r.resultsSha256,
    });
    if (summary?.catalog)
      await ctx.store.append(
        [
          {
            streamId: streamId.project(job.project_id),
            event: {
              type: 'RegressionCatalogListed',
              payload: { projectId: job.project_id, repoId: job.repo_id, catalog: summary.catalog },
            },
            actor: SYSTEM_ACTOR,
            scope: projectScope(job.org_id, job.project_id),
          },
        ],
        { tx },
      );
  });
}

/**
 * A job whose card was cancelled (or archived) while it waits or runs ends as `cancelled`; the workstation is told to stop
 * (best effort: a runner that misses it ends the job on its own timeout).
 */
export async function cancelSuiteJobsOfClosedCards(ctx: Ctx): Promise<number> {
  const open = await rows(
    ctx.pool,
    `SELECT j.id FROM suite_jobs j JOIN cards c ON c.id = j.card_id
      WHERE j.status IN ('waiting','running') AND c.status = 'cancelled'`,
  );
  let n = 0;
  for (const o of open) {
    let ws: string | null = null;
    let cancelled = false;
    await withAppendTx(ctx.pool, async (tx) => {
      const job = await one(
        tx,
        `SELECT * FROM suite_jobs WHERE id=$1 AND status IN ('waiting','running') FOR UPDATE`,
        [o.id],
      );
      if (!job) return;
      ws = (job.workstation_id ?? null) as string | null;
      await appendFinished(ctx, tx, job, {
        status: 'cancelled',
        verdict: 'incomplete',
        commit: job.commit ?? null,
        reason: 'the card was cancelled',
        reasonKind: 'cancelled',
        summary: null,
        failures: [],
        resultsSha256: null,
      });
      if (ws)
        await enqueueRunnerCommand(
          tx,
          ws,
          'suite.cancel',
          { jobId: job.id },
          new Date(ctx.clock.now().getTime() + 60 * 60_000),
        );
      cancelled = true;
    });
    if (cancelled) {
      n++;
      deliver(ctx, ws);
    }
  }
  return n;
}

/** A running job past its deadline, or whose command expired unclaimed: sent again (resume) or lost. */
export async function sweepStaleSuiteJobs(ctx: Ctx): Promise<number> {
  await cancelSuiteJobsOfClosedCards(ctx).catch((err) => ctx.log.warn({ err }, 'suite job cancel failed'));
  const now = ctx.clock.now();
  const stale = await rows(
    ctx.pool,
    `SELECT j.id, j.command_id, w.name AS workstation_name, c.status AS command_status, c.attempts AS command_attempts
       FROM suite_jobs j
       LEFT JOIN workstations w ON w.id = j.workstation_id
       LEFT JOIN runner_commands c ON c.id = j.command_id
      WHERE j.status='running'
        AND (j.deadline_at < $1 OR (j.started_at IS NULL AND c.status='pending' AND c.attempts = 0 AND c.expires_at < $1))`,
    [now],
  );
  for (const j of stale) {
    const computer = j.workstation_name ?? 'the workstation';
    const pickedUp = j.command_status && (j.command_status !== 'pending' || j.command_attempts > 0);
    await exec(
      ctx.pool,
      `UPDATE runner_commands SET status='failed', last_error='expired' WHERE id=$1 AND status IN ('pending','sent')`,
      [j.command_id],
    );
    await loseOrRequeue(
      ctx,
      j.id,
      pickedUp ? `no answer from ${computer} in time` : `${computer} never picked it up`,
      null,
    );
  }
  return stale.length;
}

/** What the owner sees of a project's latest suite jobs (the full-suite view). */
export async function suiteJobsOf(db: Queryable, projectId: string) {
  const list = await rows(
    db,
    `SELECT j.*, c.ref AS card_ref,
            (SELECT t.ci_comparison FROM test_runs t WHERE t.card_id = j.card_id AND t.ci_comparison IS NOT NULL
              ORDER BY t.event_seq DESC LIMIT 1) AS ci_comparison
       FROM suite_jobs j JOIN cards c ON c.id = j.card_id
      WHERE j.project_id=$1 ORDER BY j.queued_at DESC LIMIT 10`,
    [projectId],
  );
  return {
    runs: list.map((j) => ({
      id: j.id as string,
      cardId: j.card_id as string,
      cardRef: j.card_ref as string,
      status: j.status as string,
      verdict: (j.verdict ?? null) as string | null,
      commit: (j.commit ?? null) as string | null,
      attempt: Number(j.attempt ?? 1),
      reason: (j.reason ?? null) as string | null,
      progress: (j.progress ?? null) as Record<string, unknown> | null,
      summary: (j.summary ?? null) as Record<string, unknown> | null,
      ciComparison: (j.ci_comparison ?? null) as Record<string, unknown> | null,
      queuedAt: iso(j.queued_at),
      finishedAt: j.finished_at ? iso(j.finished_at) : null,
    })),
  };
}

/** The latest final job of a card (the tester's brief). */
export async function finalSuiteJobOf(db: Queryable, cardId: string): Promise<Row | undefined> {
  return one(
    db,
    `SELECT * FROM suite_jobs WHERE card_id=$1 AND status IN ('done','timed_out','not_run','lost')
      ORDER BY queued_at DESC LIMIT 1`,
    [cardId],
  );
}
