import { randomUUID } from 'node:crypto';
import {
  type CompletionAction,
  failingTestLabel,
  type IntegrationSuite,
  knownFailuresOf,
  LocalTestServicesSchema,
  MERGE_CHECK_CAPABILITY,
  MERGE_CHECK_LAND_CAPABILITY,
  type MergeCheckLandPayload,
  MergeCheckLandResultSchema,
  type MergeCheckProgressPayload,
  type MergeCheckRunPayload,
  MergeCheckRunResultSchema,
  type MergeCheckTest,
  streamId,
  unitSuiteKey,
  unitSuites,
} from '@aom/shared';
import type { Ctx } from '../context.ts';
import { exec, one, type Queryable, type Row, rows } from '../db/sql.ts';
import { type Tx, withAppendTx } from '../db/tx.ts';
import type { AppendInput } from '../eventstore/types.ts';
import { completeCommand, enqueueRunnerCommand } from '../runner-gateway/commands-queue.ts';
import { cardMessage, projectScope, SYSTEM_ACTOR } from './common.ts';
import { anyItemForSubject, openItemForSubject, raiseOrCoalesce } from './desk-coalesce.ts';
import {
  applyFinalizeResult,
  finalizePayload,
  orderGateRefusal,
  orderHeldEvents,
  queueExecute,
} from './finalize.ts';
import { integrationTestsOf } from './integration-tests.ts';
import {
  type BaseFailing,
  type BatchContext,
  baseFailingOf,
  type CoveredSuite,
  conflictEntry,
  coveredSuites,
  failingTests,
  judgeBatch,
  type LandingRoute,
  type LaneStep,
  landingRoute,
  laneCap,
  laneStep,
  MERGE_CHECK_NOT_RUN_MAX,
  nextBatch,
  notRunReason,
  type SuiteFailing,
} from './merge-check-verdict.ts';
import { judgeSuite } from './post-merge-bugs.ts';

/**
 * The merge-check queue: a card in the finalize flow waits in the queue of its repository and working branch until the
 * workstation's merge-check service ran the confirmed unit suites green on the working branch with the card merged in;
 * then exactly the tested result lands. Plain server code driven by runner results and the delivery sweep: the queue is
 * the projection of the MergeCheck* events, nothing is held in memory.
 */

/** A command not picked up by then did not run. */
export const MERGE_CHECK_DELIVERY_MS = 10 * 60_000;
/** Waiting for the service (it runs one job at a time) before the job starts. */
export const MERGE_CHECK_QUEUE_MS = 60 * 60_000;
/** The service's own job limit when the runner does not say. */
export const MERGE_CHECK_JOB_LIMIT_MS = 120 * 60_000;
/** Slack on top of the job limit before the server gives up on a started job. */
export const MERGE_CHECK_SLACK_MS = 10 * 60_000;
/**
 * A workstation not connected and not seen for this long cannot run or land a merge check (a runner restart is
 * shorter); an undelivered command expires after the same time.
 */
export const MERGE_CHECK_WORKSTATION_GRACE_MS = MERGE_CHECK_DELIVERY_MS;
/** An open entry with no progress of its own or of its lane for this long is reported once on the Desk (the backstop). */
export const MERGE_CHECK_STALL_MS = 2 * 60 * 60_000;

export interface Lane {
  orgId: string;
  projectId: string;
  repoId: string;
  branch: string;
}

/** What `finalizeTail` would have recorded at once: replayed into `FinalizeRequested` when the card lands. */
export interface LandingRequest {
  requestedBy: string;
  actor: AppendInput['actor'];
  waiver: 'large' | 'high_risk' | 'involvement' | null;
  text: string;
  expectedSha?: string | undefined;
}

const lockLane = (tx: Queryable, repoId: string, branch: string) =>
  exec(tx, 'SELECT pg_advisory_xact_lock(hashtext($1))', [`merge-check:${repoId}:${branch}`]);

async function hasCapability(db: Queryable, workstationId: string, capability: string): Promise<boolean> {
  return !!(await one(
    db,
    `SELECT 1 FROM workstation_capabilities c WHERE c.workstation_id=$1 AND $2 = ANY(c.capabilities)`,
    [workstationId, capability],
  ));
}

/** The workstation can run and land a merge check now: active, both capabilities, connected or seen within the grace. */
async function workstationAvailable(db: Queryable, workstationId: string, now: Date): Promise<boolean> {
  return !!(await one(
    db,
    `SELECT 1 FROM workstations w JOIN workstation_capabilities c ON c.workstation_id = w.id
      WHERE w.id=$1 AND w.status='active' AND $2 = ANY(c.capabilities) AND $3 = ANY(c.capabilities)
        AND (w.connected OR w.last_seen_at > $4)`,
    [
      workstationId,
      MERGE_CHECK_CAPABILITY,
      MERGE_CHECK_LAND_CAPABILITY,
      new Date(now.getTime() - MERGE_CHECK_WORKSTATION_GRACE_MS).toISOString(),
    ],
  ));
}

type Availability = (workstationId: string | null | undefined) => Promise<boolean>;

/** `workstationAvailable`, asked once per workstation (a lane's entries live on a few workstations at most). */
function availability(db: Queryable, now: Date): Availability {
  const known = new Map<string, Promise<boolean>>();
  return (ws) => {
    if (!ws) return Promise.resolve(false);
    let p = known.get(ws);
    if (!p) {
      p = workstationAvailable(db, ws, now);
      known.set(ws, p);
    }
    return p;
  };
}

/** The working branch a card lands on. */
async function laneOf(db: Queryable, card: Row): Promise<Lane | null> {
  if (!card.repo_id) return null;
  const r = await one(
    db,
    `SELECT COALESCE($2::text, r.working_branch, p.working_branch) AS branch
       FROM project_repos r JOIN projects p ON p.id = r.project_id WHERE r.id=$1`,
    [card.repo_id, card.base_branch ?? null],
  );
  if (!r?.branch) return null;
  return { orgId: card.org_id, projectId: card.project_id, repoId: card.repo_id, branch: r.branch };
}

const suitesOf = (project: Row | null | undefined, repoId: string): IntegrationSuite[] =>
  project ? unitSuites(integrationTestsOf(project), repoId) : [];

/** Is the card queued for the merge check, or does it land as today (with an optional note)? */
export async function mergeCheckRoute(
  db: Queryable,
  card: Row,
  action: CompletionAction,
): Promise<LandingRoute & { lane: Lane | null; arm: { lane: Lane; workstationId: string } | null }> {
  const lane = await laneOf(db, card);
  const project = await one(db, 'SELECT * FROM projects WHERE id=$1', [card.project_id]);
  const ws = card.home_workstation_id as string | null;
  const capable =
    !!ws &&
    (await hasCapability(db, ws, MERGE_CHECK_CAPABILITY)) &&
    (await hasCapability(db, ws, MERGE_CHECK_LAND_CAPABILITY));
  const laneRow = lane
    ? await one(db, 'SELECT armed FROM merge_check_lanes WHERE project_id=$1 AND repo_id=$2 AND branch=$3', [
        lane.projectId,
        lane.repoId,
        lane.branch,
      ])
    : null;
  const route = landingRoute({
    action,
    enabled: project?.merge_check_enabled !== false,
    suiteCount: lane ? suitesOf(project, lane.repoId).length : 0,
    workstationCapable: capable,
    laneArmed: laneRow?.armed === true,
  });
  // a capable lane that never ran green alone: the card lands as today and the lane's first job is queued with it
  const arm =
    route.mode === 'direct' &&
    !!lane &&
    !!ws &&
    action === 'merge' &&
    project?.merge_check_enabled !== false &&
    capable &&
    suitesOf(project, lane.repoId).length > 0 &&
    laneRow?.armed !== true;
  return { ...route, lane, arm: arm && lane && ws ? { lane, workstationId: ws } : null };
}

/** The events that put a card in the queue (the caller appends them, then calls `advanceLanes` after the commit). */
export async function queuedEvents(
  db: Queryable,
  card: Row,
  action: CompletionAction,
  lane: Lane,
  req: LandingRequest,
  at: Date,
): Promise<AppendInput[]> {
  const ahead = await one<{ n: string }>(
    db,
    `SELECT count(*)::text AS n FROM merge_check_entries
      WHERE project_id=$1 AND repo_id=$2 AND branch=$3 AND status IN ('queued','testing','green','landing')`,
    [lane.projectId, lane.repoId, lane.branch],
  );
  const n = Number(ahead?.n ?? 0);
  const sha = (req.expectedSha ?? card.head_sha ?? '') as string;
  return [
    {
      streamId: streamId.card(card.id),
      event: {
        type: 'MergeCheckQueued',
        payload: {
          entryId: randomUUID(),
          orgId: card.org_id,
          projectId: card.project_id,
          repoId: lane.repoId,
          branch: lane.branch,
          cardId: card.id,
          cardRef: String(card.ref).slice(0, 40),
          workstationId: card.home_workstation_id,
          cardSha: sha.slice(0, 64),
          action,
          request: { ...req },
          at: at.toISOString(),
        },
      },
      actor: req.actor,
      scope: projectScope(card.org_id, card.project_id),
    },
    cardMessage(
      card,
      { kind: 'system' },
      'system',
      `${req.text} In the merge check queue of ${lane.branch}, place ${n + 1} (${n} ahead). It lands when the check is green.`,
    ),
  ];
}

// ------------------------------------------------------------------------------------------------ advancing a lane

/** Every lane with open entries (server start, the delivery sweep, after a result). Returns the workstations to deliver to. */
export async function advanceLanes(ctx: Ctx): Promise<string[]> {
  const lanes = await rows(
    ctx.pool,
    `SELECT DISTINCT org_id, project_id, repo_id, branch FROM merge_check_entries
      WHERE status IN ('queued','testing','green','landing')`,
  );
  const sent: string[] = [];
  for (const l of lanes) {
    const lane = { orgId: l.org_id, projectId: l.project_id, repoId: l.repo_id, branch: l.branch };
    try {
      sent.push(...(await withAppendTx(ctx.pool, (tx) => advanceLane(ctx, tx, lane))));
    } catch (err) {
      ctx.log.warn({ err, lane }, 'merge-check lane not advanced');
    }
  }
  deliver(ctx, sent);
  return sent;
}

function deliver(ctx: Ctx, wss: string[]): void {
  for (const ws of new Set(wss))
    void Promise.resolve(ctx.services.gateway.deliverPending(ws)).catch(() => undefined);
}

/**
 * One step of a lane, under its lock: nothing while it is paused, a job runs or a landing is in flight; a green batch
 * lands; else the next batch of queued entries is sent to its home workstation's service.
 */
export async function advanceLane(ctx: Ctx, tx: Tx, lane: Lane): Promise<string[]> {
  await lockLane(tx, lane.repoId, lane.branch);
  const key = [lane.projectId, lane.repoId, lane.branch];
  const laneRow = await one(
    tx,
    'SELECT paused FROM merge_check_lanes WHERE project_id=$1 AND repo_id=$2 AND branch=$3',
    key,
  );
  if (laneRow?.paused) return [];
  const running = await one(
    tx,
    `SELECT * FROM merge_check_batches WHERE project_id=$1 AND repo_id=$2 AND branch=$3 AND status='running'`,
    key,
  );
  const sent: string[] = [];
  const available = availability(tx, ctx.clock.now());
  if (running) {
    // a job keeps running unless its workstation went away or a card of it left the merge check: then the service
    // drops it and the lane goes on
    const cancelledAt = (await available(running.workstation_id))
      ? await cancelLeftJob(ctx, tx, lane, running)
      : await endLostJob(ctx, tx, lane, running);
    if (!cancelledAt) return [];
    sent.push(cancelledAt);
  }
  const next = await nextLaneJob(ctx, tx, lane, key, available);
  if (next) sent.push(next);
  return sent;
}

