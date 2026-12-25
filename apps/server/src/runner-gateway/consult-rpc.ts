import { randomUUID } from 'node:crypto';
import {
  CONSULT_CHAIN,
  type ConsultationPart,
  consultRefusalText,
  GROUP_NOT_APPROVED,
  isConsultRpc,
  OWNER_ONLY_LABEL,
  type OwnerOnly,
  optionId,
  ownerOnlyOfQuestion,
  type RoutingReason,
  redactSecretShapes,
  routingLine,
  splitUntrustedParts,
  streamId,
} from '@aom/shared';
import { agentActor, cardMessage, orgScope, projectScope } from '../commands/common.ts';
import {
  ev,
  isOpenRefused,
  openConsultation,
  recordAskerReply,
  recordConsultationRefusal,
  safeParts,
} from '../commands/consultations.ts';
import { orderCardsOf } from '../consultations/chain.ts';
import { consultationLedgerCheck } from '../consultations/dedup.ts';
import { adaCanDecide, decideGroup } from '../consultations/group-approval.ts';
import { agentMayReadSql, redactParts } from '../consultations/read.ts';
import {
  type ConsultRoute,
  type HolderRoutes,
  orderParticipants,
  routeConsultation,
  subjectCards,
} from '../consultations/routing.ts';
import type { Ctx } from '../context.ts';
import { one, type Row, rows } from '../db/sql.ts';
import { type Tx, withAppendTx } from '../db/tx.ts';
import { ledgerSearchRpc } from './ledger-rpc.ts';

type RpcResult = [boolean, unknown?, string?];

const errorOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Resolves an agent of the organization by id or name (case-insensitive). */
async function agentOf(ctx: Ctx, orgId: string, ref: string): Promise<Row | undefined> {
  const list = await rows(
    ctx.pool,
    `SELECT id, name, role_key FROM agents WHERE org_id=$1 AND status='active'
       AND (id::text = $2 OR lower(name) = lower($2)) LIMIT 2`,
    [orgId, ref.trim()],
  );
  return list.length === 1 ? list[0] : undefined;
}

/**
 * `consult.ask`: an agent asks a colleague from its shift. From a consult shift it is a nested consultation (it inherits
 * the parent's remaining budget under the depth cap); from a card shift it never parks the card or opens a desk item.
 * Without `--agent` the question goes to the colleague who knows most about the subject (`--about-card|branch|file`,
 * else the asking card), and the reason is stored. `--propose-order FIRST THEN` makes it a file-order agreement.
 */
