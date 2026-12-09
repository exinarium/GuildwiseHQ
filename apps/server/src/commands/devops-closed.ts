import { isDevopsRequestTerminal } from '@aom/shared';
import type { Ctx } from '../context.ts';
import { one } from '../db/sql.ts';
import { afterCommit } from '../db/tx.ts';
import type { Reactor } from '../eventstore/pg-event-store.ts';
import { enqueueRunnerCommand } from '../runner-gateway/commands-queue.ts';
import { deliver } from './workstation-setup.ts';

/** Events that can move a DevOps request into a terminal status. */
const TERMINAL_EVENTS = new Set([
  'DevOpsRequestCompleted',
  'DevOpsRequestCancelled',
  'DevOpsApprovalResolved',
]);

/**
 * GWP-183: when a DevOps request becomes terminal (done, failed, cancelled; a retire or a timeout is a `failed`), the
 * runner of its workstation is told with `devops.closed` and removes the containers the request started. One reactor
 * for every path, in the same transaction as the status change; it never runs on a projection rebuild.
 */
export function createDevopsClosedReactor(ctx: Ctx): Reactor {
  return async (tx, stored) => {
    const ids = new Set<string>();
    for (const e of stored) {
      if (!TERMINAL_EVENTS.has(e.event.type)) continue;
      const id = (e.event.payload as { requestId?: unknown }).requestId;
      if (typeof id === 'string') ids.add(id);
    }
    for (const id of ids) {
      const r = await one(tx, 'SELECT id, workstation_id, status, attempt FROM devops_requests WHERE id=$1', [
        id,
      ]);
      if (!r?.workstation_id || !isDevopsRequestTerminal(r.status as string)) continue;
      await enqueueRunnerCommand(tx, r.workstation_id as string, 'devops.closed', {
        requestId: r.id,
        attempt: Number(r.attempt ?? 1) || 1,
        status: r.status,
      });
      afterCommit(tx, () => deliver(ctx, [r.workstation_id as string]));
    }
  };
}
