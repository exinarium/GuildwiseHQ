import { randomUUID } from 'node:crypto';
import {
  AGENT_TEST_RUN_CAPABILITY,
  AGENT_TEST_RUN_JOB_MINUTES,
  AGENT_TEST_RUNS_PER_DAY,
  AgentTestRunCommandResultSchema,
  type AgentTestRunDto,
  type AgentTestRunPayload,
  AgentTestRunRequestSchema,
  AgentTestRunStatusRequestSchema,
  agentTestPathProblem,
  agentTestPlan,
  agentTestRunStatusOf,
  agentTestRunText,
  annotateGapTests,
  type GapRun,
  type GapTestCheck,
  gapTestProblems,
  LocalTestServicesSchema,
  type MergeCheckResult,
  MergeCheckResultSchema,
  streamId,
  suiteForTestFile,
  unitSuites,
} from '@aom/shared';
import type { Ctx } from '../context.ts';
import { iso, one, type Queryable, type Row, rows } from '../db/sql.ts';
import { type Tx, withAppendTx } from '../db/tx.ts';
import type { AppendInput } from '../eventstore/types.ts';
import { completeCommand, enqueueRunnerCommand } from '../runner-gateway/commands-queue.ts';
import { addAttachmentIn } from './card-attachments.ts';
import { agentActor, cardMessage, projectScope, runnerActor, SYSTEM_ACTOR } from './common.ts';
import { integrationTestsOf } from './integration-tests.ts';
import { workingBranchOf } from './phases.ts';

/**
 * `aom test run <file>...` (docs/investigations/GWP-593-*.md): an agent runs named test files of its own card through the
 * merge-check service on its workstation. The card and the repository come from the shift, never from the agent; each
 * file is mapped to a confirmed unit suite whose owner-confirmed `handoffCmd` takes `{files}`; the service builds the
 * command line. The result is proof on the card (thread line, log attachments, Testing > Test runs).
 */

type RpcResult = [boolean, unknown?, string?];

/** How long a `testrun.request` waits to be picked up by the workstation. */
const DELIVERY_MS = 30 * 60_000;
/**
 * An open run with no answer after this long never gets one: the command expired before the workstation took it, or the
 * runner died. The delivery window, the job limit and a grace for the queue and the report.
 */
export const AGENT_TEST_RUN_STALE_MS = DELIVERY_MS + (AGENT_TEST_RUN_JOB_MINUTES + 10) * 60_000;
/** The runs `aom test runs` and the card show. */
export const AGENT_TEST_RUNS_SHOWN = 20;

/**
 * The one rule for "the test service runs here": the workstation announces `agent-test-run:1`. The project switch of the
 * merge check extends this function.
 */
export async function testServiceOn(
  db: Queryable,
  _projectId: string,
  workstationId: string | null | undefined,
): Promise<{ on: true } | { on: false; reason: string }> {
  if (!workstationId) return { on: false, reason: 'the card has no workstation' };
  const cap = await one(
    db,
    `SELECT 1 FROM workstation_capabilities c WHERE c.workstation_id=$1 AND $2 = ANY(c.capabilities)`,
    [workstationId, AGENT_TEST_RUN_CAPABILITY],
  );
  return cap ? { on: true } : { on: false, reason: "the card's workstation has no test service" };
}

const shortId = (id: string) => `T-${id.slice(-8)}`;

/**
 * Finishes the card's open runs that are past `AGENT_TEST_RUN_STALE_MS` as `error`, so they no longer hold the one open
 * run of the card or show as queued for good. A late answer for such a run is ignored (it is no longer open).
 */
