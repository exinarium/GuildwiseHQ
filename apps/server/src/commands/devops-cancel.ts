import {
  DEVOPS_REQUEST_TERMINAL,
  type DevOpsCancelSource,
  type DevOpsRequestActionResponse,
  isOrgManager,
  streamId,
} from '@aom/shared';
import { orgRoleOf } from '../auth/org-context.ts';
import type { AuthSession } from '../auth/sessions.ts';
import type { Ctx } from '../context.ts';
import { one, type Row, rows } from '../db/sql.ts';
import { afterCommit, type Tx, withAppendTx } from '../db/tx.ts';
import { conflict, forbidden, notFound } from '../errors.ts';
import type { AppendInput } from '../eventstore/types.ts';
import { enqueueRunnerCommand } from '../runner-gateway/commands-queue.ts';
import { cardMessage, orgScope, runnerActor, SYSTEM_ACTOR, userActor } from './common.ts';
import { getDevOpsRequest, retryBlockedReason, switchItemOnLeave, threadMessage } from './devops.ts';
import { deliver } from './workstation-setup.ts';

export interface CancelBy {
  kind: 'user' | 'workstation' | 'system';
  userId?: string;
  name: string;
}

const PLACE: Record<DevOpsCancelSource, string> = {
  card: 'from the card page',
  desk: 'from the Desk',
  list: 'from the DevOps requests list',
  approvals: 'from the Approvals page',
  workstation: 'on the computer with the deny command of the Guildwise app',
  devops: 'by the DevOps engineer',
  ceo: 'by Ada, who filed it',
  system: 'by the server',
};

/** The sentence the request thread and the card show. */
export function cancelledSentence(
  by: CancelBy,
  source: DevOpsCancelSource,
  reason?: 'no_longer_needed',
  note?: string,
): string {
  if (reason === 'no_longer_needed')
    return `Closed by ${by.name}: no longer needed.${note ? ` Checked: ${note.replace(/\s+/g, ' ').trim().replace(/\.$/, '')}.` : ''} Nothing was run for it; Retry asks again.`;
  return `Cancelled by ${by.name} (${PLACE[source]}). Nothing more runs for this request; Retry asks again.`;
}

/**
 * Who may cancel or retry: the workstation's own user or an Owner/Admin of the request's organization (as for rejecting
 * an approval). A member of the organization without the right gets 403, anyone else 404.
 */
async function loadForAction(tx: Tx, user: AuthSession['user'], id: string): Promise<Row> {
  const r = await one(
    tx,
    `SELECT r.*, w.user_id AS ws_user_id, w.name AS workstation_name FROM devops_requests r
       JOIN workstations w ON w.id = r.workstation_id WHERE r.id=$1 FOR UPDATE OF r`,
    [id],
  );
  if (!r) throw notFound('request not found');
  const role = await orgRoleOf(tx, user.id, r.org_id);
  if (r.ws_user_id !== user.id && !isOrgManager({ orgRole: role })) {
    if (role)
      throw forbidden(
        "only the computer's user or an Owner or Admin can cancel or retry this DevOps request",
      );
    throw notFound('request not found');
  }
  return r;
}

/**
 * The one close path of a DevOps request: the web Cancel, the terminal deny (through `shift.rejected`) and later the
 * DevOps engineer's own "no longer needed". Runs inside the caller's append transaction; the request must be open.
 */