export async function consultAskRpc(
  ctx: Ctx,
  shift: Row,
  params: Record<string, unknown>,
): Promise<RpcResult> {
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
  const to = str(params.agent);
  const text = typeof params.question === 'string' ? params.question : '';
  if (!text.trim()) return [false, undefined, 'give the question (--question)'];
  if (shift.kind === 'chat' || shift.kind === 'ceo')
    return [false, undefined, 'consultations are asked from a work shift; Ada uses `aom ceo act consult`'];
  const topic = str(params.topic);
  const owner = ownerOnlyOfQuestion({ topic: topic ?? null, text });
  if (owner) {
    // No consultation: the owner's Desk gets a non-blocking question in the same call.
    const deskItemId = await withAppendTx(ctx.pool, (tx) =>
      raiseOwnerOnlyQuestion(ctx, tx, shift, text, owner),
    );
    return [
      true,
      {
        deskItemId,
        status: 'owner',
        message: `This is the owner's decision (${OWNER_ONLY_LABEL[owner]}); colleagues cannot settle it. It went to the owner's Desk. Carry on with the work that does not depend on it.`,
      },
    ];
  }
  const order =
    params.proposeOrder && typeof params.proposeOrder === 'object'
      ? (params.proposeOrder as { first?: unknown; after?: unknown })
      : undefined;
  const proposeOrder =
    order && str(order.first) && str(order.after)
      ? { first: str(order.first) as string, after: str(order.after) as string }
      : undefined;
  const card = shift.card_id
    ? await one(ctx.pool, 'SELECT project_id FROM cards WHERE id=$1', [shift.card_id])
    : undefined;
  const parent = shift.consultation_id
    ? await one(ctx.pool, 'SELECT project_id, card_id, branch FROM consultations WHERE id=$1', [
        shift.consultation_id,
      ])
    : undefined;
  const agent = await one(ctx.pool, 'SELECT id, role_key FROM agents WHERE id=$1', [shift.agent_id]);
  const aboutCard = str(params.aboutCard);
  const aboutBranch = str(params.aboutBranch);
  const aboutFile = str(params.aboutFile);
  const projectId = (card?.project_id ?? parent?.project_id) as string | undefined;
  const subjectCardRow =
    aboutCard && projectId
      ? await one(ctx.pool, 'SELECT id FROM cards WHERE project_id=$1 AND upper(ref)=upper($2)', [
          projectId,
          aboutCard,
        ])
      : undefined;
  if (aboutCard && !subjectCardRow) return [false, undefined, `no card ${aboutCard} in this project`];
  // The same question should not be asked twice: a ledger entry that is practically the same question is offered first
  // (outcomes of earlier consultations at the top). Not for a file order; `--force` opens it anyway.
  if (!proposeOrder && params.force !== true) {
    const allowed = await one(ctx.pool, 'SELECT allowed_project_ids FROM agents WHERE id=$1', [
      shift.agent_id,
    ]);
    const dup = await consultationLedgerCheck(ctx.pool, {
      orgId: shift.org_id as string,
      projectId: projectId ?? null,
      question: text,
      agentAllowedProjectIds: (allowed?.allowed_project_ids as string[] | null | undefined) ?? null,
    });
    if (dup) return [false, { matches: dup.matches }, dup.refusal];
  }
  // GWP-644: `--with A --with B` asks Ada for a group; a single `--with` is `--agent` (today's two-party consultation).
  const withNames = [
    ...new Set(
      (Array.isArray(params.with) ? params.with : [params.with])
        .map(str)
        .filter((v): v is string => v !== undefined),
    ),
  ];
  if (withNames.length > 0 && to)
    return [false, undefined, 'name the colleagues with --with (or one with --agent), not both'];
  if (withNames.length >= 2) {
    if (proposeOrder) return [false, undefined, 'a file order is between two cards: name one colleague'];
    return askForGroup(ctx, shift, withNames, text, {
      projectId,
      subjectCardId: (subjectCardRow?.id as string | undefined) ?? undefined,
      parent,
      aboutBranch,
      aboutFile,
    });
  }
  const named = to ?? withNames[0];
  let answererId: string;
  let routing: RoutingReason | null = null;
  let answererName: string;
  let orderCardId: string | undefined;
  if (proposeOrder) {
    // A file order is between the asking card and the card it is about. Its other participant is an agent who designed,
    // built or reviewed that card (never a previous holder of the asking card, never a role fallback).
    if (!shift.card_id)
      return [false, undefined, 'a file order is proposed from the shift of one of the two cards'];
    const other = subjectCardRow
      ? await one(ctx.pool, `SELECT c.id, c.status, c.ref FROM cards c WHERE c.id=$1`, [subjectCardRow.id])
      : (
          await subjectCards(ctx.pool, shift.org_id, shift.agent_id, shift.card_id, {
            ...(aboutBranch ? { branch: aboutBranch } : {}),
            ...(aboutFile ? { file: aboutFile } : {}),
          })
        )[0];
    if (!other || other.id === shift.card_id)
      return [false, undefined, 'name the other card of the file order with --about-card <REF>'];
    const bound = await orderCardsOf(
      ctx.pool,
      { project_id: projectId, asker_card_id: shift.card_id, card_id: other.id },
      proposeOrder,
    );
    if (bound.refused) return [false, undefined, `refused: ${bound.refused}`];
    const otherRef = String(other.ref ?? aboutCard ?? '');
    if (other.status === 'done' || other.status === 'cancelled')
      return refuseOrder(
        ctx,
        shift,
        `${otherRef} is closed; a file order is only agreed between open cards`,
        {
          kind: 'order_participant',
          otherCardRef: otherRef,
        },
      );
    const holders = await orderParticipants(ctx, ctx.pool, {
      orgId: shift.org_id,
      askerAgentId: shift.agent_id,
      askerCardId: shift.card_id,
      otherCardId: other.id as string,
    });
    let pick: ConsultRoute | undefined;
    if (named) {
      const target = await agentOf(ctx, shift.org_id, named);
      if (!target) return [false, undefined, `no active agent "${named}" in this organization`];
      pick = holders.routes.find((r) => r.agentId === target.id);
      if (!pick)
        return refuseOrder(ctx, shift, orderParticipantRefusal(otherRef, target.name as string, holders), {
          kind: 'order_participant',
          otherCardRef: otherRef,
          namedAgentId: target.id,
        });
      routing = {
        ...pick.reason,
        code: 'named',
        text: `${target.name} was named by the asker; ${pick.reason.text}`,
      };
    } else {
      pick = holders.routes[0];
      if (!pick)
        return refuseOrder(ctx, shift, orderParticipantRefusal(otherRef, null, holders), {
          kind: 'order_participant',
          otherCardRef: otherRef,
        });
      routing = pick.reason;
    }
    answererId = pick.agentId;
    answererName = pick.agentName;
    orderCardId = other.id as string;
  } else if (named) {
    const target = await agentOf(ctx, shift.org_id, named);
    if (!target) return [false, undefined, `no active agent "${named}" in this organization`];
    answererId = target.id as string;
    answererName = target.name as string;
    routing = { code: 'named', text: `${target.name} was named by the asker` };
  } else {
    const route = await routeConsultation(ctx, ctx.pool, {
      orgId: shift.org_id,
      askerAgentId: shift.agent_id,
      askerRole: (agent?.role_key as string | undefined) ?? null,
      askerCardId: (shift.card_id as string | null) ?? null,
      subject: {
        ...(subjectCardRow ? { cardId: subjectCardRow.id as string } : {}),
        ...(aboutBranch ? { branch: aboutBranch } : {}),
        ...(aboutFile ? { file: aboutFile } : {}),
      },
      topic: topic ?? null,
      exclude: [],
    });
    if (!route)
      return [
        false,
        undefined,
        'no colleague who knows this subject is free now; ask with `aom question` (it goes on to Ada and then the owner) or name one with --agent',
      ];
    answererId = route.agentId;
    answererName = route.agentName;
    routing = route.reason;
  }
  const question: ConsultationPart[] = splitUntrustedParts(text, 'Question');
  try {
    const r = await withAppendTx(ctx.pool, (tx) =>
      openConsultation(ctx, tx, {
        orgId: shift.org_id,
        askerKind: 'agent',
        askerAgentId: shift.agent_id,
        askerShiftId: shift.id,
        answererAgentIds: [answererId],
        question,
        ...(projectId ? { projectId } : {}),
        ...(orderCardId
          ? { cardId: orderCardId }
          : subjectCardRow
            ? { cardId: subjectCardRow.id as string }
            : shift.card_id
              ? { cardId: shift.card_id }
              : parent?.card_id
                ? { cardId: parent.card_id }
                : {}),
        ...(aboutBranch ? { branch: aboutBranch } : parent?.branch ? { branch: parent.branch } : {}),
        ...(aboutFile ? { file: aboutFile } : {}),
        ...(shift.card_id ? { askerCardId: shift.card_id as string } : {}),
        routing: [routing],
        ...(proposeOrder
          ? {
              kind: 'order' as const,
              askerTakesTurns: true,
              rounds: CONSULT_CHAIN.orderRounds,
              minutes: CONSULT_CHAIN.colleagueMinutes,
              proposal: {
                kind: 'decision' as const,
                text: `${proposeOrder.first} goes first, then ${proposeOrder.after}. ${text}`.slice(0, 2000),
                order: proposeOrder,
                by: shift.agent_id as string,
                turn: 0,
              },
            }
          : {}),
      }),
    );
    if (isOpenRefused(r)) return [false, undefined, `refused: ${r.detail}`];
    return [
      true,
      {
        consultationId: r.consultationId,
        status: 'open',
        deadlineAt: r.deadlineAt.toISOString(),
        answerer: answererName,
        ...(routing ? { routing: routingLine(answererName, routing) } : {}),
      },
    ];
  } catch (err) {
    return [false, undefined, errorOf(err)];
  }
}

