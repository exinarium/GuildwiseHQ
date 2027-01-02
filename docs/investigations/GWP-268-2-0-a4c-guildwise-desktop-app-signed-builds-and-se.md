# GWP-268 (2.0 A4c): Guildwise desktop app: signed builds and self-update for Windows, macOS and Linux

Design report. First written on `development` at `bac67e06c`, before A4a and A4b landed. **Revised on `d132c5b83`**,
after A4a (GWP-266) and A4b (GWP-267) landed: section 9 records which assumptions held. The changes are in
section 5 (A4b already shipped the release reader, the routes and the web download block, so this card builds on
them and adds no second route), in 4.2 and 6.2 (the owner's answer on Windows signing: build unsigned for testing
for now), and small path corrections in section 6.

## 1. The question

How does the desktop app from A4a become a set of signed downloads, served by the Guildwise server, that update
themselves safely? The decisions this card needs:

1. Where and how each system's package is built and signed, and where the signing secrets live.
2. Which Linux package format, and how a user can check it.
3. How the server knows the current app version and serves the per-system downloads that the Add workstation page
   links to, with the A4b token on the link.
4. How the app checks, downloads, verifies and installs an update, and refuses a bad one.
5. Whether the app updates the runner (requirement 4).
6. What the help page says.

## 2. Findings

### 2.1 How runner releases work today

- **Signing is offline, by the owner.** `scripts/sign-runner-release.sh` signs `manifest.json` with minisign on the
  owner's machine ("never on the DevBox, a server or CI"). The trusted comment is `guildwise-runner <version>`. The
  public key is in `apps/runner/release-key/guildwise-runner-release.pub` and in
  `packages/shared/src/security/release-key.ts` (`OFFICIAL_RUNNER_RELEASE_PUBKEY`, key id `0403EF6CE164E7D8`).
- **The server gets the release at image build time.** `scripts/runner-release.sh official|own-key|dev <out>` downloads
  the signed assets from the core GitHub release (`v<version>`), checks them with `minisign -V` and the manifest's
  sha256, and copies them to `/app/release` (Dockerfile stage `runner-release`). Self-hosters use `own-key` with
  `AOM_RUNNER_RELEASE_PUBKEY`.
- **The server serves the release.** `apps/server/src/installer/release.ts` lists the releases (`listReleases`), verifies
  them (`verifyMinisign`, `verifyServedRelease`) and picks the trusted key (`trustedReleaseKey`).
  `routes/installer.ts` serves `/api/runner/releases/:file` (manifest, minisig, tgz, with an `x-runner-updates-paused`
  header) and the legacy `/api/runner/release`.
- **The platform kill switch.** `platform_settings` key `runners.auto_update_paused` is set through
  `GET/PUT /api/platform/runner-updates`. `runnerUpdateSettings` returns `RunnerUpdateSettings {paused, updatedAt,
  latestVersion}` (`packages/shared/src/api/installer.ts`).
- **The runner updater.** `apps/runner/src/update` runs once a day: fetch and verify (`fetchVerifiedRelease`: minisign,
  floor, no downgrade), stage, wait for idle, switch `current`, restart. It then holds the new version on probation
  with rollback, and supports a safe-mode pin and the kill switch. `minisign.ts` verifies with `node:crypto` only.
- **CI.** `.github/workflows/ci.yml` is fork-safe: `pull_request` trigger, read-only token, no secrets. A4a added a
  `desktop` job (ubuntu-24.04, macos-15, windows-2025) that runs the desktop unit tests and packages **unsigned**
  (`CSC_IDENTITY_AUTO_DISCOVERY=false`). There is no release workflow. All actions are pinned to a full SHA.
- **The terminal installer.** Linux supports apt, dnf and pacman (`templates/linux.sh`); there are also macOS and
  Windows (WSL2) scripts.

### 2.2 What A4a and A4b landed (checked on `d132c5b83`)

- **A4a `apps/desktop`**: Electron 39 + electron-builder 26, `version` `0.0.0`. `src/core/` is plain TypeScript
  (controller, `elevate.ts` with `elevate(os, spawn, cmd, prompt)` for pkexec/osascript/UAC, `tray-model.ts`,
  `words.ts` with `// undrawn` marks, `installer.ts`, `app-api-client.ts`, `pairing.ts`, `link-pairing.ts`).
  `src/main/index.ts` holds the window, tray, IPC and polling. The runner app API is `/app/v1` (`APP_API_PREFIX`),
  `GET status` returns `AppStatus {version, instance, runnerUser, paired, computerName, organizations}`.
- **A4a `electron-builder.yml`**: `appId com.guildwisehq.app`, `productName Guildwise`, `linux: [AppImage, deb]`,
  `mac: [dmg, zip]` with `identity: null`, `win: [nsis]`, plus A4b's `protocols: [{name: Guildwise, schemes:
  [guildwise]}]`. No secrets.
- **A4b token path**: the web page mints a one-time link (`POST /api/workstations/desktop-links`), sends the browser to
  `GET /desktop/download/:os?token=`, which notes the download, never spends the token and answers **302** to the
  token-free `/api/desktop/releases/<fileName>`. The token reaches the installed app through the
  `guildwise://connect?server=&token=` deep link ("Open the Guildwise app"). **The installer bytes are never changed.**
- **A4b release source**: `apps/server/src/installer/desktop-release.ts` reads an **unsigned**
  `<desktopReleaseDir>/latest.json` = `{version, files: {windows|macos|linux: {name, size, sha256}}}` (one file per
  system, the sha256 is not checked). `desktopReleaseDir` = `AOM_DESKTOP_RELEASE_DIR`, else `<runnerReleaseDir>/desktop`.
  Exports: `desktopReleaseDir`, `desktopRelease(config, os)`, `desktopReleaseByFile(config, name)`. Callers: the routes
  and `commands/desktop-link.ts` (`createDesktopLink`).
- **A4b routes** (`routes/installer.ts`): `GET /api/desktop/release/:os` → `DesktopReleaseResponse {available, version,
  size}` (`packages/shared/src/api/desktop-link.ts`); `GET /desktop/download/:os` (302); `GET /api/desktop/releases/:file`
  (streams a file named in `latest.json`).
