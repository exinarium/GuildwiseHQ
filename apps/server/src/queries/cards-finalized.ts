import { type Queryable, rows } from '../db/sql.ts';

/** A finalized card that counts as throughput: done, not a regression run (a SQL condition on `cards`, optional alias). */
export const finalizedCardSql = (c?: string): string => {
  const p = c ? `${c}.` : '';
  return `${p}status='done' AND ${p}card_type <> 'regression'`;
};

/**
 * The projects (kind `project`) the user is an active member of: of organization `orgId`, or only `projectId` when
 * given. The project list behind the manager metrics and Home.
 */
export async function memberProjectIds(
  db: Queryable,
  userId: string,
  orgId: string | null,
  projectId?: string | null,
): Promise<string[]> {
  return (
    await rows<{ project_id: string }>(
      db,
      `SELECT pm.project_id FROM project_members pm JOIN projects p ON p.id = pm.project_id
        WHERE pm.user_id=$1 AND pm.status='active' AND p.kind='project' AND ($2::uuid IS NULL OR pm.project_id = $2)
          AND ($2::uuid IS NOT NULL OR p.org_id = $3)`,
      [userId, projectId ?? null, orgId],
    )
  ).map((r) => r.project_id);
}
