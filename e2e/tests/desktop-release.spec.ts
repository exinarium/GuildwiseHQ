import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, join, normalize } from 'node:path';
import { Readable } from 'node:stream';
import { type APIRequestContext, type Browser, expect, type Page, request, test } from '@playwright/test';
import { Controller } from '../../apps/desktop/src/core/controller.ts';
import type { Command } from '../../apps/desktop/src/core/elevate.ts';
import { detectLinuxPackage, linuxApply } from '../../apps/desktop/src/core/update/apply.ts';
import { downloadUpdate, sha256OfFile } from '../../apps/desktop/src/core/update/download.ts';
import { gateInstall, type Run } from '../../apps/desktop/src/core/update/gate.ts';
import {
  readUpdateState,
  settleAfterStart,
  writeUpdateState,
} from '../../apps/desktop/src/core/update/state.ts';
import { Updater, type UpdateView } from '../../apps/desktop/src/core/update/updater.ts';
import { freeLoopbackPortSync } from '../../apps/server/test/helpers/run-database.ts';
import { minisign, TEST_PUBKEY } from '../../apps/server/test/helpers/signed-release.ts';
import {
  type DesktopFile,
  type DesktopReleaseManifest,
  desktopTrustedComment,
} from '../../packages/shared/src/index.ts';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { pool } from '../support/db.ts';
import { BASE_URL, DATABASE_URL, E2E_DIR, paths, ROOT, SMTP_URL } from '../support/env.ts';
import { seedE2eAccounts } from '../support/seed.ts';
import { freshTotp } from '../support/totp.ts';

// Signed desktop releases and the app's own update (A4c). A second server on the suite's database offers a desktop
// release signed with the test-only minisign key of apps/runner/test/fixtures (no release trusts it) and trusts that key;
// the suite's own server keeps the unsigned test build (latest.json). The app's updater is its real core (signed
// manifest, streamed download with sha256, the gate with the real dpkg-deb on real .deb files, the gate again before
// install) wired as apps/desktop/src/main/updates.ts wires it on Linux; only the install itself (pkexec + dpkg) is not
// run, because a test may not ask for administrator rights. Tampered or unsigned updates come from a stand-in server.
test.describe.configure({ mode: 'serial' });

const USER = {
  email: 'desktop-release@e2e.test',
  name: 'E2E Desktop Release',
  password: 'desktop-release-password-12345',
};
const SA = {
  email: 'desktop-release-sa@e2e.test',
  name: 'E2E Desktop Release SA',
  password: 'desktop-release-sa-password-12345',
};
const WORK = join(E2E_DIR, 'desktop-release-signed');
const RELEASE = join(WORK, 'release');
const RENDERER = join(ROOT, 'apps/desktop/dist/renderer');
const VERSION = '0.3.0';
const RUNNING = '0.2.0';

const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');

let server2: ChildProcess;
let ORIGIN = '';
let api: APIRequestContext;
let sa: APIRequestContext;
let manifest: DesktopReleaseManifest;
let manifestText = '';
const bytes = new Map<string, Buffer>();

// ------------------------------------------------------------------------------------------ release files

/** A real Debian package, built with dpkg-deb (the gate reads its name with `dpkg-deb -f <file> Package`). */
function buildDeb(out: string, pkg: string, arch: 'amd64' | 'arm64', version = VERSION): Buffer {
  const root = join(WORK, `deb-${pkg}-${arch}-${version}`);
  rmSync(root, { recursive: true, force: true });
  mkdirSync(join(root, 'DEBIAN'), { recursive: true });
  mkdirSync(join(root, 'opt/Guildwise'), { recursive: true });
  writeFileSync(
    join(root, 'DEBIAN/control'),
    `Package: ${pkg}\nVersion: ${version}\nArchitecture: ${arch}\nMaintainer: Guildwise <apps@guildwise.test>\nDescription: Guildwise test package\n`,
  );
  writeFileSync(join(root, 'opt/Guildwise/guildwise'), `#!/bin/sh\necho ${version}\n`);
  const r = spawnSync('dpkg-deb', ['--build', '--root-owner-group', root, out], { encoding: 'utf8' });
  expect(r.status, r.stderr).toBe(0);
  return readFileSync(out);
}

function fileEntry(name: string, body: Buffer, over: Partial<DesktopFile>): DesktopFile {
  return {
    name,
    os: 'linux',
    arch: 'x64',
    kind: 'deb',
    role: 'both',
    size: body.length,
    sha256: sha(body),
    signed: false,
    ...over,
  } as DesktopFile;
}

