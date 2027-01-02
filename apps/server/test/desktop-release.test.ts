import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type DesktopFile, desktopTrustedComment } from '@aom/shared';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { clearDesktopReleaseCache, loadDesktopRelease } from '../src/installer/desktop-release.ts';
import { runnerUpdateSettings, setRunnerUpdatesPaused } from '../src/installer/release.ts';
import { createTestApp, type TestApp, uniqueEmail } from './helpers/app.ts';
import { closeAdminPool } from './helpers/db.ts';
import { minisign, TEST_PUBKEY } from './helpers/signed-release.ts';

/** The signed desktop release (`desktop-manifest.json` + minisig) and the unverified `latest.json` test build. */
let t: TestApp | undefined;
const dirs: string[] = [];
afterEach(async () => {
  await t?.close();
  t = undefined;
  clearDesktopReleaseCache();
});
afterAll(async () => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  await closeAdminPool();
});

const sha = (b: string) => createHash('sha256').update(b).digest('hex');
const VERSION = '2.0.0';

const FILES: Array<Omit<DesktopFile, 'size' | 'sha256'> & { body: string }> = [
  {
    name: 'Guildwise-Setup-2.0.0-x64.exe',
    os: 'windows',
    arch: 'x64',
    kind: 'nsis',
    role: 'both',
    signed: true,
    body: 'exe',
  },
  {
    name: 'Guildwise-2.0.0-universal.dmg',
    os: 'macos',
    arch: 'universal',
    kind: 'dmg',
    role: 'download',
    signed: true,
    body: 'dmg',
  },
  {
    name: 'Guildwise-2.0.0-universal-mac.zip',
    os: 'macos',
    arch: 'universal',
    kind: 'mac-zip',
    role: 'update',
    signed: true,
    body: 'zip',
  },
  {
    name: 'guildwise_2.0.0_amd64.deb',
    os: 'linux',
    arch: 'x64',
    kind: 'deb',
    role: 'both',
    signed: false,
    body: 'deb-x64',
  },
  {
    name: 'guildwise_2.0.0_arm64.deb',
    os: 'linux',
    arch: 'arm64',
    kind: 'deb',
    role: 'both',
    signed: false,
    body: 'deb-arm',
  },
  {
    name: 'guildwise-2.0.0.x86_64.rpm',
    os: 'linux',
    arch: 'x64',
    kind: 'rpm',
    role: 'both',
    signed: false,
    body: 'rpm-x64',
  },
];

function manifestFor(version = VERSION, windowsSigned = true) {
  return {
    product: 'guildwise-desktop',
    version,
    releasedAt: '2026-12-17T00:00:00.000Z',
    files: FILES.map(({ body, ...f }) => ({
      ...f,
      signed: f.os === 'windows' ? windowsSigned : f.signed,
      size: body.length,
      sha256: sha(body),
    })),
  };
}

function releaseDir(
  opts: {
    trusted?: string;
    key?: 'test' | 'other';
    legacy?: boolean;
    sig?: boolean;
    windowsSigned?: boolean;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'desktop-signed-'));
  dirs.push(dir);
  for (const f of FILES) writeFileSync(join(dir, f.name), f.body);
  const text = `${JSON.stringify(manifestFor(VERSION, opts.windowsSigned ?? true), null, 2)}\n`;
  writeFileSync(join(dir, 'desktop-manifest.json'), text);
  if (opts.sig !== false)
    writeFileSync(
      join(dir, 'desktop-manifest.json.minisig'),
      minisign(text, opts.key ?? 'test', opts.trusted ?? desktopTrustedComment(VERSION)),
    );
  if (opts.legacy)
    writeFileSync(
      join(dir, 'latest.json'),
      JSON.stringify({
        version: '9.9.9',
        files: { linux: { name: 'x.deb', size: 1, sha256: 'a'.repeat(64) } },
      }),
    );
  return dir;
}