/**
 * A running job of cards (or a confirm run) one of whose cards is no longer waiting for its merge check (back to Build,
 * blocked, cancelled): that card leaves the queue, the other cards of the job go back with their places, the job is
 * cancelled in the service and its late result is ignored. Returns the workstation to tell, or null when the job goes on.
 */
async function cancelLeftJob(ctx: Ctx, tx: Tx, lane: Lane, batch: Row): Promise<string | null> {
  if (batch.kind === 'base') return null;
  const entries = (batch.entry_ids as string[]).length
    ? await rows(
        tx,
        `SELECT * FROM merge_check_entries WHERE id = ANY($1::uuid[]) AND status='testing' ORDER BY position`,
        [batch.entry_ids],
      )
    : [];
  const now = ctx.clock.now();
  const left = await movedAwayEvents(tx, lane, entries, now);
  if (left.events.length === 0) return null;
  const at = now.toISOString();
  const events: AppendInput[] = [
    cancelledJob(lane, batch, 'a card of the job left the merge check', at),
    ...left.events,
  ];
  for (const e of entries)
    if (!left.ids.has(e.id))
      events.push(
        event(lane, 'MergeCheckEntryRequeued', {
          entryId: e.id,
          projectId: lane.projectId,
          reason: 'batch_discarded',
          batchCap: e.batch_cap ?? null,
          attempts: Number(e.attempts ?? 0),
          note: 'another card of the batch left the merge check',
        }),
      );
  await ctx.store.append(events, { tx });
  await enqueueRunnerCommand(
    tx,
    batch.workstation_id,
    'mergecheck.cancel',
    { jobId: batch.id },
    new Date(ctx.clock.now().getTime() + MERGE_CHECK_DELIVERY_MS),
  );
  return batch.workstation_id as string;
}

/**
 * A job running on a workstation that went offline or stopped offering the merge check ends now (not at its deadline):
 * it did not run, its entries go back with their places and their tries (not a fault of the service), and the service
 * is told to drop it when it comes back. Its late answer is ignored. Returns the workstation to tell.
 */
async function endLostJob(ctx: Ctx, tx: Tx, lane: Lane, batch: Row): Promise<string> {
  const ws = await one(tx, 'SELECT name FROM workstations WHERE id=$1', [batch.workstation_id]);
  const reason = `${ws?.name ?? 'the workstation'} went offline or stopped offering the merge check (${MERGE_CHECK_CAPABILITY})`;
  const entries = (batch.entry_ids as string[]).length
    ? await rows(
        tx,
        `SELECT * FROM merge_check_entries WHERE id = ANY($1::uuid[]) AND status='testing' ORDER BY position`,
        [batch.entry_ids],
      )
    : [];
  const events: AppendInput[] = [
    event(lane, 'MergeCheckBatchFinished', {
      batchId: batch.id,
      projectId: lane.projectId,
      status: 'not_run',
      verdict: 'not_run',
      baseSha: batch.base_sha ?? null,
      baseTree: null,
      tested: null,
      suites: [],
      reason: reason.slice(0, 500),
      reasonKind: 'unavailable',
      attempts: 0,
      durationMs: 0,
      baseResults: [],
      at: ctx.clock.now().toISOString(),
    }),
    ...entries.map((e) =>
      event(lane, 'MergeCheckEntryRequeued', {
        entryId: e.id,
        projectId: lane.projectId,
        reason: 'workstation_lost',
        batchCap: e.batch_cap ?? null,
        attempts: Number(e.attempts ?? 0),
        note: reason.slice(0, 500),
      }),
    ),
  ];
  await ctx.store.append(events, { tx });
  await enqueueRunnerCommand(
    tx,
    batch.workstation_id,
    'mergecheck.cancel',
    { jobId: batch.id },
    new Date(ctx.clock.now().getTime() + MERGE_CHECK_DELIVERY_MS),
  );
  return batch.workstation_id as string;
}

/** Where a lane stands with its workstations: the entries no workstation can move, and whether anything can move. */
interface LaneBlockage {
  /** Queued entries whose home workstation is available, in order. */
  ready: Row[];
  /** Queued entries held for their workstation, and landings on a workstation that is not available. */
  blocked: Row[];
  /** Something can still move: a landing on an available workstation, or (with no landing) a ready entry. */
  canMove: boolean;
}

async function laneBlockage(open: Row[], queued: Row[], available: Availability): Promise<LaneBlockage> {
  const ready: Row[] = [];
  const blocked: Row[] = [];
  for (const e of queued) ((await available(e.workstation_id)) ? ready : blocked).push(e);
  const landing = open.filter((e) => e.status === 'landing');
  let landingMoves = true;
  for (const e of landing)
    if (!(await available(e.workstation_id))) {
      blocked.push(e);
      landingMoves = false;
    }
  return { ready, blocked, canMove: landing.length ? landingMoves : ready.length > 0 };
}

/** Why cards left the queue when the project owner switched the merge check off. */
export const MERGE_CHECK_SWITCHED_OFF = 'the project owner switched the merge check off';

/**
 * The project owner switched the merge check off: every card still waiting or being tested lands as today (the unit
 * suites run after the merge), and a running job of cards is cancelled in the service. A green or landing batch lands
 * exactly its tested result; a lane's paused and armed state stays for when the switch goes back on. Each card is
 * handled by itself: a card the order rule refuses waits in Finalize with the reason and is offered again once its
 * order allows; a card that cannot be prepared goes back to Finalize with the reason. The switch-off itself always
 * takes effect. Returns the workstations to tell.
 */
export async function releaseMergeCheckQueue(ctx: Ctx, tx: Tx, projectId: string): Promise<string[]> {
  const lanes = await rows(
    tx,
    `SELECT DISTINCT org_id, project_id, repo_id, branch FROM merge_check_entries
      WHERE project_id=$1 AND status IN ('queued','testing')`,
    [projectId],
  );
  const sent: string[] = [];
  for (const l of lanes) {
    const lane = laneOfRow(l);
    await lockLane(tx, lane.repoId, lane.branch);
    const now = ctx.clock.now();
    const at = now.toISOString();
    const running = await one(
      tx,
      `SELECT * FROM merge_check_batches WHERE project_id=$1 AND repo_id=$2 AND branch=$3 AND status='running'`,
      [lane.projectId, lane.repoId, lane.branch],
    );
    // a job of cards is dropped; a job on the working branch alone only arms the lane, so it goes on
    if (running && running.kind !== 'base') {
      await ctx.store.append([cancelledJob(lane, running, MERGE_CHECK_SWITCHED_OFF, at)], { tx });
      await enqueueRunnerCommand(
        tx,
        running.workstation_id,
        'mergecheck.cancel',
        { jobId: running.id },
        new Date(now.getTime() + MERGE_CHECK_DELIVERY_MS),
      );
      sent.push(running.workstation_id as string);
    }
    const open = await rows(
      tx,
      `SELECT * FROM merge_check_entries WHERE project_id=$1 AND repo_id=$2 AND branch=$3
          AND status IN ('queued','testing') ORDER BY position`,
      [lane.projectId, lane.repoId, lane.branch],
    );
    for (const [i, e] of open.entries()) {
      const withdrawn = (reason: string) =>
        event(lane, 'MergeCheckEntryWithdrawn', {
          entryId: e.id,
          projectId: lane.projectId,
          reason: reason.slice(0, 500),
          at,
        });
      const card = await one(tx, 'SELECT * FROM cards WHERE id=$1', [e.card_id]);
      // only a card still waiting for its check lands; one that left (moved, cancelled) is just withdrawn
      if (!card || card.finalize_state !== 'checking') {
        await ctx.store.append([withdrawn(MERGE_CHECK_SWITCHED_OFF)], { tx });
        continue;
      }
      const action = e.action as CompletionAction;
      const scope = projectScope(card.org_id, card.project_id);
      // the one order gate of every landing path: a refused card waits in Finalize with the reason, the others go on
      const held = await orderGateRefusal(tx, card);
      if (held) {
        await ctx.store.append(
          [
            withdrawn(`${MERGE_CHECK_SWITCHED_OFF}; a dependency is not ready: ${held.message}`),
            ...orderHeldEvents(
              card,
              action,
              held.message,
              null,
              SYSTEM_ACTOR,
              scope,
              `The project owner switched the merge check off; ${card.ref} left its queue, waits in Finalize and lands once its order allows.`,
            ),
          ],
          { tx },
        );
        continue;
      }
      const sp = `merge_check_release_${i}`;
      await exec(tx, `SAVEPOINT ${sp}`);
      try {
        const ws = await queueExecute(tx, card, action, { expectedSha: e.card_sha });
        await ctx.store.append([withdrawn(MERGE_CHECK_SWITCHED_OFF), ...releasedEvents(card, e)], { tx });
        await exec(tx, `RELEASE SAVEPOINT ${sp}`);
        sent.push(ws);
      } catch (err) {
        await exec(tx, `ROLLBACK TO SAVEPOINT ${sp}`);
        ctx.log.error({ err, cardRef: e.card_ref, projectId }, 'merge-check entry not landed at switch-off');
        const why = `the merge check was switched off, but ${card.ref} could not be landed (${errorText(err).slice(0, 1000)})`;
        await ctx.store.append(
          [
            withdrawn(`${MERGE_CHECK_SWITCHED_OFF}; it could not be landed: ${errorText(err)}`),
            {
              streamId: streamId.card(card.id),
              event: {
                type: 'FinalizeFailed',
                payload: {
                  cardId: card.id,
                  action,
                  error: `${why}. Nothing was merged.`,
                  conflictedFiles: [],
                },
              },
              actor: SYSTEM_ACTOR,
              scope,
            },
            cardMessage(
              card,
              { kind: 'system' },
              'system',
              `Not merged: ${why}. Nothing was merged; it waits in Finalize.`,
            ),
          ],
          { tx },
        );
      }
    }
  }
  return sent;
}

/** The landing request and note of a card released without its merge check (the switch went off). */
function releasedEvents(card: Row, e: Row): AppendInput[] {
  const req = (e.request ?? {}) as Partial<LandingRequest>;
  return [
    {
      streamId: streamId.card(card.id),
      event: {
        type: 'FinalizeRequested',
        payload: {
          cardId: card.id,
          action: e.action,
          requestedBy: req.requestedBy ?? 'system',
          ...(req.waiver ? { withoutApproval: true, waiver: req.waiver } : {}),
        },
      },
      actor: req.actor ?? SYSTEM_ACTOR,
      scope: projectScope(card.org_id, card.project_id),
    } as AppendInput,
    cardMessage(
      card,
      { kind: 'system' },
      'system',
      'The merge check was switched off by the project owner; landing without it. The unit suites run after the merge.',
    ),
  ];
}

/** The record of a job dropped before its result: its late result is ignored (the batch is no longer running). */
function cancelledJob(lane: Lane, batch: Row, reason: string, at: string): AppendInput {
  return event(lane, 'MergeCheckBatchFinished', {
    batchId: batch.id,
    projectId: lane.projectId,
    status: 'cancelled',
    verdict: 'cancelled',
    baseSha: batch.base_sha ?? null,
    baseTree: null,
    tested: null,
    suites: [],
    reason,
    reasonKind: 'cancelled',
    attempts: 0,
    durationMs: 0,
    baseResults: [],
    at,
  });
}

/**
 * The next job of a lane with no job running: a green batch lands, else the next batch of queued entries is tested.
 * Entries whose home workstation cannot run the check (offline, capability withdrawn) are held with their places, and
 * the lane goes on around them: a later card of another workstation may be tested and land first. That is safe, since
 * every batch is tested on the newest working branch and lands only on exactly the tested base (fast-forward); it only
 * bends the first-come order past a workstation that cannot run. The held cards get one Desk item; when nothing can
 * move the lane pauses, and the sweep resumes it once the workstation is back.
 */