function signedRelease(dir: string, version: string, debPkg = 'guildwise'): DesktopReleaseManifest {
  mkdirSync(dir, { recursive: true });
  const put = (name: string, body: Buffer) => {
    writeFileSync(join(dir, name), body);
    bytes.set(name, body);
    return body;
  };
  const files: DesktopFile[] = [];
  const win = put(`Guildwise-Setup-${version}-x64.exe`, Buffer.from(`MZ windows installer ${version}\n`));
  files.push(fileEntry(`Guildwise-Setup-${version}-x64.exe`, win, { os: 'windows', kind: 'nsis' }));
  const dmg = put(`Guildwise-${version}-universal.dmg`, Buffer.from(`dmg ${version}\n`));
  files.push(
    fileEntry(`Guildwise-${version}-universal.dmg`, dmg, {
      os: 'macos',
      arch: 'universal',
      kind: 'dmg',
      role: 'download',
    }),
  );
  const zip = put(`Guildwise-${version}-universal-mac.zip`, Buffer.from(`zip ${version}\n`));
  files.push(
    fileEntry(`Guildwise-${version}-universal-mac.zip`, zip, {
      os: 'macos',
      arch: 'universal',
      kind: 'mac-zip',
      role: 'update',
    }),
  );
  for (const [arch, debArch] of [
    ['x64', 'amd64'],
    ['arm64', 'arm64'],
  ] as const) {
    const name = `guildwise_${version}_${debArch}.deb`;
    const deb = put(name, buildDeb(join(dir, name), debPkg, debArch, version));
    files.push(fileEntry(name, deb, { arch, kind: 'deb' }));
  }
  for (const [arch, rpmArch] of [
    ['x64', 'x86_64'],
    ['arm64', 'aarch64'],
  ] as const) {
    const name = `guildwise-${version}.${rpmArch}.rpm`;
    const rpm = put(name, Buffer.from(`rpm ${rpmArch} ${version}\n`));
    files.push(fileEntry(name, rpm, { arch, kind: 'rpm' }));
  }
  return {
    product: 'guildwise-desktop',
    version,
    releasedAt: '2026-12-17T10:00:00.000Z',
    files,
  };
}

const writeManifest = (dir: string, m: DesktopReleaseManifest, key: 'test' | 'other' = 'test') => {
  const text = `${JSON.stringify(m, null, 2)}\n`;
  writeFileSync(join(dir, 'desktop-manifest.json'), text);
  writeFileSync(
    join(dir, 'desktop-manifest.json.minisig'),
    minisign(text, key, desktopTrustedComment(m.version)),
  );
  return text;
};

// ------------------------------------------------------------------------------------------ the app's updater

const run: Run = async (cmd: Command) => {
  const r = spawnSync(cmd.file, cmd.args, { encoding: 'utf8' });
  return { code: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
};

/** The updater as apps/desktop/src/main/updates.ts builds it on Linux (an app installed by its .deb). */
function makeUpdater(
  server: string,
  userData: string,
  current = RUNNING,
  detectPackage: () => Promise<'deb' | 'rpm' | null> = async () => 'deb',
): Updater {
  const updatesDir = join(userData, 'updates');
  mkdirSync(userData, { recursive: true });
  return new Updater({
    server: () => server,
    pubkey: TEST_PUBKEY,
    current,
    os: 'linux',
    arch: 'x64',
    detectPackage,
    fetch: (url) => fetch(url, { redirect: 'error' }),
    download: (url, file, version) =>
      downloadUpdate(url, file, updatesDir, version, async (u) => {
        const r = await fetch(u, { redirect: 'error' });
        return { status: r.status, chunks: r.body ? Readable.fromWeb(r.body as never) : Readable.from([]) };
      }),
    gate: async (path, file) => {
      const r = await gateInstall({
        os: 'linux',
        path,
        expected: file,
        running: process.execPath,
        sha256: sha256OfFile,
        run,
      });
      return r.ok ? { ok: true, install: path } : r;
    },
    remove: (p) => rm(p),
    load: () => readUpdateState(userData),
    save: (s) => writeUpdateState(userData, s),
    now: () => new Date(),
  });
}
const rm = async (p: string) => rmSync(p, { force: true });

/** Every file under the updates folder of an app (what it downloaded and kept). */
function keptFiles(userData: string): string[] {
  const dir = join(userData, 'updates');
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name).slice(dir.length + 1));
}

// ------------------------------------------------------------------------------------------ the stand-in server

/** Answers /api/desktop/releases/<file> from a map; anything else 404. */
let evilFiles = new Map<string, Buffer>();
let evil: Server;
let EVIL = '';

// ------------------------------------------------------------------------------------------ the app window

let rendererServer: Server;
let windowPage: Page;
let current: { updater: Updater; version: string; installed: string[]; userData: string };

