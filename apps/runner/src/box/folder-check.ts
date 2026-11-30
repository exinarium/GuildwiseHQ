import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readlinkSync,
  readSync,
  realpathSync,
} from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { alwaysPathRefusal, pathGrantRefusal, realBase } from '../devops/guard.ts';
import { clonesUnder } from '../git/harden.ts';
import { codeFolderRefusal } from './grant-record.ts';

/**
 * quiet-approvals phase B, R5-B1: the folder check of the local ceiling. A folder from a Desk click (`allowedPaths`) is
 * mounted into a box only when, by its REAL location:
 *  1. it is a ceiling root or under one (separator-aware: `/srv/app2` is not under `/srv/app`);
 *  2. it does not realpath outside that root (a link inside an allowed folder never opens a private one);
 *  3. it is not on the never-list (T10's R4-S2: `~`, `/`, parents of the runner root, the policy dir, the worktrees,
 *     `HOME_SECRETS`, shell start files, the private set), even under a ceiling root;
 *  4. it is bound through an fd: the runner opens it with `O_PATH|O_NOFOLLOW`, checks the fd's own real path
 *     (`/proc/self/fd/N`) against rules 1-3 and passes that fd to bubblewrap (`--bind-fd`/`--ro-bind-fd`), so the check
 *     and the bind see the same inode. A link swapped in between the check and the open is caught by the fd's path.
 */

/** Linux `O_PATH` (Node does not export it): open for the path only, never the content. */
export const O_PATH = 0o10000000;

/**
 * Rework 2 (REVIEW nit 3): the open flag for a checked folder. `O_PATH` is Linux-only (its value is `O_SYMLINK` on
 * Darwin, which would open the link itself); elsewhere the folder is opened read-only, which `O_DIRECTORY` keeps to a
 * directory. The Mac fd is never bound (sandbox-exec takes paths); it only pins the inode between the two checks.
 */
export const folderOpenFlag = (platform: NodeJS.Platform = process.platform): number =>
  platform === 'linux' ? O_PATH : constants.O_RDONLY;

export interface NeverListContext {
  home: string;
  policyRoot: string;
  worktrees: string;
  runnerRoot: string;
}

const real = (p: string): string | null => {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
};

/** `child` is `root` or inside it, both already real, separator-aware. */
export function underRoot(child: string, root: string): boolean {
  const r = root.endsWith(sep) && root !== sep ? root.slice(0, -1) : root;
  return child === r || child.startsWith(r === sep ? sep : r + sep);
}

/** Why a folder may never be a ceiling root (the local page refuses it), or null. */
export function ceilingRootRefusal(dir: string, nl: NeverListContext): string | null {
  const r = real(dir);
  if (!r) return 'the folder does not exist';
  return (
    alwaysPathRefusal(r, nl) ??
    // the real location of the runner root may differ from its given path (a link): check that too
    alwaysPathRefusal(r, { ...nl, runnerRoot: real(nl.runnerRoot) ?? nl.runnerRoot })
  );
}

export type FolderCheck = { ok: true; real: string; root: string } | { ok: false; reason: string };

/**
 * gate-fixes-5: the deepest existing ancestor of `p` (resolved) and the plain names below it, or null when a name below it
 * is not plain (`.`/`..` cannot appear after `resolve`; an empty one cannot either).
 */
function existingPrefix(p: string): { base: string; rest: string[] } {
  let base = resolve(p);
  const rest: string[] = [];
  for (;;) {
    try {
      lstatSync(base);
      return { base, rest };
    } catch {
      const parent = dirname(base);
      if (parent === base) return { base, rest };
      rest.unshift(basename(base));
      base = parent;
    }
  }
}

/**
 * Rules 1-3 on a requested path against the ceiling roots. gate-fixes-5: with `allowMissing`, a path that does not exist yet
 * passes when its deepest existing ancestor does, the names below it are plain, and the full joined path passes rule 3 too.
 */
export function checkFolder(
  requested: string,
  roots: readonly string[],
  nl: NeverListContext,
  opts: { allowMissing?: boolean } = {},
): FolderCheck {
  let target = real(resolve(requested));
  if (!target && opts.allowMissing) {
    const { base, rest } = existingPrefix(requested);
    const baseReal = real(base);
    if (baseReal && rest.length) target = join(baseReal, ...rest);
  }
  if (!target) return { ok: false, reason: `${requested} does not exist` };
  const realRoots = roots.map((r) => real(r)).filter((r): r is string => !!r);
  const root = realRoots.find((r) => underRoot(target, r));
  if (!root)
    return {
      ok: false,
      reason: `${requested} is not inside a folder this computer allows (its real location is ${target})`,
    };
  const never = alwaysPathRefusal(target, nl);
  if (never) return { ok: false, reason: `${requested} is never given to DevOps: ${never}` };
  if (ceilingRootRefusal(root, nl))
    return { ok: false, reason: `${root} may not be a folder for DevOps on this computer` };
  return { ok: true, real: target, root };
}

