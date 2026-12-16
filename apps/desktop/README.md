# Guildwise desktop app

Sets up and looks after the runner on this computer: the setup list with Fix and Fix all, one system prompt per fix
batch, Start/Stop/Restart and a tray (menu bar) item. The runner does all the work; the app keeps no check or fix list
of its own and reads both from the runner's app API (`docs/RUNNER.md`, "Fixes and the desktop app's API").

Electron with a React window. Builds are unsigned development packages for now.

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
- `src/main/`: the Electron main process: window, tray, single instance, login item and IPC.
- `src/preload/`: the small API the window may call.
- `src/renderer/`: the React window, "Guildwise setup".

## Run, build and package

```sh
pnpm --filter @aom/desktop dev       # build, then open the app with Electron
pnpm --filter @aom/desktop build     # renderer (vite) and main/preload (tsup) into dist/
pnpm --filter @aom/desktop package   # unsigned packages into release/: AppImage and deb, dmg and zip, nsis
```

The CI job `desktop` runs the tests and packages the app on Linux, macOS and Windows.

## Tests

```sh
pnpm --filter @aom/desktop test
```