export async function cancelDevopsRequestIn(
  ctx: Ctx,
  tx: Tx,
  r: Row,
  by: CancelBy,
  source: DevOpsCancelSource,
  opts: {
    reason?: 'no_longer_needed';
    note?: string;
    notifyRunner?: boolean;
    /** The reporting shift closed the request itself: it ends on its own (no ShiftEnded, no stop). */
    keepShiftId?: string;
    /** False: the card thread gets no line of its own (the caller already said why). */
    cardNote?: boolean;
  } = {},
): Promise<void> {
  const sentence = cancelledSentence(by, source, opts.reason, opts.note);
  const actor = by.userId ? userActor(by.userId) : SYSTEM_ACTOR;
  const events: AppendInput[] = [
    {
      streamId: streamId.thread(r.id),
      event: {
        type: 'DevOpsRequestCancelled',
        payload: {
          requestId: r.id,
          by: { kind: by.kind, ...(by.userId ? { userId: by.userId } : {}), name: by.name },
          source,
          ...(opts.reason ? { reason: opts.reason } : {}),
          ...(opts.note ? { note: opts.note } : {}),
        },
      },
      actor,
      scope: orgScope(r.org_id),
    },
    threadMessage(r.thread_id, r.org_id, { kind: 'system' }, 'system', sentence),
  ];
  if (r.card_id && opts.cardNote !== false) {
    const card = await one(tx, 'SELECT id, org_id, project_id FROM cards WHERE id=$1', [r.card_id]);
    if (card)
      events.push(
        cardMessage(
          card,
          { kind: 'system' },
          'system',
          `DevOps request "${String(r.summary).slice(0, 120)}": ${sentence}`,
        ),
      );
  }
  // The open shift of the request ends now (its slot is free at once); the runner's own report for it is absorbed.
  let shiftId: string | undefined;
  if (r.shift_id && r.shift_id !== opts.keepShiftId) {
    const s = await one(
      tx,
      `SELECT id, org_id, agent_id, card_id, workstation_id FROM shifts WHERE id=$1 AND status <> 'ended'`,
      [r.shift_id],
    );
    if (s) {
      shiftId = s.id as string;
      events.push({
        streamId: streamId.shift(s.id),
        event: {
          type: 'ShiftEnded',
          payload: {
            shiftId: s.id,
            agentId: s.agent_id,
            ...(s.card_id ? { cardId: s.card_id } : {}),
            outcome: 'stopped',
            durationMs: 0,
            usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
            guardViolations: [],
          },
        },
        actor: runnerActor(s.workstation_id),
        scope: orgScope(s.org_id),
      });
    }
  }
  // Desk items about the request: its approval item and the held-item notice(s).
  // A shared switch item (A12.3) stays open while other requests still wait on it; it is handed to the next request
  // when this one was its primary.
  const deskIds = new Set<string>();
  const keepOpen = new Set<string>();
  const ap = r.approval as { deskItemId?: string } | null;
  if (ap?.deskItemId) {
    if ((await switchItemOnLeave(ctx, tx, ap.deskItemId, r.id)) === 'keep') keepOpen.add(ap.deskItemId);
    else deskIds.add(ap.deskItemId);
  }
  for (const d of await rows(
    tx,
    `SELECT id FROM desk_items WHERE status='open' AND data->>'devopsRequestId' = $1`,
    [r.id],
  ))
    if (!keepOpen.has(d.id as string)) deskIds.add(d.id as string);
  for (const id of deskIds) {
    const item = await one(
      tx,
      `SELECT org_id, project_id, status FROM desk_items WHERE id=$1 AND status='open'`,
      [id],
    );
    if (!item) continue;
    events.push({
      streamId: streamId.desk(id),
      event: {
        type: 'DeskItemResolved',
        payload: {
          deskItemId: id,
          resolution: 'acknowledged',
          note: sentence,
          by: by.userId ? { kind: 'user', userId: by.userId } : { kind: 'system' },
        },
      },
      actor,
      scope: orgScope(item.org_id),
    });
  }
  await ctx.store.append(events, { tx });
  if (opts.notifyRunner !== false)
    await enqueueRunnerCommand(tx, r.workstation_id, 'devops.cancel', {
      requestId: r.id,
      attempt: r.attempt ?? 1,
      by: by.name,
      ...(shiftId ? { shiftId } : {}),
      ...(opts.reason ? { reason: opts.reason } : {}),
      ...(opts.keepShiftId ? { keepShiftId: opts.keepShiftId } : {}),
    });
  afterCommit(tx, () => {
    if (shiftId) ctx.services.gateway.stopShift(r.workstation_id, shiftId, 'manager');
    if (opts.notifyRunner !== false) deliver(ctx, [r.workstation_id]);
    ctx.services.dispatcher.trigger();
  });
}