export async function closeStaleAgentTestRuns(ctx: Ctx, tx: Tx, card: Row): Promise<number> {
  const now = ctx.clock.now();
  const stale = await rows(
    tx,
    `SELECT id, workstation_id FROM card_test_runs WHERE card_id=$1 AND status IN ('queued','running') AND requested_at < $2
      ORDER BY requested_at FOR UPDATE`,
    [card.id, new Date(now.getTime() - AGENT_TEST_RUN_STALE_MS)],
  );
  if (stale.length === 0) return 0;
  // The workstation may still hold the job (back online after the window): it stops it, so it no longer takes the box.
  for (const s of stale)
    if (s.workstation_id)
      await enqueueRunnerCommand(
        tx,
        s.workstation_id as string,
        'testrun.cancel',
        { runId: s.id as string },
        new Date(now.getTime() + DELIVERY_MS),
      );
  const minutes = Math.round(AGENT_TEST_RUN_STALE_MS / 60_000);
  const reason = `no answer from the workstation within ${minutes} minutes (it was offline or the runner stopped); run it again`;
  await ctx.store.append(
    stale.flatMap((s) => [
      {
        streamId: streamId.card(card.id),
        event: {
          type: 'CardTestRunFinished',
          payload: {
            runId: s.id,
            cardId: card.id,
            status: 'error',
            reason,
            baseSha: null,
            testedSha: null,
            durationMs: null,
            result: null,
            logAttachmentIds: {},
            at: now.toISOString(),
          },
        },
        actor: SYSTEM_ACTOR,
        scope: projectScope(card.org_id, card.project_id),
      } as AppendInput,
      cardMessage(card, { kind: 'system' }, 'system', `Test run ${shortId(s.id)}: ERROR, ${reason}.`, {
        testRunId: s.id,
      }),
    ]),
    { tx },
  );
  return stale.length;
}

/** `test.files`: queue a run of named test files of the shift's own card. */
export async function agentTestRunRequestRpc(
  ctx: Ctx,
  shift: Row,
  params: Record<string, unknown>,
): Promise<RpcResult> {
  const parsed = AgentTestRunRequestSchema.safeParse(params);
  if (!parsed.success)
    return [false, undefined, 'aom test run takes test file paths only (1 to 20) and the committed head'];
  if (shift.kind !== 'card' || !shift.card_id)
    return [false, undefined, "only a card shift can run its card's tests"];
  if (shift.status !== 'running') return [false, undefined, 'this shift is not running'];
  const files = [...new Set(parsed.data.files)];
  const bad = files.map((f) => [f, agentTestPathProblem(f)] as const).filter(([, p]) => p);
  if (bad.length)
    return [false, undefined, `nothing was run; refused: ${bad.map(([f, p]) => `${f}: ${p}`).join('; ')}`];
  let result: RpcResult = [false, undefined, 'card not found'];
  const sent: string[] = [];
  await withAppendTx(ctx.pool, async (tx) => {
    const card = (await one(tx, 'SELECT * FROM cards WHERE id=$1 FOR UPDATE', [shift.card_id])) as
      | Row
      | undefined;
    if (!card) return;
    if (['done', 'cancelled'].includes(card.status)) {
      result = [false, undefined, `${card.ref} is ${card.status}`];
      return;
    }
    if (!card.repo_id || !card.branch_name) {
      result = [false, undefined, 'this card has no repository or branch yet'];
      return;
    }
    const svc = await testServiceOn(tx, card.project_id, shift.workstation_id);
    if (!svc.on) {
      result = [false, undefined, `the test service is not available here (${svc.reason})`];
      return;
    }
    await closeStaleAgentTestRuns(ctx, tx, card);
    const open = await one(
      tx,
      `SELECT id FROM card_test_runs WHERE card_id=$1 AND status IN ('queued','running') LIMIT 1`,
      [card.id],
    );
    if (open) {
      result = [
        false,
        undefined,
        `test run ${shortId(open.id)} of this card is still open: wait for it (\`aom test runs ${open.id}\`)`,
      ];
      return;
    }
    const now = ctx.clock.now();
    const today = await one(
      tx,
      `SELECT count(*)::int AS n FROM card_test_runs WHERE card_id=$1 AND requested_at > $2`,
      [card.id, new Date(now.getTime() - 24 * 3600_000)],
    );
    if ((today?.n ?? 0) >= AGENT_TEST_RUNS_PER_DAY) {
      result = [false, undefined, `a card runs at most ${AGENT_TEST_RUNS_PER_DAY} test runs a day`];
      return;
    }
    const project = (await one(tx, 'SELECT * FROM projects WHERE id=$1', [card.project_id])) as Row;
    const repo = await one(
      tx,
      'SELECT id, name, remote_url_normalized, project_path FROM project_repos WHERE id=$1 AND removed_at IS NULL',
      [card.repo_id],
    );
    if (!repo) {
      result = [false, undefined, "the card's repository is not set up"];
      return;
    }
    const plan = agentTestPlan(unitSuites(integrationTestsOf(project), repo.id), repo.id, files);
    if (plan.problems.length || plan.tests.length === 0) {
      result = [false, undefined, `nothing was run: ${plan.problems.join('; ')}`];
      return;
    }
    const runId = randomUUID();
    const payload: AgentTestRunPayload = {
      runId,
      projectId: card.project_id,
      projectKey: String(project.key ?? '').slice(0, 40),
      repo: { id: repo.id, name: repo.name, remoteUrlNormalized: repo.remote_url_normalized },
      baseBranch: await workingBranchOf(tx, card),
      card: { ref: card.ref, branch: card.branch_name, commit: parsed.data.headSha },
      tests: plan.tests,
      testServices: LocalTestServicesSchema.safeParse(project.test_services).data ?? [],
      ...(repo.project_path ? { projectPath: repo.project_path as string } : {}),
      jobMinutes: AGENT_TEST_RUN_JOB_MINUTES,
    };
    await enqueueRunnerCommand(
      tx,
      shift.workstation_id,
      'testrun.request',
      payload as unknown as Record<string, unknown>,
      new Date(now.getTime() + DELIVERY_MS),
    );
    await ctx.store.append(
      [
        {
          streamId: streamId.card(card.id),
          event: {
            type: 'CardTestRunRequested',
            payload: {
              runId,
              cardId: card.id,
              projectId: card.project_id,
              repoId: repo.id,
              shiftId: shift.id,
              agentId: shift.agent_id ?? null,
              workstationId: shift.workstation_id,
              files,
              headSha: parsed.data.headSha,
              at: now.toISOString(),
            },
          },
          actor: shift.agent_id ? agentActor(shift.agent_id) : SYSTEM_ACTOR,
          scope: projectScope(card.org_id, card.project_id),
        } as AppendInput,
        cardMessage(
          card,
          shift.agent_id ? { kind: 'agent', agentId: shift.agent_id } : { kind: 'system' },
          'system',
          `Test run ${shortId(runId)} asked for: ${files.join(', ')} (commit ${parsed.data.headSha.slice(0, 7)}).`,
        ),
      ],
      { tx },
    );
    sent.push(shift.workstation_id);
    result = [true, { runId, state: 'queued' }];
  });
  for (const ws of sent) void Promise.resolve(ctx.services.gateway.deliverPending(ws)).catch(() => undefined);
  return result;
}

