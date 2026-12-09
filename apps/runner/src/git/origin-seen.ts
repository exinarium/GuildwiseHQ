import { isSafeGitRef } from '@aom/shared';
import { cloneKey } from './pushable-tips.ts';

/**
 * Origin tips the runner itself learned: ls-remote answers and its own pushes. In memory only, keyed by the clone (its
 * common git dir), so a clone and its worktrees share one record. Never fed from a ref, a reflog or FETCH_HEAD of the
 * shared clone (sessions can write all three). A restart loses the record: fewer tips then count as origin's, which is
 * the fail-closed direction.
 */
export interface SeenTip {
  branch: string;
  sha: string;
  atMs: number;
  how: 'ls-remote' | 'push';
}

const SHA = /^[0-9a-f]{40,64}$/;
/** At most this many tips are kept per clone (the oldest go first). */
export const ORIGIN_SEEN_MAX = 5000;

const seen = new Map<string, SeenTip[]>();

/** Records origin's tips as the runner learned them. Unsafe branch names and non-shas are ignored. */
export async function noteOriginTips(
  cloneDir: string,
  tips: Iterable<readonly [branch: string, sha: string | null | undefined]>,
  how: SeenTip['how'],
  atMs = Date.now(),
): Promise<void> {
  const list = [...tips].filter(
    (t): t is readonly [string, string] => typeof t[1] === 'string' && SHA.test(t[1]) && isSafeGitRef(t[0]),
  );
  if (list.length === 0) return;
  const key = await cloneKey(cloneDir).catch(() => null);
  if (!key) return;
  const entries = seen.get(key) ?? [];
  for (const [branch, sha] of list) {
    const last = entries.findLast((e) => e.branch === branch);
    if (last?.sha === sha) {
      last.atMs = atMs;
      continue;
    }
    entries.push({ branch, sha, atMs, how });
  }
  if (entries.length > ORIGIN_SEEN_MAX) entries.splice(0, entries.length - ORIGIN_SEEN_MAX);
  seen.set(key, entries);
}

/** The shas origin had for `cloneDir`, as the runner learned them (optionally only some branches, or since a time). */
export async function originTipsSeen(
  cloneDir: string,
  o: { branches?: readonly string[]; sinceMs?: number } = {},
): Promise<string[]> {
  const key = await cloneKey(cloneDir).catch(() => null);
  if (!key) return [];
  const out = new Set<string>();
  for (const e of seen.get(key) ?? []) {
    if (o.branches && !o.branches.includes(e.branch)) continue;
    if (o.sinceMs !== undefined && e.atMs < o.sinceMs) continue;
    out.add(e.sha);
  }
  return [...out];
}

/** The tip of `branch` the runner learned last from origin for `cloneDir` (null: none learned yet). */
export async function lastOriginTipSeen(cloneDir: string, branch: string): Promise<string | null> {
  const key = await cloneKey(cloneDir).catch(() => null);
  if (!key) return null;
  return (seen.get(key) ?? []).findLast((e) => e.branch === branch)?.sha ?? null;
}

/** Tests: forget everything. */
export function resetOriginSeen(): void {
  seen.clear();
}
