import { createHash } from 'node:crypto';
import { chmodSync, constants, existsSync, lstatSync, rmSync } from 'node:fs';
import { lstat, mkdir, open, readdir, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, sep } from 'node:path';
import { commitEnv } from '../git/identity.ts';
import type { Logger } from '../log.ts';
import type { RunnerPaths } from '../paths.ts';
import { PNPM_NO_SWITCH_ENV } from '../toolchain/pnpm.ts';

export interface Sandbox {
  agentId: string;
  root: string;
  /** Agent HOME / USERPROFILE (.gitconfig with the agent identity, tool caches). */
  home: string;
  /** CLAUDE_CONFIG_DIR. */
  configDir: string;
  scratch: string;
  /**
   * Private temp dir (TMPDIR/TMP/TEMP). On Linux/macOS it is a short path directly under /tmp (`/tmp/aom-<10 hex>`),
   * mode 0700: Unix socket paths are limited to 108 bytes and tools such as Chromium put sockets under TMPDIR
   * (Claude Code's sandbox nests a further `claude-<uid>` dir inside it), so a TMPDIR under the data dir was too long.
   */
  tmp: string;
  /**
   * Runner-level package caches shared by every agent of this runner (`<runner root>/cache`, see `cacheEnv`).
   * Optional so callers and test fixtures that build a Sandbox by hand keep working.
   */
  cacheRoot?: string;
}

/** Sub-directories of `<runner root>/cache`: one per package manager. */
export const CACHE_KINDS = [
  'nuget',
  'nuget-http',
  'nuget-plugins',
  'npm',
  'pnpm',
  'yarn',
  'pip',
  'gradle',
  'maven',
  'go-mod',
  'go-build',
] as const;
export type CacheKind = (typeof CACHE_KINDS)[number];

/** `<runner root>/cache`. */
export const sharedCacheRoot = (paths: Pick<RunnerPaths, 'root'>): string => join(paths.root, 'cache');

/** Absolute directory of one shared cache. */
export const sharedCacheDir = (cacheRoot: string, kind: CacheKind): string => join(cacheRoot, kind);

/**
 * Where .NET keeps the shared memory and lock files behind named mutexes on Linux (it ignores TMPDIR). NuGet takes a
 * named mutex (`NuGet-Migrations`), so `dotnet build`/`test`/`restore` fail with "The system cannot open the device or
 * file specified" when the sandbox cannot write here.
 */
export const DOTNET_SHM_DIR = '/tmp/.dotnet';

/**
 * pnpm 12's lock folders: fixed paths under /tmp (it ignores TMPDIR), one set per uid. The only /tmp paths besides
 * DOTNET_SHM_DIR that the sandbox may write; each is checked first (usablePnpmLockDirs).
 */
export const PNPM_LOCK_DIR_NAMES = [
  'pnpm-store-operation-locks',
  'pnpm-dir-locks',
  'pnpm-verify-deps-install-locks',
] as const;

/** `<root>/<name>-<uid>` for each of PNPM_LOCK_DIR_NAMES. */
export const pnpmLockDirs = (uid: number, root = '/tmp'): string[] =>
  PNPM_LOCK_DIR_NAMES.map((n) => `${root}/${n}-${uid}`);

/**
 * Env that makes every package manager use the runner's shared caches (never the agent's empty private HOME).
 * Cargo is left out on purpose: its home also holds installed binaries and credentials.
 */
export function cacheEnv(cacheRoot: string): Record<string, string> {
  const d = (k: CacheKind) => sharedCacheDir(cacheRoot, k);
  return {
    NUGET_PACKAGES: d('nuget'),
    NUGET_HTTP_CACHE_PATH: d('nuget-http'),
    NUGET_PLUGINS_CACHE_PATH: d('nuget-plugins'),
    npm_config_cache: d('npm'),
    // pnpm 8-10 read npm_config_*, pnpm 11 and later only pnpm_config_*: same store for both
    npm_config_store_dir: d('pnpm'),
    pnpm_config_store_dir: d('pnpm'),
    YARN_CACHE_FOLDER: d('yarn'),
    PIP_CACHE_DIR: d('pip'),
    // caches only: no gradle.properties is handed out with it (ensureSharedCaches removes one)
    GRADLE_USER_HOME: d('gradle'),
    MAVEN_OPTS: `-Dmaven.repo.local=${d('maven')}`,
    GOMODCACHE: d('go-mod'),
    GOCACHE: d('go-build'),
  };
}

