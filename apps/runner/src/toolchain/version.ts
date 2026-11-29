/**
 * `have >= want`, comparing dotted numbers segment by segment (`8` is satisfied by `8.0.100` and `9.0`). Its own module
 * so `sources.ts` can use it without importing `ensure.ts` (which imports `sources.ts`).
 */
export function versionAtLeast(have: string, want: string): boolean {
  const h = have.split('.').map((n) => Number.parseInt(n, 10) || 0);
  const w = want.split('.').map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < w.length; i++) {
    const a = h[i] ?? 0;
    const b = w[i] ?? 0;
    if (a !== b) return a > b;
  }
  return true;
}
