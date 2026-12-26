# GWP-412: Desktop app — move Electron to a supported major

## Question

apps/desktop is on Electron 42 (`^42.11.16`, lockfile 42.11.18). Electron 42 is past upstream support, so a new
advisory may never get a 42.x fix and the zero-findings audit in core CI would fail. Which supported major do we move
to, what has to change in the app, the dependencies and CI, and how do we prove the app still builds and starts on
macOS, Ubuntu and Windows?

## Findings

### 1. Upstream state on 2026-12-20

From the npm registry (`dist-tags`) and releases.electronjs.org/schedule:

| Major | Stable | Latest patch | End of support | Node in Electron | npm `engines.node` |
| --- | --- | --- | --- | --- | --- |
| 42 | 2026-05-06 | 42.11.18 | already past (only the latest three majors are supported) | | >= 22.12.0 |
| 43 | 2026-06-30 | 43.10.1 | **2027-01-05** (tentative) | 24.17 | >= 22.12.0 |
| 44 | 2026-08-25 | 44.13.3 | 2027-03-02 (tentative) | 24.18 | >= 22.12.0 |
| 45 | 2026-10-21 | **45.8.2** (`latest`, published 2026-12-18) | 2027-04-27 (tentative) | 24.22 | >= 22.12.0 |
| 46 | 2027-01-05 (tentative) | 46.0.0-beta.6 (`beta`) | 2027-06-22 (tentative) | 26.15 | |

- **The newest stable major is 45.** 43 leaves support in about two weeks, so 43 and 44 are not worth stopping at.
- The `electron` npm package for 43, 44 and 45 has the same shape as 42: dependencies `@electron/get ^5`,
  `@electron-internal/extract-zip ^1`, `@types/node ^24.9.0`; **no install scripts** (the binary downloads on the
  first run of the `electron` bin, as it has since 42); `engines.node >= 22.12.0`.
- **No Node or runner image change is needed.** `.nvmrc` is 22.23 and root `engines` is `>=22.23`. The CI runner
  images (ubuntu-24.04, macos-15, windows-2025) stay as they are.

### 2. Dependencies, lockfile and audit (verified in a scratch export, not in the worktree)

- `pnpm --filter @aom/desktop add -D electron@^45.8.2 --lockfile-only` changes exactly three places in
  `pnpm-lock.yaml`: the importer specifier/version and the `electron@45.8.2` package and snapshot entries. No other
  package is added or removed.
- `pnpm audit --audit-level low` on that lockfile: **No known vulnerabilities found**.
- **electron-builder stays on `^26.0.12`** (lockfile 26.18.0). The latest stable is still 26.18.1; 27 is only
  `27.0.0-alpha.18`. electron-builder does not tie itself to an Electron major: it downloads the Electron zip for the
  version in package.json. app-builder-lib 26.18 has no ia32/armv7l or libEGL/libGLESv2 assumption that 44's changes
  would break (the one `libEGL` mention in winPackager.js is a no-op walk of an absent `swiftshader` folder).
- **No override changes.** The GWP-280 overrides (semver, minimatch, tar, node-gyp, asar, universal, rimraf>glob) cover
  electron-builder's tree, which does not change. No new override is needed, so there is no new caller to check.
