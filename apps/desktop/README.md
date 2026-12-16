# Guildwise desktop app

Sets up and looks after the runner on this computer: the setup list with Fix and Fix all, one system prompt per fix
batch, Start/Stop/Restart and a tray (menu bar) item. The runner does all the work; the app keeps no check or fix list
of its own and reads both from the runner's app API (`docs/RUNNER.md`, "Fixes and the desktop app's API").

## Layout

- `src/core/`: plain TypeScript with no Electron import, unit-tested in `test/`.
  - `elevate.ts`: one elevated process per batch (pkexec, osascript, UAC) and how a refused prompt is recognised.
  - `fix-plan.ts`: Fix / Fix all → one admin batch (`guildwise-admin fix <ids> --json`) plus the runner fixes.
  - `setup-steps.ts`: the runner's records → the six drawn steps, "More checks", buttons and callouts.
  - `service.ts`: the runner service state from `systemctl show` / `launchctl print`.
  - `tray-model.ts`: the tray item (state, Open, Start or Stop, Quit).
  - `words.ts`: every string on screen.

## Tests

```sh
pnpm --filter @aom/desktop test
```
