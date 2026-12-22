import {
  AnswerDeskItemRequestSchema,
  type CreateBacklogItemRequest,
  type KeyDeskFacts,
  keyMayCloseDeskItem,
  NEVER_REASON_TEXT,
  type NeverReason,
  type ResolveDeskItemRequest,
} from '@aom/shared';
import { type AuthSession, sessionOfUser } from '../auth/sessions.ts';
import { loadVisibleCard } from '../authz/scope.ts';
import type { Ctx } from '../context.ts';
import { one, type Row } from '../db/sql.ts';
import { withAppendTx } from '../db/tx.ts';
import { HttpError, notFound } from '../errors.ts';
import { dismissOnlyCloses } from '../queries/desk.ts';
import { addBacklogItemIn } from './backlog.ts';
import { cardMessage } from './common.ts';
import { answerDeskItem, dismissDeskItem, resolveDeskItem } from './desk.ts';
import { assertKeyProject, type OrgKeyAuth } from './org-keys.ts';

/**
 * What a key may do, as its operator user (API-1 section 3.3). The operator is an organization Member, so every
 * command's own permission check runs against that user and never against a person. Nothing here accepts a user id
 * from the request: the principal is always the key's own operator.
 */
export async function operatorOf(ctx: Ctx, key: OrgKeyAuth): Promise<AuthSession['user']> {
  const s = await sessionOfUser(ctx, key.operatorUserId);
  if (s.user.kind !== 'operator') throw new HttpError(403, 'forbidden', 'forbidden');
  return s.user;
}

/** `POST /cards/{card}/comments`: the comment is written by the operator; mentions are not processed. */
export async function commentAsKey(ctx: Ctx, key: OrgKeyAuth, idOrRef: string, body: string) {
  const user = await operatorOf(ctx, key);
  return withAppendTx(ctx.pool, async (tx) => {
    let card: Awaited<ReturnType<typeof loadVisibleCard>>['card'];
    try {
      ({ card } = await loadVisibleCard(tx, user.id, idOrRef));
    } catch {
      throw notFound('card not found', 'card_not_found');
    }
    assertKeyProject(key, card.project_id as string, 'card_not_found');
    const msg = cardMessage(card, { kind: 'user', userId: user.id }, 'comment', body);
    await ctx.store.append([msg], { tx });
    return { cardId: card.id as string, messageId: (msg.event.payload as { messageId: string }).messageId };
  });
}

/** `POST /projects/{projectId}/backlog`: the item is added by the operator. */
export async function addBacklogItemAsKey(
  ctx: Ctx,
  key: OrgKeyAuth,
  projectId: string,
  req: CreateBacklogItemRequest,
) {
  assertKeyProject(key, projectId);
  const user = await operatorOf(ctx, key);
  return withAppendTx(ctx.pool, async (tx) => {
    const member = await one(
      tx,
      `SELECT 1 FROM project_members WHERE project_id=$1 AND user_id=$2 AND status='active'`,
      [projectId, user.id],
    );
    if (!member) throw notFound('project not found', 'project_not_found');
    return addBacklogItemIn(ctx, tx, { kind: 'owner', user }, projectId, req);
  });
}

/** Why a key may not close this Desk item (pure, from the server's own row), or null. */
export function refusalOfDeskRow(
  row: { kind?: unknown; subkind?: unknown; data?: unknown },
  key: Pick<OrgKeyAuth, 'effectiveScopes'>,
): { reason: NeverReason; scope: boolean } | null {
  const facts: KeyDeskFacts = {
    kind: row.kind,
    subkind: row.subkind ?? null,
    data: row.data ?? null,
    dismissOnlyCloses: dismissOnlyCloses(row as Row),
    ownerKeeps: () => true,
  };
  // Never trust a throw: an item that cannot be read is a passkey item, which no key closes.
  let reason: NeverReason | null;
  try {
    reason = keyMayCloseDeskItem(facts, new Set(key.effectiveScopes));
  } catch {
    reason = 'passkey_level';
  }
  return reason ? { reason, scope: reason === 'not_environment' } : null;
}

/** Why a key may not close this Desk item, or null. Facts come from the server's own row. */
export async function deskRefusalForKey(
  ctx: Ctx,
  key: OrgKeyAuth,
  itemId: string,
): Promise<{ reason: NeverReason; scope: boolean } | null> {
  const row = await one(ctx.pool, 'SELECT * FROM desk_items WHERE id=$1 AND org_id=$2', [itemId, key.orgId]);
  if (!row || !row.project_id || !key.projectIds.includes(row.project_id))
    throw notFound('desk item not found', 'desk_item_not_found');
  return refusalOfDeskRow(row, key);
}

async function gate(ctx: Ctx, key: OrgKeyAuth, itemId: string): Promise<void> {
  const refusal = await deskRefusalForKey(ctx, key, itemId);
  if (!refusal) return;
  if (refusal.scope)
    throw new HttpError(
      403,
      'insufficient_scope',
      'missing scope desk:answer:all: this key may answer environment items only',
      { required: 'desk:answer:all' },
    );
  throw new HttpError(403, 'never_by_key', NEVER_REASON_TEXT[refusal.reason], { reason: refusal.reason });
}

export async function answerDeskAsKey(
  ctx: Ctx,
  key: OrgKeyAuth,
  itemId: string,
  req: { answer: string; optionId?: string | undefined },
) {
  await gate(ctx, key, itemId);
  const user = await operatorOf(ctx, key);
  // No ledger choice, no "remember", no hold: a key's answer is always a plain decision.
  const parsed = AnswerDeskItemRequestSchema.parse({
    answer: req.answer,
    ...(req.optionId ? { optionId: req.optionId } : {}),
    ledger: { scope: 'decision' },
  });
  return answerDeskItem(ctx, user, itemId, parsed);
}

export async function resolveDeskAsKey(
  ctx: Ctx,
  key: OrgKeyAuth,
  itemId: string,
  req: Pick<ResolveDeskItemRequest, 'resolution' | 'note'>,
) {
  await gate(ctx, key, itemId);
  const user = await operatorOf(ctx, key);
  await resolveDeskItem(ctx, user, itemId, {
    resolution: req.resolution,
    ...(req.note ? { note: req.note } : {}),
  });
}

export async function dismissDeskAsKey(ctx: Ctx, key: OrgKeyAuth, itemId: string, note?: string) {
  await gate(ctx, key, itemId);
  const user = await operatorOf(ctx, key);
  await dismissDeskItem(ctx, user, itemId, note);
}
