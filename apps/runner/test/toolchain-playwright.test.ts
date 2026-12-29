import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { DevOpsAccess, EnvEnsurePayload } from '@aom/shared';
import { describe, expect, it, vi } from 'vitest';

// a pinned file for every platform, so the flows below do not depend on which digests the runner ships
// (the shipped table itself is checked in toolchain-playwright-pins.test.ts)
vi.mock('../src/toolchain/pins.ts', async (orig) => {
  const real = await orig<typeof import('../src/toolchain/pins.ts')>();
  const sha256 = 'ab'.repeat(32);
  const files = {
    'linux-x64': {
      path: 'linux64/chrome-headless-shell-linux64.zip',
      dir: 'chrome-headless-shell-linux64',
      sha256,
    },
    'linux-arm64': {
      path: 'linux-arm64/chrome-headless-shell-linux-arm64.zip',
      dir: 'chrome-headless-shell-linux-arm64',
      sha256,
    },
    'darwin-x64': {
      path: 'mac-x64/chrome-headless-shell-mac-x64.zip',
      dir: 'chrome-headless-shell-mac-x64',
      sha256,
    },
    'darwin-arm64': {
      path: 'mac-arm64/chrome-headless-shell-mac-arm64.zip',
      dir: 'chrome-headless-shell-mac-arm64',
      sha256,
    },
  };
  const builds = Object.fromEntries(
    Object.entries(real.PLAYWRIGHT_CHROMIUM.builds).map(([rev, b]) => [rev, { ...b, files }]),
  );
  return { ...real, PLAYWRIGHT_CHROMIUM: { ...real.PLAYWRIGHT_CHROMIUM, builds } };
});

import { viewOf } from '../src/toolchain/detect.ts';
import { chromiumLibrariesReport, ensureEnvironment, planEnvironment } from '../src/toolchain/ensure.ts';
import type { ExecOptions, ExecResult, Executor } from '../src/toolchain/exec.ts';
import { PLAYWRIGHT_CHROMIUM } from '../src/toolchain/pins.ts';
import {
  chromiumBuildFor,
  chromiumPackages,
  chromiumRequestFor,
  detectPlaywright,
  pinnedPlaywrightVersion,
  playwrightBrowsersEnv,
  playwrightBrowsersPath,
  playwrightChromiumUserInstall,
  revisionFor,
  runnerPlaywrightVersion,
  usesT64Names,
} from '../src/toolchain/playwright.ts';
import { STACKS, TOOLS } from '../src/toolchain/stacks.ts';
import type { Params, Platform, RepoView } from '../src/toolchain/types.ts';
import {
  toolchainsRoot,
  type UserInstaller,
  type UserInstallResolver,
  type UserInstallResult,
} from '../src/toolchain/user-install.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

function fixture(files: Record<string, string>): string {
  const root = tmp('aom-pw-');
  for (const [rel, text] of Object.entries(files)) {
    const p = join(root, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, text);
  }
  return root;
}
const view = (files: Record<string, string>): RepoView => viewOf(fixture(files), 'linux');

const PNPM_LOCK = (v: string) => `lockfileVersion: '9.0'
importers:
  .:
    devDependencies:
      '@playwright/test':
        specifier: ^1.60.0
        version: ${v}
packages:
  '@playwright/test@${v}':
    resolution: {integrity: sha512-x}
  playwright-core@${v}:
    resolution: {integrity: sha512-y}
snapshots:
  '@playwright/test@${v}(react@19.0.0)': {}
`;

