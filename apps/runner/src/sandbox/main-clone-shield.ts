import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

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
 * Known limit: a file at the top of the common dir that the runner replaces on the host mid-session (`packed-refs` after
 * `git pack-refs`, `config`) can look stale through the overlay until the session ends. `refs/` is bound live, so loose refs
 * (what fetch and commit write) are always current. Today's per-command binds pin those files too, for a shorter time.
 *
 * The one intentional host write stays: `commonDirFence` creates a missing `info/`, `packed-refs` and `objects/info`. They are
 * valid git state, not placeholders.
 */

export interface ShieldInput {
  /** `gitDirsOf(cwd)`: the common dirs of the session's linked worktree. */
  gitDirs: string[];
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

let probe: Promise<ShieldProbe> | undefined;

/** Probe (cached for the process): bwrap >= 0.9 with `--tmp-overlay`, and a nested bwrap inside it works. */
export function shieldAvailable(bwrap = 'bwrap'): Promise<ShieldProbe> {
  probe ??= (async (): Promise<ShieldProbe> => {
    const v = await run(bwrap, ['--version']);
    if (v.code !== 0) return { ok: false, reason: 'bwrap is not installed' };
    if (!versionAtLeast(v.out, [0, 9]))
      return { ok: false, reason: `bwrap too old for --tmp-overlay (${v.out})` };
    const dir = mkdtempSync(join(tmpdir(), 'shield-probe-'));
    try {
      const r = await run(bwrap, [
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
      ]);
      return r.code === 0
        ? { ok: true }
        : { ok: false, reason: `nested bwrap does not start: ${r.out.slice(0, 200)}` };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  })();
  return probe;
}

/** Test only: forget the cached probe. */
export function resetShieldProbe(): void {
  probe = undefined;
}

let warned = false;

export interface ShieldableCommand {
  bin: string;
  args: string[];
}

/**
 * Wraps a session command in the shield when it applies (Linux/WSL, sandbox not off, a linked worktree). `mode: 'off'` is the
 * `sandbox.mainCloneShield` switch. Falls back to the command unchanged, with one WARN per process, when bwrap cannot do it.
 */
export async function shieldCommand<C extends ShieldableCommand>(
  cmd: C,
  o: {
    gitDirs: string[];
    mainCloneShield: 'auto' | 'off';
    sandboxMode: 'required' | 'best_effort' | 'off';
    platform?: NodeJS.Platform;
    warn?: (m: string) => void;
    probe?: () => Promise<ShieldProbe>;
  },
): Promise<C> {
  if ((o.platform ?? process.platform) !== 'linux') return cmd;
  if (o.mainCloneShield === 'off' || o.sandboxMode === 'off') return cmd;
  const args = mainCloneShieldArgs({ gitDirs: o.gitDirs });
  if (!args) return cmd;
  const p = await (o.probe ?? shieldAvailable)();
  if (!p.ok) {
    if (!warned) {
      warned = true;
      (o.warn ?? ((m: string) => process.stderr.write(`${m}\n`)))(
        `WARN sandbox: main-clone shield unavailable (${p.reason}); sandbox stubs can reach ${[...new Set(o.gitDirs)].join(', ')} while sessions run`,
      );
    }
    return cmd;
  }
  return { ...cmd, bin: 'bwrap', args: [...args, '--', cmd.bin, ...cmd.args] };
}

/** Test only: allow the one-time warning again. */
export function resetShieldWarning(): void {
  warned = false;
}
