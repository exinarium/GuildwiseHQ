import type { PastedRange } from '@aom/shared';

/** The marks of an owner's message: `data.pasted` and `data.outside` (each absent when there is none). */
export interface MessageMarks {
  pasted?: PastedRange[];
  outside?: unknown;
}

const MAX_RANGES = 50;

/** A re-send whose original is not the sender's message of this thread: there is nothing to copy, so all of it is pasted. */
export const UNKNOWN_ORIGINAL = { body: '', data: {} } as const;

/** The ranges clipped to the body, empty ones dropped. */
function clip(ranges: ReadonlyArray<PastedRange>, length: number): PastedRange[] {
  return ranges
    .map((r) => ({ start: Math.min(r.start, length), end: Math.min(r.end, length) }))
    .filter((r) => r.end > r.start);
}

/** `data.pasted` of the owner's message: the composer's paste ranges, clipped to the body (absent when none). */
export function pastedRanges(
  pasted: ReadonlyArray<PastedRange> | undefined,
  length: number,
): { pasted?: PastedRange[] } {
  const ranges = clip(pasted ?? [], length).slice(0, MAX_RANGES);
  return ranges.length ? { pasted: ranges } : {};
}

/** The stored `data.pasted`: no value is no ranges; a malformed value is `null`. */
function storedRanges(value: unknown): PastedRange[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;
  const out: PastedRange[] = [];
  for (const r of value) {
    const { start, end } = (r ?? {}) as { start?: unknown; end?: unknown };
    if (!Number.isInteger(start) || !Number.isInteger(end) || (start as number) < 0 || (end as number) < 0)
      return null;
    out.push({ start: start as number, end: end as number });
  }
  return out;
}

/** Sorted, with overlapping and touching ranges merged. */
function coalesce(ranges: PastedRange[]): PastedRange[] {
  const sorted = [...ranges].sort((a, b) => a.start - b.start || a.end - b.end);
  const out: PastedRange[] = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && r.start <= last.end) last.end = Math.max(last.end, r.end);
    else out.push({ ...r });
  }
  return out;
}

/**
 * The marks a new owner message gets. Without an original: the composer's ranges. A re-send ("Send again"): the
 * original's marks always apply and the request's ranges may only add to them. Different text from the original: the
 * whole message counts as pasted. `outside` is copied as it is.
 */
export function messageMarks(
  original: { body: string; data: unknown } | null,
  body: string,
  requested: ReadonlyArray<PastedRange> | undefined,
): MessageMarks {
  if (!original) return pastedRanges(requested, body.length);
  const data = (original.data ?? {}) as { pasted?: unknown; outside?: unknown };
  const outside = data.outside ? { outside: data.outside } : {};
  const whole = { pasted: body.length ? [{ start: 0, end: body.length }] : [], ...outside };
  if (body !== original.body) return whole;
  const stored = storedRanges(data.pasted);
  if (stored === null) return whole; // malformed stored marks: fail closed
  const merged = coalesce([...clip(stored, body.length), ...clip(requested ?? [], body.length)]);
  if (merged.length > MAX_RANGES) return whole; // never drop a mark to fit the cap
  return { ...(merged.length ? { pasted: merged } : {}), ...outside };
}