describe('Playwright detection', () => {
  it('a Playwright config file is an E2E suite', () => {
    const d = detectPlaywright(
      view({ 'e2e/playwright.config.ts': '', 'pnpm-lock.yaml': PNPM_LOCK('1.65.0') }),
    );
    expect(d).toMatchObject({
      id: 'playwright',
      evidence: 'e2e/playwright.config.ts',
      params: { playwrightVersion: '1.65.0', playwrightLock: 'pnpm-lock.yaml' },
    });
  });

  it('@playwright/test in a package.json of a sub folder is an E2E suite', () => {
    const d = detectPlaywright(
      view({
        'e2e/package.json': '{"devDependencies":{"@playwright/test":"^1.65.0"}}',
        'package.json': '{}',
      }),
    );
    expect(d?.evidence).toBe('e2e/package.json');
    expect(d?.params.playwrightPin).toBe('none');
  });

  it('neither a config nor the dependency: no detection (playwright-core alone does not count)', () => {
    expect(
      detectPlaywright(view({ 'package.json': '{"dependencies":{"playwright-core":"1.65.0"}}' })),
    ).toBeNull();
    expect(detectPlaywright(view({ 'README.md': 'x' }))).toBeNull();
  });

  it('the stack is in the table and asks for the one tool', () => {
    const s = STACKS.find((x) => x.id === 'playwright');
    expect(s?.tools({ id: 'playwright', name: '', evidence: '', params: {} }, 'linux')).toEqual([
      'playwright-chromium',
    ]);
    expect(TOOLS['playwright-chromium']?.versionPinned).toBe(true);
  });
});

describe('the pinned version in the lockfile', () => {
  const pin = (files: Record<string, string>) => pinnedPlaywrightVersion(view(files));

  it('pnpm-lock.yaml: quoted key, with a peer suffix', () => {
    expect(pin({ 'pnpm-lock.yaml': PNPM_LOCK('1.65.0') })).toEqual({
      version: '1.65.0',
      lockfile: 'pnpm-lock.yaml',
    });
  });

  it('pnpm: falls back to playwright-core when @playwright/test is absent', () => {
    expect(
      pin({ 'pnpm-lock.yaml': 'packages:\n  playwright-core@1.64.2:\n    resolution: {}\n' })?.version,
    ).toBe('1.64.2');
  });

  it('package-lock.json (v3 packages), also a nested one', () => {
    const lock = JSON.stringify({
      lockfileVersion: 3,
      packages: {
        '': {},
        'node_modules/@playwright/test': { version: '1.65.0' },
        'node_modules/x/node_modules/@playwright/test': { version: '1.60.0' },
      },
    });
    expect(pin({ 'package-lock.json': lock })?.version).toBe('1.65.0');
  });

  it('yarn.lock v1 and berry', () => {
    expect(
      pin({ 'yarn.lock': '"@playwright/test@^1.60.0":\n  version "1.65.0"\n  resolved "x"\n' })?.version,
    ).toBe('1.65.0');
    expect(
      pin({ 'yarn.lock': '"@playwright/test@npm:^1.60.0":\n  version: 1.64.1\n  resolution: "x"\n' })
        ?.version,
    ).toBe('1.64.1');
  });

  it('bun.lock', () => {
    expect(
      pin({ 'bun.lock': '"@playwright/test": ["@playwright/test@1.65.0", "", {}, "sha512-x"],' })?.version,
    ).toBe('1.65.0');
  });

  it('several versions: the highest wins', () => {
    const lock = `packages:\n  '@playwright/test@1.60.0':\n    r: 1\n  '@playwright/test@1.65.0':\n    r: 1\n`;
    expect(pin({ 'pnpm-lock.yaml': lock })?.version).toBe('1.65.0');
  });

  it('a lockfile larger than the default read limit is still read', () => {
    const filler = `# ${'x'.repeat(100)}\n`.repeat(3000); // ~300 KB before the pin
    expect(pin({ 'pnpm-lock.yaml': `${filler}${PNPM_LOCK('1.65.0')}` })?.version).toBe('1.65.0');
  });

  it('no lockfile, or a range only: no pin', () => {
    expect(pin({ 'package.json': '{}' })).toBeNull();
    expect(pin({ 'yarn.lock': '"@playwright/test@^1.60.0":\n  version "1.60.0-beta.1"\n' })).toBeNull();
  });
});

