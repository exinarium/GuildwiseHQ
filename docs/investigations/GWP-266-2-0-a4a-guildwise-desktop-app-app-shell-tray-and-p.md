# GWP-266 (2.0 A4a): Guildwise desktop app: app shell, tray and preflight view with Fix buttons

Design report. Base: `development` at `bac67e06c`. Read alongside the A2 design (GWP-233, branch
`guildwise/gwp-233-2-0-a2-preflight-checks-as-data`, commit `d5a6c1276`) and the A11 design (GWP-245, commit `6adb08542`).

## 1. The question

Build the first part of the Guildwise desktop app (spec §4 "Guildwise app") for Windows, macOS and Linux:

- it shows A2's preflight list with a Fix button per line;
- it runs every fix that needs administrator rights behind one system prompt;
- it installs, starts, stops and restarts the runner;
- it lives in the tray or menu bar;
- it pairs with the existing code.

Unsigned development builds are enough. Pairing by link is GWP-267 (A4b), and signing and self-update are GWP-268 (A4c).

This report answers the open design questions:

- the framework;
- how the app reaches the runner;
- where fixes live and how they are batched;
- how the runner is installed;
- how the drawn states map onto A2's data.

## 2. Findings

### 2.1 What the runner offers today

- **Doctor.** `apps/runner/src/cli.ts` `doctor()` prints text. A2 moves it to `apps/runner/src/doctor/`:
  - `evaluateDoctor(probes)` returns `{record, lines}` per check;
  - `renderJson` gives `{version:1, checks}`;
  - shared zod `PreflightCheck` / `PreflightReport` go in `packages/shared/src/preflight`.

  A2 ships **fix ids only**:
  - `install-pdf-renderer`, `install-wsl2`, `install-yt-dlp`, `free-disk-space`;
  - `connect-code-hosting`, `add-ssh-key`, `sign-in-ai`, `install-ai-runtime`;
  - `create-approval-passkey`, `trust-approval-passkey`;
  - `turn-on-virtualization`, `turn-on-windows-feature`, `upgrade-to-wsl2`.

  It ships no fix execution and no "needs administrator" flag. Its states are `ok | running | needs_you | failed | waiting`. It has no "not checked yet" and no `--only`.
- **A11's contract** (GWP-245 §5) already names the fix commands the app must share (owner decision 1):
  - `guildwise-runner fix <id>` for runner-user fixes, in `apps/runner/src/preflight/fixes.ts`;
  - `guildwise-admin fix <id>` for root fixes: an allowlist of ids mapped to fixed argv, never free text;
  - a `runAs: 'runner'|'admin'|'manual'` per fix.

  A11 adds these only "if A2 does not ship fix execution", and A2 does not. This card and A11 must therefore build **one** registry. This design builds it, with A11's names, because A4a waits only on A2 while A11 also waits on A6 and A9.
- **Dedicated runner user.** A new install runs the runner as the system user `guildwise-runner`:
  - on Linux, a systemd **system** unit (`guildwise-admin service install`, `Restart=always`, `RestartPreventExitStatus=78`);
  - on macOS, a LaunchDaemon (`com.guildwisehq.runner`, `KeepAlive.Crashed`).

  The person's own account cannot run the runner CLI as that user without sudo. Local commands are rendered as `sudo -u guildwise-runner -H …/guildwise-runner …` (`policy/local-command.ts`). Under WSL they are `wsl -d <distro> -u <user> -- …`, which needs no password.
- **Root work.** All root work goes through `/usr/local/lib/guildwise/guildwise-admin`. It is root-owned, copied from the verified release, imports only `node:` built-ins, runs only under the bundled Node, and has an injectable `sys` for tests. Its verbs are `user create`, `service install|remove`, `docker …`, `readers …`, `migrate-user`, `apply`, `verify`. It has no `start/stop/restart` and no `fix`.
- **The approvals page** (`window/server.ts`) runs on 127.0.0.1:47600-47699 with node:http and strict Host/Origin rules. It uses browser-key sessions paired with the `approvals pair` CLI. It is a good pattern for a loopback API, but its auth is for browsers, not for a desktop app.
- **The installer.** The installer (`apps/server/src/installer/templates/*.sh`, `windows.ps1`) is served only per installer session token (`/install/:token/:file`, made by a signed-in user with step-up).
  - It runs as the person and asks `sudo -v` once (`authorize_once`).
  - It can run as root on Linux (`as_root` runs directly).
  - On macOS it refuses root and uses Homebrew.
  - `windows.ps1` elevates itself once (`Start-Process -Verb RunAs`) and handles restarts, but still asks `Read-Host` questions (A5 removes them).
- **Pairing.** `guildwise-runner pair --server <url> --code <code>` uses the code from the Workstations page (`POST /api/workstations/pairing-codes`, 30 minutes).
- **Repository.** The repository has no desktop framework yet. The web app is React 19 + Vite 8. The runner bundle uses tsup. `pnpm-workspace.yaml` `allowBuilds` lists only esbuild.

### 2.2 What the boards draw (the words to use)

