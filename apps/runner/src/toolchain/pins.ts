/**
 * Pinned versions for the user-space stack installs (`user-install.ts`). The checksum of each download comes from the
 * vendor at install time (a `.sha256`/`.sha512` beside the file, or a SHASUMS file), except where the vendor publishes
 * none: then the sha256 is pinned here, read at pin time.
 *
 * Re-pin by reading the vendor's release page; never copy a checksum from a mirror.
 */

/** github.com/astral-sh/uv/releases (read 2026-11-21). */
export const UV_VERSION = '0.13.9';

/** github.com/oven-sh/bun/releases (read 2026-11-21). */
export const BUN_VERSION = '1.4.5';

/**
 * pnpm: what Guildwise installs when no repository pins a safe version, and the floor below which no pnpm is installed
 * or counted as ready. GHSA-jg5c-8mvg-5wph: pnpm >= 12.0.0 < 12.10.0 lets a crafted package version write files outside
 * the store. The tarballs' sha512 is the registry's `dist.integrity` for that exact version, read at install time.
 * Keep PNPM_VERSION equal to the root package.json `packageManager` (a test checks it).
 */
export const PNPM_VERSION = '12.30.1';
export const PNPM_ADVISORY = { id: 'GHSA-jg5c-8mvg-5wph', from: '12.0.0', fixed: '12.10.0' } as const;

/** maven.apache.org/download.cgi (read 2026-11-21). */
export const MAVEN_VERSION = '3.10.1';

/** gradle.org/releases (read 2026-11-21). */
export const GRADLE_VERSION = '9.9.2';

/**
 * Android command-line tools: Google publishes the sha256 only on developer.android.com/studio ("Command line tools
 * only"), so build and checksums are pinned (read 2026-11-21). sdkmanager verifies every later package itself.
 */
export const ANDROID_CMDLINE_TOOLS = {
  build: '15859902',
  files: {
    linux: {
      file: 'commandlinetools-linux-15859902_latest.zip',
      sha256: '4e4c464f145a7512b57d088ac6c278c03c9eea610886b35a5e0804e74eedf583',
    },
    'darwin-x64': {
      file: 'commandlinetools-mac_x86_64-15859902_latest.zip',
      sha256: 'c5a6378ab5cf7e0d5701921405115befff13e9ff7417fb588389338f8bd050f3',
    },
    'darwin-arm64': {
      file: 'commandlinetools-mac_arm64-15859902_latest.zip',
      sha256: '835b62a26162b229b441d1f6d4680383815a270809eb33522c0d480fa5002c4e',
    },
  },
} as const;

/**
 * yt-dlp (video transcripts, `extras.ts`): the standalone builds, pinned with the sha256 from the vendor's own
 * SHA2-256SUMS of that release (github.com/yt-dlp/yt-dlp/releases/tag/2026.10.26, read 2026-11-21; the same digests
 * GitHub lists for the assets). `yt-dlp_macos` is a universal build (Intel and Apple silicon). Sites change, so runner
 * releases bump this pin; the doctor names the update command when an installed copy is older.
 */
export const YTDLP = {
  version: '2026.10.26',
  files: {
    linux: {
      file: 'yt-dlp_linux',
      sha256: '767ba9dce7052aa196f8b12652f433d76de128ba168966fa84b6394d5e6c6795',
    },
    'linux-arm64': {
      file: 'yt-dlp_linux_aarch64',
      sha256: 'e87e9533e89fe5889abaa21f5114dfe7756d6aa6219b83551add04d48b18e483',
    },
    darwin: {
      file: 'yt-dlp_macos',
      sha256: '0f922c15ccc0b83eefa1c8bc9104e434318c4bf16e408e1ee93b7745a6efe0aa',
    },
  },
} as const;

/**
 * Playwright's Chrome Headless Shell (the browser a headless Playwright launch uses; Chrome for Testing builds served by
 * cdn.playwright.dev). Neither Playwright nor Chrome for Testing publishes a checksum, so the sha256 of each file is pinned
 * here, read at pin time: download the file from cdn.playwright.dev AND from
 * storage.googleapis.com/chrome-for-testing-public, and pin it only when the two digests agree.
 *
 * `versions`: Playwright `x.y` (or an exact `x.y.z` override) -> browser revision, from that release's
 * `playwright-core/browsers.json` (`chromium-headless-shell`). `builds`: revision -> the download per platform
 * (`<platform>-<arch>`). A platform with no file entry is reported as "not managed" and nothing is downloaded for it.
 * Every entry must carry a verified 64-hex sha256; never add one with a placeholder digest.
 *
 * Pinned 2026-12-05 for 158.0.8127.18 (revision 1254): linux-x64, linux-arm64, darwin-x64 and darwin-arm64. Both hosts
 * were read and agreed for every platform; the owner approved the four digests on GWP-69. A platform with no entry
 * (for example win32-x64) is not managed. To pin another platform or revision, repeat the two-host check and add an entry
 * with the matching `path` and `dir`.
 */
export const PLAYWRIGHT_CHROMIUM: {
  versions: Record<string, string>;
  builds: Record<
    string,
    {
      browserVersion: string;
      files: Record<string, { path: string; dir: string; sha256: string }>;
    }
  >;
} = {
  versions: { '1.65': '1254' },
  builds: {
    '1254': {
      browserVersion: '158.0.8127.18',
      files: {
        'linux-x64': {
          path: 'linux64/chrome-headless-shell-linux64.zip',
          dir: 'chrome-headless-shell-linux64',
          sha256: '18352d22cb0cdf520cbff2ad8c41391f0e02a72886cb53b0fde4bdfc4bd075d6',
        },
        'linux-arm64': {
          path: 'linux-arm64/chrome-headless-shell-linux-arm64.zip',
          dir: 'chrome-headless-shell-linux-arm64',
          sha256: 'b136462898353d94c7fab50f9cdaa6d8f0d4c190153916936aa0a03353a26bf2',
        },
        'darwin-x64': {
          path: 'mac-x64/chrome-headless-shell-mac-x64.zip',
          dir: 'chrome-headless-shell-mac-x64',
          sha256: '81d6496c4e9b7c6a9f8d9cb18beef47d7da8eb235d1d5089f7385d19c1e378be',
        },
        'darwin-arm64': {
          path: 'mac-arm64/chrome-headless-shell-mac-arm64.zip',
          dir: 'chrome-headless-shell-mac-arm64',
          sha256: 'f34261d2aad94fb71b336597acabf20166ee5a2f14926c731f33d04c5da6cd3f',
        },
      },
    },
  },
};
