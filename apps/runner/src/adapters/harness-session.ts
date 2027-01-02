import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve, sep } from 'node:path';
import { endpointListed, hostKey } from '@aom/shared';
import { devopsWriteProblem } from '../box/devops-write-check.ts';
import { GUARDED_MARKER, stripShellStartupEnv } from '../box/guard-shell.ts';
import { isModelApiHost } from '../box/launch.ts';
import { type EgressProxy, type EgressRoute, startEgressProxy } from '../sandbox/egress-proxy.ts';
import {
  type HarnessSandboxInput,
  harnessBwrapArgs,
  REAL_SHELL_IN_BOX,
  realShellPath,
  shellShimScript,
  type WrappedCommand,
  wrapInHarnessSandbox,
} from '../sandbox/harness-sandbox.ts';
import { withProxyEnv } from '../sandbox/java-proxy.ts';
import { TEST_SERVICE_ROLES } from '../sandbox/test-services.ts';
import { REGISTRY_DOMAINS } from './claude-policy.ts';

/**
 * What the CLI harness adapters (Gemini CLI, opencode) share: running the CLI inside the harness sandbox with its egress proxy,
 * the check that the sandbox works on this machine, and the plumbing around the CLI's own state folder. The adapters add what is
 * theirs: flags, settings files, the stream parser, the login.
 */

export const BRIDGE_PORT = 3128;

/** Hosts the agent's shell may reach besides the model's: the package registries and source hosts (as for Claude Code). */
export const SHELL_DOMAINS: readonly string[] = REGISTRY_DOMAINS;

export interface HarnessLaunch {
  /** Where the CLI's model API key is injected: route prefix, upstream and headers. The key itself stays in the runner. */
  routes?: EgressRoute[];
  /** Hosts the CLI (not only the shell) needs: its model API, its login endpoints. */
  cliHosts: string[];
  extraHosts?: string[];
  sandbox: Omit<HarnessSandboxInput, 'proxySocket' | 'bridgePort' | 'shimDir' | 'hiddenFromShell'>;
  /** Files or folders only the CLI may read (its login). */
  hiddenFromShell?: string[];
  /** Variables only the CLI may have (removed for the commands it starts). */
  unsetForShell?: string[];
  /**
   * Owner decision Q68: the shell of this session runs only `aom ...`, enforced by the shim in the box (not by the CLI's own
   * rules). `trustedScripts` are the runner's own script folders (read-only in the box) a helper may be started from; default: the
   * read-only folders named `bin`. Set for a role without the `shell` tool and for every chat.
   */
  aomOnlyShell?: boolean | { trustedScripts?: string[] };
  /** The CLI starts its shell by absolute path: replace the box's own `bash` with the masking shim (instead of using PATH). */
  replaceShell?: boolean;
  /**
   * The shell runs only aom (a CEO read box): the registries and source hosts (`SHELL_DOMAINS`) are not opened; the CLI keeps
   * `cliHosts`.
   */
  noShellHosts?: true;
  cmd: { bin: string; args: string[]; env: Record<string, string> };
  /** The workstation owner's private-endpoint allow-list (exact host:port entries); empty by default. */
  privateEndpoints?: string[];
  /** quiet-approvals Rework 2: exact `host:port` entries reached by name, public addresses only. */
  publicEndpoints?: string[];
  /**
   * The web fetches of a role without the `shell` tool (its shell runs only `aom`): any host at a public address on 80/443
   * (`EgressProxyOptions.publicWeb`). Only with `aomOnlyShell`.
   */
  publicWeb?: boolean;
  /**
   * The shift's local test services: exact loopback `host:port` entries (`testServiceDomain` form), kept apart from
   * `privateEndpoints`. Empty or absent: nothing is opened.
   */
  testServices?: string[];
  /** Log a refused host (no path, no credential). */
  onDeny?: (host: string) => void;
  /**
   * Test hook: reach loopback and private addresses, and resolve names as given (a fake API on localhost). Its `onDeny` sees
   * each refusal as it happens (GWP-560: a real-binary test stops at once on a refused model path).
   */
  proxyTest?: {
    allowPrivate: true;
    resolve?: (host: string) => Promise<string>;
    onDeny?: (host: string) => void;
  };
}

