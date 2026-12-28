import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { git } from '../git/git.ts';

/**
 * Claude Code's sandbox protects a handful of dotfiles in the working directory (`.gitconfig`, `.bashrc`, `.vscode`,
 * ...) by mounting /dev/null (or an empty directory) over each of them. A name that does not exist yet is created as the
 * mount point first. When the working directory is read-only (a reviewer's worktree: the sandbox binds it read-only),
 * that creation fails and EVERY Bash command of the shift dies with
 * `bwrap: Can't create file <worktree>/.gitconfig: Read-only file system` (Claude Code 2.1.296 and later; 2.1.295 and
 * before did not mount missing names). An existing name is simply bound over, so the runner creates the missing names
 * (empty) before a read-only shift and removes the ones it made when the shift ends.
 *
 * Verified against Claude Code 2.1.300 with `apps/runner/test/claude-sandbox-real.test.ts` (real binary, real bwrap).
 */
export const SANDBOX_PROTECTED_FILES = [
  '.gitconfig',
  '.gitmodules',
  '.bashrc',
  '.bash_profile',
  '.zshrc',
  '.zprofile',
  '.profile',
  '.ripgreprc',
  // with CLAUDE_CODE_SUBPROCESS_ENV_SCRUB (on by default since 1.10.0) Claude Code 2.1.330 protects these too
  '.github',
  '.mcp.json',
  'scripts',
  '.npmrc',
  '.yarnrc',
  '.yarnrc.yml',
  'bunfig.toml',
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  '.env',
  '.env.local',
  '.env.development',
  '.env.development.local',
  '.env.production',
  '.env.production.local',
  '.env.test',
  '.env.test.local',
] as const;
export const SANDBOX_PROTECTED_DIRS = ['.vscode', '.idea'] as const;
/**
 * With the scrub, Claude Code also mounts over these inside a `.git` DIRECTORY (a standalone repository, such as a PR
 * review checkout; a linked worktree's `.git` is a file and needs none). The runner denies writes to `.git`, so in a
 * read-only shift the mount points must already exist. Only made for read-only shifts: a stale `config.lock` would stop
 * `git config` writes, which a read-only shift never makes.
 */
/**
 * The empty folders Claude Code's scrub start-up makes in the working directory (2.1.330), deepest first: removed at
 * shift end while they are empty (`rmdir` fails on anything with content, so a real `node_modules` or `.claude` stays).
 * They are also mount points: in a working directory that is read-only on disk (a PR review checkout) bwrap cannot make
 * them (`bwrap: Can't mkdir <checkout>/node_modules: Read-only file system`), so `createSandboxPlaceholders` makes the
 * missing ones (shallowest first) before the tree loses its write bit.
 */
export const SCRUB_STUB_DIRS = [
  join('node_modules', '.bin'),
  'node_modules',
  join('.claude', 'commands'),
  join('.claude', 'agents'),
  '.claude',
] as const;
/**
 * `modules` and `hooks` are protected the same way: when one is missing (a repository with no submodules has no
 * `modules`), bwrap makes an empty file as its mount point, which fails in a checkout that is read-only on disk
 * (`bwrap: Can't create file at <checkout>/.git/modules: Read-only file system`). The stub is an empty read-only file,
 * like the one bwrap would make; git only looks inside them for a submodule or a hook, which a read-only shift never runs.
 */
export const SANDBOX_PROTECTED_GIT_FILES = [
  'config.lock',
  'config.worktree.lock',
  'config.worktree',
  'modules',
  'hooks',
] as const;
/** The folders Claude Code mounts over inside a `.git` directory: made empty when missing, removed while still empty. */
export const SANDBOX_PROTECTED_GIT_DIRS = ['worktrees', 'glab-cli'] as const;
/**
 * The scrub keeps its own stub names out of `git status` through `info/exclude`, so Claude Code binds over that file
 * too. A template-less `git init` (the PR review checkout) has no `info/` at all, and in a checkout that is read-only on
 * disk bwrap cannot make the mount point (`bwrap: Can't create file at <checkout>/.git/info/exclude: Read-only file
 * system`). The runner makes `info/` and an empty `exclude` when missing (an empty exclude adds no ignore rule); an
 * existing one is never touched.
 */
