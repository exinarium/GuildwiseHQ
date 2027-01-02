import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { delimiter, join, resolve as resolvePath, sep } from 'node:path';
import {
  containerRuntimeMasks,
  DEVOPS_INHERITED_ENV,
  homeSecretsOf,
  onPath,
} from '../adapters/claude-policy.ts';
import {
  macHiddenReadPatterns,
  probeMacRunBox,
  realOrSelf,
  resolvedMounts,
  SANDBOX_EXEC,
} from '../box/macos-launch.ts';
import {
  MAC_CONTAINER_SOCKET_DIRS,
  MAC_RESOLVER_SOCKET,
  type MacScopedProfileInput,
  macScopedProfile,
} from '../box/macos-profile.ts';
import { resolverMount } from '../box/resolver.ts';
import type { Mount } from '../sandbox/harness-sandbox.ts';
import { checkEnvVar, ENV_ALLOW, SECRETISH } from '../toolchain/registry.ts';
import { HOST_IDENTITY_ENV, HOST_LOCALE_CA_ENV, HOST_PROXY_ENV } from './sandbox-env.ts';

/**
 * The service sandbox (docs/design/run-and-integration-tests.md, D10): setup steps and services of a run environment run
 * under the runner's own bubblewrap profile, not the DevOps engineer's session sandbox. Compared with an agent's shell:
 * - the host network (no `--unshare-net`): a dev server must listen on a port a browser can reach;
 * - the same unreadable set (credential folders in the real home, the runner's data dir), plus the sockets that would
 *   let a process break out: the system and session buses, systemd's user manager (`systemd-run --user` would start a
 *   unit outside the sandbox) and Docker's socket (Unix sockets are not filtered here, unlike in an agent's shell);
 * - writes only to the run worktrees, the shared package caches and a private run tmp dir (bound over `/tmp`);
 * - read-only access to the .NET user secrets (`~/.microsoft/usersecrets`, shown at the services' HOME): they are the
 *   secrets a developer keeps outside the repository for `dotnet run` in Development, and only run services get them;
 * - NOT `--die-with-parent`: services outlive the runner process and a shift (the runner re-adopts them).
 */

export interface SandboxSpec {
  /** The runner's data dir: unreadable (the worktrees and caches below are re-opened). */
  runnerRoot: string;
  /** The real home of the OS user: its credential folders are unreadable. */
  realHome: string;
  /** Run worktrees (read-write). */
  worktrees: string[];
  /** The shared package caches (`<runner root>/cache`, read-write). */
  cacheRoot: string;
  /** Private tmp dir of the environment: bound over `/tmp`; the services' HOME lives in it. */
  runTmp: string;
  /** The clones' git dirs the linked worktrees point at: readable (git needs them), never writable. */
  gitDirs?: string[];
  /** More paths made readable again (read-only) after the masks, like the toolchains of a hidden home. */
  readOnly?: string[];
  /** OS user id for `/run/user/<uid>` (injectable for tests). */
  uid?: number;
  /** Mount the .NET user secrets (default true). The builder's checks never get them. */
  userSecrets?: boolean;
  /**
   * `host` (default): the host network, as services need. `none`: a network namespace of its own (`--unshare-net`, only
   * loopback): the handoff checks and the worktree preparation, which must never download anything.
   */
  network?: 'host' | 'none';
  /**
   * More paths to make unreadable, like the runner root (release prep: the machine data dir, so sibling pairings stay
   * hidden). Masked before every other path, so a parent mask never covers a child mask made earlier.
   */
  extraMasked?: string[];
  /** `--die-with-parent`: the command's tree ends with the runner. Off by default (services outlive the runner). */
  dieWithParent?: boolean;
  /** The resolver config to make reachable (default `/etc/resolv.conf`; injectable for tests). */
  resolvConf?: string;
  /** The system paths that are masked (default `containerRuntimeMasks()`; injectable for tests). */
  systemMasks?: string[];
  /** A unit run's private test root: `host` (inside `runTmp`) bound read-write at `inside`. */
  testRoot?: { host: string; inside: string };
  /** Owner-chosen sign-in folders (account folders from the configuration): unreadable like the credential folders. */
  signInDirs?: string[];
}

/** The variable a unit run reads its test root from (the runner tests' `test/tmp-root.ts`). */
export const TEST_ROOT_ENV = 'AOM_TEST_TMP';
/** Name of a unit run's test root inside the tmpfs that masks the runner data dir. */
export const CHECK_TEST_ROOT_NAME = 'check-test-root';

