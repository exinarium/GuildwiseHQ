import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { type InstallerOs, InstallerOsSchema } from '@aom/shared';
import { z } from 'zod';
import type { Config } from '../config.ts';
import { releaseDir } from './release.ts';

/**
 * The desktop app this server offers: `<desktopReleaseDir>/latest.json` =
 * `{ version, files: { windows|macos|linux: { name, size, sha256 } } }`, with the named files next to it. The directory
 * is `AOM_DESKTOP_RELEASE_DIR`, else `desktop/` in the runner release directory. No manifest: no desktop app download
 * (the page shows the terminal installer only).
 */
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;

const DesktopFileSchema = z.object({
  name: z.string().regex(FILE_NAME),
  size: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});

export const DesktopReleaseManifestSchema = z.object({
  version: z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/),
  files: z.partialRecord(InstallerOsSchema, DesktopFileSchema),
});

export interface DesktopRelease {
  version: string;
  fileName: string;
  size: number;
  sha256: string;
  /** Absolute path of the file. */
  file: string;
}

export function desktopReleaseDir(
  config: Pick<Config, 'runnerReleaseDir' | 'desktopReleaseDir'>,
): string | null {
  if (config.desktopReleaseDir) return resolve(config.desktopReleaseDir);
  const runner = releaseDir(config);
  return runner ? join(runner, 'desktop') : null;
}

function manifest(dir: string): z.infer<typeof DesktopReleaseManifestSchema> | null {
  const path = join(dir, 'latest.json');
  if (!existsSync(path)) return null;
  try {
    const parsed = DesktopReleaseManifestSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** The desktop app file for one system, or null when none is published (or the file is missing). */
export function desktopRelease(
  config: Pick<Config, 'runnerReleaseDir' | 'desktopReleaseDir'>,
  os: InstallerOs,
): DesktopRelease | null {
  const dir = desktopReleaseDir(config);
  if (!dir) return null;
  const m = manifest(dir);
  const f = m?.files[os];
  if (!m || !f) return null;
  const file = join(dir, f.name);
  try {
    if (!statSync(file).isFile()) return null;
  } catch {
    return null;
  }
  return { version: m.version, fileName: f.name, size: f.size, sha256: f.sha256, file };
}

/** The release that holds a file name, for `GET /api/desktop/releases/:file`. */
export function desktopReleaseByFile(
  config: Pick<Config, 'runnerReleaseDir' | 'desktopReleaseDir'>,
  fileName: string,
): DesktopRelease | null {
  if (!FILE_NAME.test(fileName)) return null;
  for (const os of InstallerOsSchema.options) {
    const r = desktopRelease(config, os);
    if (r && r.fileName === fileName) return r;
  }
  return null;
}
