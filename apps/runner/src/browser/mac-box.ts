import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { macBrowserProfile } from '../box/macos-browser-profile.ts';
import { SANDBOX_EXEC, startTcpBridge } from '../box/macos-launch.ts';
import { type EgressProxy, startEgressProxy } from '../sandbox/egress-proxy.ts';
import { loadPlaywright } from '../storage/pdf.ts';
import { browserDirOf, launcherPath } from './box.ts';
import type { BrowserShiftContext, LaunchBrowser } from './service.ts';
import {
  type BrowserSession,
  consoleBuffer,
  contextSession,
  LAUNCH_ARGS,
  type PwChromium,
} from './session.ts';
import type { BoxStartState } from './status.ts';

/**
 * The macOS browser box (docs/RUNNER.md, "Runner browser tool"): the same pinned Chromium, started through
 * `sandbox-exec -f browser.sb` with the profile from box/macos-browser-profile.ts. Seatbelt has no network namespace, so no
 * port is forwarded: Chromium starts without a loopback bypass and sends every request (loopback included) to the browser's
 * own egress proxy, reached over a runner-side TCP bridge; the proxy lets the environment ports through while
 * `allowedPorts()` still has them (asked per request).
 *
 * Session folder (0700, runner only): chrome-launcher.sh, browser.sb, proxy.sock and box/ (profile, home, tmp), the only
 * folder the box may write. The screenshot is written by the runner (rpc.ts), so the evidence folder is not granted.
 *
 * Not run on a Mac here: the unit tests check the profile, the launcher and the composition with fakes; Mac QA is required.
 */

/** What the macOS box denies on top of the shift's agent folders. */
export interface MacBrowserBox {
  /** The account home (denied, re-opened only for the browser build and the box data folder). */
  home: string;
  /** The runner data folder and anything else never readable from the box. */
  deny: string[];
}

const q = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/** The script Playwright starts as `executablePath`: sandbox-exec execs Chromium (fds 3 and 4 stay open). */
export function macBrowserLauncherScript(profileFile: string, executable: string): string {
  return ['#!/bin/sh', `exec ${q(SANDBOX_EXEC)} -f ${q(profileFile)} ${q(executable)} "$@"`, ''].join('\n');
}

/** The folder the box may write (profile, home, tmp). */
export const macBoxDataDir = (sessionDir: string): string => join(sessionDir, 'box');

/** The browser process starts with this environment only, never the runner's own. */
export const macBrowserEnv = (sessionDir: string): Record<string, string> => {
  const data = macBoxDataDir(sessionDir);
  return {
    HOME: join(data, 'home'),
    PATH: '/usr/bin:/bin',
    LANG: 'en_US.UTF-8',
    TMPDIR: join(data, 'tmp'),
    MAC_CHROMIUM_TMPDIR: join(data, 'tmp'),
  };
};

/** Playwright's options: no proxy bypass, so Playwright adds `<-loopback>` and loopback goes through the proxy too. */
export function macBrowserLaunchOptions(
  launcher: string,
  sessionDir: string,
  proxyPort: number,
): Record<string, unknown> {
  return {
    executablePath: launcher,
    headless: true,
    acceptDownloads: false,
    proxy: { server: `http://127.0.0.1:${proxyPort}` },
    env: macBrowserEnv(sessionDir),
    args: LAUNCH_ARGS,
    viewport: { width: 1280, height: 800 },
  };
}

/** The environment ports the proxy lets through now: declared in the scope and still allowed by the environment. */
export function liveEnvPorts(
  envPorts: readonly number[],
  allowed: () => ReadonlySet<number>,
): ReadonlySet<number> {
  const now = allowed();
  return new Set(envPorts.filter((p) => now.has(p)));
}

/** A fresh runner-private session folder with the box data folders and the profile; the real paths throughout. */
function prepareSession(
  executable: string,
  agentDirs: readonly string[],
  mac: MacBrowserBox,
  proxyPort: number,
  sessionDir: string,
): { launcher: string; profileFile: string } {
  const launcher = launcherPath(sessionDir, agentDirs);
  const data = macBoxDataDir(sessionDir);
  for (const d of [data, join(data, 'home'), join(data, 'tmp'), join(data, 'profile')])
    mkdirSync(d, { mode: 0o700 });
  const real = (p: string): string => {
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  };
  const profileFile = join(sessionDir, 'browser.sb');
  writeFileSync(
    profileFile,
    macBrowserProfile({
      browserDir: real(browserDirOf(executable)),
      dataDir: real(data),
      proxyPort,
      home: real(mac.home),
      deny: [...mac.deny, ...agentDirs].filter(Boolean).map(real),
    }),
    { mode: 0o600 },
  );
  writeFileSync(launcher, macBrowserLauncherScript(profileFile, executable), { mode: 0o700 });
  return { launcher, profileFile };
}

const newSessionDir = (): string => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'aom-br-')));
  chmodSync(d, 0o700);
  return d;
};

/** What `launchMacBrowserWith` starts; replaceable in tests. */
export interface MacBrowserDeps {
  load?: (browsersPath: string) => Promise<unknown>;
  startProxy?: typeof startEgressProxy;
  startBridge?: typeof startTcpBridge;
}

