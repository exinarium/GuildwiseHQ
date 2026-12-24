import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { type BinLookup, lookupBin } from '../adapters/bin-lookup.ts';
import { branchRefFence, ownBranchDirs } from '../git/harden.ts';

/**
 * The main-clone shield. Claude Code enforces a `denyWrite` path by binding something over it inside bubblewrap; a path that
 * does not exist is first created ON THE HOST as an empty read-only file (the mount point, "planted"). The runner lists names
 * that may not exist yet on purpose (git/harden.ts `commonDirFence`), and Claude Code adds its own (`.claude/*`, `.mcp.json`,
 * `config.lock`). About ten sessions share one main `.git`, so an empty `.git/commondir` exists on the host most of the time and
 * every git command in the main clone fails.
 *
 * The shield starts claude inside a thin mount namespace in which the main clone is an overlay with a private tmpfs upper layer:
 * every plant lands in the session's tmpfs and dies with it, also on `kill -9`. Only `objects`, `refs`, `logs` and `worktrees`
 * are bound through to the real disk (what a commit must reach). The deny lists are unchanged: inside the shield every listed
 * path is still bound over, so the protection is the same; only the place of the mount points moved.
 *
 * Known limit: a file at the top of the common dir that is replaced on the host mid-session (`packed-refs`, `config`) can
 * look stale through the overlay until the session ends. `refs/` is bound live, but loose refs are only current while
 * nothing packs them: `pack-refs --prune` (run by `gc --auto`, which a fetch or commit can start) moves them into the host's
 * `packed-refs` and deletes the loose files, and a session would then no longer see its own branch. So nothing packs refs
 * in a main clone while sessions use it:
 *  - every git the runner starts carries `gc.auto=0`, `maintenance.auto=false` and `gc.packRefs=false` (git/harden.ts
 *    `GIT_HARDEN_ARGS`);
 *  - agents are denied `pack-refs`, and `packed-refs` is in the deny list of the common dir (git/harden.ts
 *    `commonDirFence`), so an agent's `gc --auto` cannot rewrite it.
 * The owner's own `git gc` or `git pack-refs` in the main clone while sessions run is not covered: run it with no session
 * on the clone (or with `-c gc.packRefs=false`).
 *
 * The one intentional host write stays: `commonDirFence` creates a missing `info/`, `packed-refs` and `objects/info`. They are
 * valid git state, not placeholders.
 *
 * The shield also carries the other branches' fence (git/harden.ts `branchRefFence`), bound read-only once for the whole
 * session with `--ro-bind-try`. `refs/` is real disk, so a plant there is NOT caught by the overlay: had the branch files
 * stayed in Claude Code's per-command deny list, a branch deleted on the host during the session would come back as an
 * empty read-only file at the next Bash call, and every fetch in the main clone would fail ("bad object"; GWP-480). A
 * one-shot `--ro-bind-try` creates nothing: a path missing at start is skipped, and a bind whose target is deleted on the
 * host later is detached by the kernel. Claude Code's nested binds are recursive, so these read-only submounts stay
 * read-only inside every Bash call.
 *
 * Mount points cannot be renamed, but a folder that holds mount points can, and they move with it. So the folders on the
 * way to the session's own branch (`refs/heads`, each namespace folder) are bound onto themselves (writable, so the own
 * branch's lock file and rename keep working) before the read-only branch binds (GWP-584).
 */

export interface ShieldInput {
  /** `gitDirsOf(cwd)`: the common dirs of the session's linked worktree. */
  gitDirs: string[];
  /** The session's worktree: its other branches (`branchRefFence`) are bound read-only for the session. */
  cwd?: string;
  bwrap?: string;
}

/**
 * The parts of a common dir that stay on the real disk. Every write root a session has under a main clone is one of these
 * (claude-policy `gitWriteScope`: the worktree's admin dir under `worktrees/`, `objects`, `refs`, `logs`); the session's
 * other write roots (its home, scratch, tmp, caches and the card worktree itself) lie outside every clone.
 */
const REAL_PARTS = ['objects', 'refs', 'logs', 'worktrees'] as const;

/** The repository root of a common dir: `<root>/.git` -> `<root>`; a bare common dir is its own root. */
const rootOf = (common: string): string => (basename(common) === '.git' ? dirname(common) : common);

