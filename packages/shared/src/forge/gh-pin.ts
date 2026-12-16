/**
 * GitHub's command-line tool (gh), pinned. The installer and the runner both install exactly this release into the
 * runner's private space (`<dataDir>/tools/gh/<version>`); it is never put on PATH.
 *
 * Each sha256 is read from the vendor's own `gh_<version>_checksums.txt` with a verified fetch. A platform whose digest
 * is empty or malformed is not pinned: nothing is downloaded for it (fail closed) and sign-in shows the "gh missing" state.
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
    'linux-x64': {
      file: 'gh_2.107.0_linux_amd64.tar.gz',
      sha256: '3ff57ee1d323cf8ccb836f8fa4e59b9490aec0ebf596478e90f2ddd796bbb270',
    },
    'linux-arm64': {
      file: 'gh_2.107.0_linux_arm64.tar.gz',
      sha256: '2aa49071b5cc4665ae6f3af7d513f874fa9a648daf0aa4107f0630444ffbca1f',
    },
    'darwin-x64': {
      file: 'gh_2.107.0_macOS_amd64.zip',
      sha256: 'fdaeb8bc75e2af94ef5beb57723c9d7521e546070479dffa370f98de95f006be',
    },
    'darwin-arm64': {
      file: 'gh_2.107.0_macOS_arm64.zip',
      sha256: '91e143fc21df77ec3130b7e68711f71075dd6aae330296f25fc8819a2f574fbe',
    },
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
