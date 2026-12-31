import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  DESKTOP_FILE_NAME_PATTERN,
  DESKTOP_MANIFEST_FILE,
  DESKTOP_MANIFEST_MAX_BYTES,
  DESKTOP_MINISIG_FILE,
  DESKTOP_MINISIG_MAX_BYTES,
  type DesktopArch,
  type DesktopFile,
  type DesktopFileKind,
  type DesktopReleaseManifest,
  DesktopReleaseManifestSchema,
  desktopTrustedComment,
  type InstallerOs,
  InstallerOsSchema,
  pickDesktopDownload,
} from '@aom/shared';
import { z } from 'zod';
import type { Config } from '../config.ts';
import { releaseDir, trustedReleaseKey, verifyMinisign } from './release.ts';

/**
 * The desktop app this server offers, from `desktopReleaseDir` (`AOM_DESKTOP_RELEASE_DIR`, else `desktop/` in the
 * runner release directory). Two sources:
 *
 * 1. **Signed**: `desktop-manifest.json` + `.minisig`, verified with the release key (trusted comment
 *    `guildwise-desktop <version>`), every listed file present with its size and sha256. Served as `verified: true`;
 *    the only source the app's updater accepts. A signed manifest that fails any check means no desktop release at all.
 * 2. **Test build**: a hand-made `latest.json` = `{ version, files: { windows|macos|linux: { name, size, sha256 } } }`,
 *    read only when no `desktop-manifest.json` exists. Served as `verified: false`, for download only.
 *
 * No manifest: no desktop app download (the page shows the terminal installer only).
 */
type ReleaseConfig = Pick<Config, 'runnerReleaseDir' | 'desktopReleaseDir' | 'runnerReleasePubkey'>;

const LegacyFileSchema = z.object({
  name: z.string().regex(DESKTOP_FILE_NAME_PATTERN),
  size: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});

/** The hand-made, unsigned `latest.json` of a test build. */
export const LegacyDesktopManifestSchema = z.object({
  version: z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/),
  files: z.partialRecord(InstallerOsSchema, LegacyFileSchema),
});

export interface DesktopRelease {
  version: string;
  fileName: string;
  size: number;
  sha256: string;
  /** Absolute path of the file. */
  file: string;
  /** From the signed manifest. */
  verified: boolean;
  /** The system's code signature recorded in the signed manifest; false without a record (a hand-made test build). */
  signed: boolean;
  arch: DesktopArch;
  kind: DesktopFileKind | 'legacy';
}

export type DesktopReleaseFailure =
  | 'none'
  | 'no_trusted_key'
  | 'bad_signature'
  | 'bad_manifest'
  | 'missing_file'
  | 'bad_file';

export type DesktopReleaseState =
  | {
      ok: true;
      verified: true;
      version: string;
      manifest: DesktopReleaseManifest;
      minisig: string;
      dir: string;
    }
  | {
      ok: true;
      verified: false;
      version: string;
      legacy: z.infer<typeof LegacyDesktopManifestSchema>;
      dir: string;
    }
  | { ok: false; reason: DesktopReleaseFailure };

export function desktopReleaseDir(
  config: Pick<Config, 'runnerReleaseDir' | 'desktopReleaseDir'>,
): string | null {
  if (config.desktopReleaseDir) return resolve(config.desktopReleaseDir);
  const runner = releaseDir(config);
  return runner ? join(runner, 'desktop') : null;
}

const mtimeKey = (path: string): string => {
  try {
    const s = statSync(path);
    return `${s.size}:${s.mtimeMs}`;
  } catch {
    return '-';
  }
};

async function sha256Of(file: string): Promise<string> {
  const h = createHash('sha256');
  for await (const chunk of createReadStream(file)) h.update(chunk as Buffer);
  return h.digest('hex');
}

/** The verified state per directory, kept until the manifest, its signature or the trusted key changes. */
const cache = new Map<string, { key: string; state: DesktopReleaseState; files: string }>();

/**
 * Size and mtime of every file the manifest names (read loosely, so a failed check is redone once a file is fixed): a
 * file changed after the check is checked again, so the served bytes are always the signed bytes.
 */
function filesKey(dir: string): string {
  try {
    const m = JSON.parse(readFileSync(join(dir, DESKTOP_MANIFEST_FILE), 'utf8')) as { files?: unknown };
    if (!Array.isArray(m.files)) return '';
    return m.files
      .map((f) => {
        const name = (f as { name?: unknown })?.name;
        return typeof name === 'string' && DESKTOP_FILE_NAME_PATTERN.test(name)
          ? mtimeKey(join(dir, name))
          : '-';
      })
      .join('|');
  } catch {
    return '';
  }
}

/** Forget cached results (tests). */
export function clearDesktopReleaseCache(): void {
  cache.clear();
}

function readLegacy(dir: string): DesktopReleaseState {
  const path = join(dir, 'latest.json');
  if (!existsSync(path)) return { ok: false, reason: 'none' };
  try {
    const parsed = LegacyDesktopManifestSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')));
    if (!parsed.success) return { ok: false, reason: 'none' };
    return { ok: true, verified: false, version: parsed.data.version, legacy: parsed.data, dir };
  } catch {
    return { ok: false, reason: 'none' };
  }
}