describe('the Chromium build of a Playwright version', () => {
  it('1.65.x maps to revision 1254 and the pinned download', () => {
    expect(revisionFor('1.65.0')).toBe('1254');
    expect(revisionFor('1.65.3')).toBe('1254');
    const b = chromiumBuildFor('1.65.0', 'linux', 'x64');
    expect(b).toMatchObject({
      ok: true,
      revision: '1254',
      browserVersion: '158.0.8127.18',
      url: 'https://cdn.playwright.dev/builds/cft/158.0.8127.18/linux64/chrome-headless-shell-linux64.zip',
      folder: 'chromium_headless_shell-1254',
      exe: 'chrome-headless-shell-linux64/chrome-headless-shell',
    });
    expect(chromiumBuildFor('1.65.0', 'darwin', 'arm64')).toMatchObject({
      ok: true,
      url: 'https://cdn.playwright.dev/builds/cft/158.0.8127.18/mac-arm64/chrome-headless-shell-mac-arm64.zip',
    });
  });

  it('an unknown version is a clear error, never latest', () => {
    const b = chromiumBuildFor('1.66.0', 'linux', 'x64');
    expect(b).toMatchObject({ ok: false, reason: 'version' });
    expect(b.ok ? '' : b.message).toContain('Playwright 1.66.0');
    expect(b.ok ? '' : b.message).toContain('update the Guildwise app');
  });

  it('windows (no pinned file) is not managed', () => {
    expect(chromiumBuildFor('1.65.0', 'win32', 'x64')).toMatchObject({ ok: false, reason: 'platform' });
  });

  it('a platform with no pinned file is not managed', () => {
    const files = PLAYWRIGHT_CHROMIUM.builds['1254']?.files as Record<string, unknown>;
    const saved = files['linux-arm64'];
    delete files['linux-arm64'];
    try {
      expect(chromiumBuildFor('1.65.0', 'linux', 'arm64')).toMatchObject({ ok: false, reason: 'platform' });
      expect(chromiumBuildFor('1.65.0', 'linux', 'x64')).toMatchObject({ ok: true });
    } finally {
      files['linux-arm64'] = saved;
    }
  });

  it("keeps in step with the runner's own playwright-core revision", () => {
    const req = createRequire(import.meta.url);
    const browsers = JSON.parse(
      readFileSync(join(dirname(req.resolve('playwright-core/package.json')), 'browsers.json'), 'utf8'),
    ) as { browsers: Array<{ name: string; revision: string }> };
    const rev = browsers.browsers.find((b) => b.name === 'chromium-headless-shell')?.revision;
    expect(rev).toBeTruthy();
    expect(PLAYWRIGHT_CHROMIUM.builds[rev as string]).toBeTruthy();
    const v = runnerPlaywrightVersion();
    expect(v && revisionFor(v)).toBe(rev);
  });

  it('the install plan: one verified zip into the revision folder, with the marker', async () => {
    const plan = await playwrightChromiumUserInstall({
      params: { playwrightVersion: '1.65.0' },
      platform: 'linux',
      arch: 'x64',
      root: '/home/u/.local/share/guildwise/toolchains',
      fetchText: async () => '',
    });
    const dir = '/home/u/.local/share/guildwise/toolchains/playwright-browsers/chromium_headless_shell-1254';
    expect(plan?.archives).toEqual([
      {
        url: 'https://cdn.playwright.dev/builds/cft/158.0.8127.18/linux64/chrome-headless-shell-linux64.zip',
        checksum: { algo: 'sha256', hex: 'ab'.repeat(32) },
        format: 'zip',
        tool: 'playwright-chromium',
        version: '1254',
        into: { dir, mode: 'replace' },
        present: `${dir}/INSTALLATION_COMPLETE`,
        markers: ['INSTALLATION_COMPLETE', 'DEPENDENCIES_VALIDATED'],
      },
    ]);
  });

  it('an unknown version or a repository without a pin throws a clear message', async () => {
    const ctx = { platform: 'linux' as Platform, arch: 'x64', root: '/r', fetchText: async () => '' };
    await expect(
      playwrightChromiumUserInstall({ ...ctx, params: { playwrightVersion: '1.99.0' } }),
    ).rejects.toThrow(/Playwright 1\.99\.0/);
    await expect(
      playwrightChromiumUserInstall({ ...ctx, params: { playwrightPin: 'none' } }),
    ).rejects.toThrow(/no pinned Playwright version/);
  });

  it('the env names the shared cache only when it exists', () => {
    const root = tmp('aom-pw-root-');
    expect(playwrightBrowsersEnv(root)).toEqual({});
    mkdirSync(playwrightBrowsersPath(root), { recursive: true });
    expect(playwrightBrowsersEnv(root)).toEqual({
      PLAYWRIGHT_BROWSERS_PATH: join(root, 'playwright-browsers'),
    });
  });
});

