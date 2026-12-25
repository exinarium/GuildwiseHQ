import { randomUUID } from 'node:crypto';
import { CONSULT_SHIFT_MAX_MINUTES, MAIN_ACCOUNT } from '@aom/shared';
import { withCommitAs } from '../commands/commit-as.ts';
import {
  consultationLimits,
  markConsultationDispatched,
  recordConsultShiftMissed,
  sweepConsultationDeadlines,
} from '../commands/consultations.ts';
import { endQuestionShift } from '../commands/escalation.ts';
import type { Ctx } from '../context.ts';
import { budgetPausedSql } from '../costs/index.ts';
import { one, rows } from '../db/sql.ts';
import type { Tx } from '../db/tx.ts';
import { withAppendTx } from '../db/tx.ts';
import { agentCapBlocked, type ProviderCapState } from '../provider-keys/caps.ts';
import { buildConsultShiftStart } from '../runner-gateway/consult-brief.ts';
import { sendShiftStartMessage } from '../runner-gateway/shift-start.ts';
import { wsServesOrgSql } from '../simulation/fit.ts';
import { effectiveAgentRow } from '../workstations/model-route.ts';
import { accountForAgent, loadProjectAccounts } from './accounts.ts';
import { type EndpointGate, NO_ENDPOINT_GATE } from './endpoint-load.ts';
import { projectPausedSql } from './project-hold.ts';

const ONLINE_WINDOW_MS = 45_000;
const OVERRUN_SLACK_MS = 5 * 60_000;

export interface ConsultDispatch {
  consultationId: string;
  shiftId: string;
  agentId: string;
  workstationId: string;
}

/** Ends running consult shifts (their consultation ended); returns the shifts for the runner to stop after the commit. */
export async function stopConsultShifts(
  ctx: Ctx,
  tx: Tx,
  shiftIds: readonly string[],
): Promise<Array<{ workstationId: string; shiftId: string }>> {
  const stopped: Array<{ workstationId: string; shiftId: string }> = [];
  for (const id of shiftIds) {
    const s = await one(tx, `SELECT * FROM shifts WHERE id=$1 AND status <> 'ended' FOR UPDATE`, [id]);
    if (!s) continue;
    await ctx.store.append(endQuestionShift(s, 'stopped'), { tx });
    stopped.push({ workstationId: s.workstation_id as string, shiftId: id });
  }
  return stopped;
}

/** Tells the runners to stop the given consult shifts (the time limit ran out). */
export const tellConsultStops = (
  ctx: Ctx,
  stops: ReadonlyArray<{ workstationId: string; shiftId: string }>,
): void => {
  for (const s of stops)
    ctx.services.runners.send(
      s.workstationId,
      'shift.stop',
      { shiftId: s.shiftId, reason: 'timeout' },
      ctx.clock.now(),
    );
};

/**
 * Consultations (docs/investigations/GWP-614-*.md 4.2): ends every consultation past its deadline (`time_limit`) and stops
 * its running shift, ends consult shifts the runner never reported on, and dispatches each open consultation to its next
 * answerer. Consult shifts take no build slot: they run in a reserved capacity of their own, at most
 * `slotsPerWorkstation` at once per workstation, and this pass is never given the build limit (`full`) nor counted.
 */
