import { randomUUID } from 'node:crypto';
import {
  CHECK_TIMEOUT_MAX_MIN,
  type CheckEvidence,
  cardBranchName,
  DEFAULT_RUN_PORT_RANGE,
  DESK_SUBKIND,
  ENV_LIMIT_CODE,
  expandEnvId,
  FLAKY_NOTICE_COUNT,
  FLAKY_WINDOW_DAYS,
  getStage,
  IntegrationSuiteSchema,
  type IntegrationTests,
  isLiveRunState,
  isSuiteCard,
  type RunnerToServerOf,
  type RunSourceReason,
  RunSourceSchema,
  type RunStartAnswer,
  type RunStartPayload,
  RunStopProblemSchema,
  regressionUnitSuites,
  resolveOutcome,
  type ShiftEnvironment,
  stopProblemText,
  streamId,
  suitesWithoutPass,
  type TestEnvProblem,
  type TestSuiteReport,
  TestSuiteReportSchema,
  testerSuites,
  unfinishedSuites,
  unitSuites,
  type WorkflowCardView,
  workflowHasIntegrationGuard,
} from '@aom/shared';
import { z } from 'zod';
import { loadWorkflowById, resolveWorkflow, type WorkflowVersionRow } from '../catalogue/loader.ts';
import type { Ctx } from '../context.ts';
import { ensureCopyAddressIn } from '../copy-address/addresses.ts';
import { exec, one, type Queryable, type Row, rows } from '../db/sql.ts';
import { afterCommit, type Tx, withAppendTx } from '../db/tx.ts';
import type { AppendInput } from '../eventstore/types.ts';
import { prReviewStagePass } from '../review/workflow-stage.ts';
import { enqueueRunnerCommand } from '../runner-gateway/commands-queue.ts';
import { workflowView } from './cards.ts';
import { canPostAs, explicitPostAs, loadIdentityPlan, POST_AS_RUNNER_TOO_OLD_MESSAGE } from './commit-as.ts';
import { cardMessage, projectScope, SYSTEM_ACTOR } from './common.ts';
import { openItemForSubject, raiseOrCoalesce } from './desk-coalesce.ts';
import { createDevOpsRequestIn } from './devops.ts';
import { cancelDevopsRequestIn } from './devops-cancel.ts';
import { cardIntegrationTests, integrationTestsOf, testDeploySkipReason } from './integration-tests.ts';
import { effectiveScope } from './regression-scope.ts';
import {
  branchKey,
  capsOf,
  findReplay,
  pastPurpose,
  requestStopIn,
  stillPastPurpose,
  sweepPastPurposeIn,
} from './runs.ts';
import { dueServerStageCards } from './server-stage-due.ts';
import { PROBLEM_TEXT, testEnvironmentHardStop } from './testing.ts';
import { keepsReviewedCommit, verdictLapsedEvents } from './verdict-binding.ts';

export { testDeploySkipReason };

import { deliver } from './workstation-setup.ts';

/**
 * Test environments for the tester's integration tests (backlog #59, docs/design/run-and-integration-tests.md D9, 4.3).
 * For a card queued at a stage with `environment: 'project'` (code v4's `test`), when the project runs its tests locally,
 * the dispatcher asks the card's workstation to start the card's commit (`run.start` with `rebaseCard`) and the candidate
 * query keeps the card back until the environment is healthy there. The server stops the environment at the verdict (kept
 * `keepOnFailureMin` after a failure). A plan that is missing or fails goes through the DevOps engineer, as for a manual start.
 */

/** A test environment nobody uses is stopped after this long (a safety net: the verdict normally ends it first). */
const TEST_ENV_TTL_MS = 4 * 3600_000;
/** A card whose test environment failed this many times needs a person. */
const MAX_ENV_ATTEMPTS = 2;

const LIVE = `e.state NOT IN ('stopped','failed')`;

// ----------------------------------------------------------------------------------------- lookups

/** The test environment of a card that is live and has not reached its verdict (the one a tester uses). */
export async function currentTestEnv(db: Queryable, cardId: string): Promise<Row | undefined> {
  return one(
    db,
    `SELECT e.* FROM run_environments e
      WHERE e.card_id=$1 AND e.purpose='test' AND e.verdict_at IS NULL AND ${LIVE}
      ORDER BY e.created_at DESC LIMIT 1`,
    [cardId],
  );
}

/**
 * Does the card's current stage run against the project's environment? The stage declares it (`environment: 'project'`),
 * and it applies only to a card whose `integrationTests` is on (code v5, backlog #71): with it off the stage is the plain
 * tester stage, with no environment, forwarders or suites. A card that never had the field counts as on.
 */
export async function stageEnvironmentOf(db: Queryable, card: Row): Promise<'none' | 'project'> {
  const st = await one(
    db,
    'SELECT environment FROM workflow_stages WHERE workflow_version_id=$1 AND stage_id=$2',
    [card.workflow_version_id, card.stage],
  );
  if (st?.environment !== 'project') return 'none';
  return (card.fields as Record<string, unknown> | null)?.integrationTests === false ? 'none' : 'project';
}

/** The deployed target a tester tests in remote mode (opted in, not production), or nothing when the setting is not usable. */
async function remoteEnvironment(
  db: Queryable,
  projectId: string,
  settings: IntegrationTests,
): Promise<ShiftEnvironment | undefined> {
  if (!settings.deployTargetId) return undefined;
  const t = await one(
    db,
    `SELECT * FROM deploy_targets WHERE id=$1 AND removed_at IS NULL AND test_enabled AND NOT production AND app_url IS NOT NULL`,
    [settings.deployTargetId],
  );
  if (!t || t.project_id !== projectId) return undefined;
  return {
    mode: 'remote',
    suites: testerSuites(settings),
    flakyRetry: settings.flakyRetry,
    target: {
      id: t.id,
      name: t.name,
      url: t.app_url,
      hosts: (t.test_hosts ?? []) as string[],
      destructiveOk: !!t.destructive_ok,
      secretNames: (t.secret_names ?? []) as string[],
    },
  };
}

/**
 * What a tester shift on this card tests against, or nothing: a local environment of the card (healthy, on the shift's
 * workstation) when the project runs its tests locally. The runner adds the live ports and URLs from its own record.
 */
export async function shiftEnvironmentFor(
  db: Queryable,
  card: Row,
  workstationId: string,
): Promise<ShiftEnvironment | undefined> {
  if ((await stageEnvironmentOf(db, card)) !== 'project') return undefined;
  const project = await one(db, 'SELECT integration_tests FROM projects WHERE id=$1', [card.project_id]);
  const settings = integrationTestsOf(project);
  if (settings.mode === 'off' || (card.fields as Record<string, unknown> | null)?.integrationTests === false)
    return undefined;
  if (settings.mode === 'remote') return remoteEnvironment(db, card.project_id, settings);
  const env = await one(
    db,
    `SELECT e.id, e.sources FROM run_environments e
      WHERE e.card_id=$1 AND e.purpose='test' AND e.verdict_at IS NULL AND e.state='healthy' AND e.workstation_id=$2
      ORDER BY e.created_at DESC LIMIT 1`,
    [card.id, workstationId],
  );
  if (!env) return undefined;
  const sources = await environmentSources(db, env.sources);
  return {
    mode: 'local',
    envId: env.id,
    suites: testerSuites(settings),
    flakyRetry: settings.flakyRetry,
    ...(sources.length ? { sources } : {}),
  };
}

/** Each repository of an environment by name, the commit it runs at and why (what the tester's note lists). */
async function environmentSources(
  db: Queryable,
  stored: unknown,
): Promise<NonNullable<ShiftEnvironment['sources']>> {
  const parsed = z.array(RunSourceSchema).safeParse(stored ?? []);
  if (!parsed.success || !parsed.data.length) return [];
  const names = new Map(
    (
      await rows(db, 'SELECT id, name FROM project_repos WHERE id = ANY($1::uuid[])', [
        parsed.data.map((s) => s.repoId),
      ])
    ).map((r) => [r.id as string, r.name as string]),
  );
  return parsed.data.slice(0, 20).map((s) => ({
    name: names.get(s.repoId) ?? s.branch,
    commit: s.commit ?? null,
    ...(s.reason ? { reason: s.reason } : {}),
  }));
}

// --------------------------------------------------------------------------------------- provisioning

interface Provision {
  card: Row;
  project: Row;
  settings: IntegrationTests;
  /** The role that works the stage (an agent of it must be hired on the workstation): the tester for `test`. */
  role?: string;
}

/**
 * Why a card could not be provisioned right now (it waits and is tried again on the next pass). `code`: the workstation
 * runs its limit of environments (the card waits for a free one, with its count and the limit).
 */
type Skip = { skip: string; code?: typeof ENV_LIMIT_CODE; live?: number; limit?: number };

// ------------------------------------------------------------------------------- waiting for a free environment

/** The runner said it was full this recently and nothing here has stopped since: starts are held (a safety net). */
const ENV_FULL_HOLD_MS = 10 * 60_000;