- **fr-03**: "It fixes what is missing / Each check has a Fix button. You never open a terminal." This is the web page; the app is downloaded from here.
- **fr-04 / fr-11**: the app window, titled **"Guildwise setup"**. It has six lines, each with an icon state (done ✓, needs you →, failed ✗, running spinner, waiting empty).
  - Line titles on Windows / macOS / Linux, from the prototype `compChecks()`:
    - "Check this PC" / "Check this computer";
    - "Turn on the Windows feature that keeps agents separate" / "Create a separate account for the agents" / "Install the sandbox and a separate account for the agents";
    - "Build the agents' private space";
    - "Choose how careful to be";
    - "Create your approval passkey";
    - "Connect to {organization}".

    Each has the drawn sentence under it.
  - The system prompt on Windows: "Do you want to allow this app to make changes to your device?" plus the app's own line "Asked once. Used to turn on one Windows feature and nothing else."
  - The system prompt on macOS: "Guildwise wants to make changes." plus "Enter your password once, to create the agents' separate account."
- **fr-08**: "{computer} is connected", "Six checks passed. The app sits in your system tray and keeps itself up to date." ("menu bar" on macOS), "Online".
- **fr-09 / fr-10**: the drawn **failed-with-retry** pattern. A red callout with a bold first sentence and a plain second one, then a primary retry button ("I switched it on, check again", "Try again as administrator").
- **s-02**: a "Fix" button on a line that is not green. **np-07**: "Try again" on a failed step.
- The prototype's cancel ("No" on the prompt) only returns to the start. **A cancelled prompt, a failed fix, the runner states and the tray have no drawn words** (§6.4).

## 3. Options compared

### 3.1 Desktop framework

| | Electron | Tauri 2 | Wails / Neutralino |
|---|---|---|---|
| Language | TypeScript end to end; imports `@aom/shared` zod schemas | Rust backend + TS front end | Go / C++ backend |
| Toolchain in this repo | Node + pnpm (present). The `electron` package needs its install script allowed once | Rust, cargo and per-OS webview dev libraries (none present) | a new toolchain |
| Tray / menu bar | `Tray` on all three; Linux through StatusNotifier/AppIndicator | the same, through libappindicator | weaker |
| Child processes, elevation, loopback HTTP | Node built-ins (as in the runner) | Rust plugins | — |
| Runs the runner's JS without a separate Node | yes (`ELECTRON_RUN_AS_NODE=1`), useful for A5 on Windows | no | no |
| Size | ~80-100 MB (fr-03 draws "84 MB") | ~10 MB | small |
| Packaging, signing, update (A4c) | electron-builder (nsis/dmg/AppImage+deb), `electron-updater` | tauri-bundler, updater plugin | — |

**Decision: Electron**, with **electron-builder** for packages.

- Everything stays in the monorepo's TypeScript.
- The app imports the same shared schemas as the runner, server and web.
- It is the only option that adds no language or toolchain.
- The size cost is what the board already shows.

Tauri is the runner-up. Its only real gain is size, and that is not a requirement.

### 3.2 How the app reaches the runner

| Option | Before install | Dedicated user, no prompt | Windows (runner in WSL) |
|---|---|---|---|
| A. Spawn the runner CLI | no runner | **no**: needs `sudo -u` (a password every time) | yes (`wsl -u`) |
| B. Unix socket + group membership | — | needs a re-login for the new group | AF_UNIX does not cross WSL |
| C. Through the Guildwise server | — | puts the server in the path of local fixes (against G1/G5 spirit); does not work before pairing | — |
| **D. Loopback app API served by the runner + one-time app link token** | install batch | **yes** | yes (WSL forwards 127.0.0.1) |

**Decision: D for everything the running runner can do, plus an elevated batch for everything else.**

- **Channel 1, the app API.** A loopback HTTP API inside the runner service carries:
  - the status;
  - the checks (A2 evaluation, in-process);
  - the runner-user fixes;
  - re-checks;
  - pairing an installed runner.

  It needs no prompt.
- **Channel 2, the elevation broker.** One OS prompt per batch runs **one** root process: `guildwise-admin …`, or the installer in app mode when nothing is installed yet. It carries:
  - install;
  - administrator fixes;
  - service start, stop and restart;
  - creating the app link for an existing install.

The app link (§4.4) is created inside a root batch. That is the only moment a secret for the app is minted, and the person has just approved the system prompt.

### 3.3 Where fixes live

- (a) Fix code in the app: rejected. It is a copy, and the terminal installer could not run it (owner decision 1).
- (b) **Chosen.** One registry with shared metadata in `packages/shared/src/preflight/fixes.ts`:
  - runner implementations in `apps/runner/src/preflight/fixes.ts` (`guildwise-runner fix`);
  - root implementations in `guildwise-admin fix`.

  The app gets each check's resolved fix (`{id, runAs, available}`) **from the runner** through the app API. A runner newer than the app therefore never shows a button the app cannot run. The app keeps no list.

### 3.4 How the runner gets installed

- (a) Re-implement the installer bootstrap in the app: rejected. It would be a third copy (bash, PowerShell, app).
- (b) Run the installer as the person with a GUI `SUDO_ASKPASS`: rejected. The app would draw its own password box, which is not the system prompt, and the app would handle the password.
- (c) **Chosen: the same installer in an "app mode", run once as root through the elevation broker.** The bash installer stays the single bootstrap (as in A11 §4c). App mode is additive, so the terminal one-liner is untouched:
  - `--app`: non-interactive;
  - allowed as root with `--for-user <name>`;
  - no Homebrew on macOS in dedicated mode (the runner runs on the bundled Node from the admin tools);
  - progress written as JSON lines to a root-created file;
  - optional `--pairing-code`;
  - ends with `guildwise-admin app-link` and `guildwise-admin fix --needed`.
