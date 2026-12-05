import { copyFileSync, existsSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { type Executor, realExecutor } from '../src/toolchain/exec.ts';
import { PLAYWRIGHT_CHROMIUM } from '../src/toolchain/pins.ts';
import { chromiumBuildFor, playwrightChromiumUserInstall } from '../src/toolchain/playwright.ts';
import { createUserInstaller, stageDir, toolchainsRoot } from '../src/toolchain/user-install.ts';
import { cleanupTmp, tmp } from './helpers.ts';

afterAll(cleanupTmp);

// typed independently of pins.ts: approved by the owner on GWP-69 (both hosts agreed), 2026-12-05
const APPROVED = {
  'linux-x64': {
    path: 'linux64/chrome-headless-shell-linux64.zip',
    dir: 'chrome-headless-shell-linux64',
    sha256: '18352d22cb0cdf520cbff2ad8c41391f0e02a72886cb53b0fde4bdfc4bd075d6',
  },
  'linux-arm64': {
    path: 'linux-arm64/chrome-headless-shell-linux-arm64.zip',
    dir: 'chrome-headless-shell-linux-arm64',
    sha256: 'b136462898353d94c7fab50f9cdaa6d8f0d4c190153916936aa0a03353a26bf2',
  },
  'darwin-x64': {
    path: 'mac-x64/chrome-headless-shell-mac-x64.zip',
    dir: 'chrome-headless-shell-mac-x64',
    sha256: '81d6496c4e9b7c6a9f8d9cb18beef47d7da8eb235d1d5089f7385d19c1e378be',
  },
  'darwin-arm64': {
    path: 'mac-arm64/chrome-headless-shell-mac-arm64.zip',
    dir: 'chrome-headless-shell-mac-arm64',
    sha256: 'f34261d2aad94fb71b336597acabf20166ee5a2f14926c731f33d04c5da6cd3f',
  },
};

describe('the approved chrome-headless-shell 158.0.8127.18 pins (build 1254)', () => {
  it('the table is exactly the approved one', () => {
    expect(PLAYWRIGHT_CHROMIUM.builds['1254']?.files).toEqual(APPROVED);
    expect(PLAYWRIGHT_CHROMIUM.builds['1254']?.browserVersion).toBe('158.0.8127.18');
  });

  for (const [key, f] of Object.entries(APPROVED)) {
    it(`${key} resolves to its url, digest, folder and executable`, () => {
      const [platform, arch] = key.split('-') as ['linux' | 'darwin', string];
      expect(chromiumBuildFor('1.65.0', platform, arch)).toEqual({
        ok: true,
        revision: '1254',
        browserVersion: '158.0.8127.18',
        url: `https://cdn.playwright.dev/builds/cft/158.0.8127.18/${f.path}`,
        sha256: f.sha256,
        folder: 'chromium_headless_shell-1254',
        exe: join(f.dir, 'chrome-headless-shell'),
      });
    });
  }

  it('the resolver hands the installer the pinned digest', async () => {
    const r = await playwrightChromiumUserInstall({
      params: { playwrightVersion: '1.65.0' },
      platform: 'linux',
      arch: 'x64',
      root: tmp('aom-pw-root-'),
    } as never);
    expect(r?.archives[0]?.checksum).toEqual({ algo: 'sha256', hex: APPROVED['linux-x64'].sha256 });
  });

  it('an archive that does not match the pin is refused and nothing is installed', async () => {
    const home = realpathSync(tmp('aom-pw-home-'));
    const root = toolchainsRoot(home);
    const fake = join(tmp('aom-pw-arc-'), 'a.zip');
    writeFileSync(fake, 'not the pinned browser');
    const downloads: string[] = [];
    const exec: Executor = {
      run: async (cmd, args, opts) => {
        if (cmd === '/usr/bin/unzip') throw new Error('must not extract');
        return realExecutor.run(cmd, args, opts);
      },
    };
    const installer = createUserInstaller({
      fetchText: async () => {
        throw new Error('no text');
      },
      download: async (url: string, dest: string) => {
        downloads.push(url);
        copyFileSync(fake, dest);
      },
      exec,
      home: () => home,
      accountHome: () => home,
      uid: () => 1000,
      platform: 'linux',
      arch: 'x64',
    });
    const r = await installer.install(
      'playwright-chromium',
      playwrightChromiumUserInstall,
      { playwrightVersion: '1.65.0' },
      () => {},
    );
    expect(r).toMatchObject({ ok: false });
    expect(r?.detail).toContain('checksum mismatch: refused');
    expect(downloads).toEqual([
      `https://cdn.playwright.dev/builds/cft/158.0.8127.18/${APPROVED['linux-x64'].path}`,
    ]);
    expect(existsSync(join(root, 'playwright-browsers'))).toBe(false);
    if (existsSync(stageDir(root))) expect(readdirSync(stageDir(root))).toEqual([]);
  });

  it('an unpinned platform (win32-x64) still skips with the same message', async () => {
    expect(chromiumBuildFor('1.65.0', 'win32', 'x64')).toEqual({
      ok: false,
      reason: 'platform',
      message: "Playwright's Chromium is not managed by Guildwise on this platform",
    });
    const r = await playwrightChromiumUserInstall({
      params: { playwrightVersion: '1.65.0' },
      platform: 'win32',
      arch: 'x64',
      root: tmp('aom-pw-root-'),
    } as never);
    expect(r).toBeNull();
  });
});

// the table as the runner ships it (no mock): a pin must never be a placeholder
describe('the shipped Playwright Chromium pins', () => {
  const files = Object.entries(PLAYWRIGHT_CHROMIUM.builds).flatMap(([rev, b]) =>
    Object.entries(b.files).map(([platform, f]) => ({ rev, platform, ...f })),
  );

  it('every pinned file carries a 64-hex sha256', () => {
    for (const f of files) {
      expect(f.sha256, `${f.rev} ${f.platform}`).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it('every pinned file names its zip and folder', () => {
    for (const f of files) {
      expect(f.path, `${f.rev} ${f.platform}`).toMatch(/\.zip$/);
      expect(f.dir, `${f.rev} ${f.platform}`).not.toBe('');
    }
  });

  it('every mapped version points at a known build', () => {
    for (const rev of Object.values(PLAYWRIGHT_CHROMIUM.versions)) {
      expect(PLAYWRIGHT_CHROMIUM.builds[rev]).toBeTruthy();
    }
  });

  it('a platform without a pinned file is reported as not managed and nothing is downloaded', () => {
    for (const [platform, arch] of [
      ['linux', 'x64'],
      ['linux', 'arm64'],
      ['darwin', 'x64'],
      ['darwin', 'arm64'],
    ] as const) {
      const pinned = files.some((f) => f.platform === `${platform}-${arch}`);
      const b = chromiumBuildFor('1.65.0', platform, arch);
      if (pinned) expect(b).toMatchObject({ ok: true });
      else expect(b).toMatchObject({ ok: false, reason: 'platform' });
    }
  });
});