/** Who holds the environments of a workstation: card refs, or "a manual run of <project key>". */
async function envHolders(db: Queryable, workstationId: string): Promise<string[]> {
  const held = await rows(
    db,
    `SELECT e.purpose, c.ref, p.key FROM run_environments e
       LEFT JOIN cards c ON c.id = e.card_id JOIN projects p ON p.id = e.project_id
      WHERE e.workstation_id=$1 AND ${LIVE} ORDER BY e.created_at`,
    [workstationId],
  );
  return held.map((h) => (h.ref ? String(h.ref) : `a manual run of ${h.key}`));
}

const holdersText = (holders: string[]): string => (holders.length ? holders.join(', ') : 'none known');

/**
 * Records that the card waits for a free environment on the workstation; `since` is kept while it waits there (queue
 * order, the long-wait report). The first time, the card thread says why. `startedEnvId`: a start sent to the runner.
 */
async function noteEnvWaitIn(
  ctx: Ctx,
  tx: Tx,
  card: Row,
  ws: { id: string; name: string },
  live: number,
  limit: number,
): Promise<void> {
  const now = ctx.clock.now();
  const w = await one(
    tx,
    `INSERT INTO test_env_waits (card_id, workstation_id, since, live, env_limit, env_id, updated_at)
     VALUES ($1,$2,$3,$4,$5,NULL,$3)
     ON CONFLICT (card_id) DO UPDATE SET live=EXCLUDED.live, env_limit=EXCLUDED.env_limit, env_id=NULL,
        updated_at=EXCLUDED.updated_at,
        since = CASE WHEN test_env_waits.workstation_id = EXCLUDED.workstation_id THEN test_env_waits.since ELSE EXCLUDED.since END,
        workstation_id = EXCLUDED.workstation_id
     RETURNING (xmax = 0) AS inserted`,
    [card.id, ws.id, now, live, limit],
  );
  if (!w?.inserted) return;
  await ctx.store.append(
    [
      cardMessage(
        card,
        { kind: 'system' },
        'system',
        `${card.ref} waits for a free test environment: ${ws.name} runs ${live} of ${limit} (${holdersText(await envHolders(tx, ws.id))}). It starts by itself when one stops.`,
      ),
    ],
    { tx },
  );
}

/** Stops the environments of the workstation that no card needs any more (every project), so they do not hold a slot. */
async function freeStaleSlotsIn(ctx: Ctx, tx: Tx, workstationId: string): Promise<void> {
  for (const d of await pastPurpose(ctx, tx, { workstationId })) {
    const cur = await one(tx, 'SELECT * FROM run_environments WHERE id=$1 FOR UPDATE', [d.id]);
    if (!cur || cur.stop_requested_at || !isLiveRunState(cur.state) || cur.state === 'stopping') continue;
    if (!(await stillPastPurpose(tx, cur, d.cause))) continue;
    if (!(await requestStopIn(ctx, tx, cur, null, d.cause))) continue;
    if (d.cause === 'not_ready' && d.why)
      await exec(tx, 'UPDATE run_environments SET last_error=$2 WHERE id=$1', [cur.id, d.why]);
    // The waiting card returns nothing to deliver: the stop itself is sent to the runner after the commit.
    afterCommit(tx, () => deliver(ctx, [workstationId]));
  }
}

/**
 * Does the card have to wait for a free environment on the workstation? Counts as the runner counts (an environment that
 * is being stopped keeps its slot until its stop is reported) and keeps the queue order: cards that waited longer go first.
 */
async function envFullFor(
  tx: Tx,
  card: Row,
  workstationId: string,
  caps: Awaited<ReturnType<typeof capsOf>>,
  now: Date,
  ownStopsFree = false,
): Promise<{ full: boolean; live: number }> {
  // `ownStopsFree`: the card's own environment that was just sent a stop does not hold a slot against the card's new one.
  const liveRow = await one(
    tx,
    `SELECT count(*)::int AS n FROM run_environments e WHERE e.workstation_id=$1 AND ${LIVE}
        AND NOT ($2::boolean AND e.card_id=$3 AND e.stop_requested_at IS NOT NULL)`,
    [workstationId, ownStopsFree, card.id],
  );
  const live = Number(liveRow?.n);
  const fullAt = caps.envFullAt ? new Date(caps.envFullAt) : null;
  const runnerFull =
    !ownStopsFree &&
    !!fullAt &&
    fullAt.getTime() > now.getTime() - ENV_FULL_HOLD_MS &&
    !(await one(
      tx,
      `SELECT 1 AS x FROM run_environments e
        WHERE e.workstation_id=$1 AND e.state IN ('stopped','failed') AND e.stopped_at > $2
          AND e.stop_cause IS DISTINCT FROM 'env_limit' LIMIT 1`,
      [workstationId, fullAt],
    ));
  const ahead = await one(
    tx,
    `SELECT count(*)::int AS n FROM test_env_waits w JOIN cards c ON c.id = w.card_id
        JOIN projects p ON p.id = c.project_id
      WHERE w.workstation_id=$1 AND w.card_id <> $2 AND w.env_id IS NULL AND c.status='queued' AND c.claim_id IS NULL
        AND ${WAITER_STILL_DUE} AND NOT $4::boolean
        AND (w.since, w.card_id) < (COALESCE((SELECT since FROM test_env_waits WHERE card_id=$2), $3), $2)`,
    [workstationId, card.id, now, ownStopsFree],
  );
  // The runner said it was full: it counts more than this server does, so the card is shown as waiting at the limit.
  return {
    full: runnerFull || live + Number(ahead?.n) >= caps.max,
    live: runnerFull ? Math.max(live, caps.max) : live,
  };
}

/**
 * A waiting card the passes still pick up (`c` the card, `p` its project): the same conditions as NEEDS_ENV_SQL and the
 * server stage queue. A waiter that no pass reaches (paused project, tests off) holds no place in the queue.
 */
const WAITER_STILL_DUE = `(p.status = 'active' AND p.paused_at IS NULL AND p.integration_tests->>'mode' = 'local'
        AND c.test_deploy_state IS DISTINCT FROM 'skipped'
        AND COALESCE((c.fields->>'integrationTests')::boolean, true) = true)`;

/** The runner accepted a start: the card no longer waits. */
export async function envWaitAcceptedIn(ctx: Ctx, envId: string): Promise<void> {
  await exec(ctx.pool, 'DELETE FROM test_env_waits WHERE env_id=$1', [envId]);
}

/**
 * A `test_deploy` server stage of the card's workflow (`c` the card, `st` its stage, `wv` its workflow version), whatever
 * its `environment`: the Test deploy pass selects its cards by the action (as dueServerStageCards does) and makes them wait.
 */
const TEST_DEPLOY_STAGE = `(st.kind = 'server' AND wv.definition @> jsonb_build_object('stages', jsonb_build_array(
        jsonb_build_object('id', c.stage, 'server', jsonb_build_object('action', 'test_deploy')))))`;

/**
 * Cards whose wait is over (moved on, claimed, left the stage) or whose start failed for another reason no longer wait.
 * A card still waits in a stage with the project environment or in a `test_deploy` server stage (a custom workflow may
 * leave out its environment): the passes reach it there, so its row, `since` and the note it already got are kept.
 */
async function pruneEnvWaits(ctx: Ctx): Promise<void> {
  await exec(
    ctx.pool,
    `DELETE FROM test_env_waits w
      WHERE NOT EXISTS (SELECT 1 FROM cards c JOIN projects p ON p.id = c.project_id
                           JOIN workflow_stages st ON st.workflow_version_id = c.workflow_version_id AND st.stage_id = c.stage
                           JOIN workflow_versions wv ON wv.id = c.workflow_version_id
                         WHERE c.id = w.card_id AND c.status='queued' AND c.claim_id IS NULL
                           AND (st.environment='project' OR ${TEST_DEPLOY_STAGE})
                           AND ${WAITER_STILL_DUE})
         OR (w.env_id IS NOT NULL AND EXISTS (SELECT 1 FROM run_environments e WHERE e.id = w.env_id AND e.state IN ('stopped','failed')))`,
  );
}

/**
 * The runner refused `run.start` with `env_limit`: a test environment of a card ends as stopped (not failed), so no Desk
 * item, no DevOps request and no counted attempt follow, and the card waits for a free environment. Returns false when
 * this is not such an environment (a manual start keeps today's path). The caller then ends the row.
 */