async function openWindow(browser: Browser): Promise<Page> {
  const controller = new Controller({
    os: 'linux',
    adminTool: '/usr/local/lib/guildwise/guildwise-admin',
    elevate: async () => {
      throw new Error('no system prompt in this spec');
    },
    readService: async () => ({ state: 'not-installed' }),
    api: () => null,
    prepareInstall: async () => {
      throw new Error('no install in this spec');
    },
    readProgress: async () => '',
  } as unknown as ConstructorParameters<typeof Controller>[0]);
  await controller.refresh();
  const page = await (await browser.newContext({ viewport: { width: 460, height: 900 } })).newPage();
  await page.exposeFunction('__gwCall', async (name: string, a?: string) => {
    if (name === 'getState')
      return { state: controller.get(), os: 'linux', defaultServer: ORIGIN, version: current.version };
    if (name === 'update') {
      if (a === 'view') return current.updater.current;
      if (a === 'check') return current.updater.check();
      if (a === 'restart') {
        // applyNow on Linux: check once more, the gate again on the file at rest, then the root install command
        const v = await current.updater.check();
        if (v.state !== 'ready') return current.updater.current;
        const ready = await current.updater.prepareApply();
        if (!ready.ok) return current.updater.current;
        const plan = linuxApply(current.updater.linuxPackage ?? 'deb', ready.install, ready.sha256);
        current.installed.push([plan.command.file, ...plan.command.args].join(' '));
        await writeUpdateState(current.userData, {
          ...(await readUpdateState(current.userData)),
          applying: { from: current.version, to: ready.version },
        });
        return current.updater.current;
      }
    }
    return undefined;
  });
  await page.addInitScript(() => {
    const updates: Array<(v: unknown) => void> = [];
    const call = (window as unknown as { __gwCall: (...a: unknown[]) => Promise<unknown> }).__gwCall;
    Object.assign(window, {
      __gwUpdate: (v: unknown) => {
        for (const fn of updates) fn(v);
      },
      guildwise: {
        getState: () => call('getState'),
        subscribe: () => () => undefined,
        fix: async () => undefined,
        runner: async () => undefined,
        install: async () => undefined,
        pair: async () => undefined,
        refresh: async () => undefined,
        link: async () => undefined,
        update: (action: string) => call('update', action),
        onUpdate: (fn: (v: unknown) => void) => {
          updates.push(fn);
          return () => undefined;
        },
      },
    });
  });
  await page.goto(`http://127.0.0.1:${(rendererServer.address() as AddressInfo).port}/index.html`);
  return page;
}

/** Points the window at an updater (a fresh app start): its changes are pushed to the page. */
async function useApp(next: typeof current): Promise<void> {
  current = next;
  next.updater.onChange((v: UpdateView) => {
    if (current !== next) return;
    void windowPage
      .evaluate((view) => (window as unknown as { __gwUpdate(v: unknown): void }).__gwUpdate(view), v)
      .catch(() => undefined);
  });
  await windowPage.reload();
}

const newApp = (name: string, server: string, version = RUNNING) => {
  const userData = join(WORK, `app-${name}`);
  rmSync(userData, { recursive: true, force: true });
  return { updater: makeUpdater(server, userData, version), version, installed: [] as string[], userData };
};

// ------------------------------------------------------------------------------------------ setup

