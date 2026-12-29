/**
 * The wording of a wait for a free shift (a DevOps request or a question routed to an agent that is next to start, on a
 * workstation at its shift limit), shared so both say the same.
 */

/** "12 minutes", "less than a minute", "1 minute", "2 hours 5 minutes". */
export function waitedText(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return 'less than a minute';
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  const m = `${rest} minute${rest === 1 ? '' : 's'}`;
  if (hours === 0) return m;
  const h = `${hours} hour${hours === 1 ? '' : 's'}`;
  return rest === 0 ? h : `${h} ${m}`;
}

/** "14:05 UTC": agents read these texts, and the server has no viewer time zone. */
export function utcClock(at: Date): string {
  return `${at.toISOString().slice(11, 16)} UTC`;
}

/** 'waits for a free shift on workstation "devbox", which is at its shift limit (waiting 12 minutes, since 14:05 UTC)' */
export function freeShiftWaitText(w: { workstation: string; since: Date; now: Date }): string {
  return `waits for a free shift on workstation "${w.workstation}", which is at its shift limit (waiting ${waitedText(
    w.now.getTime() - w.since.getTime(),
  )}, since ${utcClock(w.since)})`;
}