- `pnpm-workspace.yaml` `allowBuilds`: the `electron: true` comment ("from Electron 42 the binary downloads on first
  run, not in an install script") is already correct (GWP-280 fixed it) and is still true for 45. No change.
- `desktop-release.yml` pins no Electron or builder version (it runs `pnpm exec electron-builder`). No change.
- `apps/desktop` tests in the export with Electron 45: 211/212 pass. The one failure is `release.test.ts` calling
  `git ls-files`, because the export is not a git repository (the same failure GWP-280 saw). It is not a regression.

### 3. Typecheck against Electron 45's types

`pnpm --filter @aom/desktop typecheck` with electron 45.8.2 installed fails on exactly two lines:

```
src/main/index.ts(151,56): error TS2353: ... 'openAsHidden' does not exist in type 'Settings'.
src/main/index.ts(562,52): error TS2339: Property 'wasOpenedAsHidden' does not exist on type 'LoginItemSettings'.
```

Two other changes do not show up as type errors but apply: `clipboard.writeText` now returns `Promise<void>`, and the
sync `safeStorage` methods are marked deprecated (see §4).

### 4. Electron 43, 44 and 45 breaking changes against the app

Source: electronjs.org/docs/latest/breaking-changes (sections 43.0, 44.0, 45.0), the Electron 45 API docs for
`clipboard` and `safeStorage`, and `electron.d.ts` from electron 45.8.2. The app imports `app, BrowserWindow, clipboard,
ipcMain, Menu, nativeImage, safeStorage, shell, Tray` (src/main/index.ts), `app` (src/main/updates.ts) and
`contextBridge, ipcRenderer` (src/preload/index.ts). The renderer and src/core import nothing from Electron.

| Version | Change | Applies? |
| --- | --- | --- |
| 43 | Rounded corners on Linux for frameless windows; `roundedCorners` defaults to true | No: the window is framed (no `frame: false`) |
| 43 | WCO follows the native title bar layout on Linux | No (no Window Controls Overlay) |
| 43 | `NativeImage.toBitmap()` normalises to sRGB | No (only `createFromPath` for the tray) |
| 43 | `chrome.scripting` CSS injection reaches more frames | No (no extensions) |
| 43 | Dialogs default to the Downloads folder | No (no dialogs) |
| 43 | Removed `showHiddenFiles` in dialogs on Linux | No (no dialogs) |
| 44 | `webContents` may be null in `select-client-certificate` | No (event not used) |
| 44 | **Removed: macOS 12 support (macOS 13 Ventura or later)** | **Yes, for the supported systems** (§5) |
| 44 | ANGLE statically linked; `libEGL`/`libGLESv2` no longer shipped | No (nothing references them; the CI package step proves it) |
| 44 | `net.request` rejects frame destinations without navigate mode | No (the app uses Node's global `fetch`, not `net`) |
| 44 | Removed Unity support on Linux (`app.isUnityRunning()`) | No |
| 44 | Removed Windows ia32 and Linux armv7l binaries | No: releases build Windows x64, Linux x64/arm64, macOS universal |
| 44 | `clipboard` removed from the renderer | No (renderer has no clipboard; the preload exposes none) |
| 44 | **`clipboard` rearchitected: `writeText` returns a Promise, no `type` argument** | **Yes**: `clipboard.writeText(WIN_SETUP_TEXT.itNote)` in `windowsButton` (index.ts, `case 'ask-it'`) |
| 44 | **Removed pre-macOS 13 login item attributes `openAsHidden`, `wasOpenedAsHidden`, `restoreState`** | **Yes**: `startAtLogin()` (index.ts:151) and `startApp()` (index.ts:562) |
| 45 | Removed Node shims (`events`, `timers`, `url`) and `Buffer`/`setImmediate`/`clearImmediate` in sandboxed preloads; `require` loads only `electron` | No, to be confirmed on the build: the preload (sandboxed) imports only `electron`, which tsup keeps external, and uses no `Buffer` or timers |
| 45 | `ipcRenderer` uses a native EventEmitter (no static `once`/`listenerCount`/`init`) | No: the preload uses the instance methods `on`, `removeListener`, `invoke` only |
| 45 | Workers from subframes need `nodeIntegrationInSubFrames` | No (no subframes, no workers) |
| 45 | Preloads only in DevTools-hosted extension frames | No |
| 45 | `getUserMedia` desktop source rejects WebContents ids | No |
| 45 | Removed `contentTracing.enableHeapProfiling()`; Perfetto format | No |
| 45 | Screen capture permission reported as `display-capture` | No (no permission handler) |
| 45 | `document.requestStorageAccessFor` disabled | No |
| 45 | ASAR file descriptors usable only through `fs` | No: the app reads only through `fs`, `loadFile` and `nativeImage.createFromPath` |
| 45 | `window.open()` children of unsandboxed windows get their own process | No: the window is sandboxed and `setWindowOpenHandler` denies every open |
| 45 | **Deprecated: sync `safeStorage.isEncryptionAvailable/encryptString/decryptString` (removed in 46)** | **Yes**: `linkCrypto` in index.ts (Windows setup resume) |

#### What each "Yes" needs

**Login items (44).** `openAsHidden` and `wasOpenedAsHidden` only ever worked on macOS 12 and older (Apple's
SMAppService on 13+ has no "open hidden"). Electron 44+ runs only on macOS 13+, so on every system the new app can run
on, these were already no-ops: `wasOpenedAsHidden` was always false. Removing them keeps behaviour the same:

- `startAtLogin()`: `app.setLoginItemSettings({ openAtLogin: true, args: ['--hidden'] })`. `args` is the Windows way to
  start hidden and stays.
- `startApp()`: `startHidden = process.argv.includes('--hidden');` (drop the darwin `wasOpenedAsHidden` clause).

Do **not** replace it with `wasOpenedAtLogin` to hide the macOS window at login: that would be new behaviour, which
the card forbids. Put it in the PR as a possible follow-up.

**Clipboard (44).** In `windowsButton`, `case 'ask-it': await clipboard.writeText(WIN_SETUP_TEXT.itNote); return;`.
`windowsButton` is already `async` and its result goes back through `ipcMain.handle('windows', …)`, so a failure
reaches the caller exactly as the old synchronous throw did. No other clipboard call exists.

**safeStorage (45).** The sync methods still work in 45 but print a deprecation warning when called, and 46 (stable in
about two weeks) removes them. The test plan requires no deprecation output from the main process. Move to the async
API now:

```ts
// src/core/setup-state.ts
export interface LinkCrypto {
  available(): Promise<boolean>;
  /** base64 of the encrypted text */
  encrypt(text: string): Promise<string>;
  decrypt(base64: string): Promise<string>;
}
export async function saveSetupState(store, crypto, state, server, link): Promise<void> { /* same logic, awaited */ }
export async function takeSetupState(store, crypto): Promise<{ state; server; link } | null> { /* same logic */ }
```

- Keep the order in `takeSetupState`: read the file, `forgetSetupState(store)` **before** any `await` on decrypt, so
  the token stays on disk no longer than today. A rejected `available()`/`decrypt()` gives `link: null`, as a throw
  does today.
- In `saveSetupState`, a rejected `available()`/`encrypt()` means "not kept", as today; the file is written either way.
- `src/main/index.ts`:

  ```ts
  const linkCrypto: LinkCrypto = {
    available: () => safeStorage.isAsyncEncryptionAvailable(),
    encrypt: async (text) => (await safeStorage.encryptStringAsync(text)).toString('base64'),
    decrypt: async (b64) => (await safeStorage.decryptStringAsync(Buffer.from(b64, 'base64'))).result,
  };
  ```

  `save: async (state, server) => saveSetupState(...)` already returns a promise; in `resumeSetup()`,
  `const saved = await takeSetupState(setupStore, linkCrypto);`. Both run after `app` is ready (the async encryptor
  initialises after `ready`): `save` is called from the Windows flow, `resumeSetup` after `whenReady` or from
  `second-instance`.
- `shouldReEncrypt` is ignored: the file is deleted as soon as it is read.
- Compatibility: Electron documents that data from `encryptString` decrypts with `decryptStringAsync`, so a state file
  saved by a 42 app before a restart still resumes after an update to 45. Both use DPAPI for this Windows user.
- Update the unit tests in `apps/desktop/test/windows-flow.test.ts` (the `crypto()` fake and the `saveSetupState` /
  `takeSetupState` cases around lines 351–381) to async, keeping every assertion. Add one case: decrypt rejects →
  `link` is null and the file is already removed.

### 5. Supported systems

Electron 45's README: Windows 10 and later (x64, arm64), **macOS 13 Ventura and later** (Intel and Apple Silicon),
Linux distributions still supported by Chromium and their maker (x64, arm64; built on Ubuntu). Compared with 42 the
only drop is **macOS 12 Monterey** (removed in 44).

The app does not state its supported systems anywhere today (apps/desktop/README.md, docs/, the web download card all
say nothing). Add a short "Supported systems" section to `apps/desktop/README.md`:

- Windows 10 or later, x64 (the NSIS installer).
- macOS 13 Ventura or later, Intel and Apple Silicon (universal dmg and zip).
- Linux x64 and arm64, deb or rpm, on distributions still supported by their maker (Ubuntu 22.04 or later, Debian 12,
  Fedora, RHEL-family).

The PR and the next desktop release notes say "macOS 12 is no longer supported". The web download page is out of scope.

### 6. CI: the desktop job has no smoke start

`.github/workflows/ci.yml` job `desktop` (matrix ubuntu-24.04, macos-15, windows-2025) installs, runs the unit tests,
builds and packages unsigned, and checks the Linux package names. It never starts the app.

Electron accepts Chromium's `--remote-debugging-port`, which exposes `http://127.0.0.1:<port>/json/list` and a
DevTools WebSocket per page. Node 22 has global `fetch` and `WebSocket`. That lets one dependency-free Node script start
the **packaged** app, see the setup window's page, read the renderer's errors and call the preload bridge, with no
product code change and no new package.

## Options compared

| Option | Supported until | Code impact | Verdict |
| --- | --- | --- | --- |
| A. Electron 45 (`^45.8.2`), async safeStorage now | 2027-04-27 | Login items, clipboard, safeStorage (~40 lines + tests) | **Recommended** |
| B. Electron 45, keep sync safeStorage | 2027-04-27 | Login items, clipboard only | Rejected: deprecation warning on Windows setup resume (fails the test plan), and 46 removes the API in two weeks |
| C. Electron 44 | 2027-03-02 | Login items, clipboard | Rejected: not the newest stable, no saving |
| D. Electron 43 | 2027-01-05 | None | Rejected: out of support in about two weeks |
| E. Electron 46 | 2027-06-22 | Not stable yet (beta.6) | Not now; see "Target version rule" |

Smoke start:

| Option | Verdict |
| --- | --- |
| a. Node script + `--remote-debugging-port`, packaged app, checks window, renderer, bridge, update check, logs | **Recommended**: no product code, no dependency, same script on all three OSes |
| b. Playwright `_electron.launch` | Rejected: adds a dependency and lives in E2E territory; overkill for a start check |
| c. A smoke flag in the main process (`GUILDWISE_SMOKE=1` → print and quit) | Rejected: product code only for CI, which the card asks to avoid |
| d. Start and check the exit code after N seconds | Rejected: proves nothing about the window or the renderer |

## Recommendation and design

### Target version rule

Use **`"electron": "^45.8.2"`**. On the day the PR is opened, check `npm view electron dist-tags.latest`. If it is
still 45.x, done. If 46.0.0 has gone stable (tentative date 2027-01-05), read the 46.0 section of breaking-changes.md
against the same files: the one known 46 removal (sync safeStorage) is already handled by this design. Either move to
46 if nothing else applies, or stay on 45 and say why in the PR (for example, 46 was stable only for a few days; 45 is
supported until 2027-04-27). The acceptance criterion allows either, as long as the PR says which and why.

### Files to change

1. **`apps/desktop/package.json`**: `"electron": "^45.8.2"`. `electron-builder` stays `^26.0.12`.
2. **`pnpm-lock.yaml`**: regenerate (`pnpm install`); expect only the electron lines to change (§2). Then
   `pnpm install --frozen-lockfile` and `pnpm audit --audit-level low` (zero findings; attach the
   `pnpm audit --audit-level low --json` output to the card).
3. **`apps/desktop/src/main/index.ts`**: the login-item lines (§4), `await clipboard.writeText(...)`, and the async
   `linkCrypto` plus `await takeSetupState(...)` in `resumeSetup`.
4. **`apps/desktop/src/core/setup-state.ts`**: async `LinkCrypto`, `saveSetupState`, `takeSetupState` (§4). Update the
   header comment only if it names the sync API (it says "Electron safeStorage, DPAPI", which stays true).
5. **`apps/desktop/test/windows-flow.test.ts`**: async fakes and awaits, every assertion kept, plus the "decrypt
   rejects" case.
6. **`apps/desktop/scripts/smoke-start.mjs`** (new, plain Node ESM, no dependencies). See below.
7. **`.github/workflows/ci.yml`**, job `desktop`: add a typecheck step and the smoke start (below). Keep every
   existing step, including the Linux package-name step that `release.test.ts` reads. Add only `run:` steps; any new
   `uses:` must be pinned to a full commit SHA (`ci-audit.test.ts` checks this for the audit job; keep the same rule).
   No new trigger.
8. **`apps/desktop/README.md`**: "Supported systems" (§5), and one line under "Run, build and package" that the CI job
   also starts the packaged app (`scripts/smoke-start.mjs`).

No change to: `electron-builder.yml`, `desktop-release.yml`, signing, update configuration, `pnpm-workspace.yaml`,
apps/web, the preload, the renderer, `src/main/updates.ts` (it uses only `app.getPath`, `app.relaunch`, `app.exit`,
which are unchanged).

### The smoke-start script

`node apps/desktop/scripts/smoke-start.mjs --exe <path to the packaged executable>`:

1. Spawn the executable with `--remote-debugging-port=9333 --enable-logging=stderr`, env `ELECTRON_ENABLE_LOGGING=1`,
   stdout and stderr piped and kept. No `--hidden`.
2. Poll `http://127.0.0.1:9333/json/list` (every 500 ms, up to 90 s) for a target with `type === 'page'` and a `url`
   ending in `/renderer/index.html`. Fail if the process exits first or nothing appears.
3. Open the target's `webSocketDebuggerUrl` with the global `WebSocket` and send CDP commands (`{id, method, params}`):
   - `Log.enable` (it replays the entries collected so far) and `Runtime.enable`; collect `Log.entryAdded` with
     `level === 'error'`, every `Runtime.exceptionThrown`, and `Runtime.consoleAPICalled` with `type === 'error'`.
   - Poll `Runtime.evaluate` (`returnByValue: true`) until
     `document.title === 'Guildwise setup' && document.getElementById('root').childElementCount > 0 &&
     document.visibilityState === 'visible'` is true (up to 30 s): the setup window is shown and React rendered.
   - `Runtime.evaluate` with `awaitPromise: true`:
     `window.guildwise.getState().then(s => typeof s?.os === 'string')` (preload bridge and `ipcMain` work).
   - `Runtime.evaluate` with `awaitPromise: true`:
     `window.guildwise.update('check').then(v => typeof v?.state === 'string')` (the update check runs through the
     real IPC path; the CI build has no default server, so it ends quickly without a network call).
4. Wait 3 s for late errors, then stop the app: Windows `taskkill /pid <pid> /T /F`; otherwise `SIGTERM`, then
   `SIGKILL` after 5 s.
5. Fail (exit 1) if any check failed, any CDP error was collected, or the main-process output has a line matching
   `/DeprecationWarning|\(electron\)|Uncaught|UnhandledPromiseRejection|is not a function/`. Do **not** fail on
   Chromium's generic `ERROR:` lines (dbus, GPU on CI machines); print the whole log either way so a failure can be
   read in the job output.

Keep the pure parts (the log-line matcher and the CDP target picker) as exported functions with a small unit test in
`apps/desktop/test/` if it is cheap; the script itself is proven by CI.

### The CI steps (job `desktop`, after "Build and package (unsigned)")

```yaml
      - name: Typecheck
        run: pnpm --filter @aom/desktop typecheck
      # (place it before the unit tests)

      - name: Install the deb and a virtual display (smoke start)
        if: runner.os == 'Linux'
        run: |
          sudo apt-get install -y xvfb   # apt-get update already ran in the rpm step
          sudo apt-get install -y ./apps/desktop/release/guildwise_*_amd64.deb

      - name: Start the packaged app (smoke)
        shell: bash
        timeout-minutes: 5
        run: |
          set -euo pipefail
          case "$RUNNER_OS" in
            Linux)   exe=/opt/Guildwise/guildwise ;;
            macOS)   exe="$(ls -d apps/desktop/release/mac*/Guildwise.app | head -n1)/Contents/MacOS/Guildwise" ;;
            Windows) exe=apps/desktop/release/win-unpacked/Guildwise.exe ;;
          esac
          if [ "$RUNNER_OS" = Linux ]; then
            xvfb-run -a dbus-run-session -- node apps/desktop/scripts/smoke-start.mjs --exe "$exe"
          else
            node apps/desktop/scripts/smoke-start.mjs --exe "$exe"
          fi
```

- **Ubuntu: start the installed deb, not `linux-unpacked`.** Ubuntu 24.04 restricts unprivileged user namespaces
  through AppArmor, so an unpacked Electron aborts on its sandbox. The deb's post-install script (electron-builder 26)
  installs an AppArmor profile, which is exactly what users get. Do not add `--no-sandbox`. If the deb route still
  fails on the runner, stop and say so on the card rather than weakening the sandbox.
- `dbus-run-session` (package `dbus`, present on the image) gives the tray a session bus under xvfb; drop it if it is
  missing and the tray only warns.
- **macOS (arm64 runner):** the unsigned `.app` in `release/mac-arm64/` is started in place (not quarantined). If the
  kernel kills it for an invalid signature, ad-hoc sign the copy in this step only (`codesign --force --deep -s -
  <app>`). That uses no certificate and is not release signing (GWP-268 stays out of scope).
- **Windows:** `release/win-unpacked/Guildwise.exe` (Git Bash is the default `bash` on windows-2025).
- The exact artefact paths (`guildwise_*_amd64.deb`, `mac*/`) are electron-builder 26 defaults with the current
  `electron-builder.yml`. Check them in the first CI run.

### Acceptance criteria mapping

| AC | Met by |
| --- | --- |
| Electron ≥ 43, newest stable unless the PR says why; lockfile resolves to it | `^45.8.2`, lockfile `electron@45.8.2`; target version rule above; PR records `pnpm why electron` and 45's support end (2027-04-27) |
| electron-builder and related packages work; CI packages without errors | builder 26.18 unchanged (no stable 27); no override change; CI package step on three OSes |
| Core CI desktop job installs, builds and starts on macOS, Ubuntu, Windows, all green | new typecheck and smoke-start steps in the existing matrix |
| Audit zero findings, no new ignores | verified in scratch: "No known vulnerabilities found"; no override or ignore added |
| Breaking changes 42 → target checked, list in PR | §4 table goes into the PR, with what changed for each "Yes" |
| apps/desktop tests and apps/web desktop-app-download / desktop-app-release pass unweakened | windows-flow tests made async with every assertion kept plus one new case; web tests untouched (apps/web not changed) |
| Start on each OS shows the setup window; update check runs without Electron API errors | smoke script: page found, title/root/visibility checks, `getState` and `update('check')` through the bridge, no deprecation or CDP errors |

### Risks

1. **macOS 12 users.** Electron 44+ does not run on macOS 12. The app has not had a public release yet (signing is
   still undecided, GWP-268), so there are no installed macOS 12 users to strand. If a release went out before this
   merges, an auto-update to a 45 build would leave a macOS 12 machine with an app that does not start. The PR and the
   release notes must state the new minimum.
2. **Smoke start on CI machines** (xvfb, AppArmor, macOS unsigned arm64) is proven only in CI. The fallbacks above are
   allowed; `--no-sandbox` and skipping an OS are not.
3. **46 lands during the build** (tentative 2027-01-05). Handled by the target version rule.
4. **macOS universal release build** (`desktop-release.yml`, asar 4, universal 3) is not run by core CI, as in
   GWP-280. It does not change here, but the owner should dispatch a pre-release (draft) run before the next real
   release.
5. **Windows setup resume with async safeStorage** is covered by unit tests with fakes only. The real DPAPI path runs
   only on a Windows setup with a restart; the tester's functional check on Windows, or the next Windows setup on
   development, confirms it.

### For whoever moves Guildwise-Cloud's core pin past this change

- No Node change: `electron` 45 needs Node `>= 22.12.0`; core stays on 22.23.
- No new install script: `electron` 45 has none (as with 42), so `allowBuilds` and the install of Cloud are unchanged.
  The Electron binary downloads only when the `electron` bin or electron-builder runs, never at `pnpm install`.
- The lockfile changes only the `electron` entries; no override changed.
- The desktop app now requires macOS 13 or later.

### Tests

- Builder: `pnpm install --frozen-lockfile`; `pnpm audit --audit-level low`; `pnpm --filter @aom/desktop typecheck`,
  `test`, `build`; `pnpm lint`; `pnpm --filter @aom/web test` (desktop-app-download, desktop-app-release), with the
  usual hang limits. `pnpm --filter @aom/server test` only for `ci-audit.test.ts` if the sandbox allows (it reads
  ci.yml).
- After `build`, check that `dist/preload/index.cjs` has no `require(` other than `require("electron")` and no
  `Buffer`, `setImmediate` or `clearImmediate` (Electron 45 sandboxed preload).
- Packaging and starting the app cannot run in the sandbox (Electron downloads from GitHub release assets): the CI
  desktop jobs are the proof.
- For the tester: the functional check (pair by download link, API client, update banner against a newer release) on
  at least one OS. No existing E2E spec needs a change.