/**
 * GWP-644: an agent asks for a group with two or more colleagues. It waits for Ada's approval (`pending`: no turn runs
 * and no colleague is woken); without an active, reachable Ada it falls back at once to the first colleague named. The
 * same ask retried from the same shift returns the pending group (Ada is woken once). The owner-only check ran before.
 */
async function askForGroup(
  ctx: Ctx,
  shift: Row,
  names: string[],
  text: string,
  subject: {
    projectId: string | undefined;
    subjectCardId: string | undefined;
    parent: Row | undefined;
    aboutBranch: string | undefined;
    aboutFile: string | undefined;
  },
): Promise<RpcResult> {
  if (shift.kind === 'consult')
    return [false, undefined, 'a group is asked for from a work shift, not from inside a consultation'];
  const colleagues: Row[] = [];
  for (const n of names) {
    const a = await agentOf(ctx, shift.org_id, n);
    if (!a) return [false, undefined, `no active agent "${n}" in this organization`];
    if (a.id === shift.agent_id || colleagues.some((c) => c.id === a.id)) continue;
    colleagues.push(a);
  }
  if (colleagues.length < CONSULT_CHAIN.groupMinParticipants)
    return [false, undefined, 'a group needs two colleagues other than you; ask one with --agent'];
  if (colleagues.length + 1 > CONSULT_CHAIN.groupMaxParticipants)
    return [
      false,
      undefined,
      `a group has at most ${CONSULT_CHAIN.groupMaxParticipants} participants (you and ${CONSULT_CHAIN.groupMaxParticipants - 1} colleagues)`,
    ];
  const ids = colleagues.map((c) => c.id as string);
  const list = colleagues.map((c) => c.name as string).join(', ');
  const first = colleagues[0]?.name as string;
  const question: ConsultationPart[] = splitUntrustedParts(text, 'Question');
  const { projectId, subjectCardId, parent, aboutBranch, aboutFile } = subject;
  try {
    const r = await withAppendTx(ctx.pool, async (tx) => {
      // The same ask retried (same shift, colleagues and question) while it waits: the pending group, nothing new.
      const same = await one(
        tx,
        `SELECT c.id, c.approval_deadline_at FROM consultations c
          WHERE c.asker_shift_id=$1 AND c.approval_status='pending' AND c.status <> 'ended'
            AND (SELECT array_agg(a.agent_id ORDER BY a.position) FROM consultation_answerers a
                  WHERE a.consultation_id=c.id) = $2::uuid[]
            AND (SELECT t.parts FROM consultation_turns t WHERE t.consultation_id=c.id AND t.kind='question'
                  ORDER BY t.event_seq LIMIT 1) = $3::jsonb
          LIMIT 1`,
        [
          shift.id,
          [...ids, shift.agent_id],
          JSON.stringify(safeParts(question).filter((p) => p.text.trim())),
        ],
      );
      if (same)
        return {
          reused: true as const,
          consultationId: same.id as string,
          approvalDeadlineAt: new Date(same.approval_deadline_at),
        };
      const opened = await openConsultation(ctx, tx, {
        orgId: shift.org_id,
        askerKind: 'agent',
        askerAgentId: shift.agent_id,
        askerShiftId: shift.id,
        answererAgentIds: ids,
        question,
        ...(projectId ? { projectId } : {}),
        ...(subjectCardId
          ? { cardId: subjectCardId }
          : shift.card_id
            ? { cardId: shift.card_id }
            : parent?.card_id
              ? { cardId: parent.card_id }
              : {}),
        ...(aboutBranch ? { branch: aboutBranch } : parent?.branch ? { branch: parent.branch } : {}),
        ...(aboutFile ? { file: aboutFile } : {}),
        ...(shift.card_id ? { askerCardId: shift.card_id as string } : {}),
        routing: colleagues.map((c) => ({
          code: 'named' as const,
          text: `${c.name} was named by the asker`,
        })),
        kind: 'group',
        askerTakesTurns: true,
        approval: 'pending',
      });
      if (isOpenRefused(opened)) return opened;
      const row = await one(tx, 'SELECT approval_deadline_at FROM consultations WHERE id=$1', [
        opened.consultationId,
      ]);
      const approvalDeadlineAt = new Date(row?.approval_deadline_at);
      if (!(await adaCanDecide(ctx, tx, shift.org_id))) {
        const d = await decideGroup(ctx, tx, opened.consultationId, { kind: 'fallback', why: 'no_ada' });
        return { reused: false as const, consultationId: opened.consultationId, approvalDeadlineAt, fell: d };
      }
      await ctx.store.append(
        [
          ev(
            { id: opened.consultationId, org_id: shift.org_id, project_id: projectId ?? null },
            'ConsultationGroupApprovalRequested',
            {
              consultationId: opened.consultationId,
              askerAgentId: shift.agent_id,
              participantIds: [...ids, shift.agent_id],
              deadlineAt: approvalDeadlineAt.toISOString(),
              at: ctx.clock.now().toISOString(),
            },
            agentActor(shift.agent_id),
          ),
        ],
        { tx },
      );
      return { reused: false as const, consultationId: opened.consultationId, approvalDeadlineAt };
    });
    if (isOpenRefused(r)) return [false, undefined, `refused: ${r.detail}`];
    if ('fell' in r && r.fell) {
      const fallbackId = r.fell.applied ? r.fell.fallbackId : null;
      return [
        true,
        {
          consultationId: r.consultationId,
          status: 'ended',
          approval: 'fallback',
          reason: GROUP_NOT_APPROVED,
          ...(fallbackId ? { fallbackId } : {}),
          message: fallbackId
            ? `No active Ada to approve a group: asked ${first} alone (consultation ${fallbackId}).`
            : `No active Ada to approve a group, and ${first} could not be asked alone: ${(r.fell.applied && r.fell.refused) || 'refused'}.`,
        },
      ];
    }
    const until = r.approvalDeadlineAt.toISOString();
    return [
      true,
      {
        consultationId: r.consultationId,
        status: 'pending',
        approval: 'pending',
        approvalDeadlineAt: until,
        ...(r.reused ? { reused: true } : {}),
        message: `Asked Ada to approve a group with ${list}. If she has not decided by ${until}, ${first} alone is asked.`,
      },
    ];
  } catch (err) {
    return [false, undefined, errorOf(err)];
  }
}