async function nextLaneJob(
  ctx: Ctx,
  tx: Tx,
  lane: Lane,
  key: string[],
  available: Availability,
): Promise<string | null> {
  const open = await rows(
    tx,
    `SELECT * FROM merge_check_entries WHERE project_id=$1 AND repo_id=$2 AND branch=$3
        AND status IN ('queued','testing','green','landing') ORDER BY position`,
    key,
  );
  // the service merges a card by its full commit id: an entry without one cannot be tested, so it never lands
  const untestable = open.filter((e) => e.status === 'queued' && !FULL_SHA.test(String(e.card_sha ?? '')));
  if (untestable.length)
    await ctx.store.append(
      await untestableEvents(
        tx,
        lane,
        untestable,
        ctx.clock.now(),
        'the card head is not a full commit id',
        (card, e) =>
          `the merge check cannot test ${card.ref}: its head (${String(e.card_sha ?? '').slice(0, 64) || 'none'}) is not a full commit id. Nothing was merged.`,
      ),
      { tx },
    );
  // a card moved out of the merge check (back to Build, blocked, by hand) leaves the queue before it is tested
  const left = await movedAwayEvents(
    tx,
    lane,
    open.filter((e) => e.status === 'queued' && !untestable.includes(e)),
    ctx.clock.now(),
  );
  if (left.events.length) await ctx.store.append(left.events, { tx });
  // a card whose order holds it (a dependency opened again) leaves the queue before it is tested for nothing
  const held = await heldEntries(
    tx,
    open.filter((e) => e.status === 'queued' && !untestable.includes(e) && !left.ids.has(e.id)),
  );
  if (held.length) await ctx.store.append(sendBackEvents(lane, held, null, ctx.clock.now()), { tx });
  // a card whose workstation was removed (or stopped serving the org) was rehomed: its branch is gone with it
  const rehomed = await rehomedEntries(
    tx,
    open.filter(
      (e) =>
        e.status === 'queued' &&
        !untestable.includes(e) &&
        !left.ids.has(e.id) &&
        !held.some((d) => d.e === e),
    ),
  );
  if (rehomed.length)
    await ctx.store.append(
      await untestableEvents(
        tx,
        lane,
        rehomed,
        ctx.clock.now(),
        "the card's workstation was removed: its branch is gone",
        (card, e) =>
          `the merge check cannot test ${card.ref}: its branch was on ${e.ws_name ?? 'its workstation'}, which was removed or no longer serves the organization. Nothing was merged.`,
      ),
      { tx },
    );
  const gone = new Set(rehomed.map((e) => e.id as string));
  const queued = open.filter(
    (e) =>
      e.status === 'queued' &&
      !untestable.includes(e) &&
      !left.ids.has(e.id) &&
      !gone.has(e.id) &&
      !held.some((d) => d.e === e),
  );
  const state = await laneBlockage(open, queued, available);
  await tellBlocked(ctx, tx, lane, state);
  if (open.some((e) => e.status === 'landing')) return null;
  const ready = state.ready;
  const first = ready[0];
  if (!first) return null; // nothing lands untested: held entries wait for their workstation's service
  const project = await one(tx, 'SELECT * FROM projects WHERE id=$1', [lane.projectId]);
  const suites = suitesOf(project, lane.repoId);
  if (suites.length === 0) return null;
  const durations = await rows<{ duration_ms: string }>(
    tx,
    `SELECT duration_ms::text FROM merge_check_batches WHERE project_id=$1 AND repo_id=$2 AND branch=$3
        AND kind='cards' AND status='done' AND duration_ms IS NOT NULL ORDER BY finished_at DESC LIMIT 5`,
    key,
  );
  const cap = laneCap(
    durations.map((d) => Number(d.duration_ms)).reverse(),
    suites.reduce((n, s) => n + s.timeoutMin * 60_000, 0),
  );
  const batch = nextBatch(
    ready.map((e) => ({
      id: e.id,
      position: Number(e.position),
      workstationId: e.workstation_id,
      batchCap: e.batch_cap ?? null,
    })),
    cap,
  );
  const entries = batch.map((b) => ready.find((e) => e.id === b.id) as Row);
  return dispatchBatch(ctx, tx, lane, {
    kind: 'cards',
    entries,
    workstationId: first.workstation_id,
    tests: suites.map((suite) => ({ suite })),
    baseCommit: null,
  });
}

const FULL_SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/** Queued entries whose card is no longer waiting for its merge check: they leave the queue, the card is not touched. */
async function movedAwayEvents(
  tx: Tx,
  lane: Lane,
  entries: Row[],
  now: Date,
): Promise<{ ids: Set<string>; events: AppendInput[] }> {
  const ids = new Set<string>();
  const events: AppendInput[] = [];
  if (!entries.length) return { ids, events };
  const checking = new Set(
    (
      await rows<{ id: string }>(
        tx,
        `SELECT id FROM cards WHERE id = ANY($1::uuid[]) AND finalize_state='checking'`,
        [entries.map((e) => e.card_id)],
      )
    ).map((r) => r.id),
  );
  const at = now.toISOString();
  for (const e of entries) {
    if (checking.has(e.card_id)) continue;
    ids.add(e.id);
    events.push(
      event(lane, 'MergeCheckEntryWithdrawn', {
        entryId: e.id,
        projectId: lane.projectId,
        reason: 'the card left the merge check',
        at,
      }),
    );
  }
  return { ids, events };
}

/** Queued entries whose card is no longer homed on the entry's workstation (`CardRehomed` cleared it). */
async function rehomedEntries(tx: Tx, entries: Row[]): Promise<Row[]> {
  if (!entries.length) return [];
  const cards = await rows(
    tx,
    `SELECT c.id, c.home_workstation_id FROM cards c WHERE c.id = ANY($1::uuid[])`,
    [entries.map((e) => e.card_id)],
  );
  const out: Row[] = [];
  for (const e of entries) {
    const c = cards.find((x) => x.id === e.card_id);
    if (!c || c.home_workstation_id === e.workstation_id) continue;
    const ws = await one(tx, 'SELECT name FROM workstations WHERE id=$1', [e.workstation_id]);
    out.push({ ...e, ws_name: ws?.name ?? null });
  }
  return out;
}

/**
 * Entries that can never be tested leave the queue (with `why`); the card stays in Finalize with `error` as the reason.
 */
async function untestableEvents(
  tx: Tx,
  lane: Lane,
  entries: Row[],
  now: Date,
  why: string,
  error: (card: Row, entry: Row) => string,
): Promise<AppendInput[]> {
  const out: AppendInput[] = [];
  const at = now.toISOString();
  for (const e of entries) {
    const card = (await one(tx, 'SELECT * FROM cards WHERE id=$1', [e.card_id])) as Row;
    out.push(
      event(lane, 'MergeCheckEntryWithdrawn', {
        entryId: e.id,
        projectId: lane.projectId,
        reason: why,
        at,
      }),
      {
        streamId: streamId.card(card.id),
        event: {
          type: 'FinalizeFailed',
          payload: {
            cardId: card.id,
            action: e.action,
            error: error(card, e),
            conflictedFiles: [],
          },
        },
        actor: SYSTEM_ACTOR,
        scope: projectScope(card.org_id, card.project_id),
      },
    );
  }
  return out;
}

interface BatchJob {
  kind: 'cards' | 'base' | 'confirm';
  entries: Row[];
  workstationId: string;
  tests: MergeCheckTest[];
  baseCommit: string | null;
}

/** A job for the lane's service: the cards of a batch, the working branch alone, or a confirm run of one candidate. */
export async function dispatchBatch(ctx: Ctx, tx: Tx, lane: Lane, b: BatchJob): Promise<string> {
  await ctx.store.append(await dispatchBatchEvents(tx, lane, b, ctx.clock.now()), { tx });
  return b.workstationId;
}

/** Queues the `mergecheck.run` command and returns the event that records the job (the caller appends it). */
async function dispatchBatchEvents(tx: Tx, lane: Lane, b: BatchJob, now: Date): Promise<AppendInput[]> {
  const project = (await one(tx, 'SELECT * FROM projects WHERE id=$1', [lane.projectId])) as Row;
  const repo = (await one(
    tx,
    'SELECT id, name, remote_url_normalized, project_path FROM project_repos WHERE id=$1',
    [lane.repoId],
  )) as Row;
  const cards = b.entries.length
    ? await rows(tx, 'SELECT id, ref, branch_name FROM cards WHERE id = ANY($1::uuid[])', [
        b.entries.map((e) => e.card_id),
      ])
    : [];
  const batchId = randomUUID();
  const payload: MergeCheckRunPayload = {
    job: {
      jobId: batchId,
      purpose: b.kind === 'base' ? 'baseline' : 'merge',
      projectId: lane.projectId,
      projectKey: String(project.key ?? '').slice(0, 40),
      repo: { id: repo.id, name: repo.name, remoteUrlNormalized: repo.remote_url_normalized },
      base: { branch: lane.branch, ...(b.baseCommit ? { commit: b.baseCommit } : {}) },
      merges: b.entries.map((e) => ({
        ref: e.card_ref,
        branch: String(cards.find((c) => c.id === e.card_id)?.branch_name ?? ''),
        commit: e.card_sha,
      })),
      tests: b.tests,
      testServices: LocalTestServicesSchema.safeParse(project.test_services).data ?? [],
      ...(repo.project_path ? { projectPath: repo.project_path as string } : {}),
    },
  };
  const commandId = await enqueueRunnerCommand(
    tx,
    b.workstationId,
    'mergecheck.run',
    payload as unknown as Record<string, unknown>,
    new Date(now.getTime() + MERGE_CHECK_DELIVERY_MS),
  );
  const deadlineAt = new Date(
    now.getTime() + MERGE_CHECK_DELIVERY_MS + MERGE_CHECK_QUEUE_MS + MERGE_CHECK_JOB_LIMIT_MS,
  );
  return [
    {
      streamId: streamId.project(lane.projectId),
      event: {
        type: 'MergeCheckBatchDispatched',
        payload: {
          batchId,
          orgId: lane.orgId,
          projectId: lane.projectId,
          repoId: lane.repoId,
          branch: lane.branch,
          kind: b.kind,
          entryIds: b.entries.map((e) => e.id),
          cardIds: b.entries.map((e) => e.card_id),
          workstationId: b.workstationId,
          commandId,
          baseSha: b.baseCommit,
          deadlineAt: deadlineAt.toISOString(),
          at: now.toISOString(),
          suiteKeys: wholeSuiteKeys(b.tests),
        },
      },
      actor: SYSTEM_ACTOR,
      scope: projectScope(lane.orgId, lane.projectId),
    },
  ];
}

/** lower(name) -> unitSuiteKey of every test a job runs whole (a confirm job's named files are not listed). */
export function wholeSuiteKeys(tests: readonly MergeCheckTest[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const t of tests) if (!t.files) out[t.suite.name.trim().toLowerCase()] = unitSuiteKey(t.suite);
  return out;
}

/** A lane whose arming job did not run waits this long before the next card tries again. */
export const MERGE_CHECK_ARM_RETRY_MS = 60 * 60_000;

/**
 * Arms a lane that never ran: one job on the working branch alone, queued in the caller's transaction; green arms it
 * (cards land as today until then). Nothing when the lane is armed, a job runs, or an arming job did not run lately.
 */
