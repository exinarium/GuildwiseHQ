import type { ServerToRunnerOf } from '@aom/shared';

/**
 * GWP-159: the log lines of a DevOps shift's start. The server releases a shift that is not accepted within 30 s, so the
 * runner accepts before the slow preparation (the conflict's scratch clone, the card worktree snapshot) and logs how long
 * each part took:
 *
 *   devops accept: shift <id> card <REF|-> conflict <yes|no>: accepted <ms> ms after it was received
 *   devops prepare: shift <id> card <REF|-> conflict <yes|no>: scratch clone <ms> ms|none|failed after <ms> ms, card worktree snapshot <ms> ms
 */

type DevopsMsg = Pick<ServerToRunnerOf<'shift.start'>, 'shiftId' | 'devops'>;

const head = (msg: DevopsMsg): string => {
  const d = msg.devops;
  const ref = d?.card?.ref ?? d?.conflictCard?.ref ?? '-';
  const conflict = d?.conflictCard || d?.conflictRepo ? 'yes' : 'no';
  return `shift ${msg.shiftId} card ${ref} conflict ${conflict}`;
};

const ms = (n: number): string => `${Math.max(0, Math.round(n))} ms`;

/** One line per DevOps shift that sends an accept: from the start message's arrival to the accept. */
export function devopsAcceptLine(msg: DevopsMsg, acceptMs: number): string {
  return `devops accept: ${head(msg)}: accepted ${ms(acceptMs)} after it was received`;
}

/**
 * The preparation after the accept. `clone`: its duration, `'none'` when the shift needs no scratch clone, or how long it
 * ran before it failed. `snapshotMs`: null when the shift ended before the snapshot.
 */
export function devopsPrepareLine(
  msg: DevopsMsg,
  clone: number | 'none' | { failedAfterMs: number },
  snapshotMs: number | null,
): string {
  const c =
    clone === 'none'
      ? 'scratch clone none'
      : typeof clone === 'number'
        ? `scratch clone ${ms(clone)}`
        : `scratch clone failed after ${ms(clone.failedAfterMs)}`;
  return `devops prepare: ${head(msg)}: ${c}${snapshotMs === null ? '' : `, card worktree snapshot ${ms(snapshotMs)}`}`;
}
