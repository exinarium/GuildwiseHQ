import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ancestorsOf,
  MACH_BROWSER,
  MACH_BROWSER_NEVER,
  macBrowserProfile,
} from '../src/box/macos-browser-profile.ts';
import { MACH_NEVER } from '../src/box/macos-profile.ts';
import {
  launchMacBrowserWith,
  liveEnvPorts,
  MacBoxStart,
  type MacBrowserDeps,
  macBoxDataDir,
  macBrowserEnv,
  macBrowserLauncherScript,
  type ProbeRun,
  probeMacBrowserBox,
} from '../src/browser/mac-box.ts';
import type { BrowserPage } from '../src/browser/rpc.ts';
import type { BrowserScope } from '../src/browser/scope.ts';
import { BrowserService, type BrowserShiftContext } from '../src/browser/service.ts';
import { type BrowserToolStatus, browserBoxTools, browserToolStatus } from '../src/browser/status.ts';
import { resetCliHint } from '../src/policy/local-command.ts';

const input = {
  browserDir: '/Users/dev/.local/share/guildwise/toolchains/playwright-browsers/chromium_headless_shell-1254',
  dataDir: '/private/var/folders/ab/T/aom-br-x/box',
  proxyPort: 54321,
  home: '/Users/dev',
  deny: ['/Users/dev/.aom-runner', '/Users/dev/.aom-runner/agents/a1'],
};

const lines = (t: string) => t.trimEnd().split('\n');
const indexOf = (t: string, pred: (l: string) => boolean) => lines(t).findIndex(pred);

