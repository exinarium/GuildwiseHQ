/**
 * GitHub's command-line tool (gh), pinned. The installer and the runner both install exactly this release into the
 * runner's private space (`<dataDir>/tools/gh/<version>`); it is never put on PATH.
 *
 * Each sha256 is read from the vendor's own `gh_<version>_checksums.txt` with a verified fetch. While a digest is empty
 * that platform is not pinned: nothing is downloaded for it (fail closed) and sign-in shows the "gh missing" state.
 */

export type GhPlatform = 'linux-x64' | 'linux-arm64' | 'darwin-x64' | 'darwin-arm64';

export interface GhPinFile {
  file: string;
  /** Lower-case hex; empty while the digest has not been verified. */
  sha256: string;
}

export interface GhPin {
  version: string;
  files: Record<GhPlatform, GhPinFile>;
}

/** github.com/cli/cli/releases/tag/v2.107.0. */
export const GH_CLI_PIN: GhPin = {
  version: '2.107.0',
  files: {
    'linux-x64': { file: 'gh_2.107.0_linux_amd64.tar.gz', sha256: '' },
    'linux-arm64': { file: 'gh_2.107.0_linux_arm64.tar.gz', sha256: '' },
    'darwin-x64': { file: 'gh_2.107.0_macOS_amd64.zip', sha256: '' },
    'darwin-arm64': { file: 'gh_2.107.0_macOS_arm64.zip', sha256: '' },
  },
};

export const GH_PLATFORMS: readonly GhPlatform[] = ['linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64'];

/** The download url of a pinned file. */
export function ghAssetUrl(pin: GhPin, file: string): string {
  return `https://github.com/cli/cli/releases/download/v${pin.version}/${file}`;
}

/** True when the digest is a real sha256 (64 hex digits). */
export function isPinnedDigest(sha256: string): boolean {
  return /^[0-9a-f]{64}$/.test(sha256);
}

/** The pinned file for a platform and CPU; null when there is none or its digest is not pinned. */
export function ghAsset(platform: string, arch: string, pin: GhPin = GH_CLI_PIN): GhPinFile | null {
  const key = `${platform}-${arch}` as GhPlatform;
  const f = (pin.files as Partial<Record<string, GhPinFile>>)[key];
  if (!f || !isPinnedDigest(f.sha256)) return null;
  return f;
}
