import {
  type DevopsFollowFacts,
  type DevopsRequestStatus,
  REPAIR_DECISIONS,
  RepairRunPayloadSchema,
  streamId,
} from '@aom/shared';
import { enqueueWake } from '../ceo/wakes.ts';
import type { Ctx } from '../context.ts';
import { one, type Queryable, type Row } from '../db/sql.ts';
import { withAppendTx } from '../db/tx.ts';
import { orgScope, SYSTEM_ACTOR } from './common.ts';
import { threadMessage } from './devops.ts';

/** Is the runner of this workstation connected now? (`ctx.services.runners`; injected so tests need no gateway.) */
export type RunnerConnected = (workstationId: string) => boolean;

const asDate = (v: unknown): Date | null => (v ? new Date(v as string | Date) : null);
const latest = (...ds: Array<Date | null>): Date =>
  new Date(Math.max(...ds.filter((d): d is Date => !!d).map((d) => d.getTime())));

/**
 * What the server measures about one DevOps request (owner's Card 71): progress, DevOps availability and the failure
 * streak, from the database and the runner connection only, never from card, ticket, mail or agent text. One function
 * for the operator's follow detector, Ada's `repair` action and her snapshot, so the three never disagree.
 */
export async function devopsFollowFacts(
  db: Queryable,
  req: Row,
  connected: RunnerConnected,
  now: Date,
): Promise<DevopsFollowFacts> {
  const m = await one(
    db,
    `SELECT
       (SELECT max(t.created_at) FROM thread_messages t WHERE t.thread_id = $1) AS last_message,
       (SELECT max(s.started_at) FROM shifts s WHERE s.id = $2) AS shift_started,
       (SELECT max((x->>'at')::timestamptz) FROM shifts s, jsonb_array_elements(s.progress_tail) x
         WHERE s.id = $2 AND x ? 'at') AS shift_output,
       EXISTS (SELECT 1 FROM agents a WHERE a.workstation_id = $3 AND a.org_id = $4 AND a.is_devops
                 AND a.status = 'active' AND a.paused_at IS NULL) AS devops_available,
       (SELECT count(*)::int FROM devops_requests f
         WHERE f.org_id = $4 AND f.status = 'failed' AND f.updated_at > $6::timestamptz - interval '24 hours'
           AND (f.id = $5::uuid OR f.job_ref = $5::uuid
                OR ($7::text IS NOT NULL AND f.problem_key = $7::text))) AS failed_24h`,
    [
      req.thread_id ?? null,
      req.shift_id ?? null,
      req.workstation_id,
      req.org_id,
      String(req.job_ref ?? req.id),
      now,
      req.problem_key ?? null,
    ],
  );
  const status = String(req.status) as DevopsRequestStatus;
  const ctxt = (req.context ?? {}) as { runtimeRefusal?: unknown };
  return {
    status,
    lastProgressAt: latest(
      asDate(req.updated_at),
      asDate(req.created_at),
      asDate(m?.last_message),
      asDate(m?.shift_started),
      asDate(m?.shift_output),
    ),
    createdAt: asDate(req.created_at) ?? now,
    endedAt:
      status === 'done' || status === 'failed' || status === 'cancelled' ? asDate(req.updated_at) : null,
    runnerConnected: connected(String(req.workstation_id)),
    devopsAvailable: m?.devops_available === true,
    failedAttempts24h: Number(m?.failed_24h ?? 0),
    runtimeRefusal: status === 'failed' && ctxt.runtimeRefusal !== undefined && ctxt.runtimeRefusal !== null,
    waitingForApproval: status === 'needs_approval',
  };
}

/**
 * The condition the request was filed for has cleared: the card no longer waits on it (not parked on it, not blocked).
 * A request with no card has no card condition: done is enough.
 */
export async function followConditionCleared(db: Queryable, req: Row): Promise<boolean> {
  if (!req.card_id) return true;
  const c = await one(db, `SELECT parked_request_id, status FROM cards WHERE id=$1`, [req.card_id]);
  if (!c) return true;
  return c.parked_request_id !== req.id && c.status !== 'blocked';
}

/** The latest repair of Ada's on a request that has a result (from `devops_requests.ada_repairs`), or undefined. */
export function lastFinishedRepair(
  list: unknown,
): { ref: string; action: string; decision: string; report: string } | undefined {
  if (!Array.isArray(list)) return undefined;
  for (let i = list.length - 1; i >= 0; i--) {
    const x = list[i] as Record<string, unknown> | null;
    if (x?.decision)
      return {
        ref: String(x.ref),
        action: String(x.action),
        decision: String(x.decision),
        report: String(x.report ?? '').slice(0, 500),
      };
  }
  return undefined;
}

/**
 * What Ada does with her request once her own repair on it has a result: close it with its outcome on the card. An open
 * request whose repair is done closes as not_fixed (DevOps did not fix it; her repair did) or not_needed; a refused or
 * failed repair leaves her to retry, file a new request or escalate, and still close this one.
 */
