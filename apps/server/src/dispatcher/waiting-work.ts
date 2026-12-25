import { UNLIMITED_SHIFTS } from '@aom/shared';
import type { Ctx } from '../context.ts';
import { rows } from '../db/sql.ts';
import { dispatchShiftLimit, takesSlotSql } from '../runner-gateway/shift-limit.ts';
import { baTaskPass } from './ba-tasks.ts';
import { devopsPass } from './devops.ts';
import type { EndpointGate } from './endpoint-load.ts';
import { questionPass } from './questions.ts';

/**
 * A BA task, a question routed to an agent or a DevOps request that has waited this long is overdue: it gets the next
 * free shift of a workstation at its limit before a new card does (one reserved shift per workstation at a time).
 */
export const WAITING_WORK_PRIORITY_MS = 2 * 60_000;

/** How many overdue items one pass looks at (oldest first). */
const OVERDUE_LIMIT = 30;

/** Limits a waiting-work pass to some items (`only`), and marks the shifts it starts as reserved. */
export interface WaitingWorkOpts {
  only?: readonly string[];
  reserved?: boolean;
}

export type WaitingWorkKind = 'ba_task' | 'question' | 'devops';

export interface OverdueItem {
  kind: WaitingWorkKind;
  id: string;
  since: Date;
}

/**
 * Overdue waiting work of all three kinds, oldest first (one order across the kinds). The wait clocks are the ones the
 * passes already use: a BA task's `updated_at` (set when it is queued or requeued), a question's `updated_at` (when it
 * was routed), a DevOps request's `created_at`. Each pass still applies its own eligibility rules to the item.
 */
export async function overdueWaitingWork(ctx: Ctx, now: Date): Promise<OverdueItem[]> {
  const cutoff = new Date(now.getTime() - WAITING_WORK_PRIORITY_MS);
  const list = await rows<{ kind: WaitingWorkKind; id: string; since: Date }>(
    ctx.pool,
    `SELECT * FROM (
       SELECT 'ba_task' AS kind, t.id, t.updated_at AS since FROM ba_tasks t
        WHERE t.status = 'queued' AND t.updated_at <= $1
       UNION ALL
       SELECT 'question', d.id, d.updated_at FROM desk_items d
        WHERE d.status = 'open' AND d.routed_to = 'agent' AND d.updated_at <= $1
          AND NOT EXISTS (SELECT 1 FROM shifts s WHERE s.desk_item_id = d.id AND s.status <> 'ended')
       UNION ALL
       SELECT 'devops', r.id, r.created_at FROM devops_requests r
        WHERE r.status = 'queued' AND r.created_at <= $1
     ) w ORDER BY since, kind, id LIMIT ${OVERDUE_LIMIT}`,
    [cutoff],
  );
  return list.map((r) => ({ kind: r.kind, id: r.id, since: new Date(r.since) }));
}

/**
 * The reserved shift (GWP-694): runs before the card claims. Each overdue item, oldest first, is offered to its own pass
 * limited to that item, behind a gate that lets at most ONE reserved shift run on a workstation at a time. More than one
 * would let a long queue of drafts or questions take every slot again and starve the cards, which is the same fault the
 * other way round; one is enough to keep the waiting work moving, and the normal passes after the cards still give it
 * any spare slot as before.
 *
 * A workstation with a limit of 1 reserves only when the last slot-taking shift started there was not a reserved one:
 * otherwise a queue of overdue tasks would take the only slot every time and no card would ever start. So waiting work
 * and cards alternate there.
 *
 * The gate includes `full` / `slotsFull` (the load map the card claims read) and every start is counted into it, so a
 * reserved shift takes a slot of the owner's limit and never adds one. An unlimited workstation never reserves.
 */
export async function reservedPass(
  ctx: Ctx,
  skipAgent: (agentId: string) => boolean,
  full: (workstationId: string) => boolean,
  slotsFull: (workstationId: string) => boolean,
  endpoints: EndpointGate,
  counted: (started: { workstationId: string }[]) => void,
): Promise<number> {
  const limitOf = (ws: string): number => {
    const conn = ctx.services.runners.get(ws);
    return conn ? dispatchShiftLimit(conn) : UNLIMITED_SHIFTS;
  };
  const limited = ctx.services.runners
    .all()
    .filter((c) => dispatchShiftLimit(c) < UNLIMITED_SHIFTS)
    .map((c) => c.workstationId);
  if (limited.length === 0) return 0;
  const overdue = await overdueWaitingWork(ctx, ctx.clock.now());
  if (overdue.length === 0) return 0;
  const reservedOn = new Set(
    (
      await rows<{ workstation_id: string }>(
        ctx.pool,
        `SELECT DISTINCT workstation_id FROM shifts WHERE reserved AND status <> 'ended' AND workstation_id = ANY($1::uuid[])`,
        [limited],
      )
    ).map((r) => r.workstation_id),
  );
  const lastReserved = new Set(
    (
      await rows<{ workstation_id: string; reserved: boolean }>(
        ctx.pool,
        `SELECT DISTINCT ON (s.workstation_id) s.workstation_id, s.reserved FROM shifts s
          WHERE s.workstation_id = ANY($1::uuid[]) AND ${takesSlotSql('s')}
          ORDER BY s.workstation_id, s.started_at DESC NULLS LAST, s.id DESC`,
        [limited.filter((ws) => limitOf(ws) === 1)],
      )
    )
      .filter((r) => r.reserved === true)
      .map((r) => r.workstation_id),
  );
  const closed = (ws: string): boolean =>
    reservedOn.has(ws) || limitOf(ws) >= UNLIMITED_SHIFTS || (limitOf(ws) === 1 && lastReserved.has(ws));
  const gate = (ws: string): boolean => full(ws) || closed(ws);
  const gateDevops = (ws: string): boolean => slotsFull(ws) || closed(ws);
  const opts = (id: string): WaitingWorkOpts => ({ only: [id], reserved: true });
  let n = 0;
  for (const item of overdue) {
    if (limited.every((ws) => gate(ws))) break;
    const started: { workstationId: string }[] =
      item.kind === 'ba_task'
        ? await baTaskPass(ctx, skipAgent, gate, endpoints, opts(item.id))
        : item.kind === 'question'
          ? await questionPass(ctx, skipAgent, gate, endpoints, opts(item.id))
          : await devopsPass(ctx, skipAgent, gateDevops, opts(item.id));
    for (const s of started) {
      reservedOn.add(s.workstationId);
      lastReserved.add(s.workstationId);
    }
    counted(started);
    n += started.length;
  }
  return n;
}
