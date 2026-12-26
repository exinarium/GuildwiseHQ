import { randomUUID } from 'node:crypto';
import { streamId, UNLIMITED_SHIFTS } from '@aom/shared';
import { devopsPostAs } from '../commands/commit-as.ts';
import { orgScope, SYSTEM_ACTOR } from '../commands/common.ts';
import { cardThreadNote } from '../commands/devops-ada.ts';
import { devopsParkBackoffMs } from '../commands/devops-park.ts';
import { failDevopsRequestEvents } from '../commands/devops-retire.ts';
import type { Ctx } from '../context.ts';
import { one, type Queryable, rows } from '../db/sql.ts';
import { withAppendTx } from '../db/tx.ts';
import { buildDevopsShiftStart } from '../runner-gateway/brief.ts';
import type { RunnerConn } from '../runner-gateway/registry.ts';
import { dispatchShiftLimit } from '../runner-gateway/shift-limit.ts';
import { sendShiftStartMessage } from '../runner-gateway/shift-start.ts';
import { wsServesOrgSql } from '../simulation/fit.ts';
import { effectiveAgentRow } from '../workstations/model-route.ts';
import { mainUsable } from './accounts.ts';
import { projectPausedSql } from './project-hold.ts';
import { freeShiftWaitText } from './shift-wait.ts';
import type { WaitingWorkOpts } from './waiting-work.ts';

const ONLINE_WINDOW_MS = 45_000;

/**
 * A DevOps request that cannot run as the workstation's apps (runner too old, too many repositories) fails with the
 * reason on its thread instead of waiting in the queue: nothing runs under another identity, and the owner sees why.
 */
async function failRefusedRequest(ctx: Ctx, requestId: string, why: string): Promise<void> {
  await withAppendTx(ctx.pool, async (tx) => {
    const row = await one(
      tx,
      `SELECT id, org_id, thread_id, card_id, approval, status FROM devops_requests WHERE id=$1 FOR UPDATE`,
      [requestId],
    );
    if (row?.status !== 'queued') return;
    // GWP-562: the card that asked sees why the request was closed, not only the request thread
    const card = row.card_id ? await one(tx, 'SELECT * FROM cards WHERE id=$1', [row.card_id]) : null;
    await ctx.store.append(
      [
        ...failDevopsRequestEvents([row], why, why),
        ...cardThreadNote(card, why, { devopsRequestId: row.id }),
      ],
      { tx },
    );
  });
}

export interface DevopsDispatch {
  requestId: string;
  shiftId: string;
  workstationId: string;
  agentId: string;
}

/** A request nobody waits for joins the waited-on tier once it is this old, so it cannot starve behind parked cards. */
export const AGE_INTO_WAITED_MS = 30 * 60_000;

/**
 * A request an agent or a card is actually waiting on right now (`r` is the `devops_requests` row): a card is parked on
 * it, or the agent that asked still holds a card shift on that card that started before the request (the request
 * `questionStatus` polls for). Only these may take the express slot.
 */
export const HELD_SQL = `(EXISTS (SELECT 1 FROM cards wc WHERE wc.parked_request_id = r.id AND wc.status = 'waiting')
  OR (r.requested_by_kind = 'agent' AND r.card_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM shifts ws WHERE ws.card_id = r.card_id AND ws.agent_id::text = r.requested_by_id
           AND ws.kind = 'card' AND ws.status <> 'ended' AND ws.started_at <= r.created_at)))`;

/**
 * The waited-on tier of the queue order (`nowParam` the SQL parameter holding the clock): `HELD_SQL`, plus the server's
 * test-environment request of a card held at Test deploy (`run_environments`, purpose `test`), plus any request at least
 * `AGE_INTO_WAITED_MS` old (ageing: it is then ordered by age with the others). These two get the priority, not the
 * express slot.
 */
