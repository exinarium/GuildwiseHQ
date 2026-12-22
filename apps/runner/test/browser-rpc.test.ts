import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { BROWSER_SCREENSHOT_SOURCE, RpcMethodSchema, TESTER_OWN_CARD_SOURCES } from '@aom/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseArgs } from '../src/aom/aom-cli.ts';
import { chromeLauncherScript } from '../src/browser/box.ts';
import {
  type BrowserLocator,
  type BrowserOpContext,
  type BrowserPage,
  browserRpc,
  MAX_OUTPUT,
  MAX_SCREENSHOTS,
  writeScreenshot,
} from '../src/browser/rpc.ts';
import type { BrowserScope } from '../src/browser/scope.ts';
import {
  type BoxedBrowserDeps,
  BROWSER_PROXY_BYPASS,
  BrowserService,
  type BrowserSession,
  type BrowserShiftContext,
  browserEnv,
  launchBoxedBrowserWith,
} from '../src/browser/service.ts';
import { browserBoxTools, browserToolStatus } from '../src/browser/status.ts';
import { browserShift } from '../src/shifts/supervisor.ts';

const scope: BrowserScope = {
  envPorts: [5173],
  testServices: ['127.0.0.1:5433'],
  targetHosts: ['devbox.example.com'],
};

function fakePage(o: { snapshot?: string; fail?: string } = {}) {
  const calls: string[] = [];
  const loc = (sel: string): BrowserLocator => ({
    click: async () => {
      if (o.fail) throw new Error(o.fail);
      calls.push(`click ${sel}`);
    },
    fill: async (v) => void calls.push(`fill ${sel} ${v}`),
    pressSequentially: async (t) => void calls.push(`type ${sel} ${t}`),
    waitFor: async () => void calls.push(`wait ${sel}`),
    ariaSnapshot: async () => o.snapshot ?? '- button "Save"',
    innerText: async () => 'Hello',
    first: () => loc(sel),
  });
  const page: BrowserPage = {
    goto: async (url) => {
      calls.push(`goto ${url}`);
      return { status: () => 200 };
    },
    url: () => 'http://127.0.0.1:5173/',
    title: async () => 'App',
    locator: loc,
    getByText: (t) => loc(`text=${t}`),
    keyboard: { press: async (k) => void calls.push(`press ${k}`) },
    screenshot: async () => Buffer.from('PNG'),
  };
  return { page, calls };
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'br-rpc-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function ctxFor(page: BrowserPage, over: Partial<BrowserOpContext> = {}): BrowserOpContext {
  const e2e = join(dir, 'e2e');
  mkdirSync(e2e, { recursive: true });
  return {
    page: async () => page,
    scope,
    consoleLines: () => [],
    e2eDir: e2e,
    tmpRoot: dir,
    redact: (t) => t.replaceAll('s3cret', '[redacted]'),
    screenshots: { taken: 0 },
    status: () => 'ok',
    close: async () => undefined,
    now: () => 1,
    ...over,
  };
}