/**
 * The shift's local test services for the egress proxy: a card shift of a builder, reviewer or tester only, never a chat
 * (the supervisor already decided the list; this repeats the role filter as a second guard). Undefined: nothing to open.
 */
export function harnessTestServices(
  input: { testServiceDomains?: string[] | undefined } | object,
  roleKey: string,
  chat: boolean,
): string[] | undefined {
  const list =
    'testServiceDomains' in input
      ? (input as { testServiceDomains?: string[] }).testServiceDomains
      : undefined;
  return !chat && TEST_SERVICE_ROLES.has(roleKey) && list?.length ? [...list] : undefined;
}

export interface LaunchedHarness {
  command: WrappedCommand;
  proxy: EgressProxy;
  /** Stops the proxy and removes the session's temp folder. Safe to call twice. */
  cleanup: () => Promise<void>;
}

const normHost = (h: string): string => hostKey(h.replace(/\.$/, ''));

/**
 * GWP-519: the owner's private endpoints a DevOps box may use: only those its model routes go to (a local model on the LAN),
 * never the rest of the list. Runner-bare-bin S5: the route's host is still refused for direct traffic
 * (`devopsBoxRefuseHost`), so the entry serves the route only.
 */
export function devopsBoxPrivateEndpoints(
  routes: readonly EgressRoute[],
  listed: readonly string[],
): string[] {
  const out = new Set<string>();
  for (const r of routes) {
    let u: URL;
    try {
      u = new URL(r.upstream);
    } catch {
      continue;
    }
    const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
    for (const e of listed) if (endpointListed(u.hostname, port, [e])) out.add(e);
  }
  return [...out];
}

/**
 * runner-bare-bin (S5) and GWP-519: the hosts a DevOps box never reaches by a CONNECT or a plain request: the model APIs and
 * its own routes' upstream hosts (the route itself is not affected).
 */
export function devopsBoxRefuseHost(routes: readonly EgressRoute[]): (host: string) => boolean {
  const own = new Set<string>();
  for (const r of routes) {
    try {
      own.add(normHost(new URL(r.upstream).hostname));
    } catch {
      // a route without a valid upstream reaches nothing
    }
  }
  return (h) => isModelApiHost(h) || own.has(normHost(h));
}

/**
 * The upstream hosts of a launch's routes: the proxy lets a route (and only a route) reach them, whatever the allow-list says.
 * A route without a valid upstream adds nothing. Pure.
 */
export function routeUpstreamHosts(routes: readonly EgressRoute[]): string[] {
  const out: string[] = [];
  for (const r of routes) {
    try {
      out.push(new URL(r.upstream).hostname);
    } catch {
      // a route without a valid upstream reaches nothing
    }
  }
  return out;
}

/** The hosts the egress proxy of a launch reaches: the CLI's, the shell's (unless `noShellHosts`) and the extra ones. Pure. */
export function harnessAllowedHosts(
  l: Pick<HarnessLaunch, 'cliHosts' | 'extraHosts' | 'noShellHosts'>,
): string[] {
  return [...l.cliHosts, ...(l.noShellHosts ? [] : SHELL_DOMAINS), ...(l.extraHosts ?? [])];
}

/**
 * Starts the egress proxy for one session and wraps the CLI's command in the sandbox. When anything fails on the way, the proxy it
 * started is closed and its temp folder removed before the error goes on: the caller has no handle to release them.
 */
