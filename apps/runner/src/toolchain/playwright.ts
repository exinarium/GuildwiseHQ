import { existsSync, lstatSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import type { Executor } from './exec.ts';
import { PLAYWRIGHT_CHROMIUM } from './pins.ts';
import type { Detection, Manager, Params, Platform, RepoView } from './types.ts';
import {
  createUserInstaller,
  toolchainsRoot,
  UserInstallError,
  type UserInstaller,
  type UserInstallResolver,
  type UserInstallResult,
} from './user-install.ts';
import { versionAtLeast } from './version.ts';

/**
 * Playwright's Chromium for E2E suites: the version comes from the repository's lockfile, the browser is Playwright's
 * Chrome Headless Shell at the revision that release pins (`pins.ts`), installed through the checksum-verified
 * user-space installer (`user-install.ts`) into one folder shared by every agent of this workstation account:
 * `<toolchains>/playwright-browsers/chromium_headless_shell-<revision>`, the layout `PLAYWRIGHT_BROWSERS_PATH` expects.
 * `playwright install` is never run (it verifies no checksum). Nothing here installs a system package.
 */

export const PLAYWRIGHT_BROWSERS_DIR = 'playwright-browsers';
export const PLAYWRIGHT_TOOL_ID = 'playwright-chromium';
const MARKER = 'INSTALLATION_COMPLETE';
/**
 * Playwright's "host libraries checked" marker. A launch through Playwright's registry (no executablePath) writes it
 * into the browser folder when it is missing or older than 30 days. Written here, before the folder is moved into
 * place, it is part of the pinned tree from the start; Playwright's later rewrite (empty, same mode) leaves the tree
 * hash unchanged.
 */
export const PLAYWRIGHT_DEPS_MARKER = 'DEPENDENCIES_VALIDATED';
/** Every file Playwright itself may write into the browser folder after an install: all written at install time. */
export const PLAYWRIGHT_MARKERS = [MARKER, PLAYWRIGHT_DEPS_MARKER] as const;
const LOCK_READ = 16 * 1024 * 1024;

/** The shared browser cache (`PLAYWRIGHT_BROWSERS_PATH`): inside the pinned Guildwise tool folder. */
export const playwrightBrowsersPath = (tcRoot: string = toolchainsRoot()): string =>
  join(tcRoot, PLAYWRIGHT_BROWSERS_DIR);

/** `{ PLAYWRIGHT_BROWSERS_PATH }` when the shared cache exists, else nothing (never point at a folder that is not there). */
export function playwrightBrowsersEnv(tcRoot?: string): Record<string, string> {
  const p = playwrightBrowsersPath(tcRoot);
  return existsSync(p) ? { PLAYWRIGHT_BROWSERS_PATH: p } : {};
}

// ------------------------------------------------------------------------------------------- detection

const CONFIG = /(^|\/)playwright\.config\.(ts|js|mts|cts|mjs|cjs)$/;

/** The E2E suite of a repository: a Playwright config file, or `@playwright/test` in a package.json. Its evidence, or null. */
export function e2eSuiteEvidence(repo: RepoView): string | null {
  const cfg = repo.files.find((f) => CONFIG.test(f));
  if (cfg) return cfg;
  for (const f of repo.files
    .filter((x) => x === 'package.json' || x.endsWith('/package.json'))
    .slice(0, 40)) {
    try {
      const j = JSON.parse(repo.read(f) ?? '{}') as {
        dependencies?: Record<string, unknown>;
        devDependencies?: Record<string, unknown>;
      };
      if (j.dependencies?.['@playwright/test'] || j.devDependencies?.['@playwright/test']) return f;
    } catch {
      // an unreadable package.json names nothing
    }
  }
  return null;
}

const NAMES = ['@playwright/test', 'playwright', 'playwright-core'] as const;
const exact = (name: string): RegExp =>
  new RegExp(`(?<![\\w@/.-])${name.replace(/[/.]/g, '\\$&')}@(\\d+\\.\\d+\\.\\d+)(?![\\w.-])`, 'g');

function versionsInLock(file: string, text: string): string[] {
  const base = file.split('/').pop() ?? file;
  const found: string[] = [];
  if (base === 'package-lock.json') {
    try {
      const j = JSON.parse(text) as {
        packages?: Record<string, { version?: string }>;
        dependencies?: Record<string, { version?: string }>;
      };
      for (const name of NAMES) {
        for (const [k, v] of Object.entries(j.packages ?? {}))
          if ((k === `node_modules/${name}` || k.endsWith(`/node_modules/${name}`)) && v.version)
            found.push(v.version);
        const d = j.dependencies?.[name]?.version;
        if (d) found.push(d);
        if (found.length) break;
      }
    } catch {
      // not JSON: no pin
    }
  } else if (base === 'yarn.lock') {
    for (const name of NAMES) {
      const re = new RegExp(
        `^"?${name.replace(/[/.]/g, '\\$&')}@[^\\n]*:\\n(?:[ \\t]+[^\\n]*\\n)*?[ \\t]+version:? "?(\\d+\\.\\d+\\.\\d+)"?[ \\t]*$`,
        'gm',
      );
      for (const m of text.matchAll(re)) if (m[1]) found.push(m[1]);
      if (found.length) break;
    }
  } else {
    // pnpm-lock.yaml and bun.lock name each package as `name@x.y.z`
    for (const name of NAMES) {
      for (const m of text.matchAll(exact(name))) if (m[1]) found.push(m[1]);
      if (found.length) break;
    }
  }
  return found;
}

/**
 * The Playwright version the lockfile pins (exact `x.y.z`, never a range), from `pnpm-lock.yaml`, `package-lock.json`,
 * `yarn.lock` or `bun.lock`. `@playwright/test`, `playwright` and `playwright-core` are released together, so one version
 * stands for all three. Several versions: the highest.
 */
export function pinnedPlaywrightVersion(repo: RepoView): { version: string; lockfile: string } | null {
  let best: { version: string; lockfile: string } | null = null;
  const locks = repo.files.filter((f) =>
    /(^|\/)(pnpm-lock\.yaml|package-lock\.json|yarn\.lock|bun\.lock)$/.test(f),
  );
  for (const f of locks.slice(0, 10)) {
    const text = repo.read(f, LOCK_READ);
    if (!text) continue;
    for (const v of versionsInLock(f, text))
      if (!best || (v !== best.version && versionAtLeast(v, best.version)))
        best = { version: v, lockfile: f };
  }
  return best;
}

/** The detection of the `playwright` stack (an E2E suite), or null. The version comes from the lockfile. */
export function detectPlaywright(repo: RepoView): Detection | null {
  const evidence = e2eSuiteEvidence(repo);
  if (!evidence) return null;
  const pin = pinnedPlaywrightVersion(repo);
  const params: Params = pin
    ? { playwrightVersion: pin.version, playwrightLock: pin.lockfile }
    : { playwrightPin: 'none' };
  return { id: 'playwright', name: 'Playwright (E2E)', evidence, params };
}

/** The version of the runner's own playwright-core (no repository pin exists: a tester role without an E2E suite). */
export function runnerPlaywrightVersion(): string | null {
  try {
    const v = (createRequire(import.meta.url)('playwright-core/package.json') as { version?: string })
      .version;
    return v && /^\d+\.\d+\.\d+$/.test(v) ? v : null;
  } catch {
    return null;
  }
}

/** The Playwright version a tool request means: the lockfile's, else the runner's own, else null (a repository without a pin). */
export const playwrightVersionFor = (p: Params): string | null =>
  p.playwrightVersion ?? (p.playwrightPin === 'none' ? null : runnerPlaywrightVersion());

// ------------------------------------------------------------------------------------------- the build

export type ChromiumBuild =
  | {
      ok: true;
      revision: string;
      browserVersion: string;
      url: string;
      sha256: string;
      /** `chromium_headless_shell-<revision>`. */
      folder: string;
      /** The executable, relative to the folder. */
      exe: string;
    }
  | { ok: false; reason: 'platform' | 'version'; message: string };

/** The Chromium revision a Playwright version pins (an exact `x.y.z` override beats `x.y`). */
export function revisionFor(version: string): string | undefined {
  const v = PLAYWRIGHT_CHROMIUM.versions;
  return v[version] ?? v[version.split('.').slice(0, 2).join('.')];
}

const NOT_MANAGED = "Playwright's Chromium is not managed by Guildwise on this platform";

export const NO_LOCKFILE_PIN =
  'no pinned Playwright version: commit the repository lockfile (pnpm-lock.yaml, package-lock.json, yarn.lock or bun.lock) so the matching browser can be installed';

/** Is a Chromium download pinned for this platform in any build? None: the tool does not apply here. */
export const chromiumPlatformPinned = (platform: Platform, arch: string): boolean =>
  Object.values(PLAYWRIGHT_CHROMIUM.builds).some((b) => `${platform}-${arch}` in b.files);

/**
 * What a `playwright-chromium` request means on this machine, decided in this order: platform, version, build.
 * skip: not applicable here (advisory, never decides Ready). fail: applies but cannot be met (Not ready).
 */
export type ChromiumRequest =
  | { kind: 'build'; version: string; build: Extract<ChromiumBuild, { ok: true }> }
  | { kind: 'skip'; message: string }
  | { kind: 'fail'; message: string };

export function chromiumRequestFor(params: Params, platform: Platform, arch: string): ChromiumRequest {
  if (!chromiumPlatformPinned(platform, arch)) return { kind: 'skip', message: NOT_MANAGED };
  const version = playwrightVersionFor(params);
  if (!version)
    return params.playwrightPin === 'none'
      ? { kind: 'fail', message: NO_LOCKFILE_PIN }
      : {
          kind: 'skip',
          message:
            "no Playwright version applies: no E2E suite pins one and the Guildwise app's own playwright-core version is unknown",
        };
  const b = chromiumBuildFor(version, platform, arch);
  if (b.ok) return { kind: 'build', version, build: b };
  return b.reason === 'platform'
    ? { kind: 'skip', message: b.message }
    : { kind: 'fail', message: b.message };
}

/** The pinned download for a Playwright version on this platform, or why there is none. */
export function chromiumBuildFor(version: string, platform: Platform, arch: string): ChromiumBuild {
  const key = `${platform}-${arch}`;
  const notManaged = (): ChromiumBuild => ({ ok: false, reason: 'platform', message: NOT_MANAGED });
  if (!chromiumPlatformPinned(platform, arch)) return notManaged();
  const revision = revisionFor(version);
  const build = revision ? PLAYWRIGHT_CHROMIUM.builds[revision] : undefined;
  if (!revision || !build) {
    const known = Object.keys(PLAYWRIGHT_CHROMIUM.versions).join(', ');
    return {
      ok: false,
      reason: 'version',
      message: `Playwright ${version} uses a Chromium build this Guildwise app version has no checksum for: update the Guildwise app, or keep @playwright/test at a version this Guildwise app knows (${known})`,
    };
  }
  const file = build.files[key];
  if (!file) return notManaged();
  return {
    ok: true,
    revision,
    browserVersion: build.browserVersion,
    url: `https://cdn.playwright.dev/builds/cft/${build.browserVersion}/${file.path}`,
    sha256: file.sha256,
    folder: `chromium_headless_shell-${revision}`,
    exe: join(file.dir, 'chrome-headless-shell'),
  };
}

/** Is Playwright's headless shell of this revision installed (complete) in a browser cache? */
export const chromiumInstalled = (browsersPath: string, revision: string): boolean =>
  existsSync(join(browsersPath, `chromium_headless_shell-${revision}`, MARKER));

/** Does a path exist as anything, a dangling link included (lstat, never follows)? */
function lexists(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/** A complete install that lacks a marker this runner writes at install time (installed by runner 1.10.3/1.10.4). */
export function chromiumMarkersIncomplete(browsersPath: string, revision: string): boolean {
  const dir = join(browsersPath, `chromium_headless_shell-${revision}`);
  return existsSync(join(dir, MARKER)) && PLAYWRIGHT_MARKERS.some((m) => !lexists(join(dir, m)));
}

/**
 * Writes the missing marker(s) into a complete install. Only for callers that hold the tool folder's install path
 * (env.ensure under the ensure lock, which pins afterwards; the CLI inside keepingToolPin). Returns what it wrote.
 * An incomplete install is left alone, and an existing entry of a marker's name (a link included) is never touched.
 */
export function completeChromiumMarkers(browsersPath: string, revision: string): string[] {
  const dir = join(browsersPath, `chromium_headless_shell-${revision}`);
  if (!existsSync(join(dir, MARKER))) return [];
  const wrote: string[] = [];
  for (const m of PLAYWRIGHT_MARKERS) {
    const p = join(dir, m);
    if (lexists(p)) continue;
    // O_EXCL: never follows a link or overwrites anything; the same default mode the installer's markers get
    writeFileSync(p, '', { flag: 'wx' });
    wrote.push(m);
  }
  return wrote;
}

export type RunnerChromiumStatus =
  | {
      supported: false;
      /** version: no verified Chromium for the bundled Playwright; platform: none for this computer. */
      cause: 'version' | 'platform';
      /** Internal, for the runner log only (never shown to a person). */
      reason: string;
    }
  | {
      supported: true;
      version: string;
      revision: string;
      browserVersion: string;
      installed: boolean;
      browsersPath: string;
      /** Absolute path of the headless shell executable in the shared cache. */
      executablePath: string;
    };

/**
 * The runner's own Playwright Chromium on this machine (setup's offer): is a checksum-pinned build known for this
 * platform, and is that revision already complete in the shared cache?
 */
export function runnerChromiumStatus(
  o: { root?: string; platform?: Platform; arch?: string; version?: string | null } = {},
): RunnerChromiumStatus {
  const version = o.version === undefined ? runnerPlaywrightVersion() : o.version;
  if (!version)
    return {
      supported: false,
      cause: 'version',
      reason: "the Guildwise app's playwright-core version is unknown",
    };
  const b = chromiumBuildFor(version, o.platform ?? (process.platform as Platform), o.arch ?? process.arch);
  if (!b.ok)
    return b.reason === 'platform'
      ? { supported: false, cause: 'platform', reason: b.message }
      : {
          supported: false,
          cause: 'version',
          reason: `playwright-core ${version} has no pinned Chromium build in this Guildwise app version`,
        };
  const browsersPath = playwrightBrowsersPath(o.root);
  return {
    supported: true,
    version,
    revision: b.revision,
    browserVersion: b.browserVersion,
    installed: chromiumInstalled(browsersPath, b.revision),
    browsersPath,
    executablePath: join(browsersPath, b.folder, b.exe),
  };
}

/** The `playwright-chromium` tool's user-space install: one verified zip into the revision folder of the shared cache. */
export const playwrightChromiumUserInstall: UserInstallResolver = async (ctx) => {
  const r = chromiumRequestFor(ctx.params, ctx.platform, ctx.arch);
  if (r.kind === 'skip') return null;
  if (r.kind === 'fail') throw new UserInstallError(r.message);
  const b = r.build;
  const dir = join(playwrightBrowsersPath(ctx.root), b.folder);
  return {
    archives: [
      {
        url: b.url,
        checksum: { algo: 'sha256', hex: b.sha256 },
        format: 'zip',
        tool: PLAYWRIGHT_TOOL_ID,
        version: b.revision,
        into: { dir, mode: 'replace' },
        present: join(dir, MARKER),
        markers: [...PLAYWRIGHT_MARKERS],
      },
    ],
  };
};

/**
 * The runner-side install entry point (setup and `pdf-renderer install`, both inside keepingToolPin): installs through
 * the guarded path, then fills in the markers an older install of the same build lacks, so the pin taken afterwards
 * already holds every file Playwright would write into the folder.
 */
export async function installPlaywrightChromium(o: {
  version?: string;
  log: (l: string) => void;
  installer?: UserInstaller;
  /** The tool folder the installer writes into (default: toolchainsRoot()). */
  root?: string;
  platform?: Platform;
  arch?: string;
}): Promise<UserInstallResult> {
  const installer = o.installer ?? createUserInstaller();
  const params: Params = o.version ? { playwrightVersion: o.version } : {};
  const r = await installer.install(PLAYWRIGHT_TOOL_ID, playwrightChromiumUserInstall, params, o.log);
  if (!r) return { ok: false, detail: "Playwright's Chromium is not managed by Guildwise on this platform" };
  if (r.ok) {
    const req = chromiumRequestFor(
      params,
      o.platform ?? (process.platform as Platform),
      o.arch ?? process.arch,
    );
    if (req.kind === 'build') {
      try {
        const wrote = completeChromiumMarkers(playwrightBrowsersPath(o.root), req.build.revision);
        if (wrote.length) o.log(`Playwright Chromium: completed the browser folder (${wrote.join(', ')})`);
      } catch (err) {
        o.log(`Playwright Chromium: could not complete the browser folder: ${(err as Error).message}`);
      }
    }
  }
  return r;
}

// ------------------------------------------------------------------------------------------- libraries

/** The sonames `ldd` reports as `not found` for a binary (Linux), or null when it could not be checked. */
export async function missingChromiumLibraries(exec: Executor, exe: string): Promise<string[] | null> {
  const r = await exec.run('/usr/bin/ldd', [exe], { timeoutMs: 60_000 });
  if (r.exitCode === 127) return null;
  const out: string[] = [];
  for (const m of `${r.stdout}\n${r.stderr}`.matchAll(/^\s*(\S+)\s+=>\s+not found/gm))
    if (m[1] && !out.includes(m[1])) out.push(m[1]);
  return out;
}

type Row = { apt: string; t64?: string; dnf: string; pacman: string; zypper: string; apk: string };
const row = (apt: string, dnf: string, pacman: string, zypper: string, apk: string, t64?: string): Row => ({
  apt,
  dnf,
  pacman,
  zypper,
  apk,
  ...(t64 ? { t64 } : {}),
});

const NSS = row('libnss3', 'nss', 'nss', 'mozilla-nss', 'nss');
const GLIB = row('libglib2.0-0', 'glib2', 'glib2', 'libglib-2_0-0', 'glib', 'libglib2.0-0t64');

/** Playwright's own list of Chromium's libraries (`nativeDeps`), by soname, per package manager. */
const LIBRARY_PACKAGES: Record<string, Row> = {
  'libnss3.so': NSS,
  'libnssutil3.so': NSS,
  'libsmime3.so': NSS,
  'libnspr4.so': row('libnspr4', 'nspr', 'nspr', 'mozilla-nspr', 'nspr'),
  'libasound.so.2': row('libasound2', 'alsa-lib', 'alsa-lib', 'alsa', 'alsa-lib', 'libasound2t64'),
  'libatk-1.0.so.0': row('libatk1.0-0', 'atk', 'at-spi2-core', 'libatk-1_0-0', 'atk', 'libatk1.0-0t64'),
  'libatk-bridge-2.0.so.0': row(
    'libatk-bridge2.0-0',
    'at-spi2-atk',
    'at-spi2-core',
    'libatk-bridge-2_0-0',
    'at-spi2-core',
    'libatk-bridge2.0-0t64',
  ),
  'libatspi.so.0': row(
    'libatspi2.0-0',
    'at-spi2-core',
    'at-spi2-core',
    'libatspi0',
    'at-spi2-core',
    'libatspi2.0-0t64',
  ),
  'libcups.so.2': row('libcups2', 'cups-libs', 'libcups', 'libcups2', 'cups-libs', 'libcups2t64'),
  'libdbus-1.so.3': row('libdbus-1-3', 'dbus-libs', 'dbus', 'libdbus-1-3', 'dbus-libs'),
  'libdrm.so.2': row('libdrm2', 'libdrm', 'libdrm', 'libdrm2', 'libdrm'),
  'libgbm.so.1': row('libgbm1', 'mesa-libgbm', 'mesa', 'libgbm1', 'mesa-gbm'),
  'libxkbcommon.so.0': row('libxkbcommon0', 'libxkbcommon', 'libxkbcommon', 'libxkbcommon0', 'libxkbcommon'),
  'libXcomposite.so.1': row(
    'libxcomposite1',
    'libXcomposite',
    'libxcomposite',
    'libXcomposite1',
    'libxcomposite',
  ),
  'libXdamage.so.1': row('libxdamage1', 'libXdamage', 'libxdamage', 'libXdamage1', 'libxdamage'),
  'libXfixes.so.3': row('libxfixes3', 'libXfixes', 'libxfixes', 'libXfixes3', 'libxfixes'),
  'libXrandr.so.2': row('libxrandr2', 'libXrandr', 'libxrandr', 'libXrandr2', 'libxrandr'),
  'libX11.so.6': row('libx11-6', 'libX11', 'libx11', 'libX11-6', 'libx11'),
  'libxcb.so.1': row('libxcb1', 'libxcb', 'libxcb', 'libxcb1', 'libxcb'),
  'libXext.so.6': row('libxext6', 'libXext', 'libxext', 'libXext6', 'libxext'),
  'libexpat.so.1': row('libexpat1', 'expat', 'expat', 'libexpat1', 'expat'),
  'libglib-2.0.so.0': GLIB,
  'libgio-2.0.so.0': GLIB,
  'libgobject-2.0.so.0': GLIB,
  'libpango-1.0.so.0': row('libpango-1.0-0', 'pango', 'pango', 'libpango-1_0-0', 'pango'),
  'libcairo.so.2': row('libcairo2', 'cairo', 'cairo', 'libcairo2', 'cairo'),
};

/** Ubuntu 24.04+ and Debian 13+ renamed some of these packages (`t64`). */
export function usesT64Names(osRelease: string | null): boolean {
  if (!osRelease) return false;
  const get = (k: string): string => new RegExp(`^${k}=("?)([^\\n"]*)\\1$`, 'm').exec(osRelease)?.[2] ?? '';
  const id = get('ID');
  const major = Number.parseInt(get('VERSION_ID'), 10);
  if (!Number.isFinite(major)) return false;
  if (id === 'ubuntu') return major >= 24;
  if (id === 'debian') return major >= 13;
  return false;
}

/** The system packages for the missing sonames under one package manager, plus the sonames it has no package name for. */
export function chromiumPackages(
  missing: string[],
  manager: Manager,
  osRelease: string | null,
): { packages: string[]; unknown: string[] } {
  const packages: string[] = [];
  const unknown: string[] = [];
  const t64 = usesT64Names(osRelease);
  const key = manager === 'yum' ? 'dnf' : manager;
  for (const so of missing) {
    const r = LIBRARY_PACKAGES[so];
    const name =
      r && (key === 'apt' || key === 'dnf' || key === 'pacman' || key === 'zypper' || key === 'apk')
        ? key === 'apt' && t64
          ? (r.t64 ?? r.apt)
          : r[key]
        : undefined;
    if (!name) unknown.push(so);
    else if (!packages.includes(name)) packages.push(name);
  }
  return { packages, unknown };
}
