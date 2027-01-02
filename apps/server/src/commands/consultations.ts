import { createHash, randomUUID } from 'node:crypto';
import {
  CONSULT_CHAIN,
  type ConsultationEndReason,
  type ConsultationKind,
  type ConsultationLimits,
  ConsultationLimitsSchema,
  type ConsultationOutcome,
  type ConsultationPart,
  type ConsultationRefusalRule,
  type ConsultationState,
  ConsultationStateError,
  type ConsultationStatus,
  type ConsultationStep,
  cleanUntrustedText,
  consultationBudget,
  consultationLimitsOf,
  type GroupProposal,
  type GroupStance,
  GroupStanceError,
  isBudgetRefusal,
  isOrgManager,
  mapPartText,
  ownerOnlyOfQuestion,
  type RoutingReason,
  redactSecretShapes,
  splitUntrustedParts,
  stepConsultation,
  stepGroupConsultation,
  streamId,
} from '@aom/shared';
import type { OrgAccess } from '../auth/org-context.ts';
import { afterConsultationEnded, orderCardsOf } from '../consultations/chain.ts';
import type { Ctx } from '../context.ts';
import { one, type Queryable, rows } from '../db/sql.ts';
import { type Tx, withAppendTx } from '../db/tx.ts';
import { badRequest, conflict, forbidden, HttpError, notFound } from '../errors.ts';
import { ceoName } from '../push/ceo-name.ts';
import { agentActor, orgScope, projectScope, SYSTEM_ACTOR, userActor } from './common.ts';

/**
 * Consultations: the one writer of the `Consultation*` events, and the state machine (open → running → ended or
 * awaiting the asker). Every end carries exactly one outcome; the round limit and the time limit end with no-answer and
 * a reason. A consultation is advice only: nothing here changes a card, an agent, a right or a setting.
 */

export const consultationLimits = async (db: Queryable, orgId: string) =>
  consultationLimitsOf(
    (await one(db, 'SELECT consultation_limits FROM organizations WHERE id=$1', [orgId]))
      ?.consultation_limits,
  );

const scopeOf = (orgId: string, projectId: string | null | undefined) =>
  projectId ? projectScope(orgId, projectId) : orgScope(orgId);

/** Redacts secret shapes and cleans every part; a rendered untrusted block in a text part becomes its own part. */
export const safeParts = (parts: readonly ConsultationPart[]): ConsultationPart[] =>
  mapPartText(
    parts.flatMap((p) => (p.kind === 'text' ? splitUntrustedParts(p.text, p.label) : [p])),
    (t) => redactSecretShapes(cleanUntrustedText(t)),
  );

type Row = Record<string, any>;

export const lockRow = async (tx: Tx, id: string): Promise<Row> => {
  const c = await one(tx, 'SELECT * FROM consultations WHERE id=$1 FOR UPDATE', [id]);
  if (!c) throw notFound('consultation not found', 'consultation_not_found');
  return c;
};

const stateOf = (c: Row): ConsultationState => ({
  status: c.status as ConsultationStatus,
  maxRounds: Number(c.max_rounds),
  roundsUsed: Number(c.rounds_used),
  deadlineAt: new Date(c.deadline_at),
  misses: Number(c.misses),
});

export const ev = (
  c: { org_id: string; project_id?: string | null; id: string },
  type: string,
  payload: object,
  actor: object,
) => ({
  streamId: streamId.consultation(c.id),
  event: { type, payload } as never,
  actor: actor as never,
  scope: scopeOf(c.org_id, c.project_id),
});

