import { type PlatformGuardItem, platformGuardHit, platformGuardRefusal } from '@aom/shared';
import type { Queryable } from '../db/sql.ts';
import { getPlatformTeam } from './settings.ts';

/**
 * GWP-596: the platform project reaches DevOps like any project, except for the platform guard. The refusal for an
 * agent-written DevOps request on the platform project that touches a guarded item, else null. Callers apply it only to
 * text an agent wrote (never to the owner's own request, a person's answer or a system request), and the guard never
 * applies to another project.
 */
export async function platformDevopsGuard(
  db: Queryable,
  where: { projectId: string | null | undefined },
  text: string,
): Promise<{ item: PlatformGuardItem; message: string } | null> {
  if (!where.projectId) return null;
  const team = await getPlatformTeam(db);
  if (!team || team.projectId !== where.projectId) return null;
  const item = platformGuardHit(text);
  return item ? { item, message: platformGuardRefusal(item) } : null;
}
