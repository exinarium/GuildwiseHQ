import { randomUUID } from 'node:crypto';
import { MAIN_ACCOUNT, streamId } from '@aom/shared';
import { withCommitAs } from '../commands/commit-as.ts';
import { orgScope, SYSTEM_ACTOR } from '../commands/common.ts';
import { endQuestionShift, escalateEvents, QUESTION_STALL_MS } from '../commands/escalation.ts';
import type { Ctx } from '../context.ts';
import { one, type Row, rows } from '../db/sql.ts';
import { withAppendTx } from '../db/tx.ts';
import { agentCapBlocked, type ProviderCapState } from '../provider-keys/caps.ts';
import { buildQuestionShiftStart, QUESTION_MAX_SHIFT_MINUTES } from '../runner-gateway/question-brief.ts';
import { sendShiftStartMessage } from '../runner-gateway/shift-start.ts';
import { wsServesOrgSql } from '../simulation/fit.ts';
import { effectiveAgentRow } from '../workstations/model-route.ts';
import { accountForAgent, loadProjectAccounts } from './accounts.ts';
import { type EndpointGate, NO_ENDPOINT_GATE } from './endpoint-load.ts';
import { projectPausedSql } from './project-hold.ts';
import type { WaitingWorkOpts } from './waiting-work.ts';

const ONLINE_WINDOW_MS = 45_000;
const MAX_ATTEMPTS = 2;
const OVERRUN_SLACK_MS = 10 * 60_000;

export interface QuestionDispatch {
  deskItemId: string;
  shiftId: string;
  agentId: string;
  workstationId: string;
}

/**
 * Question queue (docs/ARCHITECTURE.md section 15): open desk items routed to an agent. Each gets one `question`
 * shift on that agent's workstation (one at a time per agent, outside the card capacity like a chat). An item nobody
 * works on (agent gone, runtime down, shifts failing) goes on to the next step of the chain after
 * `QUESTION_STALL_MS`, or at once when the agent can no longer be asked at all.
 */
