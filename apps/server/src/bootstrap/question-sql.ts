import { type Queryable, rows } from '../db/sql.ts';

/**
 * The one rule for "this Desk item is a question a project setup waits on" (alias `d` for the item, `jAlias` for the
 * running setup job). Kept free of
 * Desk imports so the Desk, the attention counts and the push code can all use it.
 *
 * - a tool request of the job's project on the job's computer (the match the test copy uses too);
 * - a computer's held step of the job's project on the job's computer;
 * - a first-time question still open on the job's computer, raised since the job started.
 */
export const SETUP_QUESTION_SQL = (
  jAlias: string,
) => `(${jAlias}.state = 'running' AND d.status = 'open' AND (
    (d.kind = 'tool' AND d.project_id = ${jAlias}.project_id AND d.data->>'workstationId' = ${jAlias}.workstation_id::text)
    OR (d.subkind = 'workstation_hold' AND EXISTS (
          SELECT 1 FROM workstation_holds sh WHERE sh.desk_item_id = d.id
             AND sh.workstation_id = ${jAlias}.workstation_id AND sh.project_id = ${jAlias}.project_id))
    OR (d.subkind = 'workstation_local_step' AND d.data->>'workstationId' = ${jAlias}.workstation_id::text
          AND d.created_at >= ${jAlias}.created_at)))`;

/** How long the setup page counts as open after its last heartbeat. */
export const SETUP_PAGE_OPEN_TTL_MS = 45_000;

/**
 * The person `userParam` has the setup page of a job open that waits on item `d`: that item raises no Home attention,
 * no badge and no push for them until the page closes or its mark runs out at `nowExpr`.
 */
export const setupPageOpenSql = (userParam: string, nowExpr: string) =>
  `EXISTS (SELECT 1 FROM bootstrap_page_open po JOIN bootstrap_jobs spj ON spj.id = po.job_id
      WHERE po.user_id = ${userParam}::uuid AND po.expires_at > ${nowExpr} AND ${SETUP_QUESTION_SQL('spj')})`;

/** For each of `itemIds` that a running setup waits on: that setup's job ("Back to the setup"). */
export async function setupJobOfItems(
  db: Queryable,
  itemIds: readonly string[],
): Promise<Map<string, string>> {
  if (!itemIds.length) return new Map();
  const list = await rows<{ item_id: string; job_id: string }>(
    db,
    `SELECT d.id AS item_id, j.id AS job_id FROM desk_items d JOIN bootstrap_jobs j ON ${SETUP_QUESTION_SQL('j')}
      WHERE d.id = ANY($1::uuid[])`,
    [itemIds],
  );
  return new Map(list.map((r) => [r.item_id, r.job_id]));
}