/**
 * An owner-only `consult.ask` (approval, budget, rights...): a non-blocking question on the owner's Desk, asked by the
 * agent, about its card or project. No agent is routed and none may answer it (`isOwnerOnlyItem`).
 */
export async function raiseOwnerOnlyQuestion(
  ctx: Ctx,
  tx: Tx,
  shift: Row,
  text: string,
  category: OwnerOnly,
): Promise<string> {
  const card = shift.card_id
    ? await one(tx, 'SELECT id, project_id FROM cards WHERE id=$1', [shift.card_id])
    : undefined;
  const agent = await one(tx, 'SELECT id, role_key FROM agents WHERE id=$1', [shift.agent_id]);
  const projectId = (card?.project_id ?? shift.project_id) as string | undefined;
  const deskItemId = randomUUID();
  await ctx.store.append(
    [
      {
        streamId: streamId.desk(deskItemId),
        event: {
          type: 'QuestionRaised',
          payload: {
            deskItemId,
            ...(card ? { cardId: card.id, affectedCardIds: [card.id] } : {}),
            ...(projectId ? { projectId } : {}),
            ...(shift.id ? { shiftId: shift.id } : {}),
            askedBy: { kind: 'agent', agentId: shift.agent_id, role: agent?.role_key ?? null },
            doing: 'asked a colleague (aom consult ask)',
            question: text.trim(),
            // The owner answers with a click: go ahead, or not now (nothing changes until the owner decides).
            options: [
              { id: optionId(0), label: 'Yes, go ahead' },
              { id: optionId(1), label: 'No, not now' },
            ],
            recommendation: optionId(1),
            recommendationReason: 'Only the owner decides this; nothing changes until then.',
            blocking: false,
            routedTo: 'manager',
            chainLevel: 'desk',
            topic: 'owner',
            data: { ownerOnly: { category }, routeReason: 'owner_only' },
          },
        } as never,
        actor: agentActor(shift.agent_id),
        scope: projectId ? projectScope(shift.org_id, projectId) : orgScope(shift.org_id),
      },
    ],
    { tx },
  );
  return deskItemId;
}

