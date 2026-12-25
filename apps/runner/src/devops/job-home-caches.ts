import { lstatSync, realpathSync, renameSync } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { type BoxLevel, boxConfigDir } from '../box/config-dir.ts';
import type { RunnerPaths } from '../paths.ts';
import { formatBytes, removeEntry } from './request-folders.ts';

/**
 * A DevOps job (one request at one box level) has a private dir, `<runner home>/agents/<agentId>/config/<level>/<requestId>`
 * (the "job dir"), with the box's HOME in `home/` and, for opencode, its XDG dirs in `opencode/`. Package installs there
 * leave the package managers' caches behind (above all the pnpm store). They go at the end of every DevOps shift and, for
 * what is left (a runner that was down, a removal that failed), in the DevOps sweep at start and every hour. Only the
 * named cache dirs go here; the box itself resets the whole job dir at every start (GWP-654: `resetBoxDir`), keeping only
 * the resumed session's data (the transcript, opencode's session store, the Gemini CLI's chats), so a resumed job at most
 * downloads its packages again. A job whose session runs is never touched; a link is never
 * followed; nothing outside the job dir is ever removed (the runner's own shared caches are not under `agents/`).
 */

/**
 * The package-manager caches inside a job dir, relative to it: the only paths ever removed. Extend here. Never `home`,
 * `opencode/data` or `opencode/cache` themselves (opencode's session data lives under `opencode/data`).
 */
export const JOB_CACHE_DIRS: readonly string[] = [
  // Claude Code box: HOME = <job dir>/home, no XDG variables
  'home/.local/share/pnpm/store',
  'home/.pnpm-store',
  'home/.cache/pnpm',
  'home/Library/pnpm/store',
  'home/Library/Caches/pnpm',
  'home/.npm/_cacache',
  'home/.cache/yarn',
  'home/Library/Caches/Yarn',
  'home/.yarn/berry/cache',
  // opencode box: XDG_DATA_HOME / XDG_CACHE_HOME under <job dir>/opencode
  'opencode/data/pnpm/store',
  'opencode/cache/pnpm',
  'opencode/cache/yarn',
];

export const JOB_LEVELS: readonly BoxLevel[] = ['inner', 'outer'];
/** A cache moved aside and not removed yet (a removal that failed or was interrupted): the sweep removes it. */
export const CACHE_REMOVING_PREFIX = '.cache-removing-';

const SAFE_ID = /^[A-Za-z0-9-]{1,64}$/;

export interface DetachedCache {
  agentId: string;
  requestId: string;
  level: BoxLevel;
  /** The cache dir relative to the job dir, or `leftover` for an earlier detached cache. */
  rel: string;
  /** Where it is now (`<job dir>/.cache-removing-<tag>-<i>`). */
  path: string;
}

export interface CacheRemoval extends DetachedCache {
  bytes: number;
}

export interface JobCacheResult {
  removed: CacheRemoval[];
  bytes: number;
  /** Paths left alone on purpose (a link, not a folder, outside the job dir), with the reason. */
  skipped: string[];
  /** Removals that failed, with the path: the next sweep tries again. */
  warnings: string[];
}

export interface DetachResult {
  detached: DetachedCache[];
  skipped: string[];
  warnings: string[];
}

const isPlainDir = (st: { isDirectory(): boolean; isSymbolicLink(): boolean }): boolean =>
  st.isDirectory() && !st.isSymbolicLink();