export async function armLaneEvents(
  tx: Tx,
  lane: Lane,
  workstationId: string,
  now: Date,
): Promise<AppendInput[]> {
  await lockLane(tx, lane.repoId, lane.branch);
  const key = [lane.projectId, lane.repoId, lane.branch];
  const l = await one(
    tx,
    'SELECT armed FROM merge_check_lanes WHERE project_id=$1 AND repo_id=$2 AND branch=$3',
    key,
  );
  if (l?.armed) return [];
  const busy = await one(
    tx,
    `SELECT 1 FROM merge_check_batches WHERE project_id=$1 AND repo_id=$2 AND branch=$3 AND status='running'`,
    key,
  );
  if (busy) return [];
  const failedLately = await one(
    tx,
    `SELECT 1 FROM merge_check_batches WHERE project_id=$1 AND repo_id=$2 AND branch=$3 AND kind='base'
        AND status<>'done' AND finished_at > $4`,
    [...key, new Date(now.getTime() - MERGE_CHECK_ARM_RETRY_MS).toISOString()],
  );
  if (failedLately) return [];
  const project = await one(tx, 'SELECT * FROM projects WHERE id=$1', [lane.projectId]);
  const suites = suitesOf(project, lane.repoId);
  if (suites.length === 0) return [];
  return dispatchBatchEvents(
    tx,
    lane,
    { kind: 'base', entries: [], workstationId, tests: suites.map((suite) => ({ suite })), baseCommit: null },
    now,
  );
}

/** `armLaneEvents` in its own transaction, delivered at once. */
export async function armLane(ctx: Ctx, lane: Lane, workstationId: string): Promise<void> {
  const sent = await withAppendTx(ctx.pool, async (tx) => {
    const events = await armLaneEvents(tx, lane, workstationId, ctx.clock.now());
    if (events.length) await ctx.store.append(events, { tx });
    return events.length > 0;
  });
  if (sent) deliver(ctx, [workstationId]);
}

// ------------------------------------------------------------------------------------------------ results

const event = (lane: Lane, type: string, payload: Record<string, unknown>): AppendInput => ({
  streamId: streamId.project(lane.projectId),
  event: { type, payload } as AppendInput['event'],
  actor: SYSTEM_ACTOR,
  scope: projectScope(lane.orgId, lane.projectId),
});

const laneOfRow = (r: Row): Lane => ({
  orgId: r.org_id,
  projectId: r.project_id,
  repoId: r.repo_id,
  branch: r.branch,
});

/** The base results known for a tree, per suite key; null when that tree was never run alone or landed. */
async function baseFailingFor(db: Queryable, lane: Lane, tree: string | null): Promise<BaseFailing> {
  if (!tree) return null;
  const rs = await rows(
    db,
    `SELECT suite_key, failing FROM merge_check_base_results
      WHERE project_id=$1 AND repo_id=$2 AND branch=$3 AND base_tree=$4`,
    [lane.projectId, lane.repoId, lane.branch, tree],
  );
  const landed = await one(
    db,
    `SELECT kind, suites FROM merge_check_batches WHERE project_id=$1 AND repo_id=$2 AND branch=$3 AND status='done'
        AND ((kind='base' AND base_tree=$4) OR (kind<>'base' AND tested->>'tree'=$4))
      ORDER BY (kind<>'base') DESC LIMIT 1`,
    [lane.projectId, lane.repoId, lane.branch, tree],
  );
  if (rs.length === 0 && !landed) return null;
  const out: Map<string, Array<{ file: string; name: string }>> = new Map();
  // a tree that landed green: whatever still failed in it (base, known or flaky failures) fails on it without any card
  if (landed && landed.kind !== 'base')
    for (const s of (landed.suites ?? []) as Array<{
      name: string;
      failing?: Array<{ file: string; name: string }>;
    }>)
      if (s.failing?.length) out.set(s.name.trim().toLowerCase(), s.failing);
  for (const r of rs) out.set(r.suite_key as string, r.failing as Array<{ file: string; name: string }>);
  return out;
}

/**
 * The tree of the tested base. The runner reads it in its clone; when it could not, a baseline job (no merges) tested
 * the base itself, so its tested tree is the base's tree, and any other job takes the tree an earlier job recorded for
 * the same base commit. Without one of them a red batch could never be judged and its lane would test it for good.
 */
async function baseTreeOf(
  db: Queryable,
  lane: Lane,
  kind: 'cards' | 'base' | 'confirm',
  result: RunResult,
): Promise<string | null> {
  if (result.baseTree) return result.baseTree;
  if (!result.tested) return null;
  if (kind === 'base' && result.tested.merges.length === 0) return result.tested.tree;
  const known = await one(
    db,
    `SELECT base_tree FROM merge_check_batches WHERE project_id=$1 AND repo_id=$2 AND branch=$3 AND base_sha=$4
        AND base_tree IS NOT NULL
      ORDER BY finished_at DESC NULLS LAST LIMIT 1`,
    [lane.projectId, lane.repoId, lane.branch, result.tested.base],
  );
  return (known?.base_tree as string | undefined) ?? null;
}

/** `mergecheck.run` answered (or failed): judge the batch and take the next step of the lane. */
export async function applyMergeCheckResult(
  ctx: Ctx,
  workstationId: string,
  commandId: string,
  payload: unknown,
  ok: boolean,
  raw: unknown,
  error?: string,
): Promise<void> {
  await completeCommand(ctx.pool, commandId, ok, ok ? undefined : error, ctx.clock.now());
  const jobId = (payload as MergeCheckRunPayload | null)?.job?.jobId;
  if (!jobId) return;
  const parsed = MergeCheckRunResultSchema.safeParse(raw);
  const toJudge: Array<() => Promise<void>> = [];
  const sent = await withAppendTx(ctx.pool, async (tx) => {
    const head = await one(tx, 'SELECT repo_id, branch FROM merge_check_batches WHERE id=$1', [jobId]);
    if (!head) return null;
    await lockLane(tx, head.repo_id, head.branch);
    const batch = await one(tx, `SELECT * FROM merge_check_batches WHERE id=$1 FOR UPDATE`, [jobId]);
    if (!batch || batch.status !== 'running') {
      // a redelivered or late answer (a cancelled job): a failed one is not retried, the job is never sent again
      if (!ok) await completeCommand(tx, commandId, true, undefined, ctx.clock.now());
      return null;
    }
    const lane = laneOfRow(batch);
    const result =
      ok && parsed.success
        ? parsed.data
        : {
            jobId,
            status: 'not_run' as const,
            reason: error ?? (parsed.success ? 'the runner gave no result' : 'the result could not be read'),
            reasonKind: 'runner_error' as const,
            conflict: null,
            tested: null,
            suites: [],
            attempts: 0,
            durationMs: 0,
            startedAt: 0,
            finishedAt: 0,
            baseTree: null,
            logs: [],
          };
    return onBatchResult(ctx, tx, lane, batch, result, toJudge);
  });
  for (const j of toJudge)
    await j().catch((err) => ctx.log.warn({ err }, 'merge-check fix card not applied'));
  if (sent === 'advance') await advanceLanes(ctx);
  else if (sent) deliver(ctx, [sent]);
}

type RunResult = ReturnType<typeof MergeCheckRunResultSchema.parse>;

async function onBatchResult(
  ctx: Ctx,
  tx: Tx,
  lane: Lane,
  batch: Row,
  result: RunResult,
  toJudge: Array<() => Promise<void>>,
): Promise<string | null | 'advance'> {
  const project = await one(tx, 'SELECT * FROM projects WHERE id=$1', [lane.projectId]);
  const entries = (batch.entry_ids as string[]).length
    ? await rows(tx, 'SELECT * FROM merge_check_entries WHERE id = ANY($1::uuid[]) ORDER BY position', [
        batch.entry_ids,
      ])
    : [];
  const open = entries.filter((e) => e.status === 'testing');
  const at = ctx.clock.now().toISOString();
  const kind = batch.kind as 'cards' | 'base' | 'confirm';
  const baseTree = await baseTreeOf(tx, lane, kind, result);
  const knownList = knownFailuresOf(project?.post_merge_known_failures);
  const base = kind === 'base' ? null : await baseFailingFor(tx, lane, baseTree);
  const judged = judgeBatch(result, knownList, kind === 'base' ? new Map() : base, lane.repoId);
  // a baseline job, or a landed green candidate, says what fails on that tree without any queued card
  const learned =
    kind === 'base' && judged.verdict !== 'not_run' && judged.verdict !== 'limit'
      ? baseFailingOf(result)
      : null;
  const events: AppendInput[] = [
    event(lane, 'MergeCheckBatchFinished', {
      batchId: batch.id,
      projectId: lane.projectId,
      status: result.status,
      verdict: judged.verdict,
      baseSha: result.tested?.base ?? batch.base_sha ?? null,
      baseTree,
      tested: result.tested,
      suites: result.suites.slice(0, 20),
      reason: result.reason ? result.reason.slice(0, 500) : null,
      reasonKind: result.reasonKind ?? null,
      attempts: result.attempts ?? 0,
      durationMs: result.durationMs ?? 0,
      baseResults: learned
        ? [...learned].map(([suiteKey, failing]) => ({ suiteKey, failing: failing.slice(0, 60) }))
        : [],
      at,
    }),
  ];
  if (kind === 'base') {
    const laneRow = await one(
      tx,
      'SELECT armed FROM merge_check_lanes WHERE project_id=$1 AND repo_id=$2 AND branch=$3',
      [lane.projectId, lane.repoId, lane.branch],
    );
    if (learned && !laneRow?.armed)
      events.push(
        event(lane, 'MergeCheckLaneArmed', {
          projectId: lane.projectId,
          repoId: lane.repoId,
          branch: lane.branch,
        }),
      );
    // a baseline job of an armed lane that did not run: counted like a job of cards, so the lane cannot loop for ever
    if (laneRow?.armed && (judged.verdict === 'not_run' || judged.verdict === 'limit')) {
      const before = await rows<{ status: string }>(
        tx,
        `SELECT status FROM merge_check_batches WHERE project_id=$1 AND repo_id=$2 AND branch=$3 AND kind='base'
            AND status<>'running' ORDER BY finished_at DESC LIMIT $4`,
        [lane.projectId, lane.repoId, lane.branch, MERGE_CHECK_NOT_RUN_MAX - 1],
      );
      const lastIdx = before.findIndex((b) => b.status === 'done');
      const notRunInARow = 1 + (lastIdx === -1 ? before.length : lastIdx);
      if (judged.verdict === 'limit' || notRunInARow >= MERGE_CHECK_NOT_RUN_MAX) {
        const note =
          judged.verdict === 'limit'
            ? 'the merge-check limit is too small for these suites; not a fault of the card'
            : `the merge check of the working branch alone did not run ${notRunInARow} times: ${notRunReason(result)}`;
        events.push(
          ...(await pauseLaneEvents(tx, lane, judged.verdict === 'limit' ? 'limit' : 'not_run', note)),
        );
        await ctx.store.append(events, { tx });
        return null;
      }
    }
    await ctx.store.append(events, { tx });
    return 'advance';
  }
  const ctxBatch: BatchContext = {
    entryIds: open.map((e) => e.id),
    refs: open.map((e) => e.card_ref),
    confirm: kind === 'confirm',
    attempts: Math.max(0, ...open.map((e) => Number(e.attempts ?? 0))),
  };
  if (open.length === 0) {
    await ctx.store.append(events, { tx });
    return 'advance';
  }
  const firstFailing =
    kind === 'confirm' ? ((open[0]?.result?.firstFailing as SuiteFailing[] | undefined) ?? null) : null;
  const step = laneStep(ctxBatch, judged, firstFailing);
  const requeue = (e: Row, reason: string, note: string | null, batchCap: number | null, attempts?: number) =>
    event(lane, 'MergeCheckEntryRequeued', {
      entryId: e.id,
      projectId: lane.projectId,
      reason,
      batchCap,
      attempts: attempts ?? Number(e.attempts ?? 0),
      note: note ? note.slice(0, 500) : null,
    });
  /** Every open entry back to the queue; a not_run round counts one try and pauses the lane at the not_run limit. */
  const requeueAll = async (s: Extract<LaneStep, { kind: 'requeue' }>, note: string): Promise<boolean> => {
    for (const e of open)
      events.push(
        requeue(
          e,
          s.reason,
          note,
          e.batch_cap ?? null,
          Number(e.attempts ?? 0) + (s.reason === 'not_run' ? 1 : 0),
        ),
      );
    if (s.pause) events.push(...(await pauseLaneEvents(tx, lane, s.reason, note)));
    return s.pause;
  };
  /** A round that cannot go on counts like a job that did not run (the same limit, the same pause). */
  const notRun = () =>
    laneStep(ctxBatch, { ...judged, verdict: 'not_run' }) as Extract<LaneStep, { kind: 'requeue' }>;
  const testsFor = (failing: SuiteFailing[]) => {
    const suites = suitesOf(project, lane.repoId);
    return failingTests(failing, (name) =>
      suites.find((s) => s.name.trim().toLowerCase() === name.trim().toLowerCase()),
    );
  };
  const suiteNames = (failing: SuiteFailing[]) => failing.map((f) => f.suite).join(', ') || 'none';
  let next: string | null | 'advance' = 'advance';
  switch (step.kind) {
    case 'land': {
      if (!result.tested) break;
      for (const f of step.baseFailing)
        toJudge.push(() => reportBaseFailure(ctx, lane, batch, baseTree, f, open[0]));
      // the batch is finished whatever happens to its landing: a green result is never tested again
      await ctx.store.append(events, { tx });
      const covered = await landingCoverage(tx, batch, result, open, step.flaky);
      return dispatchLanding(
        ctx,
        tx,
        lane,
        batch,
        open,
        result.tested,
        { baseFailing: step.baseFailing, flaky: step.flaky },
        covered,
      );
    }
    case 'baseline': {
      // the failing tests are not known on this base yet: run the working branch alone first, then test again
      const tests = testsFor(step.failing);
      if (tests.length === 0) {
        // no confirmed suite of that name (renamed or removed?): without a baseline the lane would go round for good
        const paused = await requeueAll(
          notRun(),
          `cannot check the working branch alone: no confirmed suite named ${suiteNames(step.failing)} (renamed or removed?)`,
        );
        next = paused ? null : 'advance';
        break;
      }
      for (const e of open)
        events.push(
          requeue(e, 'batch_discarded', 'checking the working branch alone first', e.batch_cap ?? null),
        );
      await ctx.store.append(events, { tx });
      return dispatchBatch(ctx, tx, lane, {
        kind: 'base',
        entries: [],
        workstationId: batch.workstation_id,
        tests,
        baseCommit: result.tested?.base ?? null,
      });
    }
    case 'confirm': {
      const e = open[0] as Row;
      const tests = testsFor(step.failing);
      if (tests.length === 0 || !result.tested) {
        // nothing to confirm with (renamed or removed suite): never left in testing, counted like a job that did not run
        const paused = await requeueAll(
          notRun(),
          `the confirm run found no confirmed suite named ${suiteNames(step.failing)} (renamed or removed?)`,
        );
        next = paused ? null : 'advance';
        break;
      }
      await ctx.store.append(events, { tx });
      await exec(tx, `UPDATE merge_check_entries SET result=$2::jsonb WHERE id=$1`, [
        e.id,
        JSON.stringify({ firstFailing: step.failing }),
      ]);
      return dispatchBatch(ctx, tx, lane, {
        kind: 'confirm',
        entries: [e],
        workstationId: batch.workstation_id,
        tests,
        baseCommit: result.tested.base,
      });
    }
    case 'split':
      for (const c of step.caps) {
        const e = open.find((x) => x.id === c.entryId) as Row;
        events.push(requeue(e, 'split', 'red together: testing a smaller batch', c.batchCap));
      }
      break;
    case 'fail': {
      const e = open.find((x) => x.id === step.entryId) as Row;
      events.push(
        ...(await failedEvents(tx, lane, batch, e, step.failing, step.baseFailing, result, open, at)),
      );
      break;
    }
    case 'conflict': {
      const id = conflictEntry(ctxBatch, result.conflict?.ref);
      for (const e of open) {
        if (e.id === id) {
          events.push(
            event(lane, 'MergeCheckEntryWithdrawn', {
              entryId: e.id,
              projectId: lane.projectId,
              reason: 'merge conflict with the working branch',
              at,
            }),
            ...(await conflictEvents(tx, e, result.conflict?.files ?? [])),
          );
        } else
          events.push(requeue(e, 'batch_discarded', 'another card of the batch had a merge conflict', null));
      }
      break;
    }
    case 'requeue': {
      const note =
        step.reason === 'limit'
          ? 'the merge-check limit is too small for these suites; not a fault of the card'
          : `the merge check did not run: ${notRunReason(result)}`;
      if (await requeueAll(step, note)) next = null;
      break;
    }
  }
  if (events.length) await ctx.store.append(events, { tx });
  return next;
}