export const SANDBOX_PROTECTED_GIT_INFO_FILES = [join('info', 'exclude')] as const;
/**
 * Claude Code's sandbox leaves this empty marker in `info/` after binding over `info/exclude`. In an `info/` the runner
 * made, the cleanup removes it (only while it is an empty regular file) so the folder can go too; elsewhere it is left alone.
 */
export const SANDBOX_GIT_INFO_MARKER = '.claude-sandbox-noreplace';
/**
 * `commondir` is a mount point too, but git reads it: an empty one fails (`fatal: failed to read .../commondir`). The
 * stub points the repository at itself (`.`), which is what a standalone repository means without the file. Made only
 * when missing (a real linked worktree's `commondir` is never touched) and removed only while it still holds exactly this.
 */
export const SANDBOX_COMMONDIR_STUB = '.\n';

/**
 * Names (at the worktree root) of the sandbox mount stubs: the protected files, which show up in `git status` as empty
 * untracked files, and the protected directories. Claude Code's own bwrap makes a missing `.vscode` or `.idea` as an
 * EMPTY FILE (the /dev/null mount point), not a directory, so `git status` lists those too (uat-runner-fixes-3 finding 3:
 * they tripped architect_edited_non_docs; finding 4: the WIP auto-commit committed them).
 */
export const SANDBOX_STUB_NAMES: readonly string[] = [...SANDBOX_PROTECTED_FILES, ...SANDBOX_PROTECTED_DIRS];

/** The blob id of an empty file: what a committed placeholder holds. */
export const EMPTY_BLOB = 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391';

/** A path at the worktree root with a sandbox stub name. */
export const isSandboxStubName = (path: string): boolean => SANDBOX_STUB_NAMES.includes(path);

/**
 * Which shifts work in which worktree right now (the supervisor registers each one). The stubs are shared by every
 * shift in a worktree: one shift ending must not take them from another that is still running in it (they were
 * removed at every shift end, which broke the next Bash call of the other shift).
 */
const worktreeUsers = new Map<string, Set<string>>();

/** When a shift last held or released each worktree (ms), for `usedSince`. */
const worktreeLastUse = new Map<string, number>();

/** Registers `shiftId` as working in `cwd`; returns the release. */
export function holdWorktree(cwd: string, shiftId: string): () => void {
  const key = resolve(cwd);
  const set = worktreeUsers.get(key) ?? new Set<string>();
  set.add(shiftId);
  worktreeUsers.set(key, set);
  worktreeLastUse.set(key, Date.now());
  return () => {
    const s = worktreeUsers.get(key);
    s?.delete(shiftId);
    if (s && s.size === 0) worktreeUsers.delete(key);
    worktreeLastUse.set(key, Date.now());
  };
}

let runnerOps = 0;
/**
 * Runs `fn` with `cwd` registered as in use by the runner's own git work (a finalize or run-start rebase, a worktree being
 * made, an @mention turn): the DevOps card-worktree fence never takes that work for the DevOps engineer's (REVIEW B1).
 */
export async function withWorktreeHeld<T>(cwd: string, what: string, fn: () => Promise<T>): Promise<T> {
  const release = holdWorktree(cwd, `runner:${what}:${++runnerOps}`);
  try {
    return await fn();
  } finally {
    release();
  }
}

/** Does a shift (not the runner's own git work, `runner:` holders) work in `cwd` right now? */
export function heldByShift(cwd: string): boolean {
  const s = worktreeUsers.get(resolve(cwd));
  return !!s && [...s].some((id) => !id.startsWith('runner:'));
}

/** Did any shift work in `cwd` at some point since `sinceMs` (or does one now)? */
export function usedSince(cwd: string, sinceMs: number): boolean {
  const key = resolve(cwd);
  return (worktreeUsers.get(key)?.size ?? 0) > 0 || (worktreeLastUse.get(key) ?? -1) >= sinceMs;
}