test.beforeAll(async ({ browser }) => {
  test.skip(
    !existsSync(join(RENDERER, 'index.html')),
    'apps/desktop is not built (pnpm -C apps/desktop build)',
  );
  rmSync(WORK, { recursive: true, force: true });
  mkdirSync(RELEASE, { recursive: true });
  manifest = signedRelease(RELEASE, VERSION);
  manifestText = writeManifest(RELEASE, manifest);

  // the second server: same database, this signed release, the test key trusted for releases
  const port = freeLoopbackPortSync();
  ORIGIN = `http://localhost:${port}`;
  const log = openSync(join(E2E_DIR, 'server-desktop-release.log'), 'a');
  server2 = spawn('node', [paths.server], {
    env: {
      ...process.env,
      DATABASE_URL,
      AOM_PORT: String(port),
      AOM_HOST: '127.0.0.1',
      AOM_PUBLIC_ORIGIN: ORIGIN,
      AOM_SMTP_URL: SMTP_URL,
      AOM_SERVE_WEB: 'true',
      AOM_WEB_DIST: paths.webDist,
      AOM_RATE_LIMIT: 'false',
      AOM_MIGRATE_ON_BOOT: 'false',
      AOM_DATA_MIGRATIONS: 'false',
      AOM_HYGIENE_SCHEDULE: 'false',
      AOM_BLOG_DIGEST: 'false',
      AOM_WEEKLY_BRIEFING: 'false',
      AOM_NO_LEAN_TEAM: 'true',
      AOM_TOUR_AUTOSTART: 'false',
      AOM_STEP_UP_WINDOW_SEC: '86400',
      AOM_SUPER_ADMIN_IDLE_SEC: '86400',
      AOM_DESKTOP_RELEASE_DIR: RELEASE,
      AOM_RUNNER_RELEASE_PUBKEY: TEST_PUBKEY,
      LOG_LEVEL: 'warn',
    },
    stdio: ['ignore', log, log],
  });
  closeSync(log);
  await expect
    .poll(async () => (await fetch(`${ORIGIN}/api/health`).catch(() => null))?.ok ?? false, {
      timeout: 30_000,
    })
    .toBe(true);

  await inviteAndAccept(undefined as unknown as APIRequestContext, USER);
  api = await apiAs(USER.email, USER.password);
  await seedE2eAccounts([{ ...SA, role: 'platform' }], { appDir: join(ROOT, 'apps') });
  // the platform administrator signs in (two-factor login set up at the first sign-in) on the suite's server, whose test
  // clock the codes follow; the session lives in the shared database, so it is valid on the second server too
  const ctx = await browser.newContext({ baseURL: BASE_URL });
  const p = await ctx.newPage();
  await p.goto('/login');
  await p.getByLabel('Email').fill(SA.email);
  await p.getByLabel('Password').fill(SA.password);
  await p.getByRole('button', { name: 'Sign in', exact: true }).click();
  await p.getByLabel('Your password').fill(SA.password);
  await p.getByRole('button', { name: 'Continue' }).click();
  const secret = (await p.locator('code').first().innerText()).trim();
  await p.getByTestId('totp-code').fill(await freshTotp(secret));
  await p.getByRole('button', { name: 'Turn on two-factor login' }).click();
  await p.getByLabel('I saved my recovery codes somewhere safe').check();
  await p.getByRole('button', { name: 'Done' }).click();
  await expect(p).toHaveURL(/\/platform/);
  sa = ctx.request;

  // the stand-in server for tampered and unsigned updates
  evil = createServer((req, res) => {
    const m = /^\/api\/desktop\/releases\/([^/?]+)/.exec(req.url ?? '');
    const body = m ? evilFiles.get(decodeURIComponent(m[1] as string)) : undefined;
    if (!body) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(body);
  });
  await new Promise<void>((r) => evil.listen(0, '127.0.0.1', r));
  EVIL = `http://127.0.0.1:${(evil.address() as AddressInfo).port}`;

  // the app's window: its built renderer over http
  rendererServer = createServer((req, res) => {
    const file = normalize(join(RENDERER, (req.url ?? '/').split('?')[0] ?? '/'));
    if (!file.startsWith(RENDERER) || !existsSync(file)) {
      res.writeHead(404).end();
      return;
    }
    const type =
      { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }[extname(file)] ??
      'application/octet-stream';
    res.writeHead(200, { 'content-type': type }).end(readFileSync(file));
  });
  await new Promise<void>((r) => rendererServer.listen(0, '127.0.0.1', r));
  current = newApp('first', ORIGIN);
  windowPage = await openWindow(browser);
  await useApp(current);
});

test.afterAll(async () => {
  // runner and app updates stay as the rest of the suite expects them
  await sa?.put(`${ORIGIN}/api/platform/runner-updates`, {
    data: { paused: false },
    headers: { Origin: ORIGIN },
  });
  server2?.kill('SIGTERM');
  evil?.closeAllConnections();
  rendererServer?.closeAllConnections();
  await new Promise((r) => (evil ? evil.close(r) : r(undefined)));
  await new Promise((r) => (rendererServer ? rendererServer.close(r) : r(undefined)));
  await pool.end();
  rmSync(WORK, { recursive: true, force: true });
});

// ------------------------------------------------------------------------------------------ server