- On **Windows**, the app runs the fetched `windows.ps1` through UAC (it already elevates once and continues after a restart). A5 ("one prompt, one restart, resume") hides the console and removes its questions. A4a does not change `windows.ps1`.

## 4. Design

### 4.1 Package layout: `apps/desktop` (`@aom/desktop`)

```
apps/desktop/
  package.json            electron, electron-builder (dev), react, react-dom, @aom/shared, zod
  electron-builder.yml    appId com.guildwisehq.app, productName "Guildwise";
                          linux: AppImage + deb; mac: dmg + zip (unsigned); win: nsis (unsigned)
  vite.config.ts          renderer build (React), base './'
  tsup.config.ts          main + preload bundles (cjs for preload)
  src/core/               pure TypeScript, NO electron import: everything unit-tested here
    platform.ts           detect os / arch / WSL distro, paths of the app link file per OS
    runner-locate.ts      installed? dedicated or current user? instance; service names (unit/plist/WSL)
    service.ts            state read (systemctl show / launchctl print / wsl … systemctl show) + parse; start/stop/restart plans
    app-api-client.ts     typed client of the runner app API (fetch, bearer, timeouts, zod-parsed)
    elevate.ts            per-OS command builders for ONE elevated process + exit/stderr → {ok|refused|failed}
    fix-plan.ts           planFixes(records, fixes, selection) → {admin: ids[], runner: ids[], none: ids[]}
    setup-steps.ts        view model: A2 records → the six drawn steps + "More checks", per-line UI state
    installer.ts          fetch the app-mode installer from the server, run it through elevate, read progress
    pairing.ts            PairingMethod interface; CodePairing (A4a); slot for LinkPairing (A4b)
    tray-model.ts         runner state → tray icon, tooltip and menu items
    controller.ts         state machine: not-installed → installing → loading → ready; fix / fix-all / re-check loops
  src/main/               Electron main: app lifecycle, single-instance lock, BrowserWindow, Tray, IPC handlers, login item
  src/preload/index.ts    contextBridge: a small typed API (getState, subscribe, fix(ids), fixAll(), install(code, server),
                          runner(action), pair(code, server), open/quit). contextIsolation on, nodeIntegration off,
                          sandbox on, CSP default-src 'self'
  src/renderer/           React: App, SetupWindow, StepLine, CheckLine, Callout, RunnerBar, PairPanel, LinkPairingSlot
    words.ts              EVERY string on screen (drawn words as written; undrawn ones marked `// undrawn`)
    tokens.css            imported from apps/web/src/tokens.css at build time (as the runner's window does)
  test/                   vitest (node + jsdom), no Electron binary needed
  README.md               dev run, build, layout
```

Root `package.json` scripts get `desktop:dev` and `desktop:build`. `pnpm-workspace.yaml` `allowBuilds` gets `electron: true`, so the Electron binary downloads on install. **This needs the owner's or DevOps' approval** (`aom devops install pnpm add electron --dev`). Unit tests do not need the binary, so the builder can work before the approval.

### 4.2 Shared additions (`packages/shared`)

`src/preflight/fixes.ts` (next to A2's `index.ts`):

```ts
export const FIX_RUN_AS = ['runner', 'admin', 'manual'] as const;
export const FIX_PLATFORMS = ['linux', 'darwin', 'wsl', 'win32'] as const;
export const PreflightFixSchema = z.object({
  id: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  runAs: z.enum(FIX_RUN_AS),
  platforms: z.array(z.enum(FIX_PLATFORMS)).min(1),
});
/** The one registry (owner decision 1): the app, the terminal installer (A11) and the runner read it. */
export const PREFLIGHT_FIXES: Record<string, PreflightFix> = {
  'install-pdf-renderer':   { id: 'install-pdf-renderer', runAs: 'runner', platforms: ['linux', 'darwin', 'wsl'] },
  'install-yt-dlp':         { id: 'install-yt-dlp',       runAs: 'runner', platforms: ['linux', 'darwin', 'wsl'] },
  'userns-bwrap':           { id: 'userns-bwrap',         runAs: 'admin',  platforms: ['linux'] },        // A11 §5 name
  'set-up-docker':          { id: 'set-up-docker',        runAs: 'admin',  platforms: ['linux', 'darwin'] },
  'turn-on-windows-feature':{ id: 'turn-on-windows-feature', runAs: 'admin', platforms: ['win32'] },
  'install-wsl2':           { id: 'install-wsl2',         runAs: 'admin',  platforms: ['win32'] },
  // everything else A2 names (sign-in-ai, connect-code-hosting, create-approval-passkey, trust-approval-passkey,
  // install-ai-runtime, add-ssh-key, free-disk-space, turn-on-virtualization, upgrade-to-wsl2) is 'manual' until its
  // own card (A7, A8, A9, A5) gives it an implementation: no Fix button for them in A4a.
};
```

`src/preflight/steps.ts`: the drawn six steps as data, so A3 (web `/start/computer`) and A11 can reuse them:

```ts
export const SETUP_STEPS = [
  { id: 'computer',      checks: ['free-disk', 'node', 'git', 'config'] },
  { id: 'separation',    checks: ['virtualization', 'sandbox-windows-steps'] },          // + the runner-installed state
  { id: 'private-space', checks: ['sandbox', 'devops-box', 'docker-daemon', 'sealing-key'] },
  { id: 'safety',        checks: [] },                                                   // A6 fills it
  { id: 'passkey',       checks: ['approval-passkey'] },
  { id: 'connected',     checks: ['server-connection', 'server-health', 'server-ca'] },
] as const;
```

- Titles and sentences per OS stay in the app's `words.ts`. They are screen words, not check data.
- Every A2 record not named in a step is listed under "More checks", in A2 order. This includes AI, code hosting, tools and instance ids such as `repo-broken:*` and `pairing-*`. The list is collapsed while all of them are ok, and opened by default when one is not.
- No check is dropped and none is copied (requirement 2).

`src/desktop/app-api.ts`: zod schemas of the app API below (`AppStatus`, `AppChecks`, `FixJob`, `PairRequest`).

### 4.3 Runner additions (`apps/runner`)

1. **`src/preflight/fixes.ts`**: `runnerFix(id, ctx)` for the `runAs: 'runner'` ids.
   - `install-pdf-renderer` runs the existing `pdf-renderer install` code.
   - `install-yt-dlp` runs the existing toolchain extras install.

   Each fix returns `{ id, ok, detail }`. `detail` is one plain sentence that went through `redactSecrets`.
2. **`fix` command**: `guildwise-runner fix <id...> [--json]` runs runner fixes in order. With `--json` it prints `{version:1, results:[…]}`. It refuses ids whose `runAs` is not `runner`. This is the command A11's bash calls (`runner fix <fixId>`).
3. **Resolved fixes in the check data.** `resolveFix(record, platform)` gives `{ id, runAs, available }`. `available` is true when the registry entry lists this platform and runAs is not `manual`. It is used by the app API only, so A2's `doctor --json` output stays exactly A2's.
4. **Attach the two Linux admin fixes to A2 records**. This is additive: a `fixId` on a record that had none.
   - `sandbox` and `devops-box` failed **and** `/proc/sys/kernel/apparmor_restrict_unprivileged_userns` = `1` → `fixId: 'userns-bwrap'`.
   - `docker-daemon` failed or needs_you while the policy says rootless and the rootless daemon is not set up → `fixId: 'set-up-docker'`.

   Add both ids to `PREFLIGHT_FIX_IDS`.
5. **App API**, in `src/app-api/server.ts` and started from `runner.ts` next to the approvals page when `app-link.json` exists:
   - **Binding.** Binds `127.0.0.1:<port>` only. The port comes from `app-link.json`; it never picks its own.
   - **Request checks**, all of them, refused otherwise:
     - `Host` exactly `127.0.0.1:<port>` (421 otherwise);
     - **no `Origin` header** (403), because any web page's fetch sends one and the app's main process does not;
     - no CORS headers;
     - `Authorization: Bearer <token>` with a SHA-256 compare in constant time against `tokenSha256` (401);
     - body at most 16 KB;
     - rate limit 120/min.
   - **Endpoints** (`/app/v1/…`):
     - `GET status` → `{ version, instance, runnerUser, paired, computerName, organizations:[{name, connected}] }`;
     - `GET checks` → `{ report: PreflightReport, fixes: Record<fixId, {runAs, available}> }`. It runs A2's `evaluateDoctor(realProbes)` in-process. Only one evaluation runs at a time, and a second caller gets the same promise.
     - `POST fix {ids}` → `{ jobId }`. It runs runner fixes one after another and refuses admin or manual ids (400). `GET jobs/:id` → `{ state: 'running'|'done', results:[{id, ok, detail}] }`. Jobs are kept 10 minutes.
     - `POST pair {server, code, name?}` → `{ ok, detail }`. It calls the same code as `guildwise-runner pair` (an extra pairing for an already paired runner). The code is never logged.
   - **Secrets.** Nothing secret is returned: details are redacted, and no token, key or credential path appears. The token itself is never logged.
6. **Pairing an unpaired installed runner.** If the service cannot run unpaired, the app uses the admin batch's `pair` (4.4). The builder checks how `start` behaves with no pairing and picks the path. This is noted in the thread.

### 4.4 `guildwise-admin` additions (root, allowlisted, `node:` built-ins only)

- **`fix <id...> [--json]`**: only the `admin` ids above, each mapped to fixed argv:
  - `userns-bwrap` writes an AppArmor profile for the root-owned bwrap (the `apparmorText`/`ensureAppArmor` pattern that already exists for rootless Docker) and reloads it;
  - `set-up-docker` is the existing `dockerSet(sys, 'rootless', …)`;
  - an unknown id → exit 64, nothing run.
  - Prints one JSON result per id (`{id, ok, detail}`) and runs all ids even when one fails.
- **`fix --needed`**: run inside the install batch. It runs `runuser -u <runner user> -- <runner root>/current/aom-runner doctor --json` (Linux; `sudo -u` on macOS) and parses the JSON as data only. It then runs the admin fixes from the allowlist that the failing records name. This is what makes "download, open, approve one prompt" true for a fresh install.
- **`service start|stop|restart`**:
  - Linux: `systemctl start|stop|restart <unit>`;
  - macOS: `launchctl bootstrap` + `kickstart -k`, `bootout`, `kickstart -k`;
  - `--instance` respected.
- **`app-link --for-user <name> [--port <n>]`**:
  - makes a 32-byte random token;
  - writes `<runner data root>/app-link.json` = `{version:1, tokenSha256, operator:<name>, port, createdAt}` (runner user, 0600, via the existing `writeUserFile` with its symlink checks);
  - writes the operator's link file (operator, 0600, same guards):
    - Linux: `~/.config/guildwise/app-link[-<instance>].json`;
    - macOS: `~/Library/Application Support/Guildwise/…`;
    - content `{version:1, port, token, instance}`;
  - picks the port by binding a test socket in 47700-47799;
  - restarts the service, so the runner starts the app API.

  Running it again rotates the token.
- **`pair --server <url> --code <code>`**: runs the runner's own `pair` as the runner user. It drops privileges, so root never runs runner-tree code.
- **`progress --file <name>`**, an option on every verb above and on the installer's app mode:
  - progress JSON lines are appended to `/var/run/guildwise-app/<name>.jsonl`;
  - the directory is root-owned 0755 and the file 0644, created with `O_EXCL|O_NOFOLLOW`;
  - `<name>` must match `^[a-z0-9]{16,40}$`;
  - root never writes to a path the person chose.

### 4.5 Installer app mode (server templates, additive)

- **Route.** New `GET /install/app/:file` (`linux.sh`, `macos.sh`, `windows.ps1`): unauthenticated and rate-limited. It renders the same templates with **no** pairing code and no session token, so progress reports to the server are skipped when the token is empty.
  - The app fetches it from the server address it was given. A4b will add the per-download token route.
  - Response headers are as today.
- **`common.sh` and `linux.sh` / `macos.sh`.** A new `--app` flag (`OPT_APP=1`) changes only these:
  - it allows root and requires `--for-user <name>` (the person whose app called it);
  - `RUNNER_MODE` is always dedicated;
  - questions are answered as with `--yes`, so the policy stays Strict until A6;
  - it skips `open_approvals_page` and the Claude sign-in (A8);
  - on macOS it skips Homebrew, `detect_system`'s root refusal and `install_tools` (Node comes from the admin tools; git from the Xcode tools, `install_xcode_clt` as today);
  - `report` also appends `{step,status,detail}` to the progress file;
  - with `--pairing-code <code>` (from the app) it runs `pair_runner` as today, and without it pairing is left to the app;
  - at the end it runs `run_admin app-link --for-user <name>` then `run_admin fix --needed`.
- **Windows.** `windows.ps1` is unchanged in A4a (GWP-244 and A5 own it). The app runs the fetched file with `Start-Process powershell -Verb RunAs` and reads nothing from it but the exit code. It then waits for the WSL runner and its app API to answer.
- **A11 overlap.** A11 changes the same files (line helpers, `run_checks`, `report` 4th argument). Keep the A4a change to the `--app` branches and the progress file, so both merges stay mechanical. Whichever card lands second rebases on the other's helpers.

### 4.6 One elevation per Fix or Fix all (`src/core/elevate.ts`, `fix-plan.ts`)

```ts
type Elevated = { ok: true; stdout: string } | { ok: false; reason: 'refused' | 'failed'; detail: string };
elevate(cmd: { file: string; args: string[] }, opts: { prompt: string }): Promise<Elevated>
```

| OS | One process | Refused / cancelled |
|---|---|---|
| Linux | `pkexec <file> <args…>` (absolute path; pkexec clears the environment) | exit 126 (dismissed) or 127 (not authorized) |
| macOS | `osascript -e 'on run argv' -e 'do shell script (item 1 of argv) with prompt (item 2 of argv) with administrator privileges' -e 'end run' -- <cmd> <prompt>`, where `<cmd>` is POSIX single-quote escaped | stderr contains `(-128)` (user cancelled) |
| Windows | `powershell.exe -NoProfile -NonInteractive -Command "$p = Start-Process -FilePath … -ArgumentList … -Verb RunAs -Wait -PassThru; exit $p.ExitCode"` | the "canceled by the user" error (Win32 1223) |

Planning, for Fix (one line) or Fix all:

1. Take the selected lines: one line, or every line whose state is `failed` or `needs_you` and whose resolved fix is `available`.
2. `planFixes` splits them into `admin` and `runner`.
3. When `admin` is not empty, run **one** `elevate(guildwise-admin fix <all admin ids> --json --progress-file <n>)`. Every admin line shows `running` while it waits.
   - Refused: every admin line gets the "not given" failed state (§6.4) with "Try again as administrator", and **no admin fix ran**.
   - Ran: each line gets its own result.
4. Run the runner fixes through `POST /app/v1/fix`, whatever happened to the admin batch, because they need no rights.
5. Re-check: `GET /app/v1/checks`. Every touched line shows `running` until its new record arrives. A line whose fix failed shows the fix's `detail` with "Try again", even if the re-check still says failed.

Do not use a library such as `sudo-prompt`. The three builders above are small, take no shell string on Linux or Windows, and their refusal mapping is exact and unit-tested. `@vscode/sudo-prompt` is the fallback if macOS quoting proves fragile.

Prompt text:
- macOS: the `with prompt` text from fr-11 for install ("Enter your password once, to create the agents' separate account."). For a fix batch the text is undrawn: "Enter your password once, to fix what this computer needs." (`words.ts`).
- Linux: pkexec shows polkit's own text.
- Windows: UAC shows the publisher only. The app shows the fr-04 line "Asked once. Used to turn on one Windows feature and nothing else." in the window during the prompt, for the install only.

### 4.7 Runner state, Start / Stop / Restart

- **Read** without rights, every 5 s while the window is open and every 30 s in the tray. Parsed by `service.ts`:
  - Linux: `systemctl show <unit> -p LoadState,ActiveState,SubState,Result,ExecMainStatus`;
  - macOS: `launchctl print system/<label>` (state, last exit code);
  - Windows: `wsl.exe -d <distro> -u root -- systemctl show …`;
  - legacy current-user installs: `systemctl --user` / `launchctl print gui/<uid>/<label>`.
- **States:**
  - `not-installed`: no unit or plist, and no current-user runner.
  - `running`: active, and the app API answers (`connecting` while active but the API does not answer yet, at most 30 s).
  - `stopped`: inactive with a clean result.
  - `failed`: failed, or `activating (auto-restart)` with a non-zero status, or exit 78 (the start-up refusal), or no API answer after 30 s.
- **Actions.** Start, Stop and Restart go through `elevate(guildwise-admin service <verb>)` (one prompt each) for the dedicated user. Without a prompt in two cases:
  - under WSL: `wsl -u root -- systemctl <verb>`;
  - for a legacy current-user install: `systemctl --user`, `launchctl kickstart gui/…`.

  System services need administrator rights by design. Adding a standing grant (a polkit rule or sudoers) would undo 1.10.0's "no standing root path", so this design does not. Noted in the thread as a possible later change, not in the backlog.
- **Install when missing.** The `not-installed` state shows the six steps as waiting, the server and code fields, and the primary button (§6.4). Pressing it:
  1. fetches `/install/app/<os>`;
  2. runs it through `elevate(...)` (one prompt);
  3. tails the progress file and moves the six lines as the installer reports;
  4. reads the app link file, starts the API client and loads the checks.

  "Start" after install is part of the installer (`service install --start`).

### 4.8 Window, tray and lifecycle (`src/main`)

- **One window**, 460×640, not resizable below that, title "Guildwise setup" (fr-04).
  - Close hides the window (`close` → `preventDefault` + `hide`) unless the app is quitting.
  - macOS: `app.dock.hide()` while the window is hidden, so the app is a menu-bar app.
- **`requestSingleInstanceLock`**: a second launch shows the window.
- **Login item** on after a successful install: `app.setLoginItemSettings({openAtLogin:true, openAsHidden:true})` on macOS and Windows, and `~/.config/autostart/guildwise.desktop` on Linux.
- **Tray** (`tray-model.ts`, pure). Icon per state (running, stopped, failed, not installed); tooltip "Guildwise: <state words>". The menu:
  1. the state line (disabled item);
  2. "Open";
  3. "Start" or "Stop" (by state: Start when stopped, failed or not running; Stop when running);
  4. a separator;
  5. "Quit".

  Restart is in the window (the runner bar), so the tray menu stays at the three actions the card asks for.
- **Linux tray.** It needs a StatusNotifier host. GNOME without the AppIndicator extension shows none. Electron cannot detect this reliably, so the app logs it, and on Linux the first close shows a one-time note in the window. This is a rare case for the thread.

### 4.9 Pairing (requirement 7)

- `pairing.ts` defines `interface PairingMethod { kind: 'link' | 'code'; available(): Promise<boolean>; pair(…) }`.
  - A4a ships `CodePairing`.
  - `LinkPairingSlot` is a renderer component that renders nothing until A4b registers `LinkPairing`. A4b reads the token passed through the download. The controller tries `link` first, then `code`.
- **The code panel** sits under the "Connect to …" step while not connected. It has:
  - "Server address", prefilled from the build-time `GUILDWISE_DEFAULT_SERVER`, editable;
  - "Pairing code";
  - a "Connect" button.

  The code is trimmed and upper-cased, length 4-20, and the server checks it.
  - Not installed: the code goes to the install batch (`--pairing-code`).
  - Installed and running: `POST /app/v1/pair`.
  - Installed and not running: `elevate(guildwise-admin pair …)`.
- **The code and server address are never stored.** After pairing, the API status gives the organization name, which replaces "your organization" in "Connect to {organization}". The web Workstations page then shows the computer connected, as today.

### 4.10 Rendering A2's data: per-line UI state (`setup-steps.ts`)

| A2 state / app situation | Icon (prototype) | Words under the title | Button |
|---|---|---|---|
| no report yet (first load, runner stopped) | empty | "Not checked yet." *(undrawn)* | — |
| `waiting` | empty, subtle text | the record's detail | — |
| `running`, or fix/re-check in flight | spinner | the record's detail | — |
| `ok` | ✓ | the record's detail | — |
| `needs_you` | → | the record's detail | **Fix** if the fix is `available` |
| `failed` | ✗ | the record's detail | **Fix** if the fix is `available` |
| fix returned `ok:false` | ✗ + red callout | callout: the fix's `detail` | **Try again** |
| elevation refused | ✗ + red callout | §6.4 words | **Try again as administrator** |

- A **step** line shows its worst member state. Its sentence is the drawn one while it is waiting, ok or running. When it is not ok, the failing member's detail is shown under it.
- The member checks are listed under the step when it is opened. A step with a not-ok member opens by itself.
- **"Fix all"** is shown in the window header while at least one line has an available fix.
- **The safety step** shows `waiting` with its drawn sentence until A6, with no button. The Strict policy is still written by the installer.
- **fr-08 "connected"** is shown when every step is ok. Its title and sentence come from the board, with "system tray" or "menu bar" by OS. "Online" shows when `organizations[].connected`.
- **Accessibility.** Every icon has an `aria-label` with the state in words (ok, running, needs you, failed, waiting, not checked yet), so colour is never the only signal.

## 5. Data and API summary

- **Shared:**
  - `PREFLIGHT_FIXES`, `PreflightFixSchema` (`preflight/fixes.ts`);
  - `SETUP_STEPS` (`preflight/steps.ts`);
  - `AppStatusSchema`, `AppChecksSchema`, `FixJobSchema`, `PairRequestSchema`, `AppLinkFileSchema` (`desktop/app-api.ts`).
- **Runner files:**
  - `app-link.json` `{version, tokenSha256, operator, port, createdAt}` (0600, runner user);
  - the operator's link file `{version, port, token, instance}` (0600, operator).
- **Runner app API v1**: `GET status`, `GET checks`, `POST fix`, `GET jobs/:id`, `POST pair`.
- **guildwise-admin:** `fix <ids…>|--needed`, `service start|stop|restart`, `app-link`, `pair`, `--progress-file`.
- **Runner CLI:** `fix <ids…> [--json]`.
- **Server:** `GET /install/app/:file`.

## 6. Risks, rules and words

### 6.1 Security

- The app API is a new loopback listener. It needs all of:
  - the bearer token (minted only inside a root batch the person approved);
  - an exact Host;
  - no Origin.

  Tests must cover: a wrong token, no token, an `Origin: https://evil` with a valid token (refused), the Host `localhost`, and a large body.
- The elevated process is always either the root-owned `guildwise-admin` or the installer fetched over HTTPS from the person's own server. That is the same trust as today's `curl … | bash` with sudo.
- The installer file sits in the person's 0700 temp folder between fetch and prompt. Code running as the same person could change it, but such code could already show its own prompt. Noted, as for today's one-liner.
- Root never writes to a path chosen by the person (§4.4 progress file, link files through `writeUserFile`).
- G1/G2: the app sends nothing to the server except the existing pairing call and the installer fetch. No git, AI or database sign-in passes through the app.

### 6.2 Old way unchanged

- The terminal installer without `--app`, `windows.ps1`, `setup`, `git-connect --ssh` and hiring one agent are untouched.
- The token route `/install/:token/:file` is unchanged.
- A2's `doctor` and `doctor --json` output is unchanged, apart from the two extra fix ids on records that had none. The text is byte-identical.

### 6.3 Unverified (for the thread and the manual test)

- `launchctl print system/<label>` as a non-root user. If it is refused, use `launchctl list | grep` as a fallback.
- The polkit text pkexec shows.
- WSL 127.0.0.1 forwarding in `networkingMode=mirrored` and NAT. The default NAT mode forwards; noted.
- The Xcode tools dialog on a Mac without git. It is Apple's install dialog, a second window but not a second authorization; rare case, noted.

### 6.4 Undrawn words (proposed)

These are built only from drawn or existing product words and kept in `apps/desktop/src/renderer/words.ts`, pending owner confirmation. This is the same rule the owner accepted for B4 (ledger `fcf7c081`).

| Situation | Words |
|---|---|
| Not checked yet (line) | "Not checked yet." |
| Not installed (primary button under the six waiting lines) | "Set up this computer" |
| Code panel | "Server address", "Pairing code" (from the Workstations page), "Connect" |
| Elevation refused or cancelled | callout **"Administrator rights were not given."** "Nothing that needed them was changed." + "Try again as administrator" (drawn button, fr-10) |
| Fix failed | callout with the fix's own `detail` + "Try again" (np-07) |
| Runner bar | "Guildwise is running" / "Guildwise is stopped" / "Guildwise could not start." + "Start", "Stop", "Restart" |
| Runner failed detail | exit 78: "It stopped itself at start-up because a check failed. Open the list below." Otherwise: "It stopped with an error." |
| Tray | state line as the runner bar; "Open", "Start" / "Stop", "Quit" |
| Fix all | "Fix all" |
| macOS prompt for fixes | "Enter your password once, to fix what this computer needs." |

The administrator sentence comes from the installer ("Administrator rights were not given."). "Try again" is from np-07. "Fix" is from s-02.

## 7. Acceptance criteria → design

| AC | Design |
|---|---|
| Builds and opens on all three (unsigned); shows A2's list, the same checks as the terminal installer | 3.1, 4.1 (electron-builder, CI matrix §8); 4.3 app API `checks` = A2 `evaluateDoctor`; 4.2 steps + "More checks" list every record |
| Fix button on every failing check with a fix; press → fix → re-check → new state | 4.3 resolved `available` fixes; 4.6 steps 4-5; 4.10 |
| Fix all with several admin fixes → exactly one prompt, all run | 4.6 one `guildwise-admin fix <ids…>`; 4.4 |
| Cancel/refuse → drawn failed state + retry; no elevated fix ran | 4.6 refused mapping; 4.10; 6.4 |
| A fix that fails → failed state with the fix's reason | 4.3 `{id, ok, detail}`; 4.10 |
| Installs the runner when missing, starts it, shows running/stopped/failed; Start/Stop/Restart | 3.4, 4.5, 4.7 |
| Tray or menu bar; close keeps it running; state, Open, Start/Stop, Quit | 4.8 |
| Pairs with the existing code; the web page shows connected | 4.9 |
| Empty, waiting and failed states of fr-03/04/08/11 present and matching | 2.2, 4.10, 6.4 (fr-03 is the web page: the app's "not installed" view is the fr-04 window with all lines waiting) |
| Terminal installer, SSH keys, one-agent hiring unchanged | 6.2; installer tests run unchanged |
| Help page has a desktop app section | §8 docs |

## 8. Build order, tests and docs

Build order (commit after each step):

1. **Shared and runner:**
   - `preflight/fixes.ts`, `steps.ts` and `desktop/app-api.ts`;
   - the runner `fix` command and fixes;
   - resolved fixes;
   - the app API with its tests.
2. **`guildwise-admin`:** `fix`, `--needed`, `service start|stop|restart`, `app-link`, `pair` and the progress file, with tests in `apps/runner/test/admin/` (fake `sys`, `--dry-run`).
3. **The `apps/desktop` core**, pure: elevate builders, fix-plan, setup-steps, service parsing, tray model and controller, with vitest.
4. **The Electron main, preload and renderer**, plus `words.ts`.
5. **Server:** `/install/app/:file` and the `--app` mode in the templates. Tests in the existing installer test style, running the template under a fake PATH:
   - as root with `--for-user`;
   - no questions;
   - progress file written;
   - `app-link` and `fix --needed` called;
   - no-`--app` output unchanged.
6. **CI:** a `desktop` job on `ubuntu-latest`, `macos-latest` and `windows-latest` that runs `pnpm -C apps/desktop build && electron-builder --publish never` and uploads the unsigned packages as artifacts. Signing is A4c.
7. **Docs:**
   - a "The Guildwise app" section in `apps/web/src/help/articles/workstations-and-installer.md`: what it does, the six lines and "More checks", Fix and Fix all with the one prompt, Start/Stop/Restart, the tray or menu bar, connecting with the code (link pairing follows);
   - `docs/RUNNER.md` (`fix`, the app API, the new admin verbs);
   - `apps/desktop/README.md`.

   `apps/web/src/test/help.test.tsx` must still pass.

Unit tests (the card's test plan):

- `setup-steps.test.ts`: A2 records in every state render the right icon, words and button. Fix only on `failed`/`needs_you` with `available`. "Not checked yet" with no report. Steps take the worst member state. Unknown records go to "More checks".
- `fix-plan.test.ts`: a mixed selection gives exactly one admin batch with all admin ids, runner ids apart, manual ids dropped. Fix all on three admin plus two runner gives one `elevate` call (spy).
- `elevate.test.ts`:
  - per-OS argv, no shell interpolation, macOS quoting with `'` and `"` in paths;
  - pkexec 126/127, osascript `-128` and Windows 1223 → `refused`;
  - other exits → `failed`.
- `controller.test.ts`:
  - a refused batch → admin lines show the refused state, the runner fixes still ran, the elevated fix was never called again;
  - a failed fix shows its detail and "Try again";
  - re-check after fix.
- `service.test.ts`: recorded `systemctl show` / `launchctl print` outputs → running, stopped, failed (including exit 78), not-installed.
- `tray-model.test.ts`: Start versus Stop by state; Open and Quit always present.
- Runner `app-api.test.ts` covers:
  - auth (token, Host, Origin, size);
  - `checks` gives a schema-valid report;
  - `fix` refuses admin ids;
  - `pair` never logs the code.
- Runner `fix-cli.test.ts`.
- Admin `admin-fix.test.ts` and `admin-app-link.test.ts`:
  - file modes and owners;
  - a symlinked link-file target refused;
  - an unknown fix id gives exit 64.

Left for the testers (not unit): the Linux CI integration with a real runner (list checks, a runner fix, re-check, start/stop/restart reflected in window and tray), and the manual per-OS run from the card's test plan. No existing E2E spec changes (`installer.spec.ts`, `pairing.spec.ts` must stay green).

## 9. Assumptions about unlanded dependencies

A2 (GWP-233) is in build. These come from its design (`d5a6c1276`):

1. **Shared types.** `PreflightCheck`, `PreflightReport`, `PREFLIGHT_STATES` (`ok|running|needs_you|failed|waiting`) and `PREFLIGHT_FIX_IDS` are exported from `packages/shared/src/preflight`. If they move or are renamed, only imports change.
2. **In-process evaluation.** `evaluateDoctor(realProbes(ctx))` can be called in-process by the runner service. If only the CLI exists, the app API spawns its own `doctor --json` as the runner user (it already is that user), and nothing else changes.
3. **Check ids.** The ids used in `SETUP_STEPS`: `free-disk`, `node`, `git`, `config`, `virtualization`, `sandbox-windows-steps`, `sandbox`, `devops-box`, `docker-daemon`, `sealing-key`, `approval-passkey`, `server-connection`, `server-health`, `server-ca`. If one is different, only `steps.ts` changes. Records not in a step still show under "More checks".
4. **Fix data.** A2 gives fix ids with no execution and no administrator flag. If A2 adds a run-as or needs-admin field, `PREFLIGHT_FIXES` takes it from there instead.
5. **"Not checked yet".** It is not an A2 state; the app uses it only before the first report.
6. **No `--only`.** A2 has no `--only`, so the re-check re-runs the full evaluation (one at a time, shared promise). If A11 adds `--only`, the app API may use it.

Coordination, not a dependency: A11 (GWP-245) builds on the same registry and command names (`guildwise-runner fix`, `guildwise-admin fix`, `runAs`). If A11 builds first, A4a reuses its registry. If it builds second, A11 imports this one.

## 10. Rare cases (card thread, not backlog)

- A Linux desktop without a StatusNotifier host (GNOME without the AppIndicator extension).
- An installed runner with no pairing whose service will not start.
- A Mac without git (the Xcode tools dialog).
- WSL mirrored networking.
- A prompt per Start/Stop/Restart for the dedicated service; a standing grant is a later owner decision.
- Two runner instances on one machine: the app manages the default instance; `--instance` is plumbed through but there is no UI to pick one.