export interface OpenConsultationInput {
  /** A caller that already named the consultation (Ada's action records it as its subject); a fresh id otherwise. */
  consultationId?: string;
  orgId: string;
  askerKind: 'ceo' | 'agent';
  askerAgentId: string;
  /** The shift that asks (an agent asker); a consult shift makes this a nested consultation. */
  askerShiftId?: string;
  answererAgentIds: string[];
  question: ConsultationPart[];
  projectId?: string;
  cardId?: string;
  branch?: string;
  rounds?: number;
  minutes?: number;
  /** GWP-615: advice (default), the colleague step of a card question, a file order or a group. */
  kind?: ConsultationKind;
  /** GWP-615: the asking shift's card (the consultation shows on its brief). */
  askerCardId?: string;
  /** GWP-615: the card question this consultation carries (kind `question`). */
  deskItemId?: string;
  /** GWP-615: `--about-file`. */
  file?: string;
  /** GWP-615: why each answerer was chosen, aligned with `answererAgentIds`. */
  routing?: (RoutingReason | null)[];
  /** GWP-615: the asker takes turns too (a group or a file order): it is added as the last answerer. */
  askerTakesTurns?: boolean;
  /** GWP-615: the proposal the opening counts as (a file order). */
  proposal?: GroupProposal;
  /** GWP-644: a group an agent asked for waits for Ada's approval (no turn is dispatched while it is pending). */
  approval?: 'pending';
  /** GWP-644: the group this two-party consultation replaces (it was not approved). */
  fallbackOf?: string;
}

/** The same consultation asked again (Ada's recommendation of it is matched on this): the same agents (in any order), the same question and the same subject. */
export function consultRecommendKey(
  agentIds: string[],
  question: string,
  subject: { projectId?: string | undefined; cardId?: string | undefined; branch?: string | undefined },
): string {
  const canonical = JSON.stringify([
    [...new Set(agentIds)].sort(),
    question.replace(/\s+/g, ' ').trim().toLowerCase(),
    subject.projectId ?? '',
    subject.cardId ?? '',
    subject.branch ?? '',
  ]);
  return `consult:${createHash('sha256').update(canonical).digest('hex').slice(0, 32)}`;
}

/**
 * The project that gives a consultation shift its context (repositories, vault, standing orders and ledger scope): the
 * consultation's project, or without a project subject the oldest active project of the organization that the answering
 * agent may see (agents.allowed_project_ids). Undefined when the agent may see no project.
 */
export async function consultContextProject(
  db: Queryable,
  orgId: string,
  projectId: string | null | undefined,
  agentId: string,
): Promise<Row | undefined> {
  if (projectId)
    return one(
      db,
      `SELECT p.* FROM projects p JOIN agents a ON a.id=$2
        WHERE p.id=$1 AND p.org_id=a.org_id
          AND (a.allowed_project_ids IS NULL OR p.id = ANY (a.allowed_project_ids))`,
      [projectId, agentId],
    );
  return one(
    db,
    `SELECT p.* FROM projects p JOIN agents a ON a.id=$2
      WHERE p.org_id=$1 AND p.status='active' AND p.kind <> 'interest'
        AND (a.allowed_project_ids IS NULL OR p.id = ANY (a.allowed_project_ids))
      ORDER BY p.created_at, p.id LIMIT 1`,
    [orgId, agentId],
  );
}

/**
 * Why these agents cannot be consulted about this subject, or null when they can. Visibility follows the agent's project
 * allowance (agents.allowed_project_ids, as for mentions and escalation): an agent limited to some projects answers only
 * about one of them, and without a project subject it needs at least one active project it may see.
 */
export async function consultAllowanceProblem(
  db: Queryable,
  orgId: string,
  agentIds: string[],
  projectId: string | null | undefined,
): Promise<string | null> {
  for (const id of new Set(agentIds)) {
    if (await consultContextProject(db, orgId, projectId, id)) continue;
    const a = await one(db, 'SELECT name FROM agents WHERE id=$1', [id]);
    const name = (a?.name as string | undefined) ?? 'an agent';
    return projectId
      ? `${name} may not work on that project, so it cannot be consulted about it`
      : `${name} may see no active project of this organization, so it cannot be consulted`;
  }
  return null;
}

/** A nested consultation the budget refuses: recorded on the parent and returned (not thrown, so the record commits). */
export type OpenRefused = { refused: 'nesting' | 'limit'; code: string; detail: string };
export const isOpenRefused = (r: object): r is OpenRefused => 'refused' in r;

