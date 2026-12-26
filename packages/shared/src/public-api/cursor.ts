/** Cursor paging for every list of the public API. Cursors are opaque to clients: base64url of a JSON array. */
export const PAGE_DEFAULT_LIMIT = 50;
export const PAGE_MAX_LIMIT = 200;

export function encodeCursor(position: readonly (string | number)[]): string {
  return Buffer.from(JSON.stringify(position), 'utf8').toString('base64url');
}

/** Returns null for anything that is not a cursor this module made (the route answers 400 `invalid_cursor`). */
export function decodeCursor(cursor: string): (string | number)[] | null {
  try {
    const v: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (!Array.isArray(v) || v.length === 0 || v.length > 4) return null;
    if (!v.every((x) => typeof x === 'string' || (typeof x === 'number' && Number.isFinite(x)))) return null;
    return v as (string | number)[];
  } catch {
    return null;
  }
}

/** Clamps a requested limit: missing or not a number gives the default, above the maximum gives the maximum. */
export function pageLimit(raw: unknown): number {
  const n = typeof raw === 'string' ? Number(raw) : typeof raw === 'number' ? raw : Number.NaN;
  if (!Number.isInteger(n) || n < 1) return PAGE_DEFAULT_LIMIT;
  return Math.min(n, PAGE_MAX_LIMIT);
}