/** .NET variables for a sandboxed agent; `DOTNET_CLI_HOME` is the agent's own writable dir. */
export function dotnetEnv(cliHome: string): Record<string, string> {
  return {
    DOTNET_CLI_HOME: cliHome,
    DOTNET_SKIP_FIRST_TIME_EXPERIENCE: '1',
    DOTNET_NOLOGO: '1',
    DOTNET_CLI_TELEMETRY_OPTOUT: '1',
    DOTNET_GENERATE_ASPNET_CERTIFICATE: 'false',
    DOTNET_ADD_GLOBAL_TOOLS_TO_PATH: '0',
    // NuGet checks package signature certificates against CRL/OCSP hosts the sandbox does not allow: don't wait for them
    NUGET_CERT_REVOCATION_MODE: 'offline',
    // no build servers that outlive the shift
    MSBUILDDISABLENODEREUSE: '1',
    DOTNET_CLI_USE_MSBUILD_SERVER: '0',
    UseSharedCompilation: 'false',
    // One MSBuild process, no worker nodes. `dotnet build`/`test` of more than one project starts one node per CPU, and
    // each node binds a named pipe, which .NET implements as a Unix socket at the HARD-CODED path `/tmp/MSBuild<pid>`
    // (not under TMPDIR). The sandbox's /tmp is read-only (bind fails: "SocketException: Unknown socket error", the
    // build hangs) and, before that, the Linux seccomp filter refuses socket(AF_UNIX) ("Permission denied" in
    // NamedPipeServerStream, the stack seen in card P4-7). MSBuild sizes its node count from Environment.ProcessorCount,
    // which DOTNET_PROCESSOR_COUNT caps, so a plain `dotnet build`/`test` runs in-process. Verified in the real sandbox.
    // Side effect: every .NET process of the agent (also the test host) sees one CPU.
    DOTNET_PROCESSOR_COUNT: '1',
    // SourceLink (Microsoft.Build.Tasks.Git, built into the SDK) reads `<repo>/.gitmodules` on every build. The sandbox
    // protects that path (Claude Code's mandatory write-deny list masks it with /dev/null when it does not exist), and
    // in a repository without the file the build fails with "Access to the path '.../.gitmodules' is denied". Agent
    // builds have no use for source-control metadata; EnableSourceLink=false alone does not stop the probe.
    EnableSourceControlManagerQueries: 'false',
  };
}

/** Names of every variable the sandbox env adds for caches and .NET (the unsandboxed DevOps engineer keeps its own). */
export const CACHE_ENV_KEYS: string[] = [
  ...Object.keys(cacheEnv('/')),
  ...Object.keys(dotnetEnv('/')),
  'NUGET_FALLBACK_PACKAGES',
  'AOM_GRADLE_HOME',
];

/**
 * Where Python writes its compiled files: the agent's own home, never next to the imported modules (a pinned tool folder
 * stays unchanged) and never the shared cache (one agent's compiled code is never loaded by another agent's Python).
 */
export function pycacheEnv(home: string): { PYTHONPYCACHEPREFIX: string } {
  return { PYTHONPYCACHEPREFIX: join(home, '.cache', 'python-pycache') };
}

/** The user's own NuGet packages folder, when it exists: offered to the agents as a read-only NuGet fallback folder. */
export function userNugetPackages(realHome: string = homedir()): string | undefined {
  const dir = join(realHome, '.nuget', 'packages');
  return existsSync(dir) ? dir : undefined;
}