export const MERGE_CHECK_PAUSED_SUBKIND = 'merge_check_paused';

/** The subject of a paused lane's Desk item (one open item per lane). */
const pausedSubjectKey = (lane: Pick<Lane, 'projectId' | 'repoId' | 'branch'>) =>
  `merge_check_paused:${lane.projectId}:${lane.repoId}:${lane.branch}`;

const laneResumed = (lane: Lane): AppendInput =>
  event(lane, 'MergeCheckLaneResumed', {
    projectId: lane.projectId,
    repoId: lane.repoId,
    branch: lane.branch,
  });

/**
 * The answer to a paused lane's Desk item (answered, decided or resolved): the lane goes on (nothing when it is not
 * paused). The caller appends the events in its transaction and advances the lanes after the commit.
 */
export async function laneResumedEvents(tx: Tx, item: Row): Promise<AppendInput[]> {
  const mc = (item.data as { mergeCheck?: { repoId?: string; branch?: string } } | null)?.mergeCheck;
  if (!mc?.repoId || !mc.branch || !item.project_id) return [];
  const l = await one(
    tx,
    'SELECT paused FROM merge_check_lanes WHERE project_id=$1 AND repo_id=$2 AND branch=$3',
    [item.project_id, mc.repoId, mc.branch],
  );
  if (!l?.paused) return [];
  return [
    laneResumed({ orgId: item.org_id, projectId: item.project_id, repoId: mc.repoId, branch: mc.branch }),
  ];
}

/** The status of a lane's newest pause item (null: the lane has none). `org` is the SQL of the lane's org id. */
const latestPauseItem = (org: string) => `(SELECT d.status FROM desk_items d
   WHERE d.org_id = ${org}
     AND d.subject_key = 'merge_check_paused:' || l.project_id || ':' || l.repo_id || ':' || l.branch
   ORDER BY d.created_at DESC LIMIT 1)`;

/**
 * A paused lane whose Desk item was closed in a way that did not resume it (a dismissal, a superseded item) would hold
 * its cards for good: it goes on. When the cause is still there, the next job pauses it again with a new item.
 */
async function resumeOrphanedPauses(ctx: Ctx): Promise<void> {
  const paused = await rows(
    ctx.pool,
    `SELECT l.project_id, l.repo_id, l.branch, p.org_id FROM merge_check_lanes l JOIN projects p ON p.id = l.project_id
      WHERE l.paused AND ${latestPauseItem('p.org_id')} <> 'open'`,
  );
  for (const p of paused) {
    const lane: Lane = { orgId: p.org_id, projectId: p.project_id, repoId: p.repo_id, branch: p.branch };
    await withAppendTx(ctx.pool, async (tx) => {
      await lockLane(tx, lane.repoId, lane.branch);
      const cur = await one(
        tx,
        `SELECT l.paused, ${latestPauseItem('$4::uuid')} AS item FROM merge_check_lanes l
          WHERE l.project_id=$1 AND l.repo_id=$2 AND l.branch=$3`,
        [lane.projectId, lane.repoId, lane.branch, lane.orgId],
      );
      if (cur?.paused && cur.item && cur.item !== 'open') await ctx.store.append([laneResumed(lane)], { tx });
    });
  }
}

export type PauseCause = 'not_run' | 'limit' | 'no_workstation';

const MAX_LISTED_CARDS = 20;

/** The lane's pause events: `MergeCheckLanePaused` with its cause, and its one Desk item. */
async function pauseLaneEvents(
  tx: Tx,
  lane: Lane,
  cause: PauseCause,
  note: string,
  body?: string,
): Promise<AppendInput[]> {
  return [
    event(lane, 'MergeCheckLanePaused', {
      projectId: lane.projectId,
      repoId: lane.repoId,
      branch: lane.branch,
      reason: note.slice(0, 500),
      cause,
    }),
    ...(await ensurePauseItem(tx, lane, cause, body ?? pausedBody(note))),
  ];
}

const pausedBody = (why: string) =>
  `${why}. The waiting cards stay in the queue; nothing lands untested. Fix the merge-check service on the workstation (or raise its limit), then resume.`;

/**
 * One open Desk item per lane (DevOps fixes the service or raises the limit; the answer resumes it). An open item with
 * the same cause stays as it is (no repeat on every sweep); one with another cause is replaced by an up-to-date one.
 */
async function ensurePauseItem(tx: Tx, lane: Lane, cause: PauseCause, body: string): Promise<AppendInput[]> {
  const subjectKey = pausedSubjectKey(lane);
  const open = await openPauseItem(tx, lane);
  const out: AppendInput[] = [];
  if (open) {
    if (open.cause === cause) return [];
    out.push(resolveItem(lane, open.id, 'Replaced by an up-to-date notice.'));
  }
  const deskItemId = randomUUID();
  out.push({
    streamId: streamId.desk(deskItemId),
    event: {
      type: 'DeskItemCreated',
      payload: {
        deskItemId,
        kind: 'escalation',
        subkind: MERGE_CHECK_PAUSED_SUBKIND,
        subjectKey,
        title:
          cause === 'no_workstation'
            ? `The merge check of ${lane.branch} waits for a workstation`
            : `The merge check of ${lane.branch} is paused`,
        body,
        options: [{ id: 'fixed', label: 'It is fixed: test again' }],
        blocking: false,
        pinned: false,
        projectId: lane.projectId,
        affectedCardIds: [],
        askedBy: { kind: 'system' },
        data: { mergeCheck: { repoId: lane.repoId, branch: lane.branch, cause } },
      },
    } as AppendInput['event'],
    actor: SYSTEM_ACTOR,
    scope: projectScope(lane.orgId, lane.projectId),
  });
  return out;
}

/** The lane's open pause item and its cause (null: an item written before causes were recorded). */
async function openPauseItem(
  tx: Queryable,
  lane: Lane,
): Promise<{ id: string; cause: string | null } | null> {
  const open = await openItemForSubject(tx, lane.orgId, pausedSubjectKey(lane));
  if (!open) return null;
  const item = await one(tx, 'SELECT data FROM desk_items WHERE id=$1', [open.id]);
  return { id: open.id, cause: (item?.data?.mergeCheck?.cause as string | undefined) ?? null };
}

const resolveItem = (lane: Lane, deskItemId: string, note: string): AppendInput => ({
  streamId: streamId.desk(deskItemId),
  event: {
    type: 'DeskItemResolved',
    payload: { deskItemId, resolution: 'acknowledged', note, by: { kind: 'system' } },
  },
  actor: SYSTEM_ACTOR,
  scope: projectScope(lane.orgId, lane.projectId),
});

const WORKSTATION_BACK_NOTE =
  'The workstation offers the merge check again; the waiting cards are tested now.';

/**
 * Held cards are told on the Desk (one item per lane, cause no_workstation); when nothing in the lane can move the lane
 * pauses too. Once nothing is held any more, the item is resolved.
 */
