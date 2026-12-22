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
export function readCursor(
  raw: string | undefined,
  filters: Record<string, unknown>,
  arity: number,
): Position | null {
  if (raw === undefined || raw === '') return null;
  const pos = decodeCursor(raw);
  if (!pos || pos.length !== arity + 1 || pos[arity] !== filterHash(filters)) throw invalid();
  return pos.slice(0, arity);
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

/** The page of rows fetched with `limit + 1`: the extra row only says there is more. */
export function pageOf<T>(
  rows: T[],
  limit: number,
  positionOf: (t: T) => Position,
  filters: Record<string, unknown>,
): Page<T> {
  const data = rows.slice(0, limit);
  const last = data[data.length - 1];
  return {
    data,
    nextCursor: rows.length > limit && last ? encodeCursor([...positionOf(last), filterHash(filters)]) : null,
  };
}

/**
 * Pages a list already sorted by (sort value, id) in memory. `desc` is the direction of both. The position is
 * `[sortValue, id]`; rows at or before it are skipped, so a changed list never repeats or skips a row.
 */
export function pageSorted<T>(
  sorted: T[],
  opts: {
    limit: number;
    cursor: string | undefined;
    filters: Record<string, unknown>;
    positionOf: (t: T) => [string, string];
    desc: boolean;
  },
): Page<T> {
  const after = readCursor(opts.cursor, opts.filters, 2);
  let rest = sorted;
  if (after) {
    const a: [string, string] = [strAt(after, 0), strAt(after, 1)];
    rest = sorted.filter((t) => {
      const [s, id] = opts.positionOf(t);
      const c = s < a[0] ? -1 : s > a[0] ? 1 : id < a[1] ? -1 : id > a[1] ? 1 : 0;
      return opts.desc ? c < 0 : c > 0;
    });
  }
  return pageOf(rest.slice(0, opts.limit + 1), opts.limit, opts.positionOf, opts.filters);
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
 */
export async function keysetPage<T>(
  q: { cursor?: string | undefined; limit?: unknown },
  spec: { filters: Record<string, unknown>; shape: readonly KeyPart[]; positionOf: (row: T) => Position },
  fetch: (after: Position | null, take: number) => Promise<T[]>,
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