/** bwrap args that start a command with every main clone of `gitDirs` behind a private overlay; undefined: no shield needed. */
export function mainCloneShieldArgs(i: ShieldInput): string[] | undefined {
  const commons = [...new Set(i.gitDirs.map((d) => resolve(d)))];
  if (!commons.length) return undefined;
  const args: string[] = ['--dev-bind', '/', '/'];
  for (const c of commons) {
    const r = rootOf(c);
    args.push('--overlay-src', r, '--tmp-overlay', r);
    for (const part of REAL_PARTS) {
      const p = join(c, part);
      if (existsSync(p)) args.push('--bind', p, p);
    }
    const info = join(c, 'objects', 'info');
    if (existsSync(info)) args.push('--overlay-src', info, '--tmp-overlay', info);
  }
  // GWP-584: the folders on the way to the own branch are mount points too (a writable bind onto themselves, parents first):
  // a folder that holds the read-only branch binds below could otherwise be renamed aside with them, and a new `main` written
  if (i.cwd) for (const p of ownBranchDirs(i.cwd)) args.push('--bind-try', p, p);
  // after the `refs` binds above, so these read-only binds sit on top of them; `-try`: never a mount point on the host
  if (i.cwd) for (const p of branchRefFence(i.cwd)) args.push('--ro-bind-try', p, p);
  args.push('--die-with-parent');
  return args;
}

export type ShieldProbe = { ok: true } | { ok: false; reason: string };

const run = (bin: string, args: string[]): Promise<{ code: number; out: string }> =>
  new Promise((res) => {
    execFile(bin, args, { timeout: 15_000 }, (err, stdout, stderr) => {
      const code = err
        ? typeof (err as { code?: unknown }).code === 'number'
          ? (err as { code: number }).code
          : 1
        : 0;
      res({ code, out: `${stdout}${stderr}`.trim() });
    });
  });

export const versionAtLeast = (text: string, min: [number, number]): boolean => {
  const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(text);
  if (!m) return false;
  const [maj, mino] = [Number(m[1]), Number(m[2])];
  return maj > min[0] || (maj === min[0] && mino >= min[1]);
};

let version: Promise<ShieldProbe> | undefined;
/** Cached per filesystem (device id) of a clone root: an overlay lower layer must be a filesystem overlayfs accepts. */
const perFs = new Map<string, Promise<ShieldProbe>>();

const deviceOf = (p: string): string | undefined => {
  try {
    return String(statSync(p).dev);
  } catch {
    return undefined;
  }
};

/** bwrap args of one probe: `dir` as an overlay with a private upper layer, and a nested bwrap inside it. */
export const probeArgs = (bwrap: string, dir: string): string[] => [
  '--dev-bind',
  '/',
  '/',
  '--overlay-src',
  dir,
  '--tmp-overlay',
  dir,
  '--die-with-parent',
  '--',
  bwrap,
  '--dev-bind',
  '/',
  '/',
  '--',
  'true',
];

/**
 * Probe: bwrap >= 0.9 with `--tmp-overlay`, and for the filesystem of every `root` (the clone roots the shield would
 * overlay) an overlay of that root with a nested bwrap inside it works. A clone on a filesystem overlayfs refuses as a lower
 * layer (WSL's drvfs under /mnt/c, some fuse mounts) fails here and the session falls back, instead of failing to start.
 * The overlay's upper layer is a tmpfs, so the probe writes nothing to the clone. Cached per process and filesystem.
 * Without roots, a fresh folder under the temp dir is probed.
 */