async function tellBlocked(ctx: Ctx, tx: Tx, lane: Lane, state: LaneBlockage): Promise<void> {
  if (state.blocked.length === 0) {
    const open = await openPauseItem(tx, lane);
    if (open?.cause === 'no_workstation')
      await ctx.store.append([resolveItem(lane, open.id, WORKSTATION_BACK_NOTE)], { tx });
    return;
  }
  const wsIds = [...new Set(state.blocked.map((e) => e.workstation_id as string))];
  const wss = await rows(tx, 'SELECT id, name FROM workstations WHERE id = ANY($1::uuid[])', [wsIds]);
  const names = wsIds.map((id) => wss.find((w) => w.id === id)?.name ?? 'a removed workstation').join(', ');
  const refs = state.blocked.map((e) => e.card_ref as string);
  const listed =
    refs.slice(0, MAX_LISTED_CARDS).join(', ') +
    (refs.length > MAX_LISTED_CARDS ? ` and ${refs.length - MAX_LISTED_CARDS} more` : '');
  const repo = await one(tx, 'SELECT name FROM project_repos WHERE id=$1', [lane.repoId]);
  const note = `${names} is offline or no longer offers the merge check (${MERGE_CHECK_CAPABILITY}); waiting: ${listed}`;
  const body = `The merge check queue of ${repo?.name ?? 'the repository'} on ${lane.branch} cannot go on with ${listed}: ${names} is offline or no longer offers the merge check (${MERGE_CHECK_CAPABILITY}). A card branch is only on its home workstation, so no other workstation can test these cards. Nothing lands untested. When ${names} is back with the merge-check service, the lane goes on by itself and this item closes.`;
  const events = state.canMove
    ? await ensurePauseItem(tx, lane, 'no_workstation', body)
    : await pauseLaneEvents(tx, lane, 'no_workstation', note, body);
  if (events.length) await ctx.store.append(events, { tx });
}

/** A failure on the base: one fix card per suite (the post-merge bug-card rule), once per base tree. */
async function reportBaseFailure(
  ctx: Ctx,
  lane: Lane,
  batch: Row,
  baseTree: string | null,
  f: SuiteFailing,
  firstEntry: Row | undefined,
): Promise<void> {
  if (!baseTree) return;
  const key = f.suite.trim().toLowerCase();
  const go = await withAppendTx(ctx.pool, async (tx) => {
    const r = await one(
      tx,
      `SELECT reported FROM merge_check_base_results
        WHERE project_id=$1 AND repo_id=$2 AND branch=$3 AND base_tree=$4 AND suite_key=$5 FOR UPDATE`,
      [lane.projectId, lane.repoId, lane.branch, baseTree, key],
    );
    if (r?.reported) return false;
    if (!r)
      await exec(
        tx,
        `INSERT INTO merge_check_base_results (project_id, repo_id, branch, base_tree, suite_key, failing, source_batch_id)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7) ON CONFLICT DO NOTHING`,
        [lane.projectId, lane.repoId, lane.branch, baseTree, key, JSON.stringify(f.failing), batch.id],
      );
    await ctx.store.append(
      [
        event(lane, 'MergeCheckBaseFailureReported', {
          projectId: lane.projectId,
          repoId: lane.repoId,
          branch: lane.branch,
          baseTree,
          suiteKey: key,
        }),
      ],
      { tx },
    );
    return true;
  });
  if (!go) return;
  const repo = await one(ctx.pool, 'SELECT name FROM project_repos WHERE id=$1', [lane.repoId]);
  await judgeSuite(
    ctx,
    {
      runId: batch.id,
      orgId: lane.orgId,
      projectId: lane.projectId,
      repoId: lane.repoId,
      repoName: repo?.name ?? '',
      branch: lane.branch,
      commit: (batch.base_sha as string | null) ?? null,
      cardId: firstEntry?.card_id ?? '',
      cardIds: (batch.card_ids as string[]) ?? [],
      workstationId: batch.workstation_id,
      workstationName: null,
      runError: null,
      suites: [],
      images: [],
    },
    {
      name: f.suite,
      outcome: 'failed',
      failing: f.failing,
      reason: 'also fails on the working branch without the queued cards',
      environment: null,
      outputTail: null,
      cmd: null,
      cwd: null,
    },
  );
}

/** The card goes back to Build with the failing tests and the log; nothing of it was merged. */
async function failedEvents(
  tx: Tx,
  lane: Lane,
  batch: Row,
  e: Row,
  failing: SuiteFailing[],
  baseFailing: SuiteFailing[],
  result: RunResult,
  open: Row[],
  at: string,
): Promise<AppendInput[]> {
  const card = (await one(tx, 'SELECT * FROM cards WHERE id=$1', [e.card_id])) as Row;
  const note = reworkNote(
    card as { ref: string; rework_round?: number | null },
    lane,
    failing,
    baseFailing,
    result,
  );
  return [
    {
      streamId: streamId.card(card.id),
      event: {
        type: 'MergeCheckFailed',
        payload: {
          entryId: e.id,
          batchId: batch.id,
          cardId: card.id,
          projectId: lane.projectId,
          toStage: 'build',
          failing: failing
            .slice(0, 20)
            .map((f) => ({ suite: f.suite.slice(0, 60), failing: f.failing.slice(0, 60) })),
          baseFailing: baseFailing
            .slice(0, 20)
            .map((f) => ({ suite: f.suite.slice(0, 60), failing: f.failing.slice(0, 60) })),
          reworkNote: note.slice(0, 20000),
          at,
        },
      },
      actor: SYSTEM_ACTOR,
      scope: projectScope(lane.orgId, lane.projectId),
    },
    cardMessage(card, { kind: 'system' }, 'evidence', note.slice(0, 20000)),
    ...open
      .filter((x) => x.id !== e.id)
      .map((x) => ({
        streamId: streamId.project(lane.projectId),
        event: {
          type: 'MergeCheckEntryRequeued',
          payload: {
            entryId: x.id,
            projectId: lane.projectId,
            reason: 'batch_discarded',
            batchCap: null,
            attempts: 0,
            note: null,
          },
        } as AppendInput['event'],
        actor: SYSTEM_ACTOR,
        scope: projectScope(lane.orgId, lane.projectId),
      })),
  ];
}

/** What the builder reads when the merge check sends the card back. */
export function reworkNote(
  card: { ref: string; rework_round?: number | null },
  lane: Lane,
  failing: SuiteFailing[],
  baseFailing: SuiteFailing[],
  result: Pick<RunResult, 'tested' | 'suites' | 'logs'>,
): string {
  const round = Number(card.rework_round ?? 0) + 1;
  const lines = [
    `The merge check failed: ${card.ref} goes back to Build as rework round ${round}. Nothing was merged.`,
    result.tested
      ? `Tested on ${lane.branch} at ${result.tested.base.slice(0, 10)}, tree ${result.tested.tree.slice(0, 10)}.`
      : '',
  ];
  for (const f of failing) {
    lines.push(`\nSuite ${f.suite}: ${f.failing.length} failing`);
    for (const t of f.failing.slice(0, 50)) {
      lines.push(`- ${failingTestLabel(t)}`);
      if (t.message) lines.push(`  ${t.message.slice(0, 1500)}`);
    }
    const s = result.suites.find((x) => x.name === f.suite);
    if (s?.outputTail) lines.push('Output (tail):', s.outputTail);
    const log = result.logs.find((l) => l.suite === f.suite);
    if (log) lines.push('Log (tail):', log.text.slice(-20_000));
  }
  for (const f of baseFailing)
    lines.push(
      `\n${f.suite}: ${f.failing.map(failingTestLabel).join(', ')} also fails on ${lane.branch} without this card: not held for it.`,
    );
  lines.push('\nRun these tests with the merge-check service before handing off, not by asking the owner.');
  return lines.filter(Boolean).join('\n');
}

/** A card whose merge conflicts with the working branch: back to the builder like a finalize conflict. */
async function conflictEvents(tx: Tx, e: Row, files: string[]): Promise<AppendInput[]> {
  const card = (await one(tx, 'SELECT * FROM cards WHERE id=$1', [e.card_id])) as Row;
  return [
    {
      streamId: streamId.card(card.id),
      event: {
        type: 'FinalizeFailed',
        payload: {
          cardId: card.id,
          action: e.action,
          error: `merge conflict with the working branch in the merge check${files.length ? `: ${files.slice(0, 20).join(', ')}` : ''}`,
          conflictedFiles: files.slice(0, 200),
        },
      },
      actor: SYSTEM_ACTOR,
      scope: projectScope(card.org_id, card.project_id),
    },
  ];
}

// ------------------------------------------------------------------------------------------------ landing

/**
 * The unit suites a green landing covered. A cards job ran every suite whole on this tested tree; a confirm job ran only
 * failing files, so the whole-suite results come from the cards job that ran the same entry on the same tree.
 */
async function landingCoverage(
  tx: Tx,
  batch: Row,
  result: RunResult,
  open: Row[],
  flaky: SuiteFailing[],
): Promise<CoveredSuite[]> {
  if (batch.kind === 'cards') return coveredSuites(result.suites, batch.suite_keys, flaky);
  const first = open[0];
  const tree = result.tested?.tree;
  if (batch.kind !== 'confirm' || !first || !tree) return [];
  const whole = await one(
    tx,
    `SELECT suites, suite_keys FROM merge_check_batches
      WHERE kind='cards' AND status='done' AND $1 = ANY(entry_ids) AND tested->>'tree' = $2
      ORDER BY finished_at DESC NULLS LAST LIMIT 1`,
    [first.id, tree],
  );
  return whole ? coveredSuites((whole.suites ?? []) as RunResult['suites'], whole.suite_keys, flaky) : [];
}

