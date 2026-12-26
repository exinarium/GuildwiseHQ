import { type KeyDeskFacts, keyMayCloseDeskItem, type NeverReason, operatorName } from '@aom/shared';
import { type AuthSession, sessionOfUser } from '../auth/sessions.ts';
import type { Ctx } from '../context.ts';
import { one, type Queryable, type Row, rows } from '../db/sql.ts';
import { HttpError, notFound } from '../errors.ts';
import { dismissOnlyCloses } from '../queries/desk.ts';
import { assertKeyProject, type OrgKeyAuth } from './org-keys.ts';

/**
 * What a key may do, as its operator user (API-1 section 3.3). The operator is an organization Member, so every
 * command's own permission check runs against that user and never against a person. Nothing here accepts a user id
 * from the request: the principal is always the key's own operator.
 */
export async function operatorOf(ctx: Ctx, key: OrgKeyAuth): Promise<KeyOperator> {
  const s = await sessionOfUser(ctx, key.operatorUserId);
  if (s.user.kind !== 'operator') throw new HttpError(403, 'forbidden', 'forbidden');
  return s.user;
}

/** The user a key acts as: its operator. The one type for it on the server. */
export type KeyOperator = AuthSession['user'];

/**
 * The public names (`api-key:<key name>`, `operatorName`) of the operator users among `userIds`. The Public API
 * names a key's operator only this way; the stored display name (`<name> (API key)`) is for the web.
 */
export async function operatorNamesOf(
  db: Queryable,
  userIds: readonly string[],
): Promise<Map<string, string>> {
  const ids = [...new Set(userIds.filter(Boolean))];
  if (!ids.length) return new Map();
  const rs = await rows(
    db,
    `SELECT u.id, k.name FROM users u JOIN org_api_keys k ON k.operator_user_id = u.id
     WHERE u.kind = 'operator' AND u.id = ANY($1::uuid[])`,
    [ids],
  );
  return new Map(rs.map((r) => [r.id as string, operatorName(r.name as string)]));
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

/** The 403 for a non-environment item and a key with only `desk:answer:environment`. */
export function insufficientDeskScope(): HttpError {
  return new HttpError(
    403,
    'insufficient_scope',
    'missing scope desk:answer:all: this key may answer environment items only',
    { required: 'desk:answer:all' },
  );
}