/** `POST /api/devops/requests/:id/cancel`: idempotent (a second cancel is a no-op with a message). */
export async function cancelDevOpsRequest(
  ctx: Ctx,
  user: AuthSession['user'],
  id: string,
  body: { source: 'card' | 'desk' | 'list' | 'approvals'; note?: string },
): Promise<DevOpsRequestActionResponse> {
  const message = await withAppendTx(ctx.pool, async (tx) => {
    const r = await loadForAction(tx, user, id);
    if ((DEVOPS_REQUEST_TERMINAL as readonly string[]).includes(r.status)) {
      return r.status === 'cancelled'
        ? `This request is already cancelled (by ${r.cancelled_by_name ?? 'someone'}).`
        : `This request is already ${r.status}; there is nothing to cancel.`;
    }
    await cancelDevopsRequestIn(
      ctx,
      tx,
      r,
      { kind: 'user', userId: user.id, name: user.displayName },
      body.source,
      body.note ? { note: body.note } : {},
    );
    return null;
  });
  const detail = await getDevOpsRequest(ctx, user.id, id);
  return {
    request: detail.request,
    changed: message === null,
    message: message ?? 'Cancelled. The computer drops it.',
  };
}

/** `POST /api/devops/requests/:id/retry`: the same request, a new attempt. Approves nothing. */
export async function retryDevOpsRequest(
  ctx: Ctx,
  user: AuthSession['user'],
  id: string,
  body: { source: 'card' | 'desk' | 'list' | 'approvals' },
): Promise<DevOpsRequestActionResponse> {
  await withAppendTx(ctx.pool, async (tx) => {
    const r = await loadForAction(tx, user, id);
    if (!['failed', 'cancelled'].includes(r.status))
      throw conflict(
        'not_retryable',
        `Only a failed or cancelled request can be retried; this one is ${r.status}.`,
      );
    const extra = await one(
      tx,
      `SELECT a.status AS agent_status, w.status AS workstation_status,
              (SELECT e.id FROM run_environments e WHERE e.devops_request_id = r.id LIMIT 1) AS env_id
         FROM devops_requests r JOIN agents a ON a.id = r.devops_agent_id JOIN workstations w ON w.id = r.workstation_id
        WHERE r.id=$1`,
      [id],
    );
    const blocked = retryBlockedReason({ ...r, ...(extra ?? {}) });
    if (blocked) throw conflict('retry_blocked', blocked);
    const attempt = (r.attempt ?? 1) + 1;
    const text = `Retried by ${user.displayName} (${PLACE[body.source]}): attempt ${attempt}. Nothing was approved by the retry; anything that needs a yes is asked again.`;
    const events: AppendInput[] = [
      {
        streamId: streamId.thread(r.id),
        event: {
          type: 'DevOpsRequestRetried',
          payload: {
            requestId: r.id,
            by: user.id,
            byName: user.displayName,
            source: body.source,
            attempt,
          },
        },
        actor: userActor(user.id),
        scope: orgScope(r.org_id),
      },
      threadMessage(r.thread_id, r.org_id, { kind: 'system' }, 'system', text),
    ];
    if (r.card_id) {
      const card = await one(tx, 'SELECT id, org_id, project_id FROM cards WHERE id=$1', [r.card_id]);
      if (card)
        events.push(
          cardMessage(
            card,
            { kind: 'system' },
            'system',
            `DevOps request "${String(r.summary).slice(0, 120)}": ${text}`,
          ),
        );
    }
    await ctx.store.append(events, { tx });
    afterCommit(tx, () => ctx.services.dispatcher.trigger());
  });
  const detail = await getDevOpsRequest(ctx, user.id, id);
  return {
    request: detail.request,
    changed: true,
    message: 'Retrying: a new DevOps shift starts for this request.',
  };
}
