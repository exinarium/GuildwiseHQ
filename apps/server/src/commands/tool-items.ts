import { streamId } from '@aom/shared';
import type { Ctx } from '../context.ts';
import { one, type Row } from '../db/sql.ts';
import type { Tx } from '../db/tx.ts';
import { afterCommit, withAppendTx } from '../db/tx.ts';
import { conflict } from '../errors.ts';
import { enqueueRunnerCommand } from '../runner-gateway/commands-queue.ts';
import { projectScope, SYSTEM_ACTOR } from './common.ts';
import { environmentRequestEvents } from './workstation-setup.ts';

/*
 * Closing a `tool` Desk item. A tool request is answered on the Desk (the answer is relayed to the computer, which checks
 * it again) or on the computer itself: a local yes or no, the passkey, or a hold that ended there without an answer. Both
 * paths share the effects below, so the setup step waiting on the tool goes on the same way.
 */

/** How a `tool` item ends: approved, declined by the person, or ended on the computer with no answer. */
export type ToolOutcome = 'approved' | 'declined' | 'not_answered';

interface ToolItemData {
  workstationId?: string;
  workstationName?: string;
  requestId?: string;
  needsPasskey?: boolean;
}

const dataOf = (item: Row): ToolItemData => (item.data ?? {}) as ToolItemData;

/**
 * The effects of closing a `tool` item, for the Desk answer (`relay`: the answer is sent to the computer, which checks it
 * again; a tool that needs the computer is refused here) and the computer's own answer alike (nothing to relay: the
 * computer decided). After a yes the project's environment check runs again, so the project goes on with the tool.
 */
export async function toolItemEffectsIn(
  ctx: Ctx,
  tx: Tx,
  item: Row,
  outcome: ToolOutcome,
  opts: { relay: boolean },
): Promise<{ workstationToDeliver?: string }> {
  const d = dataOf(item);
  if (opts.relay && outcome === 'approved' && d.needsPasskey)
    throw conflict('needs_passkey', 'This tool needs your passkey; approve it with the passkey sheet.');
  if (!d.workstationId || !d.requestId || outcome === 'not_answered') return {};
  const out: { workstationToDeliver?: string } = {};
  if (opts.relay) {
    await enqueueRunnerCommand(
      tx,
      d.workstationId,
      outcome === 'approved' ? 'tool.install' : 'tool.decline',
      {
        requestId: d.requestId,
      },
    );
    out.workstationToDeliver = d.workstationId;
  }
  // a setup waiting on this answer goes on at once (the tools step is sent again, or skipped after a Not now)
  if (item.project_id) afterCommit(tx, () => ctx.services.dispatcher.trigger());
  // a no skips the setup's test copy that waits for this tool, and names what is missing
  if (outcome === 'declined' && item.project_id) {
    const { testCopyToolDeclinedIn } = await import('../bootstrap/engine.ts');
    await testCopyToolDeclinedIn(ctx, tx, item);
  }
  // the environment check runs again, so the project goes on with the tool in place
  if (outcome === 'approved' && item.project_id) {
    const events = await environmentRequestEvents(
      ctx,
      tx,
      item.project_id as string,
      d.workstationId,
      'tool_approved',
    );
    if (events.length) await ctx.store.append(events, { tx });
  }
  return out;
}

const NOTE: Record<ToolOutcome, (computer: string) => string> = {
  approved: (c) => `Approved on ${c}.`,
  declined: (c) => `Refused on ${c}.`,
  not_answered: (c) => `Not answered on ${c}.`,
};
const RESOLUTION = { approved: 'approved', declined: 'rejected', not_answered: 'acknowledged' } as const;

/**
 * Closes an open `tool` item with the answer the computer gave (or did not give): the shared effects without a relay,
 * then the resolution. `approved` closes approved; a refusal closes rejected and an unanswered hold closes acknowledged,
 * both of which the waiting setup step reads as declined.
 */
export async function closeToolItemFromComputerIn(
  ctx: Ctx,
  tx: Tx,
  item: Row,
  outcome: ToolOutcome,
  device: 'computer_itself' | 'passkey',
): Promise<void> {
  await toolItemEffectsIn(ctx, tx, item, outcome, { relay: false });
  const computer = dataOf(item).workstationName ?? 'the computer';
  await ctx.store.append(
    [
      {
        streamId: streamId.desk(item.id as string),
        event: {
          type: 'DeskItemResolved',
          payload: {
            deskItemId: item.id as string,
            resolution: RESOLUTION[outcome],
            note: NOTE[outcome](computer),
            by: { kind: 'system' },
            ...(outcome === 'not_answered' ? {} : { device }),
          },
        },
        actor: SYSTEM_ACTOR,
        scope: projectScope(item.org_id as string, item.project_id as string),
      },
    ],
    { tx },
  );
}

export type ToolAnswerResult = 'closed' | 'unknown' | 'not_raiser' | 'already_closed';

/**
 * `tool.answered`: the computer that raised a tool request answered it itself. Only that computer may answer; an
 * unknown request or an item that is already closed is left alone (the runner is acked either way and stops resending).
 */
export async function applyToolAnswer(
  ctx: Ctx,
  workstationId: string,
  msg: { requestId: string; decision: 'approved' | 'refused'; how: 'local' | 'passkey' | 'web' },
): Promise<ToolAnswerResult> {
  const result = await withAppendTx(ctx.pool, async (tx): Promise<ToolAnswerResult> => {
    const item = await one(
      tx,
      `SELECT * FROM desk_items WHERE kind='tool' AND data->>'requestId' = $1
        ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
      [msg.requestId],
    );
    if (!item) return 'unknown';
    if (dataOf(item).workstationId !== workstationId) return 'not_raiser';
    if (item.status !== 'open') return 'already_closed';
    await closeToolItemFromComputerIn(
      ctx,
      tx,
      item,
      msg.decision === 'approved' ? 'approved' : 'declined',
      msg.how === 'passkey' ? 'passkey' : 'computer_itself',
    );
    return 'closed';
  });
  if (result === 'not_raiser')
    ctx.log.warn(
      { requestId: msg.requestId, workstationId },
      'tool.answered from a computer that did not raise the request',
    );
  return result;
}