/**
 * Opens a consultation. Refuses (throws) answerers that are not active agents of the org, a subject outside the org and
 * an org at its open limit. A nested consultation over the depth cap or with a parent that has no budget left is
 * refused by result: the refusal is recorded on the parent in the same transaction, so the caller commits it.
 */
export async function openConsultation(
  ctx: Ctx,
  tx: Tx,
  input: OpenConsultationInput,
): Promise<{ consultationId: string; deadlineAt: Date; maxRounds: number; depth: number } | OpenRefused> {
  const now = ctx.clock.now();
  const named = [...new Set(input.answererAgentIds)];
  if (named.length === 0) throw badRequest('answerer_required', 'name at least one agent to ask');
  if (named.includes(input.askerAgentId)) throw badRequest('ask_yourself', 'an agent cannot consult itself');
  const takesTurns =
    input.askerTakesTurns === true &&
    input.askerKind === 'agent' &&
    (input.kind === 'group' || input.kind === 'order');
  const answerers = takesTurns ? [...named, input.askerAgentId] : named;
  const active = await rows(
    tx,
    `SELECT id FROM agents WHERE org_id=$1 AND status='active' AND id = ANY($2::uuid[])`,
    [input.orgId, answerers],
  );
  if (active.length !== answerers.length)
    throw notFound('an agent to ask is not an active agent of this organization', 'agent_not_found');
  if (input.projectId) {
    const p = await one(tx, 'SELECT id FROM projects WHERE id=$1 AND org_id=$2', [
      input.projectId,
      input.orgId,
    ]);
    if (!p) throw notFound('project not found in this organization', 'project_not_found');
  }
  if (input.cardId) {
    const card = await one(
      tx,
      `SELECT c.id, c.project_id FROM cards c JOIN projects p ON p.id=c.project_id WHERE c.id=$1 AND p.org_id=$2`,
      [input.cardId, input.orgId],
    );
    if (!card) throw notFound('card not found in this organization', 'card_not_found');
    if (input.projectId && card.project_id !== input.projectId)
      throw badRequest('card_project', 'the card is not in that project');
    input = { ...input, projectId: card.project_id as string };
  }
  const notAllowed = await consultAllowanceProblem(tx, input.orgId, answerers, input.projectId);
  if (notAllowed) throw new HttpError(403, 'answerer_project_not_allowed', notAllowed);
  if (input.proposal?.order) {
    // A file order binds only the asking card and the card the consultation is about.
    if (input.kind !== 'order')
      throw badRequest('order_kind', 'an order is only proposed in a file-order consultation');
    const bound = await orderCardsOf(
      tx,
      { project_id: input.projectId, asker_card_id: input.askerCardId, card_id: input.cardId },
      input.proposal.order,
    );
    if (bound.refused) throw new HttpError(403, 'order_cards', bound.refused);
  }
  const question = safeParts(input.question).filter((p) => p.text.trim());
  if (question.length === 0) throw badRequest('question_required', 'a consultation needs a question');

  const limits = await consultationLimits(tx, input.orgId);
  const parent = input.askerShiftId
    ? await one(
        tx,
        `SELECT c.* FROM shifts s JOIN consultations c ON c.id = s.consultation_id
          WHERE s.id=$1 AND s.kind='consult' FOR UPDATE OF c`,
        [input.askerShiftId],
      )
    : null;
  const budget = consultationBudget(
    now,
    limits,
    { rounds: input.rounds, minutes: input.minutes },
    parent
      ? {
          depth: Number(parent.depth),
          maxRounds: Number(parent.max_rounds),
          roundsUsed: Number(parent.rounds_used),
          deadlineAt: new Date(parent.deadline_at),
        }
      : null,
  );
  if (isBudgetRefusal(budget)) {
    if (parent)
      await ctx.store.append(
        [
          ev(
            parent as never,
            'ConsultationRefusalRecorded',
            {
              consultationId: parent.id,
              ...(input.askerShiftId ? { shiftId: input.askerShiftId } : {}),
              rule: budget.refused,
              detail: budget.detail,
              at: now.toISOString(),
            },
            agentActor(input.askerAgentId),
          ),
        ],
        { tx },
      );
    return {
      refused: budget.refused,
      code: budget.refused === 'nesting' ? 'nesting_too_deep' : 'no_budget_left',
      detail: budget.detail,
    };
  }
  const open = await one(
    tx,
    `SELECT count(*)::int AS n FROM consultations WHERE org_id=$1 AND status <> 'ended'`,
    [input.orgId],
  );
  if (Number(open?.n ?? 0) >= limits.maxOpenPerOrg)
    throw conflict(
      'too_many_open',
      `the organization already has ${limits.maxOpenPerOrg} open consultations`,
    );

  const consultationId = input.consultationId ?? randomUUID();
  const projectId = input.projectId ?? (parent?.project_id as string | undefined) ?? undefined;
  await ctx.store.append(
    [
      ev(
        { id: consultationId, org_id: input.orgId, project_id: projectId },
        'ConsultationOpened',
        {
          consultationId,
          askerKind: input.askerKind,
          askerAgentId: input.askerAgentId,
          ...(input.askerShiftId ? { askerShiftId: input.askerShiftId } : {}),
          answererAgentIds: answerers,
          subject: {
            orgId: input.orgId,
            ...(projectId ? { projectId } : {}),
            ...(input.cardId ? { cardId: input.cardId } : {}),
            ...(input.branch ? { branch: input.branch } : {}),
          },
          question,
          limits: { maxRounds: budget.maxRounds, deadlineAt: budget.deadlineAt.toISOString() },
          ...(parent ? { parentId: parent.id } : {}),
          depth: budget.depth,
          ...(input.kind && input.kind !== 'advice' ? { kind: input.kind } : {}),
          ...(input.askerCardId ? { askerCardId: input.askerCardId } : {}),
          ...(input.deskItemId ? { deskItemId: input.deskItemId } : {}),
          ...(input.file ? { file: input.file } : {}),
          ...(input.routing?.some(Boolean)
            ? { routing: answerers.map((_, i) => input.routing?.[i] ?? null) }
            : {}),
          ...(input.proposal ? { proposal: input.proposal as unknown as Record<string, unknown> } : {}),
          ...(input.approval === 'pending'
            ? {
                approval: {
                  status: 'pending' as const,
                  deadlineAt: new Date(
                    now.getTime() + CONSULT_CHAIN.groupApprovalMinutes * 60_000,
                  ).toISOString(),
                },
              }
            : {}),
          ...(input.fallbackOf ? { fallbackOf: input.fallbackOf } : {}),
          at: now.toISOString(),
        },
        input.askerKind === 'agent' ? agentActor(input.askerAgentId) : SYSTEM_ACTOR,
      ),
    ],
    { tx },
  );
  return { consultationId, deadlineAt: budget.deadlineAt, maxRounds: budget.maxRounds, depth: budget.depth };
}

