import { randomUUID } from 'node:crypto';
import {
  CONSULT_CHAIN,
  CONSULT_CHAIN_CAPABILITY,
  CONSULT_READ_ONLY_RUNTIMES,
  type ConsultationEndReason,
  type ConsultationOutcome,
  optionId,
  type RoutingReason,
  splitUntrustedParts,
  streamId,
} from '@aom/shared';
import { ceoActive, ceoReachable } from '../ceo/state.ts';
import { changeCardOrderIn, currentPrerequisites, lockCard } from '../commands/card-order.ts';
import { orgScope, projectScope, SYSTEM_ACTOR } from '../commands/common.ts';
import { endConsultation, isOpenRefused, openConsultation } from '../commands/consultations.ts';
import { answerQuestionEvents, escalateEvents } from '../commands/escalation.ts';
import type { Ctx } from '../context.ts';
import { one, type Queryable, type Row, rows } from '../db/sql.ts';
import { type Tx, withAppendTx } from '../db/tx.ts';
import { HttpError } from '../errors.ts';
import { ceoName } from '../push/ceo-name.ts';
import { groupApprovalSweep } from './group-approval.ts';
import { shareConsultationOutcomeIn } from './share.ts';

/**
 * The escalation chain colleague → Ada → owner after a consultation ends (docs/investigations/GWP-615-*.md 4.4, 4.7).
 * Runs inside `endConsultation`'s transaction. A plain advice consultation is left alone (GWP-614's behaviour).
 */

const scopeOf = (c: Row) => (c.project_id ? projectScope(c.org_id, c.project_id) : orgScope(c.org_id));

export async function afterConsultationEnded(
  ctx: Ctx,
  tx: Tx,
  id: string,
  end: {
    outcome: ConsultationOutcome;
    reason: ConsultationEndReason;
    detail?: string | undefined;
    shared?: boolean;
  },
): Promise<void> {
  const c = await one(tx, 'SELECT * FROM consultations WHERE id=$1', [id]);
  if (!c) return;
  // GWP-644: a group Ada refused, or one that fell back to its first colleague, is not "nobody could answer": nothing
  // goes on to Ada or the owner (the fallback consultation takes the chain like any other).
  if (end.reason === 'group_refused' || end.reason === 'group_not_approved') return;
  if (c.kind === 'question' && c.desk_item_id) await carryQuestion(ctx, tx, c, end);
  else if (c.kind === 'order' && end.outcome === 'decision') {
    await applyAgreedOrder(ctx, tx, c);
    // An agreed file order is always recorded in the ledger (it touches one project).
    await shareConsultationOutcomeIn(ctx, tx, id, SYSTEM_ACTOR, 'end');
    return;
  } else if (end.outcome === 'no_answer' && end.reason !== 'asker_ended' && adviceForAda(c))
    await askAdaAfterNoAnswer(ctx, tx, c, end);
  // Flagged shared by the one who ended it: the outcome goes to the ledger (never a no-answer).
  if (end.shared && end.outcome !== 'no_answer')
    await shareConsultationOutcomeIn(ctx, tx, id, SYSTEM_ACTOR, 'end');
}

/** An agent's own consultation (advice or a group it opened, not a nested one): Ada is the next step on no answer. */
const adviceForAda = (c: Row): boolean =>
  c.asker_kind === 'agent' &&
  !c.parent_id &&
  (c.kind === 'advice' || c.kind === 'group' || c.kind === 'order');

/**
 * No colleague could answer an agent's consultation (4.4 B.2): Ada gets a non-blocking question, when she is active and
 * reachable. She answers it or passes it to the owner; that is the only way an advice consultation reaches the owner.
 * Without Ada nothing is raised (the consultation stays ended with no answer).
 */
