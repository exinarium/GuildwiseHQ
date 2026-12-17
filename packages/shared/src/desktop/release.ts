import { z } from 'zod';

/**
 * The desktop app's signed release manifest (`desktop-manifest.json`). The release workflow writes it; the owner signs
 * it offline with the release key (minisign, trusted comment `guildwise-desktop <version>`). The server serves the
 * files it lists and the app's updater accepts an update only through it.
 */
export const DESKTOP_OS = ['windows', 'macos', 'linux'] as const;
export type DesktopOs = (typeof DESKTOP_OS)[number];
export const DESKTOP_ARCHES = ['x64', 'arm64', 'universal'] as const;
export type DesktopArch = (typeof DESKTOP_ARCHES)[number];
export const DESKTOP_FILE_KINDS = ['nsis', 'dmg', 'mac-zip', 'deb', 'rpm'] as const;
export type DesktopFileKind = (typeof DESKTOP_FILE_KINDS)[number];

/** A file name the server may serve: no path, no leading dot. */
export const DESKTOP_FILE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;
export const DESKTOP_VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/;

export const DesktopFileSchema = z
  .object({
    name: z.string().regex(DESKTOP_FILE_NAME_PATTERN),
    os: z.enum(DESKTOP_OS),
    arch: z.enum(DESKTOP_ARCHES),
    kind: z.enum(DESKTOP_FILE_KINDS),
    /** nsis, deb, rpm: both; dmg: the first download only; mac-zip: the update payload only. */
    role: z.enum(['download', 'update', 'both']),
    size: z.number().int().positive(),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    /** The OS code signature was applied in the release build (false for unsigned test builds). */
    signed: z.boolean(),
  })
  .strict();
export type DesktopFile = z.infer<typeof DesktopFileSchema>;

export const DesktopReleaseManifestSchema = z
  .object({
    /** Domain separation from the runner's manifest, which the same key signs. */
    product: z.literal('guildwise-desktop'),
    version: z.string().regex(DESKTOP_VERSION_PATTERN),
    releasedAt: z.iso.datetime(),
    /** Reserved; not used yet. */
    minVersion: z.string().regex(DESKTOP_VERSION_PATTERN).optional(),
    files: z.array(DesktopFileSchema).min(1).max(16),
  })
  .strict();
export type DesktopReleaseManifest = z.infer<typeof DesktopReleaseManifestSchema>;

export const DESKTOP_MANIFEST_FILE = 'desktop-manifest.json';
export const DESKTOP_MINISIG_FILE = 'desktop-manifest.json.minisig';
export const DESKTOP_SHA256SUMS_FILE = 'SHA256SUMS';
/** The largest manifest or signature the server and the app read. */
export const DESKTOP_MANIFEST_MAX_BYTES = 64 * 1024;
export const DESKTOP_MINISIG_MAX_BYTES = 4 * 1024;
/** The response header that tells the app the platform administrator paused updates. */
export const DESKTOP_UPDATES_PAUSED_HEADER = 'x-desktop-updates-paused';

/** The trusted comment of a desktop manifest signature: a runner manifest signature can never pass as one. */
export const desktopTrustedComment = (version: string): string => `guildwise-desktop ${version}`;

/** The file a person downloads for one system (the default pick when no arch or package is asked for). */
export function pickDesktopDownload(
  manifest: Pick<DesktopReleaseManifest, 'files'>,
  os: DesktopOs,
  opts: { arch?: 'x64' | 'arm64'; pkg?: 'deb' | 'rpm' } = {},
): DesktopFile | null {
  const files = manifest.files.filter((f) => f.os === os && f.role !== 'update');
  if (os === 'linux') {
    const kind = opts.pkg ?? 'deb';
    const arch = opts.arch ?? 'x64';
    return files.find((f) => f.kind === kind && f.arch === arch) ?? null;
  }
  if (os === 'macos') return files.find((f) => f.kind === 'dmg') ?? null;
  return files.find((f) => f.kind === 'nsis' && f.arch === (opts.arch ?? 'x64')) ?? null;
}

/** The file an installed app updates itself with. */
export function pickDesktopUpdate(
  manifest: Pick<DesktopReleaseManifest, 'files'>,
  os: DesktopOs,
  arch: DesktopArch,
  pkg?: 'deb' | 'rpm',
): DesktopFile | null {
  const files = manifest.files.filter((f) => f.os === os && f.role !== 'download');
  if (os === 'macos') return files.find((f) => f.kind === 'mac-zip') ?? null;
  if (os === 'linux') return files.find((f) => f.kind === (pkg ?? 'deb') && f.arch === arch) ?? null;
  return files.find((f) => f.kind === 'nsis' && f.arch === arch) ?? null;
}

/** `SHA256SUMS` text for the manifest's files (the format `sha256sum -c` reads). */
export const desktopSha256Sums = (manifest: Pick<DesktopReleaseManifest, 'files'>): string =>
  manifest.files.map((f) => `${f.sha256}  ${f.name}\n`).join('');
