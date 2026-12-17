import type { SafetyChange } from '@aom/shared';
import type { AuthSession } from '../auth/sessions.ts';
import type { Ctx } from '../context.ts';
import { one } from '../db/sql.ts';
import { conflict, notFound } from '../errors.ts';
import { enqueueRunnerCommand } from '../runner-gateway/commands-queue.ts';

/**
 * A6: proposes a change of the safety settings of one computer. The server only relays the proposal: the runner holds it
 * and applies it only after a touch of that computer's approval passkey (or the terminal). The server never applies,
 * verifies or stores the settings, and never sees a passkey.
 */
export async function relaySafetyRequest(
  ctx: Ctx,
  user: AuthSession['user'],
  workstationId: string,
  change: SafetyChange,
): Promise<{ commandId: string }> {
  const w = await one<{ name: string; user_id: string }>(
    ctx.pool,
    `SELECT name, user_id FROM workstations WHERE id=$1 AND status='active'`,
    [workstationId],
  );
  if (!w || w.user_id !== user.id) throw notFound('workstation not found');
  if (!ctx.services.runners.get(workstationId))
    throw conflict('workstation_offline', `${w.name} is offline. Nothing changed.`);
  const commandId = await enqueueRunnerCommand(
    ctx.pool,
    workstationId,
    'safety.request',
    { change, requestedBy: user.id.slice(0, 8) },
    new Date(ctx.clock.now().getTime() + 10 * 60_000),
  );
  void Promise.resolve(ctx.services.gateway.deliverPending(workstationId)).catch(() => undefined);
  return { commandId };
}