export function adaCloseHint(requestId: string, status: string, decision: string): string {
  const close = (outcomes: string) =>
    `\`aom ceo act devops-close --request ${requestId} --outcome ${outcomes} --note "<what happened>"\``;
  if (decision === 'done' || decision === 'nothing_to_do')
    return status === 'done'
      ? `Your repair ended ${decision.replaceAll('_', ' ')}. Close the request: ${close('fixed|not_fixed')}.`
      : `Your repair ended ${decision.replaceAll('_', ' ')} and the request is still ${status}. Close it: ${close('not_fixed|not_needed')} (an open request is cancelled first), or ${close('superseded --by <new request>')}.`;
  return `Your repair ended ${decision.replaceAll('_', ' ')}. Retry, file a new request or escalate to the owner, and close this request: ${close('not_fixed|not_needed|superseded')}.`;
}

/**
 * The workstation answered Ada's `repair.run` (owner's Card 71): record the result on the request (or card) stream, put a
 * line on the request thread and wake Ada with it (urgent when it was refused or failed). Never retried: at most once.
 */
export async function applyAdaRepairResult(
  ctx: Ctx,
  payload: unknown,
  ok: boolean,
  result: unknown,
  error: string | undefined,
): Promise<void> {
  const p = RepairRunPayloadSchema.safeParse(payload);
  if (!p.success) return;
  const { repairRef, requestId, orgId } = p.data;
  const ceo = await one(ctx.pool, `SELECT 1 FROM ceo_settings WHERE agent_id=$1 AND org_id=$2`, [
    p.data.by.agentId,
    orgId,
  ]);
  if (!ceo) return;
  const r = (ok && result && typeof result === 'object' ? result : {}) as {
    id?: string;
    decision?: string;
    report?: string;
  };
  const decision = (REPAIR_DECISIONS as readonly string[]).includes(String(r.decision))
    ? (r.decision as (typeof REPAIR_DECISIONS)[number])
    : 'failed';
  const report = String(r.report ?? error ?? 'The workstation did not answer the repair.').slice(0, 4000);
  const card = await one(ctx.pool, `SELECT id FROM cards WHERE org_id=$1 AND ref=$2`, [
    orgId,
    p.data.card.ref,
  ]);
  if (!card) return;
  const cardId = String(card.id);
  const req = requestId
    ? await one(ctx.pool, `SELECT * FROM devops_requests WHERE id=$1`, [requestId])
    : undefined;
  const now = ctx.clock.now();
  await withAppendTx(ctx.pool, async (tx) => {
    await ctx.store.append(
      [
        {
          streamId: requestId ? streamId.thread(requestId) : streamId.card(cardId),
          event: {
            type: 'CeoRepairFinished',
            payload: {
              repairRef,
              ...(requestId ? { requestId } : {}),
              cardId,
              ...(r.id ? { repairId: String(r.id).slice(0, 80) } : {}),
              decision,
              report,
            },
          },
          actor: SYSTEM_ACTOR,
          scope: orgScope(orgId),
        },
        ...(req
          ? [
              threadMessage(
                req.thread_id,
                orgId,
                { kind: 'system' },
                'system',
                `${p.data.by.name}'s repair ${p.data.action}: ${decision.replaceAll('_', ' ')}. ${report}`.slice(
                  0,
                  2000,
                ),
              ),
            ]
          : []),
      ],
      { tx },
    );
    await enqueueWake(
      tx,
      orgId,
      {
        reason: 'repair_result',
        urgency: decision === 'done' || decision === 'nothing_to_do' ? 'normal' : 'urgent',
        subjectKind: requestId ? 'devops' : 'card',
        subjectId: requestId ?? cardId,
        subjectLabel: `repair ${p.data.action}: ${decision}`,
        detail: {
          repairRef,
          action: p.data.action,
          decision,
          report,
          ground: p.data.ground,
          cardRef: p.data.card.ref,
          ...(req && !req.ada_closed_at
            ? { request: requestId, next: adaCloseHint(String(requestId), String(req.status), decision) }
            : {}),
        },
        dedupe: { key: `repair:${repairRef}:result`, state: decision },
        untrusted: true,
      },
      now,
    );
  });
}

/** The runner connection test of the server's gateway. */
export const runnerConnectedIn =
  (runners: { get(id: string): { reconciled?: boolean } | undefined }): RunnerConnected =>
  (ws) =>
    !!runners.get(ws);

/**
 * At Hands-off: the card no longer waits on the conflict request (not parked on it, or the card is gone). Unlike
 * {@link followConditionCleared} a later block of the card does not count: it has nothing to do with this request.
 */
export async function conflictConditionCleared(db: Queryable, req: Row): Promise<boolean> {
  if (!req.card_id) return true;
  const c = await one(db, `SELECT parked_request_id FROM cards WHERE id=$1`, [req.card_id]);
  return !c || c.parked_request_id !== req.id;
}

/** The runner applied the conflict resolution (`context.conflictMove.status`): its measurement, never the text. */
export const conflictAttemptApplied = (req: Row): boolean =>
  (req.context as { conflictMove?: { status?: unknown } } | null)?.conflictMove?.status === 'applied';