export function waitedSql(nowParam: string): string {
  return `(${HELD_SQL}
  OR EXISTS (SELECT 1 FROM run_environments re WHERE re.devops_request_id = r.id AND re.purpose = 'test')
  OR r.created_at <= ${nowParam}::timestamptz - make_interval(secs => ${AGE_INTO_WAITED_MS / 1000}))`;
}

/**
 * The held request (held on the workstation for a yes, `shifts.local_hold_at`; not `HELD_SQL`, which is "waited on")
 * that queued request `r` depends on, or NULL: a request of the same card, or the same CEO job asked again (`job_ref`).
 * Such a request keeps waiting; any other one passes the hold.
 */
export const BEHIND_LOCAL_HOLD_SQL = `(SELECT h.id FROM devops_requests h JOIN shifts hs ON hs.id = h.shift_id
   WHERE h.devops_agent_id = r.devops_agent_id AND h.id <> r.id AND h.status = 'running'
     AND hs.status <> 'ended' AND hs.local_hold_at IS NOT NULL
     AND ((r.card_id IS NOT NULL AND h.card_id = r.card_id)
          OR (r.job_ref IS NOT NULL AND r.job_ref IN (h.id, h.job_ref)))
   ORDER BY h.created_at, h.id LIMIT 1)`;

/** The second (express) slot opens only while the engineer's single running shift is at least this old. */
export const EXPRESS_AFTER_MS = 5 * 60_000;

/** An open DevOps shift of one engineer: when it started and the card of the request it works (null: none). */
export interface OpenDevopsShift {
  startedAt: Date;
  cardId: string | null;
  /** The runner holds this shift for a yes on the workstation (`shifts.local_hold_at`): it runs nothing. */
  heldLocally?: boolean;
}

/**
 * The capacity rule (docs/ARCHITECTURE.md section 16.2): at most two open DevOps shifts per engineer. The first slot
 * takes the head of the queue; the second (express) slot opens only while the one running shift is at least
 * `EXPRESS_AFTER_MS` old, and only for a request of another card that an agent or a parked card is waiting on
 * (`HELD_SQL`; `req.waited` carries that, not the wider waited-on tier). Null: the request waits.
 */
export function devopsLane(
  open: readonly OpenDevopsShift[],
  req: { cardId: string | null; waited: boolean },
  now: Date,
): 'normal' | 'express' | null {
  // A shift held on the workstation takes no slot (the runner does not count it either), but the express slot stays
  // closed while one is held: an approval then adds one run, never more than the two the express rule allows today.
  // (Several holds approved at the same moment can give one more for a short time; the runner's own limit still applies.)
  const runningShifts = open.filter((o) => !o.heldLocally);
  if (runningShifts.length === 0) return 'normal';
  if (runningShifts.length > 1 || open.length > runningShifts.length) return null;
  const running = runningShifts[0]!;
  if (!req.waited || !req.cardId || req.cardId === running.cardId) return null;
  if (now.getTime() - running.startedAt.getTime() < EXPRESS_AFTER_MS) return null;
  return 'express';
}

async function openDevopsShifts(db: Queryable, agentId: string): Promise<OpenDevopsShift[]> {
  const open = await rows(
    db,
    `SELECT s.started_at, s.local_hold_at IS NOT NULL AS held_locally, (SELECT dr.card_id FROM devops_requests dr WHERE dr.shift_id = s.id LIMIT 1) AS card_id
       FROM shifts s WHERE s.agent_id=$1 AND s.kind='devops' AND s.status <> 'ended'`,
    [agentId],
  );
  return open.map((o) => ({
    startedAt: new Date(o.started_at),
    cardId: (o.card_id as string | null) ?? null,
    heldLocally: o.held_locally === true,
  }));
}

/**
 * DevOps request queue (docs/ARCHITECTURE.md section 16.2), per workstation: waited-on requests first, then the oldest;
 * one DevOps shift per DevOps engineer plus the express slot of `devopsLane`; only on a connected, reconciled
 * workstation whose runtime is available. Returns the shifts started; `shift.start` is sent after the dispatch committed.
 */
