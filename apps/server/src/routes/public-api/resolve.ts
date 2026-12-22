import { loadVisibleCard, loadVisibleProject } from '../../authz/scope.ts';
import { assertKeyProject, type OrgKeyAuth } from '../../commands/org-keys.ts';
import type { Ctx } from '../../context.ts';
import { one, type Row } from '../../db/sql.ts';
import { HttpError, notFound } from '../../errors.ts';

/**
 * Subject resolvers of the read operations. A subject outside the key's organization or projects is a 404 with its
 * specific code, never a 403, so a key cannot probe for ids. The web visibility check then runs for the key's operator
 * user too: both checks must pass.
 */

const missing = (code: string): HttpError =>
  notFound(`${code.replace(/_not_found$/, '').replace(/_/g, ' ')} not found`, code);

function asNotFound(e: unknown, code: string): never {
  if (e instanceof HttpError && (e.status === 404 || e.status === 403)) throw missing(code);
  throw e;
}

export async function projectSubject(ctx: Ctx, key: OrgKeyAuth, projectId: string): Promise<Row> {
  assertKeyProject(key, projectId);
  try {
    const p = await loadVisibleProject(ctx.pool, key.operatorUserId, projectId);
    if (p.org_id !== key.orgId) throw missing('project_not_found');
    return p;
  } catch (e) {
    return asNotFound(e, 'project_not_found');
  }
}

export async function cardSubject(
  ctx: Ctx,
  key: OrgKeyAuth,
  idOrRef: string,
): Promise<{ card: Row; cardId: string; projectId: string }> {
  try {
    const { card } = await loadVisibleCard(ctx.pool, key.operatorUserId, idOrRef);
    assertKeyProject(key, card.project_id as string, 'card_not_found');
    if (card.org_id !== key.orgId) throw missing('card_not_found');
    return { card, cardId: card.id as string, projectId: card.project_id as string };
  } catch (e) {
    return asNotFound(e, 'card_not_found');
  }
}

/** A Desk item of one of the key's projects. Organization-level items (no project) are never reachable by a key. */
export async function deskItemSubject(ctx: Ctx, key: OrgKeyAuth, itemId: string): Promise<Row> {
  const row = await one(ctx.pool, 'SELECT id, org_id, project_id FROM desk_items WHERE id=$1', [itemId]);
  if (!row || row.org_id !== key.orgId || !row.project_id || !key.projectIds.includes(row.project_id))
    throw missing('desk_item_not_found');
  return row;
}

export async function backlogItemSubject(ctx: Ctx, key: OrgKeyAuth, itemId: string): Promise<Row> {
  const row = await one(ctx.pool, 'SELECT id, org_id, project_id FROM backlog_items WHERE id=$1', [itemId]);
  if (!row || row.org_id !== key.orgId || !key.projectIds.includes(row.project_id))
    throw missing('backlog_item_not_found');
  return row;
}