export interface OpenedFolder {
  fd: number;
  real: string;
  close(): void;
}

/**
 * Rule 4: opens the checked folder with `O_PATH|O_NOFOLLOW|O_DIRECTORY` and re-checks the real path of the fd itself.
 * Returns the fd to hand to bubblewrap, or why not. `openFd` and `fdPath` are test hooks (a race between check and open).
 */
export function openCheckedFolder(
  requested: string,
  roots: readonly string[],
  nl: NeverListContext,
  hooks: { beforeOpen?: (real: string) => void; fdPath?: (fd: number) => string } = {},
): { ok: true; folder: OpenedFolder } | { ok: false; reason: string } {
  const first = checkFolder(requested, roots, nl);
  if (!first.ok) return first;
  hooks.beforeOpen?.(first.real);
  let fd: number;
  try {
    fd = openSync(first.real, folderOpenFlag() | constants.O_NOFOLLOW | constants.O_DIRECTORY);
  } catch (err) {
    return {
      ok: false,
      reason: `${requested} could not be opened safely (${(err as NodeJS.ErrnoException).code ?? 'error'})`,
    };
  }
  const close = () => {
    try {
      closeSync(fd);
    } catch {
      // already closed
    }
  };
  let viaFd: string;
  try {
    viaFd = hooks.fdPath ? hooks.fdPath(fd) : readlinkSync(`/proc/self/fd/${fd}`);
  } catch {
    close();
    return { ok: false, reason: `${requested}: the opened folder cannot be checked` };
  }
  const again = checkFolder(viaFd, roots, nl);
  if (!again.ok || again.real !== first.real) {
    close();
    return {
      ok: false,
      reason: `${requested} changed while it was being opened (now ${viaFd}): not mounted`,
    };
  }
  return { ok: true, folder: { fd, real: again.real, close } };
}

/** gate-fixes-5: what `grantPrecheck` and `openGrantFolder` check a grant folder against. */
export interface GrantContext {
  /** The ceiling roots of this computer (`policy.ceiling.mountRoots`). */
  roots: readonly string[];
  nl: NeverListContext;
  /** What the box plan binds by path (read-only binds, masks, its own folders): a grant never overlaps one. */
  avoid: readonly string[];
  /** The account's passwd home (when the runner's home differs), the node prefix, the runner's install: denied too. */
  accountHome?: string;
  extraDeny?: readonly string[];
}

/** gate-fixes-5: at most this many missing folders are created for one grant. */
export const GRANT_MAX_MISSING = 8;

const insideOrAt = (child: string, parent: string): boolean => underRoot(resolve(child), resolve(parent));

/**
 * gate-fixes-5 (S1): the ONE check of a write grant folder G, used when DevOps asks (`checkedSwitch`, `pointlessApproval`)
 * and when the box starts (`openGrantFolder`). Pure: no folder is made, nothing is opened. Null when G may be opened;
 * otherwise why not. Every base is compared as given and by its real location (B2).
 */