function toDto(r: Row, now?: Date): AgentTestRunDto {
  const res = MergeCheckResultSchema.safeParse(r.result);
  const result: MergeCheckResult | null = res.success ? res.data : null;
  // a stale open run reads as what it becomes when it is next closed (closeStaleAgentTestRuns)
  const stale =
    now !== undefined &&
    (r.status === 'queued' || r.status === 'running') &&
    new Date(r.requested_at).getTime() < now.getTime() - AGENT_TEST_RUN_STALE_MS;
  return {
    runId: r.id,
    status: stale ? 'error' : r.status,
    reason: stale ? 'no answer from the workstation; run it again' : (r.reason ?? null),
    files: (r.files as string[]) ?? [],
    place: r.place ?? null,
    headSha: r.head_sha,
    agentId: r.agent_id ?? null,
    agentName: r.agent_name ?? null,
    role: r.role_key ?? null,
    suites: result?.suites ?? [],
    tested: result?.tested ?? null,
    conflict: result?.conflict ?? null,
    requestedAt: iso(r.requested_at) as string,
    startedAt: iso(r.started_at) ?? null,
    finishedAt: iso(r.finished_at) ?? null,
    durationMs: r.duration_ms == null ? null : Number(r.duration_ms),
    logAttachmentIds: (r.log_attachment_ids as Record<string, string> | null) ?? {},
  };
}

/**
 * The test runs of a card, newest first (the card's Testing tab, `aom test runs`). With `now`, an open run past
 * `AGENT_TEST_RUN_STALE_MS` reads as an error, so the card page never shows it queued for good.
 */