const step = (c: Row, s: ConsultationStep) => {
  try {
    return stepConsultation(stateOf(c), s);
  } catch (err) {
    if (err instanceof ConsultationStateError) throw conflict('consultation_state', err.message);
    throw err;
  }
};

/**
 * Ends a consultation (idempotent: an ended one is left alone). Open children end with `parent_ended`; a running consult
 * shift is stopped by its caller through the returned shift ids.
 */
export async function endConsultation(
  ctx: Ctx,
  tx: Tx,
  id: string,
  outcome: ConsultationOutcome,
  reason: ConsultationEndReason,
  detail?: string,
  roundsUsed?: number,
  opts: { shared?: boolean } = {},
): Promise<{ ended: boolean; runningShiftIds: string[] }> {
  const c = await lockRow(tx, id);
  if (c.status === 'ended') return { ended: false, runningShiftIds: [] };
  const at = ctx.clock.now().toISOString();
  await ctx.store.append(
    [
      ev(
        c as never,
        'ConsultationEnded',
        {
          consultationId: id,
          outcome,
          reason,
          ...(detail ? { detail: redactSecretShapes(detail).slice(0, 2000) } : {}),
          ...(roundsUsed !== undefined ? { roundsUsed } : {}),
          ...(opts.shared ? { shared: true } : {}),
          at,
        },
        SYSTEM_ACTOR,
      ),
    ],
    { tx },
  );
  const running = c.current_shift_id ? [c.current_shift_id as string] : [];
  const children = await rows(tx, `SELECT id FROM consultations WHERE parent_id=$1 AND status <> 'ended'`, [
    id,
  ]);
  for (const child of children) {
    const r = await endConsultation(
      ctx,
      tx,
      child.id as string,
      'no_answer',
      'parent_ended',
      'the parent consultation ended',
    );
    running.push(...r.runningShiftIds);
  }
  // GWP-615: the chain goes on (a linked card question is answered or escalated; an agreed order is applied).
  await afterConsultationEnded(ctx, tx, id, { outcome, reason, detail, shared: !!opts.shared });
  return { ended: true, runningShiftIds: running };
}