/**
 * Where a unit run's test root shows inside the sandbox: a mount point in the tmpfs that masks the runner data dir
 * (outside every tmp root, and nothing is created on the host). Undefined when the data dir is not masked as a directory
 * (a symlinked or missing data dir): bwrap could not create the mount point on the read-only root.
 */
export function checkTestRootInside(
  spec: Pick<SandboxSpec, 'runnerRoot' | 'realHome' | 'uid' | 'extraMasked' | 'systemMasks' | 'signInDirs'>,
): string | undefined {
  try {
    if (lstatSync(spec.runnerRoot).isSymbolicLink()) return undefined;
    const real = realpathSync(spec.runnerRoot);
    if (!lstatSync(real).isDirectory() || !maskedPaths(spec).includes(real)) return undefined;
    return join(real, CHECK_TEST_ROOT_NAME);
  } catch {
    return undefined;
  }
}

/** The services' HOME inside the sandbox (inside the private `/tmp`). */
export const SERVICE_HOME = '/tmp/home';

/** `~/.microsoft/usersecrets` of the real home: the .NET user secrets that `dotnet run` needs in Development. */
export const userSecretsDir = (realHome: string): string => join(realHome, '.microsoft', 'usersecrets');

/** Directories and files that stay out of reach, skipping the ones that do not exist (bwrap cannot create them). */
export function maskedPaths(
  spec: Pick<SandboxSpec, 'runnerRoot' | 'realHome' | 'uid' | 'extraMasked' | 'systemMasks' | 'signInDirs'>,
): string[] {
  const uid = spec.uid ?? process.getuid?.();
  const all = existingReal([
    ...(spec.extraMasked ?? []),
    spec.runnerRoot,
    ...homeSecretsOf(spec.realHome, spec.signInDirs),
    ...(spec.systemMasks ?? containerRuntimeMasks()),
    ...(uid !== undefined ? [`/run/user/${uid}`] : []),
  ]);
  // a mask inside a masked runtime dir (`/run/user/<uid>` under `/run/user`) adds only an empty mount point whose name
  // would show in the parent's listing
  const runtime = all.filter((q) => q.startsWith('/run/') || q.startsWith('/var/run/'));
  return all.filter((p) => !runtime.some((q) => q !== p && p.startsWith(`${q}${sep}`)));
}

/** The real paths of the entries that exist, each once. */
function existingReal(all: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of new Set(all)) {
    try {
      if (lstatSync(p).isSymbolicLink()) continue; // a symlink is masked through its target (listed separately)
      // `/var/run` is usually a link to `/run`: two spellings of one file are masked once (bwrap cannot create the
      // second mount point under a path it has already covered).
      const real = realpathSync(p);
      if (seen.has(real)) continue;
      seen.add(real);
      out.push(real);
    } catch {
      // not there: nothing to mask
    }
  }
  return out;
}

/** The bubblewrap arguments (without the command); the command follows `--`. */
export function bwrapArgs(spec: SandboxSpec): string[] {
  return bwrapSetup(spec).args;
}

function bwrapSetup(spec: SandboxSpec): { args: string[]; warning?: string } {
  const args = [
    '--ro-bind',
    '/',
    '/',
    '--dev',
    '/dev',
    '--proc',
    '/proc',
    '--unshare-pid',
    '--unshare-ipc',
    ...(spec.network === 'none' ? ['--unshare-net'] : []),
    ...(spec.dieWithParent ? ['--die-with-parent'] : []),
    '--cap-drop',
    'ALL',
  ];
  for (const p of maskedPaths(spec)) {
    try {
      if (lstatSync(p).isDirectory()) args.push('--tmpfs', p);
      else args.push('--ro-bind', '/dev/null', p);
    } catch {
      // gone meanwhile
    }
  }
  // DNS: after the masks, so the one file shows through the tmpfs. Not for `none`: no network, no lookups to serve.
  let warning: string | undefined;
  if (spec.network !== 'none') {
    const systemMasked = existingReal(spec.systemMasks ?? containerRuntimeMasks());
    const uid = spec.uid ?? process.getuid?.();
    const otherMasked = existingReal([
      spec.runnerRoot,
      ...homeSecretsOf(spec.realHome, spec.signInDirs),
      ...(uid !== undefined ? [`/run/user/${uid}`] : []),
    ]);
    const m = resolverMount(spec.resolvConf ?? '/etc/resolv.conf', systemMasked, otherMasked);
    if (m.bind) args.push('--ro-bind', m.bind, m.bind);
    warning = m.problem ? `run sandbox: DNS unavailable, ${m.problem}` : undefined;
  }
  // a re-open never exposes a masked path again: an entry that is a masked path or holds one is dropped
  const masks = maskedPaths(spec);
  const safe = (spec.readOnly ?? []).filter((r) => !masks.some((m) => m === r || m.startsWith(`${r}${sep}`)));
  for (const g of [...(spec.gitDirs ?? []), ...safe]) if (existsSync(g)) args.push('--ro-bind', g, g);
  args.push('--bind', spec.runTmp, '/tmp');
  for (const w of [...spec.worktrees, spec.cacheRoot]) args.push('--bind', w, w);
  // a unit run's test root: the one writable path a unit run adds (binaries may run from it: outside every tmp root)
  if (spec.testRoot) args.push('--bind', spec.testRoot.host, spec.testRoot.inside);
  // .NET user secrets (`dotnet run` in Development reads them): read-only, at the services' HOME. Services only: an
  // agent's shell never gets them.
  const secrets = userSecretsDir(spec.realHome);
  if (spec.userSecrets !== false && existsSync(secrets))
    args.push('--ro-bind', secrets, `${SERVICE_HOME}/.microsoft/usersecrets`);
  return { args, warning };
}

