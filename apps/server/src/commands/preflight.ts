import {
  type OrgHealthCheckResponse,
  PREFLIGHT_CAPABILITY,
  PREFLIGHT_REPORT_VERSION,
  PREFLIGHT_REQUEST_CAPABILITY,
  PreflightCheckSchema,
} from '@aom/shared';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Who } from '../auth/org-context.ts';
import type { Ctx } from '../context.ts';
import { exec, rows } from '../db/sql.ts';
import { enqueueRunnerCommand } from '../runner-gateway/commands-queue.ts';
import { wsServesOrgSql } from '../simulation/fit.ts';

/** One "Check again" a minute per computer. */
export const PREFLIGHT_CHECK_MIN_INTERVAL_MS = 60_000;
/** A check that was not answered within this long shows as timed out. */
export const PREFLIGHT_CHECK_TIMEOUT_MS = 2 * 60_000;
const MAX_RECORDS = 500;

/**
 * `preflight.report` from the runner: replaces the records the computer reported before. Invalid records are dropped;
 * the time stored is when the server received it. The records are the runner's redacted doctor list: nothing secret is stored.
 * A report that answers a "Check again" carries its request id. The open pages of the organizations the computer works
 * for are told to refetch.
 */
export async function applyPreflightReport(ctx: Ctx, workstationId: string, report: unknown): Promise<void> {
  const parsed = z
    .object({
      version: z.literal(PREFLIGHT_REPORT_VERSION),
      checkedAt: z.iso.datetime(),
      checks: z.array(z.unknown()),
      requestId: z.uuid().optional(),
    })
    .safeParse(report);
  if (!parsed.success) return;
  const checks = parsed.data.checks.slice(0, MAX_RECORDS).flatMap((c) => {
    const p = PreflightCheckSchema.safeParse(c);
    return p.success ? [p.data] : [];
  });
  // The server's receive time, not the runner's `checkedAt`: a runner clock behind the server (WSL2, a VM after sleep)
  // would otherwise leave "Check again" waiting for an answer that already came.
  await exec(
    ctx.pool,
    `UPDATE workstations SET preflight=$2::jsonb, preflight_checked_at=$3,
            preflight_answered_id=COALESCE($4::uuid, preflight_answered_id)
      WHERE id=$1`,
    [workstationId, JSON.stringify(checks), ctx.clock.now(), parsed.data.requestId ?? null],
  );
  ctx.services.browser.preflightChanged(workstationId);
}

/**
 * "Check again" on Settings: asks every connected computer of the organization that can report its checks, and that the
 * caller may manage (their own; an Owner or Admin: all), to run them now. A computer asked within the last minute is
 * skipped. Nothing is queued for an offline computer.
 */
export async function requestPreflightCheck(ctx: Ctx, who: Who): Promise<OrgHealthCheckResponse> {
  const admin = who.role === 'owner' || who.role === 'admin';
  const list = await rows<{ id: string; requested_at: Date | null; takes_id: boolean }>(
    ctx.pool,
    `SELECT w.id, w.preflight_requested_at AS requested_at, ($5 = ANY(c.capabilities)) AS takes_id
       FROM workstations w
       JOIN workstation_capabilities c ON c.workstation_id = w.id
      WHERE w.status = 'active' AND w.connected
        AND $3 = ANY(c.capabilities)
        AND ($4::boolean OR w.user_id = $2)
        AND (${wsServesOrgSql('w', '$1::uuid')}
             OR EXISTS (SELECT 1 FROM agents a WHERE a.workstation_id = w.id AND a.org_id = $1 AND a.status <> 'retired'))`,
    [who.orgId, who.userId, PREFLIGHT_CAPABILITY, admin, PREFLIGHT_REQUEST_CAPABILITY],
  );
  const now = ctx.clock.now();
  let requested = 0;
  let skipped = 0;
  for (const w of list) {
    if (
      w.requested_at &&
      now.getTime() - new Date(w.requested_at).getTime() < PREFLIGHT_CHECK_MIN_INTERVAL_MS
    ) {
      skipped += 1;
      continue;
    }
    // Only a runner that announced it takes the id: an older runner refuses any field in `preflight.check`.
    const requestId = w.takes_id ? randomUUID() : null;
    await exec(
      ctx.pool,
      'UPDATE workstations SET preflight_requested_at=$2, preflight_request_id=$3 WHERE id=$1',
      [w.id, now, requestId],
    );
    await enqueueRunnerCommand(
      ctx.pool,
      w.id,
      'preflight.check',
      requestId ? { requestId } : {},
      new Date(now.getTime() + PREFLIGHT_CHECK_TIMEOUT_MS),
    );
    void Promise.resolve(ctx.services.gateway.deliverPending(w.id)).catch(() => undefined);
    // other open pages show the asked check at once
    ctx.services.browser.preflightChanged(w.id);
    requested += 1;
  }
  return { requested, skipped };
}