const lstatOrNull = (p: string) => {
  try {
    return lstatSync(p);
  } catch {
    return null;
  }
};

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * Moves every named cache of one job dir aside to `<job dir>/.cache-removing-<tag>-<i>` (sync, so it happens while the
 * caller's "not in use" check still holds). Every component from the job dir down is checked with lstat and must be a
 * plain folder: a link anywhere on the way, or at the cache itself, is skipped and left as it is (never followed, never
 * unlinked). The parent of the cache must resolve to the job dir's own path. Never throws.
 */
export function detachJobCaches(
  jobDir: string,
  tag: string,
  who: { agentId: string; requestId: string; level: BoxLevel },
): DetachResult {
  const out: DetachResult = { detached: [], skipped: [], warnings: [] };
  const jst = lstatOrNull(jobDir);
  if (!jst) return out;
  if (!isPlainDir(jst)) {
    out.skipped.push(`${jobDir}: ${jst.isSymbolicLink() ? 'a link, not followed' : 'not a folder'}`);
    return out;
  }
  let jobReal: string;
  try {
    jobReal = realpathSync(jobDir);
  } catch (err) {
    out.warnings.push(`${jobDir}: ${message(err)}`);
    return out;
  }
  const safeTag = tag.replace(/[^A-Za-z0-9-]/g, '');
  JOB_CACHE_DIRS.forEach((rel, i) => {
    const parts = rel.split('/');
    let cur = jobDir;
    for (const part of parts) {
      cur = join(cur, part);
      const st = lstatOrNull(cur);
      if (!st) return;
      if (!isPlainDir(st)) {
        // a link or file where a folder of the path (or the cache itself) is expected: left alone
        out.skipped.push(`${cur}: ${st.isSymbolicLink() ? 'a link, not followed' : 'not a folder'}`);
        return;
      }
    }
    const target = cur;
    try {
      if (realpathSync(dirname(target)) !== join(jobReal, dirname(rel))) {
        out.skipped.push(`${target}: outside the job dir`);
        return;
      }
    } catch (err) {
      out.warnings.push(`${target}: ${message(err)}`);
      return;
    }
    const to = join(jobDir, `${CACHE_REMOVING_PREFIX}${safeTag}-${i}`);
    if (lstatOrNull(to)) {
      out.warnings.push(`${target}: ${to} is still there`);
      return;
    }
    try {
      renameSync(target, to);
      out.detached.push({ ...who, rel, path: to });
    } catch (err) {
      out.warnings.push(`${target}: ${message(err)}`);
    }
  });
  return out;
}

/** Detaches the caches of one request at both box levels (sync). A bad request id is nothing to do. Never throws. */
export function detachRequestCaches(
  agentDir: string,
  agentId: string,
  requestId: string,
  tag: string,
): DetachResult {
  const out: DetachResult = { detached: [], skipped: [], warnings: [] };
  if (!SAFE_ID.test(requestId)) return out;
  for (const level of JOB_LEVELS) {
    // the folders above the job dir are plain folders too (a link there is never followed)
    const above = [agentDir, join(agentDir, 'config'), join(agentDir, 'config', level)];
    const bad = above.find((p) => {
      const st = lstatOrNull(p);
      return !st || !isPlainDir(st);
    });
    if (bad) {
      if (lstatOrNull(bad)?.isSymbolicLink()) out.skipped.push(`${bad}: a link, not followed`);
      continue;
    }
    const r = detachJobCaches(boxConfigDir(agentDir, level, requestId), tag, { agentId, requestId, level });
    out.detached.push(...r.detached);
    out.skipped.push(...r.skipped);
    out.warnings.push(...r.warnings);
  }
  return out;
}

/** Removes detached caches (never following a link inside them). A failure is a warning naming the path. Never throws. */
export async function removeDetached(
  list: DetachedCache[],
): Promise<{ removed: CacheRemoval[]; bytes: number; warnings: string[] }> {
  const out = { removed: [] as CacheRemoval[], bytes: 0, warnings: [] as string[] };
  for (const d of list) {
    const r = await removeEntry(d.path);
    if (r.error) out.warnings.push(`${d.path}: ${r.error}`);
    else {
      out.removed.push({ ...d, bytes: r.bytes });
      out.bytes += r.bytes;
    }
  }
  return out;
}

/** One log line per job: `<prefix>: agent <id> request <req> (<level>): removed <rel> <size>, ...; freed <size>`. */
export function describeCacheRemovals(prefix: string, removed: CacheRemoval[]): string[] {
  const jobs = new Map<string, CacheRemoval[]>();
  for (const r of removed) {
    const k = `${r.agentId} ${r.requestId} ${r.level}`;
    jobs.set(k, [...(jobs.get(k) ?? []), r]);
  }
  return [...jobs.values()].map((list) => {
    const first = list[0] as CacheRemoval;
    const total = list.reduce((s, r) => s + r.bytes, 0);
    return `${prefix}: agent ${first.agentId} request ${first.requestId} (${first.level}): removed ${list
      .map((r) => `${r.rel} ${formatBytes(r.bytes)}`)
      .join(', ')}; freed ${formatBytes(total)}`;
  });
}

const loggedSkips = new Set<string>();

/** The skips not logged before in this process (the hourly sweep does not repeat the same line). */
export function newSkips(skipped: string[]): string[] {
  const fresh = skipped.filter((s) => !loggedSkips.has(s));
  for (const s of fresh) loggedSkips.add(s);
  return fresh;
}

/**
 * Removes the package caches of every job dir whose job is not in use: `agents/*` → `config` → `inner|outer` →
 * `<requestId>` (plain folders only; links at any of these levels are skipped, the `.guard` and `.launch` siblings are
 * ignored). `inUse` is asked for each job and again right before its caches are moved aside; when it throws the job is
 * kept. Leftovers of an earlier removal go too. Never throws.
 */
export async function sweepJobCaches(
  paths: RunnerPaths,
  opts: { inUse: (agentId: string, requestId: string) => boolean; tag?: string },
): Promise<JobCacheResult> {
  const out: JobCacheResult = { removed: [], bytes: 0, skipped: [], warnings: [] };
  const inUse = (agentId: string, requestId: string): boolean => {
    try {
      return opts.inUse(agentId, requestId);
    } catch {
      return true;
    }
  };
  const tag = opts.tag ?? `s${Date.now().toString(36)}`;
  const plainDir = async (p: string): Promise<boolean> => {
    const st = await lstat(p).catch(() => null);
    return !!st && isPlainDir(st);
  };
  const ids = await readdir(paths.agents).catch(() => [] as string[]);
  for (const agentId of ids) {
    const config = join(paths.agentDir(agentId), 'config');
    try {
      if (!(await plainDir(paths.agentDir(agentId))) || !(await plainDir(config))) continue;
      for (const level of JOB_LEVELS) {
        const levelDir = join(config, level);
        if (!(await plainDir(levelDir))) continue;
        for (const requestId of await readdir(levelDir).catch(() => [] as string[])) {
          if (!SAFE_ID.test(requestId)) continue;
          const jobDir = join(levelDir, requestId);
          if (!(await plainDir(jobDir))) continue;
          if (inUse(agentId, requestId)) continue;
          // leftovers of an earlier removal (rm unlinks a link there, never follows it)
          for (const name of await readdir(jobDir).catch(() => [] as string[])) {
            if (!name.startsWith(CACHE_REMOVING_PREFIX)) continue;
            if (inUse(agentId, requestId)) break;
            const p = join(jobDir, name);
            const r = await removeEntry(p);
            if (r.error) out.warnings.push(`${p}: ${r.error}`);
            else {
              out.removed.push({ agentId, requestId, level, rel: 'leftover', path: p, bytes: r.bytes });
              out.bytes += r.bytes;
            }
          }
          if (inUse(agentId, requestId)) continue;
          const d = detachJobCaches(jobDir, tag, { agentId, requestId, level });
          out.skipped.push(...d.skipped);
          out.warnings.push(...d.warnings);
          const r = await removeDetached(d.detached);
          out.removed.push(...r.removed);
          out.bytes += r.bytes;
          out.warnings.push(...r.warnings);
        }
      }
    } catch (err) {
      out.warnings.push(`${config}: ${message(err)}`);
    }
  }
  return out;
}