/** Runs `fn` with linux-x64 unpinned (the tests run on linux x64), then restores the table. */
async function withLinuxX64Unpinned<T>(fn: () => Promise<T> | T): Promise<T> {
  const files = PLAYWRIGHT_CHROMIUM.builds['1254']?.files as Record<string, unknown>;
  const saved = files['linux-x64'];
  delete files['linux-x64'];
  try {
    return await fn();
  } finally {
    files['linux-x64'] = saved;
  }
}

describe('what a Chromium request means (platform, then version, then build)', () => {
  const ctx = { platform: 'linux' as Platform, arch: 'x64', root: '/r', fetchText: async () => '' };

  it('an unpinned platform is skipped, with or without a lockfile pin', async () => {
    await withLinuxX64Unpinned(() => {
      for (const p of [{ playwrightPin: 'none' as const }, { playwrightVersion: '1.65.0' }, {}])
        expect(chromiumRequestFor(p, 'linux', 'x64')).toMatchObject({ kind: 'skip' });
    });
  });

  it('a pinned platform with a lockfile version builds', () => {
    expect(chromiumRequestFor({ playwrightVersion: '1.65.0' }, 'linux', 'x64')).toMatchObject({
      kind: 'build',
      version: '1.65.0',
    });
  });

  it('a pinned platform with an E2E suite and no lockfile pin fails (the lockfile stays required)', () => {
    expect(chromiumRequestFor({ playwrightPin: 'none' }, 'linux', 'x64')).toMatchObject({
      kind: 'fail',
      message: expect.stringContaining('no pinned Playwright version'),
    });
  });

  it('an unknown version fails', () => {
    expect(chromiumRequestFor({ playwrightVersion: '1.99.0' }, 'linux', 'x64')).toMatchObject({
      kind: 'fail',
      message: expect.stringContaining('update the Guildwise app'),
    });
  });

  it('windows is skipped', () => {
    expect(chromiumRequestFor({ playwrightVersion: '1.65.0' }, 'win32', 'x64')).toMatchObject({
      kind: 'skip',
    });
  });

  it('the resolver returns null on an unpinned platform and still throws on a pinned one', async () => {
    await withLinuxX64Unpinned(async () => {
      expect(await playwrightChromiumUserInstall({ ...ctx, params: { playwrightPin: 'none' } })).toBeNull();
    });
    await expect(
      playwrightChromiumUserInstall({ ...ctx, params: { playwrightPin: 'none' } }),
    ).rejects.toThrow(/no pinned Playwright version/);
  });
});

