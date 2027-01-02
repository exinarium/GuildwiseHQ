import type { Ctx } from '../context.ts';
import { one, type Queryable, rows } from '../db/sql.ts';

/**
 * The kinds of the two people a Desk item may name, for `deskRecipients`. Needs the aliases `d` (desk_items) and `c`
 * (cards, LEFT JOINed): add it to the SELECT list of the item row, so the operator check costs no extra round trip.
 */
export const DESK_RECIPIENT_COLUMNS = `(SELECT u.kind FROM users u WHERE u.id = d.addressee_user_id) AS addressee_kind,
  (SELECT u.kind FROM users u WHERE u.id = c.owner_user_id) AS card_owner_kind`;

/** An API key's operator user is never told anything: it has no mail and no push. */
const NOT_OPERATOR = `user_id NOT IN (SELECT id FROM users WHERE kind='operator')`;

export interface DeskRecipientRow {
  id: string;
  org_id: string;
  project_id?: string | null;
  addressee_user_id?: string | null;
  card_owner?: string | null;
  /** From DESK_RECIPIENT_COLUMNS; undefined when the caller did not select it (then it is looked up). */
  addressee_kind?: string | null;
  card_owner_kind?: string | null;
}

/**
 * Who is told about a Desk item (follow-up nudge and decision push): the person it is addressed to, else the card's
 * owner, else the project's active owners, else the organization's active Owner and Admins. An API key's operator user is
 * never a recipient: an operator addressee or card owner is skipped as if absent (a card an API key created falls back to
 * the project's person owners), and operators are left out of the owner lists. Empty when nobody is left (logged).
 */
export async function deskRecipients(
  db: Queryable,
  r: DeskRecipientRow,
  log?: Pick<Ctx['log'], 'warn'>,
): Promise<string[]> {
  if (r.addressee_user_id && (await isPerson(db, r.addressee_user_id, r.addressee_kind)))
    return [r.addressee_user_id];
  if (r.card_owner && (await isPerson(db, r.card_owner, r.card_owner_kind))) return [r.card_owner];
  if (r.project_id) {
    const owners = await rows<{ user_id: string }>(
      db,
      `SELECT user_id FROM project_members WHERE project_id=$1 AND status='active' AND role='owner' AND ${NOT_OPERATOR}`,
      [r.project_id],
    );
    if (owners.length) return owners.map((o) => o.user_id);
  }
  const managers = await orgManagerIds(db, r.org_id);
  if (!managers.length) log?.warn({ deskItemId: r.id, orgId: r.org_id }, 'desk item has no person to notify');
  return managers;
}

/** The organization's active Owner and Admins, never an operator. */
export async function orgManagerIds(db: Queryable, orgId: string): Promise<string[]> {
  return (
    await rows<{ user_id: string }>(
      db,
      `SELECT user_id FROM org_members WHERE org_id=$1 AND status='active' AND role IN ('owner','admin') AND ${NOT_OPERATOR}`,
      [orgId],
    )
  ).map((o) => o.user_id);
}

/** The kind from the row when the caller selected it; one lookup only when it did not (fails closed). */
async function isPerson(db: Queryable, userId: string, kind: string | null | undefined): Promise<boolean> {
  if (kind !== undefined) return kind !== 'operator';
  const u = await one<{ kind: string }>(db, 'SELECT kind FROM users WHERE id=$1', [userId]);
  return u?.kind !== 'operator';
}