export function grantPrecheck(g: string, ctx: GrantContext): string | null {
  const want = resolve(g);
  const { base, rest } = existingPrefix(want);
  const baseReal = real(base) ?? base;
  const gReal = rest.length ? join(baseReal, ...rest) : baseReal;
  const denyCtx = {
    ...ctx.nl,
    accountHome: ctx.accountHome,
    extraDeny: ctx.extraDeny,
  };
  for (const spelled of new Set([want, gReal])) {
    const deny = pathGrantRefusal(spelled, denyCtx);
    if (deny) return `${want} is never opened for writing: ${deny}`;
  }
  // review 22-3 B2: never one of the runner's code folders (or above one): only a new folder inside it
  const code = codeFolderRefusal(want);
  if (code) return code;
  if (want.split(sep).includes('.git') || gReal.split(sep).includes('.git'))
    return `${want} is inside a git folder (.git)`;
  // the ceiling root, as given or real; G's real location must stay under the same root's real location
  const root = ctx.roots.find((r) => insideOrAt(want, r) || insideOrAt(gReal, realBase(r)));
  if (!root) return `${want} is not inside a folder this computer lets DevOps write in`;
  const rootReal = realBase(root);
  const rel = insideOrAt(want, root) ? relative(resolve(root), want) : relative(rootReal, gReal);
  const expected = rel ? join(rootReal, rel) : rootReal;
  if (!underRoot(gReal, rootReal) || gReal !== expected)
    return `${want} leads out of ${root} (its real location is ${gReal})`;
  if (ceilingRootRefusal(root, ctx.nl)) return `${root} may not be a folder for DevOps on this computer`;
  if (rest.length > GRANT_MAX_MISSING) return `${want} needs more than ${GRANT_MAX_MISSING} new folders`;
  const uid = process.geteuid?.();
  const parts = rel ? rel.split(sep) : [];
  // R itself, then each component down to G: the existing ones are checked (no link, own, not writable by others)
  let at = rootReal;
  const chain = [rootReal];
  for (const name of parts) {
    at = join(at, name);
    chain.push(at);
  }
  for (const [i, p] of chain.entries()) {
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(p);
    } catch {
      break; // the rest is missing (created later, one at a time)
    }
    if (i > 0) {
      if (st.isSymbolicLink() || !st.isDirectory()) return `${p} is not a real folder`;
      if (uid !== undefined && st.uid !== uid) return `${p} belongs to another account`;
      if ((st.mode & 0o022) !== 0) return `${p} is writable by others`;
    }
    try {
      lstatSync(join(p, '.git'));
      return `${p} is a git work tree (a write grant never opens one or a folder inside one)`;
    } catch {
      // no .git here
    }
  }
  for (const a of ctx.avoid)
    for (const spelled of new Set([resolve(a), realBase(a)]))
      for (const gs of new Set([want, gReal]))
        if (insideOrAt(gs, spelled) || insideOrAt(spelled, gs))
          return `${want} overlaps ${spelled}, which the box already shows`;
  if (rest.length === 0 && clonesUnder(gReal).length) return `${want} holds a git clone`;
  return null;
}

/**
 * gate-fixes-5: opens a write grant folder G for the outer box (Linux): the precheck, the missing folders made one at a
 * time (never recursive, mode 0700; one made meanwhile is checked again), the checked fd (`real === want`), an fstat of
 * the fd (a folder, own, not writable by others; S3) and the precheck again on the real path. `hooks` are test hooks.
 */
export function openGrantFolder(
  g: string,
  ctx: GrantContext,
  hooks: {
    fstat?: (fd: number) => { isDirectory(): boolean; uid: number; mode: number };
    beforeMkdir?: (p: string) => void;
  } = {},
): { ok: true; folder: OpenedFolder; created: string[] } | { ok: false; reason: string } {
  const pre = grantPrecheck(g, ctx);
  if (pre) return { ok: false, reason: pre };
  const want = resolve(g);
  const { base, rest } = existingPrefix(want);
  const created: string[] = [];
  let at = base;
  for (const name of rest) {
    at = join(at, name);
    hooks.beforeMkdir?.(at);
    try {
      mkdirSync(at, { mode: 0o700 });
      created.push(at);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST')
        return { ok: false, reason: `${at} could not be made (${(err as NodeJS.ErrnoException).code})` };
      // made meanwhile: checked again below (lstat by the precheck, the fd by its real path)
    }
    const again = grantPrecheck(want, ctx);
    if (again) return { ok: false, reason: again };
  }
  const root = ctx.roots.find((r) => insideOrAt(want, r) || insideOrAt(real(want) ?? want, realBase(r)));
  if (!root)
    return { ok: false, reason: `${want} is not inside a folder this computer lets DevOps write in` };
  const rootReal = realBase(root);
  // PREREVIEW 4: when G is not under the root as given, it must already be spelled by its real location under the root's
  // real path, so the fd's real path is compared with G as given (never with G's own realpath, which would always match)
  if (!insideOrAt(want, root) && !insideOrAt(want, rootReal))
    return { ok: false, reason: `${want} is not inside ${root} as written` };
  const expected = insideOrAt(want, root) ? join(rootReal, relative(resolve(root), want)) : want;
  const r = openCheckedFolder(want, ctx.roots, ctx.nl);
  if (!r.ok) return r;
  const fail = (reason: string): { ok: false; reason: string } => {
    r.folder.close();
    return { ok: false, reason };
  };
  if (r.folder.real !== expected) return fail(`${want} is really ${r.folder.real}`);
  try {
    const st = hooks.fstat ? hooks.fstat(r.folder.fd) : fstatSync(r.folder.fd);
    const uid = process.geteuid?.();
    if (!st.isDirectory()) return fail(`${want} is not a folder`);
    if (uid !== undefined && st.uid !== uid) return fail(`${want} belongs to another account`);
    if ((st.mode & 0o022) !== 0) return fail(`${want} is writable by others`);
  } catch {
    return fail(`${want}: the opened folder cannot be checked`);
  }
  const last = grantPrecheck(r.folder.real, ctx);
  if (last) return fail(last);
  return { ok: true, folder: r.folder, created };
}