async function askAdaAfterNoAnswer(
  ctx: Ctx,
  tx: Tx,
  c: Row,
  end: { reason: ConsultationEndReason; detail?: string | undefined },
): Promise<void> {
  const ceo = await ceoActive(tx, c.org_id as string);
  if (!ceo?.agentId || ceo.agentId === c.asker_agent_id) return;
  if (!(await ceoReachable(tx, c.org_id as string, ctx.clock.now())).ok) return;
  const asker = await one(tx, 'SELECT id, name, role_key FROM agents WHERE id=$1', [c.asker_agent_id]);
  if (!asker) return;
  const first = await one(
    tx,
    `SELECT parts FROM consultation_turns WHERE consultation_id=$1 AND role='asker' ORDER BY event_seq LIMIT 1`,
    [c.id],
  );
  const parts = ((first?.parts ?? []) as Array<{ text: string }>).map((p) => p.text).join('\n');
  const why = end.detail ?? end.reason.replace(/_/g, ' ');
  const deskItemId = randomUUID();
  const cardId = (c.asker_card_id ?? c.card_id ?? null) as string | null;
  await ctx.store.append(
    [
      {
        streamId: streamId.desk(deskItemId),
        event: {
          type: 'QuestionRaised',
          payload: {
            deskItemId,
            ...(cardId ? { cardId, affectedCardIds: [cardId] } : {}),
            ...(c.project_id ? { projectId: c.project_id } : {}),
            askedBy: { kind: 'agent', agentId: asker.id, role: asker.role_key ?? null },
            doing: `asked colleagues in consultation ${c.id}; no one could answer (${why})`,
            question: parts.trim().slice(0, 4000) || 'A consultation ended with no answer.',
            options: [
              { id: optionId(0), label: 'Answer it' },
              { id: optionId(1), label: 'Pass it to the owner' },
            ],
            recommendation: optionId(0),
            recommendationReason: `No colleague could answer; ${await ceoName(tx, c.org_id as string)} answers before the owner is asked.`,
            blocking: false,
            routedTo: 'agent',
            routedAgentId: ceo.agentId,
            chainLevel: 'ceo',
            data: { consultationId: c.id, routeReason: 'colleague_no_answer' },
          },
        } as never,
        actor: SYSTEM_ACTOR,
        scope: scopeOf(c),
      },
      {
        streamId: streamId.consultation(c.id),
        event: {
          type: 'ConsultationEscalated',
          payload: { consultationId: c.id, toStep: 'ada', deskItemId, at: ctx.clock.now().toISOString() },
        } as never,
        actor: SYSTEM_ACTOR,
        scope: scopeOf(c),
      },
    ],
    { tx },
  );
}

/**
 * The time limit of the colleague step (4.4): a colleague step nobody took up within `colleagueStartMinutes` ends with
 * no answer ("not started in time"), so the question goes on to Ada, then the owner. Runs in the dispatcher tick next
 * to `consultationPass`. Returns the ids of the consultations it ended.
 */
export async function consultChainPass(ctx: Ctx): Promise<string[]> {
  // GWP-644: a group an agent asked for that Ada did not decide in time (or that has no Ada) falls back.
  await groupApprovalSweep(ctx);
  const cutoff = new Date(ctx.clock.now().getTime() - CONSULT_CHAIN.colleagueStartMinutes * 60_000);
  const due = await rows(
    ctx.pool,
    `SELECT id FROM consultations
      WHERE kind='question' AND status='open' AND rounds_used = 0 AND current_shift_id IS NULL AND opened_at <= $1
      ORDER BY opened_at, id`,
    [cutoff],
  );
  const ended: string[] = [];
  for (const d of due)
    await withAppendTx(ctx.pool, async (tx) => {
      const c = await one(
        tx,
        `SELECT id FROM consultations WHERE id=$1 AND status='open' AND rounds_used = 0 AND current_shift_id IS NULL
          FOR UPDATE`,
        [d.id],
      );
      if (!c) return;
      const r = await endConsultation(
        ctx,
        tx,
        c.id as string,
        'no_answer',
        'no_answer',
        `not started within ${CONSULT_CHAIN.colleagueStartMinutes} minutes`,
      );
      if (r.ended) ended.push(c.id as string);
    });
  return ended;
}

/**
 * Whether the colleague can take a question as a read-only consultation: its runtime runs consult shifts read-only and
 * its runner knows the consultation chain (`consult-chain:1`). Otherwise the question keeps today's question shift.
 */
export async function canConsult(db: Queryable, agentId: string): Promise<boolean> {
  const a = await one(
    db,
    `SELECT a.runtime, wc.capabilities FROM agents a
       LEFT JOIN workstation_capabilities wc ON wc.workstation_id = a.workstation_id
      WHERE a.id=$1`,
    [agentId],
  );
  if (!a || !CONSULT_READ_ONLY_RUNTIMES.has(a.runtime as string)) return false;
  return ((a.capabilities ?? []) as string[]).includes(CONSULT_CHAIN_CAPABILITY);
}

