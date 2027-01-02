import { one, type Queryable } from '../db/sql.ts';

/** The organization's CEO agent, who advises on Desk items (named in the notification); `d` is the desk item. */
export const CEO_NAME_SQL = `(SELECT ca.name FROM ceo_settings cs JOIN agents ca ON ca.id = cs.agent_id WHERE cs.org_id = d.org_id)`;

/** The name a CEO has before the customer gives one. */
export const DEFAULT_CEO_NAME = 'Ada';

/** The organization's CEO name: the configured agent name, or Ada when none is set. */
export async function ceoName(db: Queryable, orgId: string): Promise<string> {
  const r = await one<{ name: string | null }>(
    db,
    `SELECT a.name FROM agents a JOIN ceo_settings c ON c.agent_id = a.id WHERE c.org_id=$1`,
    [orgId],
  ).catch(() => null);
  return r?.name?.trim() || DEFAULT_CEO_NAME;
}
