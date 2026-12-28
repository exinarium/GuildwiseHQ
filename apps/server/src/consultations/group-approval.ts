import { randomUUID } from 'node:crypto';
import {
  CONSULT_CHAIN,
  type ConsultationPart,
  GROUP_NOT_APPROVED,
  type GroupApprovalStatus,
  type GroupFallbackWhy,
} from '@aom/shared';
import { ceoActive, ceoReachable } from '../ceo/state.ts';
import { agentActor, SYSTEM_ACTOR } from '../commands/common.ts';
import {
  consultAllowanceProblem,
  endConsultation,
  ev,
  isOpenRefused,
  lockRow,
  openConsultation,
} from '../commands/consultations.ts';
import type { Ctx } from '../context.ts';
import { one, type Queryable, type Row, rows } from '../db/sql.ts';
import { type Tx, withAppendTx } from '../db/tx.ts';
import { HttpError } from '../errors.ts';
import { ceoName } from '../push/ceo-name.ts';

/**
 * The approval of a group an agent asked for (docs/investigations/GWP-644-*.md 4.5). Approval only gates dispatch: the
 * group itself runs on the GWP-615 group code. Every decision (Ada's approve or refuse, the fallback) goes through
 * `decideGroup` under the consultation's row lock, so only the first one counts; a later approve or refuse is logged and
 * changes nothing. Nothing here waits for the owner or raises a Desk item, and approval grants no right, budget or
 * permission.
 */

export type GroupDecision =
  | { kind: 'approve'; by: string }
  | { kind: 'refuse'; by: string; reason: string }
  | { kind: 'fallback'; why: GroupFallbackWhy };

export type GroupDecisionResult =
  | { applied: true; status: GroupApprovalStatus; fallbackId?: string | null; refused?: string }
  | { applied: false; decidedAs: GroupApprovalStatus | 'not_a_group'; problem?: string };

/** Ada is there to decide: active and reachable now (the same rule as routing to her). */
export async function adaCanDecide(ctx: Ctx, db: Queryable, orgId: string): Promise<boolean> {
  const ceo = await ceoActive(db, orgId);
  if (!ceo?.agentId) return false;
  return (await ceoReachable(db, orgId, ctx.clock.now())).ok;
}

/** The participants of a consultation in turn order (an agent group: the colleagues named, then the asker). */
const participantsOf = async (db: Queryable, id: string): Promise<string[]> =>
  (
    await rows(db, 'SELECT agent_id FROM consultation_answerers WHERE consultation_id=$1 ORDER BY position', [
      id,
    ])
  ).map((r) => r.agent_id as string);

const nameOf = async (db: Queryable, id: string): Promise<string> =>
  ((await one(db, 'SELECT name FROM agents WHERE id=$1', [id]))?.name as string | undefined) ??
  'the colleague';

/** Applies one decision to a pending group, once. Runs in the caller's transaction. */
export async function decideGroup(
  ctx: Ctx,
  tx: Tx,
  id: string,
  d: GroupDecision,
): Promise<GroupDecisionResult> {
  const c = await lockRow(tx, id);
  if (!c.approval_status) return { applied: false, decidedAs: 'not_a_group' };
  const at = ctx.clock.now().toISOString();
  if (c.approval_status !== 'pending') {
    const decidedAs = c.approval_status as Exclude<GroupApprovalStatus, 'pending'>;
    // A late approve or refuse is kept on the consultation; the sweep's fallback of a decided group writes nothing.
    if (d.kind !== 'fallback')
      await ctx.store.append(
        [
          ev(
            c as never,
            'ConsultationGroupDecisionIgnored',
            { consultationId: id, by: d.by, attempted: d.kind, decidedAs, at },
            agentActor(d.by),
          ),
        ],
        { tx },
      );
    return { applied: false, decidedAs };
  }
  if (c.status === 'ended')
    return { applied: false, decidedAs: 'pending', problem: 'the consultation already ended' };
  if (d.kind === 'approve') return approve(ctx, tx, c, d.by, at);
  if (d.kind === 'refuse') {
    await ctx.store.append(
      [
        ev(
          c as never,
          'ConsultationGroupRefused',
          { consultationId: id, by: d.by, reason: d.reason.slice(0, 2000), at },
          agentActor(d.by),
        ),
      ],
      { tx },
    );
    await endConsultation(
      ctx,
      tx,
      id,
      'no_answer',
      'group_refused',
      `${await ceoName(tx, c.org_id as string)} refused the group: ${d.reason}`,
    );
    return { applied: true, status: 'refused' };
  }
  return fallBack(ctx, tx, c, d.why, at);
}

