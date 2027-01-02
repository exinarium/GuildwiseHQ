import { lstatSync, readlinkSync, realpathSync, type Stats, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { homeSecretsOf, type ScopedVault, scopedVaultHidden } from '../adapters/claude-policy.ts';
import { gitAdminDirOf } from '../adapters/codex.ts';
import { scanMasksFor } from '../adapters/read-only-dirs.ts';
import { protectedGitPaths, refFence } from '../git/harden.ts';
import type { WriteScope } from './write-scope.ts';

/**
 * An OS sandbox for a whole agent CLI (Gemini CLI, opencode): bubblewrap around the CLI process itself, so the CLI, its tools and
 * every command it starts share one set of guarantees that the runner owns instead of whatever the CLI offers (docs/RUNNER.md,
 * "Sandbox parity of the other runtimes"). Claude Code and Codex sandbox only the agent's shell; these CLIs have no such split,
 * so the model traffic goes through the box as well, by the egress proxy (`egress-proxy.ts`).
 *
 * What the process sees:
 * - a filesystem that is empty except for: `/usr` and the system links (read-only), `/etc` (read-only), a fresh `/proc` and `/dev`,
 *   a private `/tmp`, and the paths below, each at its own absolute path;
 * - writable: the working folder (read-only for a role that cannot edit), the agent's private home, scratch and temp folders, the
 *   shared package caches, `/tmp/.dotnet` and the pnpm lock folders, the harness's own state folder and, for a role that commits, the worktree's git admin folder, `objects`,
 *   `refs` and `logs` of the main repository (its `config` and `hooks` stay read-only);
 * - read-only: the toolchain folders, the runner's `bin/` and the `aom` script's folder, the CLI's install, the vault and the
 *   reference repositories (their secret files masked with /dev/null, whole folders that are too big to check left out);
 * - NOT there: the owner's home, the runner's data directory with its token and secrets, other agents' folders, `~/.ssh`, the Docker
 *   socket, other users' processes (new PID namespace), the host network (a new network namespace with only a loopback that reaches
 *   the egress proxy).
 * The files named in `hiddenFromShell` (the CLI's own login) exist for the CLI but not for the commands it starts: the shell is
 * a shim that runs the real shell in a second sandbox with those paths masked.
 */
export interface HarnessSandboxInput {
  cwd: string;
  /** The working folder is read-only: no edit tool, or a chat. */
  readOnlyCwd: boolean;
  home: string;
  scratch: string;
  tmp: string;
  cacheRoot?: string;
  /** More writable folders: the CLI's own state folder. */
  writable: string[];
  /** Read-only folders: toolchain, runner bin, the CLI install, the vault, added folders. */
  readonly: string[];
  /** Reference repositories (read-only, secret files masked). */
  readDirs: string[];
  /**
   * Card shifts: vault clones (in `readDirs`) of which the other projects' folders and the `.git` are masked
   * (`scopedVaultHidden`, an empty tmpfs over a folder, /dev/null over a file). If that list cannot be made, the whole clone
   * is hidden (fail closed). Absent: every folder opens as before.
   */
  scopedVaults?: ScopedVault[];
  /** The main repositories' `.git` dirs of a linked worktree. */
  gitDirs: string[];
  /** The agent commits: the worktree's git admin folder, objects, refs and logs become writable. */
  mayCommit: boolean;
  /**
   * The role never moves its own branch: the worktree's `HEAD` is bound read-only over its writable admin folder (commits
   * write the branch ref, never HEAD). Absent or false: unchanged.
   */
  fenceHead?: boolean;
  /** The runner's IPC socket, for the `aom` command. */
  ipcSocket?: string;
  /** The egress proxy's Unix socket on the host. */
  proxySocket: string;
  /** The loopback port the bridge listens on inside the sandbox. */
  bridgePort: number;
  /** Paths the CLI needs but its shell must not see (files or folders). */
  hiddenFromShell: string[];
  /** Where the shell shim lives (a folder the runner wrote, mounted read-only first in `PATH`). Needed with `hiddenFromShell`. */
  shimDir?: string;
  /**
   * A CLI that starts its shell by absolute path (`/bin/bash`, Codex) never looks in PATH: the shim is mounted over the box's own
   * `bash` instead, and the real shell is reachable only at `REAL_SHELL_IN_BOX` (the shim runs it in the nested sandbox).
   */
  shellOverride?: { shim: string; real: string };
  /**
   * DevOps outer box only: the guard shell (`box/guard-shell.ts`) bound read-only over the box's bash, so every command the CLI
   * starts is checked by the DevOps guard first; the real bash is reachable only at `GUARD_REAL_SHELL_IN_BOX`.
   */
  guardShell?: { shim: string; real: string };
  /**
   * GWP-638: the session's shell is the aom-only shim. The launcher is then the real bash started --noprofile --norc -p (no
   * startup file, no BASH_ENV/ENV file, no imported function before the CLI starts).
   */
  aomOnlyShell?: boolean;
  nugetFallbackDir?: string;
  dotnetShmDir?: string;
  /** pnpm 12's fixed lock folders under /tmp that passed `usablePnpmLockDirs` (Linux); writable. */
  pnpmLockDirs?: string[];
  /** The `bwrap` binary (default: `bwrap` on PATH). */
  bwrap?: string;
  /**
   * quiet-approvals phase B: a DevOps box (inner or outer). No user namespace inside it (`--disable-userns`), no
   * capabilities, and `/etc/ssh` left out; nothing in it may start a nested sandbox (no hidden-file shim with it).
   */
  devopsBox?: boolean;
  /**
   * quiet-approvals R5-B1: extra folders bound through an fd the runner opened and checked (`--bind-fd`/`--ro-bind-fd`); the
   * fd is passed to bubblewrap at `fdIndex`.
   */
  fdBinds?: Array<{ fdIndex: number; real: string; writable: boolean }>;
  /** gate-fixes-2 Rework 1 (S7 for S13): paths inside writable fd-bound folders bound read-only after them (the ref fence). */
  fdFence?: string[];
  /**
   * Path-limited edit (`write-scope.ts`): the working folder is bound read-only whatever `readOnlyCwd` says, and only these
   * folders and existing files inside it are bound writable after it. Absent: the working folder as `readOnlyCwd` says.
   */
  writeScope?: WriteScope;
  /**
   * GWP-654 (DevOps box): folders inside a writable folder hidden behind an empty tmpfs (a CLI's workspace config in the
   * request folder): the CLI sees them empty at its start, and nothing written there reaches the host.
   */
  maskDirs?: string[];
  /**
   * GWP-665 (DevOps box): files and folders inside a writable folder (the config dir) bound read-only over themselves: the box
   * (the CLI included) can read them but never write, replace or remove them during the turn.
   */
  roOverlays?: Array<{ src: string; dest: string }>;
  /**
   * GWP-698: a file the runner wrote, shown read-only at another path inside the box (a session's own copy of a CLI's shared
   * config file). The source must exist; the destination must be a regular file on the host (it is the mount point): nothing
   * is ever created on the host for it, a missing one refuses the launch.
   */
  fileBinds?: Array<{ src: string; dest: string }>;
}

/** System folders every program needs. Links (merged /usr) are recreated as links, real folders are bound read-only. */
const SYSTEM_DIRS = ['/bin', '/sbin', '/lib', '/lib32', '/lib64', '/libx32'];
/** Bound read-only in every box, before anything else. */
const BASE_RO_BINDS = ['/usr', '/etc'];

function exists(p: string): boolean {
  try {
    statSync(p);
    return true;
  } catch {
    return false;
  }
}

/** A regular file, not a link (a link at a mount point would move the bind elsewhere). */
function isRegularFile(p: string): boolean {
  try {
    return lstatSync(p).isFile();
  } catch {
    return false;
  }
}

const inside = (parent: string, child: string): boolean => {
  const p = resolve(parent);
  const c = resolve(child);
  return c === p || c.startsWith(`${p}/`);
};

/** How the box shows one of `SYSTEM_DIRS` on this host: a link to the same target, a read-only bind, or not at all. */
function systemDirEntry(d: string): { link: string } | 'ro' | null {
  try {
    if (lstatSync(d).isSymbolicLink()) return { link: readlinkSync(d) };
    return exists(d) ? 'ro' : null;
  } catch {
    return null; // absent on this distribution
  }
}

/**
 * devops-box-access: the system folders every box binds read-only (`/usr`, `/etc` and the real `SYSTEM_DIRS` of this host; a
 * merged-usr link is not a bind, it resolves into `/usr`). The single source of that part of the argv and of the boxed
 * session's working directories.
 */
export function systemRoBinds(): string[] {
  return [...BASE_RO_BINDS, ...SYSTEM_DIRS.filter((d) => systemDirEntry(d) === 'ro')];
}

/**
 * `optional`: emitted as `--ro-bind-try` / `--bind-try`, for a path that may vanish between the listing and the spawn (the
 * ref fence): bubblewrap then skips it instead of failing or creating a mount point on the host (GWP-480).
 */
export type Mount = {
  kind: 'bind' | 'ro-bind' | 'tmpfs' | 'ro-null';
  src?: string;
  dest: string;
  optional?: true;
};

/** What the mount list needs: the sandbox input, with the egress proxy socket optional (a box plan has none yet). */
export type HarnessMountInput = Omit<
  HarnessSandboxInput,
  'proxySocket' | 'bridgePort' | 'hiddenFromShell'
> & {
  proxySocket?: string;
  /** The owner's real home (default: the OS user's): its secret paths are masked inside any folder bound from it. */
  realHome?: string;
};

/**
 * The bubblewrap arguments (up to and excluding the `--` before the command). Pure apart from reading the host's system links and
 * scanning the reference repositories for secret files; unit tested with the real bubblewrap.
 */
export function harnessBwrapArgs(i: HarnessSandboxInput): string[] {
  const args: string[] = [
    '--unshare-user',
    '--unshare-pid',
    '--unshare-ipc',
    '--unshare-uts',
    '--unshare-cgroup-try',
    '--unshare-net',
    '--die-with-parent',
    '--new-session',
    '--proc',
    '/proc',
    '--dev',
    '/dev',
    '--tmpfs',
    '/tmp',
    '--tmpfs',
    '/run',
    ...BASE_RO_BINDS.flatMap((d) => ['--ro-bind', d, d]),
  ];
  if (i.devopsBox) {
    if (i.shimDir || i.shellOverride || i.hiddenFromShell.length)
      throw new Error('a DevOps box starts no nested sandbox (no hidden-file shim)');
    args.splice(1, 0, '--disable-userns', '--cap-drop', 'ALL');
    if (exists('/etc/ssh')) args.push('--tmpfs', '/etc/ssh');
  }
  for (const d of SYSTEM_DIRS) {
    const e = systemDirEntry(d);
    if (e === 'ro') args.push('--ro-bind', d, d);
    else if (e) args.push('--symlink', e.link, d);
  }
  let guardShellArgs: string[] = [];
  if (i.guardShell) {
    if (!i.devopsBox) throw new Error('the DevOps guard shell is for a DevOps box only');
    if (i.shellOverride || i.shimDir)
      throw new Error('the DevOps guard shell cannot be combined with another shell shim');
    const covered = guardShellPaths();
    if (!covered.length) throw new Error('no bash on this host for the DevOps guard shell to cover');
    const { shim, real } = i.guardShell;
    // bound LAST (after every mount, fd bind and fence): a later bind of an ancestor (a CLI or toolchain folder such as
    // `/usr/bin`) would otherwise show the host's unguarded bash again at a covered path
    guardShellArgs = [
      '--ro-bind',
      real,
      GUARD_REAL_SHELL_IN_BOX,
      ...covered.flatMap((p) => ['--ro-bind', shim, p]),
    ];
  }
  if (i.shellOverride) {
    args.push('--ro-bind', i.shellOverride.real, REAL_SHELL_IN_BOX);
    // the box's bash (and sh) are the shim: whatever starts `/bin/bash` by its absolute path runs the masked shell
    for (const p of guardShellPaths()) args.push('--ro-bind', i.shellOverride.shim, p);
  }
  const mounts = harnessMounts(i);
  // parents before children, so a read-only parent never hides a writable child bound earlier
  mounts.sort((a, b) => a.dest.length - b.dest.length);
  // R5-B1: the checked folders last, by their fd (the inode the runner checked), never by a path bubblewrap resolves again
  const fdArgs = (i.fdBinds ?? []).flatMap((f) => [
    f.writable ? '--bind-fd' : '--ro-bind-fd',
    String(f.fdIndex),
    f.real,
  ]);
  const seen = new Set<string>();
  for (const m of mounts) {
    const key = `${m.kind}:${m.dest}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (m.kind === 'bind') args.push(m.optional ? '--bind-try' : '--bind', m.src as string, m.dest);
    else if (m.kind === 'ro-bind')
      args.push(m.optional ? '--ro-bind-try' : '--ro-bind', m.src as string, m.dest);
    else if (m.kind === 'ro-null') args.push('--ro-bind', '/dev/null', m.dest);
    else args.push('--tmpfs', m.dest);
  }
  args.push(...fdArgs);
  // `-try`: a fence path removed since the listing is skipped, never created on the host (GWP-480)
  for (const p of i.fdFence ?? []) if (exists(p)) args.push('--ro-bind-try', p, p);
  args.push(...guardShellArgs);
  // gate-fixes-5 (F1): every box's root is read-only, LAST, so a write to a folder that is not bound fails loudly (EROFS)
  // instead of landing in the box's tmpfs root. Not recursive: every bind, /tmp, /run and /dev keep their own modes.
  args.push('--remount-ro', '/');
  return args;
}

/**
 * devops-box-access: the box's mounts (binds, read-only binds and masks) in the order they are listed, before the argv sorts
 * parents first and drops duplicates. Without `proxySocket` (a plan not launched yet) its folder is simply not in the list.
 * `harnessBwrapArgs` and the boxed session's working directories (`boundDirsOf`) both read it.
 */
export function harnessMounts(i: HarnessMountInput): Mount[] {
  const mounts: Mount[] = [];
  const bind = (p: string, writable: boolean): void => {
    if (exists(p)) mounts.push({ kind: writable ? 'bind' : 'ro-bind', src: p, dest: p });
  };
  const scope = i.writeScope;
  bind(i.cwd, !i.readOnlyCwd && !scope);
  // path-limited edit: only the allowed folders and files are writable (longer paths, so bound after the working folder)
  if (scope)
    for (const p of [...scope.dirs, ...scope.files]) if (inside(i.cwd, p) && p !== i.cwd) bind(p, true);
  for (const p of [i.home, i.tmp]) bind(p, true);
  // the scratch folder is writable unless it IS the (read-only) working folder
  if (!(i.readOnlyCwd && (inside(i.scratch, i.cwd) || inside(i.cwd, i.scratch)))) bind(i.scratch, true);
  if (i.cacheRoot) bind(i.cacheRoot, true);
  if (i.dotnetShmDir) bind(i.dotnetShmDir, true);
  for (const p of i.pnpmLockDirs ?? []) bind(p, true);
  for (const p of i.writable) bind(p, true);
  for (const p of i.readonly) bind(p, false);
  if (i.nugetFallbackDir) bind(i.nugetFallbackDir, false);
  if (i.ipcSocket) bind(dirname(i.ipcSocket), false);
  if (i.proxySocket) bind(dirname(i.proxySocket), false);
  if (i.shimDir) mounts.push({ kind: 'ro-bind', src: i.shimDir, dest: i.shimDir });
  // reference repositories: read-only, secret files masked; a clone too big to check is not opened at all
  for (const d of i.readDirs) {
    const masks = scanMasksFor(d);
    if (!masks) continue;
    bind(d, false);
    for (const f of masks.files) mounts.push({ kind: 'ro-null', dest: f });
    for (const dir of masks.dirs) mounts.push({ kind: 'tmpfs', dest: dir });
  }
  // git: a linked worktree commits into <repo>/.git/worktrees/<name>, objects, refs and logs; config and hooks stay read-only
  const admin = gitAdminDirOf(i.cwd);
  for (const common of i.gitDirs) {
    bind(common, false);
    if (i.mayCommit && (!i.readOnlyCwd || scope) && admin) {
      for (const p of [admin, `${common}/objects`, `${common}/refs`, `${common}/logs`]) bind(p, true);
      // the same HEAD rule as the CLI's own policy (`headFence`): read-only over the writable admin folder (longer path)
      if (i.fenceHead) bind(join(admin, 'HEAD'), false);
    }
  }
  // gate-fixes-2 S7: the ref fence, read-only over the writable refs (bound after them)
  // gate-fixes-2 S7 / GWP-480: `-try`, so a branch deleted since the listing is skipped instead of planted as an empty file
  if (i.gitDirs.length)
    for (const p of refFence(i.cwd))
      if (exists(p)) mounts.push({ kind: 'ro-bind', src: p, dest: p, optional: true });
  // The pointers and the configuration git reads (the worktree's `.git` file, `commondir`, `gitdir`, `config`, `hooks` of its
  // administrative folder) are read-only in the box whatever else is writable: git runs later outside the box and a
  // configuration the agent wrote (core.fsmonitor, a hook) would run there (security review, finding 9). A file bound read-only
  // cannot be replaced or removed either.
  for (const p of protectedGitPaths(i.cwd))
    if (inside(i.cwd, p) || i.gitDirs.some((g) => inside(g, p)))
      mounts.push({ kind: 'ro-bind', src: p, dest: p });
  // A sign-in folder or credential file inside a bound folder (a folder bound from the owner's home) is hidden again:
  // an empty tmpfs over a folder, /dev/null over a file.
  const bound = mounts.filter((m) => m.kind === 'bind' || m.kind === 'ro-bind').map((m) => m.dest);
  for (const s of homeSecretsOf(i.realHome ?? homedir(), undefined, [i.home])) {
    if (!bound.some((b) => b !== s && inside(b, s))) continue;
    try {
      mounts.push(statSync(s).isDirectory() ? { kind: 'tmpfs', dest: s } : { kind: 'ro-null', dest: s });
    } catch {
      // not there: nothing to hide
    }
  }
  // GWP-654: after the writable binds (the argv sorts parents first, so the mask always lands over the bound folder)
  // GWP-665: read-only over the writable config dir (sorted after it), so no command of the turn changes what the CLI or a later
  // command reads from there (the config dir, never the request folder the masks below are in)
  for (const o of i.roOverlays ?? []) mounts.push({ kind: 'ro-bind', src: o.src, dest: o.dest });
  for (const dir of i.maskDirs ?? []) mounts.push({ kind: 'tmpfs', dest: dir });
  // GWP-698: a session's own file over a shared one (longer than the folder bound around it, so bound after it). Fail closed:
  // a missing source or mount point refuses the box, never an empty file planted on the host or a shared file shown instead
  for (const f of i.fileBinds ?? []) {
    if (!isRegularFile(f.src)) throw new Error(`sandbox: the file to bind is missing: ${f.src}`);
    if (!isRegularFile(f.dest)) throw new Error(`sandbox: the file to bind over is missing: ${f.dest}`);
    mounts.push({ kind: 'ro-bind', src: f.src, dest: f.dest });
  }
  // GWP-658: a card shift's vault clone without the other projects' folders and its `.git`. Appended last, and nothing stays
  // bound or masked at or below a hidden path (a scan mask would plant its name in the tmpfs, a bind would re-open it).
  for (const v of i.scopedVaults ?? []) {
    const root = resolve(v.dir);
    const shown = mounts.some(
      (m) => (m.kind === 'bind' || m.kind === 'ro-bind') && (inside(m.dest, root) || inside(root, m.dest)),
    );
    if (!shown) continue;
    const masks = scopedVaultMasks(v);
    if (!masks)
      process.stderr.write(
        `WARN sandbox: the project folders of the vault ${root} could not be listed; the vault is hidden in this session\n`,
      );
    const hidden = masks ? masks.hidden : [root];
    for (let k = mounts.length - 1; k >= 0; k--) {
      const dest = mounts[k]?.dest;
      if (dest !== undefined && hidden.some((h) => inside(h, dest))) mounts.splice(k, 1);
    }
    mounts.push(...(masks ? masks.mounts : [{ kind: 'tmpfs' as const, dest: root }]));
  }
  return mounts;
}

/**
 * How a scoped vault is masked in the box: each path of `scopedVaultHidden` (strict), a tmpfs over a folder, /dev/null over a
 * file. A symbolic link is left alone (resolved inside the box, its target is masked or not bound) and a missing path needs
 * nothing. null: the list or a path cannot be resolved; the caller hides the whole clone (fail closed).
 */
function scopedVaultMasks(v: ScopedVault): { hidden: string[]; mounts: Mount[] } | null {
  let hidden: string[];
  try {
    hidden = scopedVaultHidden(v, { strict: true });
  } catch {
    return null;
  }
  const out: Mount[] = [];
  for (const h of hidden) {
    let st: Stats;
    try {
      st = lstatSync(h);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      return null;
    }
    if (st.isSymbolicLink()) continue;
    out.push(st.isDirectory() ? { kind: 'tmpfs', dest: h } : { kind: 'ro-null', dest: h });
  }
  return { hidden, mounts: out };
}

/** Where the real shell lives inside a box whose `bash` is replaced by the shim. */
export const REAL_SHELL_IN_BOX = '/run/aom-real-bash';

/**
 * The real bash inside a box whose bash is the DevOps guard shell. Its base name is `bash`, so the guard's classifier judges a
 * call to it as a shell (a name like `aom-real-bash` would let `/run/aom-real-bash -c '<cmd>'` pass unjudged).
 */
export const GUARD_REAL_SHELL_IN_BOX = '/run/aom-guard/bash';

/**
 * The bash paths a shell shim is bound over on this host: `/usr/bin/bash` and `/bin/bash` where each is a real file in a real
 * folder (a merged-usr link resolves into `/usr`, so it is covered by `/usr/bin/bash`).
 */
export function guardShellPaths(): string[] {
  const out: string[] = [];
  for (const p of ['/usr/bin/bash', '/bin/bash']) {
    try {
      if (exists(p) && !lstatSync(p).isSymbolicLink() && !lstatSync(dirname(p)).isSymbolicLink()) out.push(p);
    } catch {
      // not there on this distribution
    }
  }
  return out;
}

const sq = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * The shell shim: what the CLI finds as `bash` (and `sh`) first in PATH. It runs the real shell in a second sandbox of its own, in
 * which the paths in `hidden` are masked (a file with /dev/null, a folder with an empty tmpfs) and the variables in `unset` do not
 * exist. The commands the model runs therefore never see the CLI's login, even though the CLI itself needs it. The masks are chosen
 * when each command starts, so a file the CLI creates during the session (a migrated login) is hidden from then on too.
 */
export function shellShimScript(
  realShell: string,
  hidden: string[],
  unset: string[],
  bwrap = 'bwrap',
  /** The shim's own interpreter. When the shim REPLACES the box's bash (and `sh` is bash) it must not be `/bin/sh`. */
  interpreter = '/bin/sh',
  /** The shell runs only `aom ...` (see `AOM_ONLY_VALIDATOR`): the shim is then the enforcement, whatever the CLI's own rules say. */
  aomOnly?: { trustedScripts: string[] },
): string {
  for (const p of [...hidden, ...unset, realShell, bwrap, ...(aomOnly?.trustedScripts ?? [])])
    if (/['\n]/.test(p))
      throw new Error('a path or name with a quote or a newline cannot go into the shell shim');
  if (aomOnly && !/bash$/.test(interpreter))
    throw new Error('the aom-only shell needs bash as the shim interpreter');
  const list = hidden.map((p) => `'${p}'`).join(' ');
  const unsets = unset.map((v) => `--unsetenv '${v}'`).join(' ');
  // aom-only: the startup variables the prologue collected, referenced and never interpolated (a hostile name cannot break the
  // quoting of the eval)
  const strip = aomOnly ? String.raw` \"\${aom_strip[@]}\"` : '';
  const evalLine = String.raw`eval "exec '${bwrap}' --unshare-pid --unshare-ipc --unshare-uts --die-with-parent --bind / / --proc /proc --dev /dev $masks ${unsets}${strip} -- '${realShell}' \"\$@\""`;
  // aom-only: the shim itself runs privileged (one shebang word only), so no BASH_ENV/ENV file and no imported function (one
  // named `exec` or `shift` would take over the check) runs before or inside it
  return `#!${interpreter}${aomOnly ? ' -p' : ''}
${aomOnly ? aomOnlyPrologue(aomOnly.trustedScripts) : ''}masks=""
for f in ${list || "''"}; do
  [ -n "$f" ] || continue
  if [ -d "$f" ]; then masks="$masks --tmpfs '$f'"
  elif [ -e "$f" ]; then masks="$masks --ro-bind /dev/null '$f'"; fi
done
${evalLine}
`;
}

/**
 * The shell of a role that has no `shell` tool, and of every chat, in a box where the CLI's own rules cannot be trusted to hold
 * (Codex, whose shell tool always exists): the box's `bash` is this shim, and it runs a command only when the command is exactly
 * `aom` and its arguments, written as plain words or in quotes without any expansion. No `;`, `&&`, `|`, redirection, `$`, backtick,
 * subshell, glob, brace or newline outside quotes, and no `$`, backtick, backslash or `!` inside double quotes, so what runs is the
 * runner's `aom` command and nothing the model composed around it. `bash <script>` is allowed for the runner's own scripts
 * (`trustedScripts`, read-only in the box), which is how a `#!/usr/bin/env bash` helper starts. (Owner decision Q68.)
 *
 * After the check the real shell is started from the checked values only, never with the caller's own arguments (GWP-638): a
 * non-login, non-interactive bash with `--noprofile --norc -p`. The login and interactive flags (`-l`, `--login`, `-i`, and those
 * letters combined with `-c`, such as `-il -c`) are accepted and dropped (GWP-653), so the real shell reads no startup file, no
 * BASH_ENV/ENV file and no imported function. BASH_ENV, ENV, SHELLOPTS, BASHOPTS and every exported function are taken
 * out of its environment as well, so the commands it starts do not get them either.
 */
function aomOnlyPrologue(trustedScripts: string[]): string {
  const trusted = trustedScripts.map((t) => `${t.replace(/\/+$/, '')}/*`).join('|');
  return `aom_refuse() { echo "this agent may run only the aom command in the shell" >&2; exit 126; }
aom_valid() {
  local s="$1" n=\${#1} i=0 c st=0
  case "$s" in aom|"aom "*) ;; *) return 1 ;; esac
  case "$s" in *$'\n'*|*$'\r'*) return 1 ;; esac
  while [ "$i" -lt "$n" ]; do
    c="\${s:$i:1}"; i=$((i+1))
    case $st in
      0) case "$c" in
           [A-Za-z0-9_./:=@%+,-]|" ") ;;
           "'") st=1 ;;
           '"') st=2 ;;
           *) return 1 ;;
         esac ;;
      1) [ "$c" = "'" ] && st=0 ;;
      2) case "$c" in
           '"') st=0 ;;
           '$'|'\`'|'\\'|'!') return 1 ;;
         esac ;;
    esac
  done
  [ "$st" -eq 0 ]
}
aom_cmd=""; aom_mode=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -l|-i|-il|-li|--login|--noprofile|--norc) shift ;;
    -c|-lc|-cl|-ic|-ci|-ilc|-icl|-lic|-lci|-cil|-cli) shift; [ "$#" -ge 1 ] || aom_refuse; aom_mode=c; aom_cmd="$1"; shift; break ;;
    -*) aom_refuse ;;
    *) aom_mode=file; break ;;
  esac
done
case "$aom_mode" in
  c) [ "$#" -eq 0 ] || aom_refuse; aom_valid "$aom_cmd" || aom_refuse
     set -- --noprofile --norc -p -c "$aom_cmd" ;;
  file) ${trusted ? `case "$1" in *..*) aom_refuse ;; ${trusted}) ;; *) aom_refuse ;; esac` : 'aom_refuse'}
     set -- --noprofile --norc -p "$@" ;;
  *) aom_refuse ;;
esac
unset BASH_ENV ENV
aom_strip=(--unsetenv BASH_ENV --unsetenv ENV --unsetenv SHELLOPTS --unsetenv BASHOPTS)
while IFS= read -r -d '' aom_kv; do
  case "$aom_kv" in BASH_FUNC_*=*) aom_strip+=(--unsetenv "\${aom_kv%%=*}") ;; esac
done < /proc/self/environ
`;
}

