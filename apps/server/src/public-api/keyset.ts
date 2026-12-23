import { createHash } from 'node:crypto';
import { decodeCursor, encodeCursor, type Page, pageLimit } from '@aom/shared';
import { HttpError } from '../errors.ts';

/**
 * Keyset paging for the Public API lists: one cursor format (position + filter hash), one limit rule. The event feed
 * (`events.list`, `events.stream`) is the one exception: it pages by the public sequence number `after`.
 */

export type Position = (string | number)[];
export type KeyPart = 'time' | 'uuid' | 'text';

/** The SQL for a `time` position part: UTC ISO text with microseconds, so a cursor never loses precision. */
export const keysetTime = (col: string): string =>
  `to_char(${col} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;

const invalid = (): HttpError =>
  new HttpError(400, 'invalid_cursor', 'the cursor cannot be used with this request');

/** The 16-hex hash of the normalised filters of a list: a cursor works only with the filters it was made for. */
export function filterHash(filters: Record<string, unknown>): string {
  const norm = Object.keys(filters)
    .sort()
    .map((k) => [k, filters[k] ?? null]);
  return createHash('sha256').update(JSON.stringify(norm)).digest('hex').slice(0, 16);
}

/**
 * The position a cursor points after (`arity` values, without the filter hash), or null for the first page.
 * An unreadable cursor, one of another shape or one made for other filters is a 400 `invalid_cursor`.
 */
function readCursor(
  raw: string | undefined,
  filters: Record<string, unknown>,
  arity: number,
): Position | null {
  if (raw === undefined || raw === '') return null;
  const pos = decodeCursor(raw);
  if (!pos || pos.length !== arity + 1 || pos[arity] !== filterHash(filters)) throw invalid();
  return pos.slice(0, arity);
}

/** The cursor that continues a list after `position` (for a list shown in part elsewhere, such as a board column). */
export function keysetCursor(position: Position, filters: Record<string, unknown>): string {
  return encodeCursor([...position, filterHash(filters)]);
}

/** A cursor position that must be a string at `i` (ids and ISO times), else 400. */
export function strAt(pos: Position, i: number): string {
  const v = pos[i];
  if (typeof v !== 'string') throw invalid();
  return v;
}

/** An id that must be a uuid (it goes into SQL as a uuid), else 400. */
export function uuidAt(pos: Position, i: number): string {
  const v = strAt(pos, i);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)) throw invalid();
  return v;
}

/**
 * What a keyset fetch returns: up to `limit + 1` rows (the extra row only says there is more), or the rows with its own
 * `more` probe. `resumeAt` is where the next page starts when the fetch scanned rows it did not return (rows filtered
 * out after the query); without it the next page starts after the last row returned.
 */
export type Fetched<T> = T[] | { rows: T[]; more: boolean; resumeAt?: Position | null };

function pageOf<T>(
  fetched: Fetched<T>,
  limit: number,
  positionOf: (t: T) => Position,
  filters: Record<string, unknown>,
): Page<T> {
  const list = Array.isArray(fetched) ? fetched : fetched.rows;
  const data = list.slice(0, limit);
  const last = data[data.length - 1];
  let next: Position | null = null;
  if (list.length > limit && last) next = positionOf(last);
  else if (!Array.isArray(fetched) && fetched.more)
    next = fetched.resumeAt ?? (last ? positionOf(last) : null);
  return { data, nextCursor: next ? keysetCursor(next, filters) : null };
}

/** Comparator for `[sortValue, id]` pairs, in the direction of the list. */
export function byPosition<T>(positionOf: (t: T) => [string, string], desc: boolean): (a: T, b: T) => number {
  return (x, y) => {
    const [a, b] = [positionOf(x), positionOf(y)];
    const c = a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0;
    return desc ? -c : c;
  };
}

/**
 * One page of a keyset list: reads the limit and the cursor (checked against `shape` and the filters), asks `fetch` for
 * up to `limit + 1` rows strictly after the position (null: the first page) and makes the next cursor from the last row.
 * Every Public API list pages through here; a `time` position part is microsecond text (see `keysetTime`).
 */
export async function keysetPage<T>(
  q: { cursor?: string | undefined; limit?: unknown },
  spec: { filters: Record<string, unknown>; shape: readonly KeyPart[]; positionOf: (row: T) => Position },
  fetch: (after: Position | null, take: number) => Promise<Fetched<T>>,
): Promise<Page<T>> {
  const limit = pageLimit(q.limit);
  const after = readCursor(q.cursor, spec.filters, spec.shape.length);
  if (after)
    spec.shape.forEach((kind, i) => {
      if (kind === 'uuid') uuidAt(after, i);
      else if (!TIME.test(strAt(after, i)) && kind === 'time') throw invalid();
    });
  return pageOf(await fetch(after, limit + 1), limit, spec.positionOf, spec.filters);
}

/**
 * One page of a list already in memory, sorted by `byPosition(positionOf, desc)` on `[sortValue, id]`: rows at or
 * before the cursor are skipped, so a changed list never repeats or skips a row.
 */
export function keysetSorted<T>(
  q: { cursor?: string | undefined; limit?: unknown },
  spec: { filters: Record<string, unknown>; positionOf: (t: T) => [string, string]; desc: boolean },
  sorted: T[],
): Promise<Page<T>> {
  return keysetPage(
    q,
    { filters: spec.filters, shape: ['text', 'text'], positionOf: spec.positionOf },
    async (after, take) => {
      if (!after) return sorted.slice(0, take);
      const a: [string, string] = [strAt(after, 0), strAt(after, 1)];
      return sorted
        .filter((t) => {
          const [s, id] = spec.positionOf(t);
          const c = s < a[0] ? -1 : s > a[0] ? 1 : id < a[1] ? -1 : id > a[1] ? 1 : 0;
          return spec.desc ? c < 0 : c > 0;
        })
        .slice(0, take);
    },
  );
}