describe('the macOS browser profile', () => {
  const p = macBrowserProfile(input);

  it('denies by default and execs only the browser build', () => {
    expect(lines(p).slice(0, 2)).toEqual(['(version 1)', '(deny default)']);
    const exec = lines(p).filter((l) => l.includes('process-exec'));
    expect(exec).toEqual([`(allow process-exec (subpath ${JSON.stringify(input.browserDir)}))`]);
  });

  it('writes only the box data folder and /dev/null', () => {
    const writes = lines(p).filter((l) => l.startsWith('(allow') && l.includes('file-write*'));
    expect(writes).toEqual([
      `(allow file-read* file-write* (subpath ${JSON.stringify(input.dataDir)}) (literal "/dev/null"))`,
    ]);
  });

  it('reaches the network only at the proxy bridge port', () => {
    const net = lines(p).filter((l) => l.includes('network-outbound'));
    expect(net[0]).toBe('(allow network-outbound (remote ip "localhost:54321"))');
    // the other network rule is the unix sockets inside the data folder only
    expect(net.slice(1)).toEqual([
      `(allow network-bind network-outbound (local unix-socket (subpath ${JSON.stringify(input.dataDir)})) (remote unix-socket (subpath ${JSON.stringify(input.dataDir)})))`,
    ]);
    expect(p).not.toMatch(/localhost:\*/);
    expect(p).not.toMatch(/"\*:/);
    expect(p.match(/remote ip/g)).toHaveLength(1);
  });

  it('denies home, the runner data folder and agent folders after the system allows and before the browser grants', () => {
    const deny = indexOf(p, (l) => l.startsWith('(deny file-read* file-write*'));
    const denyLine = lines(p)[deny] ?? '';
    for (const d of [input.home, ...input.deny]) expect(denyLine).toContain(`(subpath ${JSON.stringify(d)})`);
    const sys = indexOf(p, (l) => l.startsWith('(allow file-read*') && l.includes('"/System"'));
    const browserRead = indexOf(
      p,
      (l) => l === `(allow file-read* (subpath ${JSON.stringify(input.browserDir)}))`,
    );
    const dataGrant = indexOf(p, (l) => l.startsWith('(allow file-read* file-write*'));
    expect(sys).toBeGreaterThan(-1);
    expect(sys).toBeLessThan(deny);
    expect(deny).toBeLessThan(browserRead);
    expect(deny).toBeLessThan(dataGrant);
    // no allow ever names the home or a denied folder as such
    for (const l of lines(p).filter((x) => x.startsWith('(allow')))
      for (const d of [input.home, ...input.deny]) expect(l).not.toContain(`(subpath ${JSON.stringify(d)})`);
  });

  it('ends with the LaunchAgents write deny and the never-reached mach services', () => {
    const all = lines(p);
    expect(all.at(-2)).toBe('(deny file-write* (subpath "/Users/dev/Library/LaunchAgents"))');
    const last = all.at(-1) ?? '';
    expect(last.startsWith('(deny mach-lookup')).toBe(true);
    for (const n of [...MACH_NEVER, ...MACH_BROWSER_NEVER]) expect(last).toContain(`(global-name "${n}")`);
    const allows = all.filter((l) => l.startsWith('(allow mach-lookup'));
    for (const n of [...MACH_NEVER, ...MACH_BROWSER_NEVER])
      for (const l of allows) expect(l).not.toContain(`"${n}"`);
    for (const n of MACH_BROWSER) expect(allows[0]).toContain(`(global-name "${n}")`);
  });

  it('grants neither the evidence folder nor /tmp', () => {
    expect(p).not.toContain('/private/tmp');
    expect(p).not.toContain('"/tmp"');
    expect(p).not.toContain('e2e');
  });

  it('lets the ancestors of the build and the data folder be stat-ed, nothing more', () => {
    expect(ancestorsOf('/a/b/c')).toEqual(['/a/b', '/a', '/']);
    const meta = lines(p).find((l) => l.startsWith('(allow file-read-metadata')) ?? '';
    expect(meta).toContain('(literal "/Users/dev/.local")');
    expect(meta).toContain('(literal "/private/var/folders/ab/T/aom-br-x")');
    expect(meta).not.toContain('subpath');
    expect(meta).toContain('(literal "/Users/dev")');
  });

  it('allows the ancestor stat after the home denial, so the last matching rule grants it', () => {
    const deny = indexOf(p, (l) => l.startsWith('(deny file-read* file-write*'));
    const meta = indexOf(p, (l) => l.startsWith('(allow file-read-metadata'));
    expect(deny).toBeGreaterThan(-1);
    expect(meta).toBeGreaterThan(deny);
    // and no later rule takes the stat back
    const after = lines(p).slice(meta + 1);
    expect(after.some((l) => l.startsWith('(deny file-read'))).toBe(false);
  });

  it('uses the paths as given (real paths) and refuses folders inside a denied one', () => {
    expect(p).toContain(JSON.stringify(input.dataDir));
    expect(() =>
      macBrowserProfile({ ...input, dataDir: '/Users/dev/.aom-runner/agents/a1/tmp/box' }),
    ).toThrow(/denied folder/);
    expect(() => macBrowserProfile({ ...input, browserDir: '/Users/dev/.aom-runner/chromium' })).toThrow(
      /denied folder/,
    );
    expect(() => macBrowserProfile({ ...input, home: '' })).toThrow(/absolute/);
    expect(() => macBrowserProfile({ ...input, proxyPort: 0 })).toThrow(/port/);
  });
});

describe('browser tool status on macOS', () => {
  // the install hint names the short command of the computer, whoever runs the tests
  beforeEach(() => resetCliHint('guildwise-runner'));
  afterEach(() => resetCliHint());
  const mac = browserBoxTools(
    'darwin',
    () => null,
    () => true,
  );
  const noSandboxExec = browserBoxTools(
    'darwin',
    () => null,
    () => false,
  );
  const build = { ready: true as const, executablePath: '/b/c', browsersPath: '/b', browserVersion: '140' };
  const missing = {
    ready: false as const,
    reason: 'missing' as const,
    detail: 'the verified Chromium is not in /b yet',
  };

  it('is available when sandbox-exec and Chromium are present (probe pending or ok)', () => {
    expect(mac).toEqual({ ok: true, tools: { sandboxExec: '/usr/bin/sandbox-exec' } });
    expect(browserToolStatus(build, mac)).toEqual({
      ...build,
      tools: { sandboxExec: '/usr/bin/sandbox-exec' },
    });
    expect(browserToolStatus(build, mac, null).ready).toBe(true);
  });

  it('gives one reason per missing prerequisite', () => {
    const r1 = browserToolStatus(build, noSandboxExec);
    expect(r1).toEqual({ ready: false, reason: expect.stringMatching(/sandbox-exec, which is missing/) });
    const r2 = browserToolStatus(missing, mac);
    expect(r2).toEqual({
      ready: false,
      reason: expect.stringMatching(
        /not in \/b yet \(the Guildwise app installs it on start; `guildwise-runner/,
      ),
    });
    const both = browserToolStatus(missing, noSandboxExec);
    expect(both.ready).toBe(false);
    if (!both.ready) {
      expect(both.reason).toBe(
        "the Guildwise app's browser on macOS needs /usr/bin/sandbox-exec, which is missing on this computer; the verified Chromium is not in /b yet (the Guildwise app installs it on start; `guildwise-runner pdf-renderer install` installs it now)",
      );
    }
    const probe = browserToolStatus(build, mac, { ok: false, reason: 'sandbox-exec: invalid profile' });
    expect(probe).toEqual({
      ready: false,
      reason: 'the macOS browser box did not start: sandbox-exec: invalid profile',
    });
    const untrusted = browserToolStatus(
      { ready: false, reason: 'untrusted', detail: 'tool folder changed' },
      mac,
    );
    expect(untrusted).toEqual({ ready: false, reason: 'tool folder changed' });
  });

  it('Linux results are unchanged (first reason only, no probe)', () => {
    const linux = browserBoxTools('linux', (n) => `/usr/bin/${n}`);
    expect(linux).toEqual({ ok: true, tools: { bwrap: '/usr/bin/bwrap', socat: '/usr/bin/socat' } });
    const noBox = browserBoxTools('linux', () => null);
    expect(browserToolStatus(missing, noBox)).toEqual({
      ready: false,
      reason:
        "the Guildwise app's browser needs Linux with bubblewrap and socat; bubblewrap (bwrap) and socat not found on this computer",
    });
    expect(browserToolStatus(build, linux)).toEqual({ ...build, tools: linux.ok ? linux.tools : null });
    expect(browserBoxTools('win32')).toEqual({
      ok: false,
      reason: expect.stringMatching(/macOS \(`sandbox-exec`\)/),
    });
  });
});

const scope: BrowserScope = {
  envPorts: [5173, 8080],
  testServices: ['127.0.0.1:5433'],
  targetHosts: ['devbox.example.com'],
};

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'br-mac-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const shiftCtx = (allowed = new Set([5173])): BrowserShiftContext => ({
  scope,
  allowedPorts: () => allowed,
  e2eDir: null,
  tmpRoot: dir,
  agentDirs: [dir],
  redact: (t) => t,
});

const macReady = {
  ready: true as const,
  executablePath: '/opt/chromium_headless_shell-1254/chrome-mac/chrome-headless-shell',
  browsersPath: '/opt',
  browserVersion: '140',
  tools: { sandboxExec: '/usr/bin/sandbox-exec' },
};

function fakeDeps() {
  const launches: Array<{ dir: string; o: Record<string, unknown>; script: string; profile: string }> = [];
  const proxyOpts: Array<Record<string, unknown>> = [];
  const closed = { proxy: false, bridge: false };
  const context = {
    pages: () => [],
    newPage: async () => ({}) as BrowserPage,
    on: () => undefined,
    close: async () => undefined,
  };
  const deps: MacBrowserDeps = {
    load: vi.fn(async () => ({
      chromium: {
        launchPersistentContext: async (d: string, o: Record<string, unknown>) => {
          const script = readFileSync(o.executablePath as string, 'utf8');
          const profile = readFileSync(join(d, '..', '..', 'browser.sb'), 'utf8');
          launches.push({ dir: d, o, script, profile });
          return context;
        },
      },
    })),
    startProxy: (async (o: Record<string, unknown>) => {
      proxyOpts.push(o);
      return {
        close: async () => {
          closed.proxy = true;
        },
        denied: () => [],
        asked: () => [],
      };
    }) as unknown as NonNullable<MacBrowserDeps['startProxy']>,
    startBridge: async () => ({
      port: 40123,
      close: async () => {
        closed.bridge = true;
      },
    }),
  };
  return { deps, launches, proxyOpts, closed };
}

describe('launching the macOS browser box (fakes)', () => {
  it('starts Chromium through sandbox-exec with the generated profile, everything through the proxy, a minimal env', async () => {
    const f = fakeDeps();
    const allowed = new Set([5173]);
    process.env.AOM_TEST_SECRET_FOR_BROWSER = 'secret-value';
    try {
      const s = await launchMacBrowserWith(
        macReady,
        shiftCtx(allowed),
        { home: '/Users/dev', deny: ['/Users/dev/.aom-runner'] },
        f.deps,
      );
      const l = f.launches[0];
      expect(l).toBeDefined();
      if (!l) return;
      const sessionDir = join(l.dir, '..', '..');
      const real = join(macBoxDataDir(sessionDir), 'profile');
      expect(l.dir).toBe(real);
      expect(l.o.executablePath).toBe(join(sessionDir, 'chrome-launcher.sh'));
      expect(l.script).toBe(
        macBrowserLauncherScript(join(sessionDir, 'browser.sb'), macReady.executablePath),
      );
      expect(l.script).toContain(
        `exec '/usr/bin/sandbox-exec' -f '${join(sessionDir, 'browser.sb')}' '${macReady.executablePath}' "$@"`,
      );
      // the profile: the bridge port, the denied folders and the agent folder
      expect(l.profile).toContain('(remote ip "localhost:40123")');
      expect(l.profile).toContain('(subpath "/Users/dev/.aom-runner")');
      // the profile names real paths (on a Mac the temp folder lies behind the /var -> /private/var link)
      expect(l.profile).toContain(`(subpath ${JSON.stringify(realpathSync(dir))})`);
      // no loopback bypass: Playwright then proxies loopback too
      expect(l.o.proxy).toEqual({ server: 'http://127.0.0.1:40123' });
      const env = l.o.env as Record<string, string>;
      expect(env).toEqual(macBrowserEnv(sessionDir));
      expect(env.TMPDIR).toBe(join(sessionDir, 'box', 'tmp'));
      expect(env.MAC_CHROMIUM_TMPDIR).toBe(env.TMPDIR);
      expect(env).not.toHaveProperty('AOM_TEST_SECRET_FOR_BROWSER');
      expect(Object.values(env)).not.toContain('secret-value');
      // the proxy: target hosts, test services, and the live environment ports
      expect(f.proxyOpts[0]).toMatchObject({
        socketPath: join(sessionDir, 'proxy.sock'),
        allowedHosts: ['devbox.example.com'],
        testServices: ['127.0.0.1:5433'],
      });
      const lp = f.proxyOpts[0]?.loopbackPorts as () => ReadonlySet<number>;
      expect([...lp()]).toEqual([5173]);
      allowed.add(8080);
      allowed.add(9999); // not in the scope
      expect([...lp()].sort()).toEqual([5173, 8080]);
      allowed.clear();
      expect(lp().size).toBe(0);
      expect(s.boxLine).toBe(
        `/usr/bin/sandbox-exec -f ${join(sessionDir, 'browser.sb')} ${macReady.executablePath}`,
      );
      await s.close();
      expect(existsSync(sessionDir)).toBe(false);
      expect(f.closed).toEqual({ proxy: true, bridge: true });
    } finally {
      delete process.env.AOM_TEST_SECRET_FOR_BROWSER;
    }
  });

  it('cleans up when the launch fails', async () => {
    const f = fakeDeps();
    let seen = '';
    f.deps.load = async () => ({
      chromium: {
        launchPersistentContext: async (d: string) => {
          seen = join(d, '..', '..');
          throw new Error('no chromium');
        },
      },
    });
    await expect(
      launchMacBrowserWith(macReady, shiftCtx(), { home: '/Users/dev', deny: [] }, f.deps),
    ).rejects.toThrow('no chromium');
    expect(seen).not.toBe('');
    expect(existsSync(seen)).toBe(false);
    expect(f.closed).toEqual({ proxy: true, bridge: true });
  });

  it('refuses a session folder inside an agent folder before starting anything', async () => {
    const f = fakeDeps();
    const ctx = { ...shiftCtx(), agentDirs: [realpathSync(tmpdir())] };
    await expect(
      launchMacBrowserWith(macReady, ctx, { home: '/Users/dev', deny: [] }, f.deps),
    ).rejects.toThrow(/must not be a folder the agent can write/);
    expect(f.proxyOpts).toHaveLength(0);
  });

  it('liveEnvPorts keeps only scope ports the environment still allows', () => {
    expect([...liveEnvPorts([1, 2, 3], () => new Set([2, 3, 4]))]).toEqual([2, 3]);
  });
});

describe('the box start probe', () => {
  const run = (r: Awaited<ReturnType<ProbeRun>>) => vi.fn<ProbeRun>(async () => r);

  it('passes when Chromium prints about:blank under sandbox-exec', async () => {
    const r = run({
      code: 0,
      stdout: '<html><head></head><body></body></html>',
      stderr: '',
      timedOut: false,
    });
    expect(await probeMacBrowserBox(macReady.executablePath, { home: '/Users/dev', deny: [] }, r)).toBeNull();
    const [bin, args, env] = r.mock.calls[0] ?? [];
    expect(bin).toBe('/usr/bin/sandbox-exec');
    expect(args?.slice(0, 1)).toEqual(['-f']);
    expect(args?.[2]).toBe(macReady.executablePath);
    expect(args).toContain('--dump-dom');
    expect(env?.PATH).toBe('/usr/bin:/bin');
    // the throw-away session is gone
    expect(existsSync(join(args?.[1] ?? '/nonexistent', '..'))).toBe(false);
  });

  it('fails with the first stderr line, or the exit code, or the timeout', async () => {
    const mac = { home: '/Users/dev', deny: [] };
    expect(
      await probeMacBrowserBox(
        macReady.executablePath,
        mac,
        run({ code: 65, stdout: '', stderr: '\nsandbox-exec: unbound variable\nmore', timedOut: false }),
      ),
    ).toEqual({ ok: false, reason: 'sandbox-exec: unbound variable' });
    expect(
      await probeMacBrowserBox(
        macReady.executablePath,
        mac,
        run({ code: 3, stdout: '', stderr: '', timedOut: false }),
      ),
    ).toEqual({ ok: false, reason: 'Chromium exited with code 3' });
    expect(
      await probeMacBrowserBox(
        macReady.executablePath,
        mac,
        run({ code: null, stdout: '', stderr: '', timedOut: true }),
        5000,
      ),
    ).toEqual({ ok: false, reason: 'Chromium did not answer within 5 s' });
  });
});

describe('the box start state', () => {
  const fail = { ok: false as const, reason: 'Chromium did not answer within 30 s' };
  const flush = () => new Promise((r) => setTimeout(r, 0));

  it('probes once per build while it passes', async () => {
    const probe = vi.fn(async () => null);
    const s = new MacBoxStart(probe);
    expect(s.check('/b/c')).toBeNull();
    await flush();
    s.check('/b/c');
    await flush();
    expect(probe).toHaveBeenCalledTimes(1);
    s.check('/b/d');
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it('retries a failed probe after the backoff, not before, and never two at once', async () => {
    let t = 1000;
    const results: (typeof fail | null)[] = [fail, null];
    const probe = vi.fn(async () => results.shift() ?? null);
    const failures: string[] = [];
    const s = new MacBoxStart(
      probe,
      (r) => failures.push(r),
      60_000,
      () => t,
    );
    s.check('/b/c');
    s.check('/b/c');
    expect(probe).toHaveBeenCalledTimes(1);
    await flush();
    expect(s.check('/b/c')).toEqual(fail);
    expect(failures).toEqual([fail.reason]);
    t += 59_999;
    s.check('/b/c');
    expect(probe).toHaveBeenCalledTimes(1);
    t += 1;
    expect(s.check('/b/c')).toEqual(fail);
    expect(probe).toHaveBeenCalledTimes(2);
    await flush();
    expect(s.current()).toBeNull();
  });

  it('shows a failed launch until the next status probes again, and a rejected probe as a failure', async () => {
    const probe = vi.fn<(exe: string) => Promise<null>>(async () => null);
    const s = new MacBoxStart(probe);
    s.check('/b/c');
    await flush();
    s.launched(fail);
    expect(s.current()).toEqual(fail);
    s.check('/b/c');
    expect(probe).toHaveBeenCalledTimes(2);
    await flush();
    expect(s.current()).toBeNull();
    const broken = new MacBoxStart(async () => {
      throw new Error('spawn EACCES');
    });
    broken.check('/b/c');
    await flush();
    expect(broken.current()).toEqual({ ok: false, reason: 'spawn EACCES' });
  });
});

describe('the service with the macOS box', () => {
  function svcWith(
    status: () => BrowserToolStatus,
    launch: () => Promise<never> | ReturnType<typeof okSession>,
  ) {
    const info: string[] = [];
    const states: unknown[] = [];
    const svc = new BrowserService({
      status,
      launch: launch as never,
      log: { warn: () => undefined, info: (m) => info.push(m) },
      onBoxStart: (s) => states.push(s),
    });
    return { svc, info, states };
  }
  const page = (): BrowserPage =>
    ({
      goto: async () => ({ status: () => 200 }),
      url: () => 'http://127.0.0.1:5173/',
      title: async () => 'App',
      locator: () => ({ ariaSnapshot: async () => '- button "Save"' }),
    }) as unknown as BrowserPage;
  const okSession = async () => ({
    version: '140',
    alive: () => true,
    page: async () => page(),
    consoleLines: () => [],
    close: async () => undefined,
    boxLine: '/usr/bin/sandbox-exec -f /s/browser.sb /b/chrome',
  });

  it('logs the line that starts the boxed browser and clears a recorded failure', async () => {
    const { svc, info, states } = svcWith(() => macReady, okSession);
    svc.open('s1', shiftCtx());
    const r = await svc.rpc('s1', { op: 'open', url: 'http://127.0.0.1:5173/' });
    expect(r.ok).toBe(true);
    expect(info).toEqual([
      'browser of s1: started Chromium in the macOS browser box: /usr/bin/sandbox-exec -f /s/browser.sb /b/chrome',
    ]);
    expect(states).toEqual([null]);
  });

  it('records a failed macOS launch as the box-start state and answers like Linux', async () => {
    const { svc, states } = svcWith(
      () => macReady,
      async () => {
        throw new Error('sandbox-exec: profile error\nstack');
      },
    );
    svc.open('s1', shiftCtx());
    const r = await svc.rpc('s1', { op: 'open', url: 'http://127.0.0.1:5173/' });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/^open failed: /);
    expect(states).toEqual([{ ok: false, reason: 'sandbox-exec: profile error' }]);
  });

  it('a shift without the tool gets the macOS reason, not a crash', async () => {
    const st = browserToolStatus(
      { ready: false, reason: 'missing', detail: 'the verified Chromium is not in /b yet' },
      browserBoxTools(
        'darwin',
        () => null,
        () => false,
      ),
    );
    const { svc } = svcWith(() => st, okSession);
    const t = svc.open('s1', shiftCtx());
    expect(t.available).toBe(false);
    expect((await svc.rpc('s1', { op: 'status' })).error).toMatch(
      /^the Guildwise app's browser is not available: the Guildwise app's browser on macOS needs \/usr\/bin\/sandbox-exec/,
    );
  });

  it('refusals are identical with a Linux-ready and a macOS-ready status', async () => {
    const linuxReady = { ...macReady, tools: { bwrap: '/usr/bin/bwrap', socat: '/usr/bin/socat' } };
    const calls: unknown[] = [
      { op: 'open', url: 'https://evil.example.com/' },
      { op: 'open', url: 'file:///etc/passwd' },
      { op: 'open', url: 'http://127.0.0.1:22/' },
      { op: 'open' },
      { op: 'click', selector: 7 },
      { op: 'nope' },
      'not an object',
    ];
    const answers = async (status: BrowserToolStatus) => {
      const { svc } = svcWith(() => status, okSession);
      svc.open('s1', shiftCtx());
      const out = [];
      for (const c of calls) out.push(await svc.rpc('s1', c));
      return out;
    };
    const linux = await answers(linuxReady);
    const mac = await answers(macReady);
    expect(mac).toEqual(linux);
    for (const r of linux) expect(r.ok).toBe(false);
  });
});