describe('the system libraries message', () => {
  const apt = [{ id: 'apt' as const, cmd: 'apt-get', needsRoot: true, path: 'apt-get' }];

  it('apt on Ubuntu 24.04 names the t64 packages and the exact command', () => {
    const r = chromiumLibrariesReport(
      ['libnss3.so', 'libasound.so.2'],
      apt,
      'ID=ubuntu\nVERSION_ID="24.04"\n',
    );
    expect(r).toMatchObject({ tool: 'Chromium system libraries', status: 'needs_access' });
    expect(r.detail).toContain('libnss3.so, libasound.so.2');
    expect(r.fix).toContain('sudo apt-get install -y libnss3 libasound2t64');
    expect(r.fix).toContain('does not install system packages');
  });

  it('older Ubuntu and Debian 12 use the plain names; Debian 13 the t64 names', () => {
    expect(usesT64Names('ID=ubuntu\nVERSION_ID="22.04"\n')).toBe(false);
    expect(usesT64Names('ID=debian\nVERSION_ID="12"\n')).toBe(false);
    expect(usesT64Names('ID=debian\nVERSION_ID="13"\n')).toBe(true);
    expect(chromiumPackages(['libasound.so.2'], 'apt', 'ID=ubuntu\nVERSION_ID="22.04"\n').packages).toEqual([
      'libasound2',
    ]);
  });

  it('dnf names its own packages; an unknown soname is listed without a package', () => {
    const dnf = [{ id: 'dnf' as const, cmd: 'dnf', needsRoot: true, path: 'dnf' }];
    const r = chromiumLibrariesReport(['libnss3.so', 'libweird.so.9'], dnf, 'ID=fedora\nVERSION_ID=42\n');
    expect(r.fix).toContain('sudo dnf install -y nss');
    expect(r.detail).toContain('libweird.so.9');
  });

  it('no package manager: still one message, without a made-up command', () => {
    const r = chromiumLibrariesReport(['libnss3.so'], [], null);
    expect(r.fix).toContain('Ask the machine owner');
    expect(r.fix).not.toContain('sudo');
  });
});

// ---------------------------------------------------------------------------------------- ensure

const ok = (stdout = ''): ExecResult => ({ exitCode: 0, stdout, stderr: '' });
const fail = (stderr = 'not found', exitCode = 1): ExecResult => ({ exitCode, stdout: '', stderr });
const access: DevOpsAccess = { allowInstall: true, allowDocker: false, allowedPaths: [], sudo: true };

class Machine implements Executor {
  calls: string[] = [];
  /** Is the browser folder's marker there? Flipped by the installer stub. */
  installed = false;
  ldd = '';
  async run(cmd: string, args: string[], _opts?: ExecOptions): Promise<ExecResult> {
    const line = [cmd, ...args].join(' ');
    this.calls.push(line);
    if (cmd === '/usr/bin/test') return this.installed ? ok() : fail('', 1);
    if (cmd === '/usr/bin/ldd') return ok(this.ldd);
    if (args.length === 1 && args[0] === '--version' && cmd === 'apt-get') return ok('apt 2.7');
    return fail('', 127);
  }
}

class Installer implements UserInstaller {
  calls = 0;
  tools: string[] = [];
  result: UserInstallResult = { ok: true, detail: 'installed' };
  constructor(private readonly m: Machine) {}
  async install(
    toolId: string,
    resolver: UserInstallResolver,
    params: Params,
  ): Promise<UserInstallResult | null> {
    this.calls++;
    this.tools.push(toolId);
    // the real installer runs the resolver first: an unknown version or a missing pin ends the step with its message
    try {
      await resolver({
        params,
        platform: 'linux',
        arch: 'x64',
        root: toolchainsRoot(),
        fetchText: async () => '',
      });
    } catch (err) {
      return { ok: false, detail: err instanceof Error ? err.message : String(err) };
    }
    if (this.result.ok) this.m.installed = true;
    return this.result;
  }
}

function setup(files: Record<string, string>, over: Partial<EnvEnsurePayload> = {}) {
  const m = new Machine();
  const installer = new Installer(m);
  const repo = fixture(files);
  const deps = {
    exec: m,
    platform: 'linux' as Platform,
    userInstaller: installer,
    toolchainsRoot: toolchainsRoot(),
    findRepo: async () => ({ localPath: repo }),
    installDependencies: false,
    osRelease: () => 'ID=ubuntu\nVERSION_ID="24.04"\n',
  };
  const payload: EnvEnsurePayload = {
    requestId: '0190aaaa-0000-7000-8000-00000000ffff',
    projectId: '0190aaaa-0000-7000-8000-000000000001',
    repos: [
      {
        repoId: '0190aaaa-0000-7000-8000-0000000000a1',
        name: 'app',
        remoteUrlNormalized: 'github.com/acme/app',
      },
    ],
    access,
    ...over,
  };
  return { m, installer, deps, payload };
}

