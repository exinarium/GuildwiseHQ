import type { Platform } from '../toolchain/types.ts';

/**
 * The trusted list: the tools the twelve starter stacks declare (`STARTERS` in `@aom/shared`), pinned per platform with
 * a sha256. It is data only and changes only through a GWP card (docs/TRUSTED-TOOLS.md). A hash is never typed by hand:
 * every file is pinned with `aom fetch-pinned`. An entry with no pinned file for a platform says why in `unsupported`,
 * and the manager then installs nothing there (failed, "unsupported").
 */

/** Bumped with every change to the list. */
export const TRUSTED_LIST_REVISION = '2026-12-a';

export const TRUSTED_PLATFORMS = ['linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64'] as const;
export type TrustedPlatform = (typeof TRUSTED_PLATFORMS)[number];

/** The most entries the list may hold: it stays small on purpose (owner decision 7). */
export const TRUSTED_LIST_MAX = 40;

export interface TrustedFile {
  /** https, vendor host only. */
  url: string;
  /** 64 hex, read with `aom fetch-pinned`; never a placeholder. */
  sha256: string;
  sizeBytes: number;
  format: 'tar' | 'zip' | 'file';
  strip?: boolean;
  /** Link name in the toolchains `bin` folder -> path inside the install folder. */
  bins: Record<string, string>;
}

export interface TrustedTool {
  /** The runner `TOOLS` id, the same id the starters use. */
  id: string;
  /** Screen words. */
  label: string;
  /** Exact; equal to the version every starter declares for this id. */
  version: string;
  files: Partial<Record<TrustedPlatform, TrustedFile>>;
  /** Why there is no pinned file for a platform. */
  unsupported: Partial<Record<TrustedPlatform, string>>;
}

const PENDING = 'No checksum is pinned for this platform yet.';

/** An entry whose files are not pinned yet: every platform says so, nothing can be installed from it. */
function pending(id: string, label: string, version: string): TrustedTool {
  return {
    id,
    label,
    version,
    files: {},
    unsupported: Object.fromEntries(TRUSTED_PLATFORMS.map((p) => [p, PENDING])),
  };
}

export const TRUSTED_TOOLS: readonly TrustedTool[] = [
  pending('node', 'Node.js 22', '22.23.5'),
  pending('python', 'Python 3.13', '3.13.9'),
  pending('python-uv', 'uv', '0.13.9'),
  pending('ruby', 'Ruby 3.4', '3.4.7'),
  pending('bundler', 'Bundler', '2.6.9'),
  pending('php', 'PHP 8.4', '8.4.15'),
  pending('composer', 'Composer', '2.9.2'),
  pending('dotnet-sdk', '.NET SDK 10', '10.0.100'),
  pending('go', 'Go 1.25', '1.25.5'),
];

/** The entry for a tool id (and version, when given). */
export function trustedEntry(
  id: string,
  version?: string,
  list: readonly TrustedTool[] = TRUSTED_TOOLS,
): TrustedTool | null {
  return list.find((t) => t.id === id && (version === undefined || t.version === version)) ?? null;
}

/**
 * The entry that serves the version a project needs. No version: the tool's entry. Otherwise the entry's exact version
 * must be that version, or start with it segment by segment (`22` and `22.23` match `22.23.5`; `24` and `22.2` do not).
 * A project that needs any other version is off the list for that tool.
 */
export function trustedEntryFor(
  id: string,
  wanted: string | undefined,
  list: readonly TrustedTool[] = TRUSTED_TOOLS,
): TrustedTool | null {
  const w = wanted?.trim().replace(/^v/i, '');
  if (!w) return trustedEntry(id, undefined, list);
  return list.find((t) => t.id === id && (t.version === w || t.version.startsWith(`${w}.`))) ?? null;
}

export function trustedPlatform(platform: Platform, arch: string): TrustedPlatform | null {
  const os = platform === 'win32' ? null : platform;
  const cpu = arch === 'x64' || arch === 'arm64' ? arch : null;
  if (!os || !cpu) return null;
  const key = `${os}-${cpu}`;
  return (TRUSTED_PLATFORMS as readonly string[]).includes(key) ? (key as TrustedPlatform) : null;
}

export function trustedFileFor(t: TrustedTool, platform: Platform, arch: string): TrustedFile | null {
  const p = trustedPlatform(platform, arch);
  return p ? (t.files[p] ?? null) : null;
}

/** Why a tool cannot be installed from the list on this platform. */
export function trustedUnsupported(t: TrustedTool, platform: Platform, arch: string): string {
  const p = trustedPlatform(platform, arch);
  if (!p) return `Tools are not installed on ${platform} ${arch}.`;
  return t.unsupported[p] ?? PENDING;
}