- **A4b web**: `components/workstations/DesktopAppDownload.tsx` with `desktop-app-words.ts` (fr-03 words including
  "{size} MB, signed by Guildwise."), mounted by `AddWorkstationWizard.tsx` above the terminal installer; hidden when
  `available` is false. `useDesktopRelease(os)` in `api/queries/workstations.ts`.
- **A4b tests that depend on this layout**: `apps/server/test/desktop-link.test.ts` (writes `desktop/latest.json` with
  `Guildwise-0.2.0.AppImage`), `apps/web/src/test/desktop-app-download.test.tsx`, and the E2E fixture in
  `e2e/global-setup.ts` (writes an unsigned `latest.json` with stand-in files and `sha256: 'a'.repeat(64)`) used by
  `e2e/tests/desktop-link.spec.ts`. The E2E files cannot be changed by the builder, so this design keeps them working
  unchanged (5.1).
- **A4b §8 asks A4c** to keep the `protocols` entry, publish with fixed token-free file names, and set
  `GUILDWISE_TRUSTED_SERVERS` (the official origin) at build time (read in `src/core/link-pairing.ts`).

### 2.3 The drawn words

| Board | Words |
|---|---|
| fr-03 | "Guildwise for Windows", "We think this computer runs Windows. 84 MB, signed by Guildwise.", "Download and open", "Not this computer's system?" with Windows · macOS · Linux, and "It already knows you / The download is tied to this sign-in. No code to copy." |
| fr-08 | "Six checks passed. The app sits in your system tray and keeps itself up to date." |
| s-03 / s-04 | "Guildwise app", "2.0.0, updates itself" |

**Not drawn:** an update being ready, an update applied, an update refused, and an update failed. Section 6.5 gives
proposed words. As the owner decided for B4 and B6 (ledger fcf7c081), they live in the app's `src/core/words.ts`,
marked `// undrawn`.

### 2.4 Platform facts (web check, December 2026)

- **Windows.**
  - An EV certificate no longer gets instant SmartScreen reputation; Microsoft removed that in 2024.
  - New OV certificates must sit on an HSM or a cloud signing service, so a `.pfx` in a CI secret is no longer possible
    for a new certificate.
  - Microsoft's **Azure Artifact Signing** (formerly Trusted Signing) is the cheapest cloud route. electron-builder
    supports it directly (`win.azureSignOptions`), and it can authenticate from GitHub Actions with OIDC.
  - Reputation still builds per file over time. A signed installer shows **"Guildwise" as the verified publisher**
    instead of "Unknown publisher". The first downloads of a new build can still show "Windows protected your PC" until
    reputation builds (risk R1).
- **macOS.**
  - Developer ID signing plus notarization (`notarytool`) plus a stapled ticket lets Gatekeeper open the app with no
    "unidentified developer" block.
  - Every app downloaded from the internet, notarized ones included, still gets the standard first-open confirmation.
    That is a confirmation, not a block (risk R2).
- **Linux.**
  - **AppImage is a poor fit on Ubuntu 24.04.** It needs `libfuse2t64`, which a clean desktop does not have, and
    Electron's sandbox in an AppImage fails under the AppArmor user-namespace restriction unless it runs with
    `--no-sandbox`, which we must not do.
  - **A `.deb` works.** It installs `chrome-sandbox` setuid root and can ship an AppArmor profile.
  - `.deb` and `.rpm` files are usually not signed one by one; signing happens at the repository level. A checksum
    inside a signed manifest is the practical "signature the user can check".

## 3. Options compared

### 3.1 Who signs what

| | A. Everything in CI | **B. CI signs the OS packages; the owner signs the update manifest offline** | C. Everything on the owner's machine |
|---|---|---|---|
| Windows / macOS signing | CI (cloud HSM, Apple certificate) | CI | Owner needs a Mac, a Windows signing setup and notarization locally |
| Update authority | A key in CI | **The existing offline runner release key** | Offline key |
| What a CI compromise can do | Ship a malicious app update | Can produce signed binaries, but **cannot make an app accept them as an update** without the offline signature | Nothing |
| Fits the current release process | New process | Same release step the owner already does for the runner | Heavy manual work |

**Decision: B.**

- Windows Authenticode, Apple Developer ID and notarization secrets live in a GitHub **environment** secret store,
  scoped to a release-only workflow (requirement 1).
- The **update manifest** is signed with the existing runner release key, on the owner's machine.
- The app accepts an update only when **both** hold: the minisign signature over the manifest is good, and the OS
  signature is from the same publisher as the running app (6.2).

### 3.2 How the app updates itself

| | electron-updater (`latest.yml`, sha512) | **Own small updater: minisign manifest, per-OS apply** |
|---|---|---|
| Authenticity | sha512 from a yml served by the same server; on Linux no signature check at all; minisign needs a custom Provider | One signed manifest, the runner's minisign pattern, verified **before** any install step |
| Install mechanics | Ready-made | Windows: signed NSIS installer silently. macOS: verify, then swap the bundle. Linux: `pkexec apt-get/dnf install` |
| "Bad signature → keep old version" | Partly implicit | Explicit: nothing is handed to an installer until the gate passes |
| Dependencies | +electron-updater, builder-util-runtime | none (node built-ins, `@aom/shared`) |

**Decision: our own updater** in `apps/desktop/src/core/update/`.

### 3.3 Linux package format

| | AppImage | **.deb + .rpm** | Flatpak / Snap |
|---|---|---|---|
| Clean Ubuntu 24.04 | Needs libfuse2t64, the sandbox breaks | Works | Sandbox stops pkexec/systemctl on the host |
| Opens without a terminal | Needs "Allow executing as program" | Double-click opens Software / App Center | Store |

**Decision:**

- Ship `guildwise_<v>_amd64.deb`, `guildwise_<v>_arm64.deb`, `guildwise-<v>.x86_64.rpm`, `guildwise-<v>.aarch64.rpm`.
  The AppImage target is removed from `electron-builder.yml`. A4b's runtime AppImage scheme registration stays in the
  code (harmless; it only runs when `$APPIMAGE` is set).