/** The pass dispatched an answering shift. */
export async function markConsultationDispatched(
  ctx: Ctx,
  tx: Tx,
  id: string,
  shiftId: string,
  agentId: string,
  run: { workstationId?: string; accountKey?: string } = {},
): Promise<void> {
  const c = await lockRow(tx, id);
  step(c, { type: 'dispatched' });
  await ctx.store.append(
    [
      ev(
        c as never,
        'ConsultationDispatched',
        {
          consultationId: id,
          shiftId,
          agentId,
          ...(run.workstationId ? { workstationId: run.workstationId } : {}),
          ...(run.accountKey ? { accountKey: run.accountKey } : {}),
          at: ctx.clock.now().toISOString(),
        },
        SYSTEM_ACTOR,
      ),
    ],
    { tx },
  );
}

/**
 * The answering agent's report: `answer`, `decision` and `no_answer` end the consultation; `clarify` uses a round and
 * waits for the asker (or ends at the round limit). Exactly one report per shift.
 */
export async function recordAnswererReport(
  ctx: Ctx,
  tx: Tx,
  input: {
    consultationId: string;
    shiftId: string;
    agentId: string;
    op: 'answer' | 'decision' | 'no_answer' | 'clarify' | 'agree';
    parts: ConsultationPart[];
    order?: { first: string; after: string };
    /** `--share`: the outcome goes to the ledger when this report ends the consultation. */
    share?: boolean;
  },
): Promise<{ status: ConsultationStatus; outcome?: ConsultationOutcome; reason?: ConsultationEndReason }> {
  const c = await lockRow(tx, input.consultationId);
  if (c.current_shift_id !== input.shiftId)
    throw conflict('consultation_state', 'this shift is not the running turn of the consultation');
  if (input.op === 'decision' && (await consultationIsOwnerOnly(tx, c.id as string)))
    throw forbidden(
      "this is the owner's decision (approvals, budgets, rights): give advice with `aom consult answer`, never a decision",
    );
  if (c.kind === 'group' || c.kind === 'order') return recordGroupTurn(ctx, tx, c, input);
  if (input.op === 'agree')
    throw conflict('consultation_state', '`agree` is only for a group or a file-order consultation');
  const t = step(c, { type: 'answerer', op: input.op });
  const at = ctx.clock.now().toISOString();
  const kind = input.op === 'decision' ? 'decision' : input.op;
  await ctx.store.append(
    [
      ev(
        c as never,
        'ConsultationTurnRecorded',
        {
          consultationId: c.id,
          turnId: randomUUID(),
          round: t.roundsUsed,
          authorAgentId: input.agentId,
          role: 'answerer',
          kind,
          parts: safeParts(input.parts),
          shiftId: input.shiftId,
          ...(t.status !== 'ended' ? { status: t.status } : {}),
          roundsUsed: t.roundsUsed,
          at,
        },
        agentActor(input.agentId),
      ),
    ],
    { tx },
  );
  if (t.status === 'ended') {
    await endConsultation(ctx, tx, c.id, t.outcome, t.reason, t.detail, t.roundsUsed, {
      shared: !!input.share,
    });
    return { status: 'ended', outcome: t.outcome, reason: t.reason };
  }
  return { status: t.status };
}

