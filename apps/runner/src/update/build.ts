import { readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { InstallLayout } from './layout.ts';
import { isNewer } from './semver.ts';

/**
 * Build identity (docs/RUNNER.md "Updates"): the same version can be packaged again (every UAT deploy does). A build is its
 * version plus the sha256 of its tgz, and the signed manifest's `buildStamp` (epoch ms) says which of two builds is later.
 */
export interface BuildId {
  version: string;
  sha256: string;
  /** The manifest's `buildStamp`; null when the build predates the stamp or its manifest is not at hand. */
  stamp: number | null;
}

export const sha8 = (sha256: string): string => sha256.slice(0, 8).toLowerCase();

/** `1.10.2 (build a1b2c3d4)` for logs and messages. */
export const describeBuild = (version: string, sha256?: string | null): string =>
  sha256 ? `${version} (build ${sha8(sha256)})` : version;

const FOLDER = /^(\d+\.\d+\.\d+[^~/]*)(?:~[0-9a-f]{8})?$/;

/** `1.10.2` and `1.10.2~a1b2c3d4` both name version 1.10.2 (the second is a kept older build of it). Null for anything else. */
export function folderVersion(name: string): string | null {
  return FOLDER.exec(name)?.[1] ?? null;
}

/** The folder name a kept older build of `version` moves to. */
export const asideFolder = (version: string, sha256: string): string => `${version}~${sha8(sha256)}`;

function readText(file: string): string | null {
  try {
    return readFileSync(file, 'utf8').trim();
  } catch {
    return null;
  }
}

function stampOf(manifestFile: string, version: string, sha256: string): number | null | 'no-match' {
  const text = readText(manifestFile);
  if (!text) return 'no-match';
  try {
    const m = JSON.parse(text) as { version?: unknown; sha256?: unknown; buildStamp?: unknown };
    if (m.version !== version || m.sha256 !== sha256) return 'no-match';
    return typeof m.buildStamp === 'number' && Number.isSafeInteger(m.buildStamp) && m.buildStamp > 0
      ? m.buildStamp
      : null;
  } catch {
    return 'no-match';
  }
}

/**
 * The build this process runs: the `.sha256` beside its package folder, and the stamp from the first manifest (its version
 * folder, then the runner root) that names this version AND this sha256. Stamp null when none matches. Null when there is
 * no `.sha256` (outside the installer layout, or an install that never wrote one).
 */
export function readInstalledBuild(layout: InstallLayout, version: string): BuildId | null {
  const folder = dirname(layout.packageDir);
  const sha256 = readText(join(folder, '.sha256'))?.toLowerCase();
  if (!sha256 || !/^[0-9a-f]{64}$/.test(sha256)) return null;
  for (const dir of [folder, layout.root]) {
    const stamp = stampOf(join(dir, 'manifest.json'), version, sha256);
    if (stamp !== 'no-match') return { version, sha256, stamp };
  }
  return { version, sha256, stamp: null };
}

/** The name of the folder this process runs from (`1.10.2` or `1.10.2~a1b2c3d4`). */
export const liveFolder = (layout: InstallLayout): string => basename(dirname(layout.packageDir));

export type OfferVerdict =
  /** A strictly newer version (the rule before 1.10.3, unchanged). */
  | { update: 'version' }
  /** The same version, a different build with a later signed stamp. */
  | { update: 'rebuild' }
  | {
      update: null;
      why:
        | 'same_build'
        | 'older_version'
        | 'unsigned_rebuild'
        | 'no_stamp'
        | 'older_stamp'
        | 'installed_stamp_unknown';
    };

/**
 * Is the verified offer an update? (The signature was checked before: a bad one never gets here.) Newer version: yes. The
 * same version: only a signed build with a different sha256 and a strictly later stamp than the installed one. A lower
 * version is never installed, an unknown stamp (either side) never counts.
 */
export function decideOffer(
  offer: BuildId & { signed: boolean },
  installed: BuildId | null,
  running: string,
): OfferVerdict {
  if (isNewer(offer.version, running)) return { update: 'version' };
  if (offer.version !== running) return { update: null, why: 'older_version' };
  if (!installed || offer.sha256 === installed.sha256) return { update: null, why: 'same_build' };
  if (!offer.signed) return { update: null, why: 'unsigned_rebuild' };
  if (offer.stamp === null) return { update: null, why: 'no_stamp' };
  if (installed.stamp === null) return { update: null, why: 'installed_stamp_unknown' };
  if (offer.stamp <= installed.stamp) return { update: null, why: 'older_stamp' };
  return { update: 'rebuild' };
}