const app = (dir: string) =>
  createTestApp({ env: { AOM_DESKTOP_RELEASE_DIR: dir, AOM_RUNNER_RELEASE_PUBKEY: TEST_PUBKEY } });

describe('the signed desktop release', () => {
  it('serves the per-system downloads from a verified manifest, with the Linux choices and the SHA-256', async () => {
    t = await app(releaseDir());
    const win = await t.req('GET', '/api/desktop/release/windows');
    expect(win.body).toMatchObject({
      available: true,
      version: VERSION,
      verified: true,
      fileName: 'Guildwise-Setup-2.0.0-x64.exe',
      sha256: sha('exe'),
      signed: true,
      autoUpdatePaused: false,
    });
    const mac = await t.req('GET', '/api/desktop/release/macos');
    expect(mac.body.fileName).toBe('Guildwise-2.0.0-universal.dmg');
    const linux = await t.req('GET', '/api/desktop/release/linux');
    expect(linux.body.fileName).toBe('guildwise_2.0.0_amd64.deb');
    expect(linux.body.choices).toEqual([
      { arch: 'x64', kind: 'deb', size: 7 },
      { arch: 'arm64', kind: 'deb', size: 7 },
      { arch: 'x64', kind: 'rpm', size: 7 },
    ]);
    const arm = await t.req('GET', '/api/desktop/release/linux?arch=arm64');
    expect(arm.body.fileName).toBe('guildwise_2.0.0_arm64.deb');
    const rpm = await t.req('GET', '/api/desktop/release/linux?pkg=rpm');
    expect(rpm.body.fileName).toBe('guildwise-2.0.0.x86_64.rpm');
    const none = await t.req('GET', '/api/desktop/release/linux?pkg=rpm&arch=arm64');
    expect(none.body.available).toBe(false);
  });

  it('says whether the offered Windows file is signed, from the signed manifest', async () => {
    t = await app(releaseDir({ windowsSigned: false }));
    const win = await t.req('GET', '/api/desktop/release/windows');
    expect(win.body).toMatchObject({
      available: true,
      verified: true,
      fileName: 'Guildwise-Setup-2.0.0-x64.exe',
      sha256: sha('exe'),
      signed: false,
    });
    expect((await t.req('GET', '/api/desktop/release/macos')).body.signed).toBe(true);
    expect((await t.req('GET', '/api/desktop/release/linux')).body.signed).toBe(false);
  });

  it('redirects the download to the signed bytes and serves the manifest, signature and SHA256SUMS', async () => {
    const dir = releaseDir();
    t = await app(dir);
    const dl = await t.req('GET', '/desktop/download/linux?pkg=rpm');
    expect(dl.status).toBe(302);
    expect(dl.headers.location).toBe('/api/desktop/releases/guildwise-2.0.0.x86_64.rpm');
    const file = await t.app.inject({ method: 'GET', url: dl.headers.location as string });
    expect(file.body).toBe('rpm-x64');

    const m = await t.app.inject({ method: 'GET', url: '/api/desktop/releases/desktop-manifest.json' });
    expect(m.statusCode).toBe(200);
    expect(JSON.parse(m.body).version).toBe(VERSION);
    expect(m.headers['x-desktop-updates-paused']).toBe('false');
    const sig = await t.app.inject({
      method: 'GET',
      url: '/api/desktop/releases/desktop-manifest.json.minisig',
    });
    expect(sig.body).toContain(`trusted comment: guildwise-desktop ${VERSION}`);
    const sums = await t.app.inject({ method: 'GET', url: '/api/desktop/releases/SHA256SUMS' });
    expect(sums.body).toContain(`${sha('deb-x64')}  guildwise_2.0.0_amd64.deb\n`);
    // a file on disk that the manifest does not list is not reachable
    writeFileSync(join(dir, 'other.bin'), 'x');
    expect((await t.app.inject({ method: 'GET', url: '/api/desktop/releases/other.bin' })).statusCode).toBe(
      404,
    );
  });

  it('answers paused on the manifest and the release while runner updates are paused', async () => {
    t = await app(releaseDir());
    const admin = await t.superAdminSession();
    await setRunnerUpdatesPaused(t.app.ctx, true, admin.id);
    const m = await t.app.inject({ method: 'GET', url: '/api/desktop/releases/desktop-manifest.json' });
    expect(m.headers['x-desktop-updates-paused']).toBe('true');
    expect((await t.req('GET', '/api/desktop/release/windows')).body.autoUpdatePaused).toBe(true);
  });

  it.each([
    ['a signature by another key', { key: 'other' as const }, 'bad_signature'],
    ['a runner trusted comment', { trusted: `guildwise-runner ${VERSION}` }, 'bad_signature'],
    ['no signature', { sig: false }, 'bad_signature'],
  ])('offers nothing for %s, even with a latest.json next to it', async (_n, opts, reason) => {
    const dir = releaseDir({ ...opts, legacy: true });
    t = await app(dir);
    expect((await t.req('GET', '/api/desktop/release/linux')).body.available).toBe(false);
    expect((await t.req('GET', '/desktop/download/linux')).status).toBe(404);
    expect(
      (await t.app.inject({ method: 'GET', url: '/api/desktop/releases/desktop-manifest.json' })).statusCode,
    ).toBe(404);
    expect((await runnerUpdateSettings(t.app.ctx)).desktop).toEqual({
      latestVersion: null,
      verified: false,
      reason,
    });
  });

  it('offers nothing when a listed file is changed or missing, also after a first good check', async () => {
    const dir = releaseDir();
    t = await app(dir);
    expect((await loadDesktopRelease(t.app.ctx.config)).ok).toBe(true);
    writeFileSync(join(dir, 'guildwise_2.0.0_amd64.deb'), 'deb-evl');
    expect(await loadDesktopRelease(t.app.ctx.config)).toEqual({ ok: false, reason: 'bad_file' });
    rmSync(join(dir, 'guildwise_2.0.0_amd64.deb'));
    expect(await loadDesktopRelease(t.app.ctx.config)).toEqual({ ok: false, reason: 'missing_file' });
  });

  it('reports the desktop version next to the runner release', async () => {
    t = await app(releaseDir());
    expect((await runnerUpdateSettings(t.app.ctx)).desktop).toEqual({
      latestVersion: VERSION,
      verified: true,
      reason: null,
    });
  });

  it('serves a hand-made latest.json as an unverified test build, for download only', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'desktop-legacy-'));
    dirs.push(dir);
    writeFileSync(join(dir, 'g.deb'), 'deb');
    writeFileSync(
      join(dir, 'latest.json'),
      JSON.stringify({
        version: '0.2.0',
        files: { linux: { name: 'g.deb', size: 3, sha256: 'a'.repeat(64) } },
      }),
    );
    t = await app(dir);
    const r = await t.req('GET', '/api/desktop/release/linux');
    // a hand-made test build has no signing record: it counts as unsigned
    expect(r.body).toMatchObject({
      available: true,
      version: '0.2.0',
      verified: false,
      sha256: null,
      signed: false,
    });
    expect((await t.app.inject({ method: 'GET', url: '/api/desktop/releases/g.deb' })).body).toBe('deb');
    for (const f of ['desktop-manifest.json', 'desktop-manifest.json.minisig', 'SHA256SUMS'])
      expect((await t.app.inject({ method: 'GET', url: `/api/desktop/releases/${f}` })).statusCode).toBe(404);
    expect((await runnerUpdateSettings(t.app.ctx)).desktop).toEqual({
      latestVersion: '0.2.0',
      verified: false,
      reason: null,
    });
  });

  it('a desktop link names the signed release', async () => {
    t = await app(releaseDir());
    const s = await t.userSession(uniqueEmail('dl'));
    const r = await t.req('POST', '/api/workstations/desktop-links', {
      cookie: s.cookie,
      body: { os: 'windows' },
    });
    expect(r.status).toBe(201);
    expect(r.body.release).toEqual({ version: VERSION, size: 3 });
  });
});