/** The clone's git dir a linked worktree points at (`<clone>/.git`), so a sandboxed `git` can read it. */
export function gitDirOf(worktree: string): string[] {
  try {
    const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(join(worktree, '.git'), 'utf8'));
    if (!m) return [];
    // <clone>/.git/worktrees/<name>  ->  <clone>/.git
    return [resolvePath(m[1] as string, '..', '..')];
  } catch {
    return [];
  }
}

/** `bwrap <args> -- cmd...` */
export function sandboxCommand(
  spec: SandboxSpec,
  argv: string[],
): { cmd: string; args: string[]; warning?: string } {
  const { args, warning } = bwrapSetup(spec);
  return { cmd: 'bwrap', args: [...args, '--', ...argv], ...(warning ? { warning } : {}) };
}

/**
 * `systemd-run --user --scope`: the command runs in a scope of its own under the user manager instead of in the runner
 * service's cgroup. The default `KillMode=control-group` of the runner's unit then does not kill the services when the
 * runner restarts or updates itself. The scope is entered by systemd-run itself, so the pid (and the process group the
 * runner made) stay those of the command and the runner can re-adopt it by pid and start time.
 */
export function scopeCommand(unit: string, argv: string[]): { cmd: string; args: string[] } {
  return { cmd: 'systemd-run', args: ['--user', '--scope', '--quiet', `--unit=${unit}`, '--', ...argv] };
}

/** The environment a sandboxed service gets: the runner's, without credentials, buses and the runner's own variables. */
export function scrubEnv(parent: NodeJS.ProcessEnv): Record<string, string> {
  const drop = new Set<string>([
    ...DEVOPS_INHERITED_ENV,
    'DBUS_SESSION_BUS_ADDRESS',
    'GIT_ASKPASS',
    'SSH_ASKPASS',
  ]);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(parent)) {
    if (v === undefined || drop.has(k)) continue;
    if (k.startsWith('AOM_') || /^(CLAUDE|ANTHROPIC)/.test(k) || SECRETISH.test(k)) continue;
    out[k] = v;
  }
  return out;
}

/**
 * What a sandboxed check, install, CI step, regression unit or service takes from the runner's environment: named
 * variables only, never a copy of the whole environment (no LD_*, glibc, NODE_OPTIONS or unknown variables).
 * HOME, TMPDIR, the caches and the offline switches are set by the caller.
 */
export function sandboxHostEnv(
  parent: NodeJS.ProcessEnv,
  toolchainEnv: Record<string, string> = {},
): Record<string, string> {
  const out: Record<string, string> = {};
  if (parent.PATH) out.PATH = parent.PATH;
  for (const k of [...HOST_LOCALE_CA_ENV, ...HOST_PROXY_ENV, ...HOST_IDENTITY_ENV]) {
    const v = parent[k];
    if (v) out[k] = v;
  }
  // toolchain roots the owner set for the runner (JAVA_HOME, DOTNET_ROOT, ...), checked like a registered toolchain's
  for (const k of ENV_ALLOW) {
    const v = parent[k];
    if (!v) continue;
    try {
      checkEnvVar(k, v);
      out[k] = v;
    } catch {
      /* not a plain tool path: left out */
    }
  }
  // the registered and detected toolchains (already checked by the registry) win over the runner's own values
  Object.assign(out, toolchainEnv);
  return out;
}

const run = (cmd: string, args: string[], timeoutMs = 8000): Promise<boolean> =>
  new Promise((resolve) => {
    try {
      execFile(cmd, args, { timeout: timeoutMs }, (err) => resolve(!err));
    } catch {
      resolve(false);
    }
  });