test('the server offers the signed release per system: version, verified, SHA-256 and the Linux choices', async () => {
  const get = async (path: string) => {
    const r = await fetch(`${ORIGIN}${path}`);
    expect(r.status, path).toBe(200);
    return (await r.json()) as Record<string, unknown>;
  };
  const byName = (n: string) => manifest.files.find((f) => f.name === n) as DesktopFile;

  const linux = await get('/api/desktop/release/linux');
  expect(linux).toMatchObject({
    available: true,
    version: VERSION,
    verified: true,
    fileName: `guildwise_${VERSION}_amd64.deb`,
    sha256: byName(`guildwise_${VERSION}_amd64.deb`).sha256,
    autoUpdatePaused: false,
  });
  expect((linux.choices as unknown[]).length).toBe(4);
  expect(linux.choices).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ arch: 'x64', kind: 'deb' }),
      expect.objectContaining({ arch: 'arm64', kind: 'deb' }),
      expect.objectContaining({ arch: 'x64', kind: 'rpm' }),
      expect.objectContaining({ arch: 'arm64', kind: 'rpm' }),
    ]),
  );
  expect(await get('/api/desktop/release/linux?pkg=rpm&arch=arm64')).toMatchObject({
    fileName: `guildwise-${VERSION}.aarch64.rpm`,
    sha256: byName(`guildwise-${VERSION}.aarch64.rpm`).sha256,
  });
  expect(await get('/api/desktop/release/windows')).toMatchObject({
    available: true,
    verified: true,
    fileName: `Guildwise-Setup-${VERSION}-x64.exe`,
    signed: false,
  });
  // macOS downloads the dmg; the zip is the update payload only
  expect(await get('/api/desktop/release/macos')).toMatchObject({
    fileName: `Guildwise-${VERSION}-universal.dmg`,
  });

  // the unsigned test build of the suite's own server stays a download only: not verified, no checksum
  const legacy = (await (await fetch(`${BASE_URL}/api/desktop/release/linux`)).json()) as Record<
    string,
    unknown
  >;
  expect(legacy).toMatchObject({ available: true, verified: false, sha256: null, signed: false });
  // ... and never an update feed: no signed manifest there
  expect((await fetch(`${BASE_URL}/api/desktop/releases/desktop-manifest.json`)).status).toBe(404);
});

test('served bytes are the signed bytes: manifest, signature and SHA256SUMS; sha256sum -c passes on the downloads', async () => {
  const m = await fetch(`${ORIGIN}/api/desktop/releases/desktop-manifest.json`);
  expect(m.status).toBe(200);
  expect(m.headers.get('x-desktop-updates-paused')).toBe('false');
  expect(await m.text()).toBe(manifestText);
  const sig = await (await fetch(`${ORIGIN}/api/desktop/releases/desktop-manifest.json.minisig`)).text();
  expect(sig).toContain(`trusted comment: guildwise-desktop ${VERSION}`);
  const sums = await (await fetch(`${ORIGIN}/api/desktop/releases/SHA256SUMS`)).text();

  const check = join(WORK, 'check');
  mkdirSync(check, { recursive: true });
  for (const f of manifest.files) {
    const r = await fetch(`${ORIGIN}/api/desktop/releases/${f.name}`);
    expect(r.status, f.name).toBe(200);
    writeFileSync(join(check, f.name), Buffer.from(await r.arrayBuffer()));
  }
  writeFileSync(join(check, 'SHA256SUMS'), sums);
  const c = spawnSync('sha256sum', ['-c', 'SHA256SUMS'], { cwd: check, encoding: 'utf8' });
  expect(c.status, c.stdout + c.stderr).toBe(0);
  expect(c.stdout.trim().split('\n')).toHaveLength(manifest.files.length);
  expect(c.stdout).not.toContain('FAILED');

  // only names the manifest lists are reachable
  expect((await fetch(`${ORIGIN}/api/desktop/releases/latest.json`)).status).toBe(404);
  expect((await fetch(`${ORIGIN}/api/desktop/releases/..%2Fdesktop-manifest.json`)).status).toBe(404);
});

test('the platform administrator sees the desktop app version next to the runner release settings', async () => {
  const r = await sa.get(`${ORIGIN}/api/platform/runner-updates`);
  expect(r.status(), await r.text()).toBe(200);
  expect((await r.json()).desktop).toEqual({ latestVersion: VERSION, verified: true, reason: null });
});

// ------------------------------------------------------------------------------------------ web page

