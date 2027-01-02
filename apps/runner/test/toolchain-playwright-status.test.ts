import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';

// one pinned platform, so the status can be supported (a fixed fake digest, independent of the shipped table)
vi.mock('../src/toolchain/pins.ts', async (orig) => {
  const real = await orig<typeof import('../src/toolchain/pins.ts')>();
  const files = {
    'linux-x64': {
      path: 'linux64/chrome-headless-shell-linux64.zip',
      dir: 'chrome-headless-shell-linux64',
      sha256: 'ab'.repeat(32),
    },
  };
  const builds = Object.fromEntries(
    Object.entries(real.PLAYWRIGHT_CHROMIUM.builds).map(([rev, b]) => [rev, { ...b, files }]),
  );
  return { ...real, PLAYWRIGHT_CHROMIUM: { ...real.PLAYWRIGHT_CHROMIUM, builds } };
});

import { chromiumLibraryCheck } from '../src/toolchain/ensure.ts';
import type { Executor } from '../src/toolchain/exec.ts';
import { playwrightBrowsersPath, runnerChromiumStatus } from '../src/toolchain/playwright.ts';
import { cleanupTmp, tmp } from './helpers.ts';

afterAll(cleanupTmp);

describe("runnerChromiumStatus (the runner's own browser, for setup's offer)", () => {
  it('supported on a pinned platform; installed only when the revision folder has its marker', () => {
    const root = tmp();
    const s = runnerChromiumStatus({ root, platform: 'linux', arch: 'x64', version: '1.65.0' });
    expect(s).toEqual({
      supported: true,
      version: '1.65.0',
      revision: '1254',
      browserVersion: '158.0.8127.18',
      installed: false,
      browsersPath: playwrightBrowsersPath(root),
      executablePath: join(
        playwrightBrowsersPath(root),
        'chromium_headless_shell-1254',
        'chrome-headless-shell-linux64',
        'chrome-headless-shell',
      ),
    });
    const dir = join(playwrightBrowsersPath(root), 'chromium_headless_shell-1254');
    mkdirSync(dir, { recursive: true });
    expect(runnerChromiumStatus({ root, platform: 'linux', arch: 'x64', version: '1.65.0' })).toMatchObject({
      installed: false,
    });
    writeFileSync(join(dir, 'INSTALLATION_COMPLETE'), '');
    expect(runnerChromiumStatus({ root, platform: 'linux', arch: 'x64', version: '1.65.0' })).toMatchObject({
      installed: true,
    });
  });

  it('unsupported: an unpinned platform, an unknown version, no runner version', () => {
    expect(runnerChromiumStatus({ platform: 'darwin', arch: 'arm64', version: '1.65.0' })).toMatchObject({
      supported: false,
      cause: 'platform',
      reason: expect.stringContaining('not managed'),
    });
    expect(runnerChromiumStatus({ platform: 'linux', arch: 'x64', version: '1.99.0' })).toMatchObject({
      supported: false,
      cause: 'version',
      reason: expect.stringContaining('1.99.0'),
    });
    const r = runnerChromiumStatus({ platform: 'linux', arch: 'x64', version: '1.99.0' });
    expect(!r.supported && r.reason).not.toMatch(/keep|@playwright\/test/);
    expect(runnerChromiumStatus({ platform: 'linux', arch: 'x64', version: null })).toMatchObject({
      supported: false,
      cause: 'version',
    });
  });

  it("defaults to the runner's own playwright-core version", () => {
    const s = runnerChromiumStatus({ root: tmp(), platform: 'linux', arch: 'x64' });
    expect(s).toMatchObject({ supported: true, revision: '1254' });
  });
});

describe('chromiumLibraryCheck (shared by the environment check and setup)', () => {
  const ldd = (stdout: string, exitCode = 0): Executor & { calls: string[][] } => {
    const calls: string[][] = [];
    return {
      calls,
      async run(cmd, args) {
        calls.push([cmd, ...args]);
        if (cmd === '/usr/bin/ldd') return { exitCode, stdout, stderr: '' };
        return { exitCode: 1, stdout: '', stderr: 'not found' };
      },
    };
  };
  const base = { version: '1.65.0', platform: 'linux' as const, arch: 'x64', log: () => {} };

  it('one report with the owner command when libraries are missing; nothing is installed', async () => {
    const exec = ldd('\tlibnss3.so => not found\n\tlibc.so.6 => /lib/libc.so.6\n');
    const r = await chromiumLibraryCheck({
      ...base,
      root: tmp(),
      exec,
      detected: [{ id: 'apt', cmd: 'apt-get', path: '/usr/bin/apt-get', needsRoot: true } as never],
      osRelease: () => 'ID=ubuntu\nVERSION_ID="22.04"\n',
    });
    expect(r).toMatchObject({ tool: 'Chromium system libraries', status: 'needs_access' });
    expect(r?.detail).toContain('libnss3.so');
    expect(r?.fix).toContain('Guildwise does not install system packages');
    // only ldd ran: no package manager install
    expect(exec.calls.every(([c]) => c === '/usr/bin/ldd')).toBe(true);
    expect(exec.calls[0]?.[1]).toContain(
      join('chromium_headless_shell-1254', 'chrome-headless-shell-linux64'),
    );
  });

  it('null when nothing is missing, off Linux, or on an unpinned build', async () => {
    expect(
      await chromiumLibraryCheck({ ...base, root: tmp(), exec: ldd('\tlibc.so.6 => /lib/libc.so.6\n') }),
    ).toBeNull();
    expect(
      await chromiumLibraryCheck({
        ...base,
        platform: 'darwin',
        root: tmp(),
        exec: ldd('\tx => not found\n'),
      }),
    ).toBeNull();
    expect(
      await chromiumLibraryCheck({ ...base, arch: 'arm64', root: tmp(), exec: ldd('\tx => not found\n') }),
    ).toBeNull();
  });
});