/**
 * Drops `id`'s hold on every worktree (a stopped shift's leaked hold, `clear-stopped-shift`); the worktrees it held.
 */
export function dropWorktreeHolder(id: string): string[] {
  const dropped: string[] = [];
  for (const [key, set] of worktreeUsers) {
    if (!set.delete(id)) continue;
    dropped.push(key);
    if (set.size === 0) worktreeUsers.delete(key);
    worktreeLastUse.set(key, Date.now());
  }
  return dropped;
}

/** The ids registered as working in `cwd` right now (shifts, chats and the runner's own git work). */
export function worktreeHolders(cwd: string): string[] {
  return [...(worktreeUsers.get(resolve(cwd)) ?? [])];
}

/** Does a shift other than `shiftId` work in `cwd`? */
export function otherShiftsUse(cwd: string, shiftId: string): boolean {
  const s = worktreeUsers.get(resolve(cwd));
  return !!s && [...s].some((id) => id !== shiftId);
}

/**
 * Does a shift or chat other than `shiftId` work in `cwd`? The runner's own git work (`runner:` holders, such as the
 * hold `ensureWorktree` takes while it prepares the worktree) does not count.
 */
export function otherShiftsWork(cwd: string, shiftId: string): boolean {
  const s = worktreeUsers.get(resolve(cwd));
  return !!s && [...s].some((id) => id !== shiftId && !id.startsWith('runner:'));
}

const isDir = (p: string): boolean => {
  try {
    return lstatSync(p).isDirectory();
  } catch {
    return false;
  }
};

const isEmptyFile = (p: string): boolean => {
  try {
    const st = lstatSync(p);
    return st.isFile() && st.size === 0;
  } catch {
    return false;
  }
};

/** The stub names present in `cwd` as empty files that git does not track: exactly what the sandbox leaves behind. */
export async function untrackedSandboxStubs(cwd: string): Promise<string[]> {
  const out: string[] = [];
  for (const n of SANDBOX_STUB_NAMES) {
    if (!isEmptyFile(join(cwd, n))) continue;
    // a tracked file (even an empty one) is the project's own
    if ((await git(cwd, ['ls-files', '--error-unmatch', '--', n])).exitCode === 0) continue;
    out.push(n);
  }
  return out;
}

/**
 * Placeholders that a commit already put on the branch (an empty file with a stub name tracked at `rev`, like the WIP
 * commit f6179b8 did with `.idea` and `.vscode`). When the sandbox takes one away again, its deletion is not work either.
 */
export async function trackedSandboxStubs(cwd: string, rev = 'HEAD'): Promise<string[]> {
  const r = await git(cwd, ['ls-tree', '-z', rev, '--', ...SANDBOX_STUB_NAMES]);
  if (r.exitCode !== 0) return [];
  const out: string[] = [];
  for (const entry of r.stdout.split('\0')) {
    // <mode> SP <type> SP <object> TAB <path>
    const m = /^100\d{3} blob ([0-9a-f]{40,64})\t(.+)$/.exec(entry);
    if (m && m[1] === EMPTY_BLOB && isSandboxStubName(m[2] as string)) out.push(m[2] as string);
  }
  return out;
}

/** Every sandbox stub `git status` may show in `cwd`: untracked empty stubs, and committed empty placeholders. */
export async function sandboxStubNoise(cwd: string): Promise<string[]> {
  return [...new Set([...(await untrackedSandboxStubs(cwd)), ...(await trackedSandboxStubs(cwd))])];
}

/**
 * `git status --porcelain` lines without the entries for the given stubs: an untracked stub (`??`), and a committed
 * empty placeholder that is gone or was replaced by an empty folder (`D` in the index or the worktree column).
 */
export function withoutSandboxStubs(lines: string[], stubs: readonly string[]): string[] {
  if (stubs.length === 0) return lines;
  const names = new Set(stubs);
  return lines.filter((l) => {
    const t = l.trimEnd();
    if (t.length < 4 || !names.has(t.slice(3))) return true;
    const xy = t.slice(0, 2);
    return !(xy === '??' || xy === ' D' || xy === 'D ');
  });
}