test('Add workstation: signed line, SHA-256, .deb/.rpm and x64/Arm; the download carries the token and the pick', async ({
  browser,
}) => {
  const page = await (
    await browser.newContext({ baseURL: ORIGIN, storageState: await api.storageState() })
  ).newPage();
  // same database: the session of the suite's server is valid here too (cookies do not depend on the port)
  await page.goto('/workstations');
  await page.getByTestId('add-workstation-empty').click();
  const section = page.getByTestId('desktop-download');
  await expect(section).toContainText('Guildwise for Linux');
  await expect(section).toContainText('signed by Guildwise');
  await expect(section).not.toContainText('a test build that is not signed');
  const deb = manifest.files.find((f) => f.name === `guildwise_${VERSION}_amd64.deb`) as DesktopFile;
  await expect(page.getByTestId('desktop-sha256')).toContainText(`SHA-256: ${deb.sha256.slice(0, 16)}`);
  const choice = page.getByTestId('desktop-linux-choice');
  for (const label of ['.deb (Ubuntu, Debian)', '.rpm (Fedora)', 'x64', 'Arm'])
    await expect(choice.getByLabel(label, { exact: true })).toBeVisible();
  await choice.getByLabel('.rpm (Fedora)', { exact: true }).check();
  await choice.getByLabel('Arm', { exact: true }).check();
  const rpm = manifest.files.find((f) => f.name === `guildwise-${VERSION}.aarch64.rpm`) as DesktopFile;
  await expect(page.getByTestId('desktop-sha256')).toContainText(rpm.sha256.slice(0, 16));

  const asked: string[] = [];
  page.on('request', (r) => {
    if (r.url().includes('/desktop/download/')) asked.push(r.url());
  });
  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download and open' }).click();
  const download = await downloadPromise;
  // the link the page opens carries the token and the pick; the file itself comes from the release files
  expect(new URL(download.url()).pathname).toBe(`/api/desktop/releases/guildwise-${VERSION}.aarch64.rpm`);
  await expect.poll(() => asked.length).toBeGreaterThan(0);
  const url = new URL(asked[0] as string);
  expect(url.pathname).toBe('/desktop/download/linux');
  expect(url.searchParams.get('token')).toMatch(/^gwpl_/);
  expect(url.searchParams.get('pkg')).toBe('rpm');
  expect(url.searchParams.get('arch')).toBe('arm64');
  expect(download.suggestedFilename()).toBe(rpm.name);
  const saved = join(WORK, 'downloaded.rpm');
  await download.saveAs(saved);
  expect(sha(readFileSync(saved))).toBe(rpm.sha256);
  await expect(page.getByTestId('desktop-waiting')).toBeVisible();
  // the token is never on the page
  expect(await page.content()).not.toContain('gwpl_');

  // the suite's server (unsigned test build) says so honestly, without a checksum
  const legacy = await (await browser.newContext({ storageState: await api.storageState() })).newPage();
  await legacy.goto(`${BASE_URL}/workstations`);
  await legacy.getByTestId('add-workstation-empty').click();
  await expect(legacy.getByTestId('desktop-download')).toContainText('a test build that is not signed');
  await expect(legacy.getByTestId('desktop-sha256')).toHaveCount(0);
});

// ------------------------------------------------------------------------------------------ the app updates itself

test('an installed app finds the newer version, downloads and checks it, shows "An update is ready." and installs it', async () => {
  await expect(windowPage.locator('.about')).toHaveText(`Guildwise app ${RUNNING}, updates itself`);
  const v = await current.updater.check();
  expect(v).toEqual({ state: 'ready', version: VERSION });
  const banner = windowPage.locator('.update-ready');
  await expect(banner).toContainText('An update is ready.');
  await expect(banner).toContainText('Installing it asks for your password once.');
  // the downloaded file is the signed one, and the state remembers it across restarts
  const state = await readUpdateState(current.userData);
  expect(state.ready).toMatchObject({ version: VERSION, kind: 'deb' });
  expect(sha(readFileSync(state.ready?.path as string))).toBe(
    manifest.files.find((f) => f.name === `guildwise_${VERSION}_amd64.deb`)?.sha256,
  );
  expect(keptFiles(current.userData)).toEqual([join(VERSION, `guildwise_${VERSION}_amd64.deb`)]);

  // a restart of the app restores "ready" from disk
  await useApp({ ...current, updater: makeUpdater(ORIGIN, current.userData) });
  await current.updater.restore();
  await expect(windowPage.locator('.update-ready')).toContainText('An update is ready.');

  // Install now: the gate runs again on the file at rest, then the root install of exactly that file and sha256
  await windowPage.getByRole('button', { name: 'Install now' }).click();
  await expect.poll(() => current.installed.length).toBe(1);
  expect(current.installed[0]).toContain(state.ready?.path as string);
  expect(current.installed[0]).toContain(state.ready?.sha256 as string);
  // root copies it, checks the sha256 and the package name on its copy, then installs (the app runs this behind pkexec)
  expect(current.installed[0]).toMatch(/^\/bin\/sh -c /);
  expect(current.installed[0]).toContain('sha256sum -c');
  expect(current.installed[0]).toContain('dpkg-deb -f "$f" Package)" = guildwise ] || exit 4');
  expect(current.installed[0]).toMatch(/ deb$/);

  // the new version starts: the window says when it was applied, and there is nothing newer
  const settled = settleAfterStart(await readUpdateState(current.userData), VERSION, new Date());
  expect(settled.appliedAt?.version).toBe(VERSION);
  await writeUpdateState(current.userData, settled);
  await useApp({ ...current, version: VERSION, updater: makeUpdater(ORIGIN, current.userData, VERSION) });
  await current.updater.restore();
  await expect(windowPage.locator('.about')).toHaveText(`Guildwise app ${VERSION}, updates itself`);
  await expect(windowPage.locator('.update-applied')).toContainText(`Updated to ${VERSION} on `);
  expect(await current.updater.check()).toMatchObject({ state: 'idle', paused: false });
});

