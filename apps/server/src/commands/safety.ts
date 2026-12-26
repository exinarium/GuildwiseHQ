import { randomUUID } from 'node:crypto';
import {
  type SafetyChange,
  SafetyChangeSchema,
  SafetyStateSchema,
  type WorkstationSafetyResponse,
} from '@aom/shared';
import { z } from 'zod';
import type { AuthSession } from '../auth/sessions.ts';
import type { Ctx } from '../context.ts';
import { exec, one } from '../db/sql.ts';
import { conflict, notFound } from '../errors.ts';
import { enqueueRunnerCommand } from '../runner-gateway/commands-queue.ts';

/*
 * A6: the safety settings of one computer. The server shows what the runner last reported and relays proposals; the
 * runner holds each proposal and applies it only after a touch of that computer's approval passkey (or the terminal).
 * The server never applies, verifies or decides anything from these rows, and never sees a passkey.
 */

const dayBefore = (ctx: Ctx) => new Date(ctx.clock.now().getTime() - 24 * 60 * 60_000);

/**
 * A request whose command was never delivered in time (the runner dropped before it got it, or it was handed out again
 * after a drop and then expired): the runner does not hold it, so it no longer waits. Decided when read, like the passkey
 * relays; a late answer from the runner still ends the row. `r` is workstation_safety_requests, `$3` is now.
 */
const UNDELIVERED = `EXISTS (SELECT 1 FROM runner_commands rc WHERE rc.id = r.command_id AND rc.status = 'pending'
                             AND rc.expires_at IS NOT NULL AND rc.expires_at <= $3)`;
// undrawn
export const NOT_DELIVERED = 'The computer did not get this in time. Nothing changed.';

async function ownWorkstation(ctx: Ctx, user: AuthSession['user'], workstationId: string) {
  const w = await one<{ name: string; user_id: string }>(
    ctx.pool,
    `SELECT name, user_id FROM workstations WHERE id=$1 AND status='active'`,
    [workstationId],
  );
  if (!w || w.user_id !== user.id) throw notFound('workstation not found');
  return w;
}

export async function relaySafetyRequest(
  ctx: Ctx,
  user: AuthSession['user'],
  workstationId: string,
  change: SafetyChange,
): Promise<{ id: string; commandId: string }> {
  const w = await ownWorkstation(ctx, user, workstationId);
  if (!ctx.services.runners.get(workstationId))
    throw conflict('workstation_offline', `${w.name} is offline. Nothing changed.`);
  const open = await one(
    ctx.pool,
    `SELECT 1 FROM workstation_safety_requests r
      WHERE r.workstation_id=$1 AND r.status='sent' AND r.created_at > $2 AND NOT ${UNDELIVERED}`,
    [workstationId, dayBefore(ctx), ctx.clock.now()],
  );
  if (open) throw conflict('safety_request_open', `${w.name} is already waiting for its approval passkey.`);
  const commandId = await enqueueRunnerCommand(
    ctx.pool,
    workstationId,
    'safety.request',
    { change, requestedBy: user.id.slice(0, 8) },
    new Date(ctx.clock.now().getTime() + 10 * 60_000),
  );
  const id = randomUUID();
  await exec(
    ctx.pool,
    `INSERT INTO workstation_safety_requests (id, workstation_id, requested_by, change, command_id, created_at)
     VALUES ($1, $2, $3, $4::jsonb, $5, $6)`,
    [id, workstationId, user.id, JSON.stringify(change), commandId, ctx.clock.now()],
  );
  void Promise.resolve(ctx.services.gateway.deliverPending(workstationId)).catch(() => undefined);
  return { id, commandId };
}

/** `safety.state` from the runner: kept for display only. A state that does not parse is dropped. */
export async function storeSafetyState(ctx: Ctx, workstationId: string, state: unknown): Promise<void> {
  const parsed = SafetyStateSchema.safeParse(state);
  if (!parsed.success) return;
  await exec(ctx.pool, `UPDATE workstations SET safety_state=$2::jsonb WHERE id=$1`, [
    workstationId,
    JSON.stringify(parsed.data),
  ]);
}

const ResultSchema = z.object({
  state: z.enum(['applied', 'refused', 'expired', 'stale', 'failed']),
  reason: z.string().max(300).optional(),
});

/** The runner's answer to a `safety.request`: applied, or why nothing changed (refused, expired, stale, failed). */
export async function applySafetyRequestResult(
  ctx: Ctx,
  commandId: string,
  ok: boolean,
  result: unknown,
  error: string | undefined,
): Promise<void> {
  const r = ResultSchema.safeParse(result);
  let status: string;
  let reason: string | null;
  if (ok && r.success) {
    status = r.data.state;
    reason = r.data.reason ?? null;
  } else {
    // a held item that was denied, or not approved in time, ends with ok: false and the runner's reason
    status = /expired|in time|24 h/i.test(error ?? '') ? 'expired' : 'refused';
    reason = (error ?? '').slice(0, 300) || null;
  }
  await exec(
    ctx.pool,
    `UPDATE workstation_safety_requests SET status=$2, reason=$3, decided_at=$4
      WHERE command_id=$1 AND status='sent'`,
    [commandId, status, reason, ctx.clock.now()],
  );
}

/** What Settings > Computers shows: the last reported state and the last request of the past day. */
export async function workstationSafety(
  ctx: Ctx,
  user: AuthSession['user'],
  workstationId: string,
): Promise<WorkstationSafetyResponse> {
  await ownWorkstation(ctx, user, workstationId);
  const ws = await one<{ safety_state: unknown }>(
    ctx.pool,
    `SELECT safety_state FROM workstations WHERE id=$1`,
    [workstationId],
  );
  const st = SafetyStateSchema.safeParse(ws?.safety_state);
  const req = await one<{
    id: string;
    change: unknown;
    status: string;
    reason: string | null;
    created_at: Date;
    undelivered: boolean;
  }>(
    ctx.pool,
    `SELECT r.id, r.change, r.status, r.reason, r.created_at, (r.status = 'sent' AND ${UNDELIVERED}) AS undelivered
       FROM workstation_safety_requests r
      WHERE r.workstation_id=$1 AND r.created_at > $2
      ORDER BY r.created_at DESC LIMIT 1`,
    [workstationId, dayBefore(ctx), ctx.clock.now()],
  );
  const change = req ? SafetyChangeSchema.safeParse(req.change) : null;
  return {
    state: st.success ? st.data : null,
    request:
      req && change?.success
        ? {
            id: req.id,
            change: change.data,
            status: req.undelivered
              ? 'expired'
              : (req.status as NonNullable<WorkstationSafetyResponse['request']>['status']),
            reason: req.undelivered ? NOT_DELIVERED : req.reason,
            createdAt: new Date(req.created_at).toISOString(),
          }
        : null,
  };
}