/** The opening question of a consultation is owner-only (approvals, budgets, rights): agents give advice, never a decision. */
async function consultationIsOwnerOnly(db: Queryable, id: string): Promise<boolean> {
  const q = await one(
    db,
    `SELECT parts FROM consultation_turns WHERE consultation_id=$1 AND kind='question' ORDER BY event_seq LIMIT 1`,
    [id],
  );
  const text = ((q?.parts ?? []) as ConsultationPart[]).map((p) => p.text).join('\n');
  return ownerOnlyOfQuestion({ text }) !== null;
}

/**
 * A turn of a group or file-order consultation (GWP-615 section 4.5): `answer`/`decision` propose, `agree` agrees with
 * the current proposal, `no_answer` votes no answer; `clarify` is refused. It ends at consensus or at the group's turn
 * cap (rounds × participants); otherwise the next participant's turn is dispatched.
 */
async function recordGroupTurn(
  ctx: Ctx,
  tx: Tx,
  c: Row,
  input: {
    shiftId: string;
    agentId: string;
    op: 'answer' | 'decision' | 'no_answer' | 'clarify' | 'agree';
    parts: ConsultationPart[];
    order?: { first: string; after: string };
    share?: boolean;
  },
): Promise<{ status: ConsultationStatus; outcome?: ConsultationOutcome; reason?: ConsultationEndReason }> {
  if (c.approval_status === 'pending')
    throw conflict(
      'consultation_state',
      `this group waits for ${await ceoName(tx, c.org_id as string)}'s approval; no turn runs before it`,
    );
  if (input.op === 'clarify')
    throw conflict('consultation_state', 'in a group, propose (answer or decide), agree or vote no-answer');
  if (input.order && (input.op === 'answer' || input.op === 'decision')) {
    if (c.kind !== 'order')
      throw conflict('consultation_state', '`--order` is only for a file-order consultation');
    const bound = await orderCardsOf(tx, c, input.order);
    if (bound.refused) throw forbidden(bound.refused);
  }
  const participants = (
    await rows(
      tx,
      'SELECT agent_id, stance FROM consultation_answerers WHERE consultation_id=$1 ORDER BY position',
      [c.id],
    )
  ).map((r) => ({
    id: r.agent_id as string,
    stance: (r.stance ?? {}) as { agree?: boolean; noAnswer?: boolean },
  }));
  const text = input.parts.map((p) => p.text).join('\n');
  const stance: GroupStance =
    input.op === 'agree'
      ? { type: 'agree' }
      : input.op === 'no_answer'
        ? { type: 'no_answer' }
        : {
            type: 'propose',
            kind: input.op,
            text: redactSecretShapes(text).slice(0, 2000),
            ...(input.order ? { order: input.order } : {}),
          };
  let t: ReturnType<typeof stepGroupConsultation>;
  try {
    t = stepGroupConsultation(
      {
        participants: participants.map((p) => p.id),
        maxRounds: Number(c.max_rounds),
        roundsUsed: Number(c.rounds_used),
        proposal: (c.proposal ?? null) as GroupProposal | null,
        agreed: participants.filter((p) => p.stance.agree).map((p) => p.id),
        noAnswer: participants.filter((p) => p.stance.noAnswer).map((p) => p.id),
      },
      input.agentId,
      stance,
    );
  } catch (err) {
    if (err instanceof GroupStanceError) throw conflict('consultation_state', err.message);
    throw err;
  }
  const at = ctx.clock.now().toISOString();
  await ctx.store.append(
    [
      ev(
        c as never,
        'ConsultationTurnRecorded',
        {
          consultationId: c.id,
          turnId: randomUUID(),
          round: t.roundsUsed,
          authorAgentId: input.agentId,
          role: 'answerer',
          kind: input.op,
          parts: safeParts(input.parts),
          shiftId: input.shiftId,
          ...(t.status !== 'ended' ? { status: 'open' } : {}),
          roundsUsed: t.roundsUsed,
          group: { proposal: t.proposal, agreed: t.agreed, noAnswer: t.noAnswer },
          at,
        },
        agentActor(input.agentId),
      ),
    ],
    { tx },
  );
  if (t.status === 'ended') {
    const detail = t.detail ?? (t.outcome !== 'no_answer' && t.proposal ? t.proposal.text : undefined);
    await endConsultation(ctx, tx, c.id, t.outcome, t.reason, detail, t.roundsUsed, {
      shared: !!input.share,
    });
    return { status: 'ended', outcome: t.outcome, reason: t.reason };
  }
  return { status: 'open' };
}

