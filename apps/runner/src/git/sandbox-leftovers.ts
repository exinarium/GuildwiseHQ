import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { isLockStub, SANDBOX_LOCK_NAMES } from './config-lock.ts';
import { COMMON_DIR_DENIED_NAMES, GIT_HARDEN_ENV, hardenedGitArgs, OBJECTS_DENIED } from './harden.ts';

/**
 * The sandbox binds over every path it protects and, for a path that does not exist, first creates it on the host as an empty
 * read-only file (the mount point). When a session ends abnormally those files stay behind; an empty `commondir` makes every
 * git command in the clone fail. This is the safety net behind the main-clone shield (sandbox/main-clone-shield.ts): it
 * removes only what is certainly a sandbox leftover. Fixed candidate names only, never a walk, never a git command before the
 * common dir is clean.
 */

/** The control files and folders Claude Code protects under every write root. */
export const CLAUDE_CONTROL_NAMES: readonly string[] = [
  'agents',
  'commands',
  'hooks',
  'launch.json',
  'loop.md',
  'output-styles',
  'routines',
  'scheduled_tasks.json',
  'settings.json',
  'settings.local.json',
  'skills',
  'workflows',
];

/** What Claude Code renames a plant it cannot vouch for to. */
export const QUARANTINE_NAME = /^.+\.claude-sandbox-quarantine-[0-9a-f]{12}$/;

/** Folders a normal clone has, empty or not: never removed when empty (a stub of these names is a file). */
const REAL_FOLDERS: ReadonlySet<string> = new Set(['info', 'hooks', 'remotes', 'branches', 'rr-cache']);
/** Names a normal clone has: when they are real, keeping them is not worth a log line. */
const NORMAL_NAMES: ReadonlySet<string> = new Set([
  'info',
  'FETCH_HEAD',
  'packed-refs',
  'index',
  'config',
  'hooks',
  'HEAD',
  'description',
  'remotes',
  'branches',
]);

export interface SweepResult {
  repo: string;
  removed: string[];
  kept: Array<{ path: string; why: string }>;
}

type Kind = 'stub' | 'quarantine';

const uid = (): number | undefined => (typeof process.getuid === 'function' ? process.getuid() : undefined);

/** Removes `p` when it is certainly a sandbox leftover; records the decision. Returns true when removed. */
function consider(
  p: string,
  kind: Kind,
  res: SweepResult,
  tracked?: (p: string) => boolean,
  allowDir = true,
  quiet = false,
): boolean {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(p);
  } catch {
    return false; // not there: nothing to do
  }
  const keep = (why: string): false => {
    if (!quiet) res.kept.push({ path: p, why });
    return false;
  };
  if (st.isSymbolicLink()) return keep('not a plain file (symlink)');
  if (st.isDirectory()) {
    let entries: string[];
    try {
      entries = readdirSync(p);
    } catch {
      return keep('folder cannot be read');
    }
    if (entries.length > 0) return keep('not empty');
    if (!allowDir) return keep('empty folder that git itself makes');
    if (tracked?.(p)) return keep('tracked');
    try {
      rmdirSync(p);
      res.removed.push(p);
      return true;
    } catch {
      return keep('folder cannot be removed');
    }
  }
  if (!st.isFile()) return keep('not a plain file');
  if (st.size > 0)
    return keep(kind === 'quarantine' ? 'quarantined by the sandbox but not empty: inspect' : 'not empty');
  if (kind === 'stub') {
    if (!isLockStub(p)) return keep('writable: not a sandbox stub');
    const me = uid();
    if (me !== undefined && st.uid !== me) return keep('owned by another user');
  }
  if (tracked?.(p)) return keep('tracked');
  try {
    // re-check right before removing: a real git may have replaced it meanwhile
    const again = lstatSync(p);
    if (!again.isFile() || again.size !== 0 || again.ino !== st.ino) return keep('changed while sweeping');
    unlinkSync(p);
    res.removed.push(p);
    return true;
  } catch {
    return keep('cannot be removed');
  }
}

function quarantined(dir: string): string[] {
  try {
    return readdirSync(dir)
      .filter((n) => QUARANTINE_NAME.test(n))
      .map((n) => join(dir, n));
  } catch {
    return [];
  }
}

function rmIfEmptyDir(p: string, res: SweepResult): void {
  try {
    if (lstatSync(p).isDirectory() && readdirSync(p).length === 0) {
      rmdirSync(p);
      res.removed.push(p);
    }
  } catch {
    /* not there, or not empty */
  }
}

/** Common dir of a repository root: `<root>/.git` when that is a folder, else the root itself (a bare repository). */
export function commonDirOf(repoRoot: string): string | undefined {
  const dotGit = join(repoRoot, '.git');
  try {
    if (lstatSync(dotGit).isDirectory()) return dotGit;
  } catch {
    /* no .git */
  }
  return existsSync(join(repoRoot, 'HEAD')) && existsSync(join(repoRoot, 'objects')) ? repoRoot : undefined;
}

/** The inverse: the repository root of a common dir (`<root>/.git` -> `<root>`; a bare common dir is its own root). */
export function rootOfCommonDir(common: string): string {
  return basename(common) === '.git' ? dirname(common) : common;
}