/** Creates the shared cache directories (idempotent) and removes a `gradle.properties` from the shared Gradle folder. */
export async function ensureSharedCaches(cacheRoot: string, log?: Logger): Promise<void> {
  await Promise.all(CACHE_KINDS.map((k) => mkdir(sharedCacheDir(cacheRoot, k), { recursive: true })));
  await removeGradleUserProperties(cacheRoot, log);
}

/**
 * The shared Gradle folder is handed out as GRADLE_USER_HOME with caches only. A `gradle.properties` there would apply
 * to every Gradle build of every agent (JVM options, proxy settings, credentials), and agents can write the folder, so
 * one found when the folder is handed out is removed (a file, a link or a folder of that name). True when one was removed.
 */
export async function removeGradleUserProperties(cacheRoot: string, log?: Logger): Promise<boolean> {
  const file = join(sharedCacheDir(cacheRoot, 'gradle'), 'gradle.properties');
  try {
    await lstat(file);
  } catch {
    return false;
  }
  try {
    await rm(file, { recursive: true, force: true });
    log?.warn(`removed ${file}: the shared Gradle folder holds caches only`);
    return true;
  } catch (err) {
    log?.warn(`could not remove ${file}: ${String(err)}`);
    return false;
  }
}

/** Creates `/tmp/.dotnet` the way .NET does (world-writable) so the sandbox can be told to write there. Linux only. */
export async function ensureDotnetShm(): Promise<void> {
  if (process.platform !== 'linux') return;
  try {
    await mkdir(DOTNET_SHM_DIR, { recursive: true, mode: 0o777 });
    chmodSync(DOTNET_SHM_DIR, 0o777);
  } catch {
    /* owned by another user or not creatable: .NET then fails as before, nothing else is affected */
  }
}

/** Reasons already logged per folder: a foreign folder is reported once per process, not on every shift. */
const pnpmLockWarned = new Set<string>();

const errCode = (e: unknown): string => (e as NodeJS.ErrnoException)?.code ?? String(e);

/**
 * Creates pnpm 12's lock folders (PNPM_LOCK_DIR_NAMES) for the runner's own uid, mode 0700, so the sandbox can be told
 * to write there. Never follows a symlink: an existing entry that is a symlink, not a directory or owned by another uid
 * is left alone, not granted, and the reason is logged. Linux only (a `root` override is for tests); never throws.
 * Returns the folders that passed.
 */
export async function ensurePnpmLockDirs(
  opts: { root?: string; uid?: number; log?: (msg: string) => void } = {},
): Promise<string[]> {
  if (process.platform !== 'linux' && opts.root === undefined) return [];
  const uid = opts.uid ?? process.getuid?.();
  if (uid === undefined) return [];
  const log = opts.log ?? ((m: string) => process.stderr.write(`${m}\n`));
  const warn = (dir: string, reason: string) => {
    const key = `${dir}\0${reason}`;
    if (pnpmLockWarned.has(key)) return;
    pnpmLockWarned.add(key);
    log(`pnpm lock folder ${dir} not added to the sandbox write list: ${reason}`);
  };
  const ok: string[] = [];
  for (const dir of pnpmLockDirs(uid, opts.root)) {
    try {
      // not recursive: any existing entry, also a symlink, gives EEXIST and is checked below
      await mkdir(dir, { mode: 0o700 });
    } catch (e) {
      if (errCode(e) !== 'EEXIST') {
        warn(dir, `cannot create (${errCode(e)})`);
        continue;
      }
    }
    let fh: Awaited<ReturnType<typeof open>> | undefined;
    try {
      // O_NOFOLLOW + O_DIRECTORY: a symlink (ELOOP) or a non-directory (ENOTDIR) is refused, never followed; the stat
      // and chmod below act on this exact inode, so nothing can be swapped in between
      fh = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      const st = await fh.stat();
      if (st.uid !== uid) {
        warn(dir, `owned by uid ${st.uid}, not ${uid}`);
        continue;
      }
      if ((st.mode & 0o777) !== 0o700) await fh.chmod(0o700);
      ok.push(dir);
    } catch (e) {
      const c = errCode(e);
      // with O_DIRECTORY Linux reports a symlink as ENOTDIR, not ELOOP: lstat (never follows) tells the two apart
      const st = await lstat(dir).catch(() => undefined);
      const link = st?.isSymbolicLink() ?? false;
      // a 0700 folder of another user cannot even be opened (EACCES): name its owner, which is the real reason
      const foreign = st?.isDirectory() && st.uid !== uid ? st.uid : undefined;
      warn(
        dir,
        link || c === 'ELOOP'
          ? 'is a symlink'
          : c === 'ENOTDIR'
            ? 'is not a directory'
            : foreign !== undefined
              ? `owned by uid ${foreign}, not ${uid}`
              : `unusable (${c})`,
      );
    } finally {
      await fh?.close().catch(() => undefined);
    }
  }
  return ok;
}

