import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IpcRpcResponse } from '@aom/shared';
import { type EnvForwards, startForwards } from '../runs/forward.ts';
import { type EgressProxy, startEgressProxy } from '../sandbox/egress-proxy.ts';
import { loadPlaywright } from '../storage/pdf.ts';
import {
  BROWSER_PROXY_PORT,
  browserBoxArgs,
  browserDirOf,
  chromeLauncherScript,
  launcherPath,
} from './box.ts';
import type { BrowserToolState } from './note.ts';
import { type BrowserOpContext, type BrowserPage, browserRpc } from './rpc.ts';
import { type BrowserScope, describeScope, scopePorts } from './scope.ts';
import type { BrowserToolStatus } from './status.ts';

/** What the supervisor gives the browser for one shift (at shift start; nothing is launched until the first command). */
export interface BrowserShiftContext {
  scope: BrowserScope;
  /** The environment's ports the forwarders may still connect to (asked on every connection). */
  allowedPorts: () => ReadonlySet<number>;
  /** `$AOM_E2E_DIR`, or null. */
  e2eDir: string | null;
  /** The shift's tmp root. */
  tmpRoot: string;
  /** The agent's folders: the session folder is refused if it is inside one. */
  agentDirs: string[];
  attach?: (path: string, root: string) => Promise<string>;
  redact: (text: string) => string;
}

/** A launched browser: the page and what to close. */
export interface BrowserSession {
  page(): Promise<BrowserPage>;
  consoleLines(all: boolean): string[];
  version: string;
  /** False once the browser exited (it is relaunched on the next command). */
  alive(): boolean;
  close(): Promise<void>;
}

export type LaunchBrowser = (
  status: Extract<BrowserToolStatus, { ready: true }>,
  ctx: BrowserShiftContext,
) => Promise<BrowserSession>;

/** The supervisor's view of the browser tool. */
export interface ShiftBrowser {
  open(shiftId: string, ctx: BrowserShiftContext): BrowserToolState;
  rpc(shiftId: string, params: unknown): Promise<IpcRpcResponse>;
  close(shiftId: string): Promise<void>;
}

interface ShiftEntry {
  ctx: BrowserShiftContext;
  session?: BrowserSession;
  restarted: boolean;
  queue: Promise<unknown>;
  idle?: NodeJS.Timeout;
  screenshots: { taken: number };
}

/**
 * The runner's browser tool (docs/RUNNER.md "Runner browser tool"): one browser session per shift, launched on first use,
 * commands serialised per shift, closed after 10 idle minutes, at shift end and at runner stop.
 */
export class BrowserService implements ShiftBrowser {
  private readonly shifts = new Map<string, ShiftEntry>();
  private readonly idleMs: number;

  constructor(
    private readonly o: {
      status: () => BrowserToolStatus;
      launch?: LaunchBrowser;
      idleMs?: number;
      log?: { warn(m: string): void };
    },
  ) {
    this.idleMs = o.idleMs ?? 10 * 60_000;
  }

  open(shiftId: string, ctx: BrowserShiftContext): BrowserToolState {
    const st = this.o.status();
    if (!st.ready) return { available: false, reason: st.reason };
    this.shifts.set(shiftId, { ctx, restarted: false, queue: Promise.resolve(), screenshots: { taken: 0 } });
    return { available: true, reach: describeScope(ctx.scope) };
  }

  rpc(shiftId: string, params: unknown): Promise<IpcRpcResponse> {
    const e = this.shifts.get(shiftId);
    if (!e) {
      const st = this.o.status();
      return Promise.resolve({
        ok: false,
        error: st.ready
          ? 'the browser tool is not set up for this shift'
          : `the runner's browser is not available: ${st.reason}`,
      });
    }
    const run = e.queue.then(() => this.run(shiftId, e, params));
    e.queue = run.catch(() => undefined);
    return run;
  }