export async function devopsPass(
  ctx: Ctx,
  skipAgent: (agentId: string) => boolean = () => false,
  /** The workstation already runs as many shifts as its owner allows (backlog #76): nothing more is offered to it. */
  workstationFull: (workstationId: string) => boolean = () => false,
  /** Only these requests, as the reserved shift (`reservedPass`); the normal pass takes every queued request. */
  opts: WaitingWorkOpts = {},
): Promise<DevopsDispatch[]> {
  const onlineSince = new Date(ctx.clock.now().getTime() - ONLINE_WINDOW_MS);
  const queued = await rows(
    ctx.pool,
    `SELECT r.id, r.org_id, r.workstation_id, r.devops_agent_id, r.card_id, a.runtime, a.model, w.runtimes, w.model_override AS ws_model_override, ${waitedSql('$2')} AS waited, ${HELD_SQL} AS held, ${BEHIND_LOCAL_HOLD_SQL} AS behind_hold
       FROM devops_requests r
       JOIN agents a ON a.id = r.devops_agent_id AND a.status = 'active'
       JOIN workstations w ON w.id = r.workstation_id AND w.status = 'active' AND w.connected AND w.last_seen_at > $1
       JOIN users wu ON wu.id = w.user_id AND wu.status = 'active'
       JOIN organizations po ON po.id = r.org_id AND po.status IN ('trial','active')
      WHERE r.status = 'queued' AND ${wsServesOrgSql('w', 'r.org_id')}
        AND (cardinality($3::uuid[]) = 0 OR r.id = ANY($3::uuid[]))
        -- A request about a paused project (its card, or the project the user asked from) waits; one about neither is not held.
        AND NOT EXISTS (SELECT 1 FROM projects rp
                         WHERE ${projectPausedSql('rp')}
                           AND rp.id = COALESCE((SELECT rc.project_id FROM cards rc WHERE rc.id = r.card_id),
                                                (r.context->>'projectId')::uuid))
      ORDER BY waited DESC, r.created_at, r.id`,
    [onlineSince, ctx.clock.now(), opts.only ?? []],
  );
  // A20: DevOps work parked for a missing grant or box setup waits, except for one backed-off probe per park.
  const parks = new Map<string, { id: string; attempts: number; nextProbeAt: Date; probed: boolean }>();
  for (const p of await rows(
    ctx.pool,
    `SELECT id, workstation_id, org_id, agent_id, attempts, next_probe_at FROM devops_parks WHERE resumed_at IS NULL`,
  ))
    parks.set(`${p.workstation_id}:${p.org_id}:${p.agent_id}`, {
      id: p.id,
      attempts: Number(p.attempts),
      nextProbeAt: new Date(p.next_probe_at),
      probed: false,
    });
  const started: DevopsDispatch[] = [];
  // Each engineer's open DevOps shifts, loaded once and extended with what this pass starts.
  const openOf = new Map<string, OpenDevopsShift[]>();
  // The normal pass records why a request waits; the reserved call (`only`) never records nor clears.
  const normal = (opts.only ?? []).length === 0;
  // Requests that would start now but for a full workstation (the first of each engineer), and those engineers.
  const shiftWaits = new Set<string>();
  const nextOf = new Set<string>();
  for (const r of queued) {
    if (skipAgent(r.devops_agent_id)) continue;
    const full = workstationFull(r.workstation_id);
    if (full && !normal) continue;
    const park = parks.get(`${r.workstation_id}:${r.org_id}:${r.devops_agent_id}`);
    if (park && (park.probed || park.nextProbeAt > ctx.clock.now())) continue;
    // It depends on a request that waits for a yes on the workstation: it keeps waiting, the others pass it.
    if (r.behind_hold) continue;
    let open = openOf.get(r.devops_agent_id);
    if (!open) {
      open = await openDevopsShifts(ctx.pool, r.devops_agent_id);
      openOf.set(r.devops_agent_id, open);
    }
    const req = { cardId: (r.card_id as string | null) ?? null, waited: r.held === true };
    if (!devopsLane(open, req, ctx.clock.now())) continue;
    // DevOps always runs on the workstation's main account (docs/design/claude-accounts.md D2).
    // The workstation's switch (GWP-462) decides the runtime whose main account must be usable.
    const eff = effectiveAgentRow(r as typeof r & { runtime: string; model: string });
    if (!mainUsable(eff.runtimes, eff.runtime, ctx.clock.now(), eff.model)) continue;
    const conn = ctx.services.runners.get(r.workstation_id);
    if (!conn || !conn.reconciled) continue;
    // Every check above is read-only, so a full workstation reaches here only to record the wait; it never goes on to
    // `devopsPostAs` (which may fail the request).
    if (full) {
      if (!nextOf.has(r.devops_agent_id)) {
        nextOf.add(r.devops_agent_id);
        shiftWaits.add(r.id as string);
      }
      continue;
    }
    // Every app repository on the workstation is worked as its app; a runner that cannot honour that gets no DevOps
    // shift: the request fails with the reason (update the runner and ask again), never one that would act as the owner.
    const postAs = await devopsPostAs(ctx.pool, r.workstation_id);
    if ('refused' in postAs) {
      await failRefusedRequest(ctx, r.id as string, postAs.refused);
      continue;
    }
    const shiftId = randomUUID();
    const ok = await withAppendTx(ctx.pool, async (tx) => {
      const row = await one(tx, `SELECT status FROM devops_requests WHERE id=$1 FOR UPDATE`, [r.id]);
      if (row?.status !== 'queued') return false;
      // Re-checked inside the transaction: another pass may have started a shift since the queue was read.
      const w = await one(
        tx,
        `SELECT ${HELD_SQL} AS held, ${BEHIND_LOCAL_HOLD_SQL} AS behind_hold FROM devops_requests r WHERE r.id=$1`,
        [r.id],
      );
      if (w?.behind_hold) return false;
      const lane = devopsLane(
        await openDevopsShifts(tx, r.devops_agent_id),
        { cardId: req.cardId, waited: w?.held === true },
        ctx.clock.now(),
      );
      if (!lane) return false;
      await ctx.store.append(
        [
          {
            streamId: streamId.thread(r.id),
            event: {
              type: 'DevOpsShiftDispatched',
              payload: {
                requestId: r.id,
                shiftId,
                agentId: r.devops_agent_id,
                workstationId: r.workstation_id,
                ...(opts.reserved ? { reserved: true } : {}),
              },
            },
            actor: SYSTEM_ACTOR,
            scope: orgScope(r.org_id),
          },
        ],
        { tx },
      );
      if (park) {
        const attempt = park.attempts + 1;
        const next = new Date(
          ctx.clock.now().getTime() +
            devopsParkBackoffMs(
              attempt + 1,
              ctx.services.runners.get(r.workstation_id)?.pushesDevopsState === true,
            ),
        );
        await ctx.store.append(
          [
            {
              streamId: streamId.workstation(r.workstation_id),
              event: {
                type: 'DevOpsParkProbed',
                payload: { parkId: park.id, shiftId, attempt, nextProbeAt: next.toISOString() },
              },
              actor: SYSTEM_ACTOR,
              scope: orgScope(r.org_id),
            },
          ],
          { tx },
        );
        park.probed = true;
      }
      return true;
    });
    if (!ok) {
      // The engineer's shifts changed under this pass: read them again for its next request.
      openOf.delete(r.devops_agent_id);
      continue;
    }
    open.push({ startedAt: ctx.clock.now(), cardId: req.cardId });
    started.push({ requestId: r.id, shiftId, workstationId: r.workstation_id, agentId: r.devops_agent_id });
    const built = await buildDevopsShiftStart(ctx, r.id, shiftId);
    if (built)
      await sendShiftStartMessage(
        ctx,
        r.workstation_id,
        // No commitAs: DevOps commits on projects without an app keep today's identity.
        postAs.plan ? { ...built, postAs: postAs.plan } : built,
        ctx.clock.now(),
      );
  }
  if (normal) await reconcileDevopsWaits(ctx, shiftWaits);
  return started;
}