/**
 * bubblewrap's arguments for the opened folders: each fd is passed to the bwrap process at the index given by
 * `fdIndex` (the spawn `stdio` slot), mounted at its real path.
 */
export function fdBindArgs(
  folders: ReadonlyArray<{ fdIndex: number; real: string; writable: boolean }>,
): string[] {
  return folders.flatMap((f) => [f.writable ? '--bind-fd' : '--ro-bind-fd', String(f.fdIndex), f.real]);
}

/**
 * quiet-approvals Rework 1 (REVIEW B2): a folder a server names for a CEO full-power turn (its cwd, its added folders) is
 * mounted only read-only, by its real location, never one of the never-list nor the home folder itself, through an
 * `O_PATH|O_NOFOLLOW` fd re-checked via `/proc/self/fd` (the bind sees the inode that was checked).
 */
export function openNamedFolder(
  requested: string,
  nl: NeverListContext,
  hooks: { beforeOpen?: (real: string) => void; fdPath?: (fd: number) => string } = {},
): { ok: true; folder: OpenedFolder } | { ok: false; reason: string } {
  const check = (p: string): { ok: true; real: string } | { ok: false; reason: string } => {
    const r = real(resolve(p));
    if (!r) return { ok: false, reason: `${p} does not exist` };
    const homeReal = real(nl.home) ?? nl.home;
    if (r === homeReal || r === sep) return { ok: false, reason: `${p} is the home folder or / as a whole` };
    const never =
      alwaysPathRefusal(r, nl) ??
      alwaysPathRefusal(r, { ...nl, home: homeReal, runnerRoot: real(nl.runnerRoot) ?? nl.runnerRoot });
    return never ? { ok: false, reason: `${p} is never given to an agent: ${never}` } : { ok: true, real: r };
  };
  const first = check(requested);
  if (!first.ok) return first;
  hooks.beforeOpen?.(first.real);
  let fd: number;
  try {
    fd = openSync(first.real, folderOpenFlag() | constants.O_NOFOLLOW | constants.O_DIRECTORY);
  } catch (err) {
    return {
      ok: false,
      reason: `${requested} could not be opened safely (${(err as NodeJS.ErrnoException).code ?? 'error'})`,
    };
  }
  const close = () => {
    try {
      closeSync(fd);
    } catch {}
  };
  let viaFd: string;
  try {
    viaFd = hooks.fdPath ? hooks.fdPath(fd) : readlinkSync(`/proc/self/fd/${fd}`);
  } catch {
    close();
    return { ok: false, reason: `${requested}: the opened folder cannot be checked` };
  }
  const again = check(viaFd);
  if (!again.ok || again.real !== first.real) {
    close();
    return { ok: false, reason: `${requested} changed while it was being opened: not mounted` };
  }
  return { ok: true, folder: { fd, real: first.real, close } };
}

/**
 * quiet-approvals Rework 1 (REVIEW S1): reads a file a box wrote, from a box-writable folder: its real location must be
 * under `base`, the last component is opened with `O_NOFOLLOW|O_NONBLOCK` (a link or a FIFO never blocks or redirects the
 * runner), it must be a regular file, and at most `max` bytes. Never echoes the content in an error.
 */
export function readBoxFile(file: string, base: string, max: number): string | { error: string } {
  const r = real(file);
  const b = real(base);
  if (!r || !b || !underRoot(r, b) || r !== resolve(file))
    return { error: 'not a plain file in your working folder' };
  let fd: number;
  try {
    fd = openSync(r, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return { error: 'not a plain file in your working folder' };
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return { error: 'not a regular file' };
    if (st.size > max) return { error: `larger than ${max} bytes` };
    const buf = Buffer.alloc(st.size);
    const n = readSync(fd, buf, 0, st.size, 0);
    return buf.subarray(0, n).toString('utf8');
  } catch {
    return { error: 'could not be read' };
  } finally {
    closeSync(fd);
  }
}
