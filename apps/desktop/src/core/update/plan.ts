import {
  type DesktopArch,
  type DesktopFile,
  type DesktopOs,
  type DesktopReleaseManifest,
  isNewer,
  pickDesktopUpdate,
} from '@aom/shared';

export type UpdatePlan =
  | { kind: 'none'; why: 'current' | 'paused' | 'no_file' }
  | { kind: 'update'; version: string; file: DesktopFile };

/** Whether to update, and with which file: only to a newer version (never down, a same-version rebuild is ignored). */
export function planUpdate(
  manifest: DesktopReleaseManifest,
  opts: { current: string; os: DesktopOs; arch: DesktopArch; pkg?: 'deb' | 'rpm'; paused: boolean },
): UpdatePlan {
  if (!isNewer(manifest.version, opts.current)) return { kind: 'none', why: 'current' };
  if (opts.paused) return { kind: 'none', why: 'paused' };
  const file = pickDesktopUpdate(manifest, opts.os, opts.arch, opts.pkg);
  if (!file) return { kind: 'none', why: 'no_file' };
  return { kind: 'update', version: manifest.version, file };
}