/**
 * Stores why queued requests wait: `shift_limit` for `waits` (next to start, workstation full), none for every other
 * queued request that still has a reason (it started, moved back, or dropped out of the pass: offline, paused).
 */
async function reconcileDevopsWaits(ctx: Ctx, waits: Set<string>): Promise<void> {
  const list = await rows(
    ctx.pool,
    `SELECT id, wait_reason FROM devops_requests
      WHERE status = 'queued' AND (wait_reason IS NOT NULL OR id = ANY($1::uuid[]))`,
    [[...waits]],
  );
  for (const r of list) {
    const want = waits.has(r.id) ? 'shift_limit' : null;
    if ((r.wait_reason ?? null) !== want) await recordDevopsWait(ctx, r.id, want);
  }
}

/** Appends `DevOpsRequestWaiting` when the stored reason of a queued request changes (never on a repeat). */
async function recordDevopsWait(ctx: Ctx, requestId: string, reason: 'shift_limit' | null): Promise<void> {
  await withAppendTx(ctx.pool, async (tx) => {
    const cur = await one(
      tx,
      `SELECT org_id, wait_reason FROM devops_requests WHERE id=$1 AND status='queued' FOR UPDATE`,
      [requestId],
    );
    if (!cur || (cur.wait_reason ?? null) === reason) return;
    await ctx.store.append(
      [
        {
          streamId: streamId.thread(requestId),
          event: { type: 'DevOpsRequestWaiting', payload: { requestId, reason } },
          actor: SYSTEM_ACTOR,
          scope: orgScope(cur.org_id),
        },
      ],
      { tx },
    );
  });
}