export async function agentTestRunsOf(
  db: Queryable,
  cardId: string,
  runId?: string,
  now?: Date,
): Promise<AgentTestRunDto[]> {
  const list = await rows(
    db,
    `SELECT r.*, a.name AS agent_name, a.role_key FROM card_test_runs r LEFT JOIN agents a ON a.id = r.agent_id
      WHERE r.card_id=$1 ${runId ? 'AND r.id=$3' : ''} ORDER BY r.requested_at DESC LIMIT $2`,
    runId ? [cardId, AGENT_TEST_RUNS_SHOWN, runId] : [cardId, AGENT_TEST_RUNS_SHOWN],
  );
  return list.map((r) => toDto(r, now));
}

/** `test.files.status`: the runs of the shift's own card only (another card's run id is unknown). */
export async function agentTestRunStatusRpc(
  ctx: Ctx,
  shift: Row,
  params: Record<string, unknown>,
): Promise<RpcResult> {
  const parsed = AgentTestRunStatusRequestSchema.safeParse(params);
  if (!parsed.success) return [false, undefined, 'aom test runs takes a run id only'];
  if (!shift.card_id) return [false, undefined, "only a card shift can run its card's tests"];
  await withAppendTx(ctx.pool, async (tx) => {
    const card = await one(tx, 'SELECT * FROM cards WHERE id=$1', [shift.card_id]);
    if (card) await closeStaleAgentTestRuns(ctx, tx, card);
  });
  const runs = await agentTestRunsOf(ctx.pool, shift.card_id, parsed.data.runId);
  if (parsed.data.runId && runs.length === 0) return [false, undefined, 'unknown run'];
  return [true, { runs: parsed.data.runId ? runs : runs.slice(0, 5) }];
}

/** `testrun.progress`: the place in the queue or running. Ignored for an unknown, finished or foreign run. */
export async function applyAgentTestRunProgress(
  ctx: Ctx,
  workstationId: string,
  msg: { runId: string; state: 'queued' | 'running'; position: number | null },
): Promise<void> {
  const run = await one(
    ctx.pool,
    `SELECT r.id, r.card_id, c.org_id, c.project_id FROM card_test_runs r JOIN cards c ON c.id = r.card_id
      WHERE r.id=$1 AND r.workstation_id=$2 AND r.status IN ('queued','running')`,
    [msg.runId, workstationId],
  );
  if (!run) return;
  await ctx.store.append([
    {
      streamId: streamId.card(run.card_id),
      event: {
        type: 'CardTestRunProgress',
        payload: {
          runId: run.id,
          cardId: run.card_id,
          state: msg.state,
          place: msg.state === 'queued' ? msg.position : null,
          at: ctx.clock.now().toISOString(),
        },
      },
      actor: runnerActor(workstationId),
      scope: projectScope(run.org_id, run.project_id),
    } as AppendInput,
  ]);
}

/** The workstation's answer to `testrun.request` (ok:false: it could not take the command at all). */
export async function applyAgentTestRunResult(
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
  if (typeof runId !== 'string') return;
  const parsed = AgentTestRunCommandResultSchema.safeParse(result);
  await withAppendTx(ctx.pool, async (tx) => {
    const run = await one(
      tx,
      `SELECT * FROM card_test_runs WHERE id=$1 AND workstation_id=$2 AND status IN ('queued','running') FOR UPDATE`,
      [runId, workstationId],
    );
    if (!run) return;
    const card = (await one(tx, 'SELECT * FROM cards WHERE id=$1', [run.card_id])) as Row;
    const now = ctx.clock.now();
    const ids: Record<string, string> = {};
    let status: AgentTestRunDto['status'] = 'error';
    let reason: string | null = null;
    let r: MergeCheckResult | null = null;
    let queuedMs: number | null = null;
    if (!ok || !parsed.success || parsed.data.result.jobId !== runId) {
      reason = !ok
        ? `the workstation could not run it: ${error ?? 'unknown error'}`
        : "the workstation's answer could not be read";
    } else {
      r = parsed.data.result;
      queuedMs = parsed.data.queuedMs ?? null;
      status = agentTestRunStatusOf(r);
      reason = r.reason;
      const actor = run.agent_id ? ({ kind: 'agent', agentId: run.agent_id } as const) : null;
      for (const l of parsed.data.logs) {
        if (!actor || ['done', 'cancelled'].includes(card.status)) break;
        try {
          const a = await addAttachmentIn(ctx, tx, card, actor, {
            name: `test-run-${runId.slice(-8)}-${l.suite.replace(/[^A-Za-z0-9_.-]+/g, '-')}.log`,
            bytes: Buffer.from(l.text, 'utf8'),
          });
          ids[l.suite] = a.id;
        } catch {
          // a full card keeps the result without the log; the tail is in the result
        }
      }
    }
    const text = agentTestRunText({
      runId,
      status,
      reason,
      files: run.files as string[],
      place: null,
      suites: r?.suites ?? [],
      tested: r?.tested ?? null,
      conflict: r?.conflict ?? null,
      durationMs: r?.durationMs ?? null,
      queuedMs,
      cardBranch: card.branch_name,
    });
    await ctx.store.append(
      [
        {
          streamId: streamId.card(card.id),
          event: {
            type: 'CardTestRunFinished',
            payload: {
              runId,
              cardId: card.id,
              status: status === 'queued' || status === 'running' ? 'error' : status,
              reason: reason ? reason.slice(0, 500) : null,
              baseSha: r?.tested?.base ?? null,
              testedSha: r?.tested?.commit ?? null,
              durationMs: r?.durationMs ?? null,
              result: (r as unknown as Record<string, unknown>) ?? null,
              logAttachmentIds: ids,
              at: now.toISOString(),
            },
          },
          actor: runnerActor(workstationId),
          scope: projectScope(card.org_id, card.project_id),
        } as AppendInput,
        cardMessage(card, { kind: 'system' }, 'system', text.slice(0, 4000), { testRunId: runId }),
      ],
      { tx },
    );
  });
}