/**
 * pnpm 12's lock folders that may go on a sandbox write list: real directories (lstat, a symlink is never followed)
 * owned by the runner's uid with mode 0700. Creates and changes nothing, logs nothing (ensurePnpmLockDirs does).
 * Linux only (a `root` override is for tests).
 */
export function usablePnpmLockDirs(opts: { root?: string; uid?: number } = {}): string[] {
  if (process.platform !== 'linux' && opts.root === undefined) return [];
  const uid = opts.uid ?? process.getuid?.();
  if (uid === undefined) return [];
  return pnpmLockDirs(uid, opts.root).filter((d) => {
    try {
      const st = lstatSync(d);
      return st.isDirectory() && !st.isSymbolicLink() && st.uid === uid && (st.mode & 0o777) === 0o700;
    } catch {
      return false; // missing: not granted (the sandbox could not bind it anyway)
    }
  });
}

/**
 * Root of the agents' short tmp dirs on POSIX: `/tmp`, or an absolute `AOM_AGENT_TMP_ROOT`. A runner started inside a
 * tester shift (the E2E suite's mock runner) gets it from the shift's env, because `/tmp` itself is read-only there.
 */
export function agentTmpRoot(env: NodeJS.ProcessEnv = process.env): string {
  const r = env.AOM_AGENT_TMP_ROOT;
  const root = r && isAbsolute(r) ? r.replace(/\/+$/, '') : '';
  return root || '/tmp';
}

/** `<agentTmpRoot>/aom-<hash of runner data dir + agent id>` on POSIX; `<agent dir>/tmp` on Windows. */
export function agentTmpDir(paths: RunnerPaths, agentId: string): string {
  if (process.platform === 'win32') return join(paths.agentDir(agentId), 'tmp');
  const h = createHash('sha256')
    .update(`${dirname(paths.agentDir(agentId))}\0${agentId}`)
    .digest('hex');
  return `${agentTmpRoot()}/aom-${h.slice(0, 10)}`;
}

/**
 * The Claude Code config dir of an agent on an account: `claude` for main (so nothing on disk moves), `claude-acct-<key>`
 * for any other. One per account per agent, so concurrent shifts of one agent on different accounts never share (or write
 * back) a credentials file.
 */
export const accountConfigDirName = (account?: string): string =>
  account && account !== 'main' ? `claude-acct-${account}` : 'claude';

export function sandboxFor(paths: RunnerPaths, agentId: string, account?: string): Sandbox {
  const root = paths.agentDir(agentId);
  return {
    agentId,
    root,
    home: join(root, 'home'),
    configDir: join(root, accountConfigDirName(account)),
    scratch: join(root, 'scratch'),
    tmp: agentTmpDir(paths, agentId),
    cacheRoot: sharedCacheRoot(paths),
  };
}

/**
 * An empty or half-made `.git` folder at the root of an agent folder makes Claude Code's sandbox fail every Bash call
 * (it binds `.git` read-only and must create a `.git/hooks` mount point inside it). Best effort, never throws:
 * a `.git` without HEAD or without config is removed when empty or moved aside; a repository without `hooks` gets an
 * empty one. A `git init` or clone cut off by the sandbox (which denies writing `.git/config`) leaves HEAD without
 * config; the sandbox then fails every Bash call because it cannot create the `.git/config` mount point in the
 * read-only `.git`, so such a folder is not a repository to keep. Files and symlinks are left alone; git is never run.
 */