/**
 * The colleague step of a card question (4.4 A): a one-round consultation linked to the desk item, so the question
 * shift is not needed. Returns the consultation id, or null when it cannot be one (the item keeps its question shift).
 * Called in the transaction that appended the item's `QuestionRaised` / `QuestionEscalated`.
 */
export async function startColleagueStep(
  ctx: Ctx,
  tx: Tx,
  input: {
    orgId: string;
    projectId: string | null;
    cardId: string | null;
    deskItemId: string;
    askerAgentId: string;
    colleagueAgentId: string;
    question: string;
    options?: string[];
    routing?: RoutingReason | null;
  },
): Promise<string | null> {
  if (input.colleagueAgentId === input.askerAgentId) return null;
  if (!(await canConsult(tx, input.colleagueAgentId))) return null;
  const options = input.options?.length ? `\n\nOptions: ${input.options.join(' / ')}` : '';
  try {
    const r = await openConsultation(ctx, tx, {
      orgId: input.orgId,
      askerKind: 'agent',
      askerAgentId: input.askerAgentId,
      answererAgentIds: [input.colleagueAgentId],
      question: splitUntrustedParts(`${input.question}${options}`, 'Question'),
      ...(input.projectId ? { projectId: input.projectId } : {}),
      ...(input.cardId ? { cardId: input.cardId, askerCardId: input.cardId } : {}),
      kind: 'question',
      deskItemId: input.deskItemId,
      rounds: 1,
      minutes: CONSULT_CHAIN.colleagueMinutes,
      routing: [input.routing ?? null],
    });
    return isOpenRefused(r) ? null : r.consultationId;
  } catch (err) {
    // A check refused it before writing (visibility, inactive agent): today's question shift carries the step.
    if (err instanceof HttpError) return null;
    throw err;
  }
}

/** The colleague step of a card question ended: an answer answers the item; anything else sends it up the chain. */
async function carryQuestion(
  ctx: Ctx,
  tx: Tx,
  c: Row,
  end: { outcome: ConsultationOutcome; reason: ConsultationEndReason; detail?: string | undefined },
): Promise<void> {
  const item = await one(tx, 'SELECT * FROM desk_items WHERE id=$1 FOR UPDATE', [c.desk_item_id]);
  if (!item || item.status !== 'open') return;
  const answerer = await one(
    tx,
    `SELECT a.* FROM consultation_answerers ca JOIN agents a ON a.id = ca.agent_id
      WHERE ca.consultation_id=$1 ORDER BY ca.position LIMIT 1`,
    [c.id],
  );
  if (end.outcome !== 'no_answer' && answerer) {
    const last = await one(
      tx,
      `SELECT parts FROM consultation_turns WHERE consultation_id=$1 AND role='answerer'
        ORDER BY event_seq DESC LIMIT 1`,
      [c.id],
    );
    const text = ((last?.parts ?? []) as Array<{ text: string }>)
      .map((p) => p.text)
      .join('\n')
      .trim();
    if (text) {
      await ctx.store.append(await answerQuestionEvents(tx, item, answerer, { text }), { tx });
      return;
    }
  }
  const who = answerer ? `${answerer.name} (${answerer.role_key})` : 'The colleague';
  const why = end.detail ?? end.reason.replace(/_/g, ' ');
  const { events, route } = await escalateEvents(
    ctx,
    tx,
    item,
    null,
    `${who} could not answer in consultation ${c.id}: ${why}`,
  );
  events.push({
    streamId: streamId.consultation(c.id),
    event: {
      type: 'ConsultationEscalated',
      payload: {
        consultationId: c.id,
        toStep: route.level === 'desk' ? 'owner' : 'ada',
        deskItemId: item.id,
        at: ctx.clock.now().toISOString(),
      },
    } as never,
    actor: SYSTEM_ACTOR,
    scope: scopeOf(c),
  });
  await ctx.store.append(events, { tx });
}

/**
 * The two cards a file order may name: the asking card (`asker_card_id`) and the other card of the consultation
 * (`card_id`). Agents may only order their own two cards, never block any other card (adding other dependencies stays
 * with the architect, planner or BA). Checked at the ask, at every turn and again before the order is applied.
 */