export async function applyEnvLimitRefusal(
  ctx: Ctx,
  workstationId: string,
  envId: string,
  answer: RunStartAnswer,
): Promise<boolean> {
  const wss = new Set<string>();
  const handled = await withAppendTx(ctx.pool, async (tx) => {
    const env = await one(tx, 'SELECT * FROM run_environments WHERE id=$1 AND workstation_id=$2 FOR UPDATE', [
      envId,
      workstationId,
    ]);
    if (!env || env.purpose !== 'test' || !env.card_id || !isLiveRunState(env.state)) return false;
    const card = await one(tx, 'SELECT * FROM cards WHERE id=$1 FOR UPDATE', [env.card_id]);
    const ws = await one(tx, 'SELECT id, name FROM workstations WHERE id=$1', [workstationId]);
    if (!ws) return false;
    const now = ctx.clock.now();
    await exec(tx, `UPDATE run_environments SET stop_cause='env_limit', failure_handled=true WHERE id=$1`, [
      env.id,
    ]);
    if (env.devops_request_id) {
      const req = await one(tx, 'SELECT * FROM devops_requests WHERE id=$1 FOR UPDATE', [
        env.devops_request_id,
      ]);
      if (req && ['queued', 'running', 'needs_approval'].includes(req.status))
        await cancelDevopsRequestIn(ctx, tx, req, { kind: 'system', name: 'the server' }, 'system', {
          reason: 'no_longer_needed',
          note: 'the computer had no free test environment; the card waits and starts again by itself',
          cardNote: false,
        });
    }
    await exec(
      tx,
      `INSERT INTO workstation_capabilities (workstation_id, capabilities, max_run_environments, env_full_at, updated_at)
       VALUES ($1, '{}', $2, $3, $3)
       ON CONFLICT (workstation_id) DO UPDATE SET env_full_at=$3,
          max_run_environments = COALESCE($2, workstation_capabilities.max_run_environments)`,
      [workstationId, answer.limit ?? null, now],
    );
    if (card && card.status === 'queued' && !card.claim_id)
      await noteEnvWaitIn(
        ctx,
        tx,
        card,
        ws as { id: string; name: string },
        answer.live ?? 0,
        answer.limit ?? 0,
      );
    // Environments the runner still counts although the server has them as ended: stop them there. One that is live on
    // the server is never touched.
    const known = answer.liveEnvIds?.length
      ? await rows(
          tx,
          `SELECT id, state FROM run_environments WHERE id = ANY($1::uuid[]) AND workstation_id=$2`,
          [answer.liveEnvIds, workstationId],
        )
      : [];
    for (const k of known)
      if (k.state === 'stopped' || k.state === 'failed') {
        await enqueueRunnerCommand(tx, workstationId, 'run.stop', { envId: k.id, reason: 'stopped' });
        wss.add(workstationId);
      }
    return true;
  });
  if (wss.size) deliver(ctx, [...wss]);
  return handled;
}

/**
 * Does the card's stage test the commit it has (the server-run Test deploy, or a strict environment stage)? An
 * environment started there never rebases the card branch, whichever pass starts it.
 */
async function stageKeepsCommit(db: Queryable, card: Row): Promise<boolean> {
  const st = await one<{ kind: string; env_strict: boolean | null }>(
    db,
    'SELECT kind, env_strict FROM workflow_stages WHERE workflow_version_id=$1 AND stage_id=$2',
    [card.workflow_version_id, card.stage],
  );
  return st?.kind === 'server' || st?.env_strict === true;
}

/**
 * Starts a test environment for the card on its workstation: the environment row, the `run.start` command (with the
 * card rebase) and, when no saved plan can be replayed, a DevOps `run` request. Returns the environment id or why not.
 * `forceDevops`: file the DevOps request even if a plan exists (a plan that just failed).
 */
export async function startTestRunIn(
  ctx: Ctx,
  tx: Tx,
  p: Provision,
  opts: { forceDevops?: boolean; failure?: string; noRebase?: boolean; ownStopsFree?: boolean } = {},
): Promise<{ envId: string; requestId: string | null; wsId: string } | Skip> {
  const r = await startTestRunInner(ctx, tx, p, opts);
  if ('skip' in r) {
    // A card that waits for something else does not hold its place in the queue for a free environment.
    if (r.code !== ENV_LIMIT_CODE) await exec(tx, 'DELETE FROM test_env_waits WHERE card_id=$1', [p.card.id]);
  } else await exec(tx, 'UPDATE test_env_waits SET env_id=$2 WHERE card_id=$1', [p.card.id, r.envId]);
  return r;
}

/**
 * The skip texts of a test start that just wait (the computer is offline, the card has no computer or worktree yet).
 * "no workstation yet" was the older wording of "no computer yet"; both wait.
 */
export function waitsQuietly(skip: string): boolean {
  return /offline|no worktree yet|no (?:computer|workstation) yet/.test(skip);
}

async function startTestRunInner(
  ctx: Ctx,
  tx: Tx,
  p: Provision,
  opts: { forceDevops?: boolean; failure?: string; noRebase?: boolean; ownStopsFree?: boolean },
): Promise<{ envId: string; requestId: string | null; wsId: string } | Skip> {
  const { card, project, settings } = p;
  const role = p.role ?? 'tester';
  const now = ctx.clock.now();
  const wsId = card.home_workstation_id as string | null;
  if (!wsId) return { skip: 'the card has no computer yet' };
  const ws = await one(
    tx,
    `SELECT w.id, w.name, w.connected, w.last_seen_at FROM workstations w
       JOIN users u ON u.id = w.user_id AND u.status = 'active'
      WHERE w.id=$1 AND w.status='active'`,
    [wsId],
  );
  if (!ws?.connected) return { skip: 'its computer is offline' };
  const caps = await capsOf(tx, ws.id);
  if (!caps.testEnv) return { skip: 'the Guildwise app on its computer cannot start test environments' };
  // A reviewed classic card is tested at its reviewed commit: rebasing here would lapse the review. The same holds for
  // a server stage (Test deploy) or a strict stage, whichever pass starts the environment.
  const noRebase =
    opts.noRebase === true || (await stageKeepsCommit(tx, card)) || (await keepsReviewedCommit(tx, card));
  const { commitAs, postAs: appPlan } = await loadIdentityPlan(tx, project.id);
  // The card branch is rebased as the project's app: a runner that does not know post-as would rebase as the owner.
  if (appPlan && !noRebase && !(await canPostAs(tx, ws.id))) return { skip: POST_AS_RUNNER_TOO_OLD_MESSAGE };
  // A post-as:2 runner gets the empty plan when no app is selected.
  const postAs = await explicitPostAs(tx, appPlan, ws.id);
  // Environments of this project on the workstation that are past their purpose go first (the runner waits for them).
  const swept = await sweepPastPurposeIn(ctx, tx, { workstationId: ws.id, projectId: project.id });
  // The card may now wait for those stops: the stop commands go out after the commit, not with a start.
  if (swept.length) afterCommit(tx, () => deliver(ctx, [ws.id]));
  // Environments no card needs any more (every project) go first, so they do not hold a place.
  await freeStaleSlotsIn(ctx, tx, ws.id);
  const slots = await envFullFor(tx, card, ws.id, caps, now, opts.ownStopsFree === true);
  if (slots.full) {
    await noteEnvWaitIn(ctx, tx, card, ws as { id: string; name: string }, slots.live, caps.max);
    return {
      skip: 'the computer runs its maximum number of environments',
      code: ENV_LIMIT_CODE,
      live: slots.live,
      limit: caps.max,
    };
  }
  // A tester must be there to use it.
  const tester = await one(
    tx,
    `SELECT 1 AS ok FROM agents a
      WHERE a.workstation_id=$1 AND a.status='active' AND NOT a.is_devops AND a.role_key=$3
        AND (a.allowed_project_ids IS NULL OR $2::uuid = ANY (a.allowed_project_ids)) LIMIT 1`,
    [ws.id, project.id, role],
  );
  if (!tester) return { skip: `no ${role} is hired on its computer` };

  const repos = await rows(
    tx,
    `SELECT pr.id, pr.name, pr.remote_url_normalized, pr.working_branch, pr.project_path
       FROM project_repos pr JOIN workstation_repos wr ON wr.project_repo_id = pr.id AND wr.workstation_id = $2
      WHERE pr.project_id=$1 AND pr.removed_at IS NULL ORDER BY pr.name, pr.id`,
    [project.id, ws.id],
  );
  const wcard = card.worktree_card_id
    ? ((await one(tx, 'SELECT * FROM cards WHERE id=$1', [card.worktree_card_id])) as Row)
    : card;
  const cardRepo = repos.find((r) => r.id === card.repo_id);
  if (!cardRepo) return { skip: 'the card repository is not cloned on its computer' };
  if (!wcard.worktree_path) return { skip: 'the card has no worktree yet' };
  const cardBranch = (wcard.branch_name ??
    cardBranchName(project.branch_prefix ?? '', wcard as never).name) as string;
  const sources = repos.map((r) => ({
    repo: r,
    branch: (r.id === cardRepo.id ? cardBranch : (r.working_branch ?? project.working_branch)) as string,
  }));
  const wanted = settings.services;
  // The first reasons are what an older runner really does; a newer one replaces them for a submodule of the card's
  // repository, which runs at the commit the card's commit pins.
  const sourcesJson = sources.map((s) => ({
    repoId: s.repo.id,
    branch: s.branch,
    commit: null,
    reason: (s.repo.id === cardRepo.id
      ? { kind: 'card_branch' }
      : { kind: 'working_branch', branch: s.branch }) satisfies RunSourceReason,
  }));
  const key = branchKey(sources.map((s) => ({ repoId: s.repo.id, branch: s.branch })));

  const { replay, planRow } = opts.forceDevops
    ? {}
    : await findReplay(
        ctx,
        tx,
        project.id,
        ws.id,
        caps.replay,
        sources.map((s) => s.repo.id),
        wanted,
      );
  if (!replay) {
    const agent = await one(
      tx,
      // 1.10.0 (R18-D): the project organization's own engineer (the request below is strict about it).
      `SELECT 1 AS ok FROM agents WHERE workstation_id=$1 AND org_id=$2 AND is_devops AND status='active' LIMIT 1`,
      [ws.id, project.org_id],
    );
    if (!agent) return { skip: 'there is no run plan and no DevOps engineer on its computer to make one' };
  }

  const envId = randomUUID();
  const expiresAt = new Date(now.getTime() + TEST_ENV_TTL_MS);
  await exec(
    tx,
    `INSERT INTO run_environments (id, org_id, project_id, workstation_id, purpose, card_id, sources, services, state,
        requested_by, branch_key, created_at, updated_at, expires_at, replayed, plan_id, plan_version)
     VALUES ($1,$2,$3,$4,'test',$5,$6::jsonb,$7::text[],'requested',NULL,$8,$9,$9,$10,$11,$12,$13)`,
    [
      envId,
      project.org_id,
      project.id,
      ws.id,
      card.id,
      JSON.stringify(sourcesJson),
      wanted,
      key,
      now,
      expiresAt,
      !!replay,
      planRow?.id ?? null,
      planRow?.version ?? null,
    ],
  );
  await ensureCopyAddressIn(ctx, tx, {
    orgId: project.org_id,
    projectId: project.id,
    kind: 'card',
    cardId: card.id,
    envId,
    workstationId: ws.id,
  });
  let requestId: string | null = null;
  if (!replay) {
    const summary = `Make ${project.name} run so the integration tests of ${card.ref} can start: ${sources
      .map((s) => `${s.repo.name}@${s.branch}`)
      .join(', ')}. ${
      opts.failure
        ? `The saved plan failed: ${opts.failure.slice(0, 300)}.`
        : 'There is no saved run plan yet.'
    }`;
    requestId = (
      await createDevOpsRequestIn(ctx, tx, {
        workstationId: ws.id,
        orgId: project.org_id,
        strictOrg: true,
        summary,
        requestedBy: { kind: 'system', id: null, name: 'Integration tests' },
        cardId: card.id,
        origin: 'card',
        context: {
          projectId: project.id,
          workstationId: ws.id,
          cardId: card.id,
          requestKind: 'run',
          envId,
          ...(opts.failure ? { replayFailure: opts.failure.slice(0, 12000) } : {}),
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
            purpose: 'test',
            cardId: card.id,
            sources: sourcesJson,
            services: wanted,
            requestedBy: null,
            requestId,
            expiresAt: expiresAt.toISOString(),
          },
        },
        actor: SYSTEM_ACTOR,
        scope: projectScope(project.org_id, project.id),
      },
      cardMessage(
        card,
        { kind: 'system' },
        'system',
        replay
          ? `Starting the test environment for ${card.ref} from the saved run plan.`
          : `Starting the test environment for ${card.ref}: ${
              opts.failure ? 'the saved run plan failed' : 'there is no run plan yet'
            }, so the DevOps engineer is working out how to run the project first.`,
        { envId },
      ),
    ],
    { tx },
  );
  const runSettings = (project.run_settings ?? {}) as { allowDocker?: boolean; buildGuides?: string[] };
  const payload: RunStartPayload = {
    envId,
    projectId: project.id,
    projectKey: project.key,
    projectName: project.name,
    purpose: 'test',
    cardRef: card.ref,
    requestId,
    sources: sources.map((s) => ({
      repoId: s.repo.id,
      name: s.repo.name,
      remoteUrlNormalized: s.repo.remote_url_normalized,
      branch: s.branch,
      ...(s.repo.project_path ? { projectPath: s.repo.project_path } : {}),
    })),
    services: wanted,
    portRange: { ...DEFAULT_RUN_PORT_RANGE },
    ttlAt: expiresAt.toISOString(),
    allowDocker: runSettings.allowDocker === true,
    ...(runSettings.buildGuides?.length ? { buildGuides: runSettings.buildGuides } : {}),
    // lean team, and a reviewed classic card: the commit under test is the reviewed commit, so no rebase here.
    ...(noRebase
      ? {}
      : {
          rebaseCard: {
            repoId: cardRepo.id,
            cardWorktreePath: wcard.worktree_path,
            baseBranch: (cardRepo.working_branch ?? project.working_branch) as string,
            ...(commitAs ? { commitAs } : {}),
            ...(postAs ? { postAs } : {}),
          },
        }),
    cardRepo: {
      repoId: cardRepo.id,
      baseBranch: (cardRepo.working_branch ?? project.working_branch) as string,
    },
    ...(replay ? { replay: { ...replay, plan: expandEnvId(replay.plan, envId) } } : {}),
  };
  await enqueueRunnerCommand(tx, ws.id, 'run.start', payload);
  return { envId, requestId, wsId: ws.id };
}

