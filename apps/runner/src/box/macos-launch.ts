import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { connect, createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { pathLimitedEditRefusal } from '@aom/shared';
import { type HarnessLaunch, type LaunchedHarness, SHELL_DOMAINS } from '../adapters/harness-session.ts';
import {
  captureSignInEnv,
  homeSecretGlobs,
  homeSecretPaths,
  ownerSignInDirs,
  type SignInEnv,
} from '../devops/home-secrets.ts';
import { protectedGitPaths } from '../git/harden.ts';
import { type EgressProxy, type EgressRoute, startEgressProxy } from '../sandbox/egress-proxy.ts';
import { harnessMounts, type Mount } from '../sandbox/harness-sandbox.ts';
import { withProxyEnv } from '../sandbox/java-proxy.ts';
import { isModelApiHost } from './launch.ts';
import { type MacProfileInput, macDevopsProfile, macScopedProfile } from './macos-profile.ts';

/**
 * quiet-approvals phase B, S5: the DevOps boxes on macOS. The inner and the outer box are alternative Seatbelt profiles
 * (`(deny default)`, see macos-profile.ts) applied with `sandbox-exec`; the box's only way out is the egress proxy, which
 * listens on a runner-side loopback port (Seatbelt cannot bind a socket into the box) and forwards to the proxy's Unix
 * socket. The model goes through the proxy's route as on Linux.
 *
 * Not run on a Mac here (no Mac on the DevBox): the command and the profile are unit-tested; Mac QA is required.
 */

export const SANDBOX_EXEC = '/usr/bin/sandbox-exec';

/** Why the macOS box cannot start, or null. `exists` is a test hook. */
export function macBoxMissing(exists: (p: string) => boolean = existsSync): string | null {
  return exists(SANDBOX_EXEC) ? null : 'sandbox-exec is missing (macOS only)';
}

/** `sandbox-exec -f <profile> <bin> <args>`, with the proxy variables (also the JVM form). */
export function macBoxCommand(
  profileFile: string,
  cmd: { bin: string; args: string[]; env: Record<string, string> },
  port: number,
): { bin: string; args: string[]; env: Record<string, string> } {
  return {
    bin: SANDBOX_EXEC,
    args: ['-f', profileFile, cmd.bin, ...cmd.args],
    env: withProxyEnv(cmd.env, port),
  };
}

/** A runner-side loopback port that forwards to a Unix socket (the egress proxy). */
export async function startTcpBridge(socketPath: string): Promise<{ port: number; close(): Promise<void> }> {
  const server: Server = createServer((c) => {
    const u = connect(socketPath);
    c.pipe(u).pipe(c);
    u.on('error', () => c.destroy());
    c.on('error', () => u.destroy());
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as { port: number }).port;
  return { port, close: () => new Promise<void>((r) => server.close(() => r())) };
}

export interface MacLaunch {
  command: { bin: string; args: string[]; env: Record<string, string> };
  port: number;
  cleanup(): Promise<void>;
}

/** Starts the proxy and the bridge, writes the profile and wraps the command. */
export async function launchMacBox(o: {
  profile: Omit<MacProfileInput, 'proxyPort'>;
  routes: EgressRoute[];
  allowedHosts: string[];
  cmd: { bin: string; args: string[]; env: Record<string, string> };
}): Promise<MacLaunch> {
  const dir = mkdtempSync(join(tmpdir(), 'aom-mac-'));
  chmodSync(dir, 0o700);
  const proxy: EgressProxy = await startEgressProxy({
    socketPath: join(dir, 'p.sock'),
    allowedHosts: o.allowedHosts,
    routes: o.routes,
    // runner-bare-bin (S5): the model services only through the route
    refuseHost: isModelApiHost,
    routeHosts: o.routes.map((r) => new URL(r.upstream).hostname),
  });
  const bridge = await startTcpBridge(join(dir, 'p.sock'));
  const file = join(dir, `devops-${o.profile.level}.sb`);
  const hiddenReads = o.profile.hiddenReads ?? macDevopsHiddenReads(o.profile.home);
  const hiddenReadPatterns = o.profile.hiddenReadPatterns ?? macHiddenReadPatterns(o.profile.home);
  writeFileSync(
    file,
    macDevopsProfile({ ...o.profile, hiddenReads, hiddenReadPatterns, proxyPort: bridge.port }),
    { mode: 0o600 },
  );
  return {
    command: macBoxCommand(file, o.cmd, bridge.port),
    port: bridge.port,
    cleanup: async () => {
      await bridge.close().catch(() => undefined);
      await proxy.close().catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/**
 * GWP-600: what the CEO read box's macOS profile reads, from the same mount plan as the Linux box (`harnessMounts`): the
 * plan's read-only folders, the clones the plan opens (a clone too big to check is not opened, as on Linux), and the secret
 * files and folders the plan masks as `readMasks`, each as given and as Seatbelt resolves it.
 */
export function macCeoReadBoxReads(
  sb: Parameters<typeof harnessMounts>[0],
  realpath: (p: string) => string = realpathSync,
): Pick<MacProfileInput, 'readPaths' | 'readMasks'> {
  const mounts = harnessMounts(sb);
  const opened = new Set(mounts.filter((m) => m.kind === 'ro-bind').map((m) => m.dest));
  const both = (ps: string[]): string[] => [...new Set(ps.flatMap((p) => [p, realOrSelf(p, realpath)]))];
  return {
    readPaths: [...sb.readonly, ...sb.readDirs.filter((d) => opened.has(d))],
    readMasks: {
      files: both(mounts.filter((m) => m.kind === 'ro-null').map((m) => m.dest)),
      dirs: both(mounts.filter((m) => m.kind === 'tmpfs').map((m) => m.dest)),
    },
  };
}

// ------------------------------------------------------------------------------------------------ path-limited edit (GWP-487)

/** The path as Seatbelt sees it (`/tmp`, `/var`, `/etc` are links to `/private/...` on macOS); as given when it does not exist. */
export function realOrSelf(p: string, realpath: (p: string) => string = realpathSync): string {
  try {
    return realpath(p);
  } catch {
    return p;
  }
}

/** The mounts with every dest resolved, and the dests that are regular files. */
export function resolvedMounts(
  mounts: Mount[],
  realpath: (p: string) => string = realpathSync,
  isFile: (p: string) => boolean = (p) => {
    try {
      return statSync(p).isFile();
    } catch {
      return false;
    }
  },
): { mounts: Mount[]; fileDests: string[] } {
  const out = mounts.map((m) => ({ ...m, dest: realOrSelf(m.dest, realpath) }));
  return {
    mounts: out,
    fileDests: out.filter((m) => m.kind !== 'tmpfs' && isFile(m.dest)).map((m) => m.dest),
  };
}

export interface MacScopedLaunch extends Omit<HarnessLaunch, 'cmd'> {
  /** Hidden from reads unless the plan mounts them: the runner's data directory, the owner's secret paths. */
  hiddenReads: string[];
  /** The owner's real home. */
  home: string;
  /** Built after the bridge exists: the model's base URL and the proxy variables need its port. */
  cmd: (port: number) => { bin: string; args: string[]; env: Record<string, string> };
  /** GWP-570: a harness runtime (Gemini CLI, opencode) boxes its whole CLI for every role: a write scope is optional. */
  wholeCli?: boolean;
  /** GWP-570: paths no process in the box may read or write (the CLI included), whether they exist or not. */
  masked?: { files?: string[]; dirs?: string[] };
  /** Test hooks. */
  realpath?: (p: string) => string;
  missing?: () => string | null;
}

/**
 * The reads every macOS box hides: the runner's data dir, every sign-in folder of the one list of home secrets (the other AI
 * tools included, the folders moved by the runner's variables, `~/.<tool>-gw-<key>` account folders), and `extra` (the
 * owner-chosen account folders). `env` is the runner's own environment, never an agent's.
 */
export function macHiddenReads(
  root: string,
  realHome: string,
  env: NodeJS.ProcessEnv | SignInEnv,
  extra: string[] = [],
): string[] {
  const all = [...ownerSignInDirs(), ...extra];
  return [
    ...new Set([root, ...homeSecretPaths(realHome, { env: captureSignInEnv(env), extra: all }), ...all]),
  ];
}

/**
 * The reads the DevOps and CEO profiles hide: the one list of home secrets with the folders the runner's variables move
 * (CLAUDE_CONFIG_DIR, CODEX_HOME, ...) and every owner-chosen account folder (named Claude accounts' config dirs, the
 * Codex and Gemini login folders, the configured ones included). Unlike `macHiddenReads`, never the runner's data dir
 * (these profiles read agent folders under it).
 */
export function macDevopsHiddenReads(
  home: string,
  env: NodeJS.ProcessEnv | SignInEnv = process.env,
): string[] {
  const owner = ownerSignInDirs();
  return [...new Set([...homeSecretPaths(home, { env: captureSignInEnv(env), extra: owner }), ...owner])];
}

/** SBPL regexes for the named account folders (`~/.gemini-gw-<key>` and the like), also those made later. */
export function macHiddenReadPatterns(realHome: string): string[] {
  return homeSecretGlobs(realHome).map((g) => g.sbpl);
}

/**
 * Path-limited edit on macOS: the session's command in a Seatbelt box generated from the same mount plan as the Linux box
 * (`harnessMounts`), with its egress proxy behind a runner-side loopback port. Fails closed: no `sandbox-exec`, no write scope,
 * or a launch that needs a file or variable hidden from the agent's commands (macOS has no second sandbox for the shell)
 * throws, and nothing starts.
 */
export async function launchMacScopedBox(l: MacScopedLaunch): Promise<LaunchedHarness> {
  const missing = (l.missing ?? macBoxMissing)();
  if (missing)
    throw new Error(
      l.wholeCli && !l.sandbox.writeScope
        ? `the Guildwise app's private space on macOS (Seatbelt) cannot start here (${missing})`
        : `runtime_role_refused: ${pathLimitedEditRefusal(missing)}`,
    );
  if (!l.sandbox.writeScope && !l.wholeCli)
    throw new Error('the macOS scoped box is for path-limited sessions only');
  if (l.hiddenFromShell?.length || l.unsetForShell?.length || l.aomOnlyShell || l.replaceShell)
    throw new Error(
      `runtime_role_refused: ${pathLimitedEditRefusal("a credential cannot be kept from the agent's commands in the macOS sandbox")}`,
    );
  const dir = mkdtempSync(join(tmpdir(), 'aom-mac-'));
  chmodSync(dir, 0o700);
  const socketPath = join(dir, 'p.sock');
  let proxy: EgressProxy | undefined;
  let bridge: { port: number; close(): Promise<void> } | undefined;
  const stop = async (): Promise<void> => {
    await bridge?.close().catch(() => undefined);
    await proxy?.close().catch(() => undefined);
    rmSync(dir, { recursive: true, force: true });
  };
  try {
    proxy = await startEgressProxy({
      socketPath,
      allowedHosts: [...l.cliHosts, ...SHELL_DOMAINS, ...(l.extraHosts ?? [])],
      ...(l.routes ? { routes: l.routes } : {}),
      ...(l.onDeny ? { onDeny: l.onDeny } : {}),
      ...(l.privateEndpoints?.length ? { privateEndpoints: l.privateEndpoints } : {}),
      ...(l.publicEndpoints?.length ? { publicEndpoints: l.publicEndpoints } : {}),
      ...(l.testServices?.length ? { testServices: l.testServices } : {}),
      ...(l.proxyTest ?? {}),
    });
    bridge = await startTcpBridge(socketPath);
    const rp = l.realpath ?? realpathSync;
    const plan = harnessMounts({ ...l.sandbox, proxySocket: socketPath });
    const masks: Mount[] = [
      ...(l.masked?.files ?? []).map((dest): Mount => ({ kind: 'ro-null', dest })),
      ...(l.masked?.dirs ?? []).map((dest): Mount => ({ kind: 'tmpfs', dest })),
    ];
    const { mounts, fileDests } = resolvedMounts([...plan, ...masks], rp);
    const file = join(dir, 'scoped.sb');
    writeFileSync(
      file,
      macScopedProfile({
        mounts,
        fileDests,
        hiddenReads: l.hiddenReads.map((p) => realOrSelf(p, rp)),
        hiddenReadPatterns: macHiddenReadPatterns(realOrSelf(l.home, rp)),
        home: realOrSelf(l.home, rp),
        proxyPort: bridge.port,
        ...(l.sandbox.ipcSocket ? { ipcSocket: realOrSelf(l.sandbox.ipcSocket, rp) } : {}),
      }),
      { mode: 0o600 },
    );
    const command = macBoxCommand(file, l.cmd(bridge.port), bridge.port);
    let done = false;
    return {
      command,
      proxy,
      cleanup: async () => {
        if (done) return;
        done = true;
        await stop();
      },
    };
  } catch (err) {
    await stop();
    throw err;
  }
}

const SCOPED_PROBE_TTL_MS = 10 * 60_000;
let scopedProbeCache: { at: number; result: { ok: boolean; reason: string } } | undefined;

/**
 * Can the path-limited Seatbelt box start here, and does it hold? Runs `sandbox-exec` with a profile from the same generator
 * and a write scope of one folder: a write inside it must work AND a write next to it must fail. Cached ten minutes; `run`
 * and `exists` are test hooks (with `run`, nothing is cached).
 */
export function probeMacScopedBox(
  platform: NodeJS.Platform = process.platform,
  now: () => number = Date.now,
  run?: (bin: string, args: string[], cwd: string) => { status: number | null; stderr: string },
  exists?: (p: string) => boolean,
): { ok: boolean; reason: string } {
  if (platform !== 'darwin') return { ok: false, reason: 'the Seatbelt box runs on macOS only' };
  const missing = macBoxMissing(exists);
  if (missing) return { ok: false, reason: missing };
  const t = now();
  if (!run && scopedProbeCache && t - scopedProbeCache.at < SCOPED_PROBE_TTL_MS)
    return scopedProbeCache.result;
  let result: { ok: boolean; reason: string };
  const dir = realOrSelf(mkdtempSync(join(tmpdir(), 'aom-sprobe-')));
  try {
    const cwd = join(dir, 'cwd');
    for (const d of ['cwd/in', 'cwd/out', 'home', 'tmp']) mkdirSync(join(dir, d), { recursive: true });
    const mounts = harnessMounts({
      cwd,
      readOnlyCwd: false,
      writeScope: { dirs: [join(cwd, 'in')], files: [] },
      home: join(dir, 'home'),
      scratch: join(dir, 'home'),
      tmp: join(dir, 'tmp'),
      writable: [],
      readonly: [],
      readDirs: [],
      gitDirs: [],
      mayCommit: false,
    });
    const file = join(dir, 'p.sb');
    writeFileSync(
      file,
      macScopedProfile({ mounts, hiddenReads: [], home: join(dir, 'home'), proxyPort: 1 }),
      {
        mode: 0o600,
      },
    );
    const args = ['-f', file, '/bin/sh', '-c', 'touch in/x && ! touch out/y 2>/dev/null'];
    const r = run
      ? run(SANDBOX_EXEC, args, cwd)
      : (() => {
          const x = spawnSync(SANDBOX_EXEC, args, { encoding: 'utf8', timeout: 20_000, cwd });
          return { status: x.status, stderr: `${x.stderr ?? ''}` };
        })();
    const text = r.stderr.trim().split('\n')[0]?.slice(0, 200) ?? '';
    result =
      r.status === 0
        ? { ok: true, reason: 'Seatbelt box (sandbox-exec) with a write scope' }
        : {
            ok: false,
            reason: text
              ? `the Seatbelt profile was rejected: ${text}`
              : `the Seatbelt box does not keep writes inside the allowed paths (exit ${r.status})`,
          };
  } catch (err) {
    result = { ok: false, reason: `the Seatbelt box cannot start: ${(err as Error).message}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  if (!run) scopedProbeCache = { at: t, result };
  return result;
}

/** Test hook: forget the cached Seatbelt probe. */
export function resetMacScopedProbe(): void {
  scopedProbeCache = undefined;
}

/**
 * Can the run box (steps, services, checks, suites) start here, and does it hold? Runs `sandbox-exec` with a run profile
 * from the same generator (`execAnywhere`, the run network, one writable folder): a write inside it must work AND a write
 * next to it must fail. A profile the installed macOS rejects (a network filter form, say) shows here, not at the first
 * launch. Not cached here (the caller probes once per process); `run` and `exists` are test hooks.
 */
export function probeMacRunBox(
  platform: NodeJS.Platform = process.platform,
  run?: (bin: string, args: string[], cwd: string) => { status: number | null; stderr: string },
  exists?: (p: string) => boolean,
): { ok: boolean; reason: string } {
  if (platform !== 'darwin') return { ok: false, reason: 'the Seatbelt box runs on macOS only' };
  const missing = macBoxMissing(exists);
  if (missing) return { ok: false, reason: missing };
  const dir = realOrSelf(mkdtempSync(join(tmpdir(), 'aom-rprobe-')));
  try {
    const inside = join(dir, 'in');
    for (const d of ['in', 'out', 'home']) mkdirSync(join(dir, d), { recursive: true });
    const file = join(dir, 'p.sb');
    writeFileSync(
      file,
      macScopedProfile({
        mounts: [{ kind: 'bind', dest: inside }],
        hiddenReads: [],
        home: join(dir, 'home'),
        execAnywhere: true,
        network: {
          ip: 'loopback',
          unixSocketDirs: [inside],
          deniedSockets: [join(dir, 'home', '.docker')],
        },
      }),
      { mode: 0o600 },
    );
    const args = ['-f', file, '/bin/sh', '-c', 'touch in/x && ! touch out/y 2>/dev/null'];
    const r = run
      ? run(SANDBOX_EXEC, args, dir)
      : (() => {
          const x = spawnSync(SANDBOX_EXEC, args, { encoding: 'utf8', timeout: 20_000, cwd: dir });
          return { status: x.status, stderr: `${x.stderr ?? ''}` };
        })();
    const text = r.stderr.trim().split('\n')[0]?.slice(0, 200) ?? '';
    return r.status === 0
      ? { ok: true, reason: 'Seatbelt run box (sandbox-exec)' }
      : {
          ok: false,
          reason: text
            ? `the Seatbelt profile was rejected: ${text}`
            : `the Seatbelt box does not keep writes inside the allowed paths (exit ${r.status})`,
        };
  } catch (err) {
    return { ok: false, reason: `the Seatbelt box cannot start: ${(err as Error).message}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * GWP-584: the git pointer paths of a release prep's worktree on macOS (never writable): `<cwd>/.git` always, and the other
 * `protectedGitPaths` that lie inside the worktree. Listed in the spelling given and the resolved one (Seatbelt checks the
 * resolved path, e.g. `/private/var` for `/var`). The admin folder's entries lie outside the writable paths already.
 */
export function macGitPointers(cwd: string, realpath: (p: string) => string = realpathSync): string[] {
  const resolved = (p: string): string => {
    try {
      return realpath(p);
    } catch {
      return p;
    }
  };
  const roots = [...new Set([cwd, resolved(cwd)])];
  const relOf = (p: string): string | undefined => {
    for (const r of roots) if (p.startsWith(`${r}${sep}`)) return p.slice(r.length);
    return undefined;
  };
  const out = new Set<string>(roots.map((r) => join(r, '.git')));
  for (const p of protectedGitPaths(cwd)) {
    const rel = relOf(p);
    if (rel) for (const r of roots) out.add(`${r}${rel}`);
  }
  return [...out];
}