test('a ready update whose file changed at rest is refused at install: deleted, nothing installed, the old version stays', async () => {
  await useApp(newApp('changed', ORIGIN));
  expect(await current.updater.check()).toEqual({ state: 'ready', version: VERSION });
  const path = (await readUpdateState(current.userData)).ready?.path as string;
  writeFileSync(path, Buffer.concat([readFileSync(path), Buffer.from('x')]));
  await windowPage.getByRole('button', { name: 'Install now' }).click();
  const refused = windowPage.locator('.update-refused');
  await expect(refused).toContainText('An update was refused.');
  await expect(refused).toContainText(`the app keeps running version ${RUNNING}`);
  expect(current.installed).toEqual([]);
  expect(existsSync(path)).toBe(false);
  expect((await readUpdateState(current.userData)).ready).toBeNull();
});

test('an update with a wrong or missing signature, a wrong file or another package is refused; the old version stays', async () => {
  const dir = join(WORK, 'evil');
  const NEXT = '0.4.0';
  const good = signedRelease(dir, NEXT);
  const text = `${JSON.stringify(good, null, 2)}\n`;
  const serve = (files: Record<string, string | Buffer>) => {
    evilFiles = new Map(Object.entries(files).map(([k, v]) => [k, Buffer.from(v)]));
  };
  const debName = `guildwise_${NEXT}_amd64.deb`;
  const deb = readFileSync(join(dir, debName));
  const cases: Array<{
    name: string;
    files: Record<string, string | Buffer>;
    reason: string;
    version: string;
  }> = [
    {
      name: 'signed with another key',
      files: {
        'desktop-manifest.json': text,
        'desktop-manifest.json.minisig': minisign(text, 'other', desktopTrustedComment(NEXT)),
        [debName]: deb,
      },
      reason: 'bad_signature',
      version: '',
    },
    {
      name: 'no signature',
      files: { 'desktop-manifest.json': text, [debName]: deb },
      reason: 'missing_signature',
      version: '',
    },
    {
      name: 'a runner signature (another trusted comment)',
      files: {
        'desktop-manifest.json': text,
        'desktop-manifest.json.minisig': minisign(text, 'test', `guildwise-runner ${NEXT}`),
        [debName]: deb,
      },
      reason: 'bad_signature',
      version: '',
    },
    {
      name: 'a manifest changed after signing',
      files: {
        'desktop-manifest.json': text.replace(NEXT, '0.4.1').replace(NEXT, '0.4.1'),
        'desktop-manifest.json.minisig': minisign(text, 'test', desktopTrustedComment(NEXT)),
        [debName]: deb,
      },
      reason: 'bad_signature',
      version: '',
    },
    {
      name: 'the file is not the signed one',
      files: {
        'desktop-manifest.json': text,
        'desktop-manifest.json.minisig': minisign(text, 'test', desktopTrustedComment(NEXT)),
        [debName]: Buffer.concat([deb.subarray(0, deb.length - 1), Buffer.from('!')]),
      },
      reason: 'sha256',
      version: NEXT,
    },
  ];
  for (const c of cases) {
    serve(c.files);
    await useApp(newApp(`evil-${cases.indexOf(c)}`, EVIL));
    const v = await current.updater.check();
    expect(v, c.name).toEqual({ state: 'refused', version: c.version, reason: c.reason });
    await expect(windowPage.locator('.update-refused'), c.name).toContainText(
      `Its signature did not match, so the app keeps running version ${RUNNING}.`,
    );
    await expect(windowPage.locator('.update-ready')).toHaveCount(0);
    expect(keptFiles(current.userData), c.name).toEqual([]);
    expect((await readUpdateState(current.userData)).ready, c.name).toBeNull();
  }

  // a correctly signed manifest whose .deb is another package: the gate (dpkg-deb) refuses it and deletes the file
  const other = signedRelease(join(WORK, 'evil-pkg'), NEXT, 'guildwise-helper');
  const otherText = `${JSON.stringify(other, null, 2)}\n`;
  serve({
    'desktop-manifest.json': otherText,
    'desktop-manifest.json.minisig': minisign(otherText, 'test', desktopTrustedComment(NEXT)),
    [debName]: readFileSync(join(WORK, 'evil-pkg', debName)),
  });
  await useApp(newApp('evil-package', EVIL));
  expect(await current.updater.check()).toEqual({ state: 'refused', version: NEXT, reason: 'package' });
  await expect(windowPage.locator('.update-refused')).toContainText('An update was refused.');
  expect(keptFiles(current.userData)).toEqual([]);
  // refused once, not downloaded again while the manifest names the same file
  evilFiles.delete(debName);
  expect(await current.updater.check()).toEqual({ state: 'refused', version: NEXT, reason: 'package' });

  // the suite's server with only the unsigned test build is no update feed: the app stays idle on its version
  await useApp(newApp('legacy', BASE_URL));
  expect(await current.updater.check()).toEqual({ state: 'idle', paused: false });
  expect(keptFiles(current.userData)).toEqual([]);
});