/** One dispatcher pass: failed environments are dealt with, finished ones stopped, and cards that wait get theirs. */
export async function testEnvironmentPass(ctx: Ctx): Promise<void> {
  try {
    await pruneEnvWaits(ctx);
    await sweepTestEnvironments(ctx);
    await handleFailedEnvironments(ctx);
    await testDeployPass(ctx);
    // the 'Review on GitHub' stage after Finalize: requests the review and routes the card on when it ends
    await prReviewStagePass(ctx).catch((err) => ctx.log.warn({ err }, 'review stage pass failed'));
    await provisionPass(ctx);
  } catch (err) {
    ctx.log.error({ err }, 'test environment pass failed');
  }
}

const NEEDS_ENV_SQL = `
SELECT c.id, COALESCE(st.claim_role, 'tester') AS role, st.env_strict AS strict FROM cards c
  JOIN projects p ON p.id = c.project_id AND p.status = 'active' AND p.paused_at IS NULL AND p.integration_tests->>'mode' = 'local'
  JOIN workflow_stages st ON st.workflow_version_id = c.workflow_version_id AND st.stage_id = c.stage
 WHERE st.kind IN ('agent', 'server') AND st.environment = 'project'
   AND (st.kind = 'server' OR st.claim_role IS NOT NULL)
   AND c.status = 'queued' AND c.claim_id IS NULL
   AND NOT (c.card_type = 'regression' AND c.origin IN ('full_suite', 'regression'))
   AND c.test_deploy_state IS DISTINCT FROM 'skipped'
   AND COALESCE((c.fields->>'integrationTests')::boolean, true) = true
   AND c.repo_id IS NOT NULL AND c.home_workstation_id IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM run_environments e
                    WHERE e.card_id = c.id AND e.purpose = 'test' AND e.verdict_at IS NULL AND ${LIVE})
 ORDER BY c.queued_at NULLS LAST, c.created_at
 LIMIT 20`;

export async function provisionPass(ctx: Ctx): Promise<void> {
  const due = await rows<{ id: string; role: string; strict: boolean }>(ctx.pool, NEEDS_ENV_SQL);
  const wss = new Set<string>();
  for (const { id, role, strict } of due) {
    try {
      const ws = await withAppendTx(ctx.pool, async (tx) => {
        const card = await one(tx, 'SELECT * FROM cards WHERE id=$1 FOR UPDATE', [id]);
        if (!card || card.status !== 'queued' || card.claim_id) return null;
        if (await currentTestEnv(tx, id)) return null;
        const project = (await one(tx, 'SELECT * FROM projects WHERE id=$1', [card.project_id])) as Row;
        const r = await startTestRunIn(
          ctx,
          tx,
          { card, project, settings: integrationTestsOf(project), role },
          strict ? { noRebase: true } : {},
        );
        return 'skip' in r ? null : r.wsId;
      });
      if (ws) wss.add(ws);
    } catch (err) {
      ctx.log.warn({ err, cardId: id }, 'could not start a test environment');
    }
  }
  if (wss.size) deliver(ctx, [...wss]);
}

// ------------------------------------------------------------------------------ test deploy (lean team)

/**
 * Was the environment already restarted once at this reviewed commit? The marker lives on the thread, so it survives a
 * server restart; the old note text (no marker) counts too, so a card already in the loop lapses at once.
 */
async function restartedFor(db: Queryable, cardId: string, reviewed: string): Promise<boolean> {
  return !!(await one(
    db,
    `SELECT 1 AS ok FROM thread_messages
      WHERE thread_id=$1 AND (data->>'testDeployRestartOf' = $2
         OR (author_kind = 'system' AND body LIKE $3)) LIMIT 1`,
    [cardId, reviewed, `Test deploy: the environment runs % but ${reviewed.slice(0, 10)} was reviewed;%`],
  ));
}

/**
 * The events for a review that lapsed at Test deploy: back to Review at the present commit with one note saying why. A
 * workflow without a Review stage uses the existing lapse (Build, fresh evidence).
 */
async function reviewLapsedAtTestDeployEvents(
  db: Queryable,
  card: Row,
  def: Parameters<typeof getStage>[0],
  i: { envId: string; reviewed: string; actual: string },
): Promise<AppendInput[]> {
  if (!getStage(def, 'review'))
    return verdictLapsedEvents(
      db,
      card,
      { verdict: 'review', boundSha: i.reviewed, actualSha: i.actual },
      { reason: 'the card branch moved after the review (seen at Test deploy)' },
    );
  return [
    {
      streamId: streamId.card(card.id),
      event: {
        type: 'TestDeployReviewLapsed',
        payload: {
          cardId: card.id,
          envId: i.envId,
          reviewedSha: i.reviewed,
          actualSha: i.actual,
          fromStage: card.stage,
          toStage: 'review',
        },
      },
      actor: SYSTEM_ACTOR,
      scope: projectScope(card.org_id, card.project_id),
    },
    cardMessage(
      card,
      { kind: 'system' },
      'system',
      `Test deploy: the review approved ${i.reviewed.slice(0, 10)} but the branch of ${card.ref} is at ${i.actual.slice(0, 10)}, and the test environment still ran ${i.actual.slice(0, 10)} after a restart at the reviewed commit. The branch moved after the review, so the approval no longer counts: the environment is stopped and ${card.ref} goes back to Review at ${i.actual.slice(0, 10)}. After a new approval it goes through Test deploy again.`,
      { envId: i.envId, testDeployLapseOf: i.reviewed },
    ),
  ];
}