async function repairBrokenGit(roots: string[], log?: Logger): Promise<void> {
  const exists = (p: string) =>
    lstat(p).then(
      () => true,
      () => false,
    );
  for (const root of roots) {
    const dotGit = join(root, '.git');
    try {
      const st = await lstat(dotGit).catch(() => null);
      if (!st || !st.isDirectory()) continue;
      const complete = (await exists(join(dotGit, 'HEAD'))) && (await exists(join(dotGit, 'config')));
      if (!complete) {
        const entries = await readdir(dotGit);
        if (entries.length === 0) {
          await rmdir(dotGit);
          log?.warn(`removed an empty .git folder at ${root}`);
        } else {
          const moved = `${dotGit}.broken-${Date.now()}`;
          await rename(dotGit, moved);
          log?.warn(`moved a broken .git folder at ${root} to ${moved}`);
        }
      } else {
        await mkdir(join(dotGit, 'hooks'), { recursive: true });
      }
    } catch (e) {
      const msg = `could not repair .git at ${root}: ${e instanceof Error ? e.message : String(e)}`;
      if (log) log.warn(msg);
      else process.stderr.write(`${msg}\n`);
    }
  }
}

/**
 * Creates `agents/<id>/{home,claude,scratch,tmp}` and the agent's `.gitconfig` (idempotent; rewritten every time).
 * Commits made in the sandbox carry `identity`, the one the runner resolved for the project (backlog #65: the owner's
 * own name, never the agent's or the product's). Without an identity the file has no `[user]` section, so git refuses
 * to commit. `_agentName` is kept for callers; it is not written anywhere a client could see.
 */
export async function ensureSandbox(
  paths: RunnerPaths,
  agentId: string,
  _agentName: string,
  identity?: { name: string; email: string } | null,
  /** The Claude account of the shift (absent: main). */
  account?: string,
  /** Where a pnpm lock folder that cannot be granted is reported (default: stderr). */
  opts: {
    log?: Logger;
    /**
     * The caller deals with a `.git` in scratch itself (the shift start's stub check), or a live shift, chat or delegate
     * of the agent uses the folder: it is left as it is here. Every caller in the product passes it explicitly.
     */
    keepScratchGit?: boolean;
  } = {},
): Promise<Sandbox> {
  const sb = sandboxFor(paths, agentId, account);
  await Promise.all([sb.home, sb.configDir, sb.scratch].map((d) => mkdir(d, { recursive: true })));
  await mkdir(sb.tmp, { recursive: true, mode: 0o700 });
  await repairBrokenGit(opts.keepScratchGit ? [sb.home, sb.tmp] : [sb.home, sb.scratch, sb.tmp], opts.log);
  if (process.platform !== 'win32') await writeTmpOwner(sb.tmp, paths, agentId);
  const log = opts.log;
  if (sb.cacheRoot) await ensureSharedCaches(sb.cacheRoot, log);
  await ensureDotnetShm();
  await ensurePnpmLockDirs(log ? { log: (m) => log.warn(m) } : {});
  const gitconfig = [
    ...(identity ? ['[user]', `\tname = ${identity.name}`, `\temail = ${identity.email}`] : []),
    '[commit]',
    '\tgpgsign = false',
    '[core]',
    '\tautocrlf = false',
    '[init]',
    '\tdefaultBranch = main',
    '',
  ].join('\n');
  await writeFile(join(sb.home, '.gitconfig'), gitconfig);
  return sb;
}