export async function questionPass(
  ctx: Ctx,
  skipAgent: (agentId: string) => boolean = () => false,
  /** The workstation already runs as many shifts as its owner allows (backlog #76): nothing more is offered to it. */
  workstationFull: (workstationId: string) => boolean = () => false,
  /** The local model endpoint limit (default: never held). */
  endpoints: EndpointGate = NO_ENDPOINT_GATE,
  /** Only these desk items, as the reserved shift (`reservedPass`); the normal pass takes every open item. */
  opts: WaitingWorkOpts = {},
): Promise<QuestionDispatch[]> {
  const now = ctx.clock.now();
  const only = opts.only ?? [];
  if (only.length === 0) await endStaleShifts(ctx, now);
  const onlineSince = new Date(now.getTime() - ONLINE_WINDOW_MS);
  const queued = await rows(
    ctx.pool,
    `SELECT d.id, d.routed_agent_id, d.updated_at, d.created_at, d.card_id,
            dc.project_id AS card_project_id,
            a.status AS agent_status, a.runtime, a.model AS agent_model, d.org_id AS item_org_id, ws.id AS ws_id, ws.user_id AS ws_user_id, ws.share_accounts, ws.runtimes, ws.model_override AS ws_model_override, ws.connected, ws.last_seen_at, ws.status AS ws_status,
            (SELECT count(*)::int FROM shifts s WHERE s.desk_item_id = d.id AND s.agent_id = d.routed_agent_id
               AND s.status = 'ended' AND s.outcome IS DISTINCT FROM 'rejected' AND s.outcome IS DISTINCT FROM 'reported') AS failed
       FROM desk_items d JOIN agents a ON a.id = d.routed_agent_id LEFT JOIN workstations ws ON ws.id = a.workstation_id
       LEFT JOIN cards dc ON dc.id = d.card_id LEFT JOIN projects cp ON cp.id = dc.project_id
       JOIN organizations po ON po.id = d.org_id AND po.status IN ('trial','active')
      WHERE d.status = 'open' AND d.routed_to = 'agent'
        AND (cardinality($1::uuid[]) = 0 OR d.id = ANY($1::uuid[]))
        AND (ws.id IS NULL OR ${wsServesOrgSql('ws', 'd.org_id')})
        AND NOT EXISTS (SELECT 1 FROM shifts s WHERE s.desk_item_id = d.id AND s.status <> 'ended')
        -- GWP-615: an item carried by an open colleague consultation has no question shift; its deadline moves it on.
        AND NOT EXISTS (SELECT 1 FROM consultations c WHERE c.desk_item_id = d.id AND c.status <> 'ended')
        -- A question of a paused project waits (and is not escalated as stalled): its answer is stored, the agent goes on at resume.
        AND NOT EXISTS (SELECT 1 FROM projects dp WHERE dp.id = d.project_id AND ${projectPausedSql('dp')})
      -- an asker that is waiting inside its shift (aom question --wait) goes first, then blocking questions
      ORDER BY EXISTS (SELECT 1 FROM shifts a WHERE a.id = d.shift_id AND a.status <> 'ended') DESC,
               d.blocking DESC, d.created_at, d.id`,
    [only],
  );
  const started: QuestionDispatch[] = [];
  const accounts = await loadProjectAccounts(ctx.pool);
  const capCache = new Map<string, ProviderCapState>();
  const busy = new Set<string>();
  // The normal pass records why an item waits; the reserved call (`only`) never records nor clears.
  const normal = only.length === 0;
  // Items that would start now but for a full workstation (the first of each agent), and those agents.
  const shiftWaits = new Set<string>();
  const nextOf = new Set<string>();
  for (const r of queued) {
    // The account: the card's project's, when the question is about one of its tickets; else main. No usable account
    // (the project's is out and it does not fall back, or main is out) counts as not reachable: the item waits, and
    // goes on along its chain if that lasts (as with a limited runtime before accounts).
    const agent = effectiveAgentRow({
      runtime: r.runtime as string,
      model: r.agent_model as string,
      runtimes: r.runtimes,
      org_id: r.item_org_id,
      ws_user_id: r.ws_user_id,
      share_accounts: r.share_accounts,
      ws_model_override: r.ws_model_override,
    });
    const account = accountForAgent(accounts, r.card_id ? r.card_project_id : null, agent, now);
    const reachable =
      r.agent_status === 'active' &&
      r.ws_status === 'active' &&
      r.connected &&
      r.last_seen_at &&
      new Date(r.last_seen_at) > onlineSince &&
      account !== null;
    const stalled = now.getTime() - new Date(r.updated_at).getTime() > QUESTION_STALL_MS;
    if (r.agent_status !== 'active' || r.failed >= MAX_ATTEMPTS || (!reachable && stalled)) {
      await escalateStalled(
        ctx,
        r.id,
        r.agent_status !== 'active' ? 'the agent is no longer available' : 'no answer',
      );
      continue;
    }
    const full = workstationFull(r.ws_id);
    if (!reachable || busy.has(r.routed_agent_id) || skipAgent(r.routed_agent_id) || (full && !normal))
      continue;
    const ident = {
      runtime: agent.runtime,
      model: agent.model,
      accountKey: account?.key ?? null,
      orgId: r.item_org_id,
    };
    if (endpoints.held(r.ws_id, ident)) continue;
    // The agent's model would spend the organization's key of a provider whose monthly cap is reached: the question waits.
    if (await agentCapBlocked(ctx.pool, agent, now, capCache, account?.key)) continue;
    const conn = ctx.services.runners.get(r.ws_id);
    if (!conn || !conn.reconciled) continue;
    // Every check above is read-only: a full workstation reaches here only to record the wait. An agent already in a
    // question shift waits for that (the dispatch refuses it), not for a free shift.
    if (full) {
      if (!nextOf.has(r.routed_agent_id)) {
        nextOf.add(r.routed_agent_id);
        const inShift = await one(
          ctx.pool,
          `SELECT 1 FROM shifts WHERE agent_id=$1 AND kind='question' AND status <> 'ended' LIMIT 1`,
          [r.routed_agent_id],
        );
        if (!inShift) shiftWaits.add(r.id as string);
      }
      continue;
    }
    const shiftId = randomUUID();
    const ok = await withAppendTx(ctx.pool, async (tx) => {
      const item = await one(
        tx,
        `SELECT * FROM desk_items WHERE id=$1 AND status='open' AND routed_agent_id=$2 FOR UPDATE`,
        [r.id, r.routed_agent_id],
      );
      if (!item) return false;
      const open = await one(
        tx,
        `SELECT 1 FROM shifts WHERE (desk_item_id=$1 OR (agent_id=$2 AND kind='question')) AND status <> 'ended' LIMIT 1`,
        [r.id, r.routed_agent_id],
      );
      if (open) return false;
      await ctx.store.append(
        [
          {
            streamId: streamId.desk(r.id),
            event: {
              type: 'QuestionShiftDispatched',
              payload: {
                deskItemId: r.id,
                shiftId,
                agentId: r.routed_agent_id,
                workstationId: r.ws_id,
                ...(account && account.key !== MAIN_ACCOUNT ? { accountKey: account.key } : {}),
                ...(opts.reserved ? { reserved: true } : {}),
              },
            },
            actor: SYSTEM_ACTOR,
            scope: orgScope(item.org_id),
          },
        ],
        { tx },
      );
      return true;
    });
    busy.add(r.routed_agent_id);
    if (!ok) continue;
    started.push({ deskItemId: r.id, shiftId, agentId: r.routed_agent_id, workstationId: r.ws_id });
    endpoints.add(r.ws_id, ident);
    const built = await buildQuestionShiftStart(ctx, r.id, shiftId);
    if (built)
      await sendShiftStartMessage(ctx, r.ws_id, await withCommitAs(ctx, built, r.ws_id), ctx.clock.now());
  }
  if (normal) await reconcileQuestionWaits(ctx, shiftWaits);
  return started;
}