/**
 * The unmet items of a finalize that name a test the test service can run (`gapTestProblems`): the BA runs it first.
 * Tests the service cannot run (end-to-end specs, a workstation without the service) keep the Desk gap as before.
 */
export async function finalizeGapTestProblems(
  db: Queryable,
  card: Row,
  missing: readonly { text: string; reason: string; tests?: string[] | undefined }[],
): Promise<string[]> {
  if (missing.length === 0) return [];
  const view = await gapTestView(db, card);
  return gapTestProblems(missing, (f) => view.cannotRun(f) === null, view.runs);
}

/**
 * The owner's Desk text of a requirement gap (`requirementGapEvents`): the same rule as `finalizeGapTestProblems`, but
 * nothing is refused. A test the service cannot run is marked with its reason, a test that ran shows its run, a runnable
 * test nobody ran is not named.
 */
export async function annotatedGapItems<
  T extends { text: string; reason: string; tests?: string[] | undefined },
>(db: Queryable, card: Row, missing: readonly T[]): Promise<T[]> {
  if (missing.length === 0) return [];
  const view = await gapTestView(db, card);
  return annotateGapTests(missing, view.cannotRun, view.runs);
}

const NO_UNIT_SUITE =
  'no confirmed unit suite runs this file; end-to-end specs and integration suites need the test environment';

/** Which named tests of a card the test service can run, and the card's runs at its current head (newest first). */
async function gapTestView(db: Queryable, card: Row): Promise<{ cannotRun: GapTestCheck; runs: GapRun[] }> {
  if (!card.repo_id) return { cannotRun: () => 'the card has no repository', runs: [] };
  const svc = await testServiceOn(db, card.project_id, card.home_workstation_id);
  if (!svc.on) {
    const reason = svc.reason;
    return { cannotRun: () => reason, runs: [] };
  }
  const project = await one(db, 'SELECT integration_tests FROM projects WHERE id=$1', [card.project_id]);
  const suites = unitSuites(integrationTestsOf(project), card.repo_id);
  const cannotRun: GapTestCheck = (f) =>
    'problem' in suiteForTestFile(suites, card.repo_id, f) ? NO_UNIT_SUITE : null;
  const list = await rows(
    db,
    `SELECT id, files, status, result FROM card_test_runs WHERE card_id=$1 ${card.head_sha ? 'AND head_sha=$2' : ''}
      ORDER BY requested_at DESC LIMIT 50`,
    card.head_sha ? [card.id, card.head_sha] : [card.id],
  );
  const runs: GapRun[] = list.map((r) => ({
    runId: r.id as string,
    files: (r.files as string[]) ?? [],
    status: r.status,
    unavailable:
      (r.result as { status?: string; reasonKind?: string } | null)?.status === 'not_run' &&
      (r.result as { reasonKind?: string } | null)?.reasonKind === 'unavailable',
  }));
  return { cannotRun, runs };
}