/** The batch of cards one test deploy pass looks at (only cards waiting in a `test_deploy` stage). */
const TEST_DEPLOY_BATCH = 20;

/**
 * The server-run Test deploy stage (lean team, design 5.6): no agent works here. For a card queued in a `server` stage with the
 * `test_deploy` action the server starts the project's test environment for the reviewed commit (never rebased), and moves
 * the card to the next stage when the environment is healthy at that commit. A project or card that needs none moves on at
 * once with the reason recorded. A failed start goes through `handleFailedEnvironments`: a DevOps request parks the card
 * (it stays in Test deploy) and a second failure needs a person. A problem no start can fix (the runner cannot start
 * environments, nobody to run the tests) raises one desk item and the card waits.
 */
export async function testDeployPass(ctx: Ctx): Promise<void> {
  const due = await dueServerStageCards(ctx.pool, 'test_deploy', TEST_DEPLOY_BATCH);
  const wss = new Set<string>();
  for (const { id } of due) {
    try {
      const ws = await withAppendTx(ctx.pool, async (tx) => {
        const card = await one(tx, 'SELECT * FROM cards WHERE id=$1 FOR UPDATE', [id]);
        if (!card || card.status !== 'queued' || card.claim_id) return null;
        const wf = await loadWorkflowById(tx, card.workflow_version_id);
        const stage = wf ? getStage(wf.definition, card.stage) : undefined;
        if (!wf || stage?.kind !== 'server' || stage.server?.action !== 'test_deploy') return null;
        const project = (await one(tx, 'SELECT * FROM projects WHERE id=$1', [card.project_id])) as Row;
        const settings = integrationTestsOf(project);
        const next = (): string =>
          resolveOutcome(wf.definition, workflowView(card), stage.id, 'ready').toStage;
        const done = async (result: 'healthy' | 'skipped', reason: string, env?: Row): Promise<null> => {
          await ctx.store.append(
            [
              {
                streamId: streamId.card(card.id),
                event: {
                  type: 'TestDeployResolved',
                  payload: {
                    cardId: card.id,
                    result,
                    reason,
                    ...(env ? { envId: env.id } : {}),
                    ...(card.head_sha ? { sha: card.head_sha } : {}),
                  },
                },
                actor: SYSTEM_ACTOR,
                scope: projectScope(card.org_id, card.project_id),
              },
              {
                streamId: streamId.card(card.id),
                event: {
                  type: 'StageCompleted',
                  payload: { cardId: card.id, fromStage: stage.id, toStage: next(), outcome: 'ready' },
                },
                actor: SYSTEM_ACTOR,
                scope: projectScope(card.org_id, card.project_id),
              },
              cardMessage(
                card,
                { kind: 'system' },
                'system',
                result === 'healthy'
                  ? `Test deploy: the environment is healthy at the reviewed commit${card.head_sha ? ` ${String(card.head_sha).slice(0, 10)}` : ''}; ${card.ref} goes to Test.`
                  : `Test deploy skipped: ${reason}. ${card.ref} goes to Test without an environment.`,
              ),
            ],
            { tx },
          );
          return null;
        };
        const skip = testDeploySkipReason(card, project, settings);
        if (skip) return done('skipped', skip);
        const env = await currentTestEnv(tx, card.id);
        if (env) {
          if (env.state !== 'healthy') return null; // still coming up (or failed: handleFailedEnvironments deals with it)
          const sources = (env.sources ?? []) as Array<{ repoId: string; commit?: string | null }>;
          const at = sources.find((s) => s.repoId === card.repo_id)?.commit ?? null;
          if (card.head_sha && at && at !== card.head_sha) {
            // Healthy, but at another commit than the reviewed one. The server stops it on purpose, so however it
            // ends (the runner reports this stop as failed) it is not a failed start: it is marked handled so
            // handleFailedEnvironments neither parks nor hard-stops the card.
            const reviewed = String(card.head_sha);
            await exec(tx, 'UPDATE run_environments SET failure_handled=true WHERE id=$1', [env.id]);
            if (!(await restartedFor(tx, card.id, reviewed))) {
              // The first time for this reviewed commit: a new environment is started next pass.
              await requestStopIn(ctx, tx, env, null, 'failed');
              await ctx.store.append(
                [
                  cardMessage(
                    card,
                    { kind: 'system' },
                    'system',
                    `Test deploy: the environment runs ${String(at).slice(0, 10)} but ${reviewed.slice(0, 10)} was reviewed; it is restarted at the reviewed commit.`,
                    { envId: env.id, testDeployRestartOf: reviewed },
                  ),
                ],
                { tx },
              );
              return env.workstation_id as string;
            }
            // Restarted once already and it still runs another commit: the branch moved after the review.
            await requestStopIn(ctx, tx, env, null, 'card_left_test');
            await ctx.store.append(
              await reviewLapsedAtTestDeployEvents(tx, card, wf.definition, {
                envId: env.id,
                reviewed,
                actual: String(at),
              }),
              { tx },
            );
            return env.workstation_id as string;
          }
          return done('healthy', 'the environment is healthy at the reviewed commit', env);
        }
        const started = await startTestRunIn(
          ctx,
          tx,
          { card, project, settings, role: 'tester' },
          { noRebase: true },
        );
        if (!('skip' in started)) return started.wsId;
        // A full workstation: the card waits for a free environment (no Desk item, no DevOps request, no attempt).
        if (started.code === ENV_LIMIT_CODE) return null;
        // Waiting for the workstation (offline) is normal; the rest needs a person, once.
        if (waitsQuietly(started.skip)) return null;
        const subjectKey = `test_deploy:${card.id}`;
        if (!(await openItemForSubject(tx, card.org_id, subjectKey)))
          await raiseOrCoalesce(
            ctx,
            {
              subjectKey,
              orgId: card.org_id,
              kind: 'alert',
              subkind: DESK_SUBKIND.testEnvironment,
              title: `${card.ref} cannot be deployed for testing: ${started.skip}`,
              body: `The server could not start the test environment for ${card.ref}: ${started.skip}. The card waits in Test deploy and is tried again on every pass; fix the cause (or switch on "test without an environment" in the project settings) and it moves on by itself.`,
              pinned: true,
              projectId: card.project_id,
              cardId: card.id,
              actor: SYSTEM_ACTOR,
              scope: projectScope(card.org_id, card.project_id),
            },
            { tx },
          );
        return null;
      });
      if (ws) wss.add(ws);
    } catch (err) {
      ctx.log.warn({ err, cardId: id }, 'could not run the test deploy of a card');
    }
  }
  if (wss.size) deliver(ctx, [...wss]);
}

/**
 * Failed only because it could not free its ports after a stop, not a failed start. `stop_reason` is the runner's end
 * reason: a start that failed and then left ports held ends as 'failed' and keeps the failed-start handling.
 */
function couldNotStop(env: Row): boolean {
  return env.stop_problem != null && env.stop_reason !== 'failed';
}

/**
 * A test environment that failed (its plan did not work and the DevOps engineer could not repair it, or the runner
 * refused it): the card waits for that DevOps request and then tries again; a second failure needs a person. An
 * environment that failed only because it could not stop cleanly (ports still held after a stop) is not a failed start:
 * it is explained on the card thread, and the card is neither hard-stopped nor parked. An environment the server stopped
 * to restart it at the reviewed commit (testDeployPass) is marked handled when it is stopped and never comes here.
 */