/** `consult.reply`: an agent asker answers a colleague's clarifying question, or ends its consultation. */
export async function consultReplyRpc(
  ctx: Ctx,
  shift: Row,
  params: Record<string, unknown>,
): Promise<RpcResult> {
  const id = typeof params.id === 'string' ? params.id : '';
  if (!/^[0-9a-f-]{36}$/i.test(id)) return [false, undefined, 'give the consultation id (--id)'];
  const text = typeof params.text === 'string' ? params.text : '';
  const end = typeof params.end === 'string' ? params.end : undefined;
  if (!text.trim() && end === undefined) return [false, undefined, 'give the reply (--text)'];
  const c = await one(ctx.pool, 'SELECT id FROM consultations WHERE id=$1 AND org_id=$2', [id, shift.org_id]);
  if (!c) return [false, undefined, 'consultation not found'];
  try {
    const r = await withAppendTx(ctx.pool, (tx) =>
      recordAskerReply(ctx, tx, {
        consultationId: id,
        agentId: shift.agent_id,
        ...(end !== undefined ? { end } : { parts: splitUntrustedParts(text, 'Reply') }),
      }),
    );
    return [true, { consultationId: id, status: r.status }];
  } catch (err) {
    return [false, undefined, errorOf(err)];
  }
}

/** `consult.show`: one consultation the asking shift's agent asked or answers (status, outcome, turns). */
export async function consultShowRpc(
  ctx: Ctx,
  shift: Row,
  params: Record<string, unknown>,
): Promise<RpcResult> {
  const id = typeof params.id === 'string' ? params.id : '';
  if (!/^[0-9a-f-]{36}$/i.test(id)) return [false, undefined, 'give the consultation id'];
  // A participant, or an agent of the organization allowed on every project the consultation touches.
  const c = await one(
    ctx.pool,
    `SELECT c.id, c.status, c.outcome, c.end_reason, c.end_detail, c.rounds_used, c.max_rounds, c.deadline_at,
            c.kind, c.order_applied, c.approval_status, c.approval, c.fallback_of
       FROM consultations c
      WHERE c.id=$1 AND c.org_id=$2 AND ${agentMayReadSql('c', '$3')}`,
    [id, shift.org_id, shift.agent_id],
  );
  if (!c) return [false, undefined, 'consultation not found'];
  const turns = await rows(
    ctx.pool,
    'SELECT round, role, kind, parts FROM consultation_turns WHERE consultation_id=$1 ORDER BY event_seq',
    [id],
  );
  // GWP-644: a group that fell back points to the two-party consultation that replaced it.
  const fallbackId = (c.approval as { fallback?: { consultationId?: string | null } } | null)?.fallback
    ?.consultationId;
  return [
    true,
    {
      ...c,
      ...(fallbackId ? { fallbackId } : {}),
      end_detail: c.end_detail ? redactSecretShapes(c.end_detail as string) : c.end_detail,
      turns: turns.map((t) => ({ ...t, parts: redactParts((t.parts ?? []) as ConsultationPart[]) })),
    },
  ];
}