/** Environment that makes every child process (agent, git) use the agent's private home and identity. */
export function sandboxEnv(
  sb: Sandbox,
  realHome: string = homedir(),
  /** Variables of the agent toolchains (DOTNET_ROOT, JAVA_HOME, ...), already checked by the registry. */
  toolchainEnv: Record<string, string> = {},
  /** The resolved commit identity: author and committer of every commit in the sandbox (an agent cannot pick another). */
  identity?: { name: string; email: string } | null,
): Record<string, string> {
  const nugetFallback = userNugetPackages(realHome);
  return {
    ...toolchainEnv,
    ...(sb.cacheRoot ? cacheEnv(sb.cacheRoot) : {}),
    ...dotnetEnv(sb.home),
    ...pycacheEnv(sb.home),
    ...(identity ? commitEnv(identity) : {}),
    // read-only: packages already restored for the user are found without a download
    ...(nugetFallback ? { NUGET_FALLBACK_PACKAGES: nugetFallback } : {}),
    // the workstation's checked pnpm runs as it is; a repository pin never makes it fetch another version
    ...PNPM_NO_SWITCH_ENV,
    HOME: sb.home,
    USERPROFILE: sb.home,
    GIT_CONFIG_GLOBAL: join(sb.home, '.gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    CLAUDE_CONFIG_DIR: sb.configDir,
    AOM_SCRATCH: sb.scratch,
    // GRADLE_USER_HOME under a plain name: Claude Code's subprocess scrub removes GRADLE_USER_HOME (and any JVM option
    // naming gradle.user.home) from every shell, so the agent's instructions say to export GRADLE_USER_HOME from this.
    ...(sb.cacheRoot ? { AOM_GRADLE_HOME: sharedCacheDir(sb.cacheRoot, 'gradle') } : {}),
    TMPDIR: sb.tmp,
    TMP: sb.tmp,
    TEMP: sb.tmp,
  };
}

/** Empty file in `agents/<id>/` of a DevOps engineer, written when one of its shifts starts. */
export const DEVOPS_MARKER = '.devops';

/** `agent.wipe`: removes `agents/<id>` recursively. Idempotent. */
export async function wipeAgent(paths: RunnerPaths, agentId: string): Promise<{ removed: boolean }> {
  const dir = paths.agentDir(agentId);
  const existed = existsSync(dir);
  await rm(dir, { recursive: true, force: true });
  await rm(agentTmpDir(paths, agentId), { recursive: true, force: true });
  return { removed: existed };
}

/** The same as `wipeAgent`, synchronous (used where the caller cannot await, e.g. re-pairing). */
export function wipeAgentSync(paths: RunnerPaths, agentId: string): { removed: boolean } {
  const dir = paths.agentDir(agentId);
  const existed = existsSync(dir);
  rmSync(dir, { recursive: true, force: true });
  rmSync(agentTmpDir(paths, agentId), { recursive: true, force: true });
  return { removed: existed };
}

/**
 * `<agent TMPDIR>/.aom-owner`: `{"agents": <data dir>/agents, "agentId": <id>}`. It says which runner and agent the dir
 * belongs to, so a runner can remove the temp dir of an agent that no longer exists (`removeOrphanAgentTmps`).
 */
export const TMP_OWNER_FILE = '.aom-owner';

/** Entries of an agent's TMPDIR that survive the end of a shift (a compile cache is rebuilt slowly and is small). */
export const TMP_KEEP = ['node-compile-cache', TMP_OWNER_FILE] as const;

/**
 * Writes the owner file through a new file and a rename, so whatever the agent left at that name (a symlink, a hard link
 * to another file) is replaced, never written through. Never throws: without the file the dir is only never swept.
 */
async function writeTmpOwner(tmp: string, paths: RunnerPaths, agentId: string): Promise<void> {
  const part = join(tmp, `${TMP_OWNER_FILE}.${process.pid}.${Date.now().toString(36)}`);
  try {
    await writeFile(part, `${JSON.stringify({ agents: paths.agents, agentId })}\n`, {
      mode: 0o600,
      flag: 'wx',
    });
    await rename(part, join(tmp, TMP_OWNER_FILE));
  } catch {
    await rm(part, { force: true }).catch(() => undefined);
  }
}

/** The owner file of an agent temp dir, or null. Opened without following a symlink or blocking on a FIFO. */
async function readTmpOwner(file: string): Promise<{ agents: string; agentId: string } | null> {
  let fh: Awaited<ReturnType<typeof open>> | undefined;
  try {
    fh = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = await fh.stat();
    if (!st.isFile() || st.size > 4096) return null;
    const o = JSON.parse(await fh.readFile('utf8')) as { agents?: unknown; agentId?: unknown };
    if (typeof o?.agents !== 'string' || typeof o.agentId !== 'string') return null;
    // an agent id is one path segment
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(o.agentId)) return null;
    return { agents: o.agents, agentId: o.agentId };
  } catch {
    return null;
  } finally {
    await fh?.close().catch(() => undefined);
  }
}