async function handleFailedEnvironments(ctx: Ctx): Promise<void> {
  const failed = await rows<{ id: string }>(
    ctx.pool,
    `SELECT e.id FROM run_environments e WHERE e.purpose='test' AND e.state='failed' AND NOT e.failure_handled
      ORDER BY e.updated_at LIMIT 20`,
  );
  for (const { id } of failed) {
    try {
      await withAppendTx(ctx.pool, async (tx) => {
        const env = await one(tx, 'SELECT * FROM run_environments WHERE id=$1 FOR UPDATE', [id]);
        if (!env || env.failure_handled) return;
        await exec(tx, 'UPDATE run_environments SET failure_handled=true WHERE id=$1', [id]);
        const card = env.card_id
          ? await one(tx, 'SELECT * FROM cards WHERE id=$1 FOR UPDATE', [env.card_id])
          : null;
        // Nothing waits for it any more: the card moved on, was cancelled, or got another environment.
        if (!card || card.status !== 'queued' || card.claim_id) return;
        if ((await stageEnvironmentOf(tx, card)) !== 'project') return;
        if (couldNotStop(env)) {
          const problem = RunStopProblemSchema.safeParse(env.stop_problem).data;
          await ctx.store.append(
            [
              cardMessage(
                card,
                { kind: 'system' },
                'system',
                `The previous test environment of ${card.ref} could not stop cleanly${problem ? `: ${stopProblemText(problem)}` : ''}. ` +
                  'This is not a failed start, so the card is not parked: a new environment is started for it and waits for those ports if it needs them.',
                { envId: env.id },
              ),
            ],
            { tx },
          );
          return;
        }
        const reason = (env.last_error as string | null) ?? 'it did not come up';
        const events: AppendInput[] = [];
        const attempts = Number(card.env_parks);
        if (attempts >= MAX_ENV_ATTEMPTS || !env.devops_request_id) {
          events.push(
            ...testEnvironmentHardStop(
              card,
              'run_failed',
              reason.slice(0, 300),
              attempts >= MAX_ENV_ATTEMPTS
                ? 'The DevOps engineer already tried to make the project run twice.'
                : 'It failed before the DevOps engineer could look at it.',
            ),
          );
        } else {
          events.push(
            {
              streamId: streamId.card(card.id),
              event: {
                type: 'TestEnvironmentParked',
                payload: {
                  cardId: card.id,
                  requestId: env.devops_request_id,
                  problem: 'run_failed',
                  detail: reason.slice(0, 300),
                },
              },
              actor: SYSTEM_ACTOR,
              scope: projectScope(card.org_id, card.project_id),
            },
            cardMessage(
              card,
              { kind: 'system' },
              'system',
              `The test environment for ${card.ref} did not come up (${reason.slice(0, 300)}). The card waits for the DevOps engineer's request to finish and then tries again.`,
              { envId: env.id },
            ),
          );
        }
        await ctx.store.append(events, { tx });
      });
    } catch (err) {
      ctx.log.warn({ err, envId: id }, 'could not deal with a failed test environment');
    }
  }
}

/**
 * Test environments past their purpose are stopped with their own cause: the card is done, cancelled or no longer at an
 * environment stage (card_left_test: failed, cancelled, sent back, moved by the owner), or the tester's shift ended
 * without a verdict and nobody claimed the card since (shift_ended; the card is locked and its claim re-checked).
 */
async function sweepTestEnvironments(ctx: Ctx): Promise<void> {
  const stale = (await pastPurpose(ctx, ctx.pool, {})).filter(
    (d) => d.cause === 'card_left_test' || d.cause === 'shift_ended',
  );
  const wss = new Set<string>();
  for (const d of stale) {
    try {
      await withAppendTx(ctx.pool, async (tx) => {
        const env = await one(tx, 'SELECT * FROM run_environments WHERE id=$1 FOR UPDATE', [d.id]);
        if (!env || env.purpose !== 'test' || env.stop_requested_at || !isLiveRunState(env.state)) return;
        if (env.state === 'stopping') return;
        if (d.cause === 'shift_ended') {
          const card = await one(tx, 'SELECT claim_id FROM cards WHERE id=$1 FOR UPDATE', [env.card_id]);
          if (card?.claim_id) return; // a claim landed in the same moment: the tester uses it
        }
        if (await requestStopIn(ctx, tx, env, null, d.cause)) wss.add(env.workstation_id);
      });
    } catch (err) {
      ctx.log.warn({ err, envId: d.id }, 'could not stop a finished test environment');
    }
  }
  if (wss.size) deliver(ctx, [...wss]);
}

/**
 * A card shift ended without a report (crashed, timed out, stopped, asked a blocking question): the test environment it
 * used is over (a fresh one is started when the card is queued again). Call inside the transaction that ends the shift,
 * after the claim is released. Returns the workstation to nudge.
 */
export async function endTestEnvironmentForShiftIn(ctx: Ctx, tx: Tx, card: Row): Promise<string | null> {
  const env = await currentTestEnv(tx, card.id);
  if (!env || env.stop_requested_at || env.state === 'stopping') return null;
  const locked = await one(tx, 'SELECT * FROM run_environments WHERE id=$1 FOR UPDATE', [env.id]);
  if (!locked) return null;
  return (await requestStopIn(ctx, tx, locked, null, 'shift_ended')) ? (env.workstation_id as string) : null;
}

// ----------------------------------------------------------------------------------------------- verdict

/**
 * The tester's verdict (or any outcome of an environment stage) was recorded: the environment is stopped, except after a
 * failure where it is kept `keepOnFailureMin` for inspection. Call inside the transaction that appends the outcome.
 * Returns the workstation to nudge.
 */
export async function endTestEnvironmentIn(
  ctx: Ctx,
  tx: Tx,
  card: Row,
  failed: boolean,
): Promise<string | null> {
  const env = await currentTestEnv(tx, card.id);
  if (!env) return null;
  const now = ctx.clock.now();
  const project = await one(tx, 'SELECT integration_tests FROM projects WHERE id=$1', [card.project_id]);
  const keepMin = integrationTestsOf(project).keepOnFailureMin;
  if (failed && keepMin > 0 && env.state === 'healthy') {
    await exec(tx, 'UPDATE run_environments SET verdict_at=$2, expires_at=$3, updated_at=$2 WHERE id=$1', [
      env.id,
      now,
      new Date(now.getTime() + keepMin * 60_000),
    ]);
    return null;
  }
  await exec(tx, 'UPDATE run_environments SET verdict_at=$2 WHERE id=$1', [env.id, now]);
  await requestStopIn(ctx, tx, env, null, 'verdict');
  return env.workstation_id as string;
}

// ---------------------------------------------------------------------- rejected: environment not ready

/** What a run problem appends, and the workstations it queued runner commands for (deliver after the commit). */
export interface RunProblemResult {
  events: AppendInput[];
  workstationIds: string[];
}

/**
 * A tester shift found no healthy environment (`environment_not_ready` with a run problem): the environment is over, and
 * the DevOps engineer is asked to get the project running (a new environment with a forced request); the card is parked
 * until that request finishes. A second time needs a person.
 */
export async function runProblemEvents(
  ctx: Ctx,
  tx: Tx,
  card: Row,
  env: NonNullable<RunnerToServerOf<'shift.rejected'>['environment']>,
): Promise<RunProblemResult> {
  const wss = new Set<string>();
  const out = (events: AppendInput[]): RunProblemResult => ({ events, workstationIds: [...wss] });
  const problem = env.problem as TestEnvProblem;
  const detail = env.detail ?? '';
  // A deployed target that does not answer is nobody's to start: the owner fixes it, then resolves the item.
  const settings = integrationTestsOf(
    await one(tx, 'SELECT integration_tests FROM projects WHERE id=$1', [card.project_id]),
  );
  if (problem === 'target_unreachable' || settings.mode === 'remote')
    return out(
      testEnvironmentHardStop(
        card,
        problem,
        detail,
        'Check that the deployed target answers from the computer of the tester, then resolve this item and the card returns to the Test queue.',
      ),
    );
  // The environment the runner could not use is over.
  const stale = await rows(
    tx,
    `SELECT e.* FROM run_environments e WHERE e.card_id=$1 AND e.purpose='test' AND e.verdict_at IS NULL AND ${LIVE} FOR UPDATE`,
    [card.id],
  );
  for (const e of stale) {
    await exec(tx, 'UPDATE run_environments SET failure_handled=true WHERE id=$1', [e.id]);
    if (!e.stop_requested_at && (await requestStopIn(ctx, tx, e, null, 'not_ready')))
      wss.add(e.workstation_id as string);
  }
  if (Number(card.env_parks) >= MAX_ENV_ATTEMPTS)
    return out(
      testEnvironmentHardStop(
        card,
        problem,
        detail,
        'The DevOps engineer already tried to make the project run twice.',
      ),
    );
  const project = (await one(tx, 'SELECT * FROM projects WHERE id=$1', [card.project_id])) as Row;
  const stageRole = await one(
    tx,
    'SELECT claim_role, env_strict FROM workflow_stages WHERE workflow_version_id=$1 AND stage_id=$2',
    [card.workflow_version_id, card.stage],
  );
  const started = await startTestRunIn(
    ctx,
    tx,
    {
      card,
      project,
      settings: integrationTestsOf(project),
      ...(stageRole?.claim_role ? { role: stageRole.claim_role as string } : {}),
    },
    {
      forceDevops: true,
      ownStopsFree: true,
      failure: detail || PROBLEM_TEXT[problem],
      ...(stageRole?.env_strict ? { noRebase: true } : {}),
    },
  );
  // A full workstation is no fault: the card goes back to the queue and the Test deploy pass starts it when a slot is free.
  if ('skip' in started && started.code === ENV_LIMIT_CODE)
    return out([
      cardMessage(
        card,
        { kind: 'system' },
        'system',
        `${PROBLEM_TEXT[problem]}${detail ? ` (${detail})` : ''}. The computer runs its limit of test environments; ${card.ref} waits for a free one.`,
      ),
    ]);
  if ('skip' in started || !started.requestId)
    return out(
      testEnvironmentHardStop(
        card,
        problem,
        detail,
        'skip' in started
          ? `It could not be started again: ${started.skip}.`
          : 'The DevOps engineer could not be asked.',
      ),
    );
  // the stop and the new start go out after the commit: the handler delivers to these workstations
  wss.add(started.wsId);
  return out([
    {
      streamId: streamId.card(card.id),
      event: {
        type: 'TestEnvironmentParked',
        payload: { cardId: card.id, requestId: started.requestId, problem, detail },
      },
      actor: SYSTEM_ACTOR,
      scope: projectScope(card.org_id, card.project_id),
    },
    cardMessage(
      card,
      { kind: 'system' },
      'system',
      `${PROBLEM_TEXT[problem]}${detail ? ` (${detail})` : ''}. The DevOps engineer was asked to get the project running; ${card.ref} is parked until the request completes.`,
      { requestId: started.requestId, problem },
    ),
  ]);
}

