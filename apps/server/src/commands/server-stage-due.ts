import type { ServerStageConfig } from '@aom/shared';
import { type Queryable, rows } from '../db/sql.ts';

/**
 * The cards queued in a `server` stage whose action is `action`, oldest first. The action is filtered in the WHERE
 * clause, before the LIMIT, so the cards waiting for one action (many PR reviews) never use up another action's batch
 * (a test deploy). The action lives only in the workflow definition (`stages[i].server.action`): a jsonb containment
 * test matches a stage with the card's stage id and that action.
 */
export async function dueServerStageCards(
  db: Queryable,
  action: ServerStageConfig['action'],
  limit: number,
): Promise<{ id: string }[]> {
  return rows<{ id: string }>(
    db,
    `
SELECT c.id FROM cards c
  JOIN projects p ON p.id = c.project_id AND p.status = 'active' AND p.paused_at IS NULL
  JOIN workflow_stages st ON st.workflow_version_id = c.workflow_version_id AND st.stage_id = c.stage
  JOIN workflow_versions wv ON wv.id = c.workflow_version_id
 WHERE st.kind = 'server' AND c.status = 'queued' AND c.claim_id IS NULL
   AND wv.definition @> jsonb_build_object('stages', jsonb_build_array(
         jsonb_build_object('id', c.stage, 'server', jsonb_build_object('action', $1::text))))
 ORDER BY c.queued_at NULLS LAST, c.created_at
 LIMIT $2`,
    [action, limit],
  );
}