/** Where one DevOps request stands: worked on now, held for a yes on the workstation, waiting, or its place in the queue. */
export type DevopsQueuePosition =
  | { state: 'running' }
  | { state: 'held' }
  | { state: 'needs_approval' }
  | {
      state: 'queued';
      position: number;
      of: number;
      behind?: { requestId: string; summary: string };
      /** Next to start, and its workstation is at its shift limit (stored by the dispatcher): since when. */
      shiftWait?: { workstation: string; since: Date; now: Date };
    }
  | null;

/** The connected runners (`ctx.services.runners`): only what the queue text needs to confirm a full workstation. */
export interface RunnerLookup {
  get(workstationId: string): RunnerConn | undefined;
}

export interface DevopsQueueOpts {
  /** Count it as waited-on (a card is being parked on it in the same transaction). */
  asWaited?: boolean;
  /** The server clock (`ctx.clock.now()`), for the ageing rule and the wait time. */
  now?: Date;
  /** The runner registry: a stored wait for a free shift is shown only while the workstation is connected and limited. */
  runners?: RunnerLookup;
}

/**
 * The request's place in its DevOps engineer's queue, in the dispatcher's order (waited-on first, then the oldest).
 * Requests that wait behind a held request (`BEHIND_LOCAL_HOLD_SQL`) are not counted: the dispatcher skips them.
 * `asWaited`: count it as waited-on (a card is being parked on it in the same transaction). Null: it is finished.
 */