/**
 * The Seatbelt counterpart of `bwrapSetup` (macOS): the same `SandboxSpec`, as input of the one macOS profile generator.
 * The masked paths become hidden reads (not masks, so the worktrees and the cache below the runner root open again as the
 * Linux re-binds do); the clones' git dirs are readable and never writable; the run tmp dir, the worktrees, the cache and a
 * unit run's test root are the only writable folders. Nothing is bound over `/tmp`: HOME and TMPDIR point into the real run
 * tmp dir. `none` gives loopback only; container sockets are never reachable. Every path is resolved (Seatbelt checks the
 * resolved path: `/tmp` is `/private/tmp`). `realpath` and `exists` are test hooks.
 */
export function macRunProfileInput(
  spec: SandboxSpec,
  o: { realpath?: (p: string) => string; exists?: (p: string) => boolean } = {},
): MacScopedProfileInput {
  const rp = o.realpath ?? realpathSync;
  const exists = o.exists ?? existsSync;
  const real = (p: string): string => realOrSelf(p, rp);
  const home = real(spec.realHome);
  const masks = maskedPaths(spec);
  const safe = (spec.readOnly ?? []).filter((r) => !masks.some((m) => m === r || m.startsWith(`${r}${sep}`)));
  const readable = [...(spec.gitDirs ?? []), ...safe].filter((p) => exists(p)).map(real);
  const writable = [
    spec.runTmp,
    ...spec.worktrees,
    spec.cacheRoot,
    ...(spec.testRoot ? [spec.testRoot.host] : []),
  ].map(real);
  const { mounts, fileDests } = resolvedMounts(
    [
      ...readable.map((dest): Mount => ({ kind: 'ro-bind', dest })),
      ...writable.map((dest): Mount => ({ kind: 'bind', dest })),
    ],
    rp,
  );
  const containers = [
    ...(spec.systemMasks ?? containerRuntimeMasks()),
    '/var/run/docker.sock',
    ...MAC_CONTAINER_SOCKET_DIRS.map((d) => join(spec.realHome, d)),
  ];
  const denied = [...new Set(containers.flatMap((p) => [p, real(p)]))];
  return {
    mounts,
    fileDests,
    hiddenReads: [...new Set(masks.map(real))],
    hiddenReadPatterns: macHiddenReadPatterns(home),
    home,
    execAnywhere: true,
    network:
      spec.network === 'none'
        ? { ip: 'loopback', unixSocketDirs: [...new Set(writable)], deniedSockets: denied }
        : {
            ip: 'host',
            unixSocketDirs: [...new Set(writable)],
            unixSockets: [MAC_RESOLVER_SOCKET],
            deniedSockets: denied,
          },
  };
}

/**
 * `sandbox-exec -f <profile> cmd...`: the run profile is written to `profileDir` (`<runner root>/run-boxes`, hidden from
 * every box, so no boxed process can read or rewrite a profile a later launch uses; never the run tmp dir, which the box
 * can write), named by its content. `sandbox-exec` confines itself and then execs the command: the pid, the process group
 * and the start time stay the command's.
 */