/**
 * The one report of a consult shift (`aom consult answer|decide|no-answer|clarify`). Nothing else is accepted: a consult
 * shift reports no outcome on a card, raises no desk item and changes nothing.
 */
export async function applyConsultReport(
  ctx: Ctx,
  tx: Tx,
  report: { kind: string; [k: string]: unknown },
  shift: Row,
): Promise<{ accepted: boolean; error?: string }> {
  if (report.kind !== 'consult' || !shift.consultation_id) {
    await recordConsultationRefusal(ctx, tx, {
      consultationId: shift.consultation_id,
      shiftId: shift.id,
      rule: 'rpc',
      detail: `report ${report.kind} is not available in a consultation (read-only)`,
      agentId: shift.agent_id,
    });
    return {
      accepted: false,
      error:
        'in a consultation you only answer: `aom consult answer|decide|no-answer|clarify --text "..."`; nothing else is accepted',
    };
  }
  const op = report.op as 'answer' | 'decision' | 'no_answer' | 'clarify' | 'agree';
  const order = report.order as { first: string; after: string } | undefined;
  try {
    await recordAnswererReport(ctx, tx, {
      consultationId: shift.consultation_id,
      shiftId: shift.id,
      agentId: shift.agent_id,
      op,
      parts: [{ kind: 'text', text: String(report.text ?? '') }],
      ...(order ? { order } : {}),
      ...(report.share === true ? { share: true } : {}),
    });
  } catch (err) {
    return { accepted: false, error: err instanceof Error ? err.message : String(err) };
  }
  return { accepted: true };
}

/** The asker answers a `clarify` (a new round), or ends the consultation. */
export async function recordAskerReply(
  ctx: Ctx,
  tx: Tx,
  input: { consultationId: string; agentId: string; parts?: ConsultationPart[]; end?: string },
): Promise<{ status: ConsultationStatus }> {
  const c = await lockRow(tx, input.consultationId);
  if (c.asker_agent_id !== input.agentId) throw conflict('not_asker', 'only the asker may reply');
  if (input.end !== undefined) {
    const t = step(c, { type: 'asker_end' });
    if (t.status === 'ended')
      await endConsultation(ctx, tx, c.id, t.outcome, t.reason, input.end || t.detail);
    return { status: 'ended' };
  }
  const t = step(c, { type: 'asker_reply' });
  await ctx.store.append(
    [
      ev(
        c as never,
        'ConsultationTurnRecorded',
        {
          consultationId: c.id,
          turnId: randomUUID(),
          round: t.roundsUsed,
          authorAgentId: input.agentId,
          role: 'asker',
          kind: 'reply',
          parts: safeParts(input.parts ?? []),
          status: t.status,
          at: ctx.clock.now().toISOString(),
        },
        agentActor(input.agentId),
      ),
    ],
    { tx },
  );
  return { status: t.status as ConsultationStatus };
}

