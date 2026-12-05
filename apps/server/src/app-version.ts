import { loadReleases } from './blog/releases.ts';

/** Where the application version came from: the image build (`APP_VERSION`) or the bundled CHANGELOG. */
export type AppVersionSource = 'build' | 'changelog';

export interface AppVersionInfo {
  version: string | null;
  source: AppVersionSource;
}

/**
 * x.y.z with an optional pre-release (1.10.3-rc.1). No leading v and no build metadata: the worker-version contract keeps
 * a v as it is, so a v-prefixed value would never compare as a version.
 */
const BUILD_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
/** The longest version the worker-version contract keeps (cleanWorkerVersion). */
const MAX_VERSION_LENGTH = 60;

let warnedInvalid = false;

/** Lets the "invalid APP_VERSION" warning fire again (tests). */
export const resetAppVersionWarnings = (): void => {
  warnedInvalid = false;
};

/**
 * This build's application version and where it came from. The image build sets `APP_VERSION` (beside `APP_VERSION_SHA`);
 * that value wins when it is a version. Without it (dev runs, tests) or when it is not a version (warned about once per
 * process), the newest dated release in the bundled CHANGELOG.md (null without one). The environment is read on every
 * call.
 */
export function appVersionInfo(
  env: Readonly<Record<string, string | undefined>> = process.env,
): AppVersionInfo {
  const raw = (env.APP_VERSION ?? '').trim();
  if (raw) {
    if (raw.length <= MAX_VERSION_LENGTH && BUILD_VERSION.test(raw)) return { version: raw, source: 'build' };
    if (!warnedInvalid) {
      warnedInvalid = true;
      console.warn(`WARN: APP_VERSION "${raw}" is not a version (x.y.z or x.y.z-pre); using the CHANGELOG`);
    }
  }
  return { version: loadReleases()[0]?.version ?? null, source: 'changelog' };
}

/**
 * This build's application version (see appVersionInfo). The app, the video worker and the artifact push all read it, so
 * a worker and a server compare the same kind of value. Every package.json says 0.0.0, so never read the version from
 * there.
 */
export const appVersion = (): string | null => appVersionInfo().version;

/** The start-up line: `app version 1.10.2 (from build)` / `app version 1.10.1 (from CHANGELOG)`. */
export const describeAppVersion = (info: AppVersionInfo = appVersionInfo()): string =>
  `app version ${info.version ?? '(none)'} (from ${info.source === 'build' ? 'build' : 'CHANGELOG'})`;
