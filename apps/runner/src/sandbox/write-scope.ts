import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import picomatch from 'picomatch';
import { protectedGitPaths } from '../git/harden.ts';

/**
 * Path-limited edit (docs/RUNNER.md, "Path-limited edit"): what a session of a role with `writableGlobs` (the architect, the
 * writer) may write, as a set of bind mounts. A bind can express a folder or an existing file, never a glob, so:
 * - `X/**` (or `X/**\/*`) with `X` a literal path is a folder: created on the host before the launch and bound writable;
 * - a literal file path is that file when it exists (a missing one is listed in `notCreatable`, unless a folder covers it);
 * - any other glob (`**\/*.md`, `*.md`) gives the EXISTING files it matches (tracked or untracked, never ignored ones).
 * The scope is therefore never wider than the globs (a new Markdown file outside an allowed folder cannot be created). Never
 * in the scope, whatever the globs say: a path whose real path leaves the worktree, a symlink, anything under `.git`, the git
 * pointers the runner protects. A skipped path is never widened to its parent.
 */
export interface WriteScope {
  /** Absolute folders inside the worktree, bound writable (they exist). */
  dirs: string[];
  /** Absolute existing regular files inside the worktree, bound writable one by one. */
  files: string[];
}

export type WriteScopeResult =
  | { ok: true; scope: WriteScope; notCreatable: string[] }
  | { ok: false; reason: string };

export const MAX_SCOPE_FILES = 2000;

const GLOB_CHARS = /[*?[\]{}()!+@]/;

/** `docs/**`, `docs/**\/*` -> `docs`; anything else -> null. */
export function dirOfGlob(glob: string): string | null {
  const m = /^(.+?)\/\*\*(?:\/\*)?$/.exec(glob.replace(/^\.\//, ''));
  if (!m?.[1] || GLOB_CHARS.test(m[1])) return null;
  return m[1].replace(/\/+$/, '');
}

const within = (parent: string, child: string): boolean =>
  child === parent || child.startsWith(parent.endsWith(sep) ? parent : `${parent}${sep}`);

const isGitPath = (rel: string): boolean =>
  rel === '.git' || rel.startsWith('.git/') || rel.includes('/.git/') || rel.endsWith('/.git');

function gitList(cwd: string, args: string[]): string[] {
  try {
    return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
      .split('\0')
      .filter(Boolean);
  } catch {
    return [];
  }
}

export function writeScopeFor(
  cwd: string,
  globs: string[],
  o: { maxFiles?: number; conflicted?: string[]; warn?: (m: string) => void } = {},
): WriteScopeResult {
  const maxFiles = o.maxFiles ?? MAX_SCOPE_FILES;
  const warn = o.warn ?? (() => {});
  let root: string;
  try {
    root = realpathSync(cwd);
  } catch {
    return { ok: false, reason: `the working folder ${cwd} cannot be read` };
  }
  const protectedSet = new Set(protectedGitPaths(cwd).map((p) => resolve(p)));
  const allowedRel = (rel: string): boolean =>
    !!rel &&
    !rel.startsWith('..') &&
    !rel.startsWith('/') &&
    !isGitPath(rel) &&
    !protectedSet.has(resolve(cwd, rel));

  // folders: every existing component must be a real folder inside the worktree (no symlink); then create the rest
  const dirs: string[] = [];
  const otherGlobs: string[] = [];
  const literals: string[] = [];
  for (const raw of globs) {
    const g = raw.trim();
    if (!g || g.startsWith('!')) continue;
    const d = dirOfGlob(g);
    if (d) {
      const dir = safeDir(cwd, root, d, allowedRel, warn);
      if (dir) dirs.push(dir);
    } else if (!GLOB_CHARS.test(g)) literals.push(g.replace(/^\.\//, ''));
    else otherGlobs.push(g);
  }
  const dirsUnique = [...new Set(dirs)].filter((d, _i, all) => !all.some((p) => p !== d && within(p, d)));
  const covered = (abs: string): boolean => dirsUnique.some((d) => within(d, abs));

  const files = new Set<string>();
  const notCreatable: string[] = [];
  const addFile = (rel: string): void => {
    if (!allowedRel(rel)) return;
    const abs = join(cwd, rel);
    if (covered(abs)) return;
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(abs);
    } catch {
      return;
    }
    if (!st.isFile()) {
      if (st.isSymbolicLink()) warn(`write scope: ${rel} is a symbolic link, left read-only`);
      return;
    }
    let real: string;
    try {
      real = realpathSync(abs);
    } catch {
      return;
    }
    // a parent folder that is a link out of the worktree
    if (!within(root, real) || real !== join(root, rel)) {
      warn(`write scope: ${rel} resolves outside its place in the worktree, left read-only`);
      return;
    }
    files.add(abs);
  };

  for (const l of literals) {
    const abs = join(cwd, l);
    if (covered(abs)) continue;
    const before = files.size;
    addFile(l);
    if (files.size === before) notCreatable.push(l);
  }
  if (otherGlobs.length) {
    const match = picomatch(otherGlobs, { dot: true });
    for (const rel of gitList(cwd, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']))
      if (match(rel)) addFile(rel);
  }
  for (const rel of o.conflicted ?? gitList(cwd, ['diff', '--name-only', '--diff-filter=U', '-z']))
    addFile(rel);

  if (files.size > maxFiles)
    return { ok: false, reason: `the write scope names more than ${maxFiles} files` };
  return { ok: true, scope: { dirs: dirsUnique, files: [...files].sort() }, notCreatable };
}

/** Creates `<cwd>/<rel>` when missing, refusing any component that is a link or leaves the worktree. */
function safeDir(
  cwd: string,
  root: string,
  rel: string,
  allowedRel: (rel: string) => boolean,
  warn: (m: string) => void,
): string | null {
  const norm = relative(cwd, resolve(cwd, rel));
  if (!allowedRel(norm)) {
    warn(`write scope: ${rel} is not a folder of the worktree the session may write, left read-only`);
    return null;
  }
  const parts = norm.split(sep);
  let cur = cwd;
  for (const part of parts) {
    cur = join(cur, part);
    try {
      const st = lstatSync(cur);
      if (!st.isDirectory()) {
        warn(`write scope: ${relative(cwd, cur)} is not a folder (a link or a file), left read-only`);
        return null;
      }
    } catch {
      try {
        mkdirSync(cur);
      } catch {
        warn(`write scope: ${relative(cwd, cur)} could not be created`);
        return null;
      }
    }
  }
  try {
    if (realpathSync(cur) !== join(root, norm)) return null;
  } catch {
    return null;
  }
  return cur;
}

/**
 * The paths (worktree-relative, as git lists them) a session with `scope` cannot write: neither a scope file nor under a scope
 * folder. A path that leaves the worktree, is absolute or is under `.git` is always outside.
 */
export function outsideScope(cwd: string, scope: WriteScope, rels: string[]): string[] {
  return rels.filter((rel) => {
    if (!rel || rel.startsWith('..') || rel.startsWith('/') || isGitPath(rel)) return true;
    const abs = join(cwd, rel);
    if (!within(cwd, abs) || abs === cwd) return true;
    return !(scope.files.includes(abs) || scope.dirs.some((d) => d !== cwd && within(d, abs)));
  });
}