- They are **checksummed in the signed manifest**: the page shows the SHA-256, and `SHA256SUMS` is served next to them.
- pacman (Arch) users keep the terminal installer. Noted in the card thread, not in the backlog.
- No GPG/rpmsign in this card.

### 3.4 Where the server gets the installers

- **Option 1, in the app image.** Adds about 450 MB to every image.
- **Option 2: a read-only directory mounted into the app** (`AOM_DESKTOP_RELEASE_DIR`, which A4b already reads),
  filled by a verify-only script on the host.
- **Option 3: redirect to the GitHub release.** Self-hosted servers would depend on github.com.

**Decision: option 2.** An empty or missing directory means "no desktop release": the page shows the terminal installer
exactly as today (A4b already behaves so).

### 3.5 Does the app update the runner? (requirement 4)

**Decision: no.** The runner keeps its own updater unchanged (signed manifest, idle wait, probation and rollback,
safe-mode pin, kill switch, `MIN_TRUSTED_RUNNER` floor). Reasons: terminal-installed runners have no app and must keep
updating; a second updater would bypass the pin and the probation; the app reaches the runner only through the
versioned `/app/v1` API, so the two move independently. The app **shows** the runner's version and update state:
`AppStatus` gets an optional `update` field (the runner's `UpdateStatus`). Recorded in the help page and in
`docs/RUNNER.md` "Updates".

## 4. Design: release pipeline

### 4.1 Versioning and tags

- The app version is `version` in `apps/desktop/package.json` (today `0.0.0`). The first release is `2.0.0`, matching
  the drawn "2.0.0, updates itself"; test builds use `2.0.0-test.<n>` (the version pattern allows a pre-release).
- The app is released independently of the server, under the tag `desktop-v<version>`.
- `src/core/version.ts` exports `DESKTOP_VERSION`, injected at build time from package.json (tsup `define`); a test
  keeps the two equal.

### 4.2 `.github/workflows/desktop-release.yml` (new; ci.yml's `desktop` job stays and keeps packaging unsigned)

```yaml
on:
  workflow_dispatch: { inputs: { version: { required: true } } }
  push: { tags: ['desktop-v*'] }
permissions: { contents: read }
jobs:
  windows:  { runs-on: windows-2025, environment: desktop-release, permissions: { id-token: write, contents: read } }
  macos:    { runs-on: macos-15,     environment: desktop-release }
  linux:    { strategy: { matrix: { runner: [ubuntu-24.04, ubuntu-24.04-arm] } }, runs-on: ${{ matrix.runner }} }
  manifest: { needs: [windows, macos, linux], permissions: { contents: write }, environment: desktop-release }
```

**Workflow rules:** never `pull_request` or forks; the `desktop-release` environment has the owner as required
reviewer and holds the secrets; every action pinned to a full SHA; each build job checks that the tag version equals
`apps/desktop/package.json`. Every job sets `GUILDWISE_DEFAULT_SERVER` and `GUILDWISE_TRUSTED_SERVERS` (environment
variables, the official origin) at build time, as A4b §8 asks.

**Signing is switched by configuration (owner decision, 2026-12-16: "Build unsigned for testing, and I'll decide
before the desktop app's first release").** Each OS job has a `signed` flag computed in a first step:

- Windows: `signed = vars.WIN_SIGNING_ENDPOINT != ''`. macOS: `signed = secrets.MAC_CSC_LINK != ''`.
- **Not signed** (today): the job builds with `CSC_IDENTITY_AUTO_DISCOVERY=false` (macOS ad-hoc as A4a does), skips the
  signing and notarization verify steps, and names nothing differently. The `manifest` job writes `"signed": false` for
  those files (4.3) and adds "Unsigned test build" to the draft release title. The Linux jobs are the same either way.
- **Signed**: the steps below. A tag without a `-` pre-release part (a real release such as `desktop-v2.0.0`) **fails**
  in the `manifest` job when any Windows or macOS file is unsigned, so an unsigned build can never be released as the
  official version by accident.

**The jobs:**

- **windows**
  1. `pnpm install --frozen-lockfile`, `pnpm --filter @aom/desktop build`.
  2. `electron-builder --win nsis --x64`, with `win.azureSignOptions` (endpoint, account, certificate profile from
     environment **variables**) when signed; `azure/login` with OIDC, no client secret.
  3. Verify (signed only): `signtool verify /pa /v` on `Guildwise-Setup-<v>-x64.exe` **and** the unpacked
     `Guildwise.exe`; fail unless the signer subject equals `vars.WIN_PUBLISHER_NAME`.
  - Alternative route (still the owner's choice, section 10 Q1): an OV certificate in a cloud HSM through a custom
    `win.sign` script reading credentials from environment secrets only. The verify step is the same.
- **macos**
  1. Universal (x64+arm64) `.app`; when signed: `CSC_LINK`/`CSC_KEY_PASSWORD` (Developer ID Application `.p12` base64
     and password, environment secrets), `mac.notarize` with an App Store Connect API key (`APPLE_API_KEY` .p8,
     `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`), `hardenedRuntime: true`, entitlements in
     `apps/desktop/build/entitlements.mac.plist` (allow-jit and allow-unsigned-executable-memory only).
  2. Outputs: `Guildwise-<v>-universal.dmg` (first download) and `Guildwise-<v>-universal-mac.zip` (update payload).
  3. Signed only: notarize and staple the **dmg** too (`xcrun notarytool submit --wait`, `xcrun stapler staple`).
  4. Verify (signed only): `codesign --verify --deep --strict --verbose=2 Guildwise.app`; `spctl --assess --type execute
     -vv Guildwise.app`; `xcrun stapler validate Guildwise.app`; `spctl --assess --type open --context
     context:primary-signature -vv <dmg>`; `xcrun stapler validate <dmg>`; `codesign -dv` TeamIdentifier equals
     `vars.APPLE_TEAM_ID`.
  5. The temporary keychain is deleted in an `if: always()` step.
- **linux** (x64 and arm64)
  1. Install `rpm` (`apt-get install -y rpm`) so electron-builder can build the rpm, then
     `electron-builder --linux deb rpm`. The CI `desktop` job needs the same `rpm` install once the targets change.
  2. The deb keeps `chrome-sandbox` at root 4755 and installs the AppArmor profile from
     `apps/desktop/build/linux/guildwise.apparmor` (`linux.appArmorProfile` if electron-builder 26 supports it, else the
     `afterInstall` template).
  3. Verify: `dpkg-deb --info` / `rpm -qip` name `guildwise` and the version.
- **manifest**
  1. Download all artifacts.
  2. `node scripts/desktop-manifest.mjs <dir>` writes `desktop-manifest.json` (unsigned) and `SHA256SUMS`.
  3. Create a **draft** GitHub release `desktop-v<v>` with every file. Nothing is public until the owner signs.

**Owner release step** (new "Desktop app release" subsection in `docs/SELF-HOSTING.md` and the release-order docs):

1. Download `desktop-manifest.json` from the draft.
2. Run `scripts/sign-desktop-release.sh desktop-manifest.json` (as the runner script, trusted comment
   `guildwise-desktop <version>`, verifies with the `.pub` afterwards).
3. Upload `desktop-manifest.json.minisig` and publish the release.

For unsigned **test** builds the same step works with a test minisign key: the tester signs with it, the server uses
`own-key` with `AOM_RUNNER_RELEASE_PUBKEY`, and the test app is built with `GUILDWISE_DESKTOP_RELEASE_PUBKEY` (6.1).
Never the repository's test fixture key.

**Secrets** (DevOps sets them up after the owner's decision; never in the repository):

| Kind | Names |
|---|---|
| Secrets | `MAC_CSC_LINK`, `MAC_CSC_KEY_PASSWORD`, `APPLE_API_KEY`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER` |
| Azure OIDC | federated credential, no secret |
| Variables (not secret) | `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID`, `WIN_SIGNING_ENDPOINT`, `WIN_SIGNING_ACCOUNT`, `WIN_CERT_PROFILE`, `WIN_PUBLISHER_NAME`, `APPLE_TEAM_ID`, `GUILDWISE_DEFAULT_SERVER`, `GUILDWISE_TRUSTED_SERVERS` |

**Guards:** `.gitleaks.toml` and `.gitignore` gain `*.p12`, `*.pfx`, `*.p8`, `*.key`, `*.minisign` rules. A unit test
asserts the repository has no such file and `electron-builder.yml` has no `password` or `cscLink` value.

### 4.3 The signed manifest (`packages/shared/src/desktop/release.ts`)

```ts
export const DESKTOP_OS = ['windows', 'macos', 'linux'] as const;   // same values as InstallerOsSchema
export const DesktopFileSchema = z.object({
  name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/),      // same rule as A4b's FILE_NAME
  os: z.enum(DESKTOP_OS),
  arch: z.enum(['x64', 'arm64', 'universal']),
  kind: z.enum(['nsis', 'dmg', 'mac-zip', 'deb', 'rpm']),
  role: z.enum(['download', 'update', 'both']),   // nsis/deb/rpm: both; dmg: download; mac-zip: update
  size: z.number().int().positive(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  signed: z.boolean(),                            // OS code signature applied in CI (false for test builds)
});
export const DesktopReleaseManifestSchema = z.object({
  product: z.literal('guildwise-desktop'),        // domain separation from the runner manifest
  version: z.string().regex(RELEASE_VERSION_PATTERN_SOURCE),
  releasedAt: z.iso.datetime(),
  minVersion: z.string().optional(),               // reserved, not used in 2.0.0
  files: z.array(DesktopFileSchema).min(1).max(16),
}).strict();
export const DESKTOP_MANIFEST_FILE = 'desktop-manifest.json';
export const DESKTOP_MINISIG_FILE = 'desktop-manifest.json.minisig';
export const DESKTOP_TRUSTED_COMMENT = (v: string) => `guildwise-desktop ${v}`;
```

- Name clash: A4b's `desktop-release.ts` exports a local `DesktopReleaseManifestSchema` for `latest.json`. Rename the
  server one to `LegacyDesktopManifestSchema` (it is not exported from shared and has no other user).
- **Move minisign verification into shared.** The runner (`apps/runner/src/update/minisign.ts`) and the server
  (`installer/release.ts verifyMinisign`) each have a copy. Move one implementation (node:crypto only) into
  `packages/shared/src/security/minisign.ts` and leave both old exports as re-exports, so runner and server code and
  tests do not change.
- **Trusted comment.** The desktop check requires the trusted comment to equal `DESKTOP_TRUSTED_COMMENT(version)`, so
  a runner manifest signature can never be replayed as a desktop one.
- **Shared version compare.** `compareVersions` / `isNewer` move to shared the same way (runner `semver.ts` re-exports).

### 4.4 Server-side fetch script: `scripts/desktop-release.sh official|own-key <out-dir>`

- Runs on the host, only **verifies**, mirroring `runner-release.sh`.
- `official`: download `desktop-manifest.json`, its `.minisig` and every listed file from
  `.../releases/download/desktop-v<v>/` (`DESKTOP_VERSION` env), `minisign -V` with the embedded key, require the
  trusted comment, `sha256sum -c` each file, copy into `<out-dir>`.
- `own-key`: verify a local directory with `AOM_RUNNER_RELEASE_PUBKEY`.
- The directory holds exactly one release; the script removes a leftover `latest.json` so the signed manifest is the
  only source (5.1). The app never downgrades.
- Tested like `runner-release-scripts.test.ts`, with the fixture key from `apps/runner/test/fixtures/minisign`.
  **Never use the fixture key as a release key.**

**Deploy wiring:** `docker-compose.prod.yml` gains on `app`
`volumes: - ${AOM_DESKTOP_RELEASE_HOST_DIR:-./desktop-release}:/app/desktop-release:ro` and
`AOM_DESKTOP_RELEASE_DIR=/app/desktop-release`. The Dockerfile only sets that env default; the image does not grow.
Guildwise-Cloud's compose needs the same mount: a DevOps step in that repository, named in the handoff.

## 5. Design: server and web (revised: built on A4b's code, no second route)

### 5.1 `apps/server/src/installer/desktop-release.ts` (A4b's file, extended)

Two sources in `desktopReleaseDir(config)` (A4b's function, unchanged, including the `<runnerReleaseDir>/desktop`
default):

1. **Signed**: `desktop-manifest.json` + `.minisig`. Verify with `trustedReleaseKey(config)` and the trusted comment,
   parse with the strict shared schema, check that each file exists with the right size and sha256 (export
   `sha256File` from `release.ts`, cache keyed by `size:mtime`). Result `verified: true`. The whole result is cached
   until the manifest's or minisig's mtime changes, so a new release is picked up without a restart.
2. **Legacy, unverified**: A4b's `latest.json`, read exactly as today, **only when no `desktop-manifest.json` exists**.
   Result `verified: false`. It keeps A4b's unit test and the E2E fixture (`e2e/global-setup.ts`) working unchanged,
   and it is how a developer serves a hand-made test package. It never feeds the app's updater.

- A `desktop-manifest.json` that is present but fails any check means **no desktop release at all** (no fallback to
  `latest.json`). The reason is logged once per mtime and shown to the platform admin (5.3).
- API, keeping A4b's names and callers:

```ts
export interface DesktopRelease {            // A4b's shape, extended
  version: string; fileName: string; size: number; sha256: string; file: string;
  verified: boolean; arch: 'x64'|'arm64'|'universal'; kind: DesktopFileKind | 'legacy';
}
export type DesktopReleaseState =
  | { ok: true; verified: boolean; version: string; manifest?: DesktopReleaseManifest; dir: string }
  | { ok: false; reason: 'none'|'no_trusted_key'|'bad_signature'|'bad_manifest'|'missing_file'|'bad_file' };
export async function loadDesktopRelease(config): Promise<DesktopReleaseState>;
export async function desktopRelease(config, os, opts?: { arch?: 'x64'|'arm64'; pkg?: 'deb'|'rpm' }): Promise<DesktopRelease | null>;
export async function desktopReleaseByFile(config, name): Promise<DesktopRelease | null>;   // files in the manifest only
```

- `desktopRelease` becomes **async** (the sha256 check). Its three callers (`routes/installer.ts` twice,
  `commands/desktop-link.ts`) add `await`; nothing else changes for them. It returns the `role: download|both` file:
  Linux defaults to `deb` + `x64`, macOS the universal dmg, Windows x64 nsis. With the legacy source, `opts` are
  ignored (one file per system, as today).

### 5.2 Routes (A4b's three routes, extended; no new download route)

| Route (A4b) | Change in this card |
|---|---|
| `GET /api/desktop/release/:os` | Query `?arch=x64\|arm64&pkg=deb\|rpm`. `DesktopReleaseResponseSchema` gains optional fields `verified: boolean`, `sha256: string\|null`, `fileName: string\|null`, `autoUpdatePaused: boolean`, `choices: [{arch, kind, size}]` (Linux: the deb/rpm × x64/arm64 that exist). Additive: A4b's `available/version/size` keep their meaning. |
| `GET /desktop/download/:os` | Also takes `?arch=&pkg=` and passes them to `desktopRelease`. Still never spends the token and still answers 302 to the token-free file. **Never alters bytes.** |
| `GET /api/desktop/releases/:file` | Also serves, from the **verified** source only: `desktop-manifest.json` (with `x-desktop-updates-paused: true\|false`), `desktop-manifest.json.minisig`, and `SHA256SUMS` (rendered from the verified manifest). Files are matched by exact name against the manifest; nothing else on disk is reachable. Used by the app's updater. |

- The web `useDesktopRelease(os)` query key gains arch/pkg.
- No route logs the token (A4b's redaction already covers `?token=`).

### 5.3 Version next to the runner release settings (requirement 2)

- `RunnerUpdateSettingsSchema` gains optional `desktop: {latestVersion: string|null, verified: boolean, reason:
  string|null}`, filled by `runnerUpdateSettings` from `loadDesktopRelease`. Additive.
- The platform Runners page and `BuildSettings.tsx` show one line: "Guildwise app {version}", "Guildwise app {version}
  (test build, not verified)" for the legacy source, or the plain reason when a signed manifest does not verify.
- **The kill switch covers the app too.** When `runners.auto_update_paused` is on, the manifest is served with
  `x-desktop-updates-paused: true` and the release answer has `autoUpdatePaused: true`; apps keep their version. The
  help text says it pauses "runner and app updates".

### 5.4 Web (`DesktopAppDownload.tsx` and `desktop-app-words.ts`, A4b's files)

A4b's block already has the fr-03 title, "Download and open", "Not this computer's system?" and the tiles, and is
hidden when there is no release. This card adds:

- **Honest sub-line.** `sub(os, sizeMb)` stays for `verified: true` ("… signed by Guildwise."). For `verified: false`
  or absent use the undrawn `subTest(os, sizeMb)` = "We think this computer runs {OS}. {size} MB, a test build that is
  not signed." The web unit test that expects the drawn line gets `verified: true` in its mock.
- **OS guess.** A4b's wizard picks `os`; if it has no guess from the browser, add a pure `guessOs()`
  (`navigator.userAgentData?.platform ?? navigator.userAgent`), unit-tested, used for the wizard's initial `os`.
- **Linux choice.** Under the button: `.deb (Ubuntu, Debian)` / `.rpm (Fedora)` and x64 / Arm (undrawn), from
  `choices`; the chosen `arch/pkg` go to the release query and to the download URL A4b's mutation returns (append
  `&arch=&pkg=` to `downloadUrl` in the component, or pass them in `CreateDesktopLinkRequest` so the server builds the
  URL; the builder picks one, the token stays in memory only as A4b requires).
- **Checksum.** The undrawn line "SHA-256: {first 16}…" with a copy button for the full value, all systems, verified
  releases only.
- `RunnerUpdateBadge.tsx` is unchanged: it shows runner updates only.

## 6. Design: the app (`apps/desktop`)

### 6.1 Build configuration

- **`electron-builder.yml`** (A4a's file). This card changes the targets and adds, keeping A4b's `protocols` entry:
  - `win: { target: nsis }` with `nsis: { oneClick: true, perMachine: false }`: per-user install, **no UAC**, so the only
    Windows prompt stays A4a's setup elevation. The per-user NSIS install plus A4b's runtime
    `setAsDefaultProtocolClient` covers the `guildwise://` scheme.
  - `mac: { target: [dmg, zip], hardenedRuntime: true, category: public.app-category.developer-tools }`; drop the
    hard-coded `identity: null` (CI passes `CSC_IDENTITY_AUTO_DISCOVERY=false` for unsigned builds, as A4a's CI job
    already does); `notarize` is enabled from the workflow only when signing.
  - `linux: { target: [deb, rpm], executableName: guildwise, maintainer, category: Utility }` (AppImage removed).
  - `artifactName` patterns as in 4.2. **No secrets in the file.** Local `pnpm --filter @aom/desktop package` stays
    unsigned. Update A4a's README "Run, build and package" line and the header comment of the yml.
- **Compiled-in trust**, in `src/core/update/trust.ts`: `DESKTOP_RELEASE_PUBKEY` from `OFFICIAL_RUNNER_RELEASE_PUBKEY`,
  overridable at build time with `GUILDWISE_DESKTOP_RELEASE_PUBKEY` (tsup `define`, as `GUILDWISE_DEFAULT_SERVER` is
  read today). With the placeholder key, updates are off (state `unmanaged`).

### 6.2 Update core (pure TypeScript, no Electron import, unit-tested): `src/core/update/`

| File | Job |
|---|---|
| `check.ts` | `fetchSignedManifest(server, f)`: GET `/api/desktop/releases/desktop-manifest.json` and `.minisig`, size limits as `RELEASE_MANIFEST_MAX_BYTES`, minisign verify with the trusted key, trusted comment, zod parse. Failure → `{ok:false, reason:'missing_signature'\|'bad_signature'\|'bad_manifest'\|'unreachable'}` |
| `plan.ts` | `planUpdate(manifest, {current, os, arch, pkg, paused})` → `none` (not newer, or paused) or `{version, file}` (the `role: update\|both` file). Never downgrades; a same-version rebuild is ignored |
| `download.ts` | Streams to `<userData>/updates/<version>/<name>.part` (dir 0700, `O_EXCL`), hashes while writing, checks size and sha256, renames |
| `gate.ts` | `gateInstall({file, expected, platform, running})`: re-hash at rest, then the OS publisher check below. `ok` or `{refused, reason}` |
| `os-signature.ts` | Command builders and output parsers per OS |
| `apply.ts` | The per-OS install plan (6.4) |
| `state.ts` | `<userData>/update-state.json` (`app.getPath('userData')` passed in from main): `{lastCheckedAt, ready?, applying?, appliedAt?, refused?, failed?}`, written atomically |
| `controller.ts` | `idle → checking → downloading → ready → applying → (restart)`, plus `refused` and `failed`. First check 1-10 min after start, then every 6 h ±10%, and on "Check for updates". Concurrent checks share one promise. Kept separate from A4a's `src/core/controller.ts`; A4a's controller only exposes its `update` view and the "busy" flag (install, fix or pairing running) |

**The OS publisher check** (`os-signature.ts`): the new file must be signed by the **same publisher as the running
app**; no name is hard-coded.

- **Windows.** `powershell.exe -NoProfile -NonInteractive -Command "Get-AuthenticodeSignature -LiteralPath $args[0] |
  Select-Object Status,@{n='Subject';e={$_.SignerCertificate.Subject}} | ConvertTo-Json" <path>` on **both** the
  installer and `process.execPath` (path as an argument, never interpolated).
- **macOS** (update zip extracted with `/usr/bin/ditto -x -k <zip> <fresh 0700 dir>`): `codesign --verify --deep
  --strict <new>.app`; TeamIdentifier of `codesign -dv` on the new and the running bundle; `spctl --assess --type
  execute <new>.app` (notarized).
- **Linux.** Package name `guildwise` (`dpkg-deb -f <file> Package` / `rpm -qp --qf '%{NAME}' <file>`); authenticity
  from the signed manifest's sha256, re-checked by the gate.

**Publisher rule (revised for the owner's "unsigned for testing").**

- Running app **signed** (Windows `Status == Valid` with a subject; macOS a Developer ID TeamIdentifier): the new file
  must be validly signed with the **same** subject / TeamIdentifier, and on macOS pass `spctl`. An unsigned or
  differently signed update is **refused**. A signed app can therefore never be moved to an unsigned build.
- Running app **unsigned** (a test build: Windows `NotSigned`, macOS ad-hoc / no TeamIdentifier): the new file may be
  unsigned or signed; the minisign manifest and the sha256 are the authority. This is what makes the tester's "publish a
  newer test version, see it update; serve a tampered one, see it refused" possible before signing exists. `spctl` is
  skipped in this case (an ad-hoc app never passes it).
- A file whose OS signature is present but **invalid** (Windows `HashMismatch`, `codesign --verify` fails) is always
  refused.
- No trusted key compiled in (placeholder) → `unmanaged`, never applied (development builds from `pnpm dev`).

**Refusal behaviour.** Any refusal deletes the downloaded file and records `refused`; that version is not retried until
a manifest with a different sha256 appears. **The running app is never touched**: no install step runs before the gate
passes.

### 6.3 When an update is applied

- After the download and gate pass, the state is `ready`: the window shows the banner (6.5) and A4a's tray model
  (`src/core/tray-model.ts`, `TrayAction` gains `'update'`) gets "Restart to update" above "Quit".
- Applied automatically when ready for 24 h or more **and** the window is hidden **and** no install, fix or pairing
  action runs; also at the next app start before the window shows (gate re-run on the file at rest); always on
  "Restart now".
- The server's pause header stops a `ready` update: the manifest is re-fetched before applying.
- After restart: if `applying.to == app.getVersion()`, write `appliedAt`, delete old files and the macOS backup, show
  "Updated to {version} on {date}." for 7 days; otherwise record `failed`.

### 6.4 Per-OS apply (`src/core/update/apply.ts` builds the plan; `src/main/update-apply.ts` runs it)

- **Windows** (NSIS, per user): spawn `<verified exe> /S --updated --force-run` detached, then `app.quit()`. No UAC.
- **macOS:** precondition: the bundle is user-writable and not translocated; outside Applications the app offers
  `app.moveToApplicationsFolder()` on first start (declined → `failed`, "download again"). Steps: detached
  `/bin/sh -c <fixed script> sh <pid> <current .app> <new .app> <backup dir>` (positional arguments only); wait for the
  pid; `mv current → backup`, `mv new → current`, restore on failure; `/usr/bin/open <current>`; the new version deletes
  the backup. Non-admin user with a read-only `/Applications` → `failed` (rare case for the thread).
- **Linux:** detect deb/rpm/unmanaged with `dpkg-query -W -f '${Status}' guildwise` / `rpm -q guildwise`; copy the
  verified file into a fresh 0700 dir and re-check its sha256; run A4a's `elevate('linux', spawn, cmd, prompt)` with
  `/usr/bin/apt-get install -y --no-install-recommends <abs path>` or `/usr/bin/dnf install -y <abs path>`. Refused
  prompt (A4a's `elevationOutcome`) → back to `ready`; done → `app.relaunch()`, `app.exit(0)`. One prompt per update on
  Linux. Accepted risk: a same-user process could swap the file between re-check and pkexec (it could already show its
  own pkexec prompt); a root-side re-check is a later hardening.

### 6.5 Words (A4a's `src/core/words.ts`; drawn words as written, undrawn marked)

| Where | Words | Drawn? |
|---|---|---|
| About line (window footer) | "Guildwise app {version}, updates itself" | drawn (s-03) |
| Ready banner | **"An update is ready."** "Version {version} installs the next time the app restarts." Button "Restart now" | undrawn |
| Linux ready | **"An update is ready."** "Installing it asks for your password once." Button "Install now" | undrawn |
| Tray item | "Restart to update" | undrawn |
| Applied | "Updated to {version} on {date}." | undrawn |
| Refused (failed pattern as fr-09/10) | **"An update was refused."** "Its signature did not match, so the app keeps running version {current}." Button "Check again" | undrawn |
| Failed to install | **"The update did not install."** "{reason} The app keeps running version {current}." Button "Try again" | undrawn |
| Paused | "Updates are paused by the platform administrator." | undrawn (runner wording reused) |
| Runner line | "Runner {version}" plus the runner's own update detail | undrawn |

The renderer (`src/renderer/App.tsx`) shows the banner and the About line; preload/IPC gains `update(action: 'restart'
| 'check')`.

## 7. Help and docs (requirement 5)

- **`apps/web/src/help/articles/workstations-and-installer.md`** (A4a/A4b already wrote `## The Guildwise app
  {#desktop-app}` and the link pairing text) gets three subsections, mirrored in
  `apps/server/src/assistant/pack/topics/workstations-and-installer.md`:
  - `### Downloads per system {#desktop-downloads}`: Windows installer, macOS dmg (drag to Applications), Linux .deb or
    .rpm (double-click opens Software/App Center), the SHA-256 on the page, Arch uses the terminal installer.
  - `### The system prompt {#desktop-system-prompt}`: Windows confirmation with the publisher "Guildwise" and the
    SmartScreen note for a brand-new version; macOS first-open confirmation then "Guildwise wants to make changes.";
    Linux package install password then the polkit prompt; approving once sets everything up.
  - `### How the app updates {#desktop-updates}`: checks every 6 hours; verifies the Guildwise signature before
    installing; a bad signature is refused and the old version keeps running; Linux asks the password once per update;
    the platform pause covers it; **the runner updates itself separately** (link to `#runner-updates`).
  - `#runner-updates` gets: "The Guildwise app does not update the runner; the runner updates itself."
- **`docs/RUNNER.md` "Updates"** records 3.5.
- **`docs/SELF-HOSTING.md`** "Desktop app downloads": `AOM_DESKTOP_RELEASE_DIR`, the mount,
  `scripts/desktop-release.sh official`, and that a hand-made `latest.json` is served as an unverified test build only.
- **`apps/desktop/README.md`** "Release": the workflow, the signed/unsigned switch, secrets by name only, the owner
  signing step.

## 8. Tests (unit only) and checks left to others

**Unit tests the builder writes:**

- **shared:** manifest schema (strict, `product` literal); minisign verify in shared (existing runner and server
  minisign tests pass through the re-exports); trusted-comment mismatch refused; version compare.
- **server** (new `test/desktop-release.test.ts`, with `test/helpers/signed-release.ts` and the fixture key):
  verified release and per-OS picks (deb/rpm, x64/arm64, mac universal, win); bad signature, missing minisig, sha
  mismatch, missing file → nothing served even with a `latest.json` next to it, reason in settings; legacy `latest.json`
  alone → served with `verified: false`, manifest/minisig/SHA256SUMS 404; `/api/desktop/releases/:file` rejects names
  not in the manifest; the download 302 target bytes equal the signed file; pause header; `RunnerUpdateSettings.desktop`.
  A4b's `test/desktop-link.test.ts` must pass (only `await` changes if it calls `desktopRelease` directly).
- **desktop:** `check` (missing signature, bad signature, runner-manifest replay, oversize); `plan` (newer, equal,
  older, paused, no file for this arch); `download` (sha/size mismatch deletes the .part); `gate` from recorded outputs
  (file changed at rest; Windows subject mismatch, `HashMismatch`; signed running + unsigned new → refused; unsigned
  running + unsigned new → ok; mac team mismatch or spctl fail when signed; Linux package name); `controller`: a
  refused update leaves `ready` unset and the apply plan is never called (the AC test); `apply` plans (exact argv; the
  only shell string is the fixed mac helper with positional arguments); `state` round trip; tray model "Restart to
  update"; words; `DESKTOP_VERSION` equals package.json.
- **web:** `guessOs` (if added); verified vs test sub-line; Linux choice and SHA-256; no release hides the block and
  keeps the terminal installer (A4b's tests pass).
- **scripts:** `desktop-manifest.mjs` and `desktop-release.sh`, in the style of `runner-release-scripts.test.ts`; the
  no-secret-files test.
- **Regression:** runner `update-*.test.ts`, `minisign-verify.test.ts`, server `installer-*`, `release-*`,
  `desktop-link.test.ts`, web `runner-updates.test.tsx`, `desktop-app-download.test.tsx`.

**E2E:** unchanged. `e2e/global-setup.ts` keeps writing the unsigned `latest.json`, which the server still serves as a
test build (5.1); `desktop-link.spec.ts` only checks the 302 target. No `e2e-change` is needed.

**Not runnable in the sandbox; for testers and DevOps (named in the handoff):**

- The release workflow on real Windows, macOS and Linux runners (unsigned now; the signtool, codesign, spctl and stapler
  steps once the owner has chosen the Windows route and the Apple account exists).
- Secrets and the Azure/Apple accounts, after the owner's decision (Q1).
- Clean-VM checks per system: download through the A4b link, open, approve the setup prompt, see connected; publish a
  newer test version and see the update; serve a tampered manifest or file and see it refused. With unsigned test
  builds, SmartScreen shows "Unknown publisher" / "Run anyway" and macOS needs right-click Open: expected until signing.
- Guildwise-Cloud compose mount.

## 9. Assumptions about A4a and A4b, checked after they landed (`d132c5b83`)

1. **Held.** A4a created `apps/desktop` (Electron 39, electron-builder 26), pure-TS `src/core`, `words.ts` (it is
   `src/core/words.ts`, not `src/renderer/words.ts`: 6.5 corrected), the tray model, `elevate()` (pkexec, osascript,
   UAC) and the app API `GET /app/v1/status`. `userData` is not used yet; the update state uses
   `app.getPath('userData')`.
2. **Held.** `electron-builder.yml` is a plain config with no secrets; this card changes the targets (AppImage → rpm,
   NSIS per-user, mac hardened runtime) and keeps A4b's `protocols`. A4a's CI `desktop` job also exists and keeps
   packaging unsigned; it needs `rpm` installed once the rpm target is added.
3. **Held.** A4b carries the token in the download URL and the `guildwise://connect` deep link; `/desktop/download/:os`
   redirects to the token-free file. The installer bytes are never changed.
4. **Did not fully hold.** A4b built the web download block (`DesktopAppDownload.tsx`), but it also shipped its own
   release source and routes: an unsigned `latest.json`, `/api/desktop/release/:os` (per system, `{available, version,
   size}`), `/desktop/download/:os` (302) and `/api/desktop/releases/:file`. Section 5 is rewritten: **no new route**;
   `desktop-release.ts` reads the signed `desktop-manifest.json` first and keeps `latest.json` only as an unverified
   test source (so A4b's tests and the E2E fixture keep working); A4b's three routes get the arch/pkg choice, the
   `verified` flag and the updater files; the web block gets the honest sub-line, the Linux choice and the SHA-256.

## 10. Owner inputs and risks

- **Q1: Windows signing route.** Owner's answer (2026-12-16): "Not now. Build unsigned for testing, and I'll decide
  before the desktop app's first release." So the workflow builds unsigned until the variables exist (4.2), a real
  release tag refuses unsigned Windows/macOS files, and the gate allows unsigned → unsigned updates only (6.2). The
  options stay: Azure Artifact Signing (about $10 a month, OIDC, no stored secret; eligibility by country and company
  age) or an OV certificate in a cloud HSM through `win.sign`. The build is the same either way. The macOS Developer ID
  and notarization also wait for the owner's Apple account.
- **R1: SmartScreen.** Signing gives the verified publisher; reputation builds per file. First downloads of a new
  version may show "Windows protected your PC" with publisher **Guildwise** and "Run anyway".
- **R2: prompt count.** macOS's first-open confirmation and Linux's package install password come on top of the app's
  one setup prompt; no app can remove them. Noted in the card thread.
- **R3: macOS bundle swap.** New code; covered by plan tests and the clean-VM check.
- **R4: one release key for runner and app.** Separated by the trusted comment, the `product` literal and the strict
  schema.
- **R5: the AC "signed installers" and "SmartScreen and Gatekeeper open without a block" cannot be met until the owner
  provides the signing identities.** The code, the switch and the verify steps are built now; the signed run is a
  DevOps/tester step after the owner's decision.
- **R6: unverified `latest.json` source.** Kept for test builds; it is only served when no signed manifest exists, is
  labelled "test build, not signed" on the page and in the platform settings, and never feeds an update.

## 11. Acceptance criteria → design

| AC | Where |
|---|---|
| Signed Windows installer, signed+notarized macOS app, signed/checksummed Linux package | 4.2 jobs and verify steps (switched on by the owner's signing setup); 4.3 manifest with sha256; 3.3 |
| Clean machine: download, open, one prompt, connected, no code | A4b's link and deep link + 5.2 download route + A4a setup; manual check (section 8); R2 |
| SmartScreen and Gatekeeper open without an unidentified-developer block | 4.2 (Authenticode; Developer ID + notarization + staple); R1, R5 |
| New version found, update ready shown, installed, new version runs | 6.2 controller, 6.3, 6.4, 6.5 |
| Wrong or missing signature refused, old version keeps running | 6.2 check + gate (minisign, sha256, publisher rule), refusal before any install step; unit test in section 8 |
| No signing secret in the repository | 4.2 environment secrets and OIDC; gitleaks rules; no-secret-files test |
| Runner updates, terminal installer, 6-character code keep working | 3.5 (runner updater untouched); no template changes; A4b's code fallback untouched; regression suites |
| Help page covers downloads per system and updates | Section 7 |