const E2E_REPO = { 'e2e/playwright.config.ts': '', 'pnpm-lock.yaml': PNPM_LOCK('1.65.0') };

describe('env.ensure with an E2E suite', () => {
  it('installs the pinned Chromium once and is ready; the second check downloads nothing', async () => {
    const { m, installer, deps, payload } = setup(E2E_REPO);
    const first = await ensureEnvironment(payload, deps);
    expect(first.state).toBe('ready');
    expect(first.stacks.map((s) => s.id)).toContain('playwright');
    expect(first.tools.find((t) => t.tool === 'Playwright Chromium')).toMatchObject({ status: 'installed' });
    expect(installer.calls).toBe(1);
    const second = await ensureEnvironment(payload, deps);
    expect(second.state).toBe('ready');
    expect(second.tools.find((t) => t.tool === 'Playwright Chromium')?.status).toBe('ok');
    expect(installer.calls).toBe(1);
    expect(
      m.calls.some((c) => c.startsWith('/usr/bin/test -f') && c.includes('chromium_headless_shell-1254')),
    ).toBe(true);
  });

  it('a checksum failure fails the step with the message and the environment is not ready', async () => {
    const { installer, deps, payload } = setup(E2E_REPO);
    installer.result = {
      ok: false,
      detail: 'checksum mismatch: refused (https://x: sha256 aa, expected bb)',
    };
    const r = await ensureEnvironment(payload, deps);
    expect(r.state).toBe('failed');
    expect(r.tools.find((t) => t.tool === 'Playwright Chromium')).toMatchObject({
      status: 'failed',
      detail: expect.stringContaining('checksum mismatch'),
    });
  });

  it('missing system libraries: exactly one item with the owner command, the environment stays ready', async () => {
    const { m, deps, payload } = setup(E2E_REPO);
    m.ldd = '\tlibnss3.so => not found\n\tlibasound.so.2 => not found\n\tlibc.so.6 => /lib/libc.so.6 (0x1)\n';
    m.calls.length = 0;
    const r = await ensureEnvironment(payload, deps);
    expect(r.state).toBe('ready');
    const libs = r.tools.filter((t) => t.tool === 'Chromium system libraries');
    expect(libs).toHaveLength(1);
    expect(libs[0]).toMatchObject({ status: 'needs_access' });
    expect(libs[0]?.fix).toContain('sudo apt-get install -y libnss3 libasound2t64');
    expect(r.summary).toContain('needs the owner');
    // checked again: still one message, not a pile
    const again = await ensureEnvironment(payload, deps);
    expect(again.tools.filter((t) => t.tool === 'Chromium system libraries')).toHaveLength(1);
  });

  it('all libraries present: no libraries item', async () => {
    const { m, deps, payload } = setup(E2E_REPO);
    m.ldd = '\tlibc.so.6 => /lib/libc.so.6 (0x1)\n';
    const r = await ensureEnvironment(payload, deps);
    expect(r.tools.some((t) => t.tool === 'Chromium system libraries')).toBe(false);
  });

  it('a new pinned version checks and installs the new revision folder', async () => {
    const { m, deps, payload } = setup({ ...E2E_REPO, 'pnpm-lock.yaml': PNPM_LOCK('1.99.0') });
    const r = await ensureEnvironment(payload, deps);
    expect(r.state).toBe('failed');
    expect(r.tools.find((t) => t.tool === 'Playwright Chromium')?.detail).toContain('Playwright 1.99.0');
    // an unknown version has no revision folder: nothing is installed
    expect(m.installed).toBe(false);
  });

  it('an E2E suite without a lockfile pin fails clearly (never latest)', async () => {
    const { installer, deps, payload } = setup({ 'e2e/playwright.config.ts': '' });
    const r = await ensureEnvironment(payload, deps);
    expect(r.tools.find((t) => t.tool === 'Playwright Chromium')?.detail).toContain(
      'no pinned Playwright version',
    );
    expect(r.state).toBe('failed');
    expect(installer.calls).toBe(0);
  });

  it('an E2E suite without a lockfile on an unpinned platform is skipped and the environment is ready', async () => {
    await withLinuxX64Unpinned(async () => {
      const { m, installer, deps, payload } = setup({ 'e2e/playwright.config.ts': '' });
      const r = await ensureEnvironment(payload, deps);
      expect(r.tools.find((t) => t.tool === 'Playwright Chromium')).toMatchObject({ status: 'skipped' });
      expect(r.state).toBe('ready');
      expect(installer.calls).toBe(0);
      expect(m.calls.some((c) => c.startsWith('/usr/bin/test'))).toBe(false);
    });
  });
});