  private async run(shiftId: string, e: ShiftEntry, params: unknown): Promise<IpcRpcResponse> {
    this.armIdle(shiftId, e);
    let note = '';
    const page = async (): Promise<BrowserPage> => {
      if (e.session && !e.session.alive()) {
        e.session = undefined;
        e.restarted = true;
      }
      if (!e.session) {
        const st = this.o.status();
        if (!st.ready) throw new Error(`the runner's browser is not available: ${st.reason}`);
        e.session = await (this.o.launch ?? launchBoxedBrowser)(st, e.ctx);
        if (e.restarted) {
          note = 'The browser restarted (the earlier page is gone).\n';
          e.restarted = false;
        }
      }
      return e.session.page();
    };
    const ctx: BrowserOpContext = {
      page,
      scope: e.ctx.scope,
      consoleLines: (all) => e.session?.consoleLines(all) ?? [],
      e2eDir: e.ctx.e2eDir,
      tmpRoot: e.ctx.tmpRoot,
      ...(e.ctx.attach ? { attach: e.ctx.attach } : {}),
      redact: e.ctx.redact,
      screenshots: e.screenshots,
      status: () => {
        const st = this.o.status();
        if (!st.ready) return `Not available: ${st.reason}.`;
        return [
          `Available: Chrome Headless Shell${st.browserVersion ? ` ${st.browserVersion}` : ''} in the runner's browser box.`,
          `Reaches: ${describeScope(e.ctx.scope)}.`,
          `Session: ${e.session?.alive() ? 'open' : 'not started (the next command starts it)'}.`,
        ].join('\n');
      },
      close: async () => {
        const s = e.session;
        e.session = undefined;
        await s?.close();
      },
    };
    const r = await browserRpc(ctx, params);
    if (note && r.ok && typeof r.result === 'string') return { ...r, result: `${note}${r.result}` };
    return r;
  }

  private armIdle(shiftId: string, e: ShiftEntry): void {
    if (e.idle) clearTimeout(e.idle);
    e.idle = setTimeout(() => {
      const s = e.session;
      e.session = undefined;
      void s?.close().catch((err) => this.o.log?.warn(`browser of ${shiftId}: close failed: ${String(err)}`));
    }, this.idleMs);
    e.idle.unref?.();
  }

  async close(shiftId: string): Promise<void> {
    const e = this.shifts.get(shiftId);
    if (!e) return;
    this.shifts.delete(shiftId);
    if (e.idle) clearTimeout(e.idle);
    await e.queue.catch(() => undefined);
    await e.session?.close().catch(() => undefined);
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.shifts.keys()].map((id) => this.close(id)));
  }
}

const LAUNCH_ARGS = [
  '--disable-gpu',
  '--no-first-run',
  '--disable-extensions',
  '--disable-background-networking',
  '--disable-sync',
  '--disable-component-update',
  '--disable-default-apps',
  '--disable-dev-shm-usage',
];
const MAX_CONSOLE = 200;

// Only the parts of playwright-core the browser tool touches.
interface PwContext {
  pages(): BrowserPage[];
  newPage(): Promise<BrowserPage>;
  on(ev: 'page', h: (p: PwEventPage) => void): void;
  on(ev: 'close', h: () => void): void;
  close(): Promise<void>;
}
interface PwEventPage {
  on(ev: 'console', h: (m: { type(): string; text(): string }) => void): void;
  on(ev: 'pageerror', h: (e: Error) => void): void;
  on(ev: 'requestfailed', h: (r: { url(): string; failure(): { errorText: string } | null }) => void): void;
}
interface PwChromium {
  chromium: { launchPersistentContext(dir: string, o: Record<string, unknown>): Promise<PwContext> };
}

/**
 * Loopback stays off the proxy: in the box, 127.0.0.1 only has the private listeners (environment forwards and the
 * test-service bridges), so Chromium connects to them directly. Without an explicit loopback entry Playwright adds
 * `<-loopback>` and Chromium would send loopback requests to the egress proxy, which refuses them.
 */
export const BROWSER_PROXY_BYPASS = '127.0.0.1,localhost,[::1]';

/** The browser process starts with this environment only, never the runner's own (tokens, keys, paths). */
export const browserEnv = (sessionDir: string): Record<string, string> => ({
  HOME: join(sessionDir, 'home'),
  PATH: '/usr/bin:/bin',
  LANG: 'C.UTF-8',
});

/** The launch options given to Playwright (exported for the tests). */
export function browserLaunchOptions(launcher: string, sessionDir: string): Record<string, unknown> {
  return {
    executablePath: launcher,
    headless: true,
    acceptDownloads: false,
    proxy: { server: `http://127.0.0.1:${BROWSER_PROXY_PORT}`, bypass: BROWSER_PROXY_BYPASS },
    env: browserEnv(sessionDir),
    args: LAUNCH_ARGS,
    viewport: { width: 1280, height: 800 },
  };
}

