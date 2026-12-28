import type { HealthComputer } from '@aom/shared';
import { useEffect, useState } from 'react';

/** How long the web waits for a computer's answer to "Check again" before it says it has not answered yet. */
export const CHECK_ANSWER_TIMEOUT_MS = 60_000;
/** How often an open page reads the report while it waits (a fallback: `preflight.changed` normally brings it). */
export const CHECK_POLL_MS = 2_000;

/** The request a computer shows: its id when its runner takes one, else its time. */
export const requestKey = (c: HealthComputer): string | null => c.check.requestId ?? c.check.requestedAt;

/**
 * The report of `c` answers the request it shows. The same rule as the server's `checkStateOf`, and the only place in
 * the web that decides it: with a request id only the report echoing that id counts (a re-check after a sign-in does
 * not); without one (an older runner) any report the server received after the request. Both times are the server's.
 */
export function answered(c: HealthComputer): boolean {
  if (!c.check.requestedAt || !c.preflight) return false;
  if (c.check.requestId) return c.preflight.answersRequestId === c.check.requestId;
  return Date.parse(c.preflight.checkedAt) >= Date.parse(c.check.requestedAt);
}

/**
 * The computers a "Check again" waits for: asked by this request (their request changed since `before`, the request key
 * per computer id taken before it was sent), or still checking an earlier request (the server skipped them).
 */
export function askedBy(
  before: ReadonlyMap<string, string | null>,
  after: HealthComputer[],
): HealthComputer[] {
  return after.filter((c) => {
    const key = requestKey(c);
    return key !== null && (key !== (before.get(c.id) ?? null) || c.check.state === 'checking');
  });
}

export type CheckPhase = 'idle' | 'checking' | 'no_answer';

/**
 * One computer: `checking` while the server says so and the web has not waited `CHECK_ANSWER_TIMEOUT_MS` since it
 * first saw the request (`seenAt`, browser time), `no_answer` after that or when the server gave up.
 */
export function phaseOf(c: HealthComputer, seenAt: number | undefined, now: number): CheckPhase {
  if (!c.check.requestedAt || answered(c)) return 'idle';
  if (c.check.state === 'timed_out') return 'no_answer';
  if (c.check.state !== 'checking') return 'idle';
  return seenAt !== undefined && now - seenAt >= CHECK_ANSWER_TIMEOUT_MS ? 'no_answer' : 'checking';
}

/** When the web first saw each request (`<computer id>@<request key>` → browser ms), shared by Overview and Computers. */
const firstSeen = new Map<string, number>();
const seenKey = (c: HealthComputer) => `${c.id}@${requestKey(c)}`;

/** Records that the web waits for this computer's request since `at`, unless it already did. */
export function markSeen(c: HealthComputer, at: number): void {
  if (requestKey(c) === null) return;
  const k = seenKey(c);
  if (!firstSeen.has(k)) firstSeen.set(k, at);
}

/** Tests: forget every request seen so far. */
export function resetCheckWatch(): void {
  firstSeen.clear();
}

/** The check phase of each computer by id; re-renders when a waiting computer reaches its time-out. */
export function useCheckPhases(computers: readonly HealthComputer[]): Map<string, CheckPhase> {
  const [, setTick] = useState(0);
  const now = Date.now();
  const phases = new Map<string, CheckPhase>();
  let deadline: number | undefined;
  for (const c of computers) {
    if (c.check.state === 'checking' && !answered(c)) markSeen(c, now);
    const seenAt = firstSeen.get(seenKey(c));
    const phase = phaseOf(c, seenAt, now);
    phases.set(c.id, phase);
    if (phase === 'checking' && seenAt !== undefined) {
      const at = seenAt + CHECK_ANSWER_TIMEOUT_MS;
      deadline = deadline === undefined ? at : Math.min(deadline, at);
    }
  }
  useEffect(() => {
    if (deadline === undefined) return;
    const t = setTimeout(() => setTick((n) => n + 1), Math.max(0, deadline - Date.now()));
    return () => clearTimeout(t);
  }, [deadline]);
  return phases;
}