export async function launchInHarnessSandbox(l: HarnessLaunch): Promise<LaunchedHarness> {
  const dir = mkdtempSync(join(tmpdir(), 'aom-eg-'));
  let proxy: EgressProxy | undefined;
  try {
    chmodSync(dir, 0o700);
    proxy = await startEgressProxy({
      socketPath: join(dir, 'p.sock'),
      allowedHosts: harnessAllowedHosts(l),
      ...(l.routes ? { routes: l.routes } : {}),
      // a session reaches the upstream of its own routes through the route only (the allow-list for CONNECT and plain requests
      // is not widened by it)
      ...(l.routes?.length ? { routeHosts: routeUpstreamHosts(l.routes) } : {}),
      // runner-bare-bin (S5): a DevOps box reaches a model service only through its route, never by CONNECT or a plain request,
      // whatever `extraHosts` lists; GWP-519: the box's own model routes' hosts too (a local model on the LAN)
      ...(l.sandbox.devopsBox ? { refuseHost: devopsBoxRefuseHost(l.routes ?? []) } : {}),
      ...(l.onDeny ? { onDeny: l.onDeny } : {}),
      ...(l.privateEndpoints?.length ? { privateEndpoints: l.privateEndpoints } : {}),
      ...(l.publicEndpoints?.length ? { publicEndpoints: l.publicEndpoints } : {}),
      // never for a session whose shell runs more than `aom`: its commands would reach any public host
      ...(l.publicWeb && l.aomOnlyShell ? { publicWeb: true } : {}),
      ...(l.testServices?.length ? { testServices: l.testServices } : {}),
      ...(l.proxyTest ?? {}),
    });
    return wrapLaunch(l, dir, proxy);
  } catch (err) {
    await proxy?.close().catch(() => undefined);
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

/** The environment the CLI of a harness launch starts with (before the box adds the shim folder to PATH). */
export function harnessCliEnv(l: HarnessLaunch, shimDir?: string): Record<string, string> {
  const env = withProxyEnv(l.cmd.env, BRIDGE_PORT);
  if (shimDir) env.SHELL = join(shimDir, 'bash');
  // GWP-638: the CLI of an aom-only session, and every shell it starts, gets no variable that makes bash run a startup file or an
  // imported function. Only then: the tester's BASH_ENV bridges (GWP-102) live in sessions with a full shell.
  if (l.aomOnlyShell) stripShellStartupEnv(env);
  if (l.sandbox.guardShell) {
    // the CLI starts `$SHELL -c <command>`: that is the guard shell bound over the box's bash. The marker that lets a nested
    // shell skip the check is set by the guard shell only after a check; the CLI itself never has it.
    env.SHELL = '/bin/bash';
    delete env[GUARDED_MARKER];
    stripShellStartupEnv(env);
  }
  return env;
}

/** The shell shims and the wrapped command of a launch whose proxy runs (see `launchInHarnessSandbox`). */
function wrapLaunch(l: HarnessLaunch, dir: string, proxy: EgressProxy): LaunchedHarness {
  const socketPath = join(dir, 'p.sock');
  let shimDir: string | undefined;
  const hidden = l.hiddenFromShell ?? [];
  const unset = l.unsetForShell ?? [];
  const aomOnly = l.aomOnlyShell
    ? {
        trustedScripts:
          typeof l.aomOnlyShell === 'object' && l.aomOnlyShell.trustedScripts
            ? l.aomOnlyShell.trustedScripts
            : l.sandbox.readonly.filter((p) => /[\\/]bin$/.test(p)),
      }
    : undefined;
  // GWP-638: the aom-only shim and its launcher rely on bash's -p; without a bash the session does not start unprotected
  if (aomOnly && !/bash$/.test(realShellPath()))
    throw new Error('the aom-only shell needs bash on this computer');
  if (hidden.length || unset.length || aomOnly) {
    shimDir = join(dir, 'shim');
    mkdirSync(shimDir, { recursive: true });
    for (const name of ['bash', 'sh']) {
      const file = join(shimDir, name);
      writeFileSync(
        file,
        l.replaceShell
          ? shellShimScript(REAL_SHELL_IN_BOX, hidden, unset, 'bwrap', REAL_SHELL_IN_BOX, aomOnly)
          : shellShimScript(
              realShellPath(),
              hidden,
              unset,
              'bwrap',
              aomOnly ? realShellPath() : '/bin/sh',
              aomOnly,
            ),
      );
      chmodSync(file, 0o755);
    }
  }
  const input: HarnessSandboxInput = {
    ...l.sandbox,
    proxySocket: socketPath,
    bridgePort: BRIDGE_PORT,
    hiddenFromShell: hidden,
    ...(shimDir ? { shimDir } : {}),
    ...(shimDir && l.replaceShell
      ? { shellOverride: { shim: join(shimDir, 'bash'), real: realShellPath() } }
      : {}),
    ...(aomOnly ? { aomOnlyShell: true } : {}),
  };
  const env = harnessCliEnv(l, shimDir);
  const command = wrapInHarnessSandbox(input, { ...l.cmd, env });
  let done = false;
  return {
    command,
    proxy,
    cleanup: async () => {
      if (done) return;
      done = true;
      await proxy.close().catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

// ------------------------------------------------------------------------------------------------ the self-test

const PROBE_TTL_MS = 10 * 60_000;
let cached: { at: number; result: { ok: boolean; reason: string } } | undefined;

const onPath = (name: string, pathVar = process.env.PATH ?? ''): boolean =>
  pathVar.split(delimiter).some((d) => d && existsSync(join(d, name)));

/**
 * Does the harness sandbox work on this machine? Linux with bubblewrap and socat; a user namespace must be allowed (also nested:
 * the shell shim starts a second sandbox). Checked by running a command in it, cached for ten minutes. The reason is shown to the
 * owner.
 */
export function probeHarnessSandbox(
  platform: NodeJS.Platform = process.platform,
  now: () => number = Date.now,
): { ok: boolean; reason: string } {
  if (platform !== 'linux')
    return {
      ok: false,
      reason:
        'the private space of the Gemini CLI and opencode runtimes uses bubblewrap and runs on Linux (and WSL2); on macOS the Guildwise app uses its private space (Seatbelt); there is no Windows private space for them yet',
    };
  const t = now();
  if (cached && t - cached.at < PROBE_TTL_MS) return cached.result;
  let result: { ok: boolean; reason: string };
  const missing = ['bwrap', 'socat'].filter((b) => !onPath(b));
  if (missing.length)
    result = { ok: false, reason: `${missing.join(' and ')} not installed: apt install bubblewrap socat` };
  else {
    const dir = mkdtempSync(join(tmpdir(), 'aom-probe-'));
    try {
      for (const d of ['home', 'scratch', 'tmp', 'run']) mkdirSync(join(dir, d), { recursive: true });
      // the same arguments a session uses, so what works here works there
      const args = harnessBwrapArgs({
        cwd: dir,
        readOnlyCwd: true,
        home: join(dir, 'home'),
        scratch: join(dir, 'scratch'),
        tmp: join(dir, 'tmp'),
        writable: [],
        readonly: [],
        readDirs: [],
        gitDirs: [],
        mayCommit: false,
        proxySocket: join(dir, 'run', 'p.sock'),
        bridgePort: BRIDGE_PORT,
        hiddenFromShell: [],
      });
      const r = spawnSync(
        'bwrap',
        [
          ...args,
          '--',
          '/bin/sh',
          '-c',
          // the root is read-only while /tmp is writable, the nested sandbox the shell shim starts still starts under
          // that root, and the bridge's tool
          '! touch /x 2>/dev/null && touch /tmp/x && bwrap --unshare-pid --bind / / --proc /proc --dev /dev -- /bin/true && socat -V >/dev/null',
        ],
        { encoding: 'utf8', timeout: 20_000, cwd: dir },
      );
      const text = `${r.stderr ?? ''}`.trim().split('\n').slice(0, 2).join(' | ').slice(0, 200);
      result =
        r.status === 0
          ? {
              ok: true,
              reason:
                'runner-managed bubblewrap (user, PID, IPC and network namespaces) with an egress proxy',
            }
          : { ok: false, reason: `the private space does not start here: ${text || `exit ${r.status}`}` };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  cached = { at: t, result };
  return result;
}

/** Test hook: forget the cached self-test. */
export function resetHarnessProbe(): void {
  cached = undefined;
  cachedDevops = undefined;
}

let cachedDevops: { at: number; result: { ok: boolean; reason: string } } | undefined;

/**
 * gate-fixes-5 (S5): does a DevOps box start here with its read-only root? Runs the `devopsBox: true` argv (which ends with
 * `--remount-ro /`) and checks that `/` cannot be written while `/tmp` can. No nested bubblewrap (a DevOps box has no user
 * namespace inside it), so `probeHarnessSandbox` stays as it is. Cached for ten minutes; `run` is a test hook. A finding of
 * the DevOps box's write check (`box/devops-write-check.ts`) makes a box that starts fail here too.
 */
export function probeDevopsBox(
  platform: NodeJS.Platform = process.platform,
  now: () => number = Date.now,
  run?: (args: string[], cwd: string) => { status: number | null; stderr: string },
): { ok: boolean; reason: string } {
  const r = probeDevopsBoxStart(platform, now, run);
  if (!r.ok) return r;
  const leak = devopsWriteProblem();
  return leak ? { ok: false, reason: leak } : r;
}

/** Whether the DevOps box starts here with its read-only root (the write check's precondition; no finding folded in). */
export function probeDevopsBoxStart(
  platform: NodeJS.Platform = process.platform,
  now: () => number = Date.now,
  run?: (args: string[], cwd: string) => { status: number | null; stderr: string },
): { ok: boolean; reason: string } {
  if (platform !== 'linux') return { ok: false, reason: 'the bubblewrap DevOps box runs on Linux only' };
  const t = now();
  if (!run && cachedDevops && t - cachedDevops.at < PROBE_TTL_MS) return cachedDevops.result;
  let result: { ok: boolean; reason: string };
  const dir = mkdtempSync(join(tmpdir(), 'aom-dprobe-'));
  try {
    for (const d of ['home', 'tmp']) mkdirSync(join(dir, d), { recursive: true });
    const args = harnessBwrapArgs({
      cwd: dir,
      readOnlyCwd: true,
      home: join(dir, 'home'),
      scratch: dir,
      tmp: join(dir, 'tmp'),
      writable: [],
      readonly: [],
      readDirs: [],
      gitDirs: [],
      mayCommit: false,
      proxySocket: join(dir, 'p.sock'),
      bridgePort: BRIDGE_PORT,
      hiddenFromShell: [],
      devopsBox: true,
    });
    const cmd = [...args, '--', '/bin/sh', '-c', '! touch /x 2>/dev/null && touch /tmp/x'];
    const r = run
      ? run(cmd, dir)
      : (() => {
          const x = spawnSync('bwrap', cmd, { encoding: 'utf8', timeout: 20_000, cwd: dir });
          return { status: x.status, stderr: `${x.stderr ?? ''}` };
        })();
    const text = r.stderr.trim().split('\n').slice(0, 2).join(' | ').slice(0, 200);
    result =
      r.status === 0
        ? { ok: true, reason: 'the DevOps box starts with a read-only root' }
        : {
            ok: false,
            reason: `the DevOps box cannot start with a read-only root here (bubblewrap --remount-ro): ${text || `exit ${r.status}`}`,
          };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  if (!run) cachedDevops = { at: t, result };
  return result;
}

// ------------------------------------------------------------------------------------------------ small helpers

/** The folder of an installed CLI and its package root, read-only inside the sandbox (an npm install keeps its files next to the bin). */
export function installDirsOf(
  bin: string,
  packageNames: readonly string[],
  realpath: (p: string) => string,
): string[] {
  let real = bin;
  try {
    real = realpath(bin);
  } catch {
    // keep the path as given
  }
  // the folder the binary is started from (a symlink in `.bin`) and the folder it really lives in
  const out = new Set<string>([dirname(resolve(bin)), dirname(real)]);
  let d = dirname(real);
  for (let i = 0; i < 5; i++) {
    const pj = join(d, 'package.json');
    if (existsSync(pj)) {
      out.add(d);
      // an npm layout keeps the package's own dependencies in the folder that holds the package (pnpm: the `.pnpm` store)
      const k = real.indexOf(`${sep}.pnpm${sep}`);
      if (k > 0) out.add(real.slice(0, k + `${sep}.pnpm`.length));
      break;
    }
    d = dirname(d);
  }
  void packageNames;
  return [...out].map((p) => resolve(p));
}
