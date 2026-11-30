import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { writeFileAtomic } from '../policy/store.ts';

/**
 * card 22 (review 22-3): every folder the runner ever opened for writing in a DevOps outer box (Allow once or Always),
 * by real path, in `<dataDir>/devops-grant-folders.json` (mode 600). The box can write anything there, `.git/config`,
 * hooks and `.gitattributes` of a clone it made included (the guard is a parser, the mount is the boundary). The
 * runner's own git reads a repository's configuration, so it never registers or operates on a clone inside such a
 * folder: the repository scan leaves it out and `aom git --repo` refuses it. A repository the runner needs there is
 * cloned again by the runner itself (repo.clone) in its repository folder.
 */
export const GRANT_RECORD_FILE = 'devops-grant-folders.json';
const MAX = 5000;

/** The real path of `p`, through its nearest existing ancestor when `p` itself does not exist yet. */
const real = (p: string): string => {
  const abs = resolve(p);
  const rest: string[] = [];
  let at = abs;
  for (;;) {
    try {
      return join(realpathSync(at), ...rest.reverse());
    } catch {
      const up = dirname(at);
      if (up === at) return abs;
      rest.push(basename(at));
      at = up;
    }
  }
};

/** The recorded folders (real paths); empty when nothing was recorded or the file cannot be read. */
export function grantFolders(dataRoot: string): string[] {
  try {
    const v = JSON.parse(readFileSync(join(dataRoot, GRANT_RECORD_FILE), 'utf8')) as { folders?: unknown };
    return Array.isArray(v.folders) ? v.folders.filter((f): f is string => typeof f === 'string') : [];
  } catch {
    return [];
  }
}

/** Records a folder the box got opened for writing. Throws when it cannot be recorded (the caller then refuses the grant). */
export function recordGrantFolder(dataRoot: string, folder: string): void {
  const r = real(folder);
  const now = grantFolders(dataRoot);
  if (now.includes(r)) return;
  const folders = [...now, r].slice(-MAX);
  writeFileAtomic(join(dataRoot, GRANT_RECORD_FILE), `${JSON.stringify({ folders }, null, 2)}\n`, 0o600);
}

/** The recorded folder `path` is in (or equal to), compared by real path; null when none. */
export function inGrantFolder(path: string, folders: readonly string[]): string | null {
  if (!folders.length) return null;
  const p = real(path);
  return folders.find((f) => p === f || p.startsWith(`${f}/`)) ?? null;
}

// ---------------------------------------------------------------- the runner's view (set once by the Runner)

let state: { dataRoot: string; repoRoots: () => readonly string[] } | null = null;
let cache: { key: string; folders: string[] } | null = null;

/** The Runner tells this module where its record lives and which code folders it clones into (null: off, tests). */
export function configureDevopsWritten(
  s: { dataRoot: string; repoRoots: () => readonly string[] } | null,
): void {
  state = s;
  cache = null;
}

function recorded(): string[] {
  if (!state) return [];
  let key = 'none';
  try {
    const st = statSync(join(state.dataRoot, GRANT_RECORD_FILE));
    key = `${st.mtimeMs}:${st.size}`;
  } catch {
    // no record yet
  }
  if (cache?.key !== key) cache = { key, folders: key === 'none' ? [] : grantFolders(state.dataRoot) };
  return cache.folders;
}

/** The recorded DevOps write folder `path` is in, or null (also when the runner did not configure the record). */
export function devopsWrittenFolderOf(path: string): string | null {
  return inGrantFolder(path, recorded());
}

/**
 * Review 22-3 B2: a grant folder that is one of the runner's code folders, or contains one, is never opened (DevOps gets
 * only a new folder inside it), so the runner's own clones never land in a folder a box could write.
 */
export function codeFolderRefusal(g: string): string | null {
  if (!state) return null;
  const want = real(g);
  for (const r of state.repoRoots()) {
    const root = real(r);
    if (root === want || root.startsWith(`${want}/`))
      return `${g} is ${root === want ? '' : 'above '}the runner's code folder ${root}: DevOps gets only a new folder inside it`;
  }
  return null;
}

/** Drops a recorded folder that no longer exists (nothing a box wrote is left there); true when it was dropped. */
export function releaseAbsentGrantFolder(dataRoot: string, folder: string): boolean {
  if (existsSync(folder)) return false;
  const now = grantFolders(dataRoot);
  if (!now.includes(folder)) return false;
  writeFileAtomic(
    join(dataRoot, GRANT_RECORD_FILE),
    `${JSON.stringify({ folders: now.filter((f) => f !== folder) }, null, 2)}\n`,
    0o600,
  );
  cache = null;
  return true;
}

/** Where the record lives (null when not configured). */
export const devopsWrittenRoot = (): string | null => state?.dataRoot ?? null;
