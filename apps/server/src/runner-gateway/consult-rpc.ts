import { type ConsultationPart, consultRefusalText, isConsultRpc, splitUntrustedParts } from '@aom/shared';
import { isOpenRefused, openConsultation, recordConsultationRefusal } from '../commands/consultations.ts';
import type { Ctx } from '../context.ts';
import { one, type Row, rows } from '../db/sql.ts';
import { withAppendTx } from '../db/tx.ts';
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
 */
export async function consultAskRpc(
  ctx: Ctx,
  shift: Row,
  params: Record<string, unknown>,
): Promise<RpcResult> {
  const to = typeof params.agent === 'string' ? params.agent : '';
  const text = typeof params.question === 'string' ? params.question : '';
  if (!to || !text.trim())
    return [false, undefined, 'name the agent (--agent) and the question (--question)'];
  const target = await agentOf(ctx, shift.org_id, to);
  if (!target) return [false, undefined, `no active agent "${to}" in this organization`];
  const card = shift.card_id
    ? await one(ctx.pool, 'SELECT project_id FROM cards WHERE id=$1', [shift.card_id])
    : undefined;
  const parent = shift.consultation_id
    ? await one(ctx.pool, 'SELECT project_id, card_id, branch FROM consultations WHERE id=$1', [
        shift.consultation_id,
      ])
    : undefined;
  const question: ConsultationPart[] = splitUntrustedParts(text, 'Question');
  try {
    const r = await withAppendTx(ctx.pool, (tx) =>
      openConsultation(ctx, tx, {
        orgId: shift.org_id,
        askerKind: 'agent',
        askerAgentId: shift.agent_id,
        askerShiftId: shift.id,
        answererAgentIds: [target.id],
        question,
        ...(card?.project_id || parent?.project_id
          ? { projectId: (card?.project_id ?? parent?.project_id) as string }
          : {}),
        ...(shift.card_id ? { cardId: shift.card_id } : parent?.card_id ? { cardId: parent.card_id } : {}),
        ...(parent?.branch ? { branch: parent.branch } : {}),
      }),
    );
    if (isOpenRefused(r)) return [false, undefined, `refused: ${r.detail}`];
    return [
      true,
      { consultationId: r.consultationId, status: 'open', deadlineAt: r.deadlineAt.toISOString() },
    ];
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
  const c = await one(
    ctx.pool,
    `SELECT c.id, c.status, c.outcome, c.end_reason, c.end_detail, c.rounds_used, c.max_rounds, c.deadline_at
       FROM consultations c
      WHERE c.id=$1 AND c.org_id=$2
        AND (c.asker_agent_id=$3 OR EXISTS (SELECT 1 FROM consultation_answerers a
                                             WHERE a.consultation_id=c.id AND a.agent_id=$3))`,
    [id, shift.org_id, shift.agent_id],
  );
  if (!c) return [false, undefined, 'consultation not found'];
  const turns = await rows(
    ctx.pool,
    'SELECT round, role, kind, parts FROM consultation_turns WHERE consultation_id=$1 ORDER BY event_seq',
    [id],
  );
  return [true, { ...c, turns }];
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

async function recordRefusal(
  ctx: Ctx,
  shift: Row,
  rule: 'rpc' | 'tool' | 'guard',
  detail: string,
): Promise<void> {
  if (!shift.consultation_id) return;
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