/**
 * Stores why open questions wait: `shift_limit` for `waits` (next to start, the agent's workstation full), none for
 * every other open item that still has a reason (it started, moved on, or dropped out of the pass: offline, paused).
 */
async function reconcileQuestionWaits(ctx: Ctx, waits: Set<string>): Promise<void> {
  const list = await rows(
    ctx.pool,
    `SELECT id, wait_reason FROM desk_items
      WHERE status = 'open' AND (wait_reason IS NOT NULL OR id = ANY($1::uuid[]))`,
    [[...waits]],
  );
  for (const r of list) {
    const want = waits.has(r.id) ? 'shift_limit' : null;
    if ((r.wait_reason ?? null) !== want) await recordQuestionWait(ctx, r.id, want);
  }
}

/** Appends `QuestionWaiting` when the stored reason of an open item changes (never on a repeat). */
async function recordQuestionWait(ctx: Ctx, deskItemId: string, reason: 'shift_limit' | null): Promise<void> {
  await withAppendTx(ctx.pool, async (tx) => {
    const cur = await one(
      tx,
      `SELECT org_id, routed_to, wait_reason FROM desk_items WHERE id=$1 AND status='open' FOR UPDATE`,
      [deskItemId],
    );
    if (!cur || (cur.wait_reason ?? null) === reason) return;
    if (reason && cur.routed_to !== 'agent') return;
    await ctx.store.append(
      [
        {
          streamId: streamId.desk(deskItemId),
          event: { type: 'QuestionWaiting', payload: { deskItemId, reason } },
          actor: SYSTEM_ACTOR,
          scope: orgScope(cur.org_id),
        },
      ],
      { tx },
    );
  });
}

/** A blocking question routed to an agent that is still open after this long goes on (to the CEO, then the owner). */
export const BLOCKED_QUESTION_ESCALATE_MS = 20 * 60_000;
/** ...or after this many question shifts that ended without an answer (rejected by the runner, crashed, timed out). */
export const BLOCKED_QUESTION_MAX_MISSES = 3;

/**
 * Blocking questions routed to an agent are invisible to the owner, so one nobody answers must not wait forever. A blocking
 * item that is still open `BLOCKED_QUESTION_ESCALATE_MS` after it was routed, or after `BLOCKED_QUESTION_MAX_MISSES`
 * question shifts that did not answer it, is passed on by the system (`QuestionEscalated` with a note): to the CEO when the
 * organization has an active one and the item is not with it yet, else to the owner's desk. An item of a paused project
 * goes on at once: the pause stops every question shift and CEO wake of the project, so neither the agent nor the CEO could
 * ever take it up, and the card would stay blocked without anybody prompted (GWP-20). It goes to the owner's desk.
 * Returns how many items were passed on.
 */