// ----------------------------------------------------------------------------------- suite results

/** Normalises a report: a pass after an earlier failure of the same suite in this shift is `flaky`; counts attempts. */
export function normaliseSuiteReport(
  report: TestSuiteReport,
  earlier: ReadonlyArray<{ status: string }>,
): TestSuiteReport {
  const hadFailure = earlier.some((r) => r.status === 'failed' || r.status === 'timeout');
  let status = report.status;
  if (status === 'flaky' && !hadFailure) status = 'passed';
  if (status === 'passed' && hadFailure) status = 'flaky';
  return { ...report, status, attempts: earlier.length + 1 };
}

/** `aom test suite`: the runner parsed the report; the server records it for the shift's card. */
export async function recordSuiteResult(
  ctx: Ctx,
  shift: Row,
  params: Record<string, unknown>,
): Promise<[boolean, unknown?, string?]> {
  const parsed = TestSuiteReportSchema.safeParse(params);
  if (!parsed.success)
    return [
      false,
      undefined,
      `invalid suite report: ${parsed.error.issues.map((i) => i.message).join('; ')}`,
    ];
  if (shift.kind !== 'card' || !shift.card_id)
    return [false, undefined, '`aom test suite` is for a tester shift on a card'];
  return withAppendTx(ctx.pool, async (tx): Promise<[boolean, unknown?, string?]> => {
    const card = await one(tx, 'SELECT * FROM cards WHERE id=$1 FOR UPDATE', [shift.card_id]);
    if (!card || card.claim_shift_id !== shift.id)
      return [false, undefined, 'this shift no longer holds the claim on the card'];
    const agent = await one(tx, 'SELECT role_key FROM agents WHERE id=$1', [shift.agent_id]);
    if (agent?.role_key !== 'tester') return [false, undefined, 'only a tester reports suites'];
    const project = (await one(tx, 'SELECT * FROM projects WHERE id=$1', [card.project_id])) as Row;
    const settings = integrationTestsOf(project);
    const unit = unitSuites(settings, card.repo_id ?? null).find(
      (s) => s.name.toLowerCase() === parsed.data.name.toLowerCase(),
    );
    // A unit suite that "What the regression runs" turns off is never run and never reported.
    if (
      unit &&
      isSuiteCard(card.card_type, card.origin) &&
      !regressionUnitSuites(settings, card.repo_id ?? null, effectiveScope(card, project)).some(
        (u) => u.name === unit.name,
      )
    )
      return [
        false,
        undefined,
        `"${unit.name}" is off for this run (What the regression runs): it is not reported`,
      ];
    // A unit suite is the runner's measurement on a suite card, never the agent's report.
    if (unit && !(parsed.data.kind === 'unit' && parsed.data.measured))
      return [
        false,
        undefined,
        `"${unit.name}" is a unit suite: the runner runs it and reports the result itself; do not report it with \`aom test suite\``,
      ];
    if (!unit && parsed.data.kind === 'unit')
      return [false, undefined, `"${parsed.data.name}" is not a confirmed unit suite of this repository`];
    const testerSuite = testerSuites(settings).find(
      (s) => s.name.toLowerCase() === parsed.data.name.toLowerCase(),
    );
    const configured = unit ?? testerSuite;
    const earlier = await rows<{ status: string }>(
      tx,
      `SELECT status FROM test_suite_results WHERE shift_id=$1 AND lower(suite)=lower($2) ORDER BY created_at, event_seq`,
      [shift.id, parsed.data.name],
    );
    const report = normaliseSuiteReport(parsed.data, earlier);
    const env = await one(
      tx,
      `SELECT e.id FROM run_environments e WHERE e.card_id=$1 AND e.purpose='test' AND ${LIVE} ORDER BY e.created_at DESC LIMIT 1`,
      [card.id],
    );
    const remote =
      settings.mode === 'remote' ? await remoteEnvironment(tx, card.project_id, settings) : undefined;
    if (
      remote?.target &&
      configured?.destructive &&
      !remote.target.destructiveOk &&
      report.status !== 'skipped'
    )
      return [
        false,
        undefined,
        `suite "${configured.name}" writes or deletes data and ${remote.target.name} does not allow that: do not run it; report it with --status skipped`,
      ];
    const attachment = report.attachmentName
      ? await one(
          tx,
          `SELECT id FROM card_attachments WHERE card_id=$1 AND name=$2 ORDER BY created_at DESC LIMIT 1`,
          [card.id, report.attachmentName],
        )
      : undefined;
    await ctx.store.append(
      [
        {
          streamId: streamId.card(card.id),
          event: {
            type: 'TestSuiteReported',
            payload: {
              cardId: card.id,
              shiftId: shift.id,
              testerAgentId: shift.agent_id,
              suite: configured?.name ?? report.name,
              kind: unit ? ('unit' as const) : (testerSuite?.kind ?? null),
              envMode: remote?.target ? 'remote' : env ? 'local' : null,
              envId: remote?.target ? null : (env?.id ?? null),
              deployTargetId: remote?.target?.id ?? null,
              commit: report.commit ?? null,
              status: report.status,
              passed: report.passed,
              failed: report.failed,
              skipped: report.skipped,
              durationMs: report.durationMs,
              attempts: report.attempts,
              failures: report.failures,
              attachmentId: attachment?.id ?? report.attachmentId ?? null,
              note: report.note ?? null,
            },
          },
          actor: { kind: 'agent', id: shift.agent_id },
          scope: projectScope(card.org_id, card.project_id),
        },
      ],
      { tx },
    );
    if (report.status === 'flaky')
      await flakyNotice(ctx, tx, card, configured?.name ?? report.name).catch((err) =>
        ctx.log.warn({ err }, 'could not raise the flaky suite notice'),
      );
    const retriesLeft = settings.flakyRetry - earlier.length;
    const message =
      report.status === 'flaky'
        ? `Recorded as flaky (failed, then passed on attempt ${report.attempts}).`
        : report.status === 'failed' || report.status === 'timeout'
          ? retriesLeft > 0
            ? `Recorded as ${report.status}. Run suite "${report.name}" once more and report that run too: a pass after a failure counts as flaky.`
            : `Recorded as ${report.status}. Report the bug with \`aom test fail\` unless the failure is in your own tests.`
          : `Recorded as ${report.status}.`;
    return [true, { status: report.status, attempts: report.attempts, message }];
  });
}

/** A suite that was flaky three times in seven days: one desk notice per project and suite until it is acknowledged. */
async function flakyNotice(ctx: Ctx, tx: Tx, card: Row, suite: string): Promise<void> {
  const since = new Date(ctx.clock.now().getTime() - FLAKY_WINDOW_DAYS * 86_400_000);
  const n = await one(
    tx,
    `SELECT count(*)::int AS n FROM test_suite_results WHERE project_id=$1 AND lower(suite)=lower($2) AND status='flaky' AND created_at >= $3`,
    [card.project_id, suite, since],
  );
  if (Number(n?.n) < FLAKY_NOTICE_COUNT) return;
  const title = `Suite "${suite}" is flaky`;
  const open = await one(
    tx,
    `SELECT 1 AS x FROM desk_items WHERE project_id=$1 AND subkind=$2 AND title=$3 AND status='open'`,
    [card.project_id, DESK_SUBKIND.flakySuite, title],
  );
  if (open) return;
  const deskItemId = randomUUID();
  await ctx.store.append(
    [
      {
        streamId: streamId.desk(deskItemId),
        event: {
          type: 'DeskItemCreated',
          payload: {
            deskItemId,
            kind: 'alert',
            subkind: DESK_SUBKIND.flakySuite,
            title,
            body: `The tester's runs of "${suite}" failed and then passed on a retry ${n?.n} times in the last ${FLAKY_WINDOW_DAYS} days. Cards still pass, but a test that cannot be trusted wastes time: look at it, or at the environment it runs in.`,
            options: [],
            blocking: false,
            pinned: false,
            projectId: card.project_id,
            affectedCardIds: [],
            askedBy: { kind: 'system' },
          },
        },
        actor: SYSTEM_ACTOR,
        scope: projectScope(card.org_id, card.project_id),
      },
    ],
    { tx },
  );
}

/** The suites a `aom test pass` still waits for in this shift (empty: it may pass). */
export async function openSuitesOf(db: Queryable, card: Row, shift: Row): Promise<string[]> {
  const project = await one(db, 'SELECT integration_tests, regression_scope FROM projects WHERE id=$1', [
    card.project_id,
  ]);
  const settings = integrationTestsOf(project);
  const results = await rows(
    db,
    `SELECT suite, status FROM test_suite_results WHERE shift_id=$1 ORDER BY created_at, event_seq`,
    [shift.id],
  );
  return [
    ...openUnits(card, settings, results, project),
    ...(await openTesterSuites(db, card, settings, results)),
  ];
}

/**
 * A suite card (regression, full suite) does not pass while a confirmed unit suite of its repository has no passing result
 * measured by the runner in this shift (failed, timed out, still running or unreported). Empty for any other card.
 */