/**
 * The `shift.rpc` of a consult shift: only the read-only consultation verbs are answered. Everything else is refused and
 * the refusal is recorded on the consultation (whether or not the runner refused it first).
 */
export async function consultRpc(
  ctx: Ctx,
  shift: Row,
  method: string,
  params: Record<string, unknown> | undefined,
): Promise<RpcResult> {
  const p = params ?? {};
  if (isConsultRpc(method)) {
    if (method === 'ledger.search') return [true, await ledgerSearchRpc(ctx, shift, p)];
    if (method === 'consult.ask') return consultAskRpc(ctx, shift, p);
    if (method === 'consult.show') return consultShowRpc(ctx, shift, p);
    if (method === 'consult.refusal') {
      await recordRefusal(
        ctx,
        shift,
        p.rule === 'tool' || p.rule === 'guard' ? p.rule : 'rpc',
        String(p.detail ?? ''),
      );
      return [true, { recorded: true }];
    }
  }
  const why = consultRefusalText(method);
  await recordRefusal(ctx, shift, 'rpc', why);
  return [false, undefined, why];
}

/** Why `name` may not take the other side of a file order about `ref` (or why nobody can now). */
function orderParticipantRefusal(ref: string, name: string | null, h: HolderRoutes): string {
  const who = h.routes.map((r) => r.agentName).join(', ');
  const why = h.skipped
    .filter((s) => s.why !== 'is the asker')
    .slice(0, 5)
    .map((s) => `${s.name}: ${s.why}`)
    .join('; ');
  const rule = `only an agent who designed, built or reviewed ${ref} can`;
  if (!who) {
    const lead = name
      ? `${name} may not agree a file order for ${ref}: ${rule}, and none of them can take it now`
      : `Nobody who designed, built or reviewed ${ref} can take a file order now`;
    return `${lead}${why ? ` (${why})` : ''}. Try again later, or ask with aom question --topic order.`;
  }
  return `${name} may not agree a file order for ${ref}: ${rule} (now: ${who}). Name one of them with --agent, or leave --agent out and the server picks one.`;
}