/** A consult shift ended without a report: it uses a round; two misses (or the round limit) end with no answer. */
export async function recordConsultShiftMissed(
  ctx: Ctx,
  tx: Tx,
  consultationId: string,
  shiftId: string,
): Promise<void> {
  const c = await lockRow(tx, consultationId);
  if (c.status !== 'running' || c.current_shift_id !== shiftId) return;
  const t = step(c, { type: 'shift_missed' });
  if (t.status === 'ended') {
    await endConsultation(ctx, tx, c.id, t.outcome, t.reason, t.detail, t.roundsUsed);
    return;
  }
  await ctx.store.append(
    [
      ev(
        c as never,
        'ConsultationShiftMissed',
        {
          consultationId,
          shiftId,
          roundsUsed: t.roundsUsed,
          misses: t.misses,
          at: ctx.clock.now().toISOString(),
        },
        SYSTEM_ACTOR,
      ),
    ],
    { tx },
  );
}

/** A refused verb, tool or guard finding of a consult shift, kept on the consultation. */
export async function recordConsultationRefusal(
  ctx: Ctx,
  tx: Tx,
  input: {
    consultationId: string;
    shiftId?: string;
    rule: ConsultationRefusalRule;
    detail: string;
    agentId?: string;
  },
): Promise<void> {
  const c = await one(tx, 'SELECT id, org_id, project_id FROM consultations WHERE id=$1', [
    input.consultationId,
  ]);
  if (!c) return;
  await ctx.store.append(
    [
      ev(
        c as never,
        'ConsultationRefusalRecorded',
        {
          consultationId: input.consultationId,
          ...(input.shiftId ? { shiftId: input.shiftId } : {}),
          rule: input.rule,
          detail: redactSecretShapes(input.detail).slice(0, 2000),
          at: ctx.clock.now().toISOString(),
        },
        input.agentId ? agentActor(input.agentId) : SYSTEM_ACTOR,
      ),
    ],
    { tx },
  );
}

/** Ends every consultation past its deadline with `time_limit`; returns the ended ids and the shifts to stop. */
export async function sweepConsultationDeadlines(
  ctx: Ctx,
  tx: Tx,
): Promise<{ ended: string[]; runningShiftIds: string[] }> {
  const now = ctx.clock.now();
  const due = await rows(
    tx,
    `SELECT id FROM consultations
      WHERE status <> 'ended' AND deadline_at <= $1 AND approval_status IS DISTINCT FROM 'pending'
      ORDER BY deadline_at, id`,
    [now],
  );
  const ended: string[] = [];
  const running: string[] = [];
  for (const d of due) {
    const c = await lockRow(tx, d.id as string);
    const t = step(c, { type: 'tick', now });
    if (t.status !== 'ended') continue;
    const r = await endConsultation(ctx, tx, c.id, t.outcome, t.reason, t.detail);
    if (r.ended) ended.push(c.id as string);
    running.push(...r.runningShiftIds);
  }
  return { ended, runningShiftIds: running };
}

/**
 * An Owner or Admin sets the organization's consultation limits. Every field is validated against its range (safe
 * defaults for what is missing); the runner still caps reserved slots at its own hard maximum.
 */
export async function setConsultationLimits(
  ctx: Ctx,
  a: OrgAccess,
  input: Partial<ConsultationLimits>,
): Promise<ConsultationLimits> {
  if (!isOrgManager({ orgRole: a.role }))
    throw forbidden('only the Owner and Admins can change the consultation limits');
  const parsed = ConsultationLimitsSchema.safeParse(input);
  if (!parsed.success)
    throw badRequest('invalid_limits', parsed.error.issues[0]?.message ?? 'invalid limits');
  const limits = parsed.data;
  await withAppendTx(ctx.pool, async (tx) => {
    await one(tx, 'SELECT id FROM organizations WHERE id=$1 FOR UPDATE', [a.orgId]);
    await ctx.store.append(
      [
        {
          streamId: streamId.org(a.orgId),
          event: {
            type: 'ConsultationLimitsSet',
            payload: { orgId: a.orgId, limits, by: a.session.user.id, at: ctx.clock.now().toISOString() },
          },
          actor: userActor(a.session.user.id),
          scope: orgScope(a.orgId),
        },
      ],
      { tx },
    );
  });
  return limits;
}