export async function consultationPass(
  ctx: Ctx,
  skipAgent: (agentId: string) => boolean = () => false,
  endpoints: EndpointGate = NO_ENDPOINT_GATE,
): Promise<ConsultDispatch[]> {
  const now = ctx.clock.now();
  // 1. Time limits: the consultation ends with no-answer and the reason; its running shift stops.
  const stop = await withAppendTx(ctx.pool, async (tx) => {
    const swept = await sweepConsultationDeadlines(ctx, tx);
    return stopConsultShifts(ctx, tx, swept.runningShiftIds);
  });
  tellConsultStops(ctx, stop);
  await endStaleConsultShifts(ctx, now);

  // 2. Dispatch.
  const onlineSince = new Date(now.getTime() - ONLINE_WINDOW_MS);
  const queued = await rows(
    ctx.pool,
    `SELECT c.id, c.org_id, c.project_id, an.agent_id,
            a.status AS agent_status, a.runtime, a.model AS agent_model,
            ws.id AS ws_id, ws.user_id AS ws_user_id, ws.share_accounts, ws.runtimes, ws.model_override AS ws_model_override,
            ws.connected, ws.last_seen_at, ws.status AS ws_status
       FROM consultations c
       JOIN LATERAL (SELECT ca.agent_id FROM consultation_answerers ca WHERE ca.consultation_id = c.id
                      ORDER BY (c.rounds_used % GREATEST(1, (SELECT count(*) FROM consultation_answerers x
                                                              WHERE x.consultation_id = c.id))) = ca.position DESC,
                               ca.position LIMIT 1) an ON true
       JOIN agents a ON a.id = an.agent_id
       LEFT JOIN workstations ws ON ws.id = a.workstation_id
       JOIN organizations o ON o.id = c.org_id AND o.status IN ('trial','active')
      WHERE c.status = 'open' AND c.deadline_at > $1
        -- a group an agent asked for waits for Ada's approval: no turn, no colleague woken
        AND c.approval_status IS DISTINCT FROM 'pending'
        AND (ws.id IS NULL OR ${wsServesOrgSql('ws', 'c.org_id')})
        -- a paused project (or one over its budget) waits; the deadline still runs
        AND NOT EXISTS (SELECT 1 FROM projects cp WHERE cp.id = c.project_id
                         AND (${projectPausedSql('cp')} OR ${budgetPausedSql('cp', '$1')}))
      ORDER BY c.opened_at, c.id`,
    [now],
  );
  const started: ConsultDispatch[] = [];
  const accounts = await loadProjectAccounts(ctx.pool);
  const capCache = new Map<string, ProviderCapState>();
  const busy = new Set<string>();
  const slotsOf = new Map<string, number>();
  for (const r of queued) {
    const agent = effectiveAgentRow({
      runtime: r.runtime as string,
      model: r.agent_model as string,
      runtimes: r.runtimes,
      org_id: r.org_id,
      ws_user_id: r.ws_user_id,
      share_accounts: r.share_accounts,
      ws_model_override: r.ws_model_override,
    });
    const account = accountForAgent(accounts, r.project_id ?? null, agent, now);
    const reachable =
      r.agent_status === 'active' &&
      r.ws_status === 'active' &&
      r.connected &&
      r.last_seen_at &&
      new Date(r.last_seen_at) > onlineSince &&
      account !== null;
    if (!reachable || busy.has(r.agent_id) || skipAgent(r.agent_id)) continue;
    const ident = {
      runtime: agent.runtime,
      model: agent.model,
      accountKey: account?.key ?? null,
      orgId: r.org_id,
    };
    if (endpoints.held(r.ws_id, ident)) continue;
    if (await agentCapBlocked(ctx.pool, agent, now, capCache, account?.key)) continue;
    const conn = ctx.services.runners.get(r.ws_id);
    if (!conn || !conn.reconciled) continue;
    if (!slotsOf.has(r.org_id))
      slotsOf.set(r.org_id, (await consultationLimits(ctx.pool, r.org_id)).slotsPerWorkstation);
    const slots = slotsOf.get(r.org_id) as number;
    const shiftId = randomUUID();
    const ok = await withAppendTx(ctx.pool, async (tx) => {
      const c = await one(
        tx,
        `SELECT * FROM consultations
          WHERE id=$1 AND status='open' AND approval_status IS DISTINCT FROM 'pending' FOR UPDATE`,
        [r.id],
      );
      if (!c) return false;
      // One consult shift per agent at a time; the reserved capacity of the workstation (consult shifts only).
      const mine = await one(
        tx,
        `SELECT 1 FROM shifts WHERE agent_id=$1 AND kind='consult' AND status <> 'ended' LIMIT 1`,
        [r.agent_id],
      );
      if (mine) return false;
      const used = await one(
        tx,
        `SELECT count(*)::int AS n FROM shifts WHERE workstation_id=$1 AND kind='consult' AND status <> 'ended'`,
        [r.ws_id],
      );
      if (Number(used?.n ?? 0) >= slots) return false;
      await markConsultationDispatched(ctx, tx, r.id, shiftId, r.agent_id, {
        workstationId: r.ws_id,
        ...(account && account.key !== MAIN_ACCOUNT ? { accountKey: account.key } : {}),
      });
      return true;
    });
    busy.add(r.agent_id);
    if (!ok) continue;
    started.push({ consultationId: r.id, shiftId, agentId: r.agent_id, workstationId: r.ws_id });
    endpoints.add(r.ws_id, ident);
    const built = await buildConsultShiftStart(ctx, r.id, shiftId);
    if (built)
      await sendShiftStartMessage(ctx, r.ws_id, await withCommitAs(ctx, built, r.ws_id), ctx.clock.now());
  }
  return started;
}

/** Consult shifts the runner never reported on end after their maximum duration plus slack; the round counts as missed. */
async function endStaleConsultShifts(ctx: Ctx, now: Date): Promise<void> {
  const cutoff = new Date(now.getTime() - CONSULT_SHIFT_MAX_MINUTES * 60_000 - OVERRUN_SLACK_MS);
  const stale = await rows(
    ctx.pool,
    `SELECT id FROM shifts WHERE kind='consult' AND status <> 'ended' AND started_at < $1`,
    [cutoff],
  );
  for (const s of stale)
    await withAppendTx(ctx.pool, async (tx) => {
      const shift = await one(tx, `SELECT * FROM shifts WHERE id=$1 AND status <> 'ended' FOR UPDATE`, [
        s.id,
      ]);
      if (!shift) return;
      await ctx.store.append(endQuestionShift(shift, 'lost'), { tx });
      if (shift.consultation_id) await recordConsultShiftMissed(ctx, tx, shift.consultation_id, shift.id);
    });
}