export async function orderCardsOf(
  db: Queryable,
  c: { project_id?: unknown; asker_card_id?: unknown; card_id?: unknown },
  order: { first: string; after: string },
): Promise<{ first?: Row; then?: Row; refused?: string }> {
  if (!c.project_id) return { refused: 'a file order needs a project' };
  const cardOf = (ref: string) =>
    one(db, 'SELECT * FROM cards WHERE project_id=$1 AND upper(ref)=upper($2)', [c.project_id, ref.trim()]);
  const first = await cardOf(order.first);
  const then = await cardOf(order.after);
  const found = { ...(first ? { first } : {}), ...(then ? { then } : {}) };
  if (!first) return { ...found, refused: `no card ${order.first} in this project` };
  if (!then) return { ...found, refused: `no card ${order.after} in this project` };
  if (first.id === then.id) return { ...found, refused: 'a file order names two different cards' };
  const askerCard = typeof c.asker_card_id === 'string' ? c.asker_card_id : null;
  const otherCard = typeof c.card_id === 'string' ? c.card_id : null;
  if (!askerCard || !otherCard || askerCard === otherCard)
    return {
      ...found,
      refused:
        'a file order is between the asking card and the card it is about (ask from the card with --about-card)',
    };
  const allowed = [askerCard, otherCard];
  if (!allowed.includes(first.id as string) || !allowed.includes(then.id as string)) {
    const refs = await rows(db, 'SELECT ref FROM cards WHERE id = ANY($1::uuid[]) ORDER BY ref', [allowed]);
    return {
      ...found,
      refused: `a file order may only name the two cards of this consultation (${refs.map((r) => r.ref).join(' and ')})`,
    };
  }
  return { first, then };
}

/**
 * The order two agents agreed on becomes a dependency of the "then" card on the "first" card, through the one writer of
 * a card's prerequisites. A cycle, a closed card or another project leaves it unapplied, with the reason recorded; an
 * order that names a card outside the consultation is never applied.
 */
type NotApplied = {
  code: 'cycle' | 'closed' | 'landed' | 'already' | 'refused';
  reason: string;
  cycle?: string[];
};

/** A card that is done, cancelled or already on the working branch cannot take part in a new order. */
const closedOrLanded = (k: Row): NotApplied | null =>
  k.status === 'done' || k.status === 'cancelled'
    ? { code: 'closed', reason: `${k.ref} is ${k.status}: an order is set between open cards` }
    : k.merged_into_working_at
      ? { code: 'landed', reason: `${k.ref} has already landed on the working branch` }
      : null;

export async function applyAgreedOrder(ctx: Ctx, tx: Tx, c: Row): Promise<void> {
  const order = (c.proposal as { order?: { first: string; after: string }; by?: string } | null)?.order;
  if (!order || !c.project_id) return;
  const bound = await orderCardsOf(tx, c, order);
  const first = bound.first;
  const then = bound.then;
  const record = async (applied: boolean, why?: NotApplied) => {
    if (!first || !then) return;
    await ctx.store.append(
      [
        {
          streamId: streamId.consultation(c.id),
          event: {
            type: 'ConsultationOrderApplied',
            payload: {
              consultationId: c.id,
              firstCardId: first.id,
              thenCardId: then.id,
              applied,
              ...(why ? { reason: why.reason.slice(0, 500), code: why.code } : {}),
              ...(why?.cycle ? { cycle: why.cycle } : {}),
              at: ctx.clock.now().toISOString(),
            },
          } as never,
          actor: SYSTEM_ACTOR,
          scope: scopeOf(c),
        },
      ],
      { tx },
    );
  };
  // Recorded on the consultation; Ada is told (a question that blocks nothing) only when the cards cannot take an order.
  const notApplied = async (why: NotApplied) => {
    await record(false, why);
    if (first && then && (why.code === 'cycle' || why.code === 'closed' || why.code === 'landed'))
      await askAdaOrderNotApplied(ctx, tx, c, { first, then, order, why });
  };
  if (bound.refused) {
    // Checked again here: an order that names a card outside the consultation is never applied.
    await notApplied({ code: 'refused', reason: bound.refused });
    return;
  }
  if (!first || !then) return;
  const lastAgree = await one(
    tx,
    `SELECT t.author_agent_id, a.name FROM consultation_turns t JOIN agents a ON a.id = t.author_agent_id
      WHERE t.consultation_id=$1 AND t.role='answerer' ORDER BY t.event_seq DESC LIMIT 1`,
    [c.id],
  );
  const authorId = (lastAgree?.author_agent_id as string | undefined) ?? (c.asker_agent_id as string);
  const authorName = (lastAgree?.name as string | undefined) ?? 'an agent';
  const locked = await lockCard(tx, then.id as string);
  const firstNow = (await one(tx, 'SELECT * FROM cards WHERE id=$1', [first.id])) ?? first;
  const shut = closedOrLanded(locked) ?? closedOrLanded(firstNow);
  if (shut) {
    await notApplied(shut);
    return;
  }
  const existing = await currentPrerequisites(tx, then.id as string);
  if (existing.includes(first.id as string)) {
    await notApplied({ code: 'already', reason: `${then.ref} already waits for ${first.ref}` });
    return;
  }
  try {
    await changeCardOrderIn(ctx, tx, {
      card: locked,
      next: [...existing, first.id as string],
      author: { kind: 'agent', agentId: authorId, name: authorName },
      note: `Agreed in consultation ${c.id}: ${first.ref} goes first.`,
    });
    await record(true);
  } catch (err) {
    if (err instanceof HttpError) {
      const d = (err.details ?? {}) as { reason?: unknown; cycle?: unknown };
      const cycle = d.reason === 'cycle' && Array.isArray(d.cycle) ? (d.cycle as string[]) : undefined;
      await notApplied(
        cycle
          ? {
              code: 'cycle',
              reason: `it would make a dependency cycle: ${cycle.join(' -> ')}`,
              cycle,
            }
          : { code: 'refused', reason: err.message },
      );
      return;
    }
    throw err;
  }
}