export async function shieldAvailable(bwrap = 'bwrap', roots: readonly string[] = []): Promise<ShieldProbe> {
  version ??= (async (): Promise<ShieldProbe> => {
    const v = await run(bwrap, ['--version']);
    if (v.code !== 0) return { ok: false, reason: 'bwrap is not installed' };
    if (!versionAtLeast(v.out, [0, 9]))
      return { ok: false, reason: `bwrap too old for --tmp-overlay (${v.out})` };
    return { ok: true };
  })();
  const v = await version;
  if (!v.ok) return v;
  if (!roots.length) {
    const dir = mkdtempSync(join(tmpdir(), 'shield-probe-'));
    try {
      return await probeOne(bwrap, dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  for (const root of new Set(roots.map((r) => resolve(r)))) {
    const dev = deviceOf(root);
    const key = dev === undefined ? `path:${root}` : `dev:${dev}`;
    let p = perFs.get(key);
    if (!p) {
      p = probeOne(bwrap, root);
      perFs.set(key, p);
    }
    const r = await p;
    if (!r.ok) return { ok: false, reason: `${r.reason} (overlay of ${root})` };
  }
  return { ok: true };
}

async function probeOne(bwrap: string, dir: string): Promise<ShieldProbe> {
  const r = await run(bwrap, probeArgs(bwrap, dir));
  return r.code === 0
    ? { ok: true }
    : { ok: false, reason: `nested bwrap does not start: ${r.out.slice(0, 200)}` };
}

/** Test only: forget the cached probes. */
export function resetShieldProbe(): void {
  version = undefined;
  perFs.clear();
}

const warned = new Set<string>();

/** The clone roots the shield overlays for `gitDirs`. */
export const shieldRoots = (gitDirs: readonly string[]): string[] => [
  ...new Set(gitDirs.map((d) => rootOf(resolve(d)))),
];

export interface ShieldableCommand {
  bin: string;
  args: string[];
}

/**
 * bwrap as the runner itself finds it: on the runner process's own PATH (never the session's, which DevOps can extend), not
 * under a temp folder, and changeable only by this user or root (adapters/bin-lookup.ts, as for the boxed claude binary).
 */
export function lookupShieldBwrap(pathVar: string = process.env.PATH ?? ''): BinLookup {
  return lookupBin('bwrap', pathVar, {
    forbiddenRoots: [tmpdir(), '/tmp', '/var/tmp', '/dev/shm'],
    uid: typeof process.geteuid === 'function' ? process.geteuid() : null,
  });
}

/**
 * Wraps a session command in the shield when it applies (Linux/WSL, sandbox not off, a linked worktree). `mode: 'off'` is the
 * `sandbox.mainCloneShield` switch. Falls back to the command unchanged, with one WARN per process, when bwrap cannot do it.
 * A wrapped command carries `wrapped: true`: the spawned process is then bwrap, and the agent is its only child
 * (process-session.ts `agentWrapped`, so the runner still finds the agent's tool commands).
 */
export async function shieldCommand<C extends ShieldableCommand>(
  cmd: C,
  o: {
    gitDirs: string[];
    /** The session's worktree, for the other branches' fence (`ShieldInput.cwd`). */
    cwd?: string;
    mainCloneShield: 'auto' | 'off';
    sandboxMode: 'required' | 'best_effort' | 'off';
    platform?: NodeJS.Platform;
    warn?: (m: string) => void;
    probe?: (roots: string[], bwrap: string) => Promise<ShieldProbe>;
    /** Test hook: where bwrap is (default `lookupShieldBwrap`). */
    bwrap?: () => BinLookup;
  },
): Promise<C & { wrapped?: true }> {
  if ((o.platform ?? process.platform) !== 'linux') return cmd;
  if (o.mainCloneShield === 'off' || o.sandboxMode === 'off') return cmd;
  const args = mainCloneShieldArgs({ gitDirs: o.gitDirs, cwd: o.cwd });
  if (!args) return cmd;
  const roots = shieldRoots(o.gitDirs);
  const found = (o.bwrap ?? lookupShieldBwrap)();
  const bwrap = found.ok ? found.path : '';
  const p: ShieldProbe = found.ok
    ? await (o.probe ?? ((r: string[], b: string) => shieldAvailable(b, r)))(roots, bwrap)
    : { ok: false, reason: `bwrap not usable: ${found.reason}` };
  if (!p.ok) {
    const key = roots.join('\0');
    if (!warned.has(key)) {
      warned.add(key);
      (o.warn ?? ((m: string) => process.stderr.write(`${m}\n`)))(
        `WARN sandbox: main-clone shield unavailable (${p.reason}); sandbox stubs can reach ${[...new Set(o.gitDirs)].join(', ')} while sessions run, and the other branches are not OS-fenced; changes to other cards' branches are put back at the end of each shift`,
      );
    }
    return cmd;
  }
  return { ...cmd, bin: bwrap, args: [...args, '--', cmd.bin, ...cmd.args], wrapped: true };
}

/** Test only: allow the one-time warnings again. */
export function resetShieldWarning(): void {
  warned.clear();
}