export interface WrappedCommand {
  bin: string;
  args: string[];
  env: Record<string, string>;
}

/** The environment that sends the CLI and every command it starts through the bridge. */
export function proxyEnv(port: number): Record<string, string> {
  const url = `http://127.0.0.1:${port}`;
  return {
    HTTP_PROXY: url,
    HTTPS_PROXY: url,
    http_proxy: url,
    https_proxy: url,
    ALL_PROXY: url,
    NO_PROXY: '127.0.0.1,localhost,::1',
    no_proxy: '127.0.0.1,localhost,::1',
    // Node 24+: make fetch and http honour the variables above
    NODE_USE_ENV_PROXY: '1',
  };
}

/**
 * `bwrap <sandbox> -- sh -c '<bridge>; exec "$@"' sh <bin> <args>`: the bridge (`socat`) turns the loopback port into the proxy
 * socket and dies with the sandbox.
 */
export function wrapInHarnessSandbox(
  i: HarnessSandboxInput,
  cmd: { bin: string; args: string[]; env: Record<string, string> },
): WrappedCommand {
  const bridge = `socat TCP-LISTEN:${i.bridgePort},bind=127.0.0.1,fork,reuseaddr UNIX-CONNECT:${sq(i.proxySocket)} >/dev/null 2>&1 &`;
  // give the bridge a moment to listen before the CLI makes its first request
  const script = `${bridge} sleep 0.2; exec "$@"`;
  const env = { ...cmd.env };
  if (i.shimDir) env.PATH = `${i.shimDir}:${env.PATH ?? '/usr/bin:/bin'}`;
  // runner-bare-bin (blocker 2): Claude Code's env scrub wraps every Bash call and hook in its own bubblewrap; under this box's
  // `--disable-userns` that nested sandbox cannot start (ENOSPC). The box is the sandbox: the scrub is off in it, never nested.
  if (i.devopsBox) env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB = '0';
  // the launcher must not be the masking shim itself: with the shim over `bash`, it runs the real shell
  const launcher = i.guardShell
    ? GUARD_REAL_SHELL_IN_BOX
    : i.shellOverride
      ? REAL_SHELL_IN_BOX
      : i.aomOnlyShell
        ? realShellPath() // the box's own bash: without shellOverride only PATH holds the shim
        : '/bin/sh';
  // GWP-623, GWP-638: a launcher that is bash is a non-login bash that reads no startup file (~/.bashrc of the persistent box
  // home is read by a bash with piped stdin and no SHLVL, with the CLI's unmasked view), no BASH_ENV/ENV file and no imported
  // function, before the CLI starts. `-p` does not take BASH_ENV out of the CLI's environment (the tester's bridges stay).
  const cleanFlags = launcherIsBash(i) ? ['--noprofile', '--norc', '-p'] : [];
  return {
    bin: i.bwrap ?? 'bwrap',
    args: [...harnessBwrapArgs(i), '--', launcher, ...cleanFlags, '-c', script, 'sh', cmd.bin, ...cmd.args],
    env,
  };
}

/** Is the box launcher of `wrapInHarnessSandbox` a bash (which then gets `--noprofile --norc -p`)? */
function launcherIsBash(i: HarnessSandboxInput): boolean {
  if (i.guardShell || i.aomOnlyShell) return true;
  if (i.shellOverride) return /bash$/.test(i.shellOverride.real);
  return binShIsBash();
}

/** `/bin/sh` is bash on this host (some distributions): as `sh` it still imports exported functions, so it gets the flags too. */
export function binShIsBash(): boolean {
  try {
    return /(^|\/)bash$/.test(realpathSync('/bin/sh'));
  } catch {
    return false;
  }
}

/** Which `bash` the shim wraps: the host's, found in the standard places (inside the sandbox `/usr` and the links are there). */
export function realShellPath(): string {
  for (const p of ['/usr/bin/bash', '/bin/bash']) if (exists(p)) return p;
  return '/bin/sh';
}
