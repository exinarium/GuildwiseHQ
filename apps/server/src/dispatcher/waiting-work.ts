import { BATCH_MAX_IN_FLIGHT, UNLIMITED_SHIFTS } from '@aom/shared';
import type { Ctx } from '../context.ts';
import { rows } from '../db/sql.ts';
import { dispatchShiftLimit, takesSlotSql } from '../runner-gateway/shift-limit.ts';
import { baTaskPass } from './ba-tasks.ts';
import { ONLINE_WINDOW_MS } from './candidates.ts';
import { BEHIND_LOCAL_HOLD_SQL, devopsPass } from './devops.ts';
import type { EndpointGate } from './endpoint-load.ts';
import { projectHeldSql, projectPausedSql } from './project-hold.ts';
import { questionPass } from './questions.ts';

/**
 * A BA task, a question routed to an agent or a DevOps request that has waited this long is overdue: it gets the next
 * free shift of a workstation at its limit before a new card does (one reserved shift per workstation at a time).
 */
export const WAITING_WORK_PRIORITY_MS = 2 * 60_000;

/** How many overdue items one page holds; the pass reads further pages while a limited workstation can still reserve. */
const OVERDUE_PAGE = 30;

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
  /** Batch intake work: it queues behind every other overdue item (as in `baTaskPass`). */
  late: boolean;
}

/**
 * Overdue waiting work of all three kinds, oldest first (one order across the kinds), batch intake tasks after the rest.
 * The wait clocks are the ones the passes already use: a BA task's `updated_at` (set when it is queued or requeued), a
 * question's `updated_at` (when it was routed), a DevOps request's `created_at`.
 *
 * The cheap eligibility rules of the passes are applied here, so work that no pass would start now (a paused or
 * budget-held project, an organization that is not active, a batch at its in-flight limit, a question carried by a
 * consultation, a question or DevOps request for a workstation that is offline or has no limit, a parked or held-back
 * DevOps request) never fills the page ahead of work that can run. Each pass still applies all its rules to the item.
 * Read page by page (`after`: the last item of the previous page).
 */
export async function overdueWaitingWork(
  ctx: Ctx,
  now: Date,
  limited: readonly string[],
  after: OverdueItem | null = null,
  pageSize = OVERDUE_PAGE,
): Promise<OverdueItem[]> {
  const cutoff = new Date(now.getTime() - WAITING_WORK_PRIORITY_MS);
  const onlineSince = new Date(now.getTime() - ONLINE_WINDOW_MS);
  const list = await rows<{ kind: WaitingWorkKind; id: string; since: Date; late: boolean }>(
    ctx.pool,
    `SELECT * FROM (
       SELECT 'ba_task' AS kind, t.id, t.updated_at AS since, (t.kind = 'batch_intake') AS late
         FROM ba_tasks t JOIN projects p ON p.id = t.project_id AND p.status = 'active'
         JOIN organizations o ON o.id = p.org_id AND o.status IN ('trial','active')
        WHERE t.status = 'queued' AND t.updated_at <= $1 AND NOT ${projectHeldSql('p', '$2')}
          AND (t.batch_id IS NULL OR (SELECT count(*) FROM ba_tasks b WHERE b.batch_id = t.batch_id AND b.status = 'running')
                                     < ${BATCH_MAX_IN_FLIGHT})
       UNION ALL
       SELECT 'question', d.id, d.updated_at, false
         FROM desk_items d JOIN agents a ON a.id = d.routed_agent_id AND a.status = 'active'
         JOIN workstations ws ON ws.id = a.workstation_id AND ws.status = 'active' AND ws.connected AND ws.last_seen_at > $3
         JOIN organizations o ON o.id = d.org_id AND o.status IN ('trial','active')
        WHERE d.status = 'open' AND d.routed_to = 'agent' AND d.updated_at <= $1 AND ws.id = ANY($4::uuid[])
          AND NOT EXISTS (SELECT 1 FROM shifts s WHERE s.desk_item_id = d.id AND s.status <> 'ended')
          AND NOT EXISTS (SELECT 1 FROM consultations c WHERE c.desk_item_id = d.id AND c.status <> 'ended')
          AND NOT EXISTS (SELECT 1 FROM projects dp WHERE dp.id = d.project_id AND ${projectPausedSql('dp')})
       UNION ALL
       SELECT 'devops', r.id, r.created_at, false
         FROM devops_requests r JOIN agents a ON a.id = r.devops_agent_id AND a.status = 'active'
         JOIN workstations w ON w.id = r.workstation_id AND w.status = 'active' AND w.connected AND w.last_seen_at > $3
         JOIN organizations o ON o.id = r.org_id AND o.status IN ('trial','active')
        WHERE r.status = 'queued' AND r.created_at <= $1 AND w.id = ANY($4::uuid[]) AND ${BEHIND_LOCAL_HOLD_SQL} IS NULL
          AND NOT EXISTS (SELECT 1 FROM devops_parks pk
                           WHERE pk.resumed_at IS NULL AND pk.workstation_id = r.workstation_id AND pk.org_id = r.org_id
                             AND pk.agent_id = r.devops_agent_id AND pk.next_probe_at > $2)
          AND NOT EXISTS (SELECT 1 FROM projects rp
                           WHERE ${projectPausedSql('rp')}
                             AND rp.id = COALESCE((SELECT rc.project_id FROM cards rc WHERE rc.id = r.card_id),
                                                  (r.context->>'projectId')::uuid))
     ) w
     WHERE $5::boolean IS NULL OR (late, since, kind, id) > ($5::boolean, $6::timestamptz, $7::text, $8::uuid)
     ORDER BY late, since, kind, id LIMIT ${pageSize}`,
    [
      cutoff,
      now,
      onlineSince,
      limited,
      after?.late ?? null,
      after?.since ?? null,
      after?.kind ?? null,
      after?.id ?? null,
    ],
  );
  return list.map((r) => ({ kind: r.kind, id: r.id, since: new Date(r.since), late: r.late === true }));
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
  const now = ctx.clock.now();
  let page = await overdueWaitingWork(ctx, now, limited);
  if (page.length === 0) return 0;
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
  const allClosed = (): boolean => limited.every((ws) => gate(ws));
  let n = 0;
  // Page through the overdue work while some limited workstation can still take a reserved shift: items a pass does
  // not start (its BA is elsewhere, a rule the query cannot see) never hide servable work behind them.
  while (page.length > 0 && !allClosed()) {
    for (const item of page) {
      if (allClosed()) break;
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
    if (page.length < OVERDUE_PAGE) break;
    page = await overdueWaitingWork(ctx, now, limited, page[page.length - 1] ?? null);
  }
  return n;
}