describe('browser rpc', () => {
  it('opens an in-scope URL and prints status, title and the snapshot', async () => {
    const f = fakePage();
    const r = await browserRpc(ctxFor(f.page), { op: 'open', url: 'http://127.0.0.1:5173/' });
    expect(r.ok).toBe(true);
    expect(r.result).toMatch(/HTTP 200 http:\/\/127\.0\.0\.1:5173\/\nTitle: App\n\n- button "Save"/);
    expect(f.calls).toEqual(['goto http://127.0.0.1:5173/']);
  });

  it('refuses a host outside the scope, file:// and chrome:// without touching the page', async () => {
    const f = fakePage();
    for (const url of [
      'https://evil.example.com/',
      'file:///etc/passwd',
      'chrome://settings',
      'http://127.0.0.1:22/',
    ]) {
      const r = await browserRpc(ctxFor(f.page), { op: 'open', url });
      expect(r.ok).toBe(false);
      expect(r.error).toMatch(/Reachable|not a host|only http/);
    }
    expect(f.calls).toEqual([]);
  });

  it('clicks, fills, types, presses and waits', async () => {
    const f = fakePage();
    const c = ctxFor(f.page);
    expect((await browserRpc(c, { op: 'click', selector: 'role=button[name="Save"]' })).ok).toBe(true);
    expect((await browserRpc(c, { op: 'fill', selector: '#email', value: 'a@b.c' })).ok).toBe(true);
    expect((await browserRpc(c, { op: 'type', selector: '#q', text: 'hi' })).ok).toBe(true);
    expect((await browserRpc(c, { op: 'press', key: 'Enter' })).ok).toBe(true);
    expect((await browserRpc(c, { op: 'wait', text: 'Saved' })).ok).toBe(true);
    expect(f.calls).toEqual([
      'click role=button[name="Save"]',
      'fill #email a@b.c',
      'type #q hi',
      'press Enter',
      'wait text=Saved',
    ]);
  });

  it('rejects unknown ops, missing arguments and too long timeouts', async () => {
    const c = ctxFor(fakePage().page);
    expect((await browserRpc(c, { op: 'upload', path: '/etc/passwd' })).ok).toBe(false);
    expect((await browserRpc(c, { op: 'click' })).error).toMatch(/needs a selector/);
    expect((await browserRpc(c, { op: 'wait', timeout: 600 })).ok).toBe(false);
  });

  it('caps the output and redacts it, also in errors', async () => {
    const big = `s3cret ${'x'.repeat(MAX_OUTPUT + 50)}`;
    const r = await browserRpc(ctxFor(fakePage({ snapshot: big }).page), { op: 'snapshot' });
    expect(String(r.result)).toMatch(/^\[redacted\] x+\n\[cut\]$/);
    const e = await browserRpc(ctxFor(fakePage({ fail: 'timeout on s3cret' }).page), {
      op: 'click',
      selector: 'a',
    });
    expect(e.error).toMatch(/click failed: timeout on \[redacted\]/);
  });

  it('saves a screenshot under $AOM_E2E_DIR/browser and attaches it', async () => {
    const attach = vi.fn(async () => 'Attached page-1.png to GWP-1.');
    const c = ctxFor(fakePage().page, { attach });
    const r = await browserRpc(c, { op: 'screenshot', name: 'login page' });
    expect(r.result).toMatch(/Saved .*\/e2e\/browser\/login-page-1\.png\nAttached/);
    expect(readFileSync(join(dir, 'e2e', 'browser', 'login-page-1.png'), 'utf8')).toBe('PNG');
    expect(attach).toHaveBeenCalledOnce();
    const noAttach = await browserRpc(c, { op: 'screenshot', name: 'b', attach: false });
    expect(noAttach.ok).toBe(true);
    expect(attach).toHaveBeenCalledOnce();
    c.screenshots.taken = MAX_SCREENSHOTS;
    expect((await browserRpc(c, { op: 'screenshot' })).error).toMatch(/at most 20/);
  });
});