async function readSigned(dir: string, pubkey: string | null): Promise<DesktopReleaseState> {
  if (!pubkey) return { ok: false, reason: 'no_trusted_key' };
  const manifestPath = join(dir, DESKTOP_MANIFEST_FILE);
  const sigPath = join(dir, DESKTOP_MINISIG_FILE);
  if (!existsSync(sigPath)) return { ok: false, reason: 'bad_signature' };
  const bytes = readFileSync(manifestPath);
  const minisig = readFileSync(sigPath, 'utf8');
  if (bytes.length > DESKTOP_MANIFEST_MAX_BYTES || minisig.length > DESKTOP_MINISIG_MAX_BYTES)
    return { ok: false, reason: 'bad_manifest' };
  const sig = verifyMinisign(bytes, minisig, pubkey);
  if (!sig) return { ok: false, reason: 'bad_signature' };
  let manifest: DesktopReleaseManifest;
  try {
    const parsed = DesktopReleaseManifestSchema.safeParse(JSON.parse(bytes.toString('utf8')));
    if (!parsed.success) return { ok: false, reason: 'bad_manifest' };
    manifest = parsed.data;
  } catch {
    return { ok: false, reason: 'bad_manifest' };
  }
  if (sig.trustedComment !== desktopTrustedComment(manifest.version))
    return { ok: false, reason: 'bad_signature' };
  for (const f of manifest.files) {
    const path = join(dir, f.name);
    try {
      const s = statSync(path);
      if (!s.isFile()) return { ok: false, reason: 'missing_file' };
      if (s.size !== f.size) return { ok: false, reason: 'bad_file' };
    } catch {
      return { ok: false, reason: 'missing_file' };
    }
    if ((await sha256Of(path)) !== f.sha256) return { ok: false, reason: 'bad_file' };
  }
  return { ok: true, verified: true, version: manifest.version, manifest, minisig, dir };
}

/** The desktop release this server offers, verified (cached until the manifest or its signature changes). */
export async function loadDesktopRelease(
  config: ReleaseConfig,
  log?: { warn: (o: object, m: string) => void },
): Promise<DesktopReleaseState> {
  const dir = desktopReleaseDir(config);
  if (!dir) return { ok: false, reason: 'none' };
  const manifestPath = join(dir, DESKTOP_MANIFEST_FILE);
  if (!existsSync(manifestPath)) return readLegacy(dir);
  const pubkey = trustedReleaseKey(config);
  const key = `${mtimeKey(manifestPath)}|${mtimeKey(join(dir, DESKTOP_MINISIG_FILE))}|${pubkey ?? ''}`;
  const hit = cache.get(dir);
  const files = filesKey(dir);
  if (hit && hit.key === key && hit.files === files) return hit.state;
  const state = await readSigned(dir, pubkey);
  if (!state.ok) log?.warn({ reason: state.reason }, 'desktop app release does not verify; none is offered');
  cache.set(dir, { key, state, files });
  return state;
}

const fromSigned = (dir: string, version: string, f: DesktopFile): DesktopRelease => ({
  version,
  fileName: f.name,
  size: f.size,
  sha256: f.sha256,
  file: join(dir, f.name),
  verified: true,
  signed: f.signed === true,
  arch: f.arch,
  kind: f.kind,
});

function fromLegacy(
  state: Extract<DesktopReleaseState, { verified: false }>,
  os: InstallerOs,
): DesktopRelease | null {
  const f = state.legacy.files[os];
  if (!f) return null;
  const file = join(state.dir, f.name);
  try {
    if (!statSync(file).isFile()) return null;
  } catch {
    return null;
  }
  return {
    version: state.version,
    fileName: f.name,
    size: f.size,
    sha256: f.sha256,
    file,
    verified: false,
    signed: false,
    arch: os === 'macos' ? 'universal' : 'x64',
    kind: 'legacy',
  };
}

export interface DesktopPick {
  arch?: 'x64' | 'arm64';
  pkg?: 'deb' | 'rpm';
}

/** The desktop app file a person downloads for one system, or null when none is offered. */
export async function desktopRelease(
  config: ReleaseConfig,
  os: InstallerOs,
  opts: DesktopPick = {},
): Promise<DesktopRelease | null> {
  const state = await loadDesktopRelease(config);
  if (!state.ok) return null;
  if (!state.verified) return fromLegacy(state, os);
  const f = pickDesktopDownload(state.manifest, os, opts);
  return f ? fromSigned(state.dir, state.version, f) : null;
}

/** The other downloads for one system (Linux: deb/rpm, x64/arm64). */
export async function desktopChoices(
  config: ReleaseConfig,
  os: InstallerOs,
): Promise<Array<{ arch: DesktopArch; kind: DesktopFileKind | 'legacy'; size: number }>> {
  const state = await loadDesktopRelease(config);
  if (!state.ok) return [];
  if (!state.verified) {
    const r = fromLegacy(state, os);
    return r ? [{ arch: r.arch, kind: r.kind, size: r.size }] : [];
  }
  return state.manifest.files
    .filter((f) => f.os === os && f.role !== 'update')
    .map((f) => ({ arch: f.arch, kind: f.kind, size: f.size }));
}

/** The release file with this exact name, for `GET /api/desktop/releases/:file` (files of the manifest only). */
export async function desktopReleaseByFile(
  config: ReleaseConfig,
  fileName: string,
): Promise<DesktopRelease | null> {
  if (!DESKTOP_FILE_NAME_PATTERN.test(fileName)) return null;
  const state = await loadDesktopRelease(config);
  if (!state.ok) return null;
  if (state.verified) {
    const f = state.manifest.files.find((x) => x.name === fileName);
    return f ? fromSigned(state.dir, state.version, f) : null;
  }
  for (const os of InstallerOsSchema.options) {
    const r = fromLegacy(state, os);
    if (r && r.fileName === fileName) return r;
  }
  return null;
}