test('an app not installed by its package does not update itself', async () => {
  // the real detection (dpkg-query / rpm -q guildwise): nothing is installed on this machine
  const userData = join(WORK, 'app-unmanaged');
  const u = makeUpdater(ORIGIN, userData, RUNNING, () => detectLinuxPackage(run));
  expect(await u.check()).toEqual({ state: 'unmanaged' });
  expect(keptFiles(userData)).toEqual([]);
});

test('the platform pause covers the app; a tampered or re-signed release on the server is not offered at all', async () => {
  // pause: the server says so and the app does not download
  const put = (paused: boolean) =>
    sa.put(`${ORIGIN}/api/platform/runner-updates`, { data: { paused }, headers: { Origin: ORIGIN } });
  expect((await put(true)).status()).toBe(200);
  const m = await fetch(`${ORIGIN}/api/desktop/releases/desktop-manifest.json`);
  expect(m.headers.get('x-desktop-updates-paused')).toBe('true');
  expect(
    ((await (await fetch(`${ORIGIN}/api/desktop/release/linux`)).json()) as { autoUpdatePaused: boolean })
      .autoUpdatePaused,
  ).toBe(true);
  await useApp(newApp('paused', ORIGIN));
  expect(await current.updater.check()).toEqual({ state: 'idle', paused: true });
  await expect(windowPage.getByText('Updates are paused by the platform administrator.')).toBeVisible();
  expect(keptFiles(current.userData)).toEqual([]);
  expect((await put(false)).status()).toBe(200);

  const settings = async () => (await (await sa.get(`${ORIGIN}/api/platform/runner-updates`)).json()).desktop;
  const offered = async () =>
    ((await (await fetch(`${ORIGIN}/api/desktop/release/linux`)).json()) as { available: boolean }).available;

  // a file changed on the server after signing: no desktop release at all, and the reason for the administrator
  const debPath = join(RELEASE, `guildwise_${VERSION}_amd64.deb`);
  const original = readFileSync(debPath);
  const changed = Buffer.from(original);
  changed[changed.length - 1] = (changed[changed.length - 1] as number) ^ 0xff;
  writeFileSync(debPath, changed);
  try {
    expect(await offered()).toBe(false);
    expect((await fetch(`${ORIGIN}/api/desktop/releases/desktop-manifest.json`)).status).toBe(404);
    expect((await fetch(`${ORIGIN}/api/desktop/download/linux`)).status).toBe(404);
    expect(await settings()).toEqual({ latestVersion: null, verified: false, reason: 'bad_file' });
  } finally {
    writeFileSync(debPath, original);
  }
  expect(await offered()).toBe(true);

  // a manifest signed with a key the server does not trust
  const sigPath = join(RELEASE, 'desktop-manifest.json.minisig');
  const sig = readFileSync(sigPath);
  writeFileSync(sigPath, minisign(manifestText, 'other', desktopTrustedComment(VERSION)));
  try {
    expect(await offered()).toBe(false);
    expect(await settings()).toEqual({ latestVersion: null, verified: false, reason: 'bad_signature' });
    // the unsigned latest.json is no fallback once a signed manifest exists
    writeFileSync(
      join(RELEASE, 'latest.json'),
      JSON.stringify({
        version: '9.9.9',
        files: {
          linux: { name: `guildwise_${VERSION}_amd64.deb`, size: original.length, sha256: sha(original) },
        },
      }),
    );
    expect(await offered()).toBe(false);
  } finally {
    writeFileSync(sigPath, sig);
    rmSync(join(RELEASE, 'latest.json'), { force: true });
  }
  expect(await offered()).toBe(true);
  expect(await settings()).toEqual({ latestVersion: VERSION, verified: true, reason: null });
});

test('the help page covers downloads per system, the system prompt and updates', async ({ browser }) => {
  const help = await (await browser.newContext({ storageState: await api.storageState() })).newPage();
  await help.goto(`${BASE_URL}/help/workstations-and-installer`);
  for (const heading of ['Downloads per system', 'The system prompt', 'How the app updates'])
    await expect(help.getByRole('heading', { name: heading })).toBeVisible();
  for (const words of [
    'SHA256SUMS',
    '.rpm',
    'An update was refused.',
    'Updates happen in the background.',
    'Windows protected your PC',
  ])
    await expect(help.getByText(words).first()).toBeVisible();
  await help.close();
});