/** Porcelain status lines of `cwd` (untracked files included) minus the sandbox stubs. */
export async function statusLinesWithoutStubs(
  cwd: string,
  /** `gitPrefix`: global options before `status` (devops-box-access: the install-output excludes file). */
  opts: { untracked?: boolean; gitPrefix?: string[] } = {},
): Promise<{ ok: boolean; lines: string[] }> {
  const r = await git(cwd, [
    ...(opts.gitPrefix ?? []),
    'status',
    '--porcelain',
    opts.untracked === false ? '--untracked-files=no' : '--untracked-files=all',
  ]);
  if (r.exitCode !== 0) return { ok: false, lines: [] };
  const lines = r.stdout.split('\n').filter((l) => l.trim());
  return { ok: true, lines: withoutSandboxStubs(lines, await sandboxStubNoise(cwd)) };
}

/**
 * Of `paths` changed between `a` and `b`, the sandbox placeholders: a stub name that is an empty file or absent on
 * both sides (a placeholder committed, or a committed placeholder deleted). They are never work.
 */
export async function placeholderPathsBetween(
  cwd: string,
  a: string,
  b: string,
  paths: Iterable<string>,
  /** git in the repository the commits are read from (default: `cwd`; the private merge repository for the review diff) */
  run: (args: string[]) => Promise<{ stdout: string }> = (args) => git(cwd, args),
): Promise<Set<string>> {
  const out = new Set<string>();
  const candidates = [...paths].filter(isSandboxStubName);
  if (candidates.length === 0) return out;
  const blobs = async (rev: string): Promise<Map<string, string>> => {
    const m = new Map<string, string>();
    const r = await run(['ls-tree', '-z', rev, '--', ...candidates]);
    for (const e of r.stdout.split('\0')) {
      const x = /^\d+ (\w+) ([0-9a-f]{40,64})\t(.+)$/.exec(e);
      if (x) m.set(x[3] as string, x[1] === 'blob' ? (x[2] as string) : `tree:${x[2]}`);
    }
    return m;
  };
  const [ba, bb] = [await blobs(a), await blobs(b)];
  const emptyOrAbsent = (m: Map<string, string>, p: string) => !m.has(p) || m.get(p) === EMPTY_BLOB;
  for (const p of candidates) if (emptyOrAbsent(ba, p) && emptyOrAbsent(bb, p)) out.add(p);
  return out;
}

/** `:(exclude,top)` pathspecs for the given placeholders (none: an empty list). */
export const excludeStubs = (stubs: Iterable<string>): string[] =>
  [...stubs].map((n) => `:(exclude,top,literal)${n}`);

/**
 * Removes the sandbox stubs in `cwd`, whoever made them (our placeholders or Claude Code's own bwrap): empty untracked
 * files and empty directories with the protected names. Tracked and non-empty entries are never touched.
 */
export async function removeSandboxStubs(cwd: string): Promise<string[]> {
  const removed: string[] = [];
  for (const n of await untrackedSandboxStubs(cwd)) {
    try {
      unlinkSync(join(cwd, n));
      removed.push(n);
    } catch {}
  }
  for (const n of [...SANDBOX_PROTECTED_DIRS, ...SCRUB_STUB_DIRS]) {
    try {
      rmdirSync(join(cwd, n)); // fails unless empty
      removed.push(n);
    } catch {}
  }
  await restoreTrackedSandboxStubs(cwd).catch(() => []);
  return removed;
}

/**
 * Puts back the committed empty placeholders that went missing (deleted, or replaced by an empty folder): exactly the
 * empty file the branch already holds, so `git rebase` does not stop on an unstaged deletion (REVIEW S2). Real content is
 * never touched: only names whose committed blob is empty and that are absent or an empty folder now.
 */