/** Refuses an order ask and notes it on the asking card's thread. */
async function refuseOrder(
  ctx: Ctx,
  shift: Row,
  text: string,
  extra: Record<string, unknown>,
): Promise<RpcResult> {
  await recordRefusal(ctx, shift, 'rpc', text, extra);
  return [false, undefined, `refused: ${text}`];
}

async function recordRefusal(
  ctx: Ctx,
  shift: Row,
  rule: 'rpc' | 'tool' | 'guard',
  detail: string,
  extra: Record<string, unknown> = {},
): Promise<void> {
  if (!shift.consultation_id) {
    // A card shift has no consultation: the refusal is a system note on the asking card's thread.
    if (!shift.card_id) return;
    await withAppendTx(ctx.pool, async (tx) => {
      const card = await one(tx, 'SELECT id, ref, org_id, project_id FROM cards WHERE id=$1', [
        shift.card_id,
      ]);
      if (!card) return;
      await ctx.store.append(
        [
          cardMessage(
            card,
            { kind: 'system' },
            'system',
            redactSecretShapes(`A file-order consultation was refused: ${detail || 'refused'}`).slice(
              0,
              2000,
            ),
            { consultRefusal: { rule, ...extra } },
          ),
        ],
        { tx },
      );
    });
    return;
  }
  await withAppendTx(ctx.pool, (tx) =>
    recordConsultationRefusal(ctx, tx, {
      consultationId: shift.consultation_id,
      shiftId: shift.id,
      rule,
      detail: detail || 'refused',
      agentId: shift.agent_id,
    }),
  );
}