/** An entry of a green batch that cannot land: its order holds it, or preparing its landing failed. */
interface Dropped {
  e: Row;
  card: Row | null;
  why: string;
  kind: 'held' | 'error';
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * A green batch lands as one chain: exactly the tested commits on exactly the tested base, checked against the tree.
 * Each card is prepared under its own savepoint and passes the order gate of every landing path first. When one card
 * cannot land (a dependency opened again, an error), nothing of the result lands: that card leaves the queue with the
 * reason and the others are tested again without it, because they were never tested without it. The result is written
 * once either way, so the batch is never tested again for it.
 */
async function dispatchLanding(
  ctx: Ctx,
  tx: Tx,
  lane: Lane,
  batch: Row,
  open: Row[],
  tested: NonNullable<RunResult['tested']>,
  reported: { baseFailing: SuiteFailing[]; flaky: SuiteFailing[] },
  covered: CoveredSuite[] = [],
): Promise<string | null | 'advance'> {
  await exec(tx, 'SAVEPOINT merge_check_landing');
  const cards: MergeCheckLandPayload['cards'] = [];
  const dropped: Dropped[] = [];
  for (const [i, e] of open.entries()) {
    const sp = `merge_check_entry_${i}`;
    await exec(tx, `SAVEPOINT ${sp}`);
    try {
      const card = await one(tx, 'SELECT * FROM cards WHERE id=$1', [e.card_id]);
      if (!card) throw new Error('the card no longer exists');
      // the one order gate of every landing path (a dependency may have opened again while the card was tested)
      const held = await orderGateRefusal(tx, card);
      if (held) {
        await exec(tx, `ROLLBACK TO SAVEPOINT ${sp}`);
        dropped.push({ e, card, why: held.message, kind: 'held' });
        continue;
      }
      cards.push(await landingCard(ctx, tx, lane, card, e, tested, reported));
      await exec(tx, `RELEASE SAVEPOINT ${sp}`);
    } catch (err) {
      await exec(tx, `ROLLBACK TO SAVEPOINT ${sp}`);
      ctx.log.error({ err, cardRef: e.card_ref, batchId: batch.id }, 'merge-check entry could not be landed');
      const card = await one(tx, 'SELECT * FROM cards WHERE id=$1', [e.card_id]);
      dropped.push({ e, card: card ?? null, why: errorText(err), kind: 'error' });
    }
  }
  if (dropped.length) {
    // nothing lands from this result: undo the landing requests of the cards that were ready
    await exec(tx, 'ROLLBACK TO SAVEPOINT merge_check_landing');
    await ctx.store.append(sendBackEvents(lane, dropped, open, ctx.clock.now()), { tx });
    await exec(tx, 'RELEASE SAVEPOINT merge_check_landing');
    return 'advance';
  }
  try {
    const landingId = randomUUID();
    const payload: MergeCheckLandPayload = { landingId, baseSha: tested.base, tree: tested.tree, cards };
    const commandId = await enqueueRunnerCommand(
      tx,
      batch.workstation_id,
      'mergecheck.land',
      payload as unknown as Record<string, unknown>,
    );
    await ctx.store.append(
      [
        event(lane, 'MergeCheckLandingRequested', {
          landingId,
          projectId: lane.projectId,
          batchId: batch.id,
          entryIds: open.map((e) => e.id),
          workstationId: batch.workstation_id,
          commandId,
          baseSha: tested.base,
          tree: tested.tree,
          result: { baseFailing: reported.baseFailing, flaky: reported.flaky },
          at: ctx.clock.now().toISOString(),
          coveredSuites: covered,
        }),
      ],
      { tx },
    );
  } catch (err) {
    // no single card is at fault: the whole batch waits in the queue again, and a landing that keeps failing pauses
    await exec(tx, 'ROLLBACK TO SAVEPOINT merge_check_landing');
    ctx.log.error(
      { err, batchId: batch.id, cardRefs: open.map((e) => e.card_ref) },
      'merge-check landing could not be requested',
    );
    const out = await landingNotRequestedEvents(tx, lane, open, errorText(err));
    await ctx.store.append(out.events, { tx });
    await exec(tx, 'RELEASE SAVEPOINT merge_check_landing');
    return out.paused ? null : 'advance';
  }
  await exec(tx, 'RELEASE SAVEPOINT merge_check_landing');
  return batch.workstation_id;
}

/** One card of a landing chain: what the runner needs, and the card's landing request (appended here). */
async function landingCard(
  ctx: Ctx,
  tx: Tx,
  lane: Lane,
  card: Row,
  e: Row,
  tested: NonNullable<RunResult['tested']>,
  reported: { baseFailing: SuiteFailing[]; flaky: SuiteFailing[] },
): Promise<MergeCheckLandPayload['cards'][number]> {
  const req = (e.request ?? {}) as Partial<LandingRequest>;
  const sha = tested.merges.find((m) => m.ref === e.card_ref)?.commit ?? e.card_sha;
  const finalize = await finalizePayload(tx, card, e.action as CompletionAction, { expectedSha: e.card_sha });
  await ctx.store.append(
    [
      {
        streamId: streamId.card(card.id),
        event: {
          type: 'FinalizeRequested',
          payload: {
            cardId: card.id,
            action: e.action,
            requestedBy: req.requestedBy ?? 'system',
            ...(req.waiver ? { withoutApproval: true, waiver: req.waiver } : {}),
          },
        },
        actor: req.actor ?? SYSTEM_ACTOR,
        scope: projectScope(card.org_id, card.project_id),
      } as AppendInput,
      cardMessage(
        card,
        { kind: 'system' },
        'system',
        `Merge check green on ${lane.branch} at ${tested.base.slice(0, 10)} (tree ${tested.tree.slice(0, 10)}); landing exactly the tested result.${
          reported.baseFailing.length
            ? ` ${reported.baseFailing.map((f) => f.suite).join(', ')}: fails on ${lane.branch} without this card too, not held for it.`
            : ''
        }${reported.flaky.length ? ` Flaky (failed once, passed on a second run): ${reported.flaky.map((f) => f.suite).join(', ')}.` : ''}`,
      ),
    ],
    { tx },
  );
  return { finalize, sha };
}

/**
 * The cards of a green batch that cannot land leave the queue and stay in Finalize with the reason (the order-held
 * refusal of every landing path, not a rework round); the other cards of the batch wait in the queue again with their
 * places. `batch` is null for queued cards that leave before they are tested.
 */
function sendBackEvents(lane: Lane, dropped: Dropped[], batch: Row[] | null, now: Date): AppendInput[] {
  const at = now.toISOString();
  const out: AppendInput[] = [];
  const others = batch ? 'the other cards of its batch are tested again without it.' : 'it was not tested.';
  for (const d of dropped) {
    const ref = String(d.card?.ref ?? d.e.card_ref);
    out.push(
      event(lane, 'MergeCheckEntryWithdrawn', {
        entryId: d.e.id,
        projectId: lane.projectId,
        reason: (d.kind === 'held'
          ? `a dependency is not ready: ${d.why}`
          : `the landing could not be prepared: ${d.why}`
        ).slice(0, 500),
        at,
      }),
    );
    if (!d.card) continue;
    const scope = projectScope(d.card.org_id, d.card.project_id);
    const action = d.e.action as CompletionAction;
    if (d.kind === 'held')
      out.push(
        ...orderHeldEvents(
          d.card,
          action,
          d.why,
          null,
          SYSTEM_ACTOR,
          scope,
          `${ref} left the merge check of ${lane.branch}; ${others}`,
        ),
      );
    else {
      const why = `the merge check could not prepare ${ref} for landing (${d.why.slice(0, 1000)})`;
      out.push(
        {
          streamId: streamId.card(d.card.id),
          event: {
            type: 'FinalizeFailed',
            payload: { cardId: d.card.id, action, error: `${why}. Nothing was merged.`, conflictedFiles: [] },
          },
          actor: SYSTEM_ACTOR,
          scope,
        },
        cardMessage(
          d.card,
          { kind: 'system' },
          'system',
          `Not merged: ${why}. Nothing was merged; ${others}`,
        ),
      );
    }
  }
  const gone = new Set(dropped.map((d) => d.e.id));
  for (const e of batch ?? [])
    if (!gone.has(e.id))
      out.push(
        event(lane, 'MergeCheckEntryRequeued', {
          entryId: e.id,
          projectId: lane.projectId,
          reason: 'batch_discarded',
          batchCap: e.batch_cap ?? null,
          attempts: Number(e.attempts ?? 0),
          note: 'another card of the batch left the merge check before landing',
        }),
      );
  return out;
}

/** Queued entries whose card the order gate holds now (the gate of every landing path; its rules live there). */
async function heldEntries(tx: Tx, entries: Row[]): Promise<Dropped[]> {
  const out: Dropped[] = [];
  for (const e of entries) {
    const card = await one(tx, 'SELECT * FROM cards WHERE id=$1', [e.card_id]);
    if (!card) continue;
    const held = await orderGateRefusal(tx, card);
    if (held) out.push({ e, card, why: held.message, kind: 'held' });
  }
  return out;
}

/** The landing of a green batch could not be requested: every card waits again, counted as a run that did not happen. */
async function landingNotRequestedEvents(
  tx: Tx,
  lane: Lane,
  open: Row[],
  why: string,
): Promise<{ events: AppendInput[]; paused: boolean }> {
  const note = `the landing could not be requested: ${why}`.slice(0, 500);
  const attempts = Math.max(0, ...open.map((e) => Number(e.attempts ?? 0))) + 1;
  const events = open.map((e) =>
    event(lane, 'MergeCheckEntryRequeued', {
      entryId: e.id,
      projectId: lane.projectId,
      reason: 'not_run',
      batchCap: e.batch_cap ?? null,
      attempts: Number(e.attempts ?? 0) + 1,
      note,
    }),
  );
  const paused = attempts >= MERGE_CHECK_NOT_RUN_MAX;
  if (paused) events.push(...(await pauseLaneEvents(tx, lane, 'not_run', note)));
  return { events, paused };
}

/** `mergecheck.land` answered: each landed card is finalized as today; a moved base or another tree tests again. */
export async function applyMergeCheckLandResult(
  ctx: Ctx,
  workstationId: string,
  commandId: string,
  payload: unknown,
  ok: boolean,
  raw: unknown,
  error?: string,
): Promise<void> {
  await completeCommand(ctx.pool, commandId, ok, ok ? undefined : error, ctx.clock.now());
  const landingId = (payload as MergeCheckLandPayload | null)?.landingId;
  if (!landingId) return;
  const parsed = MergeCheckLandResultSchema.safeParse(raw);
  const entries = await rows(
    ctx.pool,
    `SELECT * FROM merge_check_entries WHERE landing_id=$1 AND status='landing' ORDER BY position`,
    [landingId],
  );
  const first = entries[0];
  if (!first) return; // a redelivered answer
  const lane = laneOfRow(first);
  if (!ok || !parsed.success) {
    // the runner could not answer: the same landing is sent again by the sweep (idempotent on the runner)
    ctx.log.warn({ landingId, error }, 'merge-check landing did not answer; it is sent again');
    return;
  }
  const res = parsed.data;
  if (res.baseMoved || res.treeMismatch) {
    await withAppendTx(ctx.pool, async (tx) => {
      await lockLane(tx, lane.repoId, lane.branch);
      const reason = res.baseMoved ? 'base_moved' : 'tree_mismatch';
      const note = res.baseMoved
        ? `the working branch moved${res.baseNow ? ` to ${res.baseNow.slice(0, 10)}` : ''}; testing again`
        : 'the landed tree would differ from the tested tree; testing again';
      await ctx.store.append(
        entries.map((e) =>
          event(lane, 'MergeCheckEntryRequeued', {
            entryId: e.id,
            projectId: lane.projectId,
            reason,
            batchCap: e.batch_cap ?? null,
            attempts: Number(e.attempts ?? 0),
            note,
          }),
        ),
        { tx },
      );
    });
    await advanceLanes(ctx);
    return;
  }
  // per card, exactly the existing finalize result path (CardFinalized, worktree, post-merge queueing)
  let stopped = false;
  const landed: Array<{ cardId: string; commit: string | null }> = [];
  for (const e of entries) {
    const r = res.cards.find((c) => c.cardId === e.card_id);
    if (stopped || !r) {
      await withAppendTx(ctx.pool, (tx) =>
        ctx.store.append(
          [
            event(lane, 'MergeCheckEntryRequeued', {
              entryId: e.id,
              projectId: lane.projectId,
              reason: 'batch_discarded',
              batchCap: e.batch_cap ?? null,
              attempts: Number(e.attempts ?? 0),
              note: 'an earlier card of the landing could not land; testing again',
            }),
          ],
          { tx },
        ),
      );
      continue;
    }
    await applyFinalizeResult(ctx, workstationId, e.card_id, true, r);
    await withAppendTx(ctx.pool, (tx) =>
      ctx.store.append(
        [
          r.ok
            ? event(lane, 'MergeCheckEntryLanded', {
                entryId: e.id,
                projectId: lane.projectId,
                mergeCommit: r.mergeCommit ?? null,
                at: ctx.clock.now().toISOString(),
              })
            : event(lane, 'MergeCheckEntryWithdrawn', {
                entryId: e.id,
                projectId: lane.projectId,
                reason: 'the card could not land (its finalize result)',
                at: ctx.clock.now().toISOString(),
              }),
        ],
        { tx },
      ),
    );
    if (!r.ok) stopped = true;
    else landed.push({ cardId: e.card_id, commit: r.mergeCommit ?? null });
  }
  await judgeCoveredGreen(ctx, lane, workstationId, first, landed);
  await advanceLanes(ctx);
}

/**
 * The suites the landing covered and that passed do not run after the merge: judged green here, so a failing post-merge
 * bug card of such a suite still hears that it is green again. Outside the landing transactions; a failure is logged.
 */
async function judgeCoveredGreen(
  ctx: Ctx,
  lane: Lane,
  workstationId: string,
  entry: Row,
  landed: Array<{ cardId: string; commit: string | null }>,
): Promise<void> {
  const last = landed.at(-1);
  if (!last) return;
  const passed = ((entry.covered_suites ?? []) as CoveredSuite[]).filter((c) => c.passed);
  if (passed.length === 0) return;
  const repo = await one(ctx.pool, 'SELECT name FROM project_repos WHERE id=$1', [lane.repoId]);
  for (const c of passed) {
    try {
      await judgeSuite(
        ctx,
        {
          runId: (entry.batch_id as string | null) ?? (entry.landing_id as string),
          orgId: lane.orgId,
          projectId: lane.projectId,
          repoId: lane.repoId,
          repoName: repo?.name ?? '',
          branch: lane.branch,
          commit: last.commit,
          cardId: last.cardId,
          cardIds: landed.map((l) => l.cardId),
          workstationId,
          workstationName: null,
          runError: null,
          suites: [],
          images: [],
        },
        {
          name: c.name,
          outcome: 'passed',
          failing: [],
          reason: null,
          environment: null,
          outputTail: null,
          cmd: null,
          cwd: null,
        },
      );
    } catch (err) {
      ctx.log.warn({ err, suite: c.name }, 'merge-check green suite not judged');
    }
  }
}

/** An answered landing still not applied after this long was interrupted on the server and is asked again. */
export const MERGE_CHECK_LANDING_GRACE_MS = 2 * 60_000;

/** The service started the job: the deadline counts from here with the service's own job limit. */
export async function applyMergeCheckProgress(
  ctx: Ctx,
  workstationId: string,
  msg: MergeCheckProgressPayload,
): Promise<void> {
  if (msg.phase !== 'started') return;
  await withAppendTx(ctx.pool, async (tx) => {
    const b = await one(
      tx,
      `SELECT * FROM merge_check_batches WHERE id=$1 AND workstation_id=$2 AND status='running' AND started_at IS NULL`,
      [msg.jobId, workstationId],
    );
    if (!b) return;
    const now = ctx.clock.now();
    const limitMs = msg.jobLimitMin ? msg.jobLimitMin * 60_000 : MERGE_CHECK_JOB_LIMIT_MS;
    await ctx.store.append(
      [
        event(laneOfRow(b), 'MergeCheckBatchStarted', {
          batchId: b.id,
          projectId: b.project_id,
          baseSha: msg.baseSha ?? null,
          deadlineAt: new Date(now.getTime() + limitMs + MERGE_CHECK_SLACK_MS).toISOString(),
          at: now.toISOString(),
        }),
      ],
      { tx },
    );
  });
}

// ------------------------------------------------------------------------------------------------ sweep

/**
 * Restart and stuck jobs: a running batch past its deadline, or whose job was never picked up, did not run (its entries
 * go back with their places); a landing whose command failed or expired, or whose answer was not applied, is sent again
 * with the same payload. A lane paused for want of a workstation goes on when one is back. Then every lane advances,
 * and an entry that made no progress for a long time is reported once, whatever the cause.
 */
export async function sweepMergeCheck(ctx: Ctx): Promise<void> {
  const now = ctx.clock.now();
  // A job counts as never picked up only when its command was never handed out (no sent_at): a reconnect puts a sent
  // command back to pending with its old expiry while the runner keeps the job running, and that job is still in progress.
  const stale = await rows(
    ctx.pool,
    `SELECT b.id, b.command_id, b.deadline_at < $1 AS late FROM merge_check_batches b
      WHERE b.status='running'
        AND (b.deadline_at < $1
             OR EXISTS (SELECT 1 FROM runner_commands c WHERE c.id = b.command_id AND c.status='pending'
                         AND c.sent_at IS NULL AND c.expires_at < $1))`,
    [now.toISOString()],
  );
  for (const b of stale) {
    const cmd = await one(ctx.pool, 'SELECT payload FROM runner_commands WHERE id=$1', [b.command_id]);
    await applyMergeCheckResult(
      ctx,
      '',
      b.command_id,
      cmd?.payload ?? { job: { jobId: b.id } },
      false,
      null,
      b.late ? 'the merge check passed its deadline' : 'the workstation did not pick up the merge check job',
    );
  }
  const landings = await rows(
    ctx.pool,
    `SELECT DISTINCT ON (e.landing_id) e.landing_id, c.id AS command_id, c.workstation_id, c.payload, c.status,
            c.done_at
       FROM merge_check_entries e
       JOIN runner_commands c ON c.type='mergecheck.land' AND c.payload->>'landingId' = e.landing_id::text
      WHERE e.status='landing'
      ORDER BY e.landing_id, c.created_at DESC`,
  );
  const sent: string[] = [];
  const answeredBefore = now.getTime() - MERGE_CHECK_LANDING_GRACE_MS;
  for (const l of landings) {
    // an answered landing whose entries are still landing: the server stopped while applying it; the runner answers
    // the same landing again from origin (nothing is pushed twice) and finalizing a card twice is a no-op
    const unapplied = l.status === 'done' && !!l.done_at && new Date(l.done_at).getTime() < answeredBefore;
    if (l.status !== 'failed' && l.status !== 'expired' && !unapplied) continue;
    await enqueueRunnerCommand(ctx.pool, l.workstation_id, 'mergecheck.land', l.payload);
    sent.push(l.workstation_id);
  }
  deliver(ctx, sent);
  await resumeOrphanedPauses(ctx);
  await resumeReturnedLanes(ctx);
  await advanceLanes(ctx);
  await reportStalledEntries(ctx);
}

/**
 * A lane paused because no workstation could run its waiting cards goes on by itself, without the owner, once one of
 * them is back (or none is held any more); its Desk item is resolved.
 */
async function resumeReturnedLanes(ctx: Ctx): Promise<void> {
  const paused = await rows(
    ctx.pool,
    `SELECT l.project_id, l.repo_id, l.branch, p.org_id FROM merge_check_lanes l JOIN projects p ON p.id = l.project_id
      WHERE l.paused AND l.pause_cause = 'no_workstation'`,
  );
  for (const p of paused) {
    const lane: Lane = { orgId: p.org_id, projectId: p.project_id, repoId: p.repo_id, branch: p.branch };
    try {
      await withAppendTx(ctx.pool, async (tx) => {
        await lockLane(tx, lane.repoId, lane.branch);
        const cur = await one(
          tx,
          'SELECT paused, pause_cause FROM merge_check_lanes WHERE project_id=$1 AND repo_id=$2 AND branch=$3',
          [lane.projectId, lane.repoId, lane.branch],
        );
        if (!cur?.paused || cur.pause_cause !== 'no_workstation') return;
        const open = await rows(
          tx,
          `SELECT * FROM merge_check_entries WHERE project_id=$1 AND repo_id=$2 AND branch=$3
              AND status IN ('queued','testing','green','landing') ORDER BY position`,
          [lane.projectId, lane.repoId, lane.branch],
        );
        const state = await laneBlockage(
          open,
          open.filter((e) => e.status === 'queued'),
          availability(tx, ctx.clock.now()),
        );
        if (state.blocked.length && !state.canMove) return;
        const item = await openPauseItem(tx, lane);
        await ctx.store.append(
          [laneResumed(lane), ...(item ? [resolveItem(lane, item.id, WORKSTATION_BACK_NOTE)] : [])],
          { tx },
        );
      });
    } catch (err) {
      ctx.log.warn({ err, lane }, 'merge-check lane not resumed');
    }
  }
}

export const MERGE_CHECK_STALLED_SUBKIND = 'merge_check_stalled';

const stalledSubjectKey = (entryId: string) => `merge_check_stalled:${entryId}`;

/**
 * The backstop: an open entry whose lane made no progress for `MERGE_CHECK_STALL_MS` is reported once on the Desk,
 * whatever the cause (a paused lane has its own item; a job inside its deadline is progress). Reported again only after
 * it moved and stalled again; the item closes once the entry moves or leaves the queue. Only Desk events are written.
 */
async function reportStalledEntries(ctx: Ctx): Promise<void> {
  const now = ctx.clock.now();
  const stalled = await rows(
    ctx.pool,
    `SELECT e.*, p.org_id AS project_org_id FROM merge_check_entries e JOIN projects p ON p.id = e.project_id
      WHERE e.status IN ('queued','testing','green','landing')
        AND NOT EXISTS (SELECT 1 FROM merge_check_lanes l
                         WHERE l.project_id=e.project_id AND l.repo_id=e.repo_id AND l.branch=e.branch AND l.paused)
        AND NOT EXISTS (SELECT 1 FROM merge_check_batches b
                         WHERE b.project_id=e.project_id AND b.repo_id=e.repo_id AND b.branch=e.branch
                           AND b.status='running' AND b.deadline_at > $1)
        AND (SELECT max(x.progress_at) FROM merge_check_entries x
              WHERE x.project_id=e.project_id AND x.repo_id=e.repo_id AND x.branch=e.branch) < $2
      ORDER BY e.position`,
    [now.toISOString(), new Date(now.getTime() - MERGE_CHECK_STALL_MS).toISOString()],
  );
  const hours = Math.round(MERGE_CHECK_STALL_MS / 3_600_000);
  for (const e of stalled) {
    const lane = laneOfRow({ ...e, org_id: e.project_org_id });
    try {
      await withAppendTx(ctx.pool, async (tx) => {
        const subjectKey = stalledSubjectKey(e.id);
        const last = await anyItemForSubject(tx, lane.orgId, subjectKey);
        if (last && (last.status === 'open' || new Date(e.progress_at) <= new Date(last.created_at))) return;
        const ws = await one(tx, 'SELECT name FROM workstations WHERE id=$1', [e.workstation_id]);
        await raiseOrCoalesce(
          ctx,
          {
            subjectKey,
            orgId: lane.orgId,
            kind: 'alert',
            subkind: MERGE_CHECK_STALLED_SUBKIND,
            title: `${e.card_ref} has made no merge-check progress for ${hours} hours`,
            body: `${e.card_ref} waits in the merge check queue of ${lane.branch} (status ${e.status}) and nothing in its lane moved for ${hours} hours.${e.note ? ` Last note: ${e.note}.` : ''} Home workstation: ${ws?.name ?? 'unknown'}. Nothing lands untested; this item closes by itself once the entry moves.`,
            projectId: lane.projectId,
            cardId: e.card_id,
            data: { mergeCheck: { repoId: lane.repoId, branch: lane.branch, entryId: e.id } },
            actor: SYSTEM_ACTOR,
            scope: projectScope(lane.orgId, lane.projectId),
          },
          { tx },
        );
      });
    } catch (err) {
      ctx.log.warn({ err, entryId: e.id }, 'merge-check stall not reported');
    }
  }
  // an entry that moved again or left the queue: its stall item closes
  const moved = await rows(
    ctx.pool,
    `SELECT d.id, d.org_id, d.project_id FROM desk_items d
      WHERE d.subkind=$1 AND d.status='open'
        AND NOT EXISTS (SELECT 1 FROM merge_check_entries e
                         WHERE d.subject_key = 'merge_check_stalled:' || e.id
                           AND e.status IN ('queued','testing','green','landing') AND e.progress_at <= d.created_at)`,
    [MERGE_CHECK_STALLED_SUBKIND],
  );
  if (moved.length)
    await ctx.store.append(
      moved.map((d) => ({
        streamId: streamId.desk(d.id),
        event: {
          type: 'DeskItemResolved',
          payload: {
            deskItemId: d.id,
            resolution: 'acknowledged',
            note: 'The merge check of this card moved again.',
            by: { kind: 'system' },
          },
        },
        actor: SYSTEM_ACTOR,
        scope: projectScope(d.org_id, d.project_id),
      })) as AppendInput[],
    );
}