describe('env.ensure without an E2E suite', () => {
  it('a project with no tester role and no E2E suite is not asked for Playwright', async () => {
    const { m, installer, deps, payload } = setup({ 'README.md': 'x' });
    const r = await ensureEnvironment(payload, deps);
    expect(r.tools.some((t) => /Playwright|Chromium/.test(t.tool))).toBe(false);
    expect(r.state).toBe('ready');
    expect(installer.calls).toBe(0);
    expect(m.calls.some((c) => c.startsWith('/usr/bin/test') || c.startsWith('/usr/bin/ldd'))).toBe(false);
  });

  it('a tester role alone installs the browser but never decides Ready', async () => {
    const { installer, deps, payload } = setup({ 'README.md': 'x' }, { testerRole: true });
    installer.result = { ok: false, detail: 'HTTP 503' };
    const r = await ensureEnvironment(payload, deps);
    expect(r.tools.find((t) => t.tool === 'Playwright Chromium')?.status).toBe('failed');
    expect(r.state).toBe('ready');
    expect(r.summary).toContain('needs the owner');
  });

  it('a tester role with an E2E suite: the browser is required (counts toward Ready)', async () => {
    const { installer, deps, payload } = setup(E2E_REPO, { testerRole: true });
    installer.result = { ok: false, detail: 'HTTP 503' };
    expect((await ensureEnvironment(payload, deps)).state).toBe('failed');
  });
});

describe('env.ensure completes an older browser folder', () => {
  /** A browser folder as runner 1.10.3 left it: complete, without DEPENDENCIES_VALIDATED. */
  function older() {
    const s = setup(E2E_REPO);
    const root = tmp('aom-pw-older-');
    const dir = join(playwrightBrowsersPath(root), 'chromium_headless_shell-1254');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'INSTALLATION_COMPLETE'), '');
    s.m.installed = true;
    return { ...s, deps: { ...s.deps, toolchainsRoot: root }, dir };
  }

  it('a ready browser gets the missing marker under the run (no install), and only once', async () => {
    const { installer, deps, payload, dir } = older();
    const r = await ensureEnvironment(payload, deps);
    expect(r.tools.find((t) => t.tool === 'Playwright Chromium')?.status).toBe('ok');
    expect(installer.calls).toBe(0);
    expect(existsSync(join(dir, 'DEPENDENCIES_VALIDATED'))).toBe(true);
    expect(r.logTail.join('\n')).toMatch(/completed the browser folder \(DEPENDENCIES_VALIDATED\)/);
    const again = await ensureEnvironment(payload, deps);
    expect(again.logTail.join('\n')).not.toMatch(/completed the browser folder/);
  });

  it('nothing is written while the tool folder is untrusted, or by a plan', async () => {
    const a = older();
    await ensureEnvironment(a.payload, { ...a.deps, allowInstalls: false });
    expect(existsSync(join(a.dir, 'DEPENDENCIES_VALIDATED'))).toBe(false);
    const b = older();
    await planEnvironment(b.payload, b.deps);
    expect(existsSync(join(b.dir, 'DEPENDENCIES_VALIDATED'))).toBe(false);
  });
});