function sweepDir(base: string, res: SweepResult, tracked?: (p: string) => boolean): void {
  const claude = join(base, '.claude');
  for (const n of CLAUDE_CONTROL_NAMES) consider(join(claude, n), 'stub', res, tracked);
  for (const q of quarantined(claude)) consider(q, 'quarantine', res);
  rmIfEmptyDir(claude, res);
  consider(join(base, '.mcp.json'), 'stub', res, tracked);
}

function logResult(res: SweepResult, log?: (r: SweepResult) => void): void {
  if (res.removed.length === 0 && res.kept.length === 0) return;
  log?.(res);
}

/** The one-line log text of a result. */
export function describeSweep(r: SweepResult): string {
  const kept = r.kept.map((k) => `${k.path}: ${k.why}`).join(', ');
  return `sandbox leftovers ${r.repo}: removed ${r.removed.length} [${r.removed.join(', ')}]; kept ${r.kept.length} [${kept}]`;
}

/**
 * Removes the sandbox's leftovers from one main clone. The common dir is swept with filesystem calls only; git is asked
 * (`ls-files`) afterwards, and only for work-tree paths.
 */
export function sweepSandboxLeftovers(
  repoRoot: string,
  opts: { log?: (r: SweepResult) => void } = {},
): SweepResult {
  const root = resolve(repoRoot);
  const res: SweepResult = { repo: root, removed: [], kept: [] };
  const common = commonDirOf(root);
  if (common) {
    for (const n of COMMON_DIR_DENIED_NAMES)
      consider(join(common, n), 'stub', res, undefined, !REAL_FOLDERS.has(n), NORMAL_NAMES.has(n));
    for (const n of SANDBOX_LOCK_NAMES) consider(join(common, n), 'stub', res);
    for (const n of OBJECTS_DENIED) consider(join(common, 'objects', n), 'stub', res);
    sweepDir(common, res);
    for (const d of [common, join(common, '.claude'), join(common, 'objects', 'info')])
      for (const q of quarantined(d)) consider(q, 'quarantine', res);
  }
  if (common && basename(common) === '.git') {
    // the work tree: a tracked file at one of these paths is the repository's own
    const isTracked = (p: string): boolean => {
      try {
        execFileSync('git', hardenedGitArgs(['-C', root, 'ls-files', '--error-unmatch', '--', p]), {
          stdio: 'ignore',
          timeout: 10_000,
          env: { ...process.env, ...GIT_HARDEN_ENV },
        });
        return true;
      } catch (e) {
        // exit 1 = not tracked; anything else (git broken, timeout) = unknown: keep
        return (e as { status?: number }).status !== 1;
      }
    };
    sweepDir(root, res, isTracked);
    for (const q of quarantined(root)) consider(q, 'quarantine', res);
  }
  logResult(res, opts.log);
  return res;
}

const WALK_SKIP = new Set(['node_modules', '.git', 'dist', '.venv', 'vendor']);

/** The clones under a repo root, found the way the repository scan finds them (a `.git` folder, three levels down), without git. */
export function cloneRootsUnder(root: string, depth = 0, out: string[] = []): string[] {
  const base = resolve(root);
  try {
    if (lstatSync(join(base, '.git')).isDirectory()) {
      out.push(base);
      return out;
    }
  } catch {
    /* not a clone */
  }
  if (depth >= 3) return out;
  let entries: import('node:fs').Dirent[];
  try {
    entries = readdirSync(base, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries)
    if (e.isDirectory() && !WALK_SKIP.has(e.name) && !e.name.startsWith('.'))
      cloneRootsUnder(join(base, e.name), depth + 1, out);
  return out;
}

export interface StartupSweepSteps {
  repoRoots: readonly string[];
  /** Kills the sessions an earlier runner process left (shifts/orphans.ts); null: cannot be looked for on this platform. */
  killOrphans: () => number | null;
  /** The repository scan: runs only after every clone was swept. */
  scan: () => Promise<void>;
  log: { info: (m: string) => void; warn: (m: string) => void };
  /** Test seam: the sweep of one clone. */
  sweep?: (repo: string, opts: { log?: (r: SweepResult) => void }) => SweepResult;
  /** Test seam: the clones under one repo root. */
  clones?: (root: string) => string[];
}

/**
 * Runner start-up, in this order: the sessions of an earlier process are killed (no live session holds a plant any more),
 * then every clone under the repo roots is swept (an empty `.git/commondir` would make the scan drop the clone), then the scan.
 * A failed sweep of one clone is logged and never stops the others or the scan.
 */
export async function sweepThenScan(s: StartupSweepSteps): Promise<void> {
  const killed = s.killOrphans();
  if (killed === null) s.log.warn('orphaned agent sessions cannot be looked for on this platform');
  else if (killed > 0) s.log.warn(`killed ${killed} process(es) of agent sessions an earlier runner left`);
  const sweep = s.sweep ?? sweepSandboxLeftovers;
  const clones = s.clones ?? ((r: string) => cloneRootsUnder(r));
  for (const root of s.repoRoots) {
    for (const repo of clones(root)) {
      try {
        sweep(repo, {
          log: (r) => (r.kept.length ? s.log.warn(describeSweep(r)) : s.log.info(describeSweep(r))),
        });
      } catch (err) {
        s.log.warn(`sandbox leftovers sweep of ${repo} failed: ${String(err)}`);
      }
    }
  }
  await s.scan();
}