/** Launches Chromium in the macOS browser box (the macOS counterpart of `launchBoxedBrowserWith`). */
export async function launchMacBrowserWith(
  st: Parameters<LaunchBrowser>[0],
  ctx: BrowserShiftContext,
  mac: MacBrowserBox,
  deps: MacBrowserDeps = {},
): Promise<BrowserSession> {
  const load = deps.load ?? loadPlaywright;
  const startProxy = deps.startProxy ?? startEgressProxy;
  const startBridge = deps.startBridge ?? startTcpBridge;
  const sessionDir = newSessionDir();
  let proxy: EgressProxy | undefined;
  let bridge: Awaited<ReturnType<typeof startTcpBridge>> | undefined;
  const buf = consoleBuffer();
  const cleanup = async () => {
    await bridge?.close().catch(() => undefined);
    await proxy?.close().catch(() => undefined);
    rmSync(sessionDir, { recursive: true, force: true });
  };
  try {
    // checked before anything is started: the session folder is never inside an agent folder
    launcherPath(sessionDir, ctx.agentDirs);
    const proxySocket = join(sessionDir, 'proxy.sock');
    proxy = await startProxy({
      socketPath: proxySocket,
      allowedHosts: ctx.scope.targetHosts,
      testServices: ctx.scope.testServices,
      loopbackPorts: () => liveEnvPorts(ctx.scope.envPorts, ctx.allowedPorts),
      onDeny: (host) => buf.push(`refused host: ${host} (not reachable from this shift)`),
    });
    bridge = await startBridge(proxySocket);
    const { launcher, profileFile } = prepareSession(
      st.executablePath,
      ctx.agentDirs,
      mac,
      bridge.port,
      sessionDir,
    );
    const pw = (await load(st.browsersPath)) as PwChromium;
    const context = await pw.chromium.launchPersistentContext(
      join(macBoxDataDir(sessionDir), 'profile'),
      macBrowserLaunchOptions(launcher, sessionDir, bridge.port),
    );
    return {
      ...contextSession(context, st.browserVersion ?? '', buf, cleanup),
      boxLine: `${SANDBOX_EXEC} -f ${profileFile} ${st.executablePath}`,
    };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

/** Runs a command; the probe's seam. */
export type ProbeRun = (
  bin: string,
  args: string[],
  env: Record<string, string>,
  timeoutMs: number,
) => Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }>;

const runProcess: ProbeRun = (bin, args, env, timeoutMs) =>
  new Promise((resolve) => {
    const child = spawn(bin, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.stdout.on('data', (c: Buffer) => {
      if (stdout.length < 65536) stdout += c.toString();
    });
    child.stderr.on('data', (c: Buffer) => {
      if (stderr.length < 65536) stderr += c.toString();
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: stderr || e.message, timedOut });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
  });

/**
 * The box start probe: Chromium in a throw-away box prints about:blank. Null when it started, or why it did not (the
 * first stderr line, e.g. a `sandbox-exec:` profile error).
 */
export async function probeMacBrowserBox(
  executablePath: string,
  mac: MacBrowserBox,
  run: ProbeRun = runProcess,
  timeoutMs = 30_000,
): Promise<BoxStartState> {
  const sessionDir = newSessionDir();
  try {
    // a closed port: the probe needs no network
    const { profileFile } = prepareSession(executablePath, [], mac, 9, sessionDir);
    const r = await run(
      SANDBOX_EXEC,
      [
        '-f',
        profileFile,
        executablePath,
        '--headless',
        '--no-sandbox',
        '--use-mock-keychain',
        `--user-data-dir=${join(macBoxDataDir(sessionDir), 'profile')}`,
        '--dump-dom',
        'about:blank',
      ],
      macBrowserEnv(sessionDir),
      timeoutMs,
    );
    if (r.timedOut)
      return { ok: false, reason: `Chromium did not answer within ${Math.round(timeoutMs / 1000)} s` };
    if (r.code === 0 && r.stdout.includes('<html')) return null;
    const line = r.stderr.split('\n').find((l) => l.trim());
    return { ok: false, reason: line?.trim() ?? `Chromium exited with code ${r.code ?? 'unknown'}` };
  } catch (err) {
    return {
      ok: false,
      reason: (err instanceof Error ? err.message : String(err)).split('\n')[0] ?? 'unknown error',
    };
  } finally {
    rmSync(sessionDir, { recursive: true, force: true });
  }
}

/** How long a failed start probe is shown before the probe runs again (a first-run Gatekeeper scan can be slow). */
export const MAC_PROBE_RETRY_MS = 5 * 60_000;

/**
 * The start state of the macOS box: the probe runs once per Chromium build, and again `retryMs` after a failure; a failed
 * launch is shown until the next status probes again. `probe` reports the result; the state is read with `current()`.
 */
export class MacBoxStart {
  private state: BoxStartState = null;
  private probed = '';
  private running = false;
  private retryAt = 0;

  constructor(
    private readonly probe: (executablePath: string) => Promise<BoxStartState>,
    private readonly onFailure: (reason: string) => void = () => {},
    private readonly retryMs = MAC_PROBE_RETRY_MS,
    private readonly now: () => number = Date.now,
  ) {}

  /** Called at each status with Chromium ready: starts the probe when it is due. Returns the state known now. */
  check(executablePath: string): BoxStartState {
    const due = this.probed !== executablePath || (this.state !== null && this.now() >= this.retryAt);
    if (due && !this.running) {
      this.probed = executablePath;
      this.running = true;
      void this.probe(executablePath).then(
        (s) => this.settle(s),
        (err: unknown) =>
          this.settle({ ok: false, reason: err instanceof Error ? err.message : String(err) }),
      );
    }
    return this.state;
  }

  /** A launch result: a failure is shown and the probe runs again at the next status; a success clears it. */
  launched(s: BoxStartState): void {
    this.state = s;
    if (s) {
      this.probed = '';
      this.retryAt = 0;
    }
  }

  current(): BoxStartState {
    return this.state;
  }

  private settle(s: BoxStartState): void {
    this.running = false;
    this.state = s;
    if (s) {
      this.retryAt = this.now() + this.retryMs;
      this.onFailure(s.reason);
    }
  }
}