/**
 * An agreed order could not be applied (a cycle, a closed or landed card): Ada gets a question that blocks nothing, with
 * the reason, when she is active and reachable. It is hers alone: `escalateEvents` closes it instead of passing it on,
 * so the owner is never asked. Without Ada nothing is raised; the consultation still records why.
 */
async function askAdaOrderNotApplied(
  ctx: Ctx,
  tx: Tx,
  c: Row,
  p: { first: Row; then: Row; order: { first: string; after: string }; why: NotApplied },
): Promise<void> {
  const ceo = await ceoActive(tx, c.org_id as string);
  if (!ceo?.agentId) return;
  if (!(await ceoReachable(tx, c.org_id as string, ctx.clock.now())).ok) return;
  const asker = await one(tx, 'SELECT id, role_key FROM agents WHERE id=$1', [c.asker_agent_id]);
  const { first, then, why } = p;
  const deskItemId = randomUUID();
  const cardId = (c.asker_card_id ?? c.card_id ?? null) as string | null;
  await ctx.store.append(
    [
      {
        streamId: streamId.desk(deskItemId),
        event: {
          type: 'QuestionRaised',
          payload: {
            deskItemId,
            ...(cardId ? { cardId } : {}),
            affectedCardIds: [first.id, then.id],
            ...(c.project_id ? { projectId: c.project_id } : {}),
            askedBy: asker
              ? { kind: 'agent', agentId: asker.id, role: asker.role_key ?? null }
              : { kind: 'system' },
            doing: `agreed a file order in consultation ${c.id}; it could not be applied`,
            question:
              `${first.ref} (${first.title}) and ${then.ref} (${then.title}) agreed in consultation ${c.id} that ${first.ref} goes first, then ${then.ref}. ` +
              `The order was not applied: ${why.reason}. No card order was changed. Do you want to change the order of these cards?`,
            options: [
              { id: optionId(0), label: 'Leave the order as it is' },
              { id: optionId(1), label: 'I change the order myself (aom ceo act depend-...)' },
            ],
            recommendation: optionId(0),
            recommendationReason: 'Nothing changed; the cards keep their current order.',
            blocking: false,
            routedTo: 'agent',
            routedAgentId: ceo.agentId,
            chainLevel: 'ceo',
            data: {
              consultationId: c.id,
              routeReason: 'order_not_applied',
              order: p.order,
              code: why.code,
              reason: why.reason,
              ...(why.cycle ? { cycle: why.cycle } : {}),
            },
          },
        } as never,
        actor: SYSTEM_ACTOR,
        scope: scopeOf(c),
      },
      {
        streamId: streamId.consultation(c.id),
        event: {
          type: 'ConsultationEscalated',
          payload: { consultationId: c.id, toStep: 'ada', deskItemId, at: ctx.clock.now().toISOString() },
        } as never,
        actor: SYSTEM_ACTOR,
        scope: scopeOf(c),
      },
    ],
    { tx },
  );
}
