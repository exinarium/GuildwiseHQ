import { type ServerToRunnerOf, streamId } from '@aom/shared';
import { orgScope, projectScope, SYSTEM_ACTOR } from '../commands/common.ts';
import type { Ctx } from '../context.ts';
import { one } from '../db/sql.ts';

export type ShiftStartPayload = Omit<ServerToRunnerOf<'shift.start'>, 'v' | 'id' | 'type' | 'ts'>;

/**
 * Sends a shift.start and, when it went out, records the effort it carried (ShiftEffortRecorded) so the shift's row shows
 * the effort it really ran with. A failure to record is logged and never undoes or blocks the start.
 */
export async function sendShiftStartMessage(
  ctx: Ctx,
  workstationId: string,
  payload: ShiftStartPayload,
  now: Date,
): Promise<boolean> {
  const sent = ctx.services.runners.send(workstationId, 'shift.start', payload, now);
  if (sent) {
    await recordShiftEffort(ctx, payload.shiftId, payload.agent.effort);
    await recordShiftModel(ctx, payload.shiftId, payload.agent.model);
  }
  return sent;
}

/** Appends the effort a shift was started with. Nothing sent (the runtime's default applies): nothing recorded. */
export async function recordShiftEffort(
  ctx: Ctx,
  shiftId: string,
  effort: string | undefined,
): Promise<void> {
  if (!effort) return;
  await appendShiftRecord(
    ctx,
    shiftId,
    { type: 'ShiftEffortRecorded', payload: { shiftId, effort } },
    'effort',
  );
}

/** Appends the model a shift was started with (after every override). No model in the payload: nothing recorded. */
export async function recordShiftModel(ctx: Ctx, shiftId: string, model: string | undefined): Promise<void> {
  if (!model) return;
  await appendShiftRecord(ctx, shiftId, { type: 'ShiftModelRecorded', payload: { shiftId, model } }, 'model');
}

async function appendShiftRecord(
  ctx: Ctx,
  shiftId: string,
  event:
    | { type: 'ShiftEffortRecorded'; payload: { shiftId: string; effort: string } }
    | { type: 'ShiftModelRecorded'; payload: { shiftId: string; model: string } },
  what: string,
): Promise<void> {
  try {
    const s = await one(
      ctx.pool,
      `SELECT s.org_id, COALESCE(s.project_id, c.project_id) AS project_id
         FROM shifts s LEFT JOIN cards c ON c.id = s.card_id WHERE s.id=$1`,
      [shiftId],
    );
    if (!s) return;
    await ctx.store.append([
      {
        streamId: streamId.shift(shiftId),
        event,
        actor: SYSTEM_ACTOR,
        scope: s.project_id ? projectScope(s.org_id, s.project_id) : orgScope(s.org_id),
      },
    ]);
  } catch (err) {
    ctx.log.warn({ err, shiftId }, `could not record the ${what} of a started shift`);
  }
}