/** Approval lifts no limit: every participant must still be allowed to be consulted about the subject. */
async function approve(ctx: Ctx, tx: Tx, c: Row, by: string, at: string): Promise<GroupDecisionResult> {
  const participants = await participantsOf(tx, c.id as string);
  const inactive = await one(
    tx,
    `SELECT name FROM agents WHERE id = ANY($1::uuid[]) AND status <> 'active' LIMIT 1`,
    [participants],
  );
  if (inactive) return { applied: false, decidedAs: 'pending', problem: `${inactive.name} is not active` };
  const problem = await consultAllowanceProblem(tx, c.org_id as string, participants, c.project_id);
  if (problem) return { applied: false, decidedAs: 'pending', problem };
  // The group's time window starts with the approval: the wait for Ada does not use it up.
  const window = new Date(c.deadline_at).getTime() - new Date(c.opened_at).getTime();
  const deadlineAt = new Date(ctx.clock.now().getTime() + Math.max(60_000, window)).toISOString();
  await ctx.store.append(
    [
      ev(
        c as never,
        'ConsultationGroupApproved',
        { consultationId: c.id, by, deadlineAt, at },
        agentActor(by),
      ),
    ],
    { tx },
  );
  return { applied: true, status: 'approved' };
}

/**
 * The group was not approved: it ends (`group_not_approved`) and the first colleague named is asked alone, with the same
 * question and subject, through the same open as `--with` given once (all of its checks run again). When that open is
 * refused no other colleague is tried; the refusal is kept on the group.
 */
async function fallBack(
  ctx: Ctx,
  tx: Tx,
  c: Row,
  why: GroupFallbackWhy,
  at: string,
): Promise<GroupDecisionResult> {
  const id = c.id as string;
  const first = (await participantsOf(tx, id)).find((a) => a !== c.asker_agent_id);
  if (!first) return { applied: false, decidedAs: 'pending', problem: 'the group names no colleague' };
  const firstName = await nameOf(tx, first);
  const ceo = await ceoName(tx, c.org_id as string);
  const whyText =
    why === 'no_ada'
      ? `no active ${ceo}`
      : `${ceo} did not decide within ${CONSULT_CHAIN.groupApprovalMinutes} minutes`;
  // End the group first: it no longer counts against the organization's open limit.
  await endConsultation(
    ctx,
    tx,
    id,
    'no_answer',
    'group_not_approved',
    `Group not approved (${whyText}): ${firstName} is asked alone instead.`,
  );
  const q = await one(
    tx,
    `SELECT parts FROM consultation_turns WHERE consultation_id=$1 AND kind='question' ORDER BY event_seq LIMIT 1`,
    [id],
  );
  let fallbackId: string | null = null;
  let refused: string | undefined;
  try {
    const r = await openConsultation(ctx, tx, {
      consultationId: randomUUID(),
      orgId: c.org_id as string,
      askerKind: 'agent',
      askerAgentId: c.asker_agent_id as string,
      ...(c.asker_shift_id ? { askerShiftId: c.asker_shift_id as string } : {}),
      answererAgentIds: [first],
      question: (q?.parts ?? []) as ConsultationPart[],
      ...(c.project_id ? { projectId: c.project_id as string } : {}),
      ...(c.card_id ? { cardId: c.card_id as string } : {}),
      ...(c.branch ? { branch: c.branch as string } : {}),
      ...(c.subject_file ? { file: c.subject_file as string } : {}),
      ...(c.asker_card_id ? { askerCardId: c.asker_card_id as string } : {}),
      routing: [{ code: 'named', text: `${firstName} was named first by the asker` }],
      fallbackOf: id,
    });
    if (isOpenRefused(r)) refused = r.detail;
    else fallbackId = r.consultationId;
  } catch (err) {
    if (!(err instanceof HttpError)) throw err;
    refused = err.message;
  }
  await ctx.store.append(
    [
      ev(
        c as never,
        'ConsultationGroupFellBack',
        {
          consultationId: id,
          reason: GROUP_NOT_APPROVED,
          why,
          firstColleagueId: first,
          fallbackConsultationId: fallbackId,
          ...(refused ? { refused: refused.slice(0, 2000) } : {}),
          at,
        },
        SYSTEM_ACTOR,
      ),
    ],
    { tx },
  );
  return { applied: true, status: 'fallback', fallbackId, ...(refused ? { refused } : {}) };
}

/**
 * Pending groups whose approval time ran out, or whose org has no Ada to decide any more, fall back to their first
 * colleague. Runs in the dispatcher tick from `consultChainPass`; each group in its own transaction.
 */
export async function groupApprovalSweep(ctx: Ctx): Promise<string[]> {
  const now = ctx.clock.now();
  const pending = await rows(
    ctx.pool,
    `SELECT id, org_id, approval_deadline_at FROM consultations
      WHERE approval_status='pending' AND status <> 'ended'
      ORDER BY approval_deadline_at, id LIMIT 200`,
  );
  const noAda = new Map<string, boolean>();
  const fell: string[] = [];
  for (const p of pending) {
    const due = new Date(p.approval_deadline_at) <= now;
    if (!due) {
      const org = p.org_id as string;
      if (!noAda.has(org)) noAda.set(org, !(await ceoActive(ctx.pool, org)));
      if (!noAda.get(org)) continue;
    }
    const r = await withAppendTx(ctx.pool, (tx) =>
      decideGroup(ctx, tx, p.id as string, { kind: 'fallback', why: due ? 'timeout' : 'no_ada' }),
    );
    if (r.applied) fell.push(p.id as string);
  }
  return fell;
}
