import { lstatSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';

/**
 * GWP-480: a sandbox that binds over a ref path which no longer exists creates it on the host as its mount point: an empty
 * (often read-only, 0444) file under `refs/`. Git reads an empty loose ref as a broken ref, and every fetch in that
 * repository then fails ("fatal: bad object refs/heads/..."). Git itself never leaves a 0-byte ref (it writes the object
 * name through a `.lock` and a rename), so before each fetch the runner removes the regular 0-byte files under the
 * repository's `refs/`, and only those, and logs every removal.
 *
 * Never touched: anything outside `<common dir>/refs` (`packed-refs`, `HEAD`, a worktree's own refs under
 * `worktrees/<name>/`), folders (also empty ones), symbolic links, non-empty files of any content, a live lock (`*.lock`),
 * the runner's own temp files (`*.gw-<pid>.tmp`) and names starting with a dot (git skips them). A reftable repository
 * has no loose refs and is skipped. The common dir is found with filesystem calls only: git is what fails.
 */
export interface EmptyRefRemoval {
  /** The repository's root folder (a bare repository: its own folder). */
  repo: string;
  /** The ref name, `refs/heads/...`. */
  ref: string;
  /** The absolute path of the removed file. */
  path: string;
}

const MAX_DEPTH = 32;
const SKIPPED_NAME = /^\.|\.lock$|\.gw-\d+\.tmp$/;

const lst = (p: string): ReturnType<typeof lstatSync> | undefined => {
  try {
    return lstatSync(p);
  } catch {
    return undefined;
  }
};

const readSmall = (p: string): string | undefined => {
  try {
    const st = lstatSync(p);
    if (!st.isFile() || st.size > 4096) return undefined;
    return readFileSync(p, 'utf8');
  } catch {
    return undefined;
  }
};

/** The admin dir's common dir: its `commondir` file, or the admin dir itself. */
const commonOfAdmin = (admin: string): string => {
  const c = readSmall(join(admin, 'commondir'))?.trim();
  return c ? resolve(admin, c) : admin;
};

const looksBare = (d: string): boolean =>
  !!lst(join(d, 'HEAD'))?.isFile() && !!lst(join(d, 'objects'))?.isDirectory();

/**
 * The common git dir of the repository `dir` belongs to (a work tree, a linked worktree, a bare repository or a `.git`
 * folder), found by walking up like git does; undefined when there is none.
 */
export function commonGitDirOf(dir: string, gitDir?: string): string | undefined {
  if (gitDir) {
    const g = resolve(dir, gitDir);
    return lst(g)?.isDirectory() ? commonOfAdmin(g) : undefined;
  }
  let d = resolve(dir);
  for (;;) {
    const dot = join(d, '.git');
    const st = lst(dot);
    if (st?.isDirectory()) return commonOfAdmin(dot);
    if (st?.isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(readSmall(dot) ?? '');
      return m?.[1] ? commonOfAdmin(resolve(d, m[1].trim())) : undefined;
    }
    if (looksBare(d)) return commonOfAdmin(d);
    const up = dirname(d);
    if (up === d) return undefined;
    d = up;
  }
}

const rootOf = (common: string): string => (basename(common) === '.git' ? dirname(common) : common);

/** An empty loose ref file as found (read-only): its facts, so a caller can back it up and re-check it. */
export interface EmptyRefFound extends EmptyRefRemoval {
  mode: number;
  mtimeMs: number;
  ino: number;
  dev: number;
}

/**
 * The regular 0-byte files under the `refs/` of the repository `dir` belongs to (see the module comment for what is
 * never listed). Read-only. Never throws.
 */
export function findEmptyLooseRefs(dir: string, opts: { gitDir?: string } = {}): EmptyRefFound[] {
  const found: EmptyRefFound[] = [];
  try {
    const common = commonGitDirOf(dir, opts.gitDir);
    if (!common) return found;
    if (lst(join(common, 'reftable'))) return found;
    const refs = join(common, 'refs');
    if (!lst(refs)?.isDirectory()) return found; // missing, or a symlink: not followed
    const repo = rootOf(common);
    const walk = (folder: string, depth: number): void => {
      if (depth > MAX_DEPTH) return;
      let names: string[];
      try {
        names = readdirSync(folder);
      } catch {
        return;
      }
      for (const name of names) {
        if (SKIPPED_NAME.test(name)) continue;
        const p = join(folder, name);
        const st = lst(p);
        if (!st) continue;
        if (st.isDirectory()) {
          walk(p, depth + 1);
          continue;
        }
        if (!st.isFile() || st.size !== 0) continue;
        const ref = relative(common, p).split(sep).join('/');
        found.push({
          repo,
          ref,
          path: p,
          mode: Number(st.mode) & 0o7777,
          mtimeMs: Number(st.mtimeMs),
          ino: Number(st.ino),
          dev: Number(st.dev),
        });
      }
    };
    walk(refs, 0);
  } catch {
    // a repository that cannot be read is left alone; git reports its own error
  }
  return found;
}

/** Unlinks `f` only when it is still the same empty regular file (a git that just wrote it renamed a new inode in). */
export function unlinkIfStillEmpty(
  f: Pick<EmptyRefFound, 'path' | 'ino' | 'dev'>,
): 'removed' | 'changed' | Error {
  const again = lst(f.path);
  if (!again?.isFile() || again.size !== 0 || again.ino !== f.ino || again.dev !== f.dev) return 'changed';
  try {
    unlinkSync(f.path);
    return 'removed';
  } catch (e) {
    return e as Error;
  }
}

/**
 * Removes the regular 0-byte files under the `refs/` of the repository `dir` belongs to, and only those (see the module
 * comment). Logs one line per removal, and one per file it could not remove. Never throws.
 */
export function removeEmptyLooseRefs(
  dir: string,
  log: (line: string) => void,
  opts: { gitDir?: string } = {},
): EmptyRefRemoval[] {
  const removed: EmptyRefRemoval[] = [];
  for (const f of findEmptyLooseRefs(dir, opts)) {
    const r = unlinkIfStillEmpty(f);
    if (r === 'changed') continue;
    if (r instanceof Error) {
      log(`empty ref file kept: repo ${f.repo} ref ${f.ref} (empty ref file, 0 bytes): ${r.message}`);
      continue;
    }
    removed.push({ repo: f.repo, ref: f.ref, path: f.path });
    log(
      `empty ref file removed: repo ${f.repo} ref ${f.ref} (empty ref file, 0 bytes; a sandbox mount point left behind)`,
    );
  }
  return removed;
}