export async function blockedQuestionPass(ctx: Ctx): Promise<number> {
  const now = ctx.clock.now();
  const cutoff = new Date(now.getTime() - BLOCKED_QUESTION_ESCALATE_MS);
  const due = await rows<{ id: string; paused: boolean; misses: number; aged: boolean }>(
    ctx.pool,
    `SELECT d.id, (dp.paused_at IS NOT NULL) AS paused,
            (SELECT count(*)::int FROM shifts s WHERE s.desk_item_id = d.id AND s.agent_id = d.routed_agent_id
               AND s.status = 'ended' AND s.outcome IS DISTINCT FROM 'reported') AS misses,
            (d.updated_at < $1) AS aged
       FROM desk_items d LEFT JOIN projects dp ON dp.id = d.project_id
       JOIN organizations po ON po.id = d.org_id AND po.status IN ('trial','active')
      WHERE d.status = 'open' AND d.routed_to = 'agent' AND d.blocking
        AND NOT EXISTS (SELECT 1 FROM shifts s WHERE s.desk_item_id = d.id AND s.status <> 'ended')
        -- GWP-615: an item carried by an open colleague consultation has no question shift; its deadline moves it on.
        AND NOT EXISTS (SELECT 1 FROM consultations c WHERE c.desk_item_id = d.id AND c.status <> 'ended')
      ORDER BY d.created_at, d.id`,
    [cutoff],
  );
  let n = 0;
  for (const r of due) {
    const misses = Number(r.misses);
    if (!r.paused && !r.aged && misses < BLOCKED_QUESTION_MAX_MISSES) continue;
    const why = r.paused
      ? 'the project is paused, so the question was never dispatched'
      : misses >= BLOCKED_QUESTION_MAX_MISSES
        ? `${misses} question shifts ended without an answer`
        : `no answer within ${BLOCKED_QUESTION_ESCALATE_MS / 60_000} minutes`;
    const done = await escalateStalled(ctx, r.id, why, { toDesk: r.paused });
    if (done) n++;
  }
  return n;
}

/** The item goes on to the next step (the system passes it on). Also the question clock's guard (`ceo/question-clock.ts`). */
export async function escalateStalled(
  ctx: Ctx,
  deskItemId: string,
  why: string,
  opts: { toDesk?: boolean } = {},
): Promise<boolean> {
  return withAppendTx(ctx.pool, async (tx) => {
    const item = await one(
      tx,
      `SELECT * FROM desk_items WHERE id=$1 AND status='open' AND routed_to='agent' FOR UPDATE`,
      [deskItemId],
    );
    if (!item) return false;
    // GWP-615: a colleague consultation carries the item; its own end moves the question on.
    const carried = await one(
      tx,
      `SELECT 1 FROM consultations WHERE desk_item_id=$1 AND status <> 'ended' LIMIT 1`,
      [deskItemId],
    );
    if (carried) return false;
    const to = (await one(tx, 'SELECT name, role_key FROM agents WHERE id=$1', [item.routed_agent_id])) as
      | Row
      | undefined;
    const { events } = await escalateEvents(
      ctx,
      tx,
      item,
      null,
      `${to ? `${to.name} (${to.role_key})` : 'The agent'} could not take it: ${why}`,
      opts,
    );
    await ctx.store.append(events, { tx });
    return true;
  });
}

/** Question shifts the runner never reported on (a lost connection) end after their maximum duration plus slack. */
async function endStaleShifts(ctx: Ctx, now: Date): Promise<void> {
  const cutoff = new Date(now.getTime() - QUESTION_MAX_SHIFT_MINUTES * 60_000 - OVERRUN_SLACK_MS);
  const stale = await rows(
    ctx.pool,
    `SELECT id FROM shifts WHERE kind='question' AND status <> 'ended' AND started_at < $1`,
    [cutoff],
  );
  for (const s of stale) {
    await withAppendTx(ctx.pool, async (tx) => {
      const shift = await one(tx, `SELECT * FROM shifts WHERE id=$1 AND status <> 'ended'`, [s.id]);
      if (shift) await ctx.store.append(endQuestionShift(shift, 'lost'), { tx });
    });
  }
}