describe('screenshot writer: a folder the agent can write', () => {
  it('refuses a pre-planted symlink at the file name (O_EXCL|O_NOFOLLOW)', () => {
    const e2e = join(dir, 'e2e');
    mkdirSync(join(e2e, 'browser'), { recursive: true });
    const victim = join(dir, 'victim');
    writeFileSync(victim, 'keep');
    symlinkSync(victim, join(e2e, 'browser', 'page-1.png'));
    expect(() => writeScreenshot(e2e, dir, 'page', Buffer.from('PNG'), 1)).toThrow();
    expect(readFileSync(victim, 'utf8')).toBe('keep');
  });

  it('refuses a browser folder that is a link, or one outside the shift tmp', () => {
    const e2e = join(dir, 'e2e');
    mkdirSync(e2e, { recursive: true });
    const outside = mkdtempSync(join(tmpdir(), 'br-out-'));
    try {
      symlinkSync(outside, join(e2e, 'browser'));
      expect(() => writeScreenshot(e2e, dir, 'page', Buffer.from('PNG'), 1)).toThrow(/not a plain folder/);
      expect(readdirSync(outside)).toEqual([]);
      const other = join(outside, 'e2e');
      mkdirSync(other);
      expect(() => writeScreenshot(other, dir, 'page', Buffer.from('PNG'), 1)).toThrow(/outside/);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('cleans the name: no path parts', () => {
    const e2e = join(dir, 'e2e');
    mkdirSync(e2e, { recursive: true });
    const w = writeScreenshot(e2e, dir, '../../etc/passwd', Buffer.from('PNG'), 1);
    expect(w.path.startsWith(join(dir, 'e2e', 'browser'))).toBe(true);
    expect(w.path).toMatch(/etc-passwd-1\.png$/);
  });
});

describe('browser service', () => {
  const shiftCtx = (): BrowserShiftContext => ({
    scope,
    allowedPorts: () => new Set([5173]),
    e2eDir: null,
    tmpRoot: dir,
    agentDirs: [dir],
    redact: (t) => t,
  });
  const ready = {
    ready: true as const,
    executablePath: '/b/chrome',
    browsersPath: '/b',
    browserVersion: '140',
    tools: { bwrap: '/usr/bin/bwrap', socat: '/usr/bin/socat' },
  };
  function fakeLaunch() {
    const sessions: Array<BrowserSession & { kill(): void; closed: boolean }> = [];
    const launch = vi.fn(async () => {
      let alive = true;
      const s = {
        version: '140',
        closed: false,
        alive: () => alive,
        kill: () => {
          alive = false;
        },
        page: async () => fakePage().page,
        consoleLines: () => ['console error: boom'],
        close: async () => {
          alive = false;
          s.closed = true;
        },
      };
      sessions.push(s);
      return s;
    });
    return { launch, sessions };
  }

  it('says why when the browser cannot be provided, and answers the rpc with the reason', async () => {
    const svc = new BrowserService({ status: () => ({ ready: false, reason: 'no bwrap' }) });
    expect(svc.open('s1', shiftCtx())).toEqual({ available: false, reason: 'no bwrap' });
    expect((await svc.rpc('s1', { op: 'status' })).error).toMatch(/not available: no bwrap/);
  });

  it('launches on first use only, keeps one session, relaunches a crashed one and closes at shift end', async () => {
    const f = fakeLaunch();
    const svc = new BrowserService({ status: () => ready, launch: f.launch });
    expect(svc.open('s1', shiftCtx())).toEqual({ available: true, reach: expect.stringMatching(/5173/) });
    expect(f.launch).not.toHaveBeenCalled();
    expect((await svc.rpc('s1', { op: 'status' })).result).toMatch(/not started/);
    await svc.rpc('s1', { op: 'open', url: 'http://127.0.0.1:5173/' });
    await svc.rpc('s1', { op: 'click', selector: 'a' });
    expect(f.launch).toHaveBeenCalledOnce();
    expect((await svc.rpc('s1', { op: 'console' })).result).toBe('console error: boom');
    f.sessions[0]?.kill();
    const r = await svc.rpc('s1', { op: 'click', selector: 'a' });
    expect(r.result).toMatch(/^The browser restarted/);
    expect(f.launch).toHaveBeenCalledTimes(2);
    await svc.close('s1');
    expect(f.sessions[1]?.closed).toBe(true);
    expect((await svc.rpc('s1', { op: 'status' })).error).toMatch(/not set up/);
  });

  it('serialises the commands of one shift', async () => {
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const page = fakePage().page;
    page.goto = async () => {
      order.push('goto start');
      await gate;
      order.push('goto end');
      return { status: () => 200 };
    };
    page.locator('a').click = async () => undefined;
    const svc = new BrowserService({
      status: () => ready,
      launch: async () => ({
        version: '',
        alive: () => true,
        page: async () => {
          const p = {
            ...page,
            locator: () => ({ ...fakePage().page.locator('a'), click: async () => void order.push('click') }),
          };
          return p as BrowserPage;
        },
        consoleLines: () => [],
        close: async () => undefined,
      }),
    });
    svc.open('s1', shiftCtx());
    const a = svc.rpc('s1', { op: 'open', url: 'http://127.0.0.1:5173/' });
    const b = svc.rpc('s1', { op: 'click', selector: 'a' });
    await new Promise((r) => setTimeout(r, 10));
    release();
    await Promise.all([a, b]);
    expect(order).toEqual(['goto start', 'goto end', 'click']);
  });

  it('launches Chromium through the private launcher, with loopback off the proxy and a minimal env', async () => {
    const launches: Array<{ dir: string; o: Record<string, unknown> }> = [];
    const context = {
      pages: () => [],
      newPage: async () => fakePage().page,
      on: () => undefined,
      close: async () => undefined,
    };
    const load = vi.fn(async () => ({
      chromium: {
        launchPersistentContext: async (d: string, o: Record<string, unknown>) => {
          launches.push({ dir: d, o });
          // the launcher exists while Chromium runs
          expect(existsSync(o.executablePath as string)).toBe(true);
          return context;
        },
      },
    }));
    const proxyOpts: Array<Record<string, unknown>> = [];
    let proxyClosed = false;
    let forwardsClosed = false;
    const deps = {
      load,
      startProxy: (async (o: Record<string, unknown>) => {
        proxyOpts.push(o);
        return {
          close: async () => {
            proxyClosed = true;
          },
          denied: () => [],
          asked: () => [],
        };
      }) as unknown as NonNullable<BoxedBrowserDeps['startProxy']>,
      startForwards: (async (_d: string, ports: number[]) => ({
        spec: '',
        sockets: ports.map((port) => ({ port, socket: `/x/${port}.sock` })),
        close: () => {
          forwardsClosed = true;
        },
      })) as unknown as NonNullable<BoxedBrowserDeps['startForwards']>,
    };
    process.env.AOM_TEST_SECRET_FOR_BROWSER = 'secret-value';
    try {
      const s = await launchBoxedBrowserWith(ready, shiftCtx(), deps);
      expect(load).toHaveBeenCalledWith('/b');
      expect(launches).toHaveLength(1);
      const { dir: profile, o } = launches[0] as { dir: string; o: Record<string, unknown> };
      const sessionDir = dirname(profile);
      expect(basename(sessionDir).startsWith('aom-br-')).toBe(true);
      expect(sessionDir.startsWith(dir)).toBe(false);
      expect(o.executablePath).toBe(join(sessionDir, 'chrome-launcher.sh'));
      // the browser's own proxy: the private socket, the target hosts and test services only
      expect(proxyOpts).toHaveLength(1);
      expect(proxyOpts[0]).toMatchObject({
        socketPath: join(sessionDir, 'proxy.sock'),
        allowedHosts: ['devbox.example.com'],
        testServices: ['127.0.0.1:5433'],
      });
      // env ports get a direct in-box listener, test services a bridge to the proxy
      const script = readFileSync(o.executablePath as string, 'utf8');
      expect(script).toContain('TCP-LISTEN:5173,bind=127.0.0.1');
      expect(script).toContain('PROXY:127.0.0.1:127.0.0.1:5433,proxyport=3128');
      const proxy = o.proxy as { server: string; bypass: string };
      expect(proxy.server).toBe('http://127.0.0.1:3128');
      const bypass = proxy.bypass.split(',').map((h) => h.trim());
      expect(bypass).toContain('127.0.0.1');
      expect(bypass).toContain('localhost');
      expect(BROWSER_PROXY_BYPASS).toBe(proxy.bypass);
      const env = o.env as Record<string, string>;
      expect(env).toEqual(browserEnv(sessionDir));
      expect(env.HOME).toBe(join(sessionDir, 'home'));
      expect(Object.values(env)).not.toContain('secret-value');
      expect(env).not.toHaveProperty('AOM_TEST_SECRET_FOR_BROWSER');
      await s.close();
      expect(existsSync(sessionDir)).toBe(false);
      expect(proxyClosed).toBe(true);
      expect(forwardsClosed).toBe(true);
    } finally {
      delete process.env.AOM_TEST_SECRET_FOR_BROWSER;
    }
  });

  it('removes the session folder when the launch fails', async () => {
    let seen = '';
    const load = async () => ({
      chromium: {
        launchPersistentContext: async (d: string) => {
          seen = dirname(d);
          throw new Error('no chromium');
        },
      },
    });
    await expect(
      launchBoxedBrowserWith(ready, shiftCtx(), {
        load,
        startProxy: (async () => ({
          close: async () => undefined,
          denied: () => [],
          asked: () => [],
        })) as unknown as NonNullable<BoxedBrowserDeps['startProxy']>,
        startForwards: (async () => ({
          spec: '',
          sockets: [],
          close: () => undefined,
        })) as unknown as NonNullable<BoxedBrowserDeps['startForwards']>,
      }),
    ).rejects.toThrow('no chromium');
    expect(seen).not.toBe('');
    expect(existsSync(seen)).toBe(false);
  });
});

describe('browser status and box', () => {
  it('needs Linux, bwrap and socat', () => {
    expect(browserBoxTools('darwin', () => '/x')).toEqual({
      ok: false,
      reason: expect.stringMatching(/Linux/),
    });
    expect(browserBoxTools('linux', (n) => (n === 'bwrap' ? '/usr/bin/bwrap' : null))).toEqual({
      ok: false,
      reason: expect.stringMatching(/socat not found/),
    });
    const ok = browserBoxTools('linux', (n) => `/usr/bin/${n}`);
    expect(ok).toEqual({ ok: true, tools: { bwrap: '/usr/bin/bwrap', socat: '/usr/bin/socat' } });
    expect(browserToolStatus({ ready: false, reason: 'missing', detail: 'not installed yet' }, ok)).toEqual({
      ready: false,
      reason: expect.stringMatching(/not installed yet.*installs it/),
    });
    expect(browserToolStatus({ ready: true, executablePath: '/b/c', browsersPath: '/b' }, ok).ready).toBe(
      true,
    );
  });

  it('the launcher reaches env ports through the private forward sockets and test services through the proxy', () => {
    const script = chromeLauncherScript(
      {
        sessionDir: '/tmp/aom-br-x',
        browserDir: '/b',
        executable: '/b/chrome',
        proxySocket: '/tmp/aom-br-x/proxy.sock',
        ports: [5173],
        servicePorts: [5433, 5173],
      },
      ['--unshare-net'],
      { bwrap: '/usr/bin/bwrap', socat: '/usr/bin/socat' },
    );
    expect(script).toMatch(/TCP-LISTEN:5173,.*UNIX-CONNECT:.*\/tmp\/aom-br-x\/env\/5173\.sock/);
    expect(script).toContain('PROXY:127.0.0.1:127.0.0.1:5433,proxyport=3128 3>&- 4>&-');
    expect(script).not.toMatch(/PROXY:127\.0\.0\.1:127\.0\.0\.1:5173/);
  });
});

describe('wiring', () => {
  it('browser is an IPC method and a screenshot is a source the tester may attach to its card', () => {
    expect(RpcMethodSchema.safeParse('browser').success).toBe(true);
    expect(TESTER_OWN_CARD_SOURCES).toContain(BROWSER_SCREENSHOT_SOURCE);
    expect(TESTER_OWN_CARD_SOURCES).toContain('test suite');
  });

  it('only card shifts of browser roles, never DevOps, may use the browser', () => {
    const msg = (kind: string, browser: boolean, isDevops = false) =>
      ({ kind, agent: { isDevops, permissions: { browser } } }) as never;
    expect(browserShift(msg('card', true))).toBe(true);
    expect(browserShift(msg('card', false))).toBe(false);
    expect(browserShift(msg('card', true, true))).toBe(false);
    expect(browserShift(msg('devops', true, true))).toBe(false);
    expect(browserShift(msg('chat', true))).toBe(false);
  });

  it('aom browser parses switches and values', () => {
    expect(parseArgs(['snapshot', '--text'], 'browser').flags.get('text')).toEqual(['true']);
    expect(parseArgs(['wait', '--text', 'Sign in'], 'browser').flags.get('text')).toEqual(['Sign in']);
    expect(parseArgs(['screenshot', '--full-page', '--name', 'x'], 'browser').flags.get('full-page')).toEqual(
      ['true'],
    );
  });
});