function openUnits(
  card: Row,
  settings: ReturnType<typeof integrationTestsOf>,
  results: Row[],
  project: Row | null | undefined,
): string[] {
  if (!isSuiteCard(card.card_type, card.origin)) return [];
  return suitesWithoutPass(
    regressionUnitSuites(settings, card.repo_id ?? null, effectiveScope(card, project)),
    results.map((r) => ({ suite: r.suite, status: r.status })),
  );
}

/** The unit suites a suite card's `aom test pass` still waits for in this shift (empty: it may pass). */
export async function openUnitSuitesOf(db: Queryable, card: Row, shift: Row): Promise<string[]> {
  if (!isSuiteCard(card.card_type, card.origin)) return [];
  const project = await one(db, 'SELECT integration_tests, regression_scope FROM projects WHERE id=$1', [
    card.project_id,
  ]);
  const results = await rows(
    db,
    `SELECT suite, status FROM test_suite_results WHERE shift_id=$1 ORDER BY created_at, event_seq`,
    [shift.id],
  );
  return openUnits(card, integrationTestsOf(project), results, project);
}

/**
 * The unit suites the card's builder handoff did not finish (no failures, GWP-118) and that have no passing result measured
 * by the runner in this shift: they run in full in Test, and `aom test pass` waits for them. Empty for a suite card (its own
 * gate above) and when the build evidence has none.
 */
export async function openHandoffUnfinishedOf(db: Queryable, card: Row, shift: Row): Promise<string[]> {
  if (isSuiteCard(card.card_type, card.origin)) return [];
  const left = unfinishedSuites((card.build_evidence as { checks?: CheckEvidence[] } | null)?.checks).map(
    (n) => n.toLowerCase(),
  );
  if (!left.length) return [];
  const project = await one(db, 'SELECT integration_tests FROM projects WHERE id=$1', [card.project_id]);
  const units = unitSuites(integrationTestsOf(project), card.repo_id ?? null).filter((u) =>
    left.includes(u.name.toLowerCase()),
  );
  if (!units.length) return [];
  const results = await rows(
    db,
    `SELECT suite, status FROM test_suite_results WHERE shift_id=$1 ORDER BY created_at, event_seq`,
    [shift.id],
  );
  return suitesWithoutPass(
    units,
    results.map((r) => ({ suite: r.suite, status: r.status })),
  );
}

async function openTesterSuites(
  db: Queryable,
  card: Row,
  settings: ReturnType<typeof integrationTestsOf>,
  results: Row[],
): Promise<string[]> {
  if ((await stageEnvironmentOf(db, card)) !== 'project') return [];
  const remote =
    settings.mode === 'remote' ? await remoteEnvironment(db, card.project_id, settings) : undefined;
  let suites = testerSuites(settings);
  if (remote?.target) {
    // Against a target that does not allow tests that change data, the destructive suites are skipped, not required.
    if (!remote.target.destructiveOk) suites = suites.filter((x) => !x.destructive);
  } else if (!(await currentTestEnv(db, card.id)) && results.length === 0) {
    // The shift tested against an environment when it is up, or when the tester already reported suites from it.
    return [];
  }
  return suitesWithoutPass(
    suites,
    results.map((r) => ({ suite: r.suite, status: r.status })),
  );
}

/** `aom env suites propose`: suites the tester found; they wait unconfirmed in the project settings. */
export async function proposeSuites(
  ctx: Ctx,
  shift: Row,
  params: Record<string, unknown>,
): Promise<[boolean, unknown?, string?]> {
  const list = Array.isArray(params.suites) ? params.suites : [];
  if (list.length === 0) return [false, undefined, 'no suites to propose'];
  if (!shift.card_id) return [false, undefined, 'this shift has no card'];
  return withAppendTx(ctx.pool, async (tx): Promise<[boolean, unknown?, string?]> => {
    const card = await one(tx, 'SELECT * FROM cards WHERE id=$1', [shift.card_id]);
    if (!card) return [false, undefined, 'card not found'];
    const repos = await rows<{ id: string; name: string }>(
      tx,
      'SELECT id, name FROM project_repos WHERE project_id=$1 AND removed_at IS NULL',
      [card.project_id],
    );
    const repoIds = repos.map((r) => r.id);
    // A suite names its repository by name (default: the card's).
    const parsed = list.map((s) => {
      const given = (s as { repo?: string; repoId?: string }).repo ?? (s as { repoId?: string }).repoId;
      const repoId =
        repos.find((r) => r.id === given || r.name.toLowerCase() === String(given ?? '').toLowerCase())?.id ??
        card.repo_id;
      // A proposed check gets a timeout the owner can save (default 5, at most the limit); set here, never in the projector.
      const raw = s as { kind?: string; timeoutMin?: unknown };
      const timeout =
        raw.kind === 'unit'
          ? {
              timeoutMin: Math.min(
                120,
                typeof raw.timeoutMin === 'number' && raw.timeoutMin >= 1 ? raw.timeoutMin : 30,
              ),
            }
          : raw.kind === 'check'
            ? {
                timeoutMin: Math.min(
                  CHECK_TIMEOUT_MAX_MIN,
                  typeof raw.timeoutMin === 'number' && raw.timeoutMin >= 1 ? raw.timeoutMin : 5,
                ),
              }
            : {};
      return IntegrationSuiteSchema.safeParse({ ...(s as object), ...timeout, repoId, confirmed: false });
    });
    const bad = parsed.find((r) => !r.success);
    if (bad && !bad.success) return [false, undefined, `invalid suite: ${bad.error.issues[0]?.message}`];
    const ok = parsed.flatMap((r) => (r.success ? [r.data] : []));
    const valid = ok.filter((s) => repoIds.includes(s.repoId));
    if (valid.length === 0) return [false, undefined, 'the suites name no repository of this project'];
    await ctx.store.append(
      [
        {
          streamId: streamId.project(card.project_id),
          event: {
            type: 'IntegrationSuitesProposed',
            payload: { projectId: card.project_id, cardId: card.id, suites: valid },
          },
          actor: { kind: 'agent', id: shift.agent_id },
          scope: projectScope(card.org_id, card.project_id),
        },
      ],
      { tx },
    );
    return [
      true,
      {
        proposed: valid.map((s) => s.name),
        message: 'Proposed. The project owner confirms suites in the project settings.',
      },
    ];
  });
}

/** `aom env suites`: the project's suites for the tester (confirmed ones are required, the rest proposals). */
export async function suitesFor(db: Queryable, shift: Row): Promise<[boolean, unknown?, string?]> {
  if (!shift.card_id) return [false, undefined, 'this shift has no card'];
  const card = await one(db, 'SELECT project_id FROM cards WHERE id=$1', [shift.card_id]);
  if (!card) return [false, undefined, 'card not found'];
  const project = await one(db, 'SELECT integration_tests FROM projects WHERE id=$1', [card.project_id]);
  const s = integrationTestsOf(project);
  return [true, { mode: s.mode, flakyRetry: s.flakyRetry, suites: testerSuites(s) }];
}

// --------------------------------------------------------------------- leaving Review: the test guard

export interface ReviewApprovedPlan {
  toStage: string;
  /** The card moves to this (newer) built-in `code` version. */
  workflowVersionId?: string;
  /** The card's own flag, recorded because it was not set (or the card changes version). */
  integrationTests?: boolean;
}

/**
 * Where an approved card goes next (docs/design/run-and-integration-tests.md D8, backlog #71). A card on a built-in
 * `code` version older than the newest moves to it as it leaves Review (the same stages up to Test; v5 always runs the
 * Test stage and gives it the environment when the card's `integrationTests` is on) and a card whose `integrationTests`
 * was never set takes the project's setting now. A card already in Test or beyond is never touched. Null: nothing changes.
 */
export async function reviewApprovedPlan(
  tx: Queryable,
  card: Row,
  wf: WorkflowVersionRow,
  outcomeId: string,
): Promise<ReviewApprovedPlan | null> {
  let def = wf.definition;
  let upgraded: string | undefined;
  if (def.builtIn && def.key === 'code' && getStage(def, 'test')) {
    const latest = await resolveWorkflow(tx, card.org_id, 'code', card.project_id, { classic: true });
    if (
      latest &&
      latest.orgId === null &&
      latest.version > wf.version &&
      getStage(latest.definition, 'test')?.environment === 'project'
    ) {
      def = latest.definition;
      upgraded = latest.id;
    }
  }
  if (!workflowHasIntegrationGuard(def)) return null;
  const own = (card.fields as Record<string, unknown> | null)?.integrationTests;
  if (!upgraded && typeof own === 'boolean') return null; // set already: the plain resolution is right
  const project = await one(tx, 'SELECT integration_tests FROM projects WHERE id=$1', [card.project_id]);
  const flag = cardIntegrationTests(card, integrationTestsOf(project));
  const view: WorkflowCardView = {
    ...workflowView(card),
    fields: { ...((card.fields as Record<string, unknown> | null) ?? {}), integrationTests: flag },
  };
  return {
    toStage: resolveOutcome(def, view, 'review', outcomeId).toStage,
    ...(upgraded ? { workflowVersionId: upgraded } : {}),
    integrationTests: flag,
  };
}
