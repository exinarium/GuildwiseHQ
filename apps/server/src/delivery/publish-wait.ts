import {
  type ComputerWaitComputer,
  type ComputerWaitDto,
  HELD_DENIED_REASON,
  HELD_EXPIRED_REASON,
  NO_ANSWER_AFTER_MS,
} from '@aom/shared';
import type { CommandHold } from '../commands/workstation-holds.ts';

/** The stored publish of the guided setup (`delivery_setup_drafts.last_publish`). */
export interface StoredPublish {
  setupHash: string;
  commandId: string;
  status: 'pending' | 'written' | 'failed';
  error?: string | null;
  at: string;
}

/** What the page shows of a publish: its status, plain error, and what the computer does with it. */
export interface PublishView {
  status: 'pending' | 'written' | 'failed';
  error: string | null;
  wait: ComputerWaitDto | null;
}

export const NOT_PICKED_UP = 'The computer did not pick this up in time. Save again.';
export const SAVE_REFUSED =
  'The save was refused on the computer. Nothing was written. Save again to send it once more.';
export const COMPUTER_REMOVED =
  'The computer was removed before it wrote the steps. Nothing was written. Save again.';
export const SAVE_EXPIRED =
  'The approval on the computer ran out after 24 hours. Nothing was written. Save again to send it once more.';

/**
 * How a publish reads on the page (docs/investigations GWP-855, 4.2). `pending` covers sending, held, writing, not
 * connected and no answer; `failed` covers refused and expired (with a plain error). An open hold is never failed for
 * being older than the write's own deadline: the approval still writes the files. Only an open hold skips it; for a
 * closed one the deadline counts from the close.
 */
export function publishView(input: {
  lp: StoredPublish;
  /** The `runner_commands` row of the publish (null when it is gone). */
  command: { sentAt: Date | null; createdAt: Date | null } | null;
  hold: CommandHold | null;
  /** The command's computer is connected now. */
  online: boolean;
  /** What the viewer may see of that computer when it holds nothing (owner only; null otherwise). */
  computer: ComputerWaitComputer | null;
  now: number;
  ttlMs: number;
}): PublishView {
  const { lp, command, hold, online, now, ttlMs } = input;
  const since = (command?.sentAt ?? command?.createdAt)?.toISOString() ?? lp.at;
  const holdComputer = hold?.computer ?? null;
  const wait = (state: ComputerWaitDto['state'], computer: ComputerWaitComputer | null): ComputerWaitDto => ({
    state,
    since,
    computer,
  });
  if (lp.status === 'written') return { status: 'written', error: lp.error ?? null, wait: null };
  if (lp.status === 'failed') {
    if (hold?.closeReason === 'denied_from_desk' || lp.error === HELD_DENIED_REASON)
      return { status: 'failed', error: SAVE_REFUSED, wait: wait('refused', holdComputer) };
    if (hold?.closeReason === 'expired' || lp.error === HELD_EXPIRED_REASON)
      return { status: 'failed', error: SAVE_EXPIRED, wait: wait('expired', holdComputer) };
    return { status: 'failed', error: lp.error ?? null, wait: null };
  }
  if (hold?.open) return { status: 'pending', error: null, wait: wait('held', holdComputer) };
  if (hold?.closeReason === 'expired')
    return { status: 'failed', error: SAVE_EXPIRED, wait: wait('expired', holdComputer) };
  if (hold?.closeReason === 'denied_from_desk')
    return { status: 'failed', error: SAVE_REFUSED, wait: wait('refused', holdComputer) };
  if (hold) {
    // Closed another way (approved or withdrawn on the computer, lost on a restart): the write's deadline and the
    // one-minute answer count from the close, so a lost hold ends as failed instead of writing for ever.
    if (hold.closeReason === 'workstation_removed')
      return { status: 'failed', error: COMPUTER_REMOVED, wait: null };
    const closedAt = hold.closedAt ? Date.parse(hold.closedAt) : now;
    if (now - closedAt > ttlMs) return { status: 'failed', error: NOT_PICKED_UP, wait: null };
    if (!online) return { status: 'pending', error: null, wait: wait('not_connected', holdComputer) };
    if (now - closedAt >= NO_ANSWER_AFTER_MS)
      return { status: 'pending', error: null, wait: wait('no_answer', holdComputer) };
    return { status: 'pending', error: null, wait: wait('writing', holdComputer) };
  }
  if (now - Date.parse(lp.at) > ttlMs) return { status: 'failed', error: NOT_PICKED_UP, wait: null };
  if (!online) return { status: 'pending', error: null, wait: wait('not_connected', input.computer) };
  if (now - Date.parse(since) >= NO_ANSWER_AFTER_MS)
    return { status: 'pending', error: null, wait: wait('no_answer', input.computer) };
  return { status: 'pending', error: null, wait: wait('sending', input.computer) };
}
