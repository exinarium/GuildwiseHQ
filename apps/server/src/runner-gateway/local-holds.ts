import type { HeldItem } from '@aom/shared';
import type { Ctx } from '../context.ts';
import { exec } from '../db/sql.ts';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * `approvals.held` -> which open DevOps shifts of this workstation the runner holds for a local yes
 * (`shifts.local_hold_at`). Such a shift takes no DevOps slot and no place in the workstation's shift limit: the runner
 * itself does not count it either. Returns true when a mark changed (the dispatcher can use a freed slot at once).
 */
export async function syncLocalHolds(ctx: Ctx, workstationId: string, items: HeldItem[]): Promise<boolean> {
  const ids = [...new Set(items.map((h) => h.shiftId).filter((s): s is string => !!s && UUID_RE.test(s)))];
  const marked = await exec(
    ctx.pool,
    `UPDATE shifts SET local_hold_at = $3 WHERE workstation_id = $1 AND kind = 'devops' AND status <> 'ended'
        AND local_hold_at IS NULL AND id = ANY($2::uuid[])`,
    [workstationId, ids, ctx.clock.now()],
  );
  const cleared = await exec(
    ctx.pool,
    `UPDATE shifts SET local_hold_at = NULL WHERE workstation_id = $1 AND local_hold_at IS NOT NULL
        AND NOT (id = ANY($2::uuid[]))`,
    [workstationId, ids],
  );
  return marked + cleared > 0;
}