/**
 * Launches Chromium in the runner's browser box. Everything the launch needs (launcher, profile, proxy socket, forward
 * sockets) is in a runner-private 0700 folder: never a folder the agent can write, since the launcher runs unsandboxed.
 */
export const launchBoxedBrowser: LaunchBrowser = (st, ctx) => launchBoxedBrowserWith(st, ctx);

/** What `launchBoxedBrowserWith` starts; replaceable in tests. */
export interface BoxedBrowserDeps {
  load?: (browsersPath: string) => Promise<unknown>;
  startProxy?: typeof startEgressProxy;
  startForwards?: typeof startForwards;
}

/** `launchBoxedBrowser` with the Playwright loader, proxy and forwards replaceable (tests). */
export const launchBoxedBrowserWith = async (
  st: Parameters<LaunchBrowser>[0],
  ctx: BrowserShiftContext,
  deps: BoxedBrowserDeps = {},
): Promise<BrowserSession> => {
  const load = deps.load ?? loadPlaywright;
  const startProxy = deps.startProxy ?? startEgressProxy;
  const startFwd = deps.startForwards ?? startForwards;
  const sessionDir = mkdtempSync(join(tmpdir(), 'aom-br-'));
  let proxy: EgressProxy | undefined;
  let forwards: EnvForwards | undefined;
  const lines: string[] = [];
  let seen = 0;
  const push = (l: string) => {
    lines.push(l.slice(0, 2000));
    if (lines.length > MAX_CONSOLE) {
      lines.shift();
      seen = Math.max(0, seen - 1);
    }
  };
  const cleanup = async () => {
    forwards?.close();
    await proxy?.close().catch(() => undefined);
    rmSync(sessionDir, { recursive: true, force: true });
  };
  try {
    const launcher = launcherPath(sessionDir, ctx.agentDirs);
    mkdirSync(join(sessionDir, 'home'), { mode: 0o700 });
    const proxySocket = join(sessionDir, 'proxy.sock');
    proxy = await startProxy({
      socketPath: proxySocket,
      allowedHosts: ctx.scope.targetHosts,
      testServices: ctx.scope.testServices,
      onDeny: (host) => push(`refused host: ${host} (not reachable from this shift)`),
    });
    forwards = await startFwd(sessionDir, ctx.scope.envPorts, ctx.allowedPorts);
    const input = {
      sessionDir,
      browserDir: browserDirOf(st.executablePath),
      executable: st.executablePath,
      proxySocket,
      ports: forwards.sockets.map((f) => f.port),
      servicePorts: scopePorts({ ...ctx.scope, envPorts: [] }),
    };
    writeFileSync(launcher, chromeLauncherScript(input, browserBoxArgs(input, existsSync), st.tools), {
      mode: 0o700,
    });
    const pw = (await load(st.browsersPath)) as PwChromium;
    const context = await pw.chromium.launchPersistentContext(
      join(sessionDir, 'profile'),
      browserLaunchOptions(launcher, sessionDir),
    );
    let alive = true;
    const watch = (p: PwEventPage) => {
      p.on('console', (m) => {
        if (m.type() === 'error' || m.type() === 'warning') push(`console ${m.type()}: ${m.text()}`);
      });
      p.on('pageerror', (e) => push(`page error: ${e.message}`));
      p.on('requestfailed', (r) =>
        push(`request failed: ${r.url()} (${r.failure()?.errorText ?? 'failed'})`),
      );
    };
    for (const p of context.pages()) watch(p as unknown as PwEventPage);
    context.on('page', watch);
    context.on('close', () => {
      alive = false;
    });
    return {
      version: st.browserVersion ?? '',
      alive: () => alive,
      page: async () => context.pages()[0] ?? (await context.newPage()),
      consoleLines: (all) => {
        const out = all ? lines.slice() : lines.slice(seen);
        seen = lines.length;
        return out;
      },
      close: async () => {
        alive = false;
        await context.close().catch(() => undefined);
        await cleanup();
      },
    };
  } catch (err) {
    await cleanup();
    throw err;
  }
};
