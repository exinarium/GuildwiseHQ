import { BOARD_PRIORITY_SCALE, type PriorityScale } from '@aom/shared';
import type { Queryable } from '../db/sql.ts';

/**
 * The board's priority scale for a project: the one place the server reads it. Every board shares the same levels today,
 * so this returns the shared scale; the project is the seam for a per-project scale later.
 */
export async function boardPriorityScale(
  _db: Queryable,
  _projectId?: string | null | undefined,
): Promise<PriorityScale> {
  return BOARD_PRIORITY_SCALE;
}