/** Agent TMPDIR -> number of shifts/chats that use it right now (this process). */
const tmpHolds = new Map<string, number>();

/**
 * Marks the agent's TMPDIR as in use by a shift or chat; the returned function releases it (idempotent). An agent has
 * one shift at a time, but a chat of the same agent (or a resumed shift) can use the same TMPDIR, so end-of-shift
 * cleanup only runs when nobody holds it.
 */
export function holdAgentTmp(sb: Pick<Sandbox, 'tmp'>): () => void {
  tmpHolds.set(sb.tmp, (tmpHolds.get(sb.tmp) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const n = (tmpHolds.get(sb.tmp) ?? 1) - 1;
    if (n <= 0) tmpHolds.delete(sb.tmp);
    else tmpHolds.set(sb.tmp, n);
  };
}

export function agentTmpHeld(tmp: string): boolean {
  return (tmpHolds.get(tmp) ?? 0) > 0;
}

/**
 * Removes the per-shift content of one agent TMPDIR (build copies, Claude Code's `claude-<uid>/<cwd>` dirs, sockets,
 * card attachments), keeping `TMP_KEEP`. Safe by construction: it only lists the direct entries of `tmp`, removes each
 * with `rm` (a symlink is unlinked, never followed), refuses a `tmp` that is itself a symlink or not a directory or
 * whose last segment is not `aom-*` / `tmp`, and does nothing while a shift or chat holds the dir. Never throws;
 * returns the number of entries removed.
 */
export async function cleanAgentTmp(tmp: string): Promise<number> {
  try {
    if (agentTmpHeld(tmp)) return 0;
    const parts = tmp.split(sep).filter(Boolean);
    const base = parts[parts.length - 1] ?? '';
    if (!(base.startsWith('aom-') || base === 'tmp') || parts.length < 2) return 0;
    const st = await lstat(tmp);
    if (!st.isDirectory() || st.isSymbolicLink()) return 0;
    let removed = 0;
    for (const name of await readdir(tmp)) {
      if ((TMP_KEEP as readonly string[]).includes(name)) continue;
      try {
        await rm(join(tmp, name), { recursive: true, force: true, maxRetries: 2 });
        removed++;
      } catch {
        /* busy or not ours: leave it, the next sweep tries again */
      }
    }
    return removed;
  } catch {
    return 0;
  }
}

/**
 * Runner start: cleans the TMPDIR of every agent that has a directory under `<data dir>/agents`. The naming scheme
 * `/tmp/aom-<hash of data dir + agent id>` makes other runners' and other agents' dirs unreachable from here.
 * `skipAgentIds`: agents whose shift is about to be resumed (a function is read after the listing, so an agent named
 * in a review benchmark's lease before its folder was made is always seen).
 */
export async function sweepAgentTmps(
  paths: RunnerPaths,
  skipAgentIds: Iterable<string> | (() => Iterable<string>) = [],
): Promise<{ agents: number; removed: number }> {
  let ids: string[] = [];
  try {
    ids = await readdir(paths.agents);
  } catch {
    return { agents: 0, removed: 0 };
  }
  const skip = new Set(typeof skipAgentIds === 'function' ? skipAgentIds() : skipAgentIds);
  let agents = 0;
  let removed = 0;
  for (const id of ids) {
    if (skip.has(id)) continue;
    const tmp = agentTmpDir(paths, id);
    if (!existsSync(tmp)) continue;
    agents++;
    removed += await cleanAgentTmp(tmp);
  }
  return { agents, removed };
}

/**
 * Runner start (POSIX): removes the temp dirs of THIS runner's agents that no longer exist. `wipeAgent` removes an agent's
 * temp dir with its folder, but when `agents/<id>` (or the whole data dir) goes some other way (a reset, a hand cleanup,
 * a wipe that stopped half way) the temp dir and its compile cache stayed in `/tmp` for good. A dir is removed only when
 * all of these hold: it is a real dir (no symlink) of our user named `aom-<10 hex>` under the agent temp root; its owner
 * file names this runner's agents folder and an agent id whose temp dir is exactly this dir (the name is this runner's hash
 * of that id, so a copied or forged owner file cannot point anywhere else); `agents/<id>` does not exist; the id is not in
 * `skipAgentIds` (shifts about to be resumed); and nobody holds the dir. Dirs without an owner file are never touched.
 * Never throws; returns the number of dirs removed.
 */
export async function removeOrphanAgentTmps(
  paths: RunnerPaths,
  skipAgentIds: Iterable<string> | (() => Iterable<string>) = [],
): Promise<number> {
  if (process.platform === 'win32') return 0;
  const root = agentTmpRoot();
  const uid = process.getuid?.();
  let names: string[] = [];
  try {
    names = await readdir(root);
  } catch {
    return 0;
  }
  // read after the listing (see sweepAgentTmps)
  const skip = new Set(typeof skipAgentIds === 'function' ? skipAgentIds() : skipAgentIds);
  let removed = 0;
  for (const name of names) {
    if (!/^aom-[0-9a-f]{10}$/.test(name)) continue;
    const dir = `${root}/${name}`;
    try {
      const st = await lstat(dir);
      if (!st.isDirectory() || st.isSymbolicLink() || (uid !== undefined && st.uid !== uid)) continue;
      const owner = await readTmpOwner(join(dir, TMP_OWNER_FILE));
      if (!owner || owner.agents !== paths.agents) continue;
      if (agentTmpDir(paths, owner.agentId) !== dir) continue;
      if (skip.has(owner.agentId) || agentTmpHeld(dir)) continue;
      // gone only when the lookup says so: an unreadable or unmounted agents folder (EACCES, EIO, ...) keeps the dir
      const gone = await lstat(paths.agentDir(owner.agentId)).then(
        () => false,
        (e: NodeJS.ErrnoException) => e?.code === 'ENOENT',
      );
      if (!gone) continue;
      await rm(dir, { recursive: true, force: true, maxRetries: 2 });
      removed++;
    } catch {
      /* busy or gone: the next start tries again */
    }
  }
  return removed;
}

/** A check tmp dir (`RunManager.checkLaunch`: `aom-check-<slug of the key, at most 16>`). */
const CHECK_TMP_NAME = /^aom-check-[a-z0-9-]{1,16}$/;
/** A check tmp this old was left by a runner that stopped mid-check: far beyond any check or suite timeout. */
export const CHECK_TMP_STALE_MS = 24 * 3600_000;

/**
 * Runner start (POSIX): removes the check tmp dirs (with a unit run's test root in them) that a crashed or killed runner
 * left under the agent temp root; the supervisor removes them itself when the checks end. Only real dirs (no symlink) of
 * our user named `aom-check-*` and untouched for 24 h. Never throws; returns the number of dirs removed.
 */
export async function removeStaleCheckTmps(
  root: string = agentTmpRoot(),
  now: number = Date.now(),
  maxAgeMs: number = CHECK_TMP_STALE_MS,
): Promise<number> {
  if (process.platform === 'win32') return 0;
  const uid = process.getuid?.();
  let names: string[] = [];
  try {
    names = await readdir(root);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    if (!CHECK_TMP_NAME.test(name)) continue;
    const dir = `${root}/${name}`;
    try {
      const st = await lstat(dir);
      if (!st.isDirectory() || st.isSymbolicLink() || (uid !== undefined && st.uid !== uid)) continue;
      if (now - st.mtimeMs < maxAgeMs) continue;
      await rm(dir, { recursive: true, force: true, maxRetries: 2 });
      removed++;
    } catch {
      /* busy or gone: the next start tries again */
    }
  }
  return removed;
}
