import { lstatSync, renameSync } from 'node:fs';
import { lstat, readdir, realpath, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { SCRATCH_CLONE_DIR } from '../git/scratch-clone.ts';
import type { RunnerPaths } from '../paths.ts';
import { measure } from '../sandbox/scratch.ts';

/**
 * A DevOps request works in `<runner home>/agents/<agentId>/devops/<requestId>/`; a conflict request also gets a full
 * scratch clone of the repository in `clone/` there. The clone is removed at the end of every shift (after the runner
 * read the resolution from it); the request folder stays (it marks the request as seen and is reused on handover and
 * resume). A sweep at start and every hour removes what is left: clones older than a day, leftovers of an interrupted
 * removal and request folders nobody touched for three days. Nothing is ever followed through a link, and nothing
 * outside `devops/` is removed.
 */

export const DEVOPS_DIR = 'devops';
export const CLONE_REMOVING_PREFIX = 'clone.removing-';
export const DEVOPS_CLONE_MAX_AGE_MS = 24 * 3_600_000;
export const DEVOPS_REQUEST_MAX_AGE_MS = 72 * 3_600_000;
export const DEVOPS_SWEEP_INTERVAL_MS = 3_600_000;

export interface FolderRemoval {
  agentId: string;
  requestId: string;
  /** clone: a scratch clone; request: a whole request folder; link: a link or file; leftover: an interrupted removal. */
  what: 'clone' | 'request' | 'link' | 'leftover';
  path: string;
  bytes: number;
}

export interface DevopsSweepResult {
  removed: FolderRemoval[];
  bytes: number;
  warnings: string[];
}

export const formatBytes = (n: number): string =>
  n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GB` : `${Math.round(n / (1024 * 1024))} MB`;

/**
 * Moves `<requestDir>/clone` aside to `clone.removing-<tag>` (sync and atomic, so a later shift of the same request can
 * make its own clone at once). A link is renamed as a link. Returns the new path, null when there is no clone.
 * Throws when the rename fails (the caller logs it; the sweep removes the clone later).
 */
export function detachScratchClone(requestDir: string, tag: string): string | null {
  const clone = join(requestDir, SCRATCH_CLONE_DIR);
  try {
    lstatSync(clone);
  } catch {
    return null;
  }
  const to = join(requestDir, `${CLONE_REMOVING_PREFIX}${tag.replace(/[^A-Za-z0-9-]/g, '')}`);
  renameSync(clone, to);
  return to;
}

/** Measures (lstat only) and removes one entry: a folder recursively, a link or file by unlinking it. Never throws. */
export async function removeEntry(path: string): Promise<{ bytes: number; error?: string }> {
  const st = await lstat(path).catch(() => null);
  if (!st) return { bytes: 0 };
  const m = await measure(path, st).catch(() => ({ bytes: 0, newest: 0 }));
  try {
    // rm unlinks a symlink and never follows it, also inside the tree
    await rm(path, { recursive: true, force: true, maxRetries: 2 });
    return { bytes: m.bytes };
  } catch (err) {
    return { bytes: 0, error: err instanceof Error ? err.message : String(err) };
  }
}

export function describeRemovals(prefix: string, removed: FolderRemoval[], bytes: number): string {
  const what = (r: FolderRemoval): string =>
    r.what === 'request'
      ? 'request folder'
      : r.what === 'leftover'
        ? 'leftover clone'
        : r.what === 'link'
          ? `link ${r.path}`
          : 'clone';
  return `${prefix}: removed ${removed.length} (${removed
    .map((r) => `agent ${r.agentId} request ${r.requestId} ${what(r)} ${formatBytes(r.bytes)}`)
    .join('; ')}), freed ${formatBytes(bytes)} in total`;
}

const isPlainDir = (st: { isDirectory(): boolean; isSymbolicLink(): boolean }): boolean =>
  st.isDirectory() && !st.isSymbolicLink();

/**
 * Sweeps every agent's `devops/` folder. Skips every agent `inUse` names (checked again before each removal). Never
 * throws; a removal that fails is a warning and the sweep goes on.
 */
export async function sweepDevopsFolders(
  paths: RunnerPaths,
  opts: {
    inUse: (agentId: string) => boolean;
    now?: number;
    cloneMaxAgeMs?: number;
    requestMaxAgeMs?: number;
  },
): Promise<DevopsSweepResult> {
  const out: DevopsSweepResult = { removed: [], bytes: 0, warnings: [] };
  const now = opts.now ?? Date.now();
  const cloneCutoff = now - (opts.cloneMaxAgeMs ?? DEVOPS_CLONE_MAX_AGE_MS);
  const requestCutoff = now - (opts.requestMaxAgeMs ?? DEVOPS_REQUEST_MAX_AGE_MS);
  const inUse = (id: string): boolean => {
    try {
      return opts.inUse(id);
    } catch {
      return true;
    }
  };
  const ids = await readdir(paths.agents).catch(() => [] as string[]);
  for (const id of ids) {
    try {
      if (inUse(id)) continue;
      const agentDir = paths.agentDir(id);
      const ast = await lstat(agentDir).catch(() => null);
      if (!ast || !isPlainDir(ast)) continue;
      const devops = join(agentDir, DEVOPS_DIR);
      const dst = await lstat(devops).catch(() => null);
      if (!dst || !isPlainDir(dst)) continue;
      const root = await realpath(devops).catch(() => null);
      if (!root) continue;
      // the parent of what goes is still the folder that was listed (not swapped for a link meanwhile)
      const contained = async (target: string, parentReal: string): Promise<boolean> =>
        (await realpath(dirname(target)).catch(() => null)) === parentReal;
      const remove = async (
        target: string,
        parentReal: string,
        item: Omit<FolderRemoval, 'bytes' | 'path'>,
      ) => {
        if (inUse(id)) return;
        if (!(await contained(target, parentReal))) return;
        const r = await removeEntry(target);
        if (r.error) out.warnings.push(`${target}: ${r.error}`);
        else {
          out.removed.push({ ...item, path: target, bytes: r.bytes });
          out.bytes += r.bytes;
        }
      };
      for (const name of await readdir(devops).catch(() => [] as string[])) {
        const entry = join(devops, name);
        const st = await lstat(entry).catch(() => null);
        if (!st) continue;
        if (!isPlainDir(st)) {
          if (st.mtimeMs < requestCutoff)
            await remove(entry, root, { agentId: id, requestId: name, what: 'link' });
          continue;
        }
        const m = await measure(entry, st).catch(() => null);
        if (!m) continue;
        if (m.newest < requestCutoff) {
          await remove(entry, root, { agentId: id, requestId: name, what: 'request' });
          continue;
        }
        for (const inner of await readdir(entry).catch(() => [] as string[])) {
          const p = join(entry, inner);
          if (inner.startsWith(CLONE_REMOVING_PREFIX)) {
            await remove(p, join(root, name), { agentId: id, requestId: name, what: 'leftover' });
            continue;
          }
          if (inner !== SCRATCH_CLONE_DIR) continue;
          const cst = await lstat(p).catch(() => null);
          if (!cst) continue;
          if (!isPlainDir(cst)) {
            await remove(p, join(root, name), { agentId: id, requestId: name, what: 'link' });
            continue;
          }
          const cm = await measure(p, cst).catch(() => null);
          if (cm && cm.newest < cloneCutoff)
            await remove(p, join(root, name), { agentId: id, requestId: name, what: 'clone' });
        }
      }
    } catch (err) {
      out.warnings.push(`${paths.agentDir(id)}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return out;
}
