import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The launch the CLI harness adapters (Codex, Gemini CLI, opencode) share: when it fails after its egress proxy started, the proxy
 * is closed and the session's temp folder removed before the error goes on, since the caller has no handle to release them.
 */

const proxy = vi.hoisted(() => ({
  close: vi.fn(async () => undefined),
  denied: () => [] as string[],
  asked: () => [] as string[],
}));
const control = vi.hoisted(() => ({
  proxyFails: false,
  wrapFails: false,
  started: [] as string[],
}));

vi.mock('../src/sandbox/egress-proxy.ts', async (orig) => ({
  ...(await orig<typeof import('../src/sandbox/egress-proxy.ts')>()),
  startEgressProxy: vi.fn(async (o: { socketPath: string }) => {
    control.started.push(o.socketPath);
    if (control.proxyFails) throw new Error('the proxy did not start');
    return proxy;
  }),
}));
vi.mock('../src/sandbox/harness-sandbox.ts', async (orig) => {
  const real = await orig<typeof import('../src/sandbox/harness-sandbox.ts')>();
  return {
    ...real,
    wrapInHarnessSandbox: vi.fn((...a: Parameters<typeof real.wrapInHarnessSandbox>) => {
      if (control.wrapFails) throw new Error('the sandbox could not be set up');
      return real.wrapInHarnessSandbox(...a);
    }),
  };
});

const { launchInHarnessSandbox } = await import('../src/adapters/harness-session.ts');

const launch = (aomOnly = false) =>
  launchInHarnessSandbox({
    cliHosts: ['api.example.test'],
    sandbox: {
      cwd: '/work',
      readOnlyCwd: false,
      home: '/home/a',
      scratch: '/scratch',
      tmp: '/tmp/a',
      writable: [],
      readonly: ['/opt/aom/bin'],
      readDirs: [],
      gitDirs: [],
      mayCommit: false,
    },
    ...(aomOnly ? { aomOnlyShell: true } : {}),
    cmd: { bin: 'codex', args: [], env: { PATH: '/usr/bin' } },
  });

let base: string;
let savedTmp: string | undefined;
const egDirs = () => readdirSync(base).filter((n) => n.startsWith('aom-eg-'));

beforeEach(() => {
  // every launch makes its folder under the temp dir: a fresh one per test shows exactly what is left behind
  base = mkdtempSync(join(tmpdir(), 'launch-cleanup-'));
  savedTmp = process.env.TMPDIR;
  process.env.TMPDIR = base;
  control.proxyFails = false;
  control.wrapFails = false;
  control.started = [];
  proxy.close.mockClear();
});
afterEach(() => {
  if (savedTmp === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = savedTmp;
  rmSync(base, { recursive: true, force: true });
});

describe('launchInHarnessSandbox when the launch fails', () => {
  it('fails after the proxy started (the sandbox wrap throws): proxy closed, no aom-eg-* left, error rethrown', async () => {
    control.wrapFails = true;
    await expect(launch(true)).rejects.toThrow('the sandbox could not be set up');
    expect(control.started).toHaveLength(1);
    expect(control.started[0]?.startsWith(base)).toBe(true);
    expect(proxy.close).toHaveBeenCalledTimes(1);
    expect(egDirs()).toEqual([]);
  });

  it('the proxy itself fails to start: nothing to close, the folder is still removed, error rethrown', async () => {
    control.proxyFails = true;
    await expect(launch()).rejects.toThrow('the proxy did not start');
    expect(proxy.close).not.toHaveBeenCalled();
    expect(egDirs()).toEqual([]);
  });

  it('a launch that works keeps its folder until cleanup, and cleanup twice closes the proxy once', async () => {
    const l = await launch(true);
    const [dir] = egDirs();
    expect(dir).toBeDefined();
    // the aom-only shell shims live in the session folder
    expect(existsSync(join(base, dir as string, 'shim', 'bash'))).toBe(true);
    await l.cleanup();
    await l.cleanup();
    expect(proxy.close).toHaveBeenCalledTimes(1);
    expect(egDirs()).toEqual([]);
  });

  it('a failed launch leaves the folder of another running session alone', async () => {
    const other = await launch();
    const [kept] = egDirs();
    control.wrapFails = true;
    await expect(launch()).rejects.toThrow();
    expect(egDirs()).toEqual([kept]);
    control.wrapFails = false;
    await other.cleanup();
    expect(egDirs()).toEqual([]);
  });
});
