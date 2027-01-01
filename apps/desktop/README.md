# Guildwise desktop app

Sets up and looks after the runner on this computer: the setup list with Fix and Fix all, one system prompt per fix
batch, Start/Stop/Restart and a tray (menu bar) item. The runner does all the work; the app keeps no check or fix list
of its own and reads both from the runner's app API (`docs/RUNNER.md`, "Fixes and the desktop app's API").

Electron with a React window. Local builds are unsigned; the release workflow signs Windows and macOS when its signing settings exist.

## Layout

- `src/core/`: plain TypeScript with no Electron import, unit-tested in `test/`.
  - `controller.ts`: the app's state (not installed, installing, loading, ready) and the Fix, Fix all, re-check,
    install, pairing and Start/Stop/Restart flows.
  - `elevate.ts`: one elevated process per batch (pkexec, osascript, UAC) and how a refused prompt is recognised.
  - `fix-plan.ts`: Fix / Fix all → one admin batch (`guildwise-admin fix <ids> --json`) plus the runner fixes.
  - `setup-steps.ts`: the runner's records → the six drawn steps, "More checks", buttons and callouts.
  - `installer.ts`: fetches `/install/app/<file>` from the server and runs it behind one prompt (`--app` on Linux and macOS; `windows.ps1` through UAC on Windows).
  - `app-api-client.ts`: the typed client of the runner's app API.
  - `pairing.ts`: pairing with the code from the Workstations page, and the place link pairing will use.
  - `service.ts`: the runner service state from `systemctl show` / `launchctl print`.
  - `tray-model.ts`: the tray item (state, Open, Start or Stop, Quit).
  - `words.ts`: every string on screen (words not drawn on the boards are marked `// undrawn`).
  - `icons.ts`: the window and tray icon files the main process loads.
- `src/main/`: the Electron main process: window, tray, single instance, login item and IPC.
- `src/preload/`: the small API the window may call.
- `src/renderer/`: the React window, "Guildwise setup".

## Run, build and package

```sh
pnpm --filter @aom/desktop dev       # build, then open the app with Electron
pnpm --filter @aom/desktop build     # renderer (vite) and main/preload (tsup) into dist/
pnpm --filter @aom/desktop package   # unsigned packages into release/: deb and rpm, dmg and zip, nsis
```

The CI job `desktop` typechecks, runs the tests, packages the app on Linux, macOS and Windows, and starts the packaged
app (`scripts/smoke-start.mjs`: the setup window opens, the renderer loads, the bridge and the update check answer, and
the main process logs no deprecation or removed-API errors).
The renderer sets zod to jitless mode (`src/renderer/zod-config.ts`) so zod never evaluates code, which the CSP forbids.

## Icons

The icon files in `build/` are made from the brand files of the web app; nothing is drawn for the app.

| File | Made from | Used for |
|---|---|---|
| `build/icon.icns` | `apps/web/public/brand/logo-mark.svg`, padded to the macOS icon grid (only its viewBox widened) | `mac.icon`: the .app, the Dock and the dmg |
| `build/icon.ico` | `apps/web/public/brand/logo-mark.svg` | `win.icon`: the exe, the installer and uninstaller, the shortcuts and the taskbar |
| `build/icons/16x16.png` … `512x512.png` | `apps/web/public/brand/logo-mark.svg` | `linux.icon`: the deb and rpm icons and the desktop entry; `256x256.png` is the window icon |
| `build/tray.png`, `build/tray@2x.png` | `apps/web/public/brand/favicon.svg` (the mark drawn for 16 px) | the tray and menu-bar item |

```sh
pnpm --filter @aom/desktop icons     # regenerates them (scripts/make-icons.mjs)
```

The script runs electron-builder's own icon tool (an internal module of the locked electron-builder version), which
downloads its checksum-pinned bundle from GitHub once. The generated files are committed; CI never regenerates them.
The CI job `desktop` runs `scripts/check-icons.mjs` (every configured icon file exists; mac, win and linux each set an
icon) and fails when electron-builder reports `application icon is not set`.

## Supported systems

- Windows 10 or later, x64 (the NSIS installer).
- macOS 13 Ventura or later, Intel and Apple Silicon (universal dmg and zip). macOS 12 is no longer supported.
- Linux x64 and arm64, deb or rpm, on distributions still supported by their maker (Ubuntu 22.04 or later, Debian 12,
  Fedora, RHEL-family).

## Servers with their own certificate authority

A server whose certificate comes from a private authority is refused until the person chooses that authority's certificate file. The app names the server, shows who the certificate belongs to, its end date and its SHA-256 fingerprint, and saves it only after a yes. It is kept per server (scheme, host and port) in `server-ca/` inside the app's data folder (folder 0700, files 0600), used for that server's calls and updates only, and passed to the installer as `--ca-file` on Linux and macOS. Nothing goes into the computer's trust list, and there is no way to skip the check. A saved choice is listed in the app and can be removed; an expired or changed certificate asks again. `windows.ps1` has no such option yet, so on Windows only the app's own calls use the saved certificate.

## Release

`.github/workflows/desktop-release.yml` runs on a `desktop-v<version>` tag or by hand (the version must equal
`package.json`). It builds the Windows installer (NSIS, per user), the macOS universal dmg and update zip, and the Linux
deb and rpm for x64 and Arm, and puts them with an unsigned `desktop-manifest.json` and `SHA256SUMS` on a **draft**
release. Signing switches on by configuration in the `desktop-release` environment: Windows when `WIN_SIGNING_ENDPOINT`
is set (Azure Artifact Signing, OIDC), macOS when the `MAC_CSC_LINK` secret is set (Developer ID, notarized and
stapled). Secrets are named there only, never in this repository. A tag without a pre-release part fails while any
Windows or macOS file is unsigned. The owner then signs the manifest offline with `scripts/sign-desktop-release.sh`
(trusted comment `guildwise-desktop <version>`), uploads the `.minisig` and publishes the release.

The app updates itself from that signed manifest (`src/core/update/`): minisign, then the file's sha256, then the
same-publisher check, all before anything is installed. It does not update the runner.

## Tests

```sh
pnpm --filter @aom/desktop test
```