export async function devopsQueuePosition(
  db: Queryable,
  requestId: string,
  opts: DevopsQueueOpts = {},
): Promise<DevopsQueuePosition> {
  const req = await one(
    db,
    `SELECT r.status, r.devops_agent_id, r.workstation_id, r.wait_reason, r.wait_since, w.name AS workstation_name,
            s.local_hold_at IS NOT NULL AS held_locally, ${BEHIND_LOCAL_HOLD_SQL} AS behind_id
       FROM devops_requests r LEFT JOIN shifts s ON s.id = r.shift_id AND s.status <> 'ended'
       LEFT JOIN workstations w ON w.id = r.workstation_id
      WHERE r.id=$1`,
    [requestId],
  );
  if (!req) return null;
  if (req.status === 'running') return req.held_locally === true ? { state: 'held' } : { state: 'running' };
  if (req.status === 'needs_approval') return { state: 'needs_approval' };
  if (req.status !== 'queued') return null;
  const pos = await one<{ position: number; of: number }>(
    db,
    `WITH q AS (
       SELECT r.id, r.created_at, ((r.id = $1 AND $3::boolean) OR ${waitedSql('$4')}) AS waited
         FROM devops_requests r
        WHERE r.status = 'queued' AND r.devops_agent_id = $2 AND (r.id = $1 OR ${BEHIND_LOCAL_HOLD_SQL} IS NULL))
     SELECT position, total AS of FROM (
       SELECT id, row_number() OVER (ORDER BY waited DESC, created_at, id)::int AS position, count(*) OVER ()::int AS total
         FROM q) ranked
      WHERE id = $1`,
    [requestId, req.devops_agent_id, opts.asWaited === true, opts.now ?? new Date()],
  );
  if (!pos) return null;
  const out: DevopsQueuePosition = { state: 'queued', position: Number(pos.position), of: Number(pos.of) };
  if (req.behind_id) {
    const held = await one(db, 'SELECT summary FROM devops_requests WHERE id=$1', [req.behind_id]);
    out.behind = { requestId: req.behind_id as string, summary: String(held?.summary ?? '') };
  } else if (req.wait_reason === 'shift_limit' && req.wait_since && opts.runners) {
    const now = opts.now ?? new Date();
    const conn = opts.runners.get(req.workstation_id as string);
    if (conn && (dispatchShiftLimit(conn) < UNLIMITED_SHIFTS || (conn.busyUntil ?? 0) > now.getTime()))
      out.shiftWait = {
        workstation: String(req.workstation_name ?? 'unknown'),
        since: new Date(req.wait_since),
        now,
      };
  }
  return out;
}

/** "number 2 of 3 in the DevOps queue", "running now: ...": for card facts and the park messages. Empty when finished. */
export function devopsQueueText(pos: DevopsQueuePosition): string {
  if (!pos) return '';
  if (pos.state === 'running') return 'running now: the DevOps engineer is working on it';
  if (pos.state === 'held')
    return 'held on the workstation: it waits for a yes on that computer (Approvals on this computer) before the DevOps engineer starts';
  if (pos.state === 'needs_approval') return 'waiting for an approval before the DevOps engineer goes on';
  if (pos.behind) {
    const line = pos.behind.summary.replace(/\s+/g, ' ').trim();
    const summary = line.length > 80 ? `${line.slice(0, 79)}…` : line;
    return `waiting for DevOps request ${pos.behind.requestId.slice(0, 8)} ("${summary}"), which is held on the workstation until someone says yes there`;
  }
  const place = `number ${pos.position} of ${pos.of} in the DevOps queue`;
  return pos.shiftWait ? `${place} and ${freeShiftWaitText(pos.shiftWait)}` : place;
}

/** " The request is number 1 of 2 in the DevOps queue." for a park message; empty when the request is finished. */
export async function devopsQueueSentence(
  db: Queryable,
  requestId: string,
  opts: DevopsQueueOpts = {},
): Promise<string> {
  const text = devopsQueueText(await devopsQueuePosition(db, requestId, opts));
  return text ? ` The DevOps request is ${text}.` : '';
}