export function seatbeltCommand(
  spec: SandboxSpec,
  argv: string[],
  profileDir: string,
  o: { realpath?: (p: string) => string; exists?: (p: string) => boolean } = {},
): { cmd: string; args: string[]; profileFile: string } {
  const text = macScopedProfile(macRunProfileInput(spec, o));
  mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  const file = join(profileDir, `run-${createHash('sha256').update(text).digest('hex').slice(0, 16)}.sb`);
  if (!existsSync(file)) {
    const part = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`;
    writeFileSync(part, text, { mode: 0o600 });
    renameSync(part, file);
  }
  return { cmd: SANDBOX_EXEC, args: ['-f', file, ...argv], profileFile: file };
}

/** The box a computer gives runs: bubblewrap on Linux, Seatbelt (`sandbox-exec`) on macOS. */
export type RunBox = 'bwrap' | 'seatbelt';

/** Why no run box can start on Linux (the text the owner has always seen there). */
export const LINUX_NO_BOX =
  'the private space for services (bubblewrap) is not available on this computer: install bubblewrap (`apt install bubblewrap`), or allow runs outside it in the settings of the Guildwise app (`"sandbox": "best_effort"` with `allowUnsandboxed`)';

/** The owner's own opt-out, named in every refusal. */
const OPT_OUT_HINT =
  'or allow runs outside it in the settings of the Guildwise app (`"sandbox": "best_effort"` with `allowUnsandboxed`)';

/** What this machine can do for services. Probed once per process (`probe*` are injectable for tests). */
export class ServiceLauncher {
  private bwrap: Promise<boolean> | undefined;
  private seatbelt: Promise<{ ok: boolean; reason: string }> | undefined;
  private scope: Promise<boolean> | undefined;
  private netns: Promise<boolean> | undefined;

  constructor(
    private readonly opts: {
      platform?: NodeJS.Platform;
      pathVar?: string;
      probeBwrap?: () => Promise<boolean>;
      /** darwin: a real trial of the run profile (default `probeMacRunBox`). */
      probeSeatbelt?: () => Promise<{ ok: boolean; reason: string }>;
      probeScope?: () => Promise<boolean>;
      probeNetns?: () => Promise<boolean>;
      /** `AOM_RUN_NO_SCOPE=1` turns the systemd scope off. */
      noScope?: boolean;
    } = {},
  ) {}

  private get platform(): NodeJS.Platform {
    return this.opts.platform ?? process.platform;
  }

  /** The box this computer gives runs, or null (probed once per process). */
  async box(): Promise<RunBox | null> {
    if (this.platform === 'linux') return (await this.bwrapAvailable()) ? 'bwrap' : null;
    if (this.platform === 'darwin') return (await this.seatbeltProbe()).ok ? 'seatbelt' : null;
    return null;
  }

  /** Can a process be started in a run box here (bubblewrap on Linux, Seatbelt on macOS)? */
  async sandboxAvailable(): Promise<boolean> {
    return (await this.box()) !== null;
  }

  /** Why no run box can start here, in words for the owner. Never names bubblewrap or apt off Linux. */
  async unavailableReason(): Promise<string> {
    if (this.platform === 'linux') return LINUX_NO_BOX;
    if (this.platform === 'darwin')
      return `the private space for services (macOS Seatbelt) cannot start on this computer: ${(await this.seatbeltProbe()).reason}; ${OPT_OUT_HINT}`;
    return `the private space for services is not available on ${this.platform}; ${OPT_OUT_HINT}`;
  }

  private seatbeltProbe(): Promise<{ ok: boolean; reason: string }> {
    this.seatbelt ??= this.opts.probeSeatbelt
      ? this.opts.probeSeatbelt()
      : Promise.resolve(probeMacRunBox(this.platform));
    return this.seatbelt;
  }

  /** Can a process be started under bubblewrap here (a trial run with the real profile's flags)? */
  private bwrapAvailable(): Promise<boolean> {
    this.bwrap ??= (async () => {
      if (this.platform !== 'linux') return false;
      if (this.opts.probeBwrap) return this.opts.probeBwrap();
      if (!onPath('bwrap', this.opts.pathVar ?? process.env.PATH ?? '')) return false;
      return run('bwrap', [
        '--ro-bind',
        '/',
        '/',
        '--dev',
        '/dev',
        '--proc',
        '/proc',
        '--unshare-pid',
        'true',
      ]);
    })();
    return this.bwrap;
  }

  /**
   * Can bubblewrap give a process a network namespace of its own here (`--unshare-net`; some hosts forbid unprivileged
   * network namespaces)? Probed once. False: a check runs with the host network and the offline environment only.
   */
  networkIsolationAvailable(): Promise<boolean> {
    this.netns ??= (async () => {
      // Seatbelt has no network stack of its own for a process: only bubblewrap isolates the network
      if ((await this.box()) !== 'bwrap') return false;
      if (this.opts.probeNetns) return this.opts.probeNetns();
      return run('bwrap', [
        '--ro-bind',
        '/',
        '/',
        '--dev',
        '/dev',
        '--proc',
        '/proc',
        '--unshare-pid',
        '--unshare-net',
        'true',
      ]);
    })();
    return this.netns;
  }

  /** Is the systemd user manager reachable (a trial `systemd-run --user --scope true`)? */
  scopeAvailable(): Promise<boolean> {
    this.scope ??= (async () => {
      if (this.opts.noScope || process.env.AOM_RUN_NO_SCOPE === '1') return false;
      if ((this.opts.platform ?? process.platform) !== 'linux') return false;
      if (this.opts.probeScope) return this.opts.probeScope();
      const path = this.opts.pathVar ?? process.env.PATH ?? '';
      if (!path.split(delimiter).some((d) => d && existsSync(join(d, 'systemd-run')))) return false;
      if (!process.env.XDG_RUNTIME_DIR) return false;
      return run('systemd-run', ['--user', '--scope', '--quiet', 'true']);
    })();
    return this.scope;
  }
}