export async function restoreTrackedSandboxStubs(cwd: string): Promise<string[]> {
  const restored: string[] = [];
  for (const n of await trackedSandboxStubs(cwd)) {
    const p = join(cwd, n);
    try {
      if (isDir(p)) rmdirSync(p); // fails unless empty
    } catch {
      continue;
    }
    if (existsSync(p)) continue;
    if ((await git(cwd, ['checkout', 'HEAD', '--', n])).exitCode === 0) restored.push(n);
  }
  return restored;
}

/** Creates the missing protected names in `cwd`; returns a function that removes exactly what it created. */
export function createSandboxPlaceholders(cwd: string, shiftId?: string): () => void {
  const files: string[] = [];
  const dirs: string[] = [];
  // best effort, one name at a time: a name that cannot be made (a worktree that cannot be written to) is as before
  const makeFile = (p: string) => {
    try {
      if (existsSync(p)) return;
      closeSync(openSync(p, 'wx', 0o444));
      files.push(p);
    } catch {}
  };
  const makeDir = (p: string) => {
    try {
      if (existsSync(p)) return;
      mkdirSync(p); // never recursive: the parent exists already (made or checked just before)
      dirs.push(p);
    } catch {}
  };
  for (const n of SANDBOX_PROTECTED_FILES) makeFile(join(cwd, n));
  for (const n of SANDBOX_PROTECTED_DIRS) makeDir(join(cwd, n));
  // shallowest first (the list is deepest first); never through a symbolic link, wherever it points
  for (const n of [...SCRUB_STUB_DIRS].reverse()) {
    if (throughLink(cwd, n)) continue;
    makeDir(join(cwd, n));
  }
  const gitDir = join(cwd, '.git');
  let commondir: string | undefined;
  if (isDir(gitDir)) {
    // a template-less `git init` (the PR review checkout) has no info/: the sandbox binds over info/exclude
    if (!throughLink(gitDir, 'info')) {
      makeDir(join(gitDir, 'info'));
      for (const n of SANDBOX_PROTECTED_GIT_INFO_FILES) makeFile(join(gitDir, n));
    }
    for (const n of SANDBOX_PROTECTED_GIT_FILES) makeFile(join(gitDir, n));
    for (const n of SANDBOX_PROTECTED_GIT_DIRS) makeDir(join(gitDir, n));
    const p = join(gitDir, 'commondir');
    try {
      if (!existsSync(p)) {
        // 'wx': never over an existing name, a dangling symbolic link included
        const fd = openSync(p, 'wx', 0o444);
        try {
          writeSync(fd, SANDBOX_COMMONDIR_STUB);
        } finally {
          closeSync(fd);
        }
        commondir = p;
      }
    } catch {}
  }
  return () => {
    // another shift of this worktree still runs: it may be using these as mount points; the last one to end cleans up
    if (shiftId && otherShiftsUse(cwd, shiftId)) return;
    for (const p of files) {
      try {
        if (statSync(p).size === 0) unlinkSync(p);
      } catch {}
    }
    if (commondir) {
      try {
        if (
          !lstatSync(commondir).isSymbolicLink() &&
          readFileSync(commondir, 'utf8') === SANDBOX_COMMONDIR_STUB
        )
          unlinkSync(commondir);
      } catch {}
    }
    // the sandbox's empty marker in an info/ we made; never through a link, never one with content
    const info = join(cwd, '.git', 'info');
    if (dirs.includes(info)) {
      const marker = join(info, SANDBOX_GIT_INFO_MARKER);
      try {
        const st = lstatSync(marker);
        if (st.isFile() && st.size === 0) unlinkSync(marker);
      } catch {}
    }
    // deepest first: a nested folder (node_modules/.bin) goes before its parent
    for (const p of [...dirs].reverse()) {
      try {
        rmdirSync(p);
      } catch {}
    }
  };
}

/** True when an existing component of `rel` under `cwd` (including the last) is a symbolic link. */
function throughLink(cwd: string, rel: string): boolean {
  let p = cwd;
  for (const part of rel.split(/[\\/]/)) {
    p = join(p, part);
    try {
      if (lstatSync(p).isSymbolicLink()) return true;
    } catch {
      return false; // missing: nothing below it exists either
    }
  }
  return false;
}
