# Guildwise HQ — Runner Guide

The runner is a Node.js CLI that runs on your workstation, connects to the server over WebSocket, and executes agent shifts. Each shift runs an agent in an isolated git worktree with its own home directory and config.

## Installation and setup

### Requirements

- **Node 22.23** (use `nvm use` or download from https://nodejs.org)
- **Git 2.40 or later** (for worktree support)
- **Docker** (optional; needed for testers to run containers)

### Guided install (recommended)

The app generates an installer for each workstation: **Workstations, Add a workstation** (see "Add a workstation" in `docs/USER-GUIDE.md`). It gives you either a one-line command or a script to download:

```sh
curl -fsSL 'https://aom.example.com/install/<short-lived-token>/install.sh' | bash        # Linux, macOS (install-mac.sh), WSL2
irm 'https://aom.example.com/install/<short-lived-token>/install.ps1' | iex               # Windows (PowerShell)
```

The link works for 30 minutes. The script embeds the server URL, a fresh **single-use pairing code** made for that wizard session (only its hash is stored) and the checksum of the runner release; it embeds no long-lived secret. Each time a link is opened a new code is minted and the previous one stops working, and starting the wizard again retires the older unused codes.

**What the Linux installer does** (also run inside Ubuntu by the Windows script), each step shown and reported to the wizard page:

1. checks the system (64-bit, not root, apt, dnf or pacman);
2. asks for administrator rights once ("Administrator rights (once)") and installs the baseline with the package manager (see "Installer flags" under Local permissions); git older than 2.40 (Ubuntu 22.04, Debian 12) is replaced by the git-core PPA build or, on Debian, a pinned and checksummed git compiled into `~/.local`;
3. uses Node 22 if present, otherwise installs it with nvm;
4. installs Claude Code (`npm install -g @anthropic-ai/claude-code`);
5. yt-dlp is installed later by `guildwise-runner setup` (item 6 of the one screen, default yes), as the runner user in the runner's own folder; Docker for the runner is set up later, rootless by default ("Docker for the runner");
6. downloads `aom-runner-<version>.tgz` from the app, verifies its sha256 against the value embedded in the script and unpacks it to `~/.local/share/guildwise/runner/<version>` (`current` points at the active version; `~/.local/bin/aom-runner` and `aom` link to it);
7. pairs (`guildwise-runner pair`) with the workstation the one-time code belongs to. A machine that already has a runner (any server or organization) keeps it: the installer upgrades it only if the server offers a newer version, and the new code pairs it with the new workstation instead of failing or installing a second copy; a code that was already used (the same command run again) is reported and the existing pairing stays;
8. asks which folders hold your code (suggests `~/src`) and runs `guildwise-runner repos add` for each;
9. walks you through the `claude` sign-in: subscription (browser login, usage counts against your plan) or API key (stored in `config.json`, mode 0600), or later;
10. installs the systemd **user service** `aom-runner` (unit in `~/.config/systemd/user`, `PATH` set to the Node and Claude directories), enables lingering (`loginctl enable-linger`) so it survives logout and starts at boot, waits for the runner to connect and runs `guildwise-runner doctor`, streaming each line to the wizard;
11. **Preparing your projects**: waits for the projects' clones and development environments with `guildwise-runner ready --wait 900` and ends with **Ready**, or with exactly what is still missing and how to fix it (see "Ready command").

**1.10.0 changes to the install** (the numbering above is the older flow; the installer now adds these steps).

- **First: "Looking for an older runner".** The installer detects a runner from before Guildwise 1.10.0: `~/.local/share/guildwise/runner`, `~/.aom-runner` (or `AOM_RUNNER_HOME`), `~/.config/aom-runner`, `~/.local/bin/guildwise-runner` and `aom-runner`, the systemd user unit `aom-runner`, the macOS LaunchAgent `com.guildwisehq.runner`, Windows scheduled tasks, the same inside the default WSL distribution, and running processes. It stops them and **quarantines** them (the default) into one tar under `~/.guildwise-quarantine/<UTC timestamp>/` (folder mode 700, files 600, execute bits stripped, with a `MANIFEST.txt` of paths, sizes and sha256), or deletes them with `--legacy remove`. Nothing is read, copied or reused: no token, key, sealed sudo password, policy or clone. It prints where the quarantine is and that it may be deleted after review. If sudo was granted to an old runner, change that user's password: the old runner's sealed sudo password may be known (1.10.0 has no sudo for the runner at all).
- **Then: the one screen of choices.** After the package is installed and verified, the installer runs `guildwise-runner setup` (below), then pairs. Scripted installs pass flags through: `--runner-user dedicated|current`, `--devops-orgs none|<names or ids>`, `--devops-requests ask|auto`, `--allow-scripts <repos>`, `--with-ytdlp|--no-ytdlp`, `--docker rootless|host|shared|none`, `--skip-baseline`, `--yes`, `--accept-root-equivalent`, `--legacy quarantine|remove`, `--instance <name>` (a named runner; see "Two runners on one machine"). Answers never come from the server.
- **Offline: `--from-file`.** Install from a package you downloaded and verified yourself. The installer script is otherwise served by the server (trust on first use).
- The installer keeps `manifest.json` and `manifest.json.minisig` beside the runner; the runner sends that proof at pairing and hello.
- The macOS dedicated user and the Windows dedicated WSL distribution are not yet tested on hardware.

Without a running systemd (a container, or WSL without `systemd=true`) the unit file is still written, the runner is started in the background with `~/.local/share/guildwise/runner/start-runner.sh` and the summary says so.

**macOS:** the same flow with Homebrew (installed if missing, after asking), `node@22` and `git`, no `bubblewrap` or `socat` (Seatbelt is built in), and a **launchd** agent `com.guildwisehq.runner` in `~/Library/LaunchAgents` (starts at login, restarts if it stops; log in `~/.aom-runner/logs/runner.log`).

**Windows:** the PowerShell script elevates itself, enables WSL2 and installs Ubuntu if needed (when Windows has to restart it registers a `RunOnce` entry and continues after you sign in; a copy of the script and the Linux installer are kept in `%LOCALAPPDATA%\GuildwiseHQ`), creates the Ubuntu user if the distribution has only root, sets `systemd=true` in `/etc/wsl.conf`, sets `vmIdleTimeout=-1` in `%USERPROFILE%\.wslconfig`, registers the **"Guildwise HQ runner"** scheduled task (at logon: `wsl.exe -d Ubuntu --exec sleep infinity`) and, on an upgrade or re-run, removes the old **"WSL Boot"** task when its action is that same command for this distribution, turns lingering on for the Ubuntu user and runs the Linux installer inside Ubuntu.

All installers are **idempotent**: running the command again upgrades the runner, repairs the service and keeps the existing pairing(s) and adds the new one when the command carries a fresh code. They finish with a success or failure summary that links to the install help (`/help/install-troubleshooting`) and Contact us (`/contact`).

Environment variables the Linux and macOS scripts understand (unattended installs and tests): `GUILDWISE_YES=1` (take every default, never ask), `GUILDWISE_NAME` (workstation name), `GUILDWISE_REPO_DIRS` (space-separated folders), `GUILDWISE_WITH_YTDLP`, `GUILDWISE_WITH_DOCKER`, `GUILDWISE_WITH_HOMEBREW` (1 or 0), `GUILDWISE_MOCK=1` (enable the mock runtime), `GUILDWISE_SKIP_CLAUDE=1` (skip the sign-in), `GUILDWISE_SKIP_CLAUDE_INSTALL=1`, `GUILDWISE_ALLOW_ROOT=1`.

**Server side.** The app serves the release it finds in `AOM_RUNNER_RELEASE_DIR` (the Docker image builds one into `/app/release`; otherwise `release/` next to the working directory or the repository, as made by `pnpm package:runner`): `GET /api/runner/release` (version, sha256, size, URL), `GET /api/runner/release/aom-runner-<version>.tgz` and `.tgz.sha256`. The newest version wins. Without a release the wizard says so and the installers stop with a clear message.

**Testing the installers.** `scripts/lint-installers.sh` renders them and runs `bash -n`, shellcheck (local, else the `koalaman/shellcheck` image) and, when `pwsh` is installed, the PowerShell parser and PSScriptAnalyzer. `scripts/test-installer-docker.sh` runs the Linux installer for real in throwaway containers (ubuntu:24.04, debian:12) against a running server, with the mock runtime and no Claude sign-in, and then runs it a second time to prove the upgrade path. Never run an installer on your own machine to test it.

### Getting the runner

Build it from source:
```sh
pnpm package:runner      # outputs release/aom-runner-<version>.tgz
```

Or download a pre-built binary from your system (available after deployment).

### Windows: run the runner inside WSL2

This is the default and recommended setup for a Windows workstation. Claude Code's sandbox runs on macOS (Seatbelt) and
on Linux/WSL2 (bubblewrap + socat) but not on native Windows, where Claude Code runs commands unsandboxed (see
https://code.claude.com/docs/en/sandboxing). Inside WSL2 the runner gets the same OS-level boundary as on Linux:
agents cannot read the runner token, your SSH keys or anything else outside their worktree. On native Windows the
runtime reports itself unavailable (no agent is scheduled) unless you opt out explicitly, see
[Native Windows (unsandboxed, not recommended)](#native-windows-unsandboxed-not-recommended).

macOS needs none of this: it uses the built-in Seatbelt sandbox and no extra installs. Linux needs `bubblewrap` and
`socat` (step 4).

On Linux and WSL2 the runner starts every agent session on a linked worktree inside a private mount view in which the
main clone is a copy-on-write overlay (bubblewrap 0.9 or newer; `mainCloneShield`, `auto` by default). The sandbox's
empty mount-point files then never reach the clone's `.git`; commits, refs, logs and worktree metadata still go to the
real disk. If the shield cannot start, the runner logs a warning once and falls back to a sweep that removes empty,
read-only sandbox leftovers (and `*.claude-sandbox-quarantine-*` files) when the clone's last session ends and at
start-up before the repository scan. Non-empty files are never removed.

1. **Enable WSL2.** In an administrator PowerShell: `wsl --install -d Ubuntu`, then reboot when asked and create the Linux
   user when Ubuntu first starts. Check with `wsl -l -v` that Ubuntu runs as VERSION 2.
2. **Turn on systemd** (needed for the service in step 8). In Ubuntu, `sudo tee /etc/wsl.conf <<'EOF'` with the content
   `[boot]` and `systemd=true`, then in PowerShell `wsl --shutdown` and open Ubuntu again.
3. **Install the base tools** in Ubuntu: `sudo apt update && sudo apt install -y git curl ca-certificates`.
   Then GitHub CLI `gh` (follow https://github.com/cli/cli/blob/trunk/docs/install_linux.md) and `gh auth login`.
4. **Install the sandbox dependencies:** `sudo apt install -y bubblewrap socat`. (On Ubuntu 24.04 and later see the AppArmor
   note in the Claude Code sandboxing docs if `bwrap` is refused.)
5. **Install Node 22 with nvm:**
   `curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash`, open a new shell, then
   `nvm install 22 && nvm alias default 22`.
6. **Install Claude Code** (2.1.257 or newer): `npm install -g @anthropic-ai/claude-code`, run `claude` once to sign in (or
   put an OAuth token in the config, see Setting credentials).
7. **Clone your repositories inside the WSL filesystem** (`~/src`), never under `/mnt/c`: file access through `/mnt/c` is
   many times slower and breaks git file modes. Set up git identity and SSH keys inside Ubuntu too.
8. **Install, pair and run the runner inside Ubuntu:**
   ```sh
   cp /mnt/c/Users/you/Downloads/aom-runner-*.tgz ~ && tar xzf ~/aom-runner-*.tgz -C ~ && cd ~/aom-runner
   ./aom-runner pair --server https://aom.example.com --code XXXX-XXXX --name "Desktop (WSL2)"
   ./aom-runner repos add ~/src
   ./aom-runner doctor            # sandbox line must say "enforced"
   ```
   Then run it as a systemd user service, exactly as in "Run as a service" below (Linux). Make it survive logout with
   `sudo loginctl enable-linger $USER`. WSL2 shuts a distribution down when nothing is running in it; to keep the
   runner up from Windows login, add a Task Scheduler task "At log on" that runs
   `wsl.exe -d Ubuntu -- sleep infinity`.

`guildwise-runner doctor` prints the sandbox state and, on native Windows, these steps again. The Computers page shows an
amber warning for any workstation whose runtime reports `unsandboxed`, and why when it reports `unavailable`.

### Office work only (native Windows, no WSL)

A Windows PC that cannot run WSL2 (no administrator rights, or virtualization off) can run the runner natively in
office mode: `"mode": "office"` in `config.json`, with `"officeReason"` one of `no_admin`, `virtualization_off` or
`linux_feature_failed`. This is not the unsandboxed option below: in office mode **no Claude Code runs at all**.

- `buildAdapters` builds only the `direct-model` runtime (the API-key, model-only runtime). No coding CLI (Claude Code,
  Codex, Gemini CLI, opencode), no mock and no sandbox is built, even when those binaries are on PATH. Agents there
  have no file, edit or shell tool by construction.
- The hello announces the `office-only` capability and no `runs:*` capabilities. The server records the workstation as
  `mode: office` (also sent at pairing as `mode`/`officeReason`, accepted only from a `win32` platform), hires no
  DevOps engineer for it, refuses code roles and the coding runtimes there with `409 office_only_workstation`, and the
  dispatcher gives it only cards with no repository, no environment and no required capability.
- The provider key is stored by the runner on the PC only (its provider store); it never goes to the server.
- Upgrade: run setup again in full mode once WSL2 works. The Windows installer asks the office runner for its pairing
  (`aom-runner pairing-proof --server <url> --out <file>`, a file only this Windows user can read; the token is never on
  a command line) and the Linux runner pairs with it (`pair --previous-file <file>`, which deletes the file once read).
  So the SAME workstation is re-linked, with its agents, and the office runner forgets its pairing. The hello without
  `office-only` then sets the workstation back to `full` and hires its DevOps engineer.

### Native Windows (unsandboxed, not recommended)

Native Windows cannot sandbox agents. With the default `sandbox: "required"` the `claude-code` runtime reports
`unavailable` ("Native Windows: install the runner in WSL2") and no agent is scheduled on that workstation. To run agents
there anyway you must opt in explicitly in `config.json`:

```json
{ "runtimes": { "claude-code": { "sandbox": "best_effort", "allowUnsandboxed": true } } }
```

`best_effort` alone is not enough on a platform without a sandbox: without `allowUnsandboxed: true` the runtime stays
`unavailable` and the reason tells you to use WSL2 or set the flag. (`sandbox: "off"` is also an explicit opt-in and
reports `unsandboxed` everywhere.)

The risk: the permission rules and the minimal environment still apply, but there is no OS-level boundary. A
prompt-injected agent can read anything your Windows user can read: the runner token and provider credentials in
`config.json`, your SSH keys, browser profiles, other projects. Use a dedicated low-privilege Windows user for the runner if you
must do this. The web UI shows a non-dismissable warning on the workstation, on every affected agent card and on the Hire
form (hiring onto it needs a confirmation checkbox) for as long as the runner reports `unsandboxed`.

Install and pair natively as shown in "Install and pair" (Windows tab) and run it with Task Scheduler.

### Install and pair

Extract the tarball and run `pair`:

```sh
tar xzf aom-runner-0.1.0.tgz && cd aom-runner
./aom-runner pair --server https://aom.example.com --code XXXX-XXXX --name "Desktop"
./aom-runner repos add ~/src ~/work    # scan for git repos (depth 3)
./aom-runner start                     # run in foreground or as a service
```

On native Windows (unsandboxed, not recommended; prefer WSL2 above):
```cmd
aom-runner.cmd pair --server https://aom.example.com --code XXXX-XXXX --name "Desktop"
aom-runner.cmd repos add C:\src
aom-runner.cmd start
```

The pairing code is valid for 10 minutes and valid for one pair attempt. See **Pairing** section below for details.

### Run as a service

Keep the runner running using systemd (Linux and WSL2), launchd (macOS), or Task Scheduler (native Windows, not recommended).

**Linux and WSL2 (systemd user service):**

Create `~/.config/systemd/user/aom-runner.service`:

```ini
[Unit]
Description=Guildwise HQ Runner
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=/home/you/aom-runner/aom-runner start
Restart=always
RestartSec=10
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=default.target
```

Enable and start:
```sh
systemctl --user enable aom-runner
systemctl --user start aom-runner
systemctl --user status aom-runner      # check status
journalctl --user -u aom-runner -f      # watch logs
```

**macOS (launchd):**

Create `~/Library/LaunchAgents/com.aom.runner.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.aom.runner</string>
  <key>ProgramArguments</key>
  <array>
    <string>/Users/you/aom-runner/aom-runner</string>
    <string>start</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>/Users/you/.aom-runner/logs/runner.log</string>
  <key>StandardErrorPath</key>
  <string>/Users/you/.aom-runner/logs/runner.log</string>
</dict>
</plist>
```

Enable and start:
```sh
launchctl load ~/Library/LaunchAgents/com.aom.runner.plist
launchctl start com.aom.runner
launchctl list | grep aom.runner      # check status
```

**Native Windows (Task Scheduler, unsandboxed, not recommended):**

1. Open Task Scheduler
2. Create Task
3. General tab: check "Run whether user is logged in or not"
4. Triggers tab: add trigger "At log on"
5. Actions tab: set program to `C:\Users\you\aom-runner\aom-runner.cmd` and arguments to `start --data-dir %LOCALAPPDATA%\aom-runner`
6. Click OK

## Updates

The Guildwise desktop app does not update the runner: the runner keeps its own updater (signed manifest, idle wait, probation and rollback, the pin and the platform pause), whether it was installed by the app or the terminal installer. The app updates only itself, from its own signed `desktop-manifest.json`, and shows the runner's version.

A runner installed by the guided installer updates itself. The updater lives in `apps/runner/src/update/` and is owned by the `start` process (one per machine, however many pairings it holds).

**The cycle.** A random 1 to 10 minutes after start, then every 24 hours (plus or minus 10%), the runner reads `GET /api/runner/release` of the first pairing's server: `{ version, sha256, size, url, autoUpdatePaused }`. The archive is one portable `.tgz` for every platform and architecture, so there is no per-platform URL. Versions are compared with semver rules (`0.1.10` is newer than `0.1.9`; a pre-release is older than its release). When the server's version is newer, **or it is the same version as a newer signed build of it** (see "Same-version rebuilds" below):

1. **Download and verify.** The archive is streamed to `<root>/.update-<version>/`, its sha256 is compared with the server's value, and only then unpacked. A mismatch (or a bad archive) discards everything, reports `failed` and leaves the running version untouched. The unpacked folder gets its final name `<root>/<version>/` only when complete.
2. **Wait for idle.** The runner is idle when no shift and no chat is running on any pairing. It polls every 30 seconds. After `maxIdleWait` (6 hours) of never being idle it updates anyway (running shifts are resumed after the restart like after any restart). The download happens before the wait, so the wait ends in an instant switch.
3. **Last look at the kill switch**, then write the probation marker, switch the `current` link and restart.

**Layout on disk** (same for a fresh install and for an upgrade of a 0.1.0 install, which already had the `<version>/aom-runner` folders and the `current` link):

```
~/.local/share/guildwise/runner/          (the "root")
  0.1.1/aom-runner/                       one unpacked release each (dist/, node_modules/, aom-runner launcher)
  0.1.0/aom-runner/
  0.1.1~a1b2c3d4/aom-runner/              (only after a same-version rebuild) the build that 0.1.1/ held before, kept for rollback
  current  -> 0.1.1/aom-runner            what the service starts
  previous -> 0.1.0/aom-runner            what a rollback goes back to (0.1.1~a1b2c3d4/aom-runner after a rebuild)
  service-mode                            systemd | launchd | background (written by the installer)
  start-runner.sh                         the background fallback (no service manager)
  update-pending                          key=value (from, to, deadline, fromSha, toSha, toStamp) while a new build is on probation
  update-failed                           key=value (version, at, reason, sha, stamp) after a rollback
```

The `current` switch is atomic: a new symlink is created next to it and renamed over it. After the new version has connected, every version except `current` and `previous` is deleted. The installer (`switch_current` in `common.sh`) keeps the same invariants, clears the two marker files (an explicit install may try a rolled-back version again) and records the service mode.

**Restart.** The runner exits cleanly (exit code 0) and the service manager starts the new version: the systemd user unit has `Restart=always`, the launchd agent `KeepAlive`. In the background fallback (`start-runner.sh`, no service manager, e.g. WSL without systemd) the runner starts a detached helper that runs `start-runner.sh` five seconds after it has gone. The mode comes from `<root>/service-mode`; for a 0.1.0 install without that file it is inferred from the environment (`INVOCATION_ID`+`JOURNAL_STREAM` for systemd, `XPC_SERVICE_NAME` for launchd, the presence of `start-runner.sh`). On Windows the runner runs inside WSL2, so it follows the Linux rules; the Windows scheduled task only keeps WSL itself alive.

**Rollback.** The marker `update-pending` holds a 5 minute deadline. The new version deletes it (and prunes old versions) the first time any pairing completes the handshake with the server. Two things can roll back:

- *The new version runs but does not connect.* When the deadline passes, the in-process watchdog first checks that the server answers HTTP at all; if it does, `current` is switched back to `previous`, `update-failed` is written and the runner restarts. If the server is down it keeps waiting (an outage is not the update's fault).
- *The new version cannot even start (crash loop).* The `guildwise-runner` launcher script of the new version checks, on `guildwise-runner start`, whether it is the version named in `update-pending` and the deadline has passed; if so it switches `current` back, writes `update-failed` and runs the previous version instead.

After a rollback the failed build is not tried again on this machine (`update-failed` names its version and sha256); a newer release is, and so is a newer build of the same version. An `update-failed` written by an older launcher has no sha256 and blocks the whole version, as before. The Computers page then shows "Update rolled back".

**Same-version rebuilds (1.10.3).** The version only moves when `RUNNER_VERSION` is raised, but every packaging run builds a new tarball: a UAT auto-deploy rebuilds the runner at the same version. So `scripts/runner-manifest.mjs` puts a `buildStamp` (the packaging time, UTC epoch milliseconds, taken by the script itself; it needs no argument) into the manifest, and the signature covers it. The runner treats an offer of **the same version** as an update only when all of these hold:

- the manifest verifies against the release key, exactly as for any update (an unsigned origin never gets a rebuild);
- the bundle sha256 differs from the installed build's;
- the offer has a `buildStamp` that is strictly later than the installed build's stamp. A missing, equal or older stamp, or an installed build whose stamp is unknown, is never installed; a lower version is never installed whatever its stamp; a pin (safe mode) does not take rebuilds.

The installed build is known locally: `<version>/.sha256` beside the package, and the stamp from the `manifest.json` that names that version and sha256 (kept in `<version>/` by a self-update, in the root by the installer). Nothing is hashed at each check. An older runner ignores the unknown `buildStamp` field and keeps the strictly-newer-version rule.

The running build lives in `<version>/`, so a rebuild is never unpacked there. It is completed beside it as `.update-next-<version>-<sha8>/`. Only at the switch, once the runner is idle and quiet and right before the restart, the running folder is renamed to `<version>~<sha8 of the old build>/`, the staged folder is renamed to `<version>/`, `previous` points at the kept folder and `current` is relinked. Between those two renames `current` does not resolve; if the machine loses power exactly then, both folders are complete and re-running the installer starts it again. The kept folder is what `update-pending.from` names and what a rollback returns to; after the new build connects, pruning keeps `current`, `previous` and that folder and deletes the rest. After a rollback into a `<version>~<sha8>` folder the runner is still managed, and a later rebuild leaves the failed build in `<version>~<sha8>` until the next prune.

**Kill switch.** A super admin can pause automatic updates under Platform, Runners (`GET/PUT /api/platform/runner-updates`; stored in `platform_settings` as `runners.auto_update_paused`). While paused, `/api/runner/release` returns `autoUpdatePaused: true`; runners that see it do not download, and one that already downloaded and is waiting for idle checks again right before the switch and drops the update. The tarball itself stays downloadable, so the installer still works. `AOM_RUNNER_AUTO_UPDATE=0` switches updating off on one machine.

**Not managed.** The runner does not update itself when it is not running from `<root>/<version>/aom-runner` with `<root>/current` pointing at it (a source checkout, a hand-copied folder), when it was not started by a service manager (nothing would restart it) or under `--mock`. It then reports `unmanaged`.

**Reporting.** The runner sends its build in `hello` (`build: { sha8, stamp? }`, the first 8 hex of the tarball's sha256 and the manifest's `buildStamp`; absent for a runner outside the installer layout or older than 1.10.3). The server keeps it on the workstation and the Computers page shows `runner 1.10.2 (build a1b2c3d4)`; a runner that sends no build shows the version only. The runner sends `runner.update` `{ state, latestVersion, lastCheckedAt, detail }` after each `welcome` and whenever the state changes; the server stores it on the workstation (`runner_update`) and the Computers page shows it next to the runner version. States: `up_to_date`, `pending`, `updating`, `failed`, `rolled_back`, `paused`, `unmanaged`.

**Check for updates now.** The Computers page has a **Check for updates** button next to the runner version. It sends the `runner.update.check` command (capability `update-check:1`, runner 0.1.34+) through any pairing; the `start` process calls `Updater.checkNow()`, which runs the same check as the timer and so the same pipeline (download, verify, wait for idle, switch). It only skips the timer: it never restarts a busy runner, the pause switch and `AOM_RUNNER_AUTO_UPDATE=0` still apply, and a check or download already in progress is joined, not repeated. The command's result is `{ outcome, version, detail }` with `outcome` one of `up_to_date`, `update_found` (downloaded or downloading, installs when idle), `paused`, `disabled` (switched off or not an installer-managed install) or `failed`; the runner logs one INFO line (`update check on request: ...`). The server accepts one request a minute per workstation, only while the runner is connected, and stores the answer on the workstation (`runner_update_check`).

**Releasing.** The version is `RUNNER_VERSION` in `apps/runner/src/version.ts`, and nothing is "newer" until it is raised: the Ship release item raises it in the release commit when files under `apps/runner/` changed since the last tag (`release.ship`); otherwise bump it by hand. Then run `pnpm package:runner`, publish `release/aom-runner-<version>.tgz` to the server's release directory (`AOM_RUNNER_RELEASE_DIR`). Runners pick it up within a day. Packaging the same version again also reaches them: every build gets a new `buildStamp` and (the tarball is not reproducible) a new sha256, so a UAT deploy that rebuilds the runner restarts each UAT runner once, no version bump needed. Pause updates first if you are unsure about a release.

### Signed updates (1.10.0)

The runner that ships with Guildwise 1.10.0 no longer trusts the server for what it installs. It checks a signature itself.

- **Paths.** `GET /api/runner/releases/manifest.json`, `/api/runner/releases/manifest.json.minisig` and `/api/runner/releases/aom-runner-<version>.tgz`, served in both modes. The manifest holds the sha256 of the package; the `.minisig` is a minisign signature over `manifest.json`.
- **Build stamp.** `buildStamp` (optional, 1.10.3) is part of the signed manifest bytes; the key and the verification are unchanged. An older runner ignores it.
- **Check.** The runner verifies the signature with the public key embedded in the runner package, then the sha256 of the package, before it installs anything. A failed check means no update.
- **Floor.** A runner never installs, or rolls back to, a version below its floor. A `?version=` pin below the floor is answered `409 runner_pin_below_floor`, and Platform, Runners refuses to store such a pin.
- **The floor does not follow the releases.** Runner and product share one version space, but a release does not raise the floor: it is 1.10.0, and a release (Ship release, the runner component bump) only rewrites `RUNNER_VERSION` in `apps/runner/src/version.ts`. So not every release forces a runner upgrade, and the release before stays a rollback target.
- **Raising the floor on purpose.** Only by hand, in one commit, in all four places: `MIN_TRUSTED_RUNNER` (`apps/runner/src/update/floor.ts`), `RUNNER_FLOOR` (`apps/runner/admin/guildwise-admin.cjs`), `MIN_PAIRABLE_RUNNER` (`apps/server/src/installer/release.ts`) and `SIGNED_RUNNER_FLOOR` (`apps/server/src/installer/templates/common.sh`). Pick a version that has already been released and signed (at or below `RUNNER_VERSION`), then update the expected value in `apps/runner/test/runner-floor.test.ts` and `apps/server/test/signed-runner-setting.test.ts`. Runners below the new floor refuse those versions, and with **Only signed runners** on the server refuses them too, so such machines must be reinstalled.
- **Old paths.** `GET /api/runner/release` and `/api/runner/release/:file` keep serving while **Only signed runners** is off, so older runners can update themselves into 1.10.0. When it is on they answer `410 reinstall_required`.
- **Setting off (the self-hosted default).** Nothing is revoked or refused. Old runners keep connecting and, with auto-update on, move to the runner that ships with 1.10.0 within about a day. That runner starts in **setup pending**: sandboxed card shifts keep running, but DevOps, deploys and other unsandboxed steps wait until `guildwise-runner setup` has been run once on the machine. Its start-up check only warns. The server still records whether each runner is signed.
- **Setting on (locked on in Guildwise Cloud).** Pairing an unsigned or older runner is refused (`403 signed_runner_required`, the pairing code is not spent). A connected one is closed (WebSocket 4403), stops cleanly (exit 0, no restart loop) and its workstation is unlinked, which deletes its runner token, keys, pending commands, pairing codes and installer sessions. It cannot be paired again in place: reinstall from the server's own installer. The web page shows **Reinstall required**. The server refuses to boot when the setting is on and its own runner release does not verify.
- **Own key.** A self-hoster signs with their own minisign key: `scripts/package-runner.sh --pubkey <your.pub> --out <dir>` builds the package and an unsigned `manifest.json` and embeds the public key in the runner; sign `manifest.json` with minisign (`scripts/sign-runner-release.sh` or `minisign -S -s <key> -m manifest.json`) on a machine that holds the secret key; build the image with `--build-arg RUNNER_RELEASE=own-key --build-arg AOM_RUNNER_RELEASE_PUBKEY=<RW... line>` and set the same key in `AOM_RUNNER_RELEASE_PUBKEY`. The other build modes are `official` (the default, the owner-signed assets of the release) and `dev` (unsigned, refused at boot with the setting on). No secret key enters a build or image. Confirm the script flags with `--help`; see `docs/SELF-HOSTING.md`.
- **What it proves.** The server's check of a runner's proof at pairing cannot attest code that runs remotely. The runner's own check of each update is the real protection.

## CEO full power

The Owner's own chat with the CEO can run as a real Claude Code session on the Owner's workstation (docs/design/ceo-front-door.md
sections 3 and 5). It is a cap the machine owner holds against any server:

- **Opt in locally:** `guildwise-runner ceo full-power on` (`off`, `status`). It sets `ceo.fullPower` in `config.json`; restart the
  runner so `hello` announces the `ceo-full-power:1` capability. Without it, an owner turn runs in the restricted CEO profile and
  the reply says "Full power is off on this workstation" (`chat.done.degraded = full_power_off`); an order turn is refused.
- **Who decides:** the server sets `ceoMode` (`owner` or `order`) on `chat.start`. The runner honours it only for the CEO agent, only
  with the opt-in, and (order turns) only when the order carries the Owner's mark and its text hashes to `versionHash`. Shifts
  (wakes) never get this profile, whatever their payload says.
- **Profile report (GWP-729):** for every CEO owner turn the runner sends `chat.profile {chatId, threadId, profile:
  full|restricted}` once it has chosen the profile and before the turn's first tool can run (best effort, never awaited,
  only to a server that announced `chat-profile:1`). A web turn without a local action runs restricted and says so; the
  server can then retry it once after a dropped connection (docs/design/ceo-front-door.md section 5, "Cut-off turns"). A
  turn reported `full`, or with no report in time, is never retried automatically.
- **The profile:** `claude -p ... --setting-sources user,project,local --permission-mode auto --permission-prompt-tool
  mcp__aom_permission__ask --allowedTools "Bash(aom:*)" --append-system-prompt-file <turn>/ceo-brief.md --settings <turn>/floor.json`.
  Your real `~/.claude`, your home directory and no Guildwise sandbox. The working directory is fixed per conversation
  (`ceo.settings.ownerTurn.cwd`, default your home) so `--resume` works. The turn directory `<data dir>/ceo-turns/<chat id>/`
  (brief, floor, guard files, `aom-permission.json` with the turn's token) is removed afterwards.
- **Resume per conversation:** an owner turn keeps its Claude config dir and working folder per conversation in
  `<data dir>/ceo-conversations/<agent id>/<thread id>/{config,work}` (0700). The next full-power turn of the same thread
  resumes the earlier session there (log: `full-power turn resumes session <id> of conversation <thread>`), so the model sees the
  earlier turns. Only the transcript is kept: every turn still gets a new token, floor, guard state and brief in its own turn
  directory, full power is checked again, `config/` is reset to the one transcript and `work/` is emptied. Every folder in the
  kept dir is forced to 0700 and every file (the transcript) to 0600 at the start and the end of each turn, and a symlink inside
  is removed; full-power turns do not run on native Windows (WSL2 only), so no Windows ACL is involved. The kept dir is removed
  when the CEO's first full-power turn of another thread runs (New chat), when a CEO turn runs restricted (full power off, on any
  runtime), and by
  a sweep at runner start and every hour (idle more than 24 hours, or not the CEO's newest conversation); at start the sweep also
  removes leftover turn directories. A missing or broken dir, an unknown session or a resume that fails before any output starts
  a fresh session with the conversation history (WARN in the log, `resumed: false` to the server). Order turns keep the
  per-turn layout and do not resume.
- **Permission mode (runner 0.1.65):** `ceo.ownerPermissions` in `config.json` is `auto` (default, for every install, also an
  existing opt-in: the Claude Code classifier plus the desk relay) or `bypass`. `guildwise-runner ceo full-power on --bypass` is the
  explicit opt-in to `--permission-mode bypassPermissions` for the Owner's own chat: nothing is judged or asked, like his terminal,
  and the runner sets `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` so his shell cannot print the runner's provider credential.
  That scrub also strips `AOM_SHIFT_TOKEN` from the shell, so the owner turn, like every other session, gets its shift variables in a 0600 file named by `AOM_SHIFT_ENV_FILE` (see `scrubSubprocessEnv` below) and `aom` fills in only the missing ones from it (variables already set win). A `<AOM_CEO_TURN_DIR>/shift-env.json` written by an older runner is still read as a last fallback for one release.
  `on --strict` sets `auto` again; plain `on` keeps the current choice. **A standing-order turn always runs `auto` with the desk
  relay**, whatever this says. The classifier's refusals are final and never reach the desk, so in `auto` an ordinary step can still be
  refused; that is the price of not choosing `--bypass`.
- **Deny floor** (deny rules are evaluated before the permission mode, so they hold in `bypass` too; `auto` and `bypass` both): `systemctl stop|restart|kill|disable|
  mask|start|edit ... aom-runner*`, `pkill *aom*`, `kill <runner pid>`, reading or editing the runner's `secrets/` and `config.json`, and
  shell commands that name the runner's keys, config, queued payloads or raw `logs/` (the data folder under its root, `~/` and
  `$HOME` spellings). Looking at the service (`systemctl status`, `journalctl`) is allowed. A `PreToolUse` hook on `Bash` says WHY a
  command was refused and names the alternative (`aom runner logs`, `aom runner restart`); the rule alone only says "denied". A restart
  goes through `aom runner restart`.
- **Logs and status** (runner 0.1.65, capability `ceo-diagnostics:1`): `aom runner status` and `aom runner logs [--kind
  runner|service|shifts|env|audit] [--name <file>] [--lines N] [--grep text] [--since "-3 hours"]` in the Owner's turn only
  (`runner.status`/`runner.logs` over the turn's IPC; refused in order turns, wakes and every other agent). `runner` is the runner's own
  log, `service` the systemd user journal of `aom-runner*` (falling back to `logs/service.log`), `shifts`/`env`/`audit` list the files
  of `logs/shifts`, `logs/env` and the CEO command audit, `--name` reads one (a bare name, no folders). Everything goes through
  `redactSecrets`, lines are cut to 2000 characters and an answer to 60000. `aom ceo diag workstation <name>` asks another workstation
  of the Owner the same thing through the `runner.diagnostics` command (server side `MIN_RUNNER_FOR_CEO_DIAGNOSTICS = 0.1.65`; the
  answer is kept on `runner_commands.result` until the CEO's command collects it, at most five minutes), and `aom ceo diag server`
  shows the server's status and recent log lines.
- **Audit:** each turn writes `logs/ceo-turns/<chat id>.commands.log` (the permission mode, then every Bash command, redacted); the
  server gets the first word of each command and the permission mode (`CeoTurnFinished.commands`, `.permissionMode`).
- **Permission relay** (standing-order turns, and owner turns unless `--bypass`): when the session needs a permission it lacks, a small MCP server (`aom ceo-permission-mcp`) raises the desk
  question "authorize this execution"; an Owner or Admin answers it on the desk (once, for the turn, or deny; ten minutes without
  an answer is a deny). In order turns the question is raised and the step is denied at once (reported as waiting).
- **Use the system first:** a PreToolUse hook (`aom ceo guard`) blocks the first edit inside a repository clone of this workstation
  with the routing rule, once per turn; `aom ceo job start` opens it. A nudge, not a boundary.
- **A dropped connection does not cancel an owner turn:** the reply goes through the outbox and is delivered after the reconnect.
- **`aom runner restart [--reason ..]`** (owner turns and DevOps shifts): the restart waits until the reply is acknowledged by the
  server and the runner is idle (at most ten minutes), then the runner exits for its service manager (or the detached helper).

## CEO read box

A woken CEO shift (`kind: 'ceo'`, started by a wake or the daily review) reads in a narrowed runner box instead of the
restricted profile, so the CEO can judge a problem: the board and cards through `aom ceo`, the code and designs of the batch's
projects, the organization's shift logs, CI runs and the merge state of a card. It gives read reach only; every write still goes
through the server's CEO actions and policy.

- **When:** the runner announces `ceo-read-box:1` when its Claude Code runtime can start the box (bubblewrap on Linux, Seatbelt on
  macOS, a Claude Code binary outside the folders agents can write). The server then sets `ceo.readBox` and sends the repositories
  of the projects the wakes are about (project repositories only, at most 8). The runner picks the profile from the shift kind, the
  agent's role and that flag, never from the brief. The harness runtimes get the read box on Linux only, in the runner's
  bubblewrap box with the aom-only shell and no shell hosts: opencode and Gemini CLI read with their file tools, Codex (which
  reads files only through its shell) reads with `aom file read|list` inside the box. On macOS a CEO on them stays restricted.
- **The box:** the outer box without the git sign-in (`~/.ssh`, `~/.gitconfig`), without the tool folder and without the card
  worktrees folder. The project clones are bound read-only with secret files (`.env`, keys, certificates) masked, the vaults are
  read-only, the working folder is the shift's scratch, and the only way out is the model route (no web search) and the `aom`
  socket. Claude Code runs in `dontAsk` with `aom`, read-only `git` and shell verbs, and secret reads denied. On macOS the Seatbelt
  profile denies reading the same secret files and folders the Linux box masks (taken from the same mount plan), so a shell
  command cannot print them either.
- **Fail closed:** if the box cannot start (a missing sandbox, a binary in a writable folder, a backend model), the shift starts in
  today's restricted profile and only the clones are dropped: the organization vaults stay readable as before. The runner log says `CEO read box: ...; the shift runs restricted`.
- **Logs:** `aom ceo diag workstation <name> --kind shifts` lists the organization's shifts from the server; `--name
  <shiftId>.jsonl` reads one, only if that shift belongs to the organization. Runner, service, env, audit and server logs stay with
  the owner's full-power chat; asking for them from a wake is refused and recorded.

## Cloud workstations (VPS over SSH, GitHub Codespaces)

The user chooses where agents run (**Add a workstation**: My computer, A VPS (SSH), GitHub Codespaces). The runner makes outbound connections only, so a cloud machine needs no open port. Guide for a server you rent: `docs/BYO-VPS.md`. Design and server side: `docs/ARCHITECTURE.md` 11.4.

### `guildwise-runner up`: pair if needed, then run

```
GUILDWISE_SERVER=https://app.example.com GUILDWISE_PAIR_CODE=ABCD-EFGH GUILDWISE_NAME="Build server" guildwise-runner up
```

Idempotent and safe at every boot. If the data directory already has a (not disabled) pairing for the server, it only starts (the single-use code is ignored). Otherwise it pairs with `GUILDWISE_PAIR_CODE` (or `--code`), or, inside a Codespace the server created, **enrolls** with `CODESPACE_NAME` and `GITHUB_TOKEN` (which GitHub sets in every codespace): `POST /api/runner/enroll`, no code needed. Then it runs like `guildwise-runner start`. Flags: `--server`, `--code`, `--name`, `--mock`, `--data-dir`.

### Claude credentials on a cloud workstation

The server never receives or stores a Claude credential.

- `ANTHROPIC_API_KEY` in the environment of `up` (a Codespaces secret) is written into this machine's `config.json` (mode 0600, `authMode: api_key`).
- `CLAUDE_CODE_OAUTH_TOKEN` likewise (`authMode: oauth`; a subscription token, individual use).
- `guildwise-runner auth api-key` / `guildwise-runner auth oauth-token` read the value from stdin and store it in `secrets/claude.json` (mode 0600): `read -rs K; printf %s "$K" | guildwise-runner auth api-key`. A running runner uses it from the next session; no restart is needed.
- From the web: the Integrations page can do the same without a terminal (API key, a token made elsewhere, or `claude setup-token` driven by the runner). See "Integrations (connect from the web)".
- The default recommended in the app is the customer's own API key; a subscription login is allowed with an "individual use" warning.

### `guildwise-runner devcontainer [path] --server <url>`

Prints a `devcontainer.json` for the repository at `path` (default `.`), with dev container features chosen from the toolchain detection (`src/toolchain/stacks.ts`: .NET, Python, Go, Rust, Java, Ruby, PHP on top of Node, git and the GitHub CLI). Its `postStartCommand` is `curl -fsSL <server>/api/runner/codespaces-bootstrap.sh | bash`: that script (served by the server, no secret in it) installs the runner release (checksum verified) into `~/.aom-runner-install` and starts `guildwise-runner up` in the background. Docker is not offered in a Codespace. `runArgs` carries `--security-opt seccomp=unconfined` so the agent sandbox (bubblewrap) can create user namespaces; confirm it works in your codespace with `guildwise-runner doctor`.

### Sleeping and waking

Handled by the server (`docs/ARCHITECTURE.md` 11.4): a Codespace is stopped after 30 minutes (configurable) with no open shift and woken when a card is queued for an agent on it. The runner reconnects by itself when the machine wakes (the data directory, including `config.json`, survives stop and start; a rebuild of the codespace wipes the home folder and enrolls again). GitHub also stops a codespace after at most four hours without user activity, headless runner or not; a shift running then is recovered by the lease and reaper (`runner_lost_shift`). Keep-alive tricks are deliberately not shipped.

A group's cards wait for a stopped Codespace that holds the group for at most 10 minutes after it was last heard from: during that time the held card counts as queued work for it, so it is woken; after that any builder who may take the card can claim it.

## Several pairings (one runner, several accounts or organizations)

One runner process on a machine can be paired with more than one workstation: for example your own organization on one server and a client's account on another, or a second account on the same server. Each pairing is a separate workstation on the server side (a workstation belongs to one user; the same machine simply appears once per pairing), and on the machine each pairing is **fully isolated**.

Note that you do **not** need a second pairing for a second organization of the same account: a workstation is owned by a user, not by an organization, and already serves every organization that user belongs to (each organization gets its own DevOps engineer on it, and projects of any of those organizations share it). A second pairing is for a different account or server.

```sh
guildwise-runner pair --server https://aom.example.com --code XXXX-XXXX --name "Acme desk"   # the first pairing
guildwise-runner pair --server https://hq.client.example --code YYYY-YYYY --name "Client desk" # adds a second; the first is untouched
guildwise-runner pairings                      # id, name, server, workstation id, state, data directory
guildwise-runner status [--pairing <id|name>]  # one block per pairing
guildwise-runner unpair "Client desk" [--purge] # forget it on this machine
guildwise-runner leave "Client desk" [--json]   # tell its server this computer leaves (unlinks it there)
```

- **What a pairing is.** `pairings.json` in the data directory lists them (`id`, `label`, `dir`, `serverUrl`, `workstationId`). The installer's pairing command is the same `pair`. Running the install command again on a machine that is already paired with that server keeps the runner and upgrades it only when the server offers a newer version. With a fresh link from the **same account**, it re-links the **same workstation**: `pair` proves the workstation this machine is paired as (its id and runner token), and the server gives it a new runner token. Nothing is created, hired, retired or reset: the agents, the DevOps engineer, the DevOps switches (`devops_access`) and the local DevOps grant all stay. A link from **another account**, or for a workstation that was unlinked, would make a **new** workstation. That workstation gets its own new DevOps engineer with every switch off, the local grant has to be given again, and the old workstation stops working on this machine (its DevOps engineer is retired when you unlink it). The server refuses it with `409 relink_refused`, and the code is not spent. `pair` then exits 4 and changes nothing. The installer says what a new workstation means and asks for a typed `yes`, which `--yes` never gives. `pair --new-workstation` (installer: `--new-workstation`, Windows: `GUILDWISE_NEW_WORKSTATION=1`) is the explicit yes. A link of one account can never re-link another account's workstation. A pairing for a different server is added next to the existing ones. `--pairing` takes the id, the name, the workstation id or an unambiguous prefix.
- **Where things live.** The first pairing stays in the data directory itself (`config.json`, `agents/`, `worktrees/`, `vaults/`, `outbox/`, `logs/`), exactly where a single-pairing runner always kept it. Later pairings live in `pairings/<id>/` with the same layout. A data directory from before pairings is migrated in place on first use: only `pairings.json` is created around it, nothing is moved or rewritten, and an older runner that ignores the index keeps working on the first pairing.
- **Isolation per pairing.** Own `config.json` (server, token, Jira token, Claude API key or OAuth token), own agent homes, worktrees, vault clones, integration worktrees, outbox, outbound records, logs and status file, and its own IPC server and shift tokens. Nothing a shift of one pairing can reach is shared with another pairing's directory, and each connects to its server with its own token. A new pairing inherits only non-secret settings from the first one (code folders, concurrency limit, sandbox and runtime options); credentials are never copied (an API key or OAuth token setting falls back to the machine's own `claude` login), so give it its own with `guildwise-runner` config under `pairings/<id>/config.json` if it needs one. Code folders added with `guildwise-runner repos add` go to every pairing unless `--pairing` names one (a repository checked out once can be seen by several pairings; their worktrees are separate).
- **One process, one connection per pairing.** `guildwise-runner start` (the service) runs one connection per pairing in the same process; it does not multiplex. A pairing added or removed with `pair`/`unpair`, or re-paired, is picked up by the running process within about five seconds without disconnecting the others. If the server unpairs one workstation, only that pairing stops (it is marked `unpaired` in `pairings.json` and is not retried); the process exits only when no pairing is left, with the usual exit code 0 for an unpair, and a service manager is not asked to restart a runner that cannot work.
- **Concurrency budget.** The machine's shift limit is shared: a pairing may run its own `maxConcurrentShifts` (and what its server allows) as long as the pairings together stay under the machine limit, which is the largest limit any running pairing's server granted. `maxConcurrentShifts` in `pairings.json` is retired: it is no longer read as a limit (the runner logs once that it is ignored and leaves the file alone), so nothing local lowers the limit below the Computers page setting. A shift turned away by this shared budget names the source *shared with other pairings*. First come, first served: when the limit is reached a shift offered to another pairing is rejected as `busy` and its card waits, exactly as at the per-workstation limit. There is no reservation per pairing.
- **Not supported.** Two runner processes on the same data directory (use one process); the same workstation paired twice on the same server under different names (it would connect twice and the second supersedes the first, exit code 3 for that pairing only).

## Test copy addresses (`copy.dial`)

For an owner-only address of a running copy, the server sends `copy.dial {dialId, envId, port}` over the control connection (capability `copy-address:1`). The runner checks against its own record that the environment is live and not stopping and that `port` is one of that environment's service ports. It never takes the port on trust, and never opens 3128, 1080 or a port of another environment. It then connects to `127.0.0.1:<port>` and opens a WebSocket back to `/api/runner/copy-dial/<dialId>` with its runner token; the server uses it as one HTTP connection. If it will not or cannot, it answers `copy.dial.failed {dialId, reason}` (`not_live`, `port_refused` or `connect_failed`). When an environment stops, its pipes are closed within two seconds. Nothing is opened inbound on the computer, and nothing of the traffic is logged.

## Data directory structure

The runner stores all data in `~/.aom-runner` (Linux/macOS) or `%LOCALAPPDATA%\aom-runner` (Windows). You can override with `--data-dir <path>` or `AOM_RUNNER_HOME` env var.

```
config.json                     runner config of the first pairing (mode 0600: server URL, token, repos, runtimes)
pairings.json                   the pairings of this machine (see "Several pairings"); later ones live in pairings/<id>/ with this same layout
status.json                     updated by start (process state, connection status)
outbox/                         pending messages (persisted, retried on reconnect)
agents/
  <agentId>/
    home/                       HOME for the agent (contains the .gitconfig with the commit identity)
    claude/                     CLAUDE_CONFIG_DIR (credentials, memory, cache)
    claude-acct-<key>/          the same agent's CLAUDE_CONFIG_DIR on an additional Claude account (see "Claude accounts")
    scratch/                    working directory for the agent's own files
    devops/<requestId>/         a DevOps request's working folder; clone/ is the scratch clone of a conflict request
cache/                          package caches shared by all agents of this runner (nuget, npm, pnpm, pip, gradle, maven, ...)
worktrees/
  <PROJECT>-<number>/
    guildwise/toy-1-...         git worktrees on branch <prefix><ref>-<slug> (default prefix `guildwise/`; projects created before the rename keep `aom/`)
    guildwise/toy-2-...
    run-<envId8>/<repo>/        detached run worktrees of a run environment (no branch)
runs/
  <envId>/                      one run environment ("Run a branch"): state.json, <service>.log (+ .1), steps/
mock-state/                     per-card attempt counters for mock script (test only)
vaults/<vaultId>/               local vault folders (storage "local"; not synced, see "Project graphs")
graph-cache/<repoKey>/          the project graph indexer's per-file cache (rebuildable, see "Project graphs")
sessions.json                   the Claude sessions this runner started (agent, folder, start, context size): what a resume request is checked against
claude-accounts-state.json      the usage limit and expired logins of each Claude account (kept across restarts)
claude-credentials.lock         lock for the main account's credential copies (additional accounts lock inside their own folder)
secrets/claude-accounts/        token accounts only: <key>.json (mode 0600)
secrets/relay-whatsapp.json     WhatsApp relay secrets, sealed with the runner key (mode 0600; see "WhatsApp Cloud API through the relay")
relay/inbox/<integrationId>/    raw events received through the inbound relay, one JSON file each (mode 0600)
logs/
  runner.log                    JSON Lines log of runner events
  devops-audit.jsonl            every shell command of the DevOps engineer, allowed or refused (see "DevOps guardrails")
  shifts/
    <shiftId>.jsonl             raw runtime output for each shift
merge/
  <key>.git                     the runner's private repository of one clone (see below)
  <key>.wt/                     its throwaway worktrees
tools/gh/<version>/bin/gh       GitHub's command-line tool, pinned and checksum-checked; only the runner uses it (never on PATH)
secrets/gh/                     that gh's own config and GitHub sign-in (mode 0700; never ~/.config/gh or the OS keyring)
github-access.json              where the team may work on GitHub, the repositories Guildwise created, the default owner and Commit as (mode 0600)
```

### GitHub sign-in with the runner's own gh

**Connect GitHub** (web, Settings > Code hosting) runs `gh auth login --web --insecure-storage` with the runner's own gh and `GH_CONFIG_DIR=<data dir>/secrets/gh`. `GH_TOKEN`, `GITHUB_TOKEN`, `GH_ENTERPRISE_TOKEN`, `GITHUB_ENTERPRISE_TOKEN`, `GH_HOST` and `GH_CONFIG_DIR` from the environment are never passed on, and `gh auth setup-git` is never run, so a `gh` you installed yourself and its login (in `~/.config/gh` or the keyring) stay exactly as they were, after connect and after disconnect. The installer puts the pinned release in `tools/gh/<version>` (a failure there is one warning; the runner installs it at start and before sign-in). While a platform has no pinned digest nothing is downloaded and the sign-in shows that the tool is missing.

With no `github-access.json` (or no github.com entry in it) the runner works as before: the system `gh` and the old `git-connect github`. Once GitHub is connected this way, every create, clone, fetch and push to github.com (the runner's own, and agent and DevOps shell commands such as `git push` or `gh repo clone`) is checked against the limit first, without a network call, and refused when the repository is outside it or the limit file cannot be read. `guildwise-runner doctor` prints a `github` line: signed in, not installed, not signed in or sign-in expired.

`gh auth login` clears the active slot of the OS keyring entry `gh:<host>` even with `--insecure-storage`, and that slot can hold a user-wide gh's token. On Linux the private gh gets no D-Bus session (`DBUS_SESSION_BUS_ADDRESS=unix:path=/dev/null`), so it cannot reach the keyring. On macOS the runner reads the login Keychain's `gh:<host>` slot before the sign-in and puts it back after it ends, whatever the outcome (connected, failed, cancelled or expired). It writes the same value back, or removes a slot that was not there before. The value goes through `security -i` on stdin, never on argv or into a log. **Disconnect** never runs `gh auth logout`, which would delete those keyring entries. It removes the private gh's own `hosts.yml`, marks the host not connected in `github-access.json` (the limit back to *Only repositories Guildwise creates*, no default owner, the profile Commit as dropped) and keeps the list of repositories Guildwise created. Clone and push are then refused with "GitHub is not connected" before gh is asked. Git fetches and pushes through the private sign-in use `guildwise-runner git-credential`, which checks the limit before it asks the private gh for a credential.

**In the terminal.** `guildwise-runner connect github --terminal` (which the installer's step *Connect your code* runs) signs in with the same private gh and checks the private gh for *already signed in*. After a sign-in it asks the web card's two questions as numbered choices: *Where may the team work?* (1 Only repositories Guildwise creates, 2 Repositories I choose, 3 All my repositories, 4 Decide later; 2 lists your repositories by number to pick from) and *Create new repositories in* (your account first, then the organisations the sign-in can see, then Decide later). Answering both stores them in `github-access.json` in one change and marks the choice confirmed. Enter, *Decide later*, three unknown answers, a repository list that cannot be read, or a run with no keyboard store nothing: the record keeps *Only repositories Guildwise creates* in your personal account, unconfirmed, and one line says to choose later in Settings > Code hosting. A skip never widens access. When already signed in, the questions are asked only while the choice is not confirmed; a new sign-in always asks, and Enter keeps an earlier confirmed choice only for the same account while its default owner is still visible. A sign-in by a different GitHub account than the stored one goes back to *Only repositories Guildwise creates*, removes the earlier account's chosen repositories, makes the new account the default owner and is not confirmed, so the questions are asked again; a skip then keeps that safe default. A failure here never changes the exit code of the sign-in.

### The runner's private repository

A card session can write the clone's git object store, and git does not check an object's hash when it reads it. So the runner never merges, rebases, tags or pushes from the clone. For every clone it keeps one bare repository under `merge/<key>.git`. Objects get into it only through `fetch` (from origin, or from the clone by commit id), so every object is hashed on the way in; there are no alternates and no shared object directory. Every push of the runner to origin leaves from this repository: the release merge-back, tag, ship commit and release prep, the release pull request head, the submodule pin, the hygiene push and rebase, the deletes of merged and saved-work branches, the first commit of an empty repository, the new working branch and the pushes of `aom git push --repo`. The clone's local branches move only by compare-and-swap, after the result was fetched back. Exceptions that are not a shared project clone: the vault notes repository (`vaults/sync.ts`) and a new repository's first content (`repo/create.ts`). A test (`private-pushes.test.ts`) fails when another file passes `push` to git.

## Configuration

The runner config is stored in `config.json` (mode 0600: readable/writable by owner only).

### Viewing and checking config

```sh
guildwise-runner status             # shows config summary and process state
guildwise-runner doctor             # checks node, git, claude, docker, yt-dlp, repos, server
```

### Config file format

```json
{
  "serverUrl": "https://aom.example.com",
  "workstationId": "...",
  "runnerToken": "...",
  "repoRoots": [
    "/home/you/src",
    "/home/you/work"
  ],
  "runtimes": {
    "claude-code": {
      "bin": "claude",
      "authMode": "oauth",
      "oauthToken": "...",
      "intake": {
        "mcpConfig": "/path/to/mcp-config.json",
        "allowedTools": ["mcp__jira", "WebFetch"]
      }
    },
    "mock": {
      "enabled": false,
      "capabilities": ["builder", "reviewer"]
    }
  },
  "jira": {
    "baseUrl": "https://jira.example.com",
    "email": "your-email@example.com",
    "apiToken": "..."
  },
  "maxConcurrentShifts": 4,
  "vaultSyncIntervalSec": 300
}
```

### Configuration keys

#### Server and auth
- **serverUrl** (required): server URL, e.g., `https://aom.example.com`
- **workstationId** (required): UUID issued during pairing
- **runnerToken** (required): WebSocket auth token (keep secret, stored mode 0600)

#### Repositories
- **orgSourceFolders** (object, default `{}`): `{ "<organization id>": "<folder>" }`. Every git repository under the folder is readable (read-only, secret files blocked) by the architect of that organization, in card shifts and chats. The folder must sit **inside** one of the `repoRoots` (not be a root itself) and may never be, contain or lie in the home directory, the runner's data directory or a credentials folder (`~/.ssh`, ...); real paths are compared, so a symlink cannot lead out. Set it with `guildwise-runner org-folder set <organization-id> <path>` (also `clear` and `list`) or, for the workstation's owner, with the **Organisation source folder** row on the Computers page (the `org.folder` command, below); the runner reads it again at every shift, so no restart is needed. Both go through the same check (`changeOrgFolder` in `org-folder.ts`), so the runner remains the authority. See "The architect: organization source folder, git and the main merge".
- **repoRoots** (array, default `[]`): folders to scan for git repositories (recursively, depth 3). It only says where repositories are found and cloned; it does not let agents read them (see "Reference repositories and other read-only folders")

#### Runtimes

**Claude Code** (the default):
- **bin** (default `"claude"`): path or command to the claude CLI
- **authMode** (default `"default"`):
  - `"oauth"`: use `oauthToken` (from `claude setup-token`)
  - `"api_key"`: use `apiKey` (Jira Data Center, self-hosted)
  - `"default"`: each agent gets a private copy of your `~/.claude/.credentials.json` (not a symlink)
- **oauthToken** (optional): from `claude setup-token` (when authMode is `"oauth"`)
- **apiKey** (optional): API key (when authMode is `"api_key"`)
- **intake** (optional, M7): MCP integration for BA intake
  - **mcpConfig**: path to MCP config file with Jira server and credentials
  - **allowedTools** (array): tools the intake chat can use (`mcp__jira`, `WebFetch`, etc.)

**Codex CLI** (`runtimes.codex`, optional; see "Codex CLI runtime"). The runtime is registered only when the `codex` binary is found, so a workstation without it needs no block:
- **enabled** (default `true`): `false` never registers it, even when `codex` is installed
- **bin** (optional): path of the `codex` binary (`~` allowed); default: the first `codex` on `PATH`
- **authMode** (default `"login"`): `"login"` uses the runner user's own `codex login`; `"api_key"` passes **apiKey** as `CODEX_API_KEY`
- **apiKey** (optional): the OpenAI API key (when authMode is `"api_key"`; keep `config.json` at 0600)
- **loginDir** (optional): the folder with the owner's `auth.json` (default `$CODEX_HOME`, else `~/.codex`)
- **toolchainPaths** (array): extra toolchain folders the sandboxed shell may read, as for Claude Code
- DevOps (GWP-509): the DevOps engineer runs on Codex only in the runner's harness sandbox (`sandbox: "harness"`, the default on Linux and WSL2) and uses an OpenAI key (**apiKey**, else the `openai` key under Model providers), never the ChatGPT login, whatever **authMode** says. GWP-650: DevOps on Codex runs only on the versions whose real program passed the guard-shell proof, exactly 0.163.0 and 0.180.0 (`CODEX_DEVOPS_PROVEN_VERSIONS` in `packages/shared`, the one list the runner and the server read). The runner reads the version from the binary a box really starts (`codex --version`, the whole token after `codex-cli`, cached by the file's identity) and checks it again at launch; any other version, or one it cannot read, is refused before anything is held, naming the installed version (or unknown) and the two proven ones. The server applies the same rule to the version the workstation reported when the DevOps engineer is moved onto Codex or realigned. The outer box also needs bash as the runner user's login shell. Codex in its own sandbox (`sandbox: "native"`, macOS) is refused for DevOps, naming the reason and the way out.

**Gemini CLI** (`runtimes.gemini`, optional; see "Gemini CLI runtime"). Registered only when the `gemini` binary is found:
- **enabled** (default `true`), **bin** (optional path, `~` allowed; default the first `gemini` on `PATH`)
- **authMode** (default `"auto"`): `"auto"` uses the owner's Google login when there is one, else the stored `google` key; `"login"` only the login; `"api_key"` only the stored key (workstation key over organization key)
- **loginDir** (optional): the owner's `.gemini` folder (default `$GEMINI_CLI_HOME/.gemini`, else `~/.gemini`)
- **toolchainPaths**, **extraAllowedDomains** (arrays), **models** (extra model ids offered for picking)
- DevOps (GWP-509): the DevOps engineer runs on the Gemini CLI in the runner's safety box (Linux, WSL2) with the stored `google` key, never the Google login, whatever **authMode** says; without a key the request waits with that reason.

**opencode** (`runtimes.opencode`, optional; see "opencode runtime"). Registered only when the `opencode` binary is found: **enabled**, **bin**, **toolchainPaths**, **extraAllowedDomains** as above. Its providers are the keys held under Model providers.

**Mock** (test-only, token-free):
- **enabled** (default `false`): turn on for testing
- **capabilities** (optional array): limit advertised roles (e.g., `["builder"]`)

**browserMcp** (default `{ "runtimes": [], "models": [] }`, off): the runtimes, and optionally the models (an exact id, or a
prefix ending in `*`; empty: every model), whose browser shifts also get the runner's browser as a typed tool. Only Claude
Code can serve it for now; another runtime listed here is ignored with a warning at runner start. Read at every shift start.
See "Runner browser tool (`aom browser`)", "Typed tool".

#### External integrations

**Jira** (posting approved updates, and downloading ticket attachments for agents; optional). Set it up with
`guildwise-runner jira-connect` (see "Jira on the runner" below): the token is then stored in `secrets/jira.json`, not here.
The older `jira` block in `config.json` is still read when there is no `secrets/jira.json`:
- **baseUrl** (required): Jira server URL
- **email** (optional): Jira Cloud username (if provided, use basic auth)
- **apiToken** (required): Jira Cloud API token or Data Center personal access token

GitHub uses your machine's `gh` CLI login (run `gh auth login` once).

#### Agent and vault settings
- **maxConcurrentShifts** (default `4`): max agent shifts this workstation runs at once; a shift offered beyond it is rejected as `busy` and the card waits. The runner announces it in `hello`, the Computers page shows `running of limit`, and the server caps it at `AOM_MAX_SHIFTS_PER_WORKSTATION` (default 16). This is the fallback: the workstation's owner can set **Shifts at once** (a number or Unlimited) on the Computers page, and that choice replaces this value without a restart (see below). Restart the runner after changing the config value.
- **Shifts at once from the Computers page**. A runner that announces the `shift-limit:1` capability (releases after 0.1.20) takes the owner's choice from the server: it arrives in `welcome` (`limits.shiftLimit`: a number, `"unlimited"` or null) and, when changed while connected, as the `shifts.limit` command. The runner applies it to the next shift offered, with no restart, and keeps it in `server-limits.json` in its data directory so it holds after a restart before the server has answered. `limits.maxConcurrentShifts` is what the server enforces (the choice under the platform ceiling; unlimited is 100,000); the dispatcher also stops offering shifts to a full workstation. With no choice (null), or an older server that sends none, `maxConcurrentShifts` above is used, under what the server allows. An older runner ignores the choice and keeps its own value; the Computers page says so. In a runner with several pairings, the machine limit is the largest granted value (see "Concurrency budget").
- **Precedence of the limit (GWP-95).** (1) The server's value from the last `welcome` or `shifts.limit` of this process: the workstation setting, or the platform cap over it. (2) Before the server has answered since the runner started: `server-limits.json` (the last value the server sent), else `config.json` `maxConcurrentShifts`; this is the *local fallback* and lasts only until the first `welcome`. (3) When the owner chose "Runner's own value" (null): `config.json` under the platform cap, source *runner config*. A runner that announces `shift-limit:2` reports the limit it enforces and its source in every heartbeat (`load.maxShifts`, `load.limitSource`; sources `workstation_setting`, `platform_cap`, `runner_config`, `local_fallback`, `pairing_budget`). The Computers page shows it next to the server's view, flags a mismatch, and shows "unknown" for an older runner. A `busy` rejection carries `capacity` (limit, source, running count and the shifts holding the slots, identifiers only), and the card's message names them.
- **What takes a slot.** Card, question, DevOps and BA task shifts. Chat turns (owner chat, CEO owner/order turns, @mention work) and the CEO shift do not (`SHIFT_KINDS_OUTSIDE_LIMIT`). The runner, the dispatcher and the Computers page count with this one rule; the page shows chat/CEO turns apart as "not counted". Unlimited removes Guildwise's own cap only: memory, CPU and the model usage limit remain, and `AOM_MAX_SHIFTS_PER_WORKSTATION` stays a platform ceiling the super admin controls (`0` = no ceiling).
- **sessionPriority** (default `{ "nice": 10, "autogroup": true }`): the CPU priority of agent sessions (see "Session priority" below). `nice` (0 to 19, 0 = off) is how much nicer than the runner every agent session, and every process it starts, runs; `autogroup` (Linux) also lowers the scheduler autogroup of each session. Restart the runner after changing it.
- **Session priority.** Every agent session (all runtimes, shifts, chats, boxes and DevOps boxes) is started through `nice -n <nice>`, which sets the value and then runs the agent in the same process. The value is inherited by every child (test runners, dev servers, load tests), so a session cannot starve the runner, its handoff checks or the other shifts. What is guaranteed: lowering a nice value back needs root, so a session cannot undo it (macOS: always; Linux: as long as the runner's nice limit `RLIMIT_NICE` is 0, the default; the runner logs a warning at start otherwise: set `LimitNICE=0` in the service unit). No root, capability or cgroup set-up is needed. At start the runner checks once with a test child that `nice` really lowers the priority; when the platform refuses (or there is no `nice`), sessions run at the runner's priority and one warning line is logged. A test child that gets no answer within 2 s (a busy machine at start) decides nothing: sessions run at the runner's priority until a later test answers, tried again before each new session; one warning line is logged for this, once. A session whose program cannot be found is not wrapped, so it still fails to start as before. Best effort (Linux, when `/proc/sys/kernel/sched_autogroup_enabled` is 1): the CPU is shared between process sessions first, so the runner also lowers the autogroup of each session (`/proc/<pid>/autogroup`), and every 10 s those of commands under it that started a session of their own (`setsid`, `bwrap --new-session`); a session can reset its autogroup, so this is a hint, not a guarantee. The runner itself, its handoff checks, run services (`aom run service`) and dependency installs keep their normal priority.
- **Shift end.** What a session leaves running is stopped. When the agent exits by itself, what is left in its process group gets SIGTERM and, 3 s later, SIGKILL. At the end of every shift (done, failed, stopped by the manager, timed out, idle, claim lost, cleared), a session still running is stopped (at most 15 s), then every process that carries the shift's own marker in its environment (`AOM_SHIFT_ID`, or `AOM_SHIFT_ENV_FILE` in the shift's session folder), with everything below it, gets SIGTERM and, 5 s later, SIGKILL. This finds children that left the session's group (`setsid`, daemonised servers). It never touches the runner, its handoff checks, run services or the processes of another shift. Linux reads `/proc`; macOS reads `ps -E`. A tool that clears its whole environment and starts a session of its own escapes the sweep (it still runs niced). At a runner restart, sessions an earlier runner left are killed at start (Linux: `/proc`; macOS: one `ps -E` listing, only processes of the runner's own user whose session file lies in this runner's data folder; when the listing cannot be read nothing is killed and one warning line is logged). Checks on a real Mac: [MAC-CHECKLIST.md](MAC-CHECKLIST.md).
- **vaultSyncIntervalSec** (default `300`): how often to pull/commit/push vaults
- **prepareWorktrees** (default `true`): prepare a card worktree the runner creates (the project's dependencies in the run-step sandbox; the submodules are filled separately, see "A new card worktree is prepared") before the agent starts; see "A new card worktree is prepared".
- **maxRunEnvironments** (default `3`, enough for two test cards and a manual try): how many run environments this workstation holds at once ("Run a branch", below). The runner announces it in `hello`; a start beyond it is refused with the list of what runs. Restart the runner after changing it.
- **runPortRange** (default `{ "from": 20000, "to": 29999 }`): where ports are allocated from when a service's default port is taken.
- **handoffOverloadFactor** (0.5 to 10, default `1.5`): a handoff check that times out while the load average (the larger of the 1- and 5-minute figures) is above this x the cores counts as "the machine was overloaded" (see "Machine load at a timeout (GWP-744)" under "Handoff checks").
- **handoffOverloadWaitMin** (0 to 30, default `5`): the longest an overloaded check timeout waits for the load to drop before its one retry, in minutes; `0` retries at once.

### Setting credentials

Use the app (Integrations page, see "Integrations (connect from the web)") or the commands below. The credentials are kept in
the `secrets/` folder of the pairing (mode 0600); editing `config.json` by hand still works and is the fallback when the secrets
file has no credential.

**OAuth token (recommended for Claude Code):**
1. Run `claude setup-token` to get a token (or let the Integrations page do it: "Sign in with your Claude subscription")
2. `printf %s "$TOKEN" | guildwise-runner auth oauth-token` (stored in `secrets/claude.json`; no restart needed). The older form, in `config.json`, still works:
   ```json
   { "runtimes": { "claude-code": { "authMode": "oauth", "oauthToken": "..." } } }
   ```

The token from `claude setup-token` is the most robust choice: it does not expire the way an interactive login does
(see "The Claude login: expiry, pause and resume").

**Jira API token:**
1. Go to https://id.atlassian.com/manage-profile/security/api-tokens
2. Create a token and copy it
3. Run `guildwise-runner jira-connect` (base URL, your Atlassian e-mail, the token; see "Jira on the runner").
   Writing `{ "jira": { "baseUrl": "...", "email": "...", "apiToken": "..." } }` into config.json still works
   but keeps the token in the main config file; prefer the command.

**Git hosts (pull requests, repository list and creation):** the git host is chosen per project repository (GitHub, GitLab, Bitbucket Cloud, Azure DevOps, or plain git). Connect each one you use, on this workstation, with

```
guildwise-runner git-connect github                 # runs `gh auth login --web`
guildwise-runner git-connect gitlab [--host git.example.com]   # `glab auth login`, or paste a personal access token
guildwise-runner git-connect bitbucket-cloud        # Atlassian e-mail + API token (app passwords no longer work)
guildwise-runner git-connect azure-devops           # uses a Microsoft Entra service principal from the environment, or `az login`; or --organization acme and a PAT (fallback)
guildwise-runner git-connect <provider> --ssh       # SSH instead of a token: create ~/.ssh/aom_<provider>, print the public key and where to add it, make SSH this workstation's default, then check it
guildwise-runner git-connect <provider> --ssh --key-file ~/.ssh/id_ed25519   # use a key you already have (not copied, only its path is kept)
guildwise-runner git-connect <provider> --ssh --agent                        # use your ssh-agent / ~/.ssh/config
guildwise-runner git-connect <provider> --check [<repo-url>]                 # does SSH work? (git ls-remote on the repo, else ssh -T); exit 1 if not
guildwise-runner git-connect <provider> --default https                      # keep tokens / the CLI login as the default for new clones
guildwise-runner git-connect <provider> --status    # connected or not
guildwise-runner git-connect <provider> --disconnect  # forget a saved token
```

**SSH instead of an API token.** Some owners already have SSH keys and do not want to create tokens. Per git host the runner keeps the *default access method for new clones* (`https` with the token or CLI login, or `ssh`) and which key to use: one it generated (`~/.ssh/aom_<provider>`, ed25519, no passphrase), a key file you name, or your ssh-agent. This is kept in `<data dir>/secrets/git-ssh.json` (paths and the last check result only, no key material). A repository can override the default (project settings, Repositories, Access); the web app sends `repo.access` and the runner changes the clone's `origin` between `https://github.com/acme/web.git` and `git@github.com:acme/web.git` (Bitbucket `git@bitbucket.org:ws/repo.git`, Azure DevOps `git@ssh.dev.azure.com:v3/org/project/repo`, GitLab `git@host:group/sub/repo.git`; for Bitbucket Data Center the ssh port is not in the https address, so add the repository with its ssh URL).

How git runs over SSH: for an ssh remote the runner sets `GIT_SSH_COMMAND="ssh -i <key> -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=<data dir>/secrets/known_hosts -o BatchMode=yes -o ConnectTimeout=20"` (no `-i` for the ssh-agent). The first contact with a host is accepted and remembered, a changed host key is refused (the check reports it). A clone made or switched to SSH also gets `core.sshCommand` with the same value in its local git config, so every git command the runner runs in the clone and its worktrees (fetch before a card starts, rebase, push or merge at completion, hygiene) uses the key without each call passing it. Agents never read the key: their sandbox denies `~/.ssh` and the data directory, so an agent's own `git fetch`/`git push` cannot authenticate (pushes are denied for agents anyway); the runner does the network work for them. The DevOps engineer runs outside the sandbox with your own privileges, as before.

What SSH does not cover: pull requests, branch rules and the repository list use the host's REST API and so still need the token or CLI login. With SSH only, finishing a card pushes the branch and the notice says the pull request must be opened by hand (the manager does it); a merge straight into the working branch works as long as the branch is not protected. The Computers page (Git hosts, SSH) shows the public key to add on the host, the default and the last check (`SSH works`, `The host refused the key`, `Host key changed`, `Host not reachable`, `No key yet`, `ssh is not installed`); the same button queues the runner command `git.ssh` (`prepare`, `save`, `check`).

The command prints the steps, reads a token without echoing it and checks it against the provider before saving it. Tokens live in `<data dir>/secrets/git-tokens.json`, encrypted with this runner's key (mode 0600, directory 0700; agents cannot read the data directory; see "Sealed credential files" below) and reach git only through the environment of the git process. A running runner reports `connected` / `not connected` (never the secret) to the server within a minute; the Computers page and the repository settings show it with a Connect helper that gives the same command. Plain git needs no connection: it uses your SSH keys or Git Credential Manager as before.

**Azure DevOps sign-in: Microsoft Entra service principal first.** Azure DevOps personal access tokens that are not scoped to one organization stop working on **2026-12-01**, and Microsoft is steering teams to Entra ID (service principals and workload identity) instead. The Azure adapter (`apps/runner/src/forge/azure.ts`) uses, in this order: (1) a PAT saved by `git-connect azure-devops --organization <name>`; (2) a **service principal in the runner's environment**; (3) the Azure CLI sign-in (`az account get-access-token`, which also covers `az login --service-principal`). The exact steps for (2):

1. In the Microsoft Entra admin center register an application (the service principal) and create a client secret (or, for workload identity, a federated credential). Note the tenant id, the application (client) id and the secret.
2. In Azure DevOps open Organization settings, Users, Add users, and add the service principal with Basic access; add it to the project (Project settings, Permissions) with at least Contributor on the repositories the runner uses. The organization must be connected to the same Entra tenant (Organization settings, Microsoft Entra).
3. On the workstation set `AZURE_TENANT_ID`, `AZURE_CLIENT_ID` and `AZURE_CLIENT_SECRET` in the runner's environment (the systemd unit, the scheduled task or the devcontainer env; never in a project file). For workload identity set `AZURE_FEDERATED_TOKEN_FILE` (the projected token path) instead of the secret. Optionally set `AZURE_DEVOPS_ORGANIZATION` to your organization name so the repository list and status know which one to use.
4. Restart the runner and run `guildwise-runner git-connect azure-devops --status`: it reports `connected` with method `service-principal`. The runner asks `login.microsoftonline.com` for an access token for Azure DevOps (resource `499b84ac-1321-427f-aa17-267ca6975798`), caches it until shortly before it expires, and gives git the same token through the environment of the git process only; the secret never reaches an agent, the server or a log.

Fallbacks stay supported: a PAT for one organization (`git-connect azure-devops --organization acme`, scope Code: Read & write and Project and Team: Read), and `az login` (interactive, `--use-device-code`, or `az login --service-principal -u <client id> -p <secret> --tenant <tenant>`), which the adapter picks up through `az account get-access-token`.

**Agents and `aom git`.** The DevOps engineer (in a chat or a DevOps request) can run `aom git status [<provider>]` and `aom git connect <github|gitlab|azure-devops|bitbucket-cloud> [--host <h>]`. The runner drives the login on this workstation: a browser or device-code sign-in (`gh auth login --web`, `glab auth login --web`, `az login --use-device-code`) prints a URL and a code that the agent shows to the user; the login keeps running on the workstation, the git status is reported again when it ends, and `aom git status` shows the result. A login that needs a secret (a GitLab or Bitbucket token, an Azure DevOps PAT) is never started: the command says so and the agent tells the user to run `guildwise-runner git-connect <provider>` in a terminal or use the app's Connect helper. Nothing in this path accepts, prints or stores a secret; the verbs are refused for every agent except the DevOps engineer.

The `gh` CLI is required for GitHub for approved repository setup (`aom repo create`, below): the runner creates the repository with your own `gh` login after you approve it on the desk. It needs a repository root (`guildwise-runner repos add <path>`; the new clone goes under the first one) and `gh auth login`. For GitLab, Azure DevOps and Bitbucket Cloud the same request carries `provider` (and `host` for a self-managed GitLab or GitHub Enterprise); the runner creates the repository through that provider's adapter with the login saved by `git-connect`, then clones, makes the first commit and pushes with the same credential, and the server adds it to the project with that provider as its git host. The desk item names the git host. The command runs only on the project owner's workstation, with no shell (`gh` and `git` are run directly; `AOM_GH_BIN` overrides the `gh` path), refuses an existing GitHub repository unless it is empty and yours, confines the clone to the repository root and records each request so a retry never creates a second repository.

**Submodule pins (`repo.bump_submodule`, runner 0.1.64).** When a card merges into a repository that another repository of the project holds as a git submodule, and that other repository is what an `after_merge` environment deploys, the server sends this command to a workstation that has a clone of the deploy repository. The runner fetches the deploy repository's working branch, reads its `.gitmodules` there and finds the submodule whose url is the merged repository (any url form, including a relative one). It sets the pin in a throwaway worktree without needing the submodule's files (`git update-index --cacheinfo`), commits `chore: pin <path> to <sha>` with the project's commit identity and a `Signed-off-by: Name <email>` line, and pushes the working branch. It never forces a push (if origin moved it starts again once from the new tip), a pin that already names the commit makes no commit, and a protected working branch is reported, not worked around with a pull request. The answer is the deploy repository's new head, which the server deploys. A repository that does not hold the other as a submodule answers `notSubmodule`; the deploy then runs on its own.

Without a login for the repository's host (or on plain git) finalize with action `pr` falls back to pushing the branch and posting a desk notice for manual PR creation. Finalize with action `merge` first asks the host whether the working branch allows direct pushes; when it is protected (or the push is refused by a branch policy) the runner pushes the card branch and opens a pull request instead, with a desk notice. See the BA's `aom finalize` command (the action is the card's own; agents never choose it).

**Pull request branch name.** With `pr` (and the protected-branch fallback) the card branch is pushed as `<local>:refs/heads/<prefix>/<ticket>`, not under its local `aom/...` name: `prBranchPrefix` is the project setting (default `feature`), `ticket` the tracker key of the card's intake (for example `DCPL-4276`) else the card ref. A name origin already has gets `-2`, `-3`; `remoteBranch` (the `pushedBranch` of an earlier finalize) is reused so rework updates the same branch and pull request. The pull request is opened from that name, and hygiene removes the finished card's branch on origin by that stored name only (`finishedCards[].remoteBranch`), never by prefix. Runners older than this change ignore the fields and keep pushing the card branch name.

**Rotate runner token** (invalidates old token):
```sh
guildwise-runner rotate-token    # runner must be stopped
guildwise-runner start           # restart with new token
```

### Claude accounts (more than one subscription)

A project can run its tickets on its own Claude subscription, for example `work`, while the workstation's main account
(`~/.claude`) keeps running everything else. Set it on the project's settings page (Claude account). The runner side is
below. Org work (CEO, DevOps, chats) always uses the main account.

```
guildwise-runner accounts list                                # every account: login and usage state, folder, e-mail
guildwise-runner accounts add work                            # create (or check) ~/.claude-gw-work, register it, add the alias
guildwise-runner accounts add work --config-dir ~/work-claude # use a folder you name, as it is
printf %s "$TOKEN" | guildwise-runner accounts add work --oauth-token   # a token instead of a folder (also --api-key)
guildwise-runner accounts login work                          # claude auth login in this terminal, in the account's folder
guildwise-runner accounts remove work                         # unregister only; folder, alias and sign-in are kept
```

**The default folder and alias.** `accounts add <key>` uses `~/.claude-gw-<key>` (Windows: `%USERPROFILE%\.claude-gw-<key>`),
created with mode 0700 and a marker file `.aom-runner-owned`. On Linux and macOS it also adds the alias `claude-gw-<key>`
inside a marked block of `~/.zshrc` (when `$SHELL` ends in `zsh`) or `~/.bashrc`:

```sh
# >>> guildwise claude accounts >>>
alias claude-gw-work='CLAUDE_CONFIG_DIR=~/.claude-gw-work claude'
# <<< guildwise claude accounts <<<
```

Keys are added inside the block, sorted, and never duplicated. Lines outside the block are never edited. An alias of the same
name outside the block is not the runner's: it is left alone and the answer reports an alias conflict. Remove the block by
hand to remove the aliases.

**The runner never adopts what it did not create.** Your own `~/.claude-work` and its `claude-work` alias are never used,
changed or read as an account. `accounts add work` makes `~/.claude-gw-work` and `claude-gw-work` next to them. A default
folder that already exists without the marker is left alone: the account reports `failed`, and the message names
`guildwise-runner accounts add <key> --config-dir <dir>` as the deliberate way to register it. Folders inside the runner data
directory, inside `~/.claude` (main) or outside your home directory are refused.

**An explicit folder.** `--config-dir <dir>` (or a `configDir` you write in `config.json`) is used as it is and may already
hold a sign-in. The runner adds no marker to a folder you name. Registration in `config.json` looks like this:

```json
{ "runtimes": { "claude-code": { "accounts": [ { "key": "work", "configDir": "~/.claude-gw-work", "source": "config_dir" } ] } } }
```

**Signing in from the web.** On the Integrations page of the workstation (`/settings/computers/<id>/integrations`, or
`?focus=claude-code:<key>`), the Claude Code tile has one entry per account, and "Sign in with your Claude subscription"
(method `claude_login`) is offered for each account key. The runner runs `claude auth login --claudeai` in its own terminal
session with `CLAUDE_CONFIG_DIR` set to that account's folder: open the link, sign in, paste the code back. An unknown key is
set up first, as `accounts add` does. This needs runner 0.1.33 or newer, and machine-wide changes from the web only on the
primary pairing with `integrations.machineScopeFromWeb: "primary"` (the default). Otherwise the page shows the terminal
commands. A sign-in made in a terminal (`claude-gw-work`, then `/login`) is picked up on the runner's next check of that
folder.

**Limits and login per account.** Each account has its own usage-limit and login state, probed on the same rules as the main
account (every 3 minutes, one tiny request). When an account is out, the project's tickets pause or fall back to main, as
set on the project; see the [user guide](USER-GUIDE.md). A login that does not work, or was never completed, raises a desk
notice for the workstation owner with the sign-in link and the terminal command. The notice closes when the account signs in.

### Accounts for Codex, the Gemini CLI and provider keys (0.1.58)

The Claude accounts above are the pattern; the other runtimes and the provider keys follow it. Capability
`provider-accounts:1`. Per workstation a **main account** plus **named accounts**, for these scopes:

| Scope | Kind | Main account | A named account |
|---|---|---|---|
| `claude-code` | login | `~/.claude` (or the token) | see above |
| `codex` | login | the owner's `loginDir`, else `$CODEX_HOME`, else `~/.codex` | `~/.codex-gw-<key>` (a `CODEX_HOME`) |
| `gemini` | login | the owner's `loginDir`, else `$GEMINI_CLI_HOME/.gemini`, else `~/.gemini` | `~/.gemini-gw-<key>` (a `GEMINI_CLI_HOME`, the login in its `.gemini`) |
| `anthropic`, `openai`, `google`, `openai-compatible`, `bedrock`, `vertex`, `gateway` | key | the workstation's own sealed key | a slot of the same sealed store named by the account |

opencode has no accounts of its own: it spends the key of the provider its model names, so its project choice is the key
account of that provider. The direct-model runtime (chats, discovery and boardroom turns) always uses the main key.

**Login accounts** register in `config.json` (`runtimes.codex.accounts`, `runtimes.gemini.accounts`: `{ "key": "work", "loginDir": "~/.codex-gw-work" }`,
`loginDir` optional). The runner creates a folder only when the web asks for the sign-in or a key, with mode 0700 and the marker
`.aom-runner-owned`, and never adopts a folder it did not create (a folder you name in `config.json` is used as it is). Folders inside
the runner data directory, the main login folder or outside the home are refused. The rest is the Claude machinery: each agent
gets a private home per account (`agents/<id>/codex-acct-<key>`, `gemini-acct-<key>`), the account's login is copied in for a
session under the same lock, and a refreshed login goes back to the account's own file only after the same checks (same
account, no extra keys). The state of every account (login `ok`/`expired`/`none`, usage `ok`/`limited` with the reset time) is
reported in the runtime's `accounts[]` and kept across restarts in `codex-accounts-state.json` and `gemini-accounts-state.json`.
A session that ends on an authentication failure marks only its account expired; a usage limit marks only its account limited
until the reset time (no probe: the account is tried again after the time, and a limit that is still there is hit again). A
login made in a terminal is noticed by its file changing. The runtime is `available` while any account is usable.

**Sign in from the web** is the integrations flow with the kinds `codex` and `gemini`: `codex login --device-auth` with
`CODEX_HOME` set to the account's folder (the page shows the link and the one-time code), and the Gemini CLI started with
`GEMINI_CLI_HOME` set to the account's folder, `NO_BROWSER=true` and `GEMINI_FORCE_FILE_STORAGE=true` and its settings pointing
at the Google login (the page shows the link and a box for the code). The result is judged by the login files, not by the
screen text. These are machine-wide logins: the same primary-pairing rule as Claude's applies. Removing a named account unregisters
it and deletes the login the runner stored in a folder it created; the main login is never removed from the web.

**Key accounts** live in `secrets/providers-accounts.json` (mode 0600; `{ account: { provider: stored } }`) next to the
workstation's own `providers.json`. The account name is bound into the `h2` associated data as one more element, only when there
is an account, so the main key's associated data is what it always was and a blob sealed for one account opens for no other
account, not as the main key, and not as the organization's. Generations and revocation floors are kept per account
(`~workstation/<account>`). A named account needs the bound form (`h2`); the older forms are refused. At most 20 named accounts
per workstation. `provider.key.set` and `.clear` carry `account`; the report (`keys[].accounts`, always present, even empty) gives
the names, and `main: false` says there is only named accounts (no main or organization key) for a provider. A project can also
choose `org`: the runner then uses the organization's key for that run even where the workstation has its own key (the run is
booked to the organization and its cap).

**Make main** (`provider.account.promote`) swaps a named account and the main account. Login scopes swap the folders in
`config.json` (for Gemini the main `loginDir` is the `.gemini` folder and an account names the home that holds it, so the two
forms are converted); key scopes open both sealed keys and seal them again under their new names with the runner's own key, with
a new generation. Doing it again undoes it. Claude Code (runner 0.1.60, `claude-main-swap:1`) swaps the model login of `~/.claude` with a named account that has its own folder: the `claudeAiOauth` entry of each `.credentials.json` and the `oauthAccount` entry of each `.claude.json`, under both credential locks, with a journal of paths that `recoverClaudeMainSwap` finishes at the next start; it needs an idle runner, both accounts signed in, a main account on the machine login (not a token or key), and `integrations.machineScopeFromWeb: primary`. Plugin sign-ins and settings stay.

**Pack scripts gate and work mentions (runner 0.1.60).** `pack-script-gate:1`: for an agent whose spec says `packScriptsGated`, no script file of a pack is written into the runtime's skill folder, and `aom skill show --file <script>` asks the server (`pack.script.gate`, runner to server only) first; a server that cannot be reached denies. `mention-work:1`: `chat.start.mentionWork` makes the chat of an @mention work in the card's folder (writable, `buildMentionWorkSettings`: the shift policy of the permissions the server cut, branch moving and push denied, no web/MCP), Claude Code only; without the folder on this workstation the chat fails. `chat-accounts:1`: `chat.start.account` runs a chat about a project's card on the project's account (the account gate of that account decides, not main's).

**Old runners.** A runner without `provider-accounts:1` is told to update (tile "Runner too old"); the server sends it no
named account and no key command with an account name, and pauses or falls back for a project that names one.

## WhatsApp Cloud API through the relay

A WhatsApp Cloud API webhook reaches this runner through the server's inbound relay. The server only forwards the request; the runner checks the Meta signature and answers the verification handshake, using secrets that exist only on this workstation.

1. In the web app create an integration of kind WhatsApp and copy its relay URL (it is shown once).
2. On the workstation run `guildwise-runner whatsapp-connect <integrationId> [--pairing <id>] [--phone-number-id <id>]`. Enter the Meta app secret (App Dashboard > App settings > Basic) and a verify token, or leave the token empty to generate one (shown once). Values are read hidden or from a pipe (line 1 the app secret, line 2 the token), never from arguments. They are sealed with this runner's key into `secrets/relay-whatsapp.json` (mode 0600, bound to the integration id and the key), registered for log redaction and never sent to the server. No `relay add` and no restart is needed: a running runner announces the integration within about 10 seconds.
3. In the Meta App Dashboard > WhatsApp > Configuration set the Callback URL to the relay URL and the Verify token to the same token, click Verify and save, then subscribe the `messages` field.
4. `guildwise-runner whatsapp-connect --status` lists what is bound (never the secrets). `whatsapp-connect <integrationId> --disconnect` removes the binding; the server then answers 503. Running the command again replaces the secrets. If `runner-key.pem` is regenerated the old binding is shown as unreadable and must be bound again.

What the runner does: a GET with `hub.mode=subscribe` and the right `hub.verify_token` is answered 200 with exactly the `hub.challenge` text, otherwise 403. A POST must carry a valid `X-Hub-Signature-256` (HMAC-SHA256 of the exact raw bytes with the app secret): missing is 401, malformed or wrong is 403, and the event is dropped. A valid event is written unchanged to `relay/inbox/<integrationId>/<time>-<requestId>.json` (or `relay.sinkDir`; the body is base64 of the exact bytes), answered 200, and only then handed to the local intake. With `--phone-number-id` events for other numbers are answered 200 and not stored. Duplicates are possible; consumers deduplicate on the message ids. Two workstations bound to the same integration both announce, and the server routes to one of them.

**Retry window.** Meta documents: "If a webhook request to your endpoint receives an HTTP status code other than 200, or if the webhook cannot be delivered for another reason, Meta retries delivery with decreasing frequency until the request succeeds, for up to 7 days" ([WhatsApp: set up webhooks](https://developers.facebook.com/docs/whatsapp/cloud-api/guides/set-up-webhooks)); and "delivery is retried immediately, then a few more times with decreasing frequency over the next 7 days. Unacknowledged responses will be dropped after 7 days" ([create a webhook endpoint](https://developers.facebook.com/docs/whatsapp/webhooks/create-webhook-endpoint)). So with the runner offline, messages wait at Meta for up to 7 days. The generic Graph API page names 36 hours; that does not apply to WhatsApp. Meta does not document a response timeout; the runner answers within milliseconds.

**Payload size.** Meta documents webhook payloads of up to 3 MB. The server accepts 3 MiB for a `whatsapp_cloud` integration without any setting; the global `AOM_RELAY_MAX_BODY_BYTES` (1 MiB) still applies to the other kinds, and `AOM_RELAY_MAX_BODY_BYTES_BY_KIND` overrides either (see SELF-HOSTING.md). An over-limit event gets 413 and Meta retries it.

A `kind_mismatch` refusal in the runner log means the web app integration is not of kind WhatsApp.

## Storage connections

Storage connections let forms and journeys write documents and answers to the firm's own storage. Tokens and keys never leave this workstation.

- **What is kept where**: `secrets/storage.json` holds every connection's settings and credentials, encrypted like the other secrets (mode 0600, keyed from the runner key). Received files are spooled in `tmp/storage/` while they are written and deleted straight after (the folder is emptied when the runner starts). The server knows only a connection id, its type, a display name, this workstation and the health.
- **Kinds**: OneDrive/SharePoint and Google Drive (sign in with a code shown in the web page; the runner polls the provider), S3-compatible (endpoint, region, bucket, prefix; `http://` only for a loopback or private address), a local folder or NAS (an absolute path that is not the runner's data folder), and a folder in a vault of this workstation.
- **Your own sign-in app**: the runner needs a Microsoft Entra app (public client, delegated `Files.ReadWrite.All`, `Sites.ReadWrite.All`, `User.Read`, `offline_access`) and a Google OAuth client of type "TVs and Limited Input devices" (scopes `drive.file`, `openid`, `email`, published to Production). Set `AOM_STORAGE_MS_CLIENT_ID` (and `AOM_STORAGE_MS_TENANT`, default `common`) and `AOM_STORAGE_GOOGLE_CLIENT_ID` and `AOM_STORAGE_GOOGLE_CLIENT_SECRET` in the runner's environment. Without them the connection says "This runner has no Microsoft (Google) app configured". Google Drive only exposes what the connector created, so files go under a base folder it creates ("Guildwise uploads" by default).
- **Errors**: `auth_expired` (sign in again with Reconnect), `permission`, `quota`, `not_found` (folder, drive or bucket gone), `unavailable` (network, rate limit, NAS not mounted), `too_large`, `conflict` (too many files with the same name), `timeout`. The log has one line per write (`storage.write conn=<id> kind=<kind> size=<bytes> ok|<code> <ms>ms`) and never a path, a file name, a token or content (the `storage.scan infected` line is the one exception, see the malware scan below).
- **Removing**: removing a connection in the web page deletes its entry (and the file when it was the last one); a Google grant is also revoked. After a reconnect the server lists the connections this workstation should hold and the runner deletes the rest.

### Direct uploads of public form files (OneDrive, Google Drive, S3)

For these three kinds a public form file goes from the visitor's browser straight to the firm's storage; the bytes never
cross the Guildwise server. The runner issues a short-lived upload address for one file (5 to 30 minutes, longer for
bigger files), the browser uploads to a hidden `.guildwise-incoming` folder (or prefix) below the base folder, and the
runner then checks the stored file (exact size, sha256, the first bytes against the file type, the malware scan when it is
on) before it moves the file to its real path. A file that fails a check is deleted. Abandoned uploads are removed by a
sweep every 10 minutes (entries older than 31 minutes that belong to no open upload).

There is no fallback through the server: when a cloud storage cannot take direct uploads, the form refuses files for that
destination and the storage settings row says why ("Public form files: not possible: ..."). Local folders and vaults
keep the relay.

- **S3**: the endpoint must use https (an `http:` MinIO on a LAN cannot take public form files). Add a CORS rule to the
  bucket: allowed origin = the public address of the Guildwise site, method `PUT`, allowed headers `content-type`,
  `if-none-match`, `x-amz-checksum-sha256`. Without it the runner reports `cors_missing`.
- **OneDrive / SharePoint, Google Drive**: nothing to configure. Google Drive start requests carry the page origin.
- Update runners before the server: a runner without this feature reports no upload host, so files for its cloud
  destinations are refused.
- `AOM_FORMS_DIRECT_UPLOADS=false` on the server turns direct uploads off for every destination (everything relays as in
  1.6.0).

### Malware scan of form uploads

Files uploaded through public forms can be checked for malware on this workstation before they are written to the firm's storage. The scan is **off by default**: with it off, uploads are written as before and nothing contacts clamd. The server never stores or scans an upload.

**Settings** (in `config.json`, per workstation):

```json
"uploadScan": {
  "enabled": true,
  "clamd": "/var/run/clamav/clamd.ctl",
  "timeoutMs": 30000,
  "quarantineDir": "/home/me/.aom-runner/quarantine"
}
```

- `enabled`: `false` by default.
- `clamd`: a unix socket path, or `host:port` (IPv6 as `[::1]:3310`). Default: `/var/run/clamav/clamd.ctl` on Linux, `127.0.0.1:3310` on macOS and Windows. Named pipes are not supported by clamd.
- `timeoutMs`: how long the scan may take (1000 to 300000, default 30000). The scan also stops at the transfer's own deadline.
- `quarantineDir`: default `<data dir>/quarantine`. It must be outside every storage destination (a local folder connection or a local vault). A local connection cannot be created over it, and a scan whose quarantine folder lies inside a destination is refused as `scan_unavailable`.

**Installing clamd.** Install ClamAV, update its signatures with `freshclam`, and make clamd listen where `clamd` points.

- Debian/Ubuntu: `sudo apt install clamav-daemon`, then `sudo systemctl stop clamav-freshclam && sudo freshclam && sudo systemctl start clamav-freshclam clamav-daemon`. Socket: `/var/run/clamav/clamd.ctl`. The runner's user must be allowed to use it (add it to the `clamav` group).
- Fedora/RHEL: `sudo dnf install clamd clamav-update`, run `freshclam`, then `sudo systemctl enable --now clamd@scan`. Socket: `/run/clamd.scan/clamd.sock` (set `clamd` to it).
- macOS: `brew install clamav`, copy `clamd.conf.sample` and `freshclam.conf.sample` to `clamd.conf` and `freshclam.conf` in `$(brew --prefix)/etc/clamav`, remove the `Example` line, set `TCPSocket 3310` and `TCPAddr 127.0.0.1`, run `freshclam`, start `clamd`. Set `clamd` to `127.0.0.1:3310`.
- Windows: install the ClamAV MSI, create `clamd.conf` from the sample with `TCPSocket 3310` and `TCPAddr 127.0.0.1`, run `freshclam`, and run `clamd` as a service. Set `clamd` to `127.0.0.1:3310`. The recommended Windows setup is WSL2, which follows the Linux steps.
- In every case set clamd's `StreamMaxLength` (in `clamd.conf`) at least as high as the largest upload a form allows (default limit 25 MB, up to 100 MB). A file above clamd's limit cannot be scanned and is **refused**, never let through unscanned.

**What happens.** Only file answers of public form submissions are scanned, after the whole file has arrived and before the storage write (any connection kind). The runner streams the file to clamd (`INSTREAM`); only the answer `OK` is clean.

- **Infected file**: the file is not written. Everything this workstation already wrote for the same submission is deleted too, so no part of the submission stays (a file stored on a different workstation is removed by a `storage.discard` command that workstation receives when it is online; the command is kept for 25 hours). The file is moved to the quarantine folder and the submitter is told, without any detail, that the file failed a security check (`malware_detected`).
- **Scan failure** (clamd not running, wrong address, timeout, file above clamd's limit, unknown answer): fail closed. The file is not written, what the submission wrote is deleted, nothing is quarantined, and the submitter is asked to try again later (`scan_unavailable`). There is no fail-open option.
- **Quarantine**: `<UTC time>-<sha256>.bin` (the received bytes, never executed or opened) with `<same name>.json` (original file name, size, sha256, clamd signature, form id, submission id, transfer id, organisation id, field, time). The folder is owner-only (0700, files 0600; on Windows the current user only). Nothing sends them to the server or the submitter, and nothing cleans them up automatically: review and delete them yourself.
- **Log**: an infected file writes one warning line, `storage.scan infected conn=… form=… submission=… transfer=… org=… field=… name=… size=… sha256=… signature=… quarantined=…`. It holds the cleaned-up file name (an exception to the rule above) and never content. A scan failure writes an error line, `storage.scan failed … reason=…`.
- **Journal**: `state/storage-submissions.json` lists the paths written per submission for 25 hours, so a rollback also works after a restart. It holds no content.
- **Checking it**: with the setting on, "Test connection" reports `Malware scan: clamd reachable.` or that clamd is not reachable at the address (the connection then shows as unavailable so you notice before a client does), and `guildwise-runner doctor` prints `clamd reachable at <address>` or `clamd not reachable at <address>`. With the setting off, neither says anything about clamd.
- **Error codes** (shared): `malware_detected` (not retryable) and `scan_unavailable` (retryable).

## Local permissions and approvals (1.10.0)

The runner decides locally. Grants live on the workstation, never come from the server, and are stored in `~/.config/aom-runner/policy.json` (mode 600). Show them with `guildwise-runner policy`.

### `guildwise-runner setup`

Run by the installer, re-runnable, refuses to run as root.

```sh
guildwise-runner setup [--yes] [--accept-root-equivalent]
                       [--runner-user dedicated|current] [--devops-orgs <list>]
                       [--tool-install on|off] [--hygiene run|ask] [--ceiling-docker on|off] [--container-egress on|off]
                       [--docker rootless|host|shared|none] [--docker-socket <path>] [--accept-shared-daemon]
```

Steps: the runner user (a dedicated `guildwise-runner` user on Linux and macOS, a dedicated WSL distribution on Windows, or the current user); the runner's own clones folder (under its HOME; it works only in its own clones, never in your folders, and work reaches you through git); which organizations the DevOps engineer may serve (each defaults to No; organizations the server reports are suggestions only); Docker for the runner (below); deploy approval defaults; a summary. `--yes` takes the safest values (the runner's own rootless Docker on Linux, no Docker on a Mac). Steps that need root are printed as `sudo /usr/local/lib/guildwise/guildwise-admin ...`. Nothing in setup asks for GitHub: `gh auth login` is optional, only for GitHub repositories; repositories and set-up can come through the Guildwise UI.

There is no sudo for the runner in 1.10.0: the installer does every root step once, in one authorization, and nothing on the runner asks for root afterwards. `aom sudo`, `guildwise-runner sudo enable|disable`, the sealed sudo password (`secrets/sudo.enc`) and narrow mode (`deploy-compose`, `approve-app`) are gone. The runner deletes an old `secrets/sudo.enc` at start without opening it, and `guildwise-admin cleanup-legacy` (run by every install) removes the old sudoers files, locks the dedicated user's password and removes the narrow-mode helper and its approvals. Apps narrow mode started keep running; stop them yourself with `docker compose -p <project> down` as root. A `policy.json` from before keeps working: `docker: "narrow"` reads as `none` (the runner logs "narrow mode was removed: run guildwise-runner setup"), `"group"` as `host`, and `devops.sudo` is dropped.

### Docker for the runner

| Value | What it is | How you choose it |
|---|---|---|
| `rootless` (default on Linux) | the runner's own rootless Docker daemon: one per runner user, so one per instance, never shared | nothing to accept |
| `host` | the installed Docker daemon (Docker Desktop on a Mac): the runner user becomes root-equivalent | typed `root-equivalent` in setup, or `--docker host --accept-root-equivalent` |
| `shared` | a rootless daemon of another user that is already running (for example `docker-svc` on a dev box): the runner joins its socket's group and can control every container on that daemon | typed `shared-daemon` in setup, or `--docker shared --docker-socket <path> --accept-shared-daemon` |
| `none` | no Docker | |

The installer looks first (`--docker-found`, a suggestion only): no Docker, or the runner's own, gives `rootless` with no question. A root daemon prints **Docker detected, not running in rootless mode** and offers 1) a separate rootless Docker for the runner (the default) or 2) the installed one. On a Mac with Docker Desktop, setup warns that containers can read and write the folders Docker Desktop shares (by default all of `/Users`, your files included; narrow them in Settings > Resources > File sharing) and asks for the typed acceptance; the hidden runner user then gets ACLs on your Docker Desktop socket (`~/.docker/run/docker.sock`). To run the runner as yourself instead, install with `--runner-user current`. Without Docker on a Mac the installer asks once: install Docker Desktop now (it shows https://www.docker.com/products/docker-desktop/ and checks again when you press Enter), or go on without Docker (Enter, the default; `--docker none` skips the question). To add Docker later, install and start Docker Desktop and run a new macOS command from the Computers page with `-s -- --docker host --accept-root-equivalent` added after `bash`. On Windows the runner's own engine runs inside its WSL distribution.

Before root adds a runner to a shared daemon's group, `guildwise-admin docker shared` resolves the socket path (a link to the default root socket, a dot segment or a `docker`-group socket is refused) and asks the daemon itself, through a root-owned docker CLI (the pinned one in the admin folder, else `/usr/bin/docker`, never one found on `PATH`), whether it runs rootless; a refusal joins no group. The start-up check asks the same way. Runners that share a daemon (`shared`, or two instances on `host`) can each control the other's containers. UAT and production may share one rootless daemon: each runner joins with the same typed acceptance at install. Root never writes `policy.json`: after root's checks and group join, the installer runs `guildwise-runner policy record-shared-docker` as the runner (in a fresh login, so the new group counts), and the runner records the acceptance (`sharedDocker`) in its own sealed policy with its existing key. That step repeats root's checks from the runner's side (canonical path, never a default or `docker`-group socket, never its own, in the socket's group, writable, rootless through the root-owned CLI), never creates a key and refuses a policy whose seal is broken. A re-run for the same socket changes nothing. Installed by hand: run it after `guildwise-admin docker shared`, as the printed command says.

How `rootless` is set up: Docker's static binaries (docker, the rootless extras and compose), pinned with their sha256 in the signed release manifest (`dockerRootless`, from `scripts/docker-rootless.json`), are unpacked root-owned into `/usr/local/lib/guildwise/docker/` (`/usr/local/lib/guildwise/<name>/docker/` for an instance). `guildwise-admin docker rootless` removes the runner user from every group that owns a Docker socket, gives it a subordinate id range of 65536 (`/etc/subuid`, `/etc/subgid`; two instances never overlap), writes an AppArmor profile that lets only that root-owned `rootlesskit` create user namespaces (only where `apparmor_restrict_unprivileged_userns` is 1, Ubuntu 24.04 and later), and turns on lingering. The installer then runs Docker's `dockerd-rootless-setuptool.sh install` as the runner, which starts the daemon as a systemd user service, with `~/.config/docker/daemon.json` `{"ip":"127.0.0.1"}` so published ports bind to localhost. The privileged pieces left are the ones rootless Docker always needs: the setuid `newuidmap`/`newgidmap` (package `uidmap`) and the subordinate id range. Rootless Docker cannot publish ports below 1024.

The runner sets `DOCKER_HOST` at start from the policy (`unix:///run/user/<uid>/docker.sock` for `rootless`, `dockerHost` for `shared` and a Mac's `host`) and puts the root-owned binaries first on `PATH`; `none` drops an inherited `DOCKER_HOST`. `guildwise-runner doctor` shows a `docker` line.

### Stack tools

The DevOps engineer installs stack tools as the runner user, in the runner's own home only (its passwd home, never `$HOME` and never your home): `~/.local/share/guildwise/toolchains/` (binaries linked in `bin/`). Every download is checked before it is unpacked: Node against `SHASUMS256.txt`, uv and Bun against their release sums, .NET against the sha512 in Microsoft's release metadata, the JDK against the Adoptium API checksum, Maven `.sha512`, Gradle `.sha256`, Go against `go.dev/dl` JSON, rustup-init against its `.sha256`, the Android command-line tools against a pinned sha256, pnpm against the sha512 `dist.integrity` the npm registry publishes for each of its two tarballs (the `pnpm` package and the platform's native binary `@pnpm/exe.<target>`, unpacked into `pnpm/<version>`; `pnpm`, `pn`, `pnpx` and `pnx` are linked to the native binary, and nothing downloads a binary at first run). pnpm is installed at the repository's `packageManager` pin, or at the runner's `PNPM_VERSION` (12.30.1) when there is no pin or the pin is vulnerable: never a version from 12.0.0 to 12.9.x (GHSA-jg5c-8mvg-5wph), which also counts as missing when found. A vulnerable pnpm already in the tool folder (12.8.1 from an older runner) is replaced through the same checked download at runner start and then hourly until it is gone; until the verified download is in place the old one stays and the runner log and `doctor` say so. Agents, DevOps installs and checks run pnpm with `pnpm_config_pm_on_fail=ignore`, so a repository pin never makes it fetch another version. Python comes through `uv python install`, poetry and pipenv through `uv tool install`, Yarn through `npm install -g --prefix` the toolchains folder. A checksum mismatch deletes the download and nothing is unpacked. No package manager runs: a tool that needs a system package (Ruby, PHP, Composer, `python3-venv` and similar) is reported as failed with the command for the machine owner to run.

The starters a new project can begin from (Next.js, Django, Go and the rest) are one shared list: see [STACK-CATALOGUE.md](STACK-CATALOGUE.md).

#### Staging lock

Every download is staged in `~/.local/share/guildwise/toolchains.stage/`, next to the toolchains folder. Before a tool version is downloaded, the installer creates `toolchains.stage/<tool>-<version>.lock`. It holds the installing process's pid, host, start time and a token. A second process (the terminal `pdf-renderer install`, `extras install`, setup, or a runner for another pairing) that wants the same tool and version waits. It logs `waiting for another install (pid …)` once a minute, and when the lock is released it checks again and reports `already installed (by another install)` instead of downloading a second time. Different tools, and different versions of one tool, never wait for each other.

A lock whose pid is no longer running, whose pid now belongs to a different process, or whose content cannot be read is stale: the next install removes it and goes ahead at once. A lock held by a running process is never removed. The wait lasts at most 30 minutes, after which the install fails with a message naming the tool, version, lock file and pid, and the lock is left in place.

A lock left behind (for example after the machine lost power during an install) normally clears itself on the next install. If an install reports the time limit, check the pid with `ps -p <pid>`. If it is not a Guildwise install, remove the `.lock` file and run the install again. Files ending in `.lock.reap` or `.tmp` in that folder can be removed the same way when no install is running.

#### Gradle wrapper distributions

A repository with a Gradle wrapper (`gradlew` plus `gradle/wrapper/gradle-wrapper.properties`) needs the Gradle version its properties name. Inside the agent sandbox the wrapper cannot download it: `services.gradle.org` redirects to GitHub's release-asset host, which is closed to agent shells on purpose. So the runner sets the distribution up itself, outside the sandbox, before the agents need it (`apps/runner/src/toolchain/gradle-wrapper.ts`). This is the one exception to "installs only into the toolchains folder": the distribution goes into the agents' Gradle cache, where the wrapper looks.

- **What is read.** The properties file of the project folder and of every Gradle project folder the Android detection finds (`gradleRoots`: the folders of the settings scripts, else of the build scripts, at most five), where `gradlew` is there too. The file is read as data, at most 64 KiB, under the Java properties rules (`https\://` is the usual form). `gradlew` and every other file of the repository are never run. Each distinct distribution is handled; a `gradlew` with no properties file is no wrapper to set up.
- **Which addresses are fetched.** Only `https://services.gradle.org/distributions/gradle-<version>-bin.zip` or `-all.zip`, where `<version>` is two or three dotted numbers with an optional `-rc-N` or `-milestone-N`, matched on the value as written (nothing is normalized first). Anything else is not fetched, and the check says why in plain words: another scheme or host (`the wrapper asks for a distribution from example.com; only services.gradle.org/distributions is fetched`), a port, a user name or password, a query or fragment, `..` or an encoded character in the path, another file name, or a version that is not plain. A `distributionBase`, `distributionPath`, `zipStoreBase` or `zipStorePath` other than the defaults is refused too (the wrapper would look somewhere the runner does not set up). Only short plain tokens of the file (a host name, a version) are ever echoed.
- **Checksums.** The runner fetches `<url>.sha256` and checks the zip against it. If the properties set `distributionSha256Sum`, the zip must match that too: a published sum that differs from it is refused before anything is downloaded, and a download that differs from either is refused with both values and where each came from. Nothing is kept. Redirects are followed for the download only; what is fetched always comes from the checked address, and the sha256 is checked whoever served the bytes.
- **Layout.** `$GRADLE_USER_HOME/wrapper/dists/gradle-<version>-<bin|all>/<hash>/` with the unpacked `gradle-<version>/` (the only folder there), the zip and the `<zip>.ok` marker, so `gradlew` starts without a download. `<hash>` is the wrapper's own: the MD5 of the address in base 36 (`gradle-8.7-bin` is `bhs2wmbdwecv87pi65oeuq5iu`). `$GRADLE_USER_HOME` is `<data dir>/cache/gradle` (see "Shared package caches").
- **Atomic placement.** The work happens under a lock in `<data dir>/gradle-wrapper/locks` (so two checks or shift starts never set up one version at the same time), in a work folder `.<hash>.partial-…` beside the hash folder. The zip's entry names are checked first (no absolute path, no `..`, everything under `gradle-<version>/`), the unpacked tree must hold no link, the `.ok` marker is written last, and one rename makes the hash folder complete. A run killed part-way leaves only the work folder, which the next check removes before it sets the distribution up again; an unverified old copy is never put back.
- **Record.** `<data dir>/gradle-wrapper/dists.json` (runner-owned, outside the agents' folders) keeps each distribution's address, the zip's sha256 and the unpacked tree's hash. A later check verifies the copy against it with no network request, so a second check fetches nothing.
- **Tampering.** Agents can write `cache/gradle` in every runtime, and a read-only copy is not workable: every `gradlew` start opens `<zip>.lck` in the hash folder read-write. So at every shift start with a worktree (resumed ones too), before the session starts, the runner verifies the checkout's wrapper distributions again. One that changed (a file in it, an extra entry, the zip) and that the runner set up before is fetched again through the same checked path. A distribution never set up (for example a branch that raised the wrapper version) is not fetched at shift start: the new version goes through the environment check and the tool policy like any other tool, and the agent's instructions say that `./gradlew` cannot start yet. The wrapper's own `.lck` file is allowed. An agent running at the same time could still change the folder after the check; that is the same trust as the other shared caches (see "Trade-off" under "Shared package caches"): every shift starts with the verified copy.
- **What the check reports.** The tool `Gradle wrapper distribution` is listed for the `gradle` stack (a wrapper at the root; the pinned Gradle is then not asked for) and the `android` stack (a wrapper at the root or in a Gradle project folder). It is ready only when every wrapper's distribution is in place and verified; the JDK is its own row, so the project is ready only with both. Otherwise the row says why (not set up yet, an unfinished copy, changed, or the refusal). Setting it up is a checksum-verified install like the others (approvals, tool policy and "Install packages and tools" apply).
- **How the folder reaches the shell.** Every sandboxed agent session gets the folder twice (`sandboxEnv` in `apps/runner/src/sandbox/sandbox.ts`): as `GRADLE_USER_HOME` (from `cacheEnv`) and as the plain path `AOM_GRADLE_HOME`. The agent's instructions (the toolchain line, `toolchainNote` in `apps/runner/src/toolchain/registry.ts`) say to run `export GRADLE_USER_HOME="$AOM_GRADLE_HOME"` before any Gradle command in a shell; each Bash call is a new shell, so it goes into each call, and scripts started from that shell inherit it. Runtimes without a scrub keep `GRADLE_USER_HOME` as it is, and the export changes nothing there. The unsandboxed DevOps engineer gets neither (its own caches, as for every cache variable). Maven's repository comes the same way: `MAVEN_OPTS` (from `cacheEnv`) and the plain path `AOM_MAVEN_REPO`, and the instructions say to run Maven as `mvn -Dmaven.repo.local="$AOM_MAVEN_REPO" ...`. How Java reaches the network is under "Java, Gradle and Maven through the egress proxy".
- **Claude Code's scrub.** With `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` (which the runner sets), Claude Code removes from every Bash call the variables and JVM options that can point a tool at another settings or credentials folder: `GRADLE_USER_HOME`, `GRADLE_OPTS`, `MAVEN_OPTS`, `MAVEN_ARGS` and `GIT_CONFIG_GLOBAL` are gone, and `JAVA_OPTS` is removed as soon as it names `gradle.user.home`, `user.home` or `maven.repo.local`. This is deliberate, so the runner does not pass the same option under another variable; the agent sets `GRADLE_USER_HOME` itself from a plain path instead. (`GIT_CONFIG_GLOBAL` changes nothing: git then reads `$HOME/.gitconfig`, the same file in the agent's home.)
- **No `gradle.properties`.** A `gradle.properties` in the shared folder would apply to every agent's Gradle builds (JVM options, proxies, credentials). The runner never writes one, and because agents can write the folder, `ensureSharedCaches` removes one (a file, a link or a folder of that name) every time it hands the folder out (each sandboxed session, run, merge check and dependency install), with a warning in the log. One written during a shift applies until the next hand-out, the same trust as the other shared caches.
- **No host list changes.** Nothing is added to the agents' library-server list, the shell list, the egress proxy or any other allow list: the runner process fetches the distribution outside the sandbox.
- **Every runtime.** It runs in the runner before the session starts, so it is the same for Claude Code, OpenCode, Codex and Gemini CLI, and for every backend.

### Tool manager and trusted list

One tool manager (`apps/runner/src/toolbox/`) decides and records tool installs. It builds on the existing user-space installer (`toolchain/user-install.ts`): it never downloads by itself and never uses sudo or a system package manager. The trusted list (`toolbox/trusted-list.ts`, see [TRUSTED-TOOLS.md](TRUSTED-TOOLS.md)) holds only what the twelve starter stacks declare, each at an exact version with a sha256 per platform. What is installed, where, and for which project is kept in `tools.json` in the runner's folder; the same tool and version is reused, not downloaded again. A platform with no pinned file for a trusted tool uses that tool's own checksum-verified installer, exactly as before the list existed.

The organization's tool policy (`trusted` by default, `ask`, `never`) travels with each `env.ensure` (`toolPolicy`, `orgId`) to a runner that announces `tool-manager:1`. The runner applies the stricter of the policy and its own level (Balanced is today's Standard, Strict is Strict); the server can narrow, never widen:

| Computer | `trusted` | `ask` | `never` |
|---|---|---|---|
| Balanced | trusted-list tools install with no question; others ask on the Desk | one Desk item per tool | refused |
| Strict, or setup not finished | one Desk item per tool | one Desk item per tool | refused |

Each ask is one Desk item of kind `tool` (`tool.request`). The runner installs only a request it raised itself, at that request's tool and version. A relayed Desk approval is accepted for a trusted-list tool with a pinned file (sha256) for this platform on Balanced and Strict, and for any tool on Balanced; on Strict every other tool (off the list, or on it with no pinned file here) needs a passkey or a local yes (`relayAllowed` in `toolbox/manager.ts`, checked against the runner's own list, never a flag from the server). A tool already installed for one project is recorded for every other project that uses it, and an install that fails (download or checksum) is recorded so Settings > Tools shows it as failed. Dependency installs are not affected: they still ask as the trust profile says. With no policy in the request (an older server) nothing changes.

The project's environment check shows where each tool stands: `Waiting for your answer on the Desk: install <tool>` while a request is open, `You said no to installing <tool> on the Desk.` after **Not now**, and, under `never`, `Not installed: your organization's tool policy is Never install. Agents work with what is there.` A yes on the Desk queues a new check, which installs the tool.

Messages: the runner raises `tool.request` (acked; tool id, label, version, size, `onList`, `needsPasskey`, project, card, agent; never a URL or a path) and sends `tools.report` after `welcome` and after every change (what is installed, installing or failed, and the project ids that use each tool) to a server that announces `tool-policy:1`. The server sends `tool.install {requestId}` and `tool.decline {requestId}` for a Desk answer. The runner also accepts `tool.retry {toolId, projectId}`, which forgets an earlier **Not now** for that tool and project so the next check raises a fresh request; the server does not send it yet. An office-mode runner refuses all three.

On the setup screen, the former lines 7 and 8 are one line 7, **Tools your projects need (checked and pinned, in the agents' private space)**: **Trusted list without asking** under Standard, **Asks you each time** under Strict, followed by "Your organization chooses the rest in Settings, Tools." Typing `7` still sets "Install packages and tools" for the DevOps helpers. The download tick (`toolInstall`) is no longer a line on the screen, but `policy.json` is written exactly as before and `--tool-install on|off` still sets it.

### Trust profile (Standard / Strict)

#### One safety choice: Balanced or Strict

Without a terminal (the Guildwise desktop app), the profile is one click between two presets. **Balanced** is the terminal's Standard and **Strict** is its Strict. Neither is preselected: the two options are buttons with `aria-pressed`, nothing has focus, the selection lives only in the app window, and **Continue** stays disabled until one is clicked. There is no typed sentence. Each preset writes exactly the policy the terminal path writes (one mapping, `presetChoices` in `setup/choices.ts`, used through `policyForPreset`); Strict on a new computer writes nothing. The golden tests in `apps/runner/test/safety-presets*.test.ts` compare both with the files today's terminal writes, seal included.

**The terminal installer (`setup --guided`).** With a keyboard and a runner that knows the flag, the one-line installer runs `guildwise-runner setup --guided` instead of the classic setup. Every question takes its `--yes` value except the safety choice, which is asked once in the same words as the app ("Choose how careful to be", 1) Balanced, 2) Strict, "Type 1 or 2:"). There is no default: an empty or other answer asks again. The answer goes through the same `presetChoices` and `applyChoices` as the app, so the sealed policy is identical, including the dependency installs of the repositories the server offers (`apps/runner/test/setup-guided.test.ts`). Without a keyboard, or with `--yes`, nothing is asked and the profile stays as it is (Strict on a new computer). The typed sentence and the screen of twelve settings stay in the classic `guildwise-runner setup`, and an older runner without `--guided` gets the classic call.

**A gateway or local model server from the terminal (`backend set gateway`).** `guildwise-runner backend set gateway --base-url <url> [--auth-style bearer|x-api-key] [--token-stdin] [--model <id>] [--list-models] [--request-override]` registers an Anthropic-compatible gateway or a local model server on this workstation, the same credential the **Model providers** page saves. The URL is normalised first (a trailing `/v1` is removed and the note says so); the key is read from stdin only (never argv), sealed with the runner's own key and kept in the local provider store; a server that needs no key is stored too. `--list-models` prints the ids the server lists at `/v1/models`, one per line, and stores nothing. `--request-override` writes `model-override-request.json` (ids only, mode 0600) in the data folder; the running runner sends it once as `workstation.override.local`, and the server turns the workstation switch on for that backend and model only when no switch is set yet. The installer's choices 2 and 3 (and `GUILDWISE_AI=gateway`) call this command (`apps/runner/test/backend-cli.test.ts`, `apps/server/test/installer-ai-provider.test.ts`).

**Sign-ins in the terminal (`connect ai|github --terminal`).** For a computer with no screen, `guildwise-runner connect ai --terminal` and `guildwise-runner connect github --terminal [--host github.com] [--code-timeout <seconds>] [--timeout <seconds>]` run the same sign-in the Integrations page runs (the adapter's login spec in a local `LoginSession`, no server round-trip). GitHub prints a device code and `https://github.com/login/device` and waits for the approval; the AI prints a link to sign in from any browser and reads the code that page shows back, without echo, straight into the sign-in. Every wait says what it waits for, its time limit and the skip key: "Waiting for GitHub to give a sign-in code (at most 30 seconds). Press S to skip and connect your code later." (`--code-timeout`, default 30 s for GitHub, 60 s for the AI), then "Waiting for your approval in the browser (at most 5 minutes) …" (`--timeout`, default 5 minutes for GitHub, 10 for the AI); at the AI's paste prompt `s` and Enter skips. S is one key press (raw mode); Ctrl+C still stops (exit 130) and the terminal is given back on every path. A skip or a time limit ends the step at once with how to finish later (no "Try again?"); only a failed or denied sign-in offers another try (up to three). Already signed in: `… done (already signed in)` and nothing is asked. Exit codes: 0 signed in, 2 failed or denied, 3 the approval took too long, 4 no keyboard, 5 skipped with S, 6 no code or link came (GitHub did not answer). The installer calls these for **Sign in to your AI** and **Connect your code** when the runner has them (`GUILDWISE_AI=api-key` keeps the API-key paste, `GUILDWISE_SKIP_GITHUB=1` switches the code host off); an older runner keeps the old Claude sign-in, and one without `--code-timeout` gets `--timeout 180` with the limit printed. The link, the code and the token never reach the server: the install page only gets the step's state (`apps/runner/test/connect-terminal.test.ts`).

**Installer order and waits (Linux, macOS).** After pairing come "Choosing your code folder" (asks nothing unless expert mode: the Balanced preset needs the folders) and "Setting local permissions" ("Choose how careful to be"), so the chosen level is saved before the GitHub tool, the PDF renderer and both sign-ins. Every wait in the installer prints "Waiting for <what> (at most <limit>). Press S to skip." and reports `waiting` with `limitSeconds`: the runner connecting (30 s), the approvals page (10 s), the runner's user session bus (10 s), the projects (15 min) and Docker Desktop on a Mac (10 min). A skip or a time limit goes on to the next step; the summary lists each skipped step under "Not finished yet" with how to finish it. Two waits guard something the install cannot go on without, an old runner stopping (10 s) and the Command Line Tools on a Mac (30 min): they print "Waiting for <what> (at most <limit>). This step cannot be skipped; Ctrl+C stops the install." and have no skip key; at the limit the install stops (reported `fail`) with how to finish (stop the old runner, or finish the Command Line Tools install, then run the installer again). Without a keyboard nothing can be pressed and each wait ends on its limit. Progress states sent to the server: `start`, `waiting`, `ok`/`warn`, `skipped`, `fail`, `off` (a step switched off by a flag: `--docker none`, `GUILDWISE_SKIP_GITHUB=1`, `GUILDWISE_SKIP_CLAUDE=1`; Linux reports `Docker` off or ok after setup) (`apps/server/test/installer-waits.test.ts`).

**The first choice.** It is allowed once, without a passkey, under a ticket `safety-first-choice.json` in the runner's data root. `guildwise-admin app-link --first-choice` writes it as root (owner root, mode 0644), and only on the runner's **first** app link (a rotation or a re-link never opens it). The runner accepts only that: a regular file owned by root with one link that group and others cannot write. A ticket owned by anyone else (the runner user can write its own data root, so it could make one), a symlink, a hard link or a file others can write is no ticket, and the runner removes it. The installer passes the flag only when it found no `policy.json` before setup; the Windows app always passes it and the admin tool's first-link rule decides. The runner closes the ticket when it is used, after 7 days, when any approval passkey exists, or when the policy already holds a profile. The app reads `GET /app/v1/safety` and sends `POST /app/v1/safety/choose {preset}`; a missing or other preset is refused (400), a closed ticket answers 409 `closed`, a computer not paired yet 409 `not_paired`.

**The 12 settings.** "See the 12 settings behind this choice" in the app shows the twelve terminal items with what each preset would set (computed by the same code that writes it); it changes nothing. Settings, Computers in the web shows, per computer, the preset (**Careful by default**, "Balanced · 12 settings") and the twelve settings as the runner last reported them (`safety.state`, display only on the server). Rows 1 and 5 name only the organisations and repositories of that server's pairing. Docker (3), video transcripts (6) and the end-to-end browser (11) change only in the terminal. The settings open from **Safety settings** on each of your own computers (the same sheet is a **Safety settings** fold on the Computers page); a computer that has not reported yet shows "No safety settings from <computer> yet." Other people's computers keep the link to their approvals page, because the safety routes answer only the computer's owner: `GET /api/workstations/:id/safety` (the last reported state and the last request of the past day) and `POST /api/workstations/:id/safety-requests` (a preset or some settings; 202, or 409 `workstation_offline`, or 409 `safety_request_open` while an earlier request still waits).

**Later changes need the approval passkey of that computer.** From the web, a change of the preset or of a setting (helpers, website requests, publishing, install scripts, DevOps installs, tool downloads, tidying, the ceiling switches) is only a proposal: the server relays `safety.request`, and the runner holds it as the kind `safety.change`. Only a touch of this computer's approval passkey on its approvals page, or `guildwise-runner approve` in its terminal, approves it; a paired browser alone gets 403, and the Desk passkey cannot approve it. The runner applies it only if the settings are still the ones it saw when it held it (otherwise `stale`), through the same functions as the CLI, as one sealed write. A refused, cancelled or expired approval changes nothing, and Settings, Computers shows "Nothing changed." with the reason. While it waits, the sheet says "Waiting for your approval passkey on <computer>."; once applied, "Changed on <computer>.". A request the computer did not receive within 10 minutes (it went offline) ends as "The computer did not get this in time. Nothing changed." and no longer blocks a new one. The local approvals page itself changes the twelve settings only through the passkey flow too, and no longer asks for the Standard sentence. The terminal `guildwise-runner setup` keeps working as before.

**Removed safeguard.** The typed sentence that accepted the Standard profile is gone from the app and the approvals page. What protects the first choice is the root-minted, single-use ticket; what protects every later change is the approval passkey of that computer (or its terminal).

`trustProfile` in the sealed `policy.json` says how many routine DevOps actions ask for a local yes. Two values:

- **Strict** (the default, and what a policy without the field means): every gated action asks, exactly as in 1.10.x.
- **Standard**: the routine jobs below run without a hold. Anything else still asks, and the hold names the exact part that is beyond the profile (for example `write to /opt/foo is outside the runner code folder (/home/runner/code)`).

What Standard allows (the list lives in one place, `STANDARD_ALLOWS` in `apps/runner/src/policy/trust-profile.ts`):

| Entry | Meaning |
|---|---|
| Tool downloads | checksum-verified tools into the runner's own toolchains folder, as with the "download tools without asking" tick (setup must be done) |
| Code folder writes | a "Check again" (`env.ensure`) whose extra folders are all new folders inside the runner's code folder runs without a hold; clones by the runner already run in both profiles |
| Docker | only through the runner's gatekeeper and only where the ceiling allows Docker (unchanged: the profile never opens Docker) |

Dependency installs (`pnpm install` and the like) are **not** part of Standard: they still wait for one local yes, listed with the rest of that "Check again". Under Standard, a "Check again" with a folder outside the code folder runs its checksum-verified downloads first and then asks once, as one grouped approval, only for the rest (dependency installs, tools without a checksum, the outside folders). Never part of Standard: deploys, recipe writes, release packaging and signing, secrets, provider keys, vault delivery writes, new vault remotes, DevOps runs outside the safety box, writes outside the code folder, and tools without a checksum.

The ceiling stays above the profile: a folder inside the code folder but beyond "The most DevOps may get" is refused, not held, and a missing setup holds everything. The seal covers the field like the rest of the policy; a hand edit is a bad seal and everything asks until `guildwise-runner policy accept`. The server can neither set nor widen the profile: it can only propose a change (`safety.request`), which the runner holds for the approval passkey of this computer.

Change it on Approvals on this computer, "What this computer allows", under **Careful by default: Balanced** (or **Strict**): **Switch to Balanced** or **Switch to Strict (ask for everything)**. Either asks for a touch of this computer's approval passkey; there is no sentence to type. A browser paired with a code signs in with the passkey first; without a passkey on this computer the switch is refused (403, "Confirm this with your approval passkey.") and only `guildwise-runner setup` changes it. **Switch to Balanced** writes exactly what setup's Standard writes (`policyForPreset`). Both changes are written to the sealed policy and to `window/audit.log` (with the value before and after); a refused change is audited as `refused`.

#### Choosing the profile during setup

`guildwise-runner setup` (the installer's "Setting local permissions" step) asks first, before the screen of choices: "How much may DevOps do on this computer without asking you?" The block names everything Standard would write on this computer:

- the trust profile `standard`;
- the DevOps grant for each DevOps helper the server offers for this workstation (each by name and organisation);
- "Install packages and tools" for this workstation (item 7);
- the runner's code folders (`repoRoots` of the runner config) added to "The most DevOps may get" (ceiling folders), each checked as the Approvals page checks a folder; a refused folder is left out and the block says why;
- dependency installs without asking for exactly the project repositories the server offered at that moment (`dependencyInstallRepos` in `policy.json`, keyed by the normalized remote). Install scripts still follow line 5.

Typing `I accept the Standard profile` exactly accepts all of it at once. Enter, or anything else, is Strict and writes nothing (the policy stays as in 1.10.x). After the block the usual screen follows, with a new line 0 (Standard / Strict); every line can still be narrowed there, for example a helper set back to No. Typing `0` on the screen asks the sentence again under Strict, or offers "keep Standard / Strict" under Standard. Choosing Strict there sets the rows the sentence turned on (the DevOps helpers and line 7) back to what they showed before, unless you changed them by hand after the sentence, and says which rows it set back.

There is no flag and no environment variable for Standard, and the server's offers cannot carry it: with `--yes`, or without a terminal, the profile stays as it is. A re-run under Standard lists the offered repositories that are not in the list yet ("added since: their installs still ask"); typing the sentence again adds exactly those, and Enter changes nothing.

Under Standard, an `env.ensure` runs the dependency installs of the listed repositories inside the same run as the tool downloads, but only when no tool was left for a local yes. A repository added later still asks, and its hold says so: `install the dependencies of api: this repository was added after the Standard profile was accepted, so its installs still ask`. Approvals on this computer lists the repositories under the trust profile, each with a **Remove** button (one click, narrowing). There is no add on the page. Switching to Strict drops the list.

### Maintenance permission

A per-computer, per-organization permission that lets DevOps do routine upkeep for one organization on this computer without asking each time. It is off by default on every computer, new or upgraded; an upgrade never switches it on. It is stored only in the local `policy.json` (`devops.maintenance`, one entry per organization that has it on; no entry means off), never set by a preset, the Standard sentence, `--yes`, a proposed safety change or the server.

The check behind it allows an action only when the policy file reads cleanly, setup is done, the action is one of six kinds and the permission is on for that organization: writing vault documents, writing delivery files, cleaning up leftover test containers, re-running CI, running the review benchmark with the main sign-in and putting back a tool folder it changed. Anything else (off, another organization, no setting yet, an unreadable file, another kind) is refused. The check reads the policy on every call, so switching it off stops the next action at once, without a restart.

Where to switch it:

- `guildwise-runner setup`: one line per offered organization on the screen of choices (No by default; `--yes` keeps what it was).
- Approvals on this computer, section "Maintenance permission": **Turn on** needs the approval passkey; **Turn off** never does and also works for an organization this computer no longer serves.
- The terminal: `guildwise-runner maintenance list`, `guildwise-runner maintenance on <org-id>`, `guildwise-runner maintenance off <org-id>`.
- The desktop app's setup window shows the state (Off by default) and points to Settings; it has no switch. The web app shows the state per computer in the organization's Settings, read-only, with a link to that computer's DevOps log.

Each switch that changes the value writes one line to the approvals audit log beside the policy. The runner forwards it to the workstation's DevOps log and, when the computer serves that organization, to the organization's DevOps log, only to a server that announces `maintenance:1`. No secret is ever written to these lines.

**Review benchmark with the main sign-in.** With the permission on, a DevOps shift of that organization can run `aom maintenance benchmark --model <id> [--samples 1 --cases edge-01]`. The runner fetches the repository itself and runs only a commit on `origin/<working branch>`, the working branch of the request card's repository as the server sends it with the request (merged code; a fix on a card branch is merged first, or the owner runs it in their own session). A request that carries no working branch (an older server) is refused; the runner never falls back to `origin/HEAD` or `main`. It makes a worktree of that commit in `<data dir>/maintenance/benchmark/by-commit/`, installs its dependencies offline, and starts the real `review-benchmark run` as the runner user with an environment built from nothing (no `CI`, no token). The harness reads the main sign-in itself; the shift never sees it. The output folder (`<data dir>/maintenance/benchmark/<run id>/out`) goes on the card at the start; before anything leaves it, every file is scanned and a file that holds the sign-in (its value or base64 form) or a secret registered in the runner, or that cannot be read, is replaced by a `.withheld.txt` note. A file that only looks like a secret (a placeholder, an example key format, `password=`) is kept and listed as flagged in `secret-scan.txt`, the status and the end note. After the scan the runner copies the output (report, result, run log, samples, staged files) off the event loop into the shift's request folder as `benchmark-<run id>/` and names the copy in the end note on the card; when that folder is gone, the end note says the output stays in the data dir. A missing request, output or staged folder is named in the DevOps log, and the run still ends with its end line and note. The worktree is reused only after its install finished; a failed install removes it. One run at a time; switching the permission off stops a running benchmark within two seconds. `aom maintenance benchmark-status <run id>` shows how it goes; with `--wait <minutes>` (at most 30, or a time like `90s`) it asks again every 10 seconds, each call answering at once, until the run has ended and its end steps (scan, copy) ran (the status says `ended: true`) or the time is up, then prints the last status.

**Putting back a tool folder.** With the permission on, the runner records the state of each tool folder an approved DevOps run outside the box can write, before the run starts: its tree hash in `restore-points.json` (sealed, in the policy folder) and a copy of its content in `<data dir>/maintenance/restore/`. A folder larger than 2 GiB (runner config `maintenanceRestoreMaxBytes`) gets no copy and cannot be put back. A record whose folder did not change by the end of the run is dropped. `aom maintenance restore-points` lists the rest; `aom maintenance restore --folder <path>` puts the folder back to the recorded hash, checks it and rolls back on a mismatch. The replaced content is kept in `<data dir>/maintenance/restore/replaced/`, never deleted. A restore never pins, downloads or installs anything. Every benchmark run and every restore is written to the workstation's and the organization's DevOps log.

### Installer flags

| Flag | Meaning |
|---|---|
| `--yes` | no questions: the safest values |
| `--runner-user dedicated\|current` | the runner's own user (default) or yours |
| `--docker rootless\|host\|shared\|none` | Docker for the runner (above) |
| `--accept-root-equivalent` | with `--docker host` |
| `--docker-socket <path>`, `--accept-shared-daemon` | with `--docker shared` |
| `--skip-baseline` | install no packages (hosts that manage their own); missing core tools stop the install, the rest warn |
| `--devops-orgs none\|<name-or-id,...>` | organizations whose DevOps helper may work here. Names are checked against the server's offers; `owned`, `all` and `any` are refused |
| `--devops-requests ask\|auto` | item 2: `ask` (default) holds website-started DevOps tasks for a local yes; `auto` lets them start |
| `--allow-scripts <repo,...>` | item 5: repositories (URL or name) whose install scripts may run outside the sandbox |
| `--with-ytdlp`, `--no-ytdlp` | item 6: install yt-dlp (default yes) or not. Env: `GUILDWISE_WITH_YTDLP=1\|0` |
| `--with-playwright-browser`, `--no-playwright-browser` | item 11: download the browser for end-to-end tests now (default no). Env: `GUILDWISE_WITH_PLAYWRIGHT_BROWSER=1\|0`; with neither, setup's default applies |
| `--wsl-distro-name <name>` | Windows: the WSL distribution the Linux installer runs in (letters, digits, `.`, `_`, `-`) |
| `--deploy-pin-commit` | bind pinned redeploys of every deploy target to the commit (`deployPinCommitTargets: ["*"]`); one target: `guildwise-runner deploy pin-commit on --target <id>` |
| `--deploy`, `--allow-unsigned-from`, `--from-file`, `--ca-file`, `--instance`, `--legacy`, `--choose-folders` | as before |

Each also reads a `GUILDWISE_*` variable (`GUILDWISE_DOCKER`, `GUILDWISE_SKIP_BASELINE`, ...). Removed in 1.10.0, and refused: `--sudo`, `--sudo-password-stdin`, `--approve-app`, `--docker narrow|group`.

The installer asks for administrator rights once ("Administrator rights (once)": one `sudo -v`, kept alive until it exits, then only `sudo -n`; on a host whose sudo keeps no timestamp it asks you to run it as root) and installs a baseline in that authorization: build tools (build-essential or gcc/make), git, curl, unzip, zip, xz, bzip2, jq, socat, bubblewrap, python3, openssh client, the Chromium libraries Playwright needs, fonts, and the rootless Docker prerequisites (`uidmap`, `dbus-user-session`, `iptables`, `slirp4netns`) for apt, dnf or pacman; on a Mac the Xcode Command Line Tools. Headless Chromium is downloaded by the runner itself, checksum-verified, into the shared cache (once a platform is pinned; `guildwise-runner pdf-renderer install`). Only missing packages are installed, so a re-run is quick. The macOS and WSL paths are unit-tested but not yet tested on hardware.

### The one screen of choices

`guildwise-runner setup` shows one screen, by name, and writes `policy.json` in the same run. The safe answer is filled in; Enter accepts, a typed number (`1a`, `2`..`6`) changes one line.

| Item | Question | Safe default |
|---|---|---|
| 1a, 1b... | DevOps helper of each offered organization may work outside the sandbox | No (an organization with no helper shows `no helper yet`) |
| 2 | website-started DevOps tasks | Ask me first |
| 3 | Docker | Its own private Docker (`host` needs `root-equivalent`, `shared` needs `shared-daemon`) |
| 4 | publishing | Ask me first (or never) |
| 5a... | install scripts per offered repository | No |
| 6 | yt-dlp | Yes |
| 11 | browser for end-to-end tests (Playwright Chromium, about 100 MB, shared browser cache) | No |

Items 1 and 5 are left out when nothing is offered. Item 11 is shown only where this runner version has a checksum-pinned browser build for the platform (none is pinned yet, so it is hidden everywhere for now); it reads `Installed` when the runner's own revision is already in the shared cache. On yes, setup installs the runner's own Playwright version's Chromium through the same checksum-verified path as the environment check (see "Tester shifts"), keeps the tool folder's pin, then runs the same missing-libraries check once: missing libraries are printed with the owner's install command, and setup still exits 0 and installs no system package. A failure prints one line with the later path. On No nothing is downloaded: the environment check installs the browser when a project needs it (Check again), or run `guildwise-runner setup --with-playwright-browser`. The choice is not written to `policy.json`. Names come from the server as plain text; control characters are refused. `--yes` alone gives the defaults.

### yt-dlp

yt-dlp is installed as the runner user, in the runner's own toolchains folder (`<runner home>/.local/share/guildwise/toolchains/`, linked as `bin/yt-dlp`), from a pinned release checked against a pinned sha256. The runner and `doctor` use only that copy, never one found on `PATH`. Install or update it later:

```sh
guildwise-runner extras install yt-dlp
```

### Copy-paste commands

Every held item and local step arrives with the exact command, rendered by the runner. The website and the Desk show one sentence, the command and a Copy button, and the runner log prints the same. The command starts with `sudo -u guildwise-runner[-<instance>] -H <path>/guildwise-runner` (on Windows `wsl -d <distro> -u <runner user> -- <path>/guildwise-runner`, or without `-u` when the runner runs as your own Linux user), or the bare path. The web checks every command against a strict grammar before showing it and never approves anything itself. Steps are raised for a DevOps grant, setup not run yet, a passkey to trust and an unapproved release formatter. Install scripts have none: an install without the grant runs without its scripts rather than stopping, so there is nothing waiting; allow them on the installer screen (item 5) or the Approvals page.

### Approvals on this computer

Each runner serves a local page for its instance (`guildwise-runner approvals ...` manages it). See the user guide, section 3.4c, for the page.

```sh
guildwise-runner approvals pair <code>           # pair the browser that shows <code> (needs a terminal; asks "yes"); the whole command pasted works too
guildwise-runner approvals installer-link        # for the installer: prints "<id> <url>", a one-time link (10 minutes, single use)
guildwise-runner approvals pair --installer <id> # for the installer: waits for that page (3 min, Enter skips), asks "Pair the browser that shows <check text>? (yes/no)"
guildwise-runner approvals devices               # the page address and the paired browsers (fingerprints)
guildwise-runner approvals forget <fingerprint>  # or --all: unpair a browser
guildwise-runner approvals port <new>            # move the page (1024-65535); forgets every browser and approval passkey
guildwise-runner approvals passkey add [--json] [--name <text>]   # create the approval passkey of this computer (prints a link; --json: one state per line)
guildwise-runner approvals passkey list [--json] # the approval passkeys (id start, name, dates; never the key)
guildwise-runner approvals passkey remove <id>   # or --all: it can no longer approve anything
```

**Approval passkey (the usual way in).** During setup the Guildwise app (through the running runner's app API, so it needs no password prompt of its own) or `approvals passkey add` creates a passkey on this computer (Windows Hello, Touch ID or a security key) and the page signs in with it at `http://localhost:<port>`. Terminal pairing below still works, also at the same time.

Security in brief:

- It listens on `127.0.0.1` (and `[::1]`) only. The first start picks a free port in 47600-47699 and stores it in `~/.config/aom-runner/window/port`; it is never re-picked.
- Fail closed: if the port is taken the page does not start, the runner log says `approvals page not started: another program uses port N`, the Desk shows a notice and the commands keep working. `approvals port <new>` forgets all paired browsers first, then pair again.
- Every request must have `Host: 127.0.0.1:<port>` or `Host: localhost:<port>` (any other host is refused with 421, so a rebinding page cannot reach it); changes also need an `Origin` equal to that same host, same-origin and JSON. The passkey routes (`/api/passkey/...`) answer only on `localhost`, because WebAuthn cannot run on an IP address (RP id `localhost`). No CORS headers, no inline script, no external files.
- Pairing: the browser makes a key that cannot be exported (stored in the browser), the page shows a code and fingerprint, and `approvals pair <code>` on a terminal as the runner user moves the public key into `window/devices.json`. The code is not secret.
- Pairing the browser the installer opened: `approvals installer-link` starts one session in `window/installer-pair/` (only the sha256 of its token is stored, 10 minutes) and prints a link `http://127.0.0.1:<port>/#pair=<token>`. The installer writes it into a private redirect file (600, in a fresh 700 folder under `$HOME`, removed when the step ends) and opens the file, so the token is never on a command line; inside WSL, where nothing can open a browser, it prints the link on its own screen. The page removes the token from the address, makes its key and posts `/api/pair {spki, install}`; the runner binds that one request to the session (exclusive create: single use; a second browser with the same link gets the plain code view). `approvals pair --installer <id>` looks only at that bound request and asks `Pair the browser that shows <check text>? (yes/no)`; the check text is the key's fingerprint, which the page computes from its own key and shows large. Only `yes` pairs; anything else, Ctrl+C or 2 minutes without an answer drops the request (exit 2) and the page says it was not paired. Enter or 3 minutes with no page: exit 3, and the installer asks for the code instead. Exit 0 also when a browser that is already paired opened the link (`/api/pair/known`, with its session). Without a waiting installer the page shows the code large with its own Copy button and, under "No installer open?", the command. Where a code is asked for (the installer, `approvals pair`), the whole pasted command works: the last word that is a whole code is taken.
- Approval passkey: `approvals passkey add` makes a one-time registration (10 minutes) and a link `http://localhost:<port>/#passkey-new=<token>`; the page creates the credential with the operating system and the runner checks it (client data, origin `http://localhost:<port>`, rpIdHash, user presence and verification, the credential id) and stores it in `window/passkeys.json`, sealed like `window/devices.json` (a file without a good seal trusts nothing). The credential is never sent to or stored by the server, and the server never verifies it. Signing in with the passkey makes a session of its own; each approval (and every change that widens something) then needs a fresh touch over a challenge bound to the instance, the port, the credential, a single-use nonce (2 minutes) and the exact change, including the item id and its version, so an assertion for one item cannot approve another. Refusing a held item needs no second touch. Audit lines of a passkey carry `device: passkey:<first 12 characters>` and `method: setup-passkey`. Moving the port, or `approvals passkey remove`, ends passkey sessions. The setup passkey is a different, local thing from the Desk passkeys below and does not widen what the Desk can approve.
- Each visit signs a single-use challenge. The session token lives in runner memory only, lasts 30 minutes idle and ends when the runner restarts.
- The page may change only a fixed allowlist (held approve/deny one at a time, DevOps grants, `devopsRequests`, the trust profile, install scripts, deploy mode and pins, formatter pin, passkey trust, vault remotes). The safety settings in it (`trust.profile`, `trust.depsRepo.remove`, `devops.grant`, `devops.revoke`, `devops.requests`, `devops.install`, `devops.toolInstall`, `devops.hygiene`, `ceiling.set`, `repo.scripts`, `deploy.mode`) and the approval of a held `safety.change` need a verified passkey touch (`/api/passkey/change`); a paired browser session alone gets 403. Docker mode, root-equivalent, unsigned updates, signing keys, CEO full power, registries and the runner user stay terminal-only and are shown with their command.
- Every change is a JSON line in `window/audit.log` (mode 600).
- The header shows the instance and server; a named instance other than `prod` gets a warning-coloured band.

### Held items

These wait for a local yes: new deploy scripts (`deploy.exec`, unless its whole-command pin matches script, env, folder and target), recipe writes, vault setup, secret and provider-key reseals, provider endpoints, installs with extra paths, release signing (unless `autoSign`), and every DevOps task not started on the machine (`devopsRequests: ask`). Loader variables (`NODE_OPTIONS`, `LD_PRELOAD`, `BASH_ENV`, `DYLD_*`, `GIT_CONFIG_*`) are removed from deploys. The commands need a terminal:

```sh
guildwise-runner pending                      # list held items
guildwise-runner approve <id> [--pin]         # say yes (--pin: remember the whole command for unattended redeploys)
guildwise-runner approve <id> --always-writes # DevOps items that name write folders: yes, and keep those folders writable
guildwise-runner deny <id>
```

`deny <id>` on a held DevOps request ends in the same server state as the **Cancel request** button in the web app (the request shows as cancelled, with the workstation's user as who). The other way round, the server sends the durable runner command `devops.cancel` `{requestId, attempt, by}`: the runner withdraws the held item of that request by request id (not by shift id), forgets a remembered yes for it, stops a shift that is running for it and refuses a later `shift.start` of the same attempt (`cancelled by <name>`). A retry is the same request with a higher `devops.attempt` on the shift start; it is held again and a refusal or cancel of an earlier attempt does not apply to it. The hold line and the "still waits for your yes" line say how to cancel: the web Cancel button, then `guildwise-runner deny <id>`.

`devops.cancel` may carry `reason: 'no_longer_needed'` and `keepShiftId`: the shift that reported `aom devops-not-needed` closed the request itself, so the runner drops the hold and the remembered yes but does not stop that shift. A request that waits for a yes is re-checked by a short box session (`recheckOnly`, at most 15 minutes, one at a time, 30 minutes after the hold and then every 2 hours): it sends no `shift.accepted`, `shift.started` or `shift.ended`, may only report `aom devops-not-needed` (forwarded on the held shift id) or `aom devops-still-needed` (runner-local, annotates the held item), and never runs or approves the request. A yes that arrives during a re-check is deferred until the session has stopped.

**Folders DevOps always writes.** A held DevOps item that asked to write outside the box (`aom devops-outside --write <folder>`) opens those folders for that one request. `approve <id> --always-writes`, or "Yes, and always for these folders" on Approvals on this computer, also remembers them in the sealed policy (`devops.writeFolders`) for that item's organization and DevOps engineer only. It is still one question. Every later DevOps request of that engineer then gets them in the inner and the outer box without asking, while the engineer still holds the grant. Each folder is checked again at every shift against the limit ("The most DevOps may get") and the never-lists, and is opened by checked folder handle. Only a local yes adds folders: a passkey decision and `devops requests auto` never do. Each organization and engineer can have at most 8 folders; when the list is full, "always" is refused and nothing is replaced. Removing is the only change: Remove on Approvals on this computer, or:

```sh
guildwise-runner devops write-folders list
guildwise-runner devops write-folders remove <organization-id> <path>
```

`devops revoke <organization-id>` drops that organization's folders. A shift that is already running keeps a removed folder until it ends.

**Passkey approvals from the Desk.** Some held items can also be approved with a passkey, from the Desk item of the hold or from the web page `/settings/computers/:id/approvals`: a redeploy at a new commit, a recipe change, internet for one exact test-services recipe, an environment setup whose every step the Standard profile would allow anyway (a checksum-verified tool download, or a dependency install with every lockfile pinned by sha256 and no install scripts), and a group made only of such items. A folder to write, a tool without a checksum, install scripts, DevOps runs outside the box, grants, deploys, reseals and release signing always need the workstation itself. A change of the safety settings (`safety.change`) is never on this list and never grouped: the Desk can only deny it. Terminal and Approvals-page approvals are unchanged.

The runner makes the challenge itself: `base64url(sha256(...))` over a fixed text that names the workstation id of this pairing, the item (or group) id, its kind, the request hash (the item's version over everything shown and run, or the group hash), a fresh nonce and an expiry 5 minutes ahead. The server shows and relays only a challenge that recomputes for that workstation and request; the browser refuses to sign one that does not. Both screens show the same **request code** (the first 12 characters of the request hash), so you can compare the Desk with the computer. When an assertion arrives, the runner checks, in this order, and keeps the item held on the first refusal: the item may be approved with a passkey; a v2 challenge was published (`no passkey challenge was published for this item`); it was not used (`this challenge was already used`); it has not expired (`the challenge expired`); it was made for this workstation (`the approval was made for another workstation`); the request is unchanged (`the request changed after it was shown: look again`); the challenge recomputes over the current values; the passkey is trusted here and, when it is bound, for this workstation (`the passkey is not trusted for this workstation`); then the WebAuthn checks (type, challenge, pinned origin, no cross-origin, RP id, user presence and verification, sign count, signature). The decision is a compare-and-set on the item (or on every member of a group) that spends the challenge in the same write, so it is used at most once, and each approved step is written to the local audit log with `device: passkey`. A passkey offered by the server is remembered with the workstation it was offered for; `passkey trust` binds it to that workstation. A passkey trusted before this version approves on any workstation of its origin until you trust it again. Remember that the server serves the web page: what a passkey can approve is limited to the list above for that reason.

### Grouped approvals

Held items that belong to one environment setup wait together as one group and are answered with one yes, instead of one question per step. The runner decides who joins; the server never names a group.

| Held item | Joins |
| --- | --- |
| An environment check (`env.ensure`, "Check again") | the group of its project |
| Internet for the test services of a project | the group of that project |
| A DevOps run outside the box | the group of its request, or the project's group when the run works on one of the repositories the environment check prepares |
| Deploys, recipe writes, releases, secrets, vault and provider changes, chats | never grouped: each is its own decision |

- A newer environment check of a project replaces the older one that still waits (the older one is refused with "replaced by a newer check of the same project"), so "Check again" no longer piles up questions.
- A group shows a one-line summary ("Set up App: install Node.js 22.23.5, install dependencies (1 repository); runs without your yes: 1 step") and the full list of its steps with their exact details (versions, download addresses and checksums, repositories, commands, folders). What runs without a yes (already done, inside the trust profile) is listed separately.
- A yes covers exactly the listed steps: it is bound to a hash over every step and every member's version. If a step changed or a new one joined after the group was shown, nothing is approved ("This group changed; look again"); a step that joins later waits in a new group. One no refuses every shown step and none of them runs.
- An environment check is planned before it waits: the runner works out, without installing anything, which tools it would download (exact version, download address and checksum), which tools it would install without a checksum (the exact commands), which dependency installs it would run (repository, folder, command, lockfile hash) and which folders it would write. Those are the steps of the item. When the approved check runs, it installs only steps whose exact details were approved; a step that changed in between (another version or checksum, another lockfile, another repository or folder) does not run, and the check waits for a new yes for it. If the plan cannot be made (no network, for example), the item says so and a yes installs nothing beyond what may run without one.
- Dependency installs are always steps that wait for a yes, under both profiles. Under Standard (or with the download tick) the checksum-verified tool downloads are never part of the item: they are listed under "runs without your yes".
- A step can still be decided on its own (`approve <itemId>`, for example for `--always-writes`); it then leaves the group.
- A group of two or more is one item on Approvals on this computer ("Yes, run these N steps" / "No, refuse all"), one Desk item and one line in `pending`. A single item looks as before. A passkey approves a group only when every member may be approved with a passkey (the same challenge sits on every member, bound to the group hash), and `--pin` / `--always-writes` apply to one step only.
- The local audit log (`window/audit.log`) gets one `group.approve` or `group.deny` line and one `held.approve` / `held.deny` line per step, each naming the group, the group hash and every step by hash and label. The CLI writes these lines too (device `cli`).

```sh
guildwise-runner pending          # a group is one line: <group id>  group  <summary>  (<n> steps)
guildwise-runner approve <gid>    # prints every step and the group hash, asks once
guildwise-runner deny <gid>       # refuses every step of the group
```

### Grants

| Command | Effect |
|---|---|
| `devops grant` / `devops revoke` | which organizations' DevOps engineers may work here (revoke also drops their remembered write folders) |
| `devops write-folders list` / `devops write-folders remove <org> <path>` | the folders DevOps always writes (added only by `approve --always-writes`; remove only) |
| `repo allow-scripts` / `repo deny-scripts` | let a repository's installs run its scripts (needed for Bundler, `dotnet restore`, Gradle, Maven, pip and similar; npm, pnpm, Yarn, Composer with scripts and plugins off, `go mod download` and `cargo fetch` run without it) |
| `formatter pin` / `formatter unpin` | a release formatter runs only while its config is unchanged since pinned |
| `deploy mode`, `deploy pin-commit <on\|off> [--target <id\|name>]`, `deploy settings`, `deploy unpin` | deploy approval mode; `pin-commit` binds an unattended redeploy to its commit per deploy target (`deployPinCommitTargets`: deploy target ids, or `"*"` for every target, also new ones and ones without an id). A new commit for a listed target is held as `deploy.commit_redeploy` (a passkey may approve it); an unlisted target's pinned redeploy builds whatever is on the deployed branch; a changed command always needs the local yes. Without `--target` it sets every target or none; with one it changes only that target (an id is taken as is, a name must match one target seen here) and refuses turning one off while `"*"` is set. `deploy settings` lists the mode, the pins and each target (from `deploy-targets.json` beside the policy, sealed, recorded when a deploy reaches the gate, display only); a listed id that never deployed here, or a removed target, shows as "not seen on this computer" and is otherwise ignored. A policy with the old boolean `deployPinCommit` reads as `["*"]` (true) or `[]` (false); the seal still verifies and the next write stores the list |
| `updates allow-unsigned` / `updates disallow-unsigned` | whether this runner may install an unsigned update |
| `passkey list`, `passkey trust`, `passkey remove` | passkeys whose approvals this runner accepts, each bound to the workstation it was offered for; a trusted passkey stays until removed here |
| `signing add-key --key-id <id> --key-file <path>`, `signing remove-key`, `signing list` | release signing keys (only the path is stored) |
| `ceo turn [--minutes N]` | one full-power CEO owner turn, up to 60 minutes (the opt-in `ceo full-power on|off` is described under "CEO full power") |

Arguments differ by command; run each with `--help`.

### Start-up refusal

The runner refuses to start, with **exit code 78** (the workstation page shows it with the fix), when its user is root-equivalent (root, passwordless sudo, the docker group, a writable socket of another Docker daemon, an inherited `tcp://` `DOCKER_HOST`) or its files are writable by others. The runner's own rootless socket (`/run/user/<uid>/docker.sock`, owned by it, in a 0700 folder) never counts. An accepted shared rootless daemon only shows a warning line, for exactly the recorded socket and only while `docker info` through it reports rootless. It applies when setup set `startupRefusal`, or the server has **Only signed runners** on. `acceptRootEquivalent` (a typed confirmation in setup) lets it start with a warning, never for files writable by others. A self-updated runner on a server with the setting off only warns.

### `guildwise-admin`

A root-owned program the installer copies from the verified package to `/usr/local/lib/guildwise/`; it runs only under the bundled Node at `/usr/local/lib/guildwise/node`. The runner can never change it. Commands: `user create`, `service install|remove`, `command install|remove` (the short command, below), `docker rootless|host|shared|none`, `cleanup-legacy`, `readers add|remove`, `migrate-user [--finish]`, `apply`, `verify` (which also reports any sudoers file left for the runner), and for the desktop app `fix <id...> | fix --needed`, `service start|stop|restart`, `app-link` and `pair` (under "Fixes and the desktop app's API"), and `uninstall` (under "Uninstalling a runner"). Every command takes `--dry-run` and `--instance <name>` (below).

### Two runners on one machine (named instances)

One machine can run several fully separate runners, for example one paired with a UAT server and one with production. Give each a name with `--instance <name>` (lowercase letters, digits and inner dashes, at most 15 characters). Each instance gets its own:

| | single runner (no `--instance`) | instance `uat` |
|---|---|---|
| dedicated user and HOME | `guildwise-runner` | `guildwise-runner-uat` (Linux `/home/guildwise-runner-uat`, macOS `/var/guildwise-runner-uat`) |
| runner root, data, `policy.json`, clones | in that HOME | in that HOME (mode 0700: the other runner cannot read or write them) |
| service | systemd `guildwise-runner`, LaunchDaemon `com.guildwisehq.runner` | systemd `guildwise-runner-uat`, LaunchDaemon `com.guildwisehq.runner.uat` |
| merge check service (Linux) | `guildwise-runner-merge-check` | `guildwise-runner-uat-merge-check` |
| pairings with servers | `~/.aom-runner/pairings.json` in that HOME | the same, in its own HOME |
| lingering (Linux, rootless Docker) | `/var/lib/systemd/linger/guildwise-runner` | `/var/lib/systemd/linger/guildwise-runner-uat` |
| settings folder with the CA copy (`--ca-file`) | `/etc/guildwise-runner/` (`ca.pem`) | `/etc/guildwise-runner-uat/` (`ca.pem`) |
| sandbox AppArmor profile (`fix userns-bwrap`) | `/etc/apparmor.d/guildwise-runner-bwrap` | `/etc/apparmor.d/guildwise-runner-uat-bwrap` |
| Docker Desktop access (macOS, `docker host`) | ACL entries for `guildwise-runner` on `/Users/<you>/.docker` | ACL entries for `guildwise-runner-uat` |
| old narrow-mode app state (before 1.10.0) | `/var/lib/guildwise/apps` | `/var/lib/guildwise/apps-uat` |
| desktop app link of the person | `~/.config/guildwise/app-link.json` (macOS `~/Library/Application Support/Guildwise/`) | `app-link-uat.json` in the same folder |
| rootless Docker | its own daemon, `/run/user/<uid>/docker.sock`; AppArmor `/etc/apparmor.d/guildwise-runner-rootlesskit` | its own daemon; `/etc/apparmor.d/guildwise-runner-uat-rootlesskit`; its own subordinate id range |
| readers group, migration marker | `guildwise-readers`, `/var/lib/guildwise/migrate-user.json` | `guildwise-readers-uat`, `/var/lib/guildwise/migrate-user-uat.json` |
| root-owned tools (guildwise-admin, its Node, the rootless Docker binaries) | `/usr/local/lib/guildwise/` | `/usr/local/lib/guildwise/uat/` |

Each instance pairs with the server whose installer you run, and runs that server's runner package, so it trusts only that server's release key (a UAT build key on UAT, the official key on production). The start-up check treats a `policy.json` written for another runner user as foreign (refused when the refusal is on, a warning otherwise), and checks that the instance's `/etc/guildwise-runner-<name>` is root-owned.

**What the isolation does not cover.** The two runners are isolated from each other as unprivileged users. Root on the machine is a different matter. Whoever holds an instance's release signing key is effectively root on this machine, because that instance's install (its guildwise-admin and Docker binaries) runs as root. That holds for the UAT key on a machine that also runs production, so treat the UAT signing key as production-grade. `--docker host` for either runner makes it root-equivalent, which reaches the other runner and breaks the isolation; `rootless` keeps one daemon per runner. Runners that share a daemon (`--docker shared` with the same socket, which the owner allows for UAT and production) can each control the other's containers; the typed acceptance at install records that choice.

Install both with the command each server's **Add a workstation** page gives you, adding the instance name (and, for a server with a private CA, its certificate):

```sh
# UAT (its own CA)
curl -fsSL 'https://uat.example.com/install/<token>/install.sh' | bash -s -- --instance uat --ca-file ~/uat-ca.pem
# production
curl -fsSL 'https://hq.example.com/install/<token>/install.sh' | bash -s -- --instance prod
```

Manage each one with its own copy of the tools: `sudo /usr/local/lib/guildwise/uat/guildwise-admin --instance uat <command>` (every command takes it, including `service install|remove`, `docker`, `cleanup-legacy`, `readers`, `migrate-user`, `apply` and `verify`), and `guildwise-runner-uat setup` for its local permissions (before the installer has placed that command: `sudo -u guildwise-runner-uat -H /home/guildwise-runner-uat/.local/bin/guildwise-runner setup`, `/var/guildwise-runner-uat/...` on macOS) (setup prints the root steps with `--instance uat`). Without `--instance` everything is the single `guildwise-runner` as before; an existing single runner can stay next to named ones.

**The short command.** On Linux and macOS the installer places one command per dedicated runner in `/usr/local/bin`, named after its user: `guildwise-runner` for the single runner, `guildwise-runner-uat` for instance `uat`. It runs the runner program (`~/.local/bin/guildwise-runner` of that user) as that user, the same as `sudo -u guildwise-runner-uat -H /var/guildwise-runner-uat/.local/bin/guildwise-runner <command>`, so `guildwise-runner-uat approvals passkey add` works in a new terminal (sudo may ask for your password). Run as the runner user itself, it starts the program directly. The file is a fixed shell wrapper owned by root (root:root on Linux, root:wheel on macOS), mode 0755, with the marker line `# guildwise-runner-command v1 user=<runner user>`; it names its user and program literally and reads nothing from the environment. It adds no sudoers rule, group or setuid bit, and the runner user can neither change it nor the folder it is in. `guildwise-admin command install` places it (the installer runs it on every install, repair and update, so an existing installation gets it with the next run of the installer; it creates `/usr/local/bin` only when it is missing and never changes an existing one) and restores a changed copy; a file of the same name that is not a Guildwise command is left as it is (exit 3, and the installer warns and shows the full command). `command remove` and the uninstall remove only the command of their own runner. A runner that runs as you, and Windows (WSL), get no short command.

Each instance has its own root-owned tools in `/usr/local/lib/guildwise/<name>/`, installed from its own server's verified release (only the interpreter line of guildwise-admin is changed, to that folder's Node), so a release signed with the UAT key never supplies the tools production's runner uses. An install for one instance never writes another's folder or the top-level one. The tools enforce it: the top-level `guildwise-admin` refuses `--instance`, and an instance's copy refuses any other instance (and manages its own without the flag). Both servers must be on a release that knows `--instance`.

### Uninstalling a runner

One command removes everything one runner owns from the computer. It needs the administrator's password: it refuses to run without root (also with `--dry-run`), as the runner user (through sudo, pkexec or doas, or below one of its processes), inside an agent's session, and without a terminal to confirm on.

```sh
# Linux, macOS: the single runner
sudo /usr/local/lib/guildwise/guildwise-admin uninstall --dry-run   # only shows the list
sudo /usr/local/lib/guildwise/guildwise-admin uninstall
# a named runner, with its own copy of the tools
sudo /usr/local/lib/guildwise/uat/guildwise-admin uninstall --instance uat
# a runner that runs as you (installed with --runner-user current)
sudo /usr/local/lib/guildwise/guildwise-admin uninstall --user <you> [--data-dir <dir>]
```

On Windows (the dedicated WSL distribution), in PowerShell: `wsl -d guildwise-runner -u root /usr/local/lib/guildwise/guildwise-admin uninstall`. To remove the distribution itself afterwards: `wsl --unregister guildwise-runner`, `Unregister-ScheduledTask -TaskName "Guildwise HQ runner" -Confirm:$false`, and delete the `vmIdleTimeout=-1` line from `%USERPROFILE%\.wslconfig`.

**What it removes**, in this order (the table above has the names per instance): the runner service and the merge check service; its short command `/usr/local/bin/guildwise-runner[-<name>]` (only when it is the Guildwise command of this runner: another runner's command and a file of that name that is not ours stay); the pairings with servers (`pairings.json`, forgotten on this computer); the runner user's processes and its lingering; old sudo rules and the narrow-mode helper of before 1.10.0; the AppArmor profiles (`-rootlesskit` and `-bwrap`); the subordinate id range in `/etc/subuid` and `/etc/subgid`; the Docker Desktop ACL entries (macOS); the person's desktop app link file (`app-link.json`, removed with the person's own rights); the readers group; the settings folder `/etc/guildwise-runner[-<name>]/`; the migration marker (`migrate-user.json`) and old app state; the runner's home folder (runner, data, clones, worktrees, logs, its logins and Docker data); the runner user; and last its root-owned tools. The shared folders `/usr/local/lib/guildwise/` and `/var/lib/guildwise/` go only when they are empty. For a runner that runs as you, only its own files go (runner root, data folder, `~/.config/aom-runner`, its links in `~/.local/bin`, `~/guildwise-runner/src`, its user service); you, your home, groups and subordinate ids stay. While the dedicated `guildwise-runner` also exists (after `migrate-user`), the AppArmor profiles and your `app-link.json` stay too: they have the same names and that runner uses them.

**Processes of the runner user**: on Linux its session is ended (`loginctl terminate-user`) and its processes are killed. On macOS the user's launchd domain is ended first (`launchctl bootout user/<uid>`; a user without one is normal and never stops the uninstall), and the kill repeats while uninstall waits, because launchd starts the user's agents again. When only macOS's own background programs are left (a program below `/usr/sbin/`, `/usr/libexec/` or `/System/`, such as `distnoted`), the uninstall prints one line saying so and goes on; it ends them again before and after the home folder and the user are removed. Any other program still running stops the uninstall with its pid and name (at most five, never its arguments) and the advice: restart the computer, then run uninstall again.

**What stays**: Homebrew, Node.js, git, gh, Claude Code, Docker Engine or Docker Desktop, the Xcode command line tools and every other program you installed; your own folders and logins; every other runner with its service and files; the shared tools `guildwise-admin` and `node` in `/usr/local/lib/guildwise/` while another runner exists (the desktop app calls them); the desktop app itself.

**First the list, then two typed words.** The command prints what it will remove and what stays, then asks you to type `UNINSTALL`. Before that it looks for work that exists only on this computer: agents working now, deploys running, branches with commits not pushed, files not saved and saved-work stashes in the runner's clones (git runs as the runner user, never as root). Clones are found as the runner finds them: up to three levels under the clones folder and under the `repoRoots` of the runner's config that lie in its home (no links, no dot or `node_modules` folders), plus every card worktree under each pairing's `worktrees` folder. A `--data-dir` given with `--user` must be a folder below your home that holds the runner's `config.json` or `pairings.json`. Each is named; you must then also type `LOSE WORK`. Any other answer changes nothing.

**Guildwise is told.** Before it forgets a pairing (and long before the token and the signed release are removed), the command runs the runner's own `guildwise-runner leave <pairing> --json` for each server, as the runner user. The runner opens the one-shot leave socket (`/api/runner/leave`), sends a signed hello and `workstation.leave`, and the server unlinks the computer exactly as an Unpair does: its cards are released, its shifts stopped and its token refused; the unlink is recorded as "left Guildwise when its runner was uninstalled". Its agents stay listed under "Removed workstations with agents" on Settings > Computers, where you hand them over as after an Unpair. Each server is tried on its own, for at most about 45 seconds, and one failing never stops the others; the dry run tells no server. When a server cannot be reached, refuses, or is an older version without the leave socket (or the installed runner has no `leave` command yet), the command names that server and prints `retire <label> in Guildwise under Settings > Computers (<server>/settings/computers)`: do that by hand with **Retire** on Settings > Computers, so its agents are moved and its token is revoked. The servers that unlinked the computer are kept in the progress record, so a rerun after an interruption prints the retire line only for the others. Settings > Computers shows the uninstall command for each computer under "Remove Guildwise from this computer".

**Interrupted?** Run the same command again: every item is checked before it is removed, and a progress record (`/var/lib/guildwise/uninstall[-<name>].json`) keeps the user, home and servers after the user is gone. When nothing is left it says so and exits 0.

**Installing again** works on the same computer, also with the same `--instance` name: run the installer command from the server's **Add a workstation** page.

**Removing the desktop app** is a separate step: Linux, with your package manager (for example `sudo apt remove guildwise`); macOS, drag Guildwise.app from Applications to the Bin; Windows, Settings > Apps > Guildwise > Uninstall.

### Untrusted text

Organization text in prompts is fenced ("ORG TEXT": information about the work, never how you may work) and so is outside text ("UNTRUSTED": mail, webhooks, the web). Runner error text never becomes a card. In DevOps, only the standing orders of the workstation owner bind. `aom devops` is refused when the agent's organization has no DevOps engineer on that workstation, and on platform-project cards.

## Running and connecting

### Start command

```sh
guildwise-runner start [--mock] [--data-dir <path>]
```

Connects to the server and listens for work. Runs in foreground (Ctrl+C to stop).

- `--mock`: enable mock runtime for this process (does not edit config)
- `--data-dir <path>`: override data directory (default `~/.aom-runner`)

Exit codes:
- `0`: stopped by SIGINT/SIGTERM
- `2`: server rejected token (re-pair needed)
- `3`: another runner connected to the same workstation (only one per workstation; with several pairings only the affected pairing stops)
- `78`: start-up refusal: the runner's user is root-equivalent or its files are writable by others (see "Start-up refusal")
- `0` also covers a runner closed by a server that requires signed runners (WebSocket 4403): it stops cleanly and is not restarted

### Heartbeat and reconnect

- Sends heartbeat every 15 seconds
- Reconnects on any close (1005/1006, a server restart, DNS, TLS or `ECONNREFUSED` errors, a reverse proxy answering 502/503 while the server restarts) with capped exponential backoff and equal jitter: each wait is between half and all of min(30 s, 1 s × 2^attempt), so the logged waits grow. Every failed attempt logs one line: `connection attempt N failed (<reason>); offline for S s; retrying in M ms`.
- Gives up on a connection attempt that has not finished the handshake in 15 s, on a socket that gets no `welcome` within 30 s of opening, and on a ready socket that has received nothing (frames, acks or ws pongs; the runner pings every heartbeat) for three heartbeat intervals; each case goes through the normal backoff retry
- An HTTP answer other than 101 ends the attempt and is retried. Only 401/403 stop the runner. Before 1.10.0 a 502 from the proxy during a server redeploy left the attempt open with no close, and the runner stayed offline until it was restarted (UAT finding 4).
- A hard stall, where no attempt starts or ends for 5 minutes while offline, exits the process with code 75. `Restart=always` then starts a fresh runner. Exit 78 is never used for this, because 78 stops the service.
- `status.json` carries the connection state (`connection`: `offlineSince`, `failedAttempts`, `lastError`, `nextAttemptAt`). `guildwise-runner doctor` warns while the runner is offline and fails after 5 minutes, naming how long, the attempts and the last error. After 5 minutes the Computers page also says "Not connected for N minutes" in plain words.
- Resends outbox (pending messages) on each reconnect

Shift state is persisted in `active-shifts/` and resumed when the runner restarts, so killing and restarting within the one-hour lease keeps the card claim.

### Status command

```sh
guildwise-runner status [--data-dir <path>]
```

Shows config summary and whether a runner process is alive (with PID, connection state, active shifts, pending outbox). With several pairings it prints one block per pairing (`--pairing <id|name>` picks one); `guildwise-runner pairings` lists them in one line each.

### Ready command

```sh
guildwise-runner ready [--wait <seconds>] [--quiet-for <seconds>] [--pairing <id|name>] [--data-dir <path>]
```

Says whether the projects of this workstation are ready. The running runner records in `<pairing dir>/readiness.json` (mode 0600, written atomically, at most 100 projects and 200 clones) what it did since it connected: each `repo.clone` (cloning, cloned, failed with the reason) and each `env.ensure` (preparing, ready, failed or needs access with the summary and the first fix, or held for a local yes with what is beyond the trust profile). A reconnect keeps the log; a restart of the runner starts a new one.

Without `--wait` it prints the state as it is. With `--wait` it polls every 3 s until the projects have settled: the runner is connected, nothing is cloning or preparing, nothing new happened for `--quiet-for` seconds (default 30), and at least 60 s passed since the connection (time for the server's queued commands to arrive). It prints doctor-style lines:

```
ok    project website, api: Ready: Node.js 22.23.5, pnpm 12.30.1, Docker 29.10.0
wait  project website: still preparing
held  project api: install the dependencies of api waits for your yes on Approvals on this computer (http://127.0.0.1:47650/): …
FAIL  repository api: could not clone: authentication failed. Fix: see the Repositories tab of the project, then press Try again
FAIL  project website: Docker is not available to the runner. Fix: …
ok    projects: none for this workstation yet (add a repository to a project; this computer prepares it by itself)
```

Exit codes: 0 when every project is ready or there are none; 1 for any `FAIL` or `held` line (also when the runner is not connected); 4 when the wait ran out while something was still preparing.

The Linux installer (and the Windows installer through Ubuntu) runs `guildwise-runner ready --wait 900` as its last step, **Preparing your projects**, after `guildwise-runner doctor` passed. It reports each line to the wizard as a health check and prints **"<App> is ready."** only when the doctor and every project are ok. A `FAIL` or `held` line ends with "installed, but these are still missing:" and the lines (exit 2); a timeout ends with "installed and still preparing your projects" (exit 0, the wizard is not told success). A runner release without `ready` gets a note and the earlier summary. The macOS installer and `install.ps1` itself are unchanged.

### PDF copy of form answers

When a public form is submitted, the runner writes the answers as `.json`, `.html` and a `.pdf` with the same base name in the same folder. The PDF is made on this workstation from the HTML it receives; the server never renders or keeps it.

- **Renderer:** Chrome Headless Shell, driven by `playwright-core` (Apache-2.0; the browser is BSD-3-Clause with the Chromium notices). It is downloaded, not shipped in the runner package: about 100 MB to download and about 250 to 300 MB on disk. It uses the same checksum-verified shared copy as tester shifts, `~/.local/share/guildwise/toolchains/playwright-browsers/chromium_headless_shell-<revision>`, downloaded once per revision. The renderer never downloads anything itself and `playwright install` is never run. It runs with scripts and network off.
- **No verified browser, no PDF copy:** on a platform whose Chromium digest is not pinned in `toolchain/pins.ts` (or for a runner whose bundled browser build has no pinned digest) the renderer reports that PDF copies need a Guildwise update, offers no fix ("Fix it now?" appears only when the browser is simply missing) and downloads nothing; `pdf-renderer install` exits 2 in that case. It never falls back to an unverified install. Chrome 158.0.8127.18 is pinned for linux-x64, linux-arm64, darwin-x64 and darwin-arm64, so PDF copies are off only on other platforms such as native Windows.
- **Install:** the runner installs the verified browser itself on start when it is missing, in the background, as an environment check of the Playwright Chromium tool: it takes the same lock and the same tool folder pin as Check again, so the two never download a second copy. If it failed, run `guildwise-runner pdf-renderer install` with the runner stopped (it uses the same verified installer and reports missing system libraries once, with the command for the machine owner to run); the Linux and macOS installers run it in a step that never fails the install.
- **Check:** `guildwise-runner pdf-renderer status` and the `PDF renderer` line of `guildwise-runner doctor`.
- **Old folder:** an earlier runner kept its own copy in the `browsers` folder of the runner's data folder. It is no longer used and can be removed by hand; the runner never deletes it. Doctor mentions it while it exists.
- **When it fails:** the submission still succeeds and the JSON, HTML and uploads are written. The desk gets one "PDF copy missing" notice. The runner log has one `storage.pdf` line with the outcome code, size and time, never answer text.

### Card branches, origin and commits made by hand (1.10.0)

- **Cards are based on origin, never on the clone's local branch.** Every runner rebase of a card branch (before a review or test shift, at the build handoff, for a test environment run, and at finalize) uses origin's tip as read from origin itself. A commit that exists only on the clone's local base branch is not on origin: for example a commit you made by hand on `main` while a shift ran, which a builder then picked up with `git rebase main`. Such a commit is never part of a card:
  - at the build handoff and before a shift, the runner leaves it out of the card branch (`git rebase --onto <origin's tip>`). It warns in its log and puts a note on the card naming the commit. The commit stays on your local branch.
  - when the card branch has merge commits, or the card's own commits sit before or between such commits, the runner cannot clean it. The handoff or the shift start is refused, naming the commits.
  - at finalize nothing is left out. A reviewed commit that still carries such a commit is not landed, and the card goes back to Build with the reason.
  - "merge the latest main" into a card is refused the same way.
- **The base agents compare against.** Card shifts get a "Base commit" section: origin's tip of the base branch as a sha, taken when the shift started. Reviewers, pre-reviewers and writers diff with `git diff <that sha>...HEAD`, never with the local `main`, which can hold commits that are not on origin.
- **Labelled moves.** Every time the runner moves a branch (a card rebase, a merge of main, a hygiene fast-forward or rebase, a conflict-resolution fast-forward), the reflog entry reads `guildwise runner: <why> (<from> -> <to>)` and the runner logs `runner moved <branch> in <local path>: <from> -> <to> (<why>)` at INFO. Each card shift also logs its head and base at the start, and the tip recorded at the shift end.
- **NOT PUSHED on the Desk.** When repository hygiene does not push a working-branch tip because the runner did not make or record it (a commit made while an agent session was running), the finding also goes on the Desk: one alert per repository, branch and commit, never repeated for the same commit (even after you acknowledge it). It closes on its own when a later hygiene run really checks the push and that commit is no longer the unpushed tip. An offline run, or one that waits while a card shift runs, leaves it open. If the commit is yours, push it yourself.

### Fixes and the desktop app's API

- **`guildwise-runner fix <id...> [--json]`** runs the fixes from the shared fix registry (`PREFLIGHT_FIXES` in `@aom/shared`) that the runner's own account runs: `install-pdf-renderer` and `install-yt-dlp`. Each prints one result; `--json` prints `{"version":1,"results":[{"id","ok","detail"}]}`. An id that is not a runner fix is refused (exit 64) and nothing runs. Fixes marked `admin` run as root through `guildwise-admin fix`; `manual` ones have no Fix button.
- **App API.** When `<data dir>/app-link.json` exists (`{version, tokenSha256, operator, port, createdAt}`, made by `guildwise-admin app-link`), the runner serves `/app/v1/` on `127.0.0.1:<port>` (47700-47799) for the desktop app: `GET status`, `GET checks` (the doctor's records plus each named fix resolved as `{runAs, available}`), `POST fix {ids}` (runner fixes only; answers a `jobId`), `GET jobs/<id>`, and `POST pair {server, code | linkToken, name?}` (exactly one: the typed code, or the desktop download link's one-time `gwpl_…` token; the answer is `{ok, detail}` plus, when it failed, `error` (`pairing_link_refused` with `reason` used, expired or unknown, `relink_refused`, `signed_runner_required` or `pairing_failed`)). Every request needs `Host: 127.0.0.1:<port>` exactly, no `Origin` header, and `Authorization: Bearer <token>`; the body is at most 16 KB and 120 requests a minute (requests with a wrong or missing token have their own 120 a minute, so they cannot lock the app out). The token, pairing codes and link tokens are never logged (the log says only `app: pairing with a link` or `with a code`).
- **`guildwise-admin fix <id...> [--json]`** runs the administrator fixes (`userns-bwrap`, `set-up-docker`) and prints one `{id, ok, detail}` line each. With `--json` (the desktop app) it exits 0 once every fix ran, so each line keeps its own reason; without it, a failed fix gives exit 1. Every id is checked first: an unknown one gives exit 64 and nothing runs. `userns-bwrap` writes an AppArmor profile that lets the root-owned `/usr/bin/bwrap` create user namespaces (only where `apparmor_restrict_unprivileged_userns` is 1); `set-up-docker` is `docker rootless`. The doctor names them as the fix of a failed `sandbox`/`devops-box` line (with that restriction on) and of a `docker-daemon` line when the policy chooses rootless Docker and the runner's rootless daemon is not running. `fix --needed` runs `guildwise-runner doctor --json` as the runner user, reads it as data only, and runs the administrator fixes its failing lines name.
- **Other admin verbs for the app.** `service start|stop|restart` starts, stops or restarts the runner's system service (`systemctl`, or `launchctl bootstrap`/`kickstart -k`/`bootout` on macOS); the app asks the system prompt once for each. `app-link --for-user <name> [--port <n>]` makes a new token (running it again rotates it): the runner keeps only its SHA-256 in `app-link.json`, the person gets `{version, port, token, instance}` in `~/.config/guildwise/app-link[-<instance>].json` (macOS `~/Library/Application Support/Guildwise/`), both 0600; the port is the first free one in 47700-47799 unless given, and the service is restarted so the API starts. `pair --server <url> --code <code>` runs the runner's own `pair` as the runner user and never prints the code. `--progress-file <name>` (16-40 of `a-z0-9`) on `fix` and `service start|stop|restart` appends `{step, status, detail}` lines to a new root-owned `/var/run/guildwise-app/<name>.jsonl`, so root never writes to a path the person chose.
- **Installer app mode.** `GET /install/app/linux.sh|macos.sh|windows.ps1` serves the installer with no pairing code and no session token (no sign-in, 30 requests a minute). The desktop app runs it once as root behind the system prompt with `--app --for-user <name> [--progress-file <name>] [--pairing-code <code>] [--server <url>]`. App mode asks no questions (as `--yes`), always gives the runner its own account (`--runner-user current` is refused), writes progress to the file above instead of the Add a workstation page, skips the Claude sign-in and the approvals page (on macOS also Homebrew and its Node and git install: the runner uses the Node of the root-owned tools and git from the Xcode tools), pairs only with `--pairing-code`, and ends with `guildwise-admin app-link --for-user <name>` and `guildwise-admin fix --needed`. It exits 0 when the install finished even while checks still fail, because the app lists and fixes them. The four app flags are refused without `--app`; the terminal installer and the `/install/<token>/` links are unchanged.
- **Windows.** The runner and `guildwise-admin` live in the `guildwise-runner` WSL distribution. The desktop app reads the service with `wsl.exe -d guildwise-runner -u root -- systemctl show guildwise-runner`, and runs `guildwise-admin` (fixes, Start/Stop/Restart, pairing) the same way, with no prompt. Only the install itself asks UAC. Its app link comes from `guildwise-admin app-link --stdout`: the token is printed on the app's pipe and kept in `%APPDATA%\Guildwise\app-link.json`, because the person has no account inside the distribution.

## Regression suite jobs

A full suite or regression card does not make a tester run the end-to-end suite. The server sends the workstation a `suite.run` command (capability `suite-job:1`) and the runner runs the suite itself, outside every agent sandbox and not bound by a shift time limit:

- It checks out the commit under test in a detached copy under `<data>/suite-jobs/<job id>/checkout` (never a card's or your working tree), installs the dependencies offline, builds, and lists the Playwright tests with its own reporter.
- The tests are split into batches by Playwright project with their dependencies (about 20 minutes each, `AOM_SUITE_JOB_BATCH_MINUTES` on the server). Batches run one at a time. A batch that fails, crashes or times out does not stop the next one. Every batch records passed, failed, skipped, not run or timed out.
- Normal batches run in the run-step sandbox with the host network. Batches that need Docker run only when the project allows Docker and the computer's ceiling does; otherwise their tests are listed as "not run: no Docker" and the rest still runs.
- The whole job is bounded by `AOM_SUITE_JOB_TIMEOUT_MINUTES` on the server (240 by default, 30 to 1440). A job past it ends as "timed out" with the partial results kept; it is never reported as passed. A job lost to a runner restart is sent again (it skips finished batches), at most three attempts, then it is "lost".
- Results are written to `<data>/suite-jobs/<job id>/` as `tests.json` (one entry per test: project, file, title, status, duration, message or log tail with secrets masked, batch, commit) and `summary.json` (counts, per-batch status, wall time, what did not run and why).
- When the job is final, a tester shift starts. It gets the results in `$AOM_SUITE_RESULTS`, does not rerun the suite, and files the bug cards. `aom test pass` is refused unless the job passed; `aom test fail` is refused while a failed test is named in neither a `Test: <file> > <title>` line nor a `Not filed: <file> > <title>: <reason>` line.
- A project with no end-to-end suite, or without a runner that has `suite-job:1`, keeps the old flow (a tester runs the suite itself); a card note says when the runner is too old.

## Disk space

The runner reads the free space of the drive that holds its data folder (card folders, agent folders, caches) every
minute and before each new shift.

- **Warning limit** (default 15 GB): below it the workstation's owner gets one Desk notice per low-disk episode, with the
  free space and what uses the most (card folders, agent folders, caches, Docker). It closes by itself once 2 GB more
  than the limit is free (17 GB by default).
- **Stop limit** (default 5 GB): below it the runner starts no new shift. Running shifts, resumed shifts, DevOps shifts
  and chat/CEO turns go on; waiting cards stay queued. The Computers page says why. Shifts start again by themselves
  once 1 GB more than the limit is free (6 GB by default).
- Change both limits per computer on the Computers page (owner only), or in `config.json` with `diskWarnGb` and
  `diskStopGb`; the owner's setting wins. The stop limit must be at least 1 GB and lower than the warning limit.
- A failed reading never holds a shift: the last reading counts for 5 minutes, after that shifts start.
- The runner deletes nothing itself. The older hard floor stays: no shift starts with less than 1 GB in the data folder
  or 512 MB in the OS temp folder.

## Troubleshooting

```sh
guildwise-runner doctor [--data-dir <path>]
```

Checks prerequisites and connectivity:
- Node version ≥ 22
- Git version ≥ 2.40
- Claude CLI is available (if using claude-code runtime)
- Docker is available (if testers will run)
- `yt-dlp` is available (optional: only `aom transcript` for YouTube and other video sites needs it; a warning when missing, and the DevOps engineer can install it). The PDF renderer does not use it (it is Chrome Headless Shell, the `PDF renderer` line), so it is not part of the baseline. With a dedicated runner user (`guildwise-runner[-<instance>]`) the installer's optional yt-dlp step runs before that user exists and puts yt-dlp in your own `~/.local/bin`, where the runner does not look: install it into the runner user's `~/.local/bin` (or let its DevOps engineer do it: `aom devops "install yt-dlp"`) when its agents need video transcripts
- Repos found under repoRoots
- Server is reachable

After those lines it adds five checks: `disk space`, `code hosting`, `AI account`, `approval passkey` and, on Windows
and WSL only, `virtualization`. The lines it printed before stay exactly as they were (same text, same order); the new
lines follow them in the same `ok    ` / `warn  ` / `FAIL  ` format. Exit code 1 when any line is `FAIL`.

### `doctor --json`

```sh
guildwise-runner doctor --json [--data-dir <path>]
```

Prints one JSON document on stdout and nothing else (anything a check logs goes to stderr). The exit code is the same as
in text mode. The setup screens, the desktop app and the Settings health page read this list.

```json
{
  "version": 1,
  "checks": [
    { "id": "node", "title": "Node.js", "detail": "v22.11.0", "state": "ok" },
    { "id": "ai-runtime-sign-in", "title": "AI account", "detail": "Claude is not signed in.", "state": "needs_you", "fixId": "sign-in-ai" }
  ]
}
```

The record type is `PreflightCheck` in `@aom/shared` (`packages/shared/src/preflight`), the document `PreflightReport`.

| Field | Meaning |
|---|---|
| `id` | `<check-id>` or `<check-id>:<instance>` (kebab-case; the instance names a test service, repository, pairing, ...). Unique within one run: a repeat gets `-2`, `-3`, ... The check ids never change. |
| `title` | Short name, in the words of the screens. |
| `detail` | One or two plain sentences. Never a token, key, password or file content (every detail is passed through the secret redaction). |
| `state` | `ok`, `running`, `needs_you`, `failed` or `waiting`. |
| `fixId` | The fix the UI can offer; absent when there is none. |

States and their text lines: `ok` prints `ok`, `failed` prints `FAIL` (and sets exit code 1), `needs_you`, `waiting`
and `running` print `warn`. `waiting` means no answer could be had (a check timed out or a host could not be reached):
check again. Doctor never emits `running`; it is for live consumers. A check line that printed `warn` before is
`needs_you`, one that printed `FAIL` is `failed`.

Check ids: `node`, `git`, `config`, `upload-scanner`, `pdf-renderer`, `pdf-renderer-old-folder`, `server-connection`,
`claude-cli`, `sandbox`, `sandbox-windows-steps` (the seven `windows` lines are one record), `test-service:<project>-<name>`,
`test-services`, `handoff-check:<project>-<name>`, `handoff-check-socat`, `test-service-shm:<project>-<name>`,
`docker-cli`, `pinned-fetch`, `yt-dlp`, `yt-dlp-unused:<n>`, `docker-daemon`, `devops-box`, `docker-server-stack`,
`sealing-key`, `repos`, `repo-broken:<path>`, `server-ca`, `server-health`, `pairing-config:<id>`,
`pairing-server:<id>`, and the new `free-disk`, `git-host-sign-in`, `ai-runtime-sign-in`, `approval-passkey`,
`virtualization`.

Fix ids: `install-pdf-renderer`, `install-wsl2`, `install-yt-dlp`, `free-disk-space`, `connect-code-hosting`,
`add-ssh-key`, `sign-in-ai`, `install-ai-runtime`, `create-approval-passkey`, `trust-approval-passkey`,
`turn-on-virtualization`, `turn-on-windows-feature`, `upgrade-to-wsl2`.

The new checks (all run on this computer; none sends a credential anywhere):

- **`free-disk`** (`disk space`): free space on the volume of the runner's data folder. `failed` below 1 GB (no
  shift starts then), `needs_you` below 10 GB, else `ok`. 5 s timeout.
- **`git-host-sign-in`** (`code hosting`): the git hosts the runner uses (its clones' remotes, saved tokens, SSH
  settings, connected logins). `ok` when each is connected (gh/glab/az login or a token) or SSH works for it; a runner
  set up the old way with SSH keys is `ok` (a live `ssh -T git@<host>` when no SSH check was recorded). Not connected:
  `needs_you` with `connect-code-hosting`, or `add-ssh-key` when the host refused or found no SSH key. A changed SSH host
  key is `failed`; an unreachable host `waiting`. 30 s timeout.
- **`ai-runtime-sign-in`** (`AI account`): Claude, and Codex and Gemini when configured, through the Integrations
  page status (no model call, the token is never read). Not signed in or expired: `needs_you` with `sign-in-ai`; no
  runtime installed: `install-ai-runtime`. 20 s timeout.
- **`approval-passkey`** (`approval passkey`): a passkey trusted for this workstation in the policy. None:
  `needs_you` with `create-approval-passkey`, or `trust-approval-passkey` when an offered one waits for
  `guildwise-runner passkey trust`. 5 s timeout.
- **`virtualization`** (`virtualization`, Windows and WSL only): WSL 2 is `ok`, WSL 1 `needs_you`
  (`upgrade-to-wsl2`). On native Windows: hypervisor and WSL present is `ok`; virtualization switched off in the
  firmware is `needs_you` (`turn-on-virtualization`), the Windows feature missing `turn-on-windows-feature`. 20 s timeout.

A new check that does not answer in time is `waiting` and prints `warn`, never `FAIL`, so a slow network cannot fail an
installer run.

## Environment variables

The runner respects these environment variables:

| Variable | Purpose |
| --- | --- |
| `AOM_RUNNER_HOME` | Data directory (default `~/.aom-runner` or Windows `%LOCALAPPDATA%\aom-runner`) |
| `AOM_RUNNER_MOCK` | Set to `1` to enable mock runtime (alternative to `--mock` flag) |
| `AOM_RUNNER_MAX_SHIFT_MS` | Override `maxShiftMinutes` for testing (milliseconds, e.g., 5000 for 5 seconds) |
| `AOM_MOCK_STEP_MS` | Speed up mock adapter progress steps (default 100 ms) |
| `AOM_RUNNER_AUTO_UPDATE` | Set to `0` to switch the runner's self-update off on this machine (see Updates) |
| `AOM_GH_BIN` | Path to `gh` binary (default `gh`; for GitHub API integration) |

| `AOM_ALLOW_LOCAL_REMOTES` | Set to `1` to accept `file://` and path git remotes (tests only; production refuses them) |
| `AOM_CLAUDE_SMOKE` | Set to `1` to run the real-Claude smoke test (spends tokens) |
| `AOM_CLAUDE_SMOKE_MODEL` | Smoke test model (default `opus`; try `haiku` to save tokens) |
| `CLAUDE_CODE_OAUTH_TOKEN` | OAuth token for Claude Code (from `claude setup-token`); stored by `guildwise-runner up` |
| `ANTHROPIC_API_KEY` | The customer's API key; stored by `guildwise-runner up` in the runner config |
| `GUILDWISE_SERVER`, `GUILDWISE_PAIR_CODE`, `GUILDWISE_NAME` | Used by `guildwise-runner up` for unattended pairing |
| `CODESPACE_NAME`, `GITHUB_TOKEN` | Set by GitHub inside a Codespace; `guildwise-runner up` enrolls with them |

## The `aom` command (inside a shift)

Inside a shift, agents use the `aom` CLI to read the card, report outcomes, ask questions, and interact with the runner.

Every command and sub-command knows how many loose words (words that are not a flag or a flag's value) it takes. A word too many is refused before anything is sent, with `aom <command> does not take "<word>": give its values with their flags (quote a text with spaces)` (exit 1). The commands that take free text take any number: `devops`, `devops install`, `test run`, `git push|fetch --repo`, `browser fill|type`, `delegate`, `ledger search`, `graph query` and the CEO's `ceo show|search|route`, `ceo diag workstation` and `ceo dir add`.

**Available everywhere (all shifts):**
```sh
aom card [--json]                                      print the card and brief
aom ledger search "<query>" [--scope all|feature|decision|standing_order]
                                                       search answers, decisions and standing orders
aom comment --note "<text>"                            post a note without ending
aom continue --note "<what is done, what is next>"     builder at Build: the card is not finished and nothing blocks; end the shift, the card stays in Build on this branch (nothing is asked; refused when nothing was committed)
aom question --text "<q>" [--option "<a>"]... [--recommend <n, from 0>] [--doing "<x>"] [--topic <topic>] [--wait [10m]] [--non-blocking] [--force]
aom card facts [<REF>]                                 what the server knows: environment, dependencies merged, branch, stage, blockers, overlaps
aom block --on dependency <REF> [--card <REF>]         architect, planner, BA: this card waits for another card
aom devops "<request>"                                 ask the DevOps engineer
```

Agents must run `aom ledger search` before raising a question: every answer (from the manager, a senior or the BA) is recorded in the ledger once and should never be asked twice. `aom question` also runs a duplicate check and returns matching ledger entries; a non-blocking question that matches needs `--force`, and a blocking one that is practically the same as a ledger entry is refused the same way.

**Questions (Lean Team v3).**
- `--topic environment|sandbox|tooling|tests|dependency|order|requirements|design|code` names the problem; the server routes by topic, not by who touched the card last. Environment, sandbox, tooling and tests become a request for the workstation's DevOps engineer (an open request of the card is attached to, not asked twice) and a blocking question parks the card on it; dependency, order and design go to the card's architect, requirements to the BA, code to the card's builder. Then the previous holder, a senior of the asker's role, the BA, the organization's CEO (when it has an active one) and the manager's desk. Routine topics (environment, sandbox, tooling, tests, dependency, order, code) are answered on Sonnet; design and requirements keep the answerer's model. The answerer's brief is slim: the card summary, the question and the three best ledger matches.
- `--wait [10m]` raises the question without ending the shift and polls the server every 15 seconds (the Bash call blocks, at most 10 minutes and never longer than the shift has left). The answer is printed and the agent carries on in the same session. While the question (or the DevOps request it became) waits for a free shift on a workstation at its shift limit, it prints once `The question waits for a free shift since HH:MM UTC.` with the reason, and again only when that wait changes; a server that does not send the wait gives the output as before. If nobody answers in time, or only the manager's desk could, the question becomes a blocking one: the card is parked on it and the claim is released, and the card keeps **affinity** to the agent (4 hours): only that agent may claim it, it is offered before new work, and the shift start carries `resumeSessionId` and `resumeMessage` (the answer) so the runner resumes the session. Review findings that send a card back to its builder set the same affinity. Affinity ends at its expiry or when the card changes stage.
- `aom answer --item <id> --text "<a>" --keep-blocked-until "<condition>"` answers a question but keeps the asker's card parked (no re-queue). The card page shows the condition; moving the card to the queue ends the park. The owner can do the same on the desk (`keepBlockedUntil`).
- Repeat guard: the second similar question on the same card and stage with no handoff in between does not reach anybody. The card is parked with a back-off and exactly one desk item says so. Five question shifts about one card within two hours put it in loop back-off, whatever the wording. A question shift the runner refused (no agent ran) does not count, and neither does a routing hop (peer, BA, CEO, desk): one question counts once. Only questions an agent asked count; the stop-loss arbitration the system asks the architect does not (the stop-loss is its own guard).
- `aom card facts` answers what the agent would otherwise ask: the environment status, whether each dependency has merged, the branch, the stage, the blockers and the overlaps: open cards of the project, not landed yet, whose last build changes some of the same files (at most 5 cards and 10 paths each). They come from each card's last build handoff, so a card without a build has none. `aom card facts <REF>` does the same for another card of the project.
- `aom block --on dependency <REF>` records that this card waits for another card (add only, any open card, no cycles, same project). Until the dependency has merged only the design stage may run; build, review and test wait. It also works in a question shift: it then records the wait on the card the question is about (the answer to "park me until X merges").
- Stop-loss: a card is parked and goes to its architect for arbitration (the owner gets one item if the architect cannot resolve it) when it reaches its budget of build passes, review rounds or shifts: small 2 / 2 / 10, medium 3 / 2 / 15, large 4 / 3 / 25. Size follows the risk tier (large is large; a card that needs a design is medium; the rest is small). The budget is a project setting (`PUT /api/projects/:id/stop-loss`); each arbitration the architect answers with "go on" adds one pass, one round and five shifts, and an agent extends one card at most three times (the next stop-loss goes to the owner's desk, and the item shows how often the budget was extended).

**DevOps engineer of a "Run request" (run a branch), only for the environment of its own request:**
```sh
aom run info                                            worktree paths, port range, expiry
aom run step --name "npm ci" --repo web --cwd . [--timeout 1200] [--env K=V]... -- npm ci
aom run step --name "npm ci" --wait                     wait for a step that was still running
aom run service --name api --repo api --cwd src/Api --port http:5000:ASPNETCORE_HTTP_PORTS \
    --health 'http://localhost:${port}/health' [--env-file /abs/path] [--env K=V]... [--after db] \
    [--start-timeout 300] [--stop-cmd "<cmd>"] -- dotnet run
aom run status | aom run logs <service|step> [--lines N]
aom run ready [--notes "<text>"]                        every wanted service is healthy: save the plan
aom run fail --reason "<why>"                           give up: the environment ends as failed
```

**Code map (card shifts with a graph, and chats; see "Project graphs"):**
```sh
aom graph query "<words>" [--budget <tokens>]          subgraph for a question (default budget 1,500 tokens)
aom graph path <a> <b>                                 shortest chain of links (at most 20 hops)
aom graph explain <node>                               one node, its place and up to 40 links
aom graph impact <file or symbol> [--depth <1-4>]      callers and callees (default depth 2, at most 60 nodes)
```
Answers come from the project vault on this workstation (no server round trip) and are fenced as untrusted data. Each
link is tagged `[E]` (stated by the code), `[I]` (inferred by name) or `[A]` (ambiguous, several targets): read the file
before you act on an `[I]` or `[A]` link. Chats get `graph query` and `graph explain` only. Shifts in the holdout arm
get no "Graph context" section, and their `aom graph` calls answer "not available for this work".

**Builder/researcher shifts (To do, Rework, Research):**
```sh
aom handoff --note "<text>" [--data-file <json>]       hand the card on
aom question ...                                       ask a blocking question
```

**Reviewer shifts (Review stage):**
```sh
aom review approve --score <1-5> --checklist-file <json> --risk low|medium|high --risk-file <md> [--qa-focus "<text>"] --note "<text>"
aom review changes --reason <r>[,<r>] --score <1-5> --checklist-file <json> --risk low|medium|high --risk-file <md> [--criteria-missed "<c>"]... --note "<text>"
```

The requirement checklist (`--checklist-file <json>`, or `--checklist '<one-line json>'`; not both) lists every
requirement and acceptance criterion of the card:
`{"items":[{"kind":"requirement|acceptance","text":"...","class":"required|optional","verdict":"met|not_met|deferred","reason":"...","agreement":"<desk item or ledger id, deferred only>"}]}`
(1 to 60 items, text and reason up to 500 characters). The CLI checks the JSON before it reports. The runner refuses a
reviewer's `approve` at the review stage without a checklist, and the BA's `aom finalize` without one when the card has
requirements or acceptance criteria and is not investigation-only; the agent runs the command again with the file. The
server reads the latest checklist at finalize (see *Requirement gate* in SPEC.md).

**Tester shifts (Test stage):**
```sh
aom test pass --evidence "<text>" [--command "<cmd>"]...
aom test fail --title "<bug>" --note "<text>" [--evidence "<text>"] [--command "<cmd>"]...
```

A product failure (`aom test fail`) sends the card itself back to Build as rework (`rework_round + 1`, no child card). The rework note the builder sees under "Review comments to address" carries the tester's notes, the failing suites and test names, the tested commit, the repro commands and the output (first 4000 characters of `--evidence`). After the fix the card goes through review and Test again. `--scope e2e-spec` is unchanged: the card stays in Test and goes back to the tester. A builder that finds the failure is not caused by the card says so in its handoff with evidence; the card then goes on to review and Test.

**BA shifts (Spec, Intake, Finalize, Answer) and the BA in any chat (the chat becomes an intake without a ticket on first use):**
```sh
aom card create --json '<draft json>'      # or --file <draft.json>, or --file - to read stdin
aom card update <REF> --json '<patch json>' # or --file <patch.json> / --file -
aom card specify <REF>
aom finalize --note "<note>" --checklist-file <json>   # BA: the requirement checklist (as for `aom review`); runs the card's own completion action (never chosen by the agent; pr requires `gh`, without it the branch is pushed under the PR name and a desk notice asks for the pull request by hand)
aom answer --item <id> --text "<answer>" [--option <id>] [--keep-blocked-until "<condition>"]
aom escalate --item <id> --note "<what must be decided>"
aom intake map --project <KEY> | aom intake unmapped --note "<why>"
aom repo create [--provider github|gitlab|azure-devops|bitbucket-cloud] [--host <h>] --name <name> --private|--public --project <KEY> [--description "<text>"]   # BA chat and DevOps: asks the project owner; their runner creates it after approval
#   name: owner/repo (github) | group[/subgroup]/project (gitlab) | organization/project/repo (azure-devops) | workspace/repo (bitbucket-cloud)
aom git status [<provider>] | aom git connect <provider> [--host <h>]   # DevOps only: check or start this workstation's git host login
aom git fetch|push --repo <dir> [<refspec>...]   # DevOps: the runner runs fetch or push in a registered clone (also for a git server on this computer or network)
aom git fetch | merge-main | verify-merge   # architect only (investigate stages): the runner fetches origin, merges the latest main, checks a conflict resolution (`aom git push` is refused: agents never push)
aom git update-branch [--resolve | --abort]   # builder (build stage): the runner brings the card branch up to date with origin's working branch outside the sandbox; use it instead of git rebase or git merge
aom design --report <path> --summary "<text>" [--tests-only]   # architect: hand the designed card to build (outcome handoff); --tests-only: the Build stage goes to the tester
aom design|design revise ... --size <n> --path "<folder or file>"... [--risk low|medium|high] [--seam "<title>: <folder>, <folder>"...]   # architect: size estimate in the project unit, paths touched, declared risk (only raises), split seams (2-8, needed when over budget)
aom risk large --reason "<why>"                       # planner, architect: mark the card large (BA also small)
aom investigate --report <path> --summary "<text>"      # architect: end an investigation-only card (outcome report)
aom investigation record --title "<t>" --summary-file <md> [--decision]   # BA at Finalize of an investigation-only card
aom finalize                                      # investigation-only card with the report in the vault: no git step (derived by the server)
aom outbound draft --kind <comment|resolution|decision> --body "<text>"
aom source read --ref <owner/repo#12 | ticket URL>
aom source attachments <ABC-123>                        # the files attached to the intake's Jira ticket
aom source attachment <ABC-123> [<filename|id> | --all] # the runner downloads them into your scratch dir and prints the paths
aom card attach <path> [--card <REF>]                   # put a file from your scratch dir on a card you drafted
aom card attachments [<REF>]                            # copy a card's attached files next to the shift (read-only)
aom org ...                                            (design chat: draft roles/workflows; role/workflow drafts take --json, --file or --file - too)
```

**Repository hygiene requests** start no DevOps session: the runner tidies the repositories itself as a fixed routine
(see "Repository hygiene" below).

**Scout/curator shifts (Feed, Digest):**
```sh
aom digest --file <json> [--note "<text>"] | --none
aom handoff --note "<text>"                            (scout: handoff with candidates)
```

**Researcher/checker shifts (Research):**
```sh
aom publish --file <note.md> [--title "<t>"] [--citations-file <json>]
```

**Transcripts of videos and podcasts (scout, researcher, checker):**
```sh
aom transcript --url <video or podcast URL>
```
The runner process (outside the agent sandbox, so the network allowlist does not apply) finds the transcript and prints a short header (title, source, language, whether the captions are auto-generated) followed by the text (the first 30,000 characters; the whole text is saved). Run it as a standalone command, like every `aom` verb.

- YouTube and other video sites: `yt-dlp --skip-download --write-subs --write-auto-subs --sub-langs "en.*,en" --sub-format vtt`, converted to plain text with the rolling auto-caption repeats collapsed. Timeout 120 s.
- Podcasts and other pages: a `<podcast:transcript>` URL in the page or feed, a VTT/SRT `<link rel="alternate">` or a "Transcript" link; VTT, SRT, JSON and HTML are converted to text.
- The text is capped at 200,000 characters (a note says so when it was cut). The runner writes it to the card's vault as `projects/<name>/transcripts/<yyyy-mm-dd>-<slug>-<hash>.md` (both feeds and research use this folder) and sends the text to the site, which shows it on the digest items and the research citations. A transcript fetched in a shift counts as opening that source, so `aom publish` accepts a video cited with its transcript, and the published note gets a "Transcripts" section linking the file.
- Results (exit code 0 in every case; the first line says which): `Status: ok` plus the header and text; `no transcript available` (`Status: none`); `transcript lookup failed` (`Status: error`); `transcript tool missing: yt-dlp` (`Status: tool_missing`; the agent raises `aom devops "install yt-dlp"`). Text is never invented.
- A scout's report is rejected when a video or podcast candidate has no transcript lookup; the runner attaches the reference (`transcript: {status, path, chars, autoGenerated}`) to the items itself.

**Pinned upstream files (builder and DevOps shifts):**
```sh
aom fetch-pinned --url <https file> --sig <.asc|.sig|.minisig URL> [--key <name|fingerprint|key id>]
aom fetch-pinned --url <https file> --checksums <SHA256SUMS or .sha256 URL> [--name <file name in that list>] [--checksums-sig <URL> [--key <...>]]
aom fetch-pinned --url <https file> --mirror <the same file on a second host>
    [--out <path in your scratch or temp folder>] [--json] [--max-size <MiB>] [--timeout <seconds>]
```
See "Pinned upstream files (`aom fetch-pinned`)" below.

**Exit codes:**
- `0`: recorded successfully
- `1`: error or rejected report (reason printed; can fix and retry within the shift)
- `2`: verb not available in this version (or feature not yet implemented)

**Full reference:** see `docs/USER-GUIDE.md` for the full `aom` reference and examples.

## Pinned upstream files (`aom fetch-pinned`)

A builder or DevOps shift that must pin an upstream file (a release tarball, a binary archive) in a Dockerfile or a lock file
needs its SHA-256, and its sandbox usually cannot reach the publisher's host. `aom fetch-pinned` has the runner download the
file outside the sandbox, check it against the publisher's signature or checksum file, and print the verified hash. A shift
never asks the owner for a hash: it raises a Desk question only when the command refuses an unknown key (naming the
fingerprint it needs) or a check fails.

```sh
aom fetch-pinned --url https://ffmpeg.org/releases/ffmpeg-8.1.3.tar.xz --sig https://ffmpeg.org/releases/ffmpeg-8.1.3.tar.xz.asc
aom fetch-pinned --url <file> --checksums <SHA256SUMS URL> [--name <entry>] [--checksums-sig <URL>]
aom fetch-pinned --url <file on host A> --mirror <the same file on host B>
```

- **Signature mode** (`--sig`): `.asc`, `.sig` or `.gpg` is OpenPGP, `.minisig` is minisign. The key must be in the project's
  pinned-key list and its prefixes must cover both the file URL and the signature URL. `--key` (a name, a fingerprint or a
  minisign key id) is only needed when more than one pinned key covers the URL.
- **Checksum mode** (`--checksums`): the file name must match one entry of the checksum file exactly (GNU `<hash>  <name>`,
  BSD `SHA256 (<name>) = <hash>`, or a bare `<name>.sha256` file). With `--checksums-sig` the checksum file's signature is
  checked with a pinned key first. Without it, the checksum file and the file must both lie under a `checksumSources` prefix
  of the list, and the trust is that of HTTPS to the publisher.
- **Two-source mode** (`--mirror`): only for upstreams that publish neither a signature nor a checksum file (Chrome for
  Testing and its Playwright mirror, for example). `--url` and `--mirror` name the same file on two different hosts. Both URLs
  must lie under a prefix of the pinned-key list (normally a `mirrorSources` entry, see below), the hosts must differ and the
  file names must match; all of this is checked before anything is downloaded. The runner downloads both, one after the
  other, through the call's proxy with the same size and time limits, and prints the SHA-256 and both URLs only when both
  files are identical. If a redirect makes both downloads end on one host, the call is refused: that is one source, not two.
  - What it proves: two independent hosts serve identical bytes, so a single compromised or corrupted host is caught. What it
    does not prove: who published the file. Both hosts can carry the same bad file if the publisher's own pipeline was
    compromised, and two hosts of one operator are not two operators.
  - It never pins: no lockfile, pin or toolchain entry is written, and nothing is marked verified (the status is
    `sources_agree`, never `verified`). The digest goes into a pin only after a person (the owner) approves it in the card
    thread.
  - Exit `0` the sources agree; `3` the sources differ (both digests are shown, labelled as not usable; no result digest);
    `4` a download failed (no digest at all); `5` refused (a URL outside the list, the same host twice, different file names,
    `--mirror` together with `--sig`, `--checksums`, `--checksums-sig` or `--key`, or both downloads ending on one host).
  - `--sig`, `--checksums` and a request with none of the three modes behave exactly as before; the mirror hosts join the
    call's proxy allow-list only for two-source calls.
- **Result and exit codes**: the file name, URL, size, SHA-256, the check (`signature verified` with the key name and
  fingerprint, or `checksum matched` with the checksum-file URL) and, with `--json`, the shape below. Exit `0` verified; `3`
  verification failed (tampered file, another key, key material that is not the pinned fingerprint, a bad or missing
  checksum entry, an expired or revoked key); `4` download failed (DNS, TLS, HTTP status, size limit, timeout); `5` refused by
  the trust rules (not https, a redirect to http, a host or URL no pinned key covers, an unknown key, a missing or invalid
  list, gpg missing). A failure never prints a SHA-256, except a two-source mismatch, which shows both differing digests
  labelled as not usable.
  ```json
  { "ok": true, "status": "verified", "exitCode": 0,
    "file": { "name": "…", "url": "…", "size": 123, "sha256": "<64 hex>" },
    "verification": { "mode": "signature|checksum", "format": "openpgp|minisign|null", "result": "signature verified|checksum matched",
                      "key": { "name": "…", "fingerprint": "…" }, "signatureUrl": "…", "checksumUrl": "…" },
    "out": "…" }
  ```
  A failure is `{ "ok": false, "status": "verification_failed|download_failed|refused", "exitCode": 3|4|5, "reason": "…", "file": { "name", "url" }, "deskHint"?: "…" }`.
  A two-source match is
  ```json
  { "ok": true, "status": "sources_agree", "exitCode": 0,
    "file": { "name": "…", "url": "<url A>", "size": 123, "sha256": "<64 hex>" },
    "twoSource": { "outcome": "match", "sources": [
      { "url": "<url A>", "finalUrl": "…", "size": 123, "sha256": "<64 hex>" },
      { "url": "<url B>", "finalUrl": "…", "size": 123, "sha256": "<64 hex>" } ] },
    "out": "…" }
  ```
  and a two-source failure carries `"twoSource": { "outcome": "mismatch|refused|failed", "sources": [...] }`, where `size`
  and `sha256` appear only for a mismatch.
- **Network**: for each call the runner starts its own egress proxy on a Unix socket in a private folder under its data dir
  (`fetch-quarantine/q-*`). Its allow-list holds only the hosts of the pinned list's prefixes and key URLs (plus the GitHub
  asset hosts for `github.com`), port 443 only, public addresses only. The shift's own sandbox allow-list is not touched.
  Only `https://` URLs are accepted; redirects are followed only to `https://`, to a host on the allow-list, and again through
  the proxy; at most 5. A URL you give may not have a query string, but a redirect target keeps its own (a GitHub release asset
  redirects to a signed address). The query is a short-lived credential: messages, notes and logs show only the host and path.
- **Limits** (`config.json`, `fetchPinned`): `maxBytes` (default 512 MiB), `timeoutSec` (default 300, all downloads of a call
  together), `enabled` (default true). `--max-size` and `--timeout` can only lower them. At most two calls run at once on a
  runner and one per shift.
- **Quarantine**: the file is written with mode 0600 into the private folder, outside every repository and agent sandbox,
  hashed while it streams in, and removed when the call ends (leftovers older than an hour are swept at the next call). It is
  never unpacked, executed or handed to an interpreter or package manager. `--out <path>` copies it to a new file (mode 0644,
  never an existing file or a link) in the shift's own scratch or temp folder.
- **Log**: every call is posted as a note on the card (the URL, the key, the result, the SHA-256) and appended to
  `logs/fetch-pinned.jsonl`, so a reviewer can see where a pin came from. The note and log line of a two-source call carry
  both URLs, both digests (on a match or a mismatch) and the outcome, as the audit trail for later re-pins.
- **Host tools**: OpenPGP checks use the host's `gpg` and `gpgv` from `/usr/bin`, `/usr/local/bin` or `/opt/homebrew/bin`
  (Linux: `apt install gnupg gpgv`; macOS: `brew install gnupg`), in a throwaway home folder and, on Linux, in a bubblewrap
  box without a network. `guildwise-runner doctor` warns when they are missing; the OpenPGP checks are then refused, never
  skipped. minisign checks need no binary.

### The pinned-key list, and how to add a key

The list is a file in the project's vault, `<project folder>/trust/pinned-keys.json` (for example
`projects/gwp/trust/pinned-keys.json`). A shift cannot change it: the vault is read-only to shifts, a runner-direct vault write
into a `trust/` folder is refused, and a server-originated `vault.write`, `vault.write_file` or `vault.move` touching `trust/`
waits for a local yes on this computer. A list that does not parse is refused as a whole (every call exits 5); nothing is
skipped quietly.

```json
{
  "version": 1,
  "keys": [
    {
      "name": "ffmpeg-release",
      "type": "openpgp",
      "fingerprint": "FCF986EA15E6E293A5644F10B4322F04D67658D8",
      "keyUrl": "https://ffmpeg.org/ffmpeg-devel.asc",
      "prefixes": ["https://ffmpeg.org/releases/"],
      "source": "https://ffmpeg.org/download.html, read 2026-12-02"
    },
    {
      "name": "example-tool",
      "type": "minisign",
      "keyId": "C13A269B72146859",
      "publicKey": "RWRZaBRymyY6wdg0yjZ6gr6g+jA1COvQFbgKrPy4kldJPDz2tbAt+awo",
      "prefixes": ["https://downloads.example.org/tool/"]
    }
  ],
  "checksumSources": [{ "name": "nodejs-dist", "prefixes": ["https://nodejs.org/dist/"] }],
  "mirrorSources": [
    {
      "name": "example-mirrors",
      "prefixes": ["https://downloads.example.org/builds/", "https://mirror.example.net/builds/"]
    }
  ]
}
```

`mirrorSources` (optional) lists prefixes a two-source fetch (`--mirror`) may read from; they are trusted for nothing else
(the signature and checksum modes do not use them). Add this section only after every runner of the project is updated:
a runner older than two-source support refuses a list with a section it does not know, which stops every `aom fetch-pinned`
call of the project.

Rules: `name` is unique (`a-z0-9._-`). An OpenPGP key has its full fingerprint (40 or 64 hex digits) and exactly one of
`keyArmored` (the ASCII-armoured public key) or `keyUrl` (https); a key fetched from a URL is used only when the file holds
exactly one key and its fingerprint is the pinned one. A minisign key has its `keyId` and `publicKey` (they must agree).
Every prefix is `https://<lower-case host>/<path>/`: it must end with `/`, with no port, user info, query or fragment, so
`https://ffmpeg.org/releases/` cannot cover `releases-evil/`.

To add a key (the owner or the manager; a shift asks with a Desk question naming the fingerprint):
1. Read the fingerprint from the publisher's own page, never from a mirror or from the file being checked.
2. Add the entry to `projects/<folder>/trust/pinned-keys.json` in the project vault: edit the vault clone on this computer
   directly, or change it from the web, where the change waits for your yes on this computer.
3. Ask the shift to run `aom fetch-pinned` again.

## Adapters: Claude Code, Codex, Direct-model and Mock

### Claude Code adapter

Runs the `claude` CLI in a shift, builds the full environment, and streams the output.

**Environment setup** (per shift). The agent process does **not** inherit the runner's environment; it gets an
allow-list (`PATH`, `LANG`/`LC_*`, `TERM`, `TZ`, proxy and CA variables such as `HTTPS_PROXY` and `SSL_CERT_FILE`, and the
few variables Windows needs to start a process) plus:
- `HOME=~/.aom-runner/agents/<agentId>/home`
- `CLAUDE_CONFIG_DIR=~/.aom-runner/agents/<agentId>/claude`
- `GIT_CONFIG_GLOBAL=~/.aom-runner/agents/<agentId>/home/.gitconfig` (with the commit identity of the shift, see "Commit identity"; never the agent's name)
- `AOM_IPC_URL=http://127.0.0.1:<ephemeral>` and `AOM_IPC_SOCKET=<private unix socket>` (for the `aom` CLI; the CLI
  prefers the socket, because the sandbox has no route to loopback TCP)
- `AOM_SHIFT_TOKEN=<per-shift-token>` (ephemeral, valid only during the shift)
- only the provider credential this runtime is configured with (`CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY`)

`GH_TOKEN`, `GITHUB_TOKEN`, `SSH_AUTH_SOCK`, cloud keys (`AWS_*`, ...) and everything else in the runner's own
environment never reach an agent.

**Session startup:**
```sh
claude -p --resume --include-partial-messages --no-input
  --context-file=/path/to/shift-prompt.md
  --effort=<effort>
  [--model=<model>]
```

The shift prompt includes:
- The card spec, context, requirements, acceptance criteria
- Relevant vault files (project `.md` files, standing orders)
- Previous related decisions from the ledger
- Agent role and permissions
- Org and team context

### Runner 0.1.24: sessions, cache, shifts that start cleanly

**Session id and context size.** Claude's session id is only known after the process printed its first line, which is after
`shift.started` went out. The runner sends it as a late `shift.session` (with the context size: the last call's input +
cache read + cache write tokens) and again every two minutes while it grows, and the end of the shift carries the final size
in `shift.ended.contextTokens`. The server keeps both on the shift row (`runtime_session_id`, `context_tokens`).

**Resume.** A `shift.start` may carry `resumeSessionId`: the agent's own earlier session. The runner checks it against
`<data dir>/sessions.json` and **starts fresh** (and says which in the first `shift.session.resume`) when the session is
unknown on this workstation, belongs to another agent, holds more than 120K context tokens, is more than 4 hours old (counted
from the first shift of that session), or its transcript is gone. Otherwise it passes `--resume`. Claude Code keeps a session
transcript under the project folder of the directory it ran in (`<CLAUDE_CONFIG_DIR>/projects/<directory with every
character that is not a letter or digit turned into "-">/<session id>.jsonl`); a builder that moves from one card worktree to
the next resumes in a different directory, so the runner copies the transcript into the new directory's project folder first
(never overwriting). Spiked with claude 2.1.302: Claude Code also finds the session in another project folder of the same
config dir, so the copy is belt and braces.

**Shell timeout.** Card shifts start Claude with `BASH_DEFAULT_TIMEOUT_MS=660000` (11 minutes) so `aom question --wait` (up to
10 minutes) is not cut off by the shell's default; the hard cap `BASH_MAX_TIMEOUT_MS` stays at 15 minutes. Other kinds keep 5 minutes.

**Prompt cache.** The agent's instructions (`CLAUDE.md`) start with the stable role text (role instructions, core rules,
standing orders, project, boundaries), then the stage-specific outcomes, then this shift's attachments and notes, and end with
the agent's name and seniority, so agents of one role share a cache prefix. Question prompts put the card first and the question
last. Short shifts (question, CEO, DevOps, QA steps) run with `CLAUDE_CODE_PROMPT_CACHE_TTL=5m` (a 1-hour cache write costs
twice the input price and is never read again). Every agent session runs with `--disable-slash-commands`: the account's synced
skills (`anthropic-skills:*`) and the bundled ones add their descriptions to every first call and no agent uses them (verified
with claude 2.1.302: the init message lists 0 skills). The BA's role text leaves out the intake-chat and organisation-design
sections in background shifts, and the sections its kind of shift does not use.

**Before a shift starts.** The runner refuses with `disk_full: ...` (reason `worktree_failed`, which the server backs off on)
when the OS temp folder has under 512 MB or the data folder under 1 GB free; DevOps shifts are exempt, except a conflict
request that needs a scratch clone: it is refused before the clone is made when the request folder's disk has less free space
than the repository's size plus 1 GB (see "DevOps request folders and scratch clones"); the clone itself is made after the
shift is accepted. It checks the Claude login
(`auth_expired`, no penalty, instead of a crashed first shift): the expiry in `~/.claude/.credentials.json` is read and only when
the token expires within 10 minutes does one minimal probe run (which also refreshes it). A card worktree left on its own
`conflict/<ref>-aN` branch is switched back to the card branch when it is clean and the conflict branch has nothing the card
branch lacks; a dirty or ahead worktree is refused with the reason and left alone (a DevOps resolution is never discarded).

**End of a shift.** When the server releases the claim after an accepted report, the runner waits up to 5 seconds for Claude's
result line before stopping the process, so the real usage is recorded and the shift counts as `reported`. The sandbox stubs
(`.gitmodules`, `.bashrc`, ...) are removed only when no other shift of this runner works in the same worktree. A crashed
shift's usage is the sum of its messages (an all-zero error result no longer replaces it).

**Role smoke test.** On every runner start (so after every update) each built-in role goes down its own handoff path with no
call to Claude: its permissions are turned into Claude Code settings (a role without the edit tool must still be able to write
its scratch folder: the reviewer's `--risk-file`, the BA's notes), then its own `aom` command (`handoff --note-file`, `review
approve --risk-file`, `test pass`, ...) runs as the real `bin/aom` shim with the environment of the role's sandbox against the
runner's IPC server, which answers it as a dry run. The result goes to the server as `role.smoke`: a failed role gets no work on
this workstation until a later run passes, and one desk alert names the role and the reason. (`aom` runs outside Claude Code's
shell sandbox by design, so the bubblewrap boundary itself is covered by `claude-sandbox-real.test.ts`.)

**Errors to the server.** `unhandledRejection` is logged and reported and the runner keeps running; `uncaughtException` is
reported and the process exits. A failed shift handler is reported too. `runner.error` carries a signature, the first line of
the message with paths, ids and secrets masked, a stack of function names with file basenames, the version and a short context
label, never a prompt, card text or client code. The server keeps one row per signature with a counter in `runner_errors`
(`GET /api/platform/runner-errors`, super admin).

### Direct-model adapter: provider API keys (runner 0.1.45)

The `direct-model` runtime calls a model provider's API from this workstation with the Vercel AI SDK: Anthropic's API, OpenAI, Google Gemini, and one OpenAI-compatible endpoint (OpenRouter, Ollama, LiteLLM, LM Studio). It is for conversation: Discovery and Boardroom turns (facilitator, CEO proposals, personas, the Chair, the minutes) and plain chats. It has no shell, no edit tool and no files, so it never runs a card or a shift. It announces the `direct-model:1` capability and always reports the runtime (`available: false` until a key is stored).

**Setting a key.** In **Settings > AI accounts > Model keys** (before GWP-813 this was under Workstations > Model providers): the owner of the workstation pastes the key (and, for an OpenAI-compatible endpoint, the base URL such as `http://localhost:11434/v1`; the key is optional for a local Ollama or LM Studio; extra model ids can be added for any provider). The browser encrypts the key with this runner's public key (RSA-OAEP, the workstation sealing key that target secrets use too, so a key longer than 190 bytes is refused) and the server only relays the ciphertext in the `provider.key.set` command and empties it once the runner has answered. **Remove** sends `provider.key.clear`. There is no command-line form on purpose: the key never needs to be typed into a shell.

**Where it lives.** `secrets/providers.json` (mode 0600, in the 0700 `secrets/` folder, never readable by agents): per provider the ciphertext, the base URL and the extra model ids. The plain key is decrypted in memory when a turn needs it and registered with the redaction registry (also after a restart), so it does not appear in `logs/`, in a tool summary or in an error text. The server learns only provider names, model ids, the endpoint's host and a short problem text: `RuntimeInfo.providers` in `hello` and `runtimes.report`. Models offered: the built-in list per provider, the extra ids, and for the compatible endpoint the list from its `/models` (cached ten minutes).

**What a call does.** The turn's `chat.start` carries the model (`provider:model`) and, for a session turn, its purpose. The runner sends the instructions (the same room text as for Claude Code, written for tools) and the message, and runs at most 12 model calls with a 5-minute limit; each `aom` verb the purpose allows is a tool that goes through the runner's IPC with the turn's token and is checked by the server like an `aom` call from Claude Code. Plain chats keep their earlier messages in `direct-chats/<id>.json` (0600). Data goes from this workstation straight to the provider; Guildwise's servers never see the key or the traffic.

**Troubleshooting.** "X is not set up on this workstation": add the key. "X refused the API key (HTTP 401)": the key is wrong or expired, replace it. "does not know this model (HTTP 404)": the id is not available to this key, or the endpoint does not serve it. A model that is not in the built-in list needs its id added under **Model providers**. Costs of models without a price in the table show as "cost unknown".

### Codex CLI runtime

The `codex` runtime runs OpenAI's Codex CLI (`codex exec`) for card shifts and chats, in Codex's own OS sandbox. It is registered **only when the `codex` binary is found** when the runner starts (on `PATH` or at `runtimes.codex.bin`; installing it later needs a runner restart) and it is reported in `hello` and `runtimes.report` like the other runtimes: version, `available`, `sandbox` (`enforced` or `unavailable` with the reason in `sandboxReason`) and `auth` (`expired` when nobody is signed in). A Codex agent is hired like any other (runtime `codex`, model `gpt-6.1-sol`, ...); the server accepts it when the workstation reports it available and the role is one its sandbox can confine (below).

**Requirements.** Linux (WSL2) or macOS (native Windows is not supported by this adapter); `codex` 0.163.0 or newer (`npm i -g @openai/codex`, or the standalone/Homebrew install); on Linux bubblewrap (`apt install bubblewrap`) or user namespaces for Codex's bundled helper. The runner proves the sandbox works with `codex sandbox -- true` under the same profile sessions use (cached ten minutes); when it does not start the runtime reports `sandbox: unavailable` with Codex's own error and **refuses every session**. There is no `off` or `best_effort` mode and no unsandboxed acknowledgement for Codex.

**Sign-in.** `authMode: "login"` (default): run `codex login` as the runner user (ChatGPT sign-in, or `codex login --with-api-key`) with the **file** credential store, so `~/.codex/auth.json` exists (a login kept only in the OS keyring is not found; use `cli_auth_credentials_store = "file"` in `~/.codex/config.toml` and log in again, or use an API key). Each session gets a **private 0600 copy** of that file in the agent's own Codex home; a refreshed login (newer `last_refresh`) is written back to the owner's file when the session ends. Several agents refreshing a ChatGPT login at the same moment can invalidate each other's refresh token (it rotates): `authMode: "api_key"` avoids that. `authMode: "api_key"`: `apiKey` goes to the codex process as `CODEX_API_KEY` (codex reads it only for `exec`) with `forced_login_method = "api"`; no login file is read and none is left in the agent's home. A failed login (HTTP 401, expired refresh token) ends the session with `authFailed` (the shift is put back, not counted as a crash) and the runtime reports `auth: expired` until `auth.json` changes or a session works. Cost: the usage of a ChatGPT plan is not billed per token.

**Flags and files (codex-cli 0.163.0).** Verified on 2026-10-23 against the sources at github.com/openai/codex tag `rust-v0.163.0` (`codex-rs/exec/src/cli.rs`, `exec_events.rs`, `lib.rs`; `codex-rs/utils/cli/src/shared_options.rs`; `codex-rs/core/config.schema.json`), the documentation at developers.openai.com/codex (auth, skills, AGENTS.md, security, permissions, config reference; the site now redirects to learn.chatgpt.com/docs), and by running the real binary (`codex exec --help`, `codex debug models`, `codex sandbox`, `codex execpolicy check`, and the opt-in `apps/runner/test/codex-real.test.ts` against a fake Responses API):

```
codex exec --json --skip-git-repo-check --strict-config --color never --cd <worktree> --model <id>
      -c approval_policy="never" -c default_permissions="aom" -c permissions.aom={...}
      -c shell_environment_policy={inherit="none", set={...}} -c allow_login_shell=false
      -c web_search="disabled|live" -c cli_auth_credentials_store="file" -c project_doc_max_bytes=1048576
      -c skills={bundled={enabled=false}} -c analytics/feedback/history off [-c model_reasoning_effort=<effort>]
      [resume <thread id>] -        # the prompt is read from stdin (`-`): never in argv or `ps`
```

- `--json` prints one JSON event per line: `thread.started {thread_id}` (the session id to `resume`), `turn.started`, `item.started|updated|completed` (`agent_message`, `reasoning`, `command_execution`, `file_change`, `mcp_tool_call`, `web_search`, `todo_list`, `error`), `turn.completed {usage}`, `turn.failed {error}` and `error {message}` ("Reconnecting..." retries are ignored). Codex does not stream tokens: a reply arrives whole, so a chat gets it as one `delta`. `exec` never asks for approval (headless default `never`, set anyway); a request to run something unsandboxed (`sandbox_permissions: require_escalated`) is refused, which the real-binary test checks.
- `--sandbox` is **not** used: Codex does not combine `sandbox_mode` with permission profiles. `--strict-config` makes a key this Codex version does not know an error instead of a silently weaker sandbox. `--dangerously-bypass-approvals-and-sandbox`, `--oss`, `--profile`, `--add-dir` and `--worktree` are never passed. Every `-c` value is TOML, so the whole per-session policy travels in argv and the agent's Codex home holds only state shared by its sessions.
- **Models.** `gpt-6-luna` (small), `gpt-6.1-sol` (medium), `gpt-6-astra` (large) from `codex debug models`; efforts `low|medium|high|xhigh|max` (`ultra`, automatic delegation, is not offered). Other ids can still be set on an agent and are passed through.
- **Codex home** `agents/<id>/codex` (`CODEX_HOME`): `AGENTS.md` (the agent's instructions, written by `writeInstructions` from the same shared renderer text as `CLAUDE.md`, nothing forked), `auth.json` (private copy), `rules/aom.rules`, `sessions/` and Codex's state databases. The owner's `~/.codex` (config, skills, AGENTS.md, rules) is never read. Codex also reads an `AGENTS.md` in the repository, as Claude Code reads a `CLAUDE.md`.
- **Skills.** Granted skills (`grantedSkills`) are written by `materializeSkills` into `agents/<id>/home/.agents/skills` (Codex's USER scope, under the agent's private `HOME`), replacing the folder each session; nothing is written into the worktree. Codex has no switch for the repository's own `.agents/skills` (REPO scope), so those load too; Codex's bundled skills are turned off.
- **Environment.** The codex process gets the allow-listed variables (`PATH`, locale, proxies, certificates), the session's variables (`HOME` private, `AOM_*`, caches), `CODEX_HOME` and, in `api_key` mode, `CODEX_API_KEY`: nothing else of the runner's environment (no `GH_TOKEN`, ssh agent, cloud keys, the runner token). The **shell** Codex starts for the agent gets exactly the session's variables (`inherit = "none"` plus `set`), without `CODEX_*`. Codex strips variables named `*KEY*`, `*SECRET*`, `*TOKEN*` by default; `set` is applied afterwards, so `AOM_SHIFT_TOKEN` arrives (checked). `allow_login_shell = false` keeps `/etc/profile` from rewriting `PATH`.

**The sandbox profile.** A permission profile named `aom`, built per session (`codexPermissions` in `adapters/codex.ts`): the filesystem is **deny by default** (`:minimal` system read, then only the paths below), the network is off. Paths granted: write: the working folder (the worktree, or read-only for a role without `edit` and for chats), the agent's private home, scratch and temp folder, the shared package caches, `/tmp/.dotnet`, the pnpm lock folders `/tmp/pnpm-*-locks-<uid>` (when they pass the ownership check); read: the toolchain folders (Node install, `toolchainPaths`), the runner's `bin/` and the `aom` script's folder, the codex install, the vault folder, reference repositories (their `.env`, `*.pem`, `id_*`, ... files denied), NuGet's fallback folder; for a role that commits, the worktree's git admin folder (`.git/worktrees/<name>`), `objects`, `refs` and `logs` of the main repository, writable; its `config` and `hooks` stay read-only. Everything else, including the owner's home, the runner's data directory with its token and secrets, other agents' folders, `~/.ssh` and **this agent's own Codex home with `auth.json`**, does not exist for the shell (checked with the real binary).

**The `aom` command.** Inside Codex's network-restricted sandbox a Unix socket cannot be connected (`connect()` fails with EPERM, checked on 0.163.0) and loopback is a separate network namespace, so the sandboxed shell cannot reach the runner. `rules/aom.rules` therefore holds `prefix_rule(pattern=["aom"], decision="allow")`: Codex runs a standalone `aom ...` command **outside the sandbox without asking**, the same way Claude Code's excluded `aom` runs (and with the same hint: run `aom` as its own command, not in a pipe or after `cd`). A compound command that contains anything else stays sandboxed. The rules file also forbids (`decision="forbidden"`) the role's denied shell patterns that are plain command prefixes, `git push`, `git reset --hard`, `git stash drop|pop|clear` and, except for builders, `git rebase|checkout|switch`; this is defence in depth, the structure above (no network, no credentials, read-only `.git` config) is what holds.

**Parity with the Claude Code adapter.**

| Guarantee | Claude Code | Codex runtime |
| --- | --- | --- |
| Private `HOME`, own config dir | `HOME`, `CLAUDE_CONFIG_DIR` in `agents/<id>` | `HOME` and `CODEX_HOME` in `agents/<id>`; the owner's `~/.codex` never read |
| Runner environment kept out | allow-listed env, `inheritEnv: false` | same for the codex process; the shell gets only the session's variables |
| Credentials | per-agent copy of `.credentials.json`, or a token | per-agent 0600 copy of `auth.json`, or `CODEX_API_KEY`; hidden from the shell |
| Writes only in the worktree, scratch, home, tmp | `denyWrite` / `allowWrite` | deny-by-default profile: same areas |
| Reads | `/home` hidden, allow-list of toolchain, reference and vault folders | whole filesystem hidden except `:minimal` and the allow-list (stricter than a blocklist) |
| Secret files denied (`.env`, keys) in reference repositories | per-file masks | deny globs, **fixed when the process starts**: a file created later is not covered |
| Network | domain allow-list (registries, git hosts, per-shift target host) | **off**: no `npm install` or `git fetch` from the shell; no per-domain list (Codex's proxy is not used). Packages must already be in the shared caches or the repository |
| `aom` over IPC | Unix socket allowed through the sandbox | `aom` runs outside the sandbox by an `allow` execpolicy rule (above) |
| Git: commit in the worktree, no push | yes; hooks and config of the main repository read-only | same: commit works, `config` and `hooks` read-only; no network, so no push; git prints a harmless `packed-refs.lock` warning |
| Denied shell patterns | permission rules | execpolicy `forbidden` prefix rules for plain prefixes (best effort); the structure holds |
| Chat shell limited to `aom` | `Bash(aom:*)` | **not limited**: the chat shell is any command, in a read-only, network-less, allow-listed sandbox |
| Web | `WebFetch`/`WebSearch` per role | Codex's hosted web search only, for roles with `web`; the shell has no network |
| MCP servers (plugins, Jira intake) | granted per role | **none** |
| Per-role path scopes (writer, architect) | `Edit(...)` globs | native profile: refused (not proven); harness sandbox: the runner's write scope (see "Path-limited edit") |
| Browser roles (Unix sockets) | opt-in | refused |
| DevOps guard, DevOps profile | yes | refused |
| CEO profile | yes (restricted and full power) | restricted in the runner's harness sandbox (aom-only shell); refused in Codex's own sandbox, naming a shell limited to aom |
| Token cost | priced from `DEFAULT_MODEL_PRICES` | **cost unknown** |

**Restrictions chosen (nothing is weakened; where parity is not possible the role stays on Claude Code).** The runner refuses to start (`codex_role_refused: ...`) and the server refuses to hire or move an agent onto the runtime (`runtime_not_for_role`, from `codexRoleProblem` in shared) for: the DevOps engineer where Codex runs in its own sandbox (the runner cannot put its safety box and command guard around it, so its approval ceiling, worktree protection and grant folders cannot be held; the refusal names them and the way out: `runtimes.codex.sandbox: "harness"` or another runtime; in the harness sandbox DevOps runs in the runner's safety box, see "DevOps on every runtime and backend") and the CEO where Codex runs in its own sandbox (it cannot limit the shell to aom; in the runner's harness sandbox the CEO runs restricted); roles with no `shell` tool where Codex runs in its own macOS sandbox (it always has a shell there; in the runner's harness sandbox they run, Q68); roles with `browser` (the tester); roles that may edit only some paths (`writableGlobs`, the writer and the architect) when Codex runs in its own profile (in the runner's harness sandbox they run, see "Path-limited edit"); the DevOps guard and read-only scans; the BA intake chat (needs the Jira MCP tool). The CEO chat offers Codex models (restricted profile; full power needs Claude Code on a Claude model). The runtime is also refused whenever its sandbox self-test fails or nobody is signed in. What remains: the builder, the reviewer, the planner, the pre-reviewer, the BA's tasks and chats, and custom roles with a shell and no path or browser needs.

**Usage and cost.** `turn.completed.usage` (`input_tokens` includes the cached part; `cached_input_tokens`, `cache_write_input_tokens`, `output_tokens`, `reasoning_output_tokens` is part of the output) becomes `Usage` with `inputTokens` the non-cached part and `model` `codex:<model>`. `CODEX_MODEL_PRICES` in shared is empty: a Codex turn is costed 0 and flagged `isCostUnknown` ("Cost unknown for N turns" in Discovery and the Boardroom), never priced like a Claude model. Card shifts show 0 for it (the shift ledger has no unknown flag yet).

**Known gaps.** The repository's own `AGENTS.md` and `.agents/skills` are loaded by Codex (no switch). A plain clone (not a linked worktree) cannot commit: its `.git` is inside the writable root and Codex keeps it read-only. `resume` works by thread id, but the supervisor's "continue this agent's session" decision reads Claude transcripts, so a shift always starts a new thread unless the caller passes a `resumeSessionId` from a chat. A Codex login shared by several agents can lose a refresh-token rotation (use an API key). Codex's own stderr is shown only in the failure text, cut to 1000 characters.

**Tests.** `apps/runner/test/codex-adapter.test.ts` (a fake `codex` script that records argv, environment, cwd, stdin, `AGENTS.md`, skills and rules: argv, env allow-list, instructions, skills, stream parsing, usage, exit and auth mapping, role refusals, registration only when the binary exists); `apps/runner/test/codex-real.test.ts` (opt-in, `AOM_CODEX_REAL_BIN=/path/to/codex`: the real binary against a fake local Responses API, checking the sandbox, the shell environment, the `aom` exclusion, git, skills discovery and the event parser); `packages/shared/test/codex-runtime.test.ts`; `apps/server/test/codex-runtime.test.ts`.

### Codex in the runner's harness sandbox (0.1.55)

On Linux and WSL2 the Codex runtime now runs inside the runner's own sandbox, the one the Gemini CLI and opencode use: bubblewrap around the whole CLI, the network only through the runner's egress proxy (domain allow-list, the owner's private endpoints), and the model key added upstream by the proxy so it never exists in the box. `runtimes.codex.sandbox` is `auto` (default: harness on Linux, Codex's own permission profile on macOS), `harness` or `native`; `extraAllowedDomains` adds hosts the CLI and its shell may reach. The native profile above is unchanged and is still what macOS uses.

- **How it is started.** Inside the box Codex runs with `sandbox_mode = "danger-full-access"` (the box is the confinement; a second sandbox cannot nest) and `openai_base_url` pointing at the proxy's `/openai` route, which injects the API key. A ChatGPT login (`authMode: "login"`) goes to `chatgpt.com`, `auth.openai.com` and `api.openai.com` through the proxy's allow-list instead. In login mode `forced_login_method` is not set (it would break an API-key login stored in `auth.json`).
- **Shell shim.** Codex starts `/bin/bash` by absolute path, so the box's bash is replaced by the runner's shell shim, which hides the login files from the agent's commands (`shellOverride`; the CLI itself starts through `REAL_SHELL_IN_BOX`). The agent's own Codex home with `auth.json` is therefore not readable by the commands it runs, as in the native profile.
- **Network for the agent's commands.** Now through the proxy: `npm install`, `git fetch` and package registries work for hosts on the allow-list (a Codex agent no longer has "no network"); there is still no push (no credentials in the box, `config` and `hooks` read-only).
- **Roles (Q68, 0.1.56).** `runtimeRoleProblem` refuses the DevOps engineer on Codex (naming the approval ceiling, worktree protection and grant folders): in its own sandbox for that reason, and in the harness sandbox for its tool form (GWP-576, see "DevOps on every runtime and backend"), the CEO where Codex runs in its own sandbox (a shell limited to aom; in the harness sandbox it runs restricted), roles with `browser` (Unix sockets are not opened), and roles that may write only some paths (`writableGlobs`) outside the harness sandbox (inside it they run with the runner's write scope, see "Path-limited edit"). Roles with no `shell` tool (the read-only analyst, researcher, checker, scout and curator) now run on Codex **in the harness sandbox**, because the box's shell is limited to `aom` (see "Codex without a shell" below); Codex's own macOS profile always has a full shell, so there they stay on Claude Code (`runtimeRoleProblem(..., { harness: false })`, the runner passes where it runs; the server does not know and lets the role through). The hire dialog and the runner agree (`codex_role_refused`).
- **Codex without a shell (Q68).** A role without the `shell` tool, and every chat, gets `aomOnlyShell` in its `HarnessLaunch`: the shim that is the box's `bash` (and `sh` where it links to bash) first checks the command. It runs only `aom` and its arguments, written as plain words or in quotes without expansion: no `;`, `&&`, `||`, `|`, `&`, redirection, `$`, backtick, subshell, glob, brace, `~`, comment or newline, no `$`, backtick, backslash or `!` inside double quotes, and not `aom-env`, `/usr/bin/aom`, `env aom` or `cd . && aom`. Any other way of starting the shell (`bash` with no command, an option such as `-x` or `--rcfile`, extra arguments, a script outside the runner's own `bin` folder) is refused with exit status 126 and the message "this agent may run only the aom command in the shell". The runner's own scripts still start (`#!/usr/bin/env bash` helpers, from a read-only folder named `bin`). This is the box's doing, not Codex's: its own rules cannot be trusted to hold (`aomOnlyShell` in `RUNTIME_GUARANTEES` is true for Codex only with `aomOnlyShellNeedsHarness`). Proved by `aom-only-shell.test.ts` in the real bubblewrap box (a Codex-style `/bin/bash -lc`, `/usr/bin/bash`, `/usr/bin/env bash`; a role with a shell keeps a full one). `aom file read|list` (the Codex CEO read box) is an ordinary `aom` command for the shim: nothing else is let through.

Parity changes in harness mode (rows not listed are as in the table above):

| Guarantee | Codex, native profile (macOS) | Codex, harness sandbox (Linux, 0.1.55) |
| --- | --- | --- |
| Network | off | egress proxy with the domain allow-list, extra hosts and private endpoints |
| `aom` over IPC | `allow` execpolicy rule runs it outside the sandbox | the IPC socket is bridged into the box (socat), `aom` runs inside |
| Credentials | `auth.json` hidden by the profile | API key held by the proxy; `auth.json` hidden from the shell by the shim |
| Secret files in reference repositories | deny globs fixed at start | the box shows only its read allow-list, with the same secret-file list masked |
| Denied shell patterns | execpolicy `forbidden` prefix rules | the same rules file, plus the box (no credentials, no push) |
| Token cost | priced (below) | priced (below) |

**Shift resume.** A shift that is put back resumes its Codex session: the runner reads the thread id from `thread.started`, and `codex exec resume <thread>` continues it. Before resuming, `sessions/codex-rollout.ts` checks the agent's `CODEX_HOME/sessions/YYYY/MM/DD/rollout-*-<id>.jsonl` (the transcript) and starts fresh, saying which in `shift.session.resume`, when the file is missing, belongs to another working folder, or the agent's session list does not name it. `sessions.json` records the runtime with each session, so a Claude id is never passed to Codex or the other way round.

**Token cost.** `CODEX_MODEL_PRICES` in `packages/shared/src/models/codex.ts` (USD per million tokens: `gpt-6-luna` 0.1/0.5, `gpt-6.1-sol` 2/10, `gpt-6-sol` 2/10, `gpt-6-astra` 10/50; cached input at the listed cache rate, no cache-write charge) prices Codex turns; a model not listed is still "cost unknown" (0, flagged), never priced as another model. A ChatGPT plan login carries the same API-equivalent figure the Claude Code subscription does. An Owner-set price for a model wins (see the cost notes in ARCHITECTURE 38.11).

**Tests.** `apps/runner/test/codex-adapter.test.ts` and `harness-sandbox.test.ts` (a fake `codex`: argv, environment, proxy route, shim), `codex-resume.test.ts` (rollout reader and resume decisions), shared `codex-runtime.test.ts` (prices), and the opt-in `codex-harness-real.test.ts` (set `AOM_CODEX_REAL_BIN=/path/to/codex`, needs bubblewrap and socat): the real 0.164.0 binary against a fake Responses API in the real box. It checks that the key is added by the proxy and absent from the box, that a command cannot read `auth.json`, that a non-allow-listed host is refused, and that `resume` continues the thread.

### Claude Code on Bedrock, Vertex AI or a gateway

The same adapter, harness and sandbox as Claude Code on a subscription; only the model backend changes. An agent's model is `bedrock:<model id>`, `vertex:<model id>` or `gateway:<model id>` (the part before the first colon is the backend). The credential is entered under the workstation's (or the organization's) Model providers, sealed in the browser to the runner like a provider key, kept in the provider store and put into **that agent's Claude Code process only**; it is in the redaction registry (logs, activity, errors) and never in the agent's shell, because the sandbox hides the process environment of the CLI from commands.

| Backend | Credential fields | Claude Code environment set for the process |
| --- | --- | --- |
| Amazon Bedrock | region; a Bedrock API key (bearer token), or access key id, secret and optional session token, or an AWS profile of this workstation, or an IAM role to assume with the access key (see "Renewing AWS keys" below) | `CLAUDE_CODE_USE_BEDROCK=1`, `AWS_REGION`, `AWS_BEARER_TOKEN_BEDROCK` or `AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY`/`AWS_SESSION_TOKEN` |
| Google Vertex AI | project id, region, service-account JSON | `CLAUDE_CODE_USE_VERTEX=1`, `ANTHROPIC_VERTEX_PROJECT_ID`, `CLOUD_ML_REGION`, `GOOGLE_APPLICATION_CREDENTIALS` (the JSON is written 0600 in the runner's secrets folder for that session, which no agent shell can see, under a random name, and removed when the session ends or fails to start; the runner also removes any `vertex-*.json` left in that folder when it starts) |
| Anthropic-compatible gateway | base URL, token or API key (optional) | `ANTHROPIC_BASE_URL` (a trailing `/v1` is removed, on save and on use: Claude Code adds `/v1/messages` itself), `ANTHROPIC_AUTH_TOKEN` or `ANTHROPIC_API_KEY`; with no token saved, `ANTHROPIC_AUTH_TOKEN=no-token` (a placeholder, never stored or reported, so Claude Code does not ask for a login); `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS=1` |

All three also set `ANTHROPIC_MODEL` and the `ANTHROPIC_DEFAULT_OPUS_MODEL`/`SONNET`/`HAIKU` pins to the chosen id (so Claude Code's own small-model calls do not name a model the backend lacks) and `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1`. The subscription login of the workstation is not used for such a run. Variable names are Claude Code's documented settings (code.claude.com, Amazon Bedrock, Vertex AI and LLM gateway pages), checked against the real `claude` binary talking to a fake gateway (`apps/runner/test/claude-backend-real.test.ts`, opt-in); Bedrock and Vertex themselves were **not** called (no cloud account), only their environment contract was checked.

**Renewing AWS keys (GWP-561).** Besides the stored keys, a Bedrock credential can name where the runner gets temporary keys itself, on the workstation, and renews them before they expire, so a DevOps session longer than one key lifetime keeps working without pasting new keys. The source follows from the fields (Settings > AI accounts > Model keys > Amazon Bedrock):

| Fields | Source | How the runner gets the keys |
|---|---|---|
| a Bedrock API key, or an access key pair (optional session token) | stored keys (as before) | read from the store for every request |
| **AWS profile on this workstation** (`awsProfile`), keys and role left empty | a profile of the runner user's AWS config: static keys, `sso_session` / AWS SSO, `role_arn` + `source_profile`, `credential_process` | runs `aws configure export-credentials --profile <name> --format process` (AWS CLI v2, 2.9 or later) as a child of the runner, with an argument list, a 30-second limit and a minimal environment (never an `AWS_*` key or `AWS_PROFILE` of the runner) |
| an access key pair and **IAM role to assume** (`roleArn`), optional **External id** (`externalId`) | the role, assumed with the stored key pair | one STS `AssumeRole` call (`https://sts.<region>.amazonaws.com/`, SigV4 service `sts`, 1 hour, session name `aom-runner-<shift>`) |

Set up a profile as the user the runner runs as (`aws configure sso --profile dev`, then `aws sso login --profile dev`); the runner reads that user's `~/.aws`, never the box. An organization's credential cannot name a profile (a workstation's profile is not the organization's): use an access key with a role to assume. The keys are kept in runner memory until 5 minutes before they expire (keys without an expiry: 15 minutes), one fetch at a time, a failure is not kept (the next request tries again), and an AWS answer 401 or 403 `x-amzn-errortype: ExpiredToken…` drops them so the next request fetches new ones. The temporary keys are registered for redaction. The profile name and role ARN are inside the sealed credential, like the keys. Nothing of this enters a box: no key, profile file or SSO cache is mounted or put in its environment (`AWS_PROFILE`, `AWS_DEFAULT_PROFILE`, `AWS_CONFIG_FILE`, `AWS_SHARED_CREDENTIALS_FILE`, `AWS_ROLE_ARN`, `AWS_ROLE_SESSION_NAME` and the key variables are removed from it). The first keys are fetched before the DevOps box starts, so a source that fails stops the start with `could not start the DevOps box on Bedrock: Bedrock credentials (<source>): <reason and fix>`; during a session the route answers 502 `the runner's model route could not get the model credential: Bedrock credentials (<source>): <reason and fix>`. The reasons name the owner's fix: the AWS CLI is missing or older than 2.9; the profile is not in the runner user's AWS config; the AWS SSO login has expired (`aws sso login --profile <name>` as the runner's user); AWS refused the role (trust policy, external id, `sts:AssumeRole` permission); the stored base key is invalid or its session token expired; STS could not be reached. No message holds a key or the CLI's output (an unknown CLI failure quotes the first line of its error output, redacted, at most 200 characters). Every other role on Bedrock (unboxed or path-limited sessions) gets the source's keys once, at its start, in its process environment as stored keys are (never `AWS_PROFILE`), and they are not renewed during that session: they last as long as the source issues them (an SSO role usually 1 to 12 hours, an assumed role 1 hour). Choose a session duration longer than the longest shift. A change to the profile or role takes effect at the next shift; a change to a stored key at once, as before.

Roles: every role Claude Code can take. The CEO runs here in its restricted profile only (its actions through `aom ceo ...` and the same server checks); full power needs a Claude model, since the full-power box's model route does not carry a backend model yet. The DevOps engineer runs on a gateway (a local model behind one included) or on Bedrock in the runner's safety box: the model proxy adds the gateway's token outside the box. On Bedrock the box's Claude Code skips its own Bedrock auth (`CLAUDE_CODE_SKIP_BEDROCK_AUTH=1`) and sends a one-session bearer to the route at `ANTHROPIC_BEDROCK_BASE_URL` in exactly one header (GWP-560, `BEDROCK_BOX_AUTH`): `x-api-key` through `ANTHROPIC_CUSTOM_HEADERS`, as the Claude Code gateway documentation gives for a credential in its own header, and as observed on devbox with Claude Code 2.1.332 (the fallback, `authorization: Bearer` through `ANTHROPIC_AUTH_TOKEN` with skip-auth kept, is built and tested but not shipped; `AWS_BEARER_TOKEN_BEDROCK` is never put in a box). The route admits only that header and refuses a request that also carries the other one (401, with a stderr line naming the headers, never a value); it checks the bearer, filters the request (the Bedrock body format), and signs it outside the box with AWS SigV4 (access key pair, with a session token for temporary credentials) or adds the Bedrock API key. The credential is read again from the store for every request, so a key or session token saved during a shift is used at once, without restarting the box; the region (and an own endpoint) is fixed per shift. Not carried yet: a model named by an ARN (use the model or inference profile id), and the count-tokens call (Claude Code estimates locally). The route allows the two invoke paths of the session's model with its id as is and %-encoded: Claude Code 2.1.332 sends the colon of the id as is (`…-v1:0/invoke-with-response-stream`, seen on devbox). On Vertex AI (GWP-522) the box's Claude Code skips its own Google auth (`CLAUDE_CODE_SKIP_VERTEX_AUTH=1`), gets the project and region (`ANTHROPIC_VERTEX_PROJECT_ID`, `CLOUD_ML_REGION`), `CLAUDE_CODE_DISABLE_MODEL_ACCESS_FALLBACK=1`, and a one-session bearer (as `ANTHROPIC_AUTH_TOKEN` and `ANTHROPIC_CUSTOM_HEADERS: x-api-key: ...`) for the route at `ANTHROPIC_VERTEX_BASE_URL` (`/vertex`). The route allows only `:rawPredict` and `:streamRawPredict` of the pinned model (its id as is and %-encoded) and `count-tokens:rawPredict`, in the session's project and region; it filters the Vertex body (`anthropic_version: vertex-2023-10-16`) and adds an access token the runner mints from the service account in memory (scope cloud-platform). The token is refreshed on demand 5 minutes before it expires, so a job longer than an hour keeps working; an upstream 401 drops it. A mint failure is a 502 `the runner's model route could not get the model credential: Vertex AI access token: <reason>`, never the credential. The first token is minted before the box starts, so a refused key fails the start with that reason. A boxed Vertex session writes no key file (`writeVertexKey` serves unboxed sessions only). See "DevOps on every runtime and backend". **Warning shown in the UI:** non-Claude models behind a gateway may follow Claude Code's tools and instructions less reliably, and Anthropic does not support that setup. Cost: priced from the model id when it is a known Claude id, otherwise unknown. With the workstation override on (GWP-462), the server marks the spec with `workstationOverride`, and `backendRoleProblem` lets exactly that pair through for the CEO and DevOps. The CEO then runs restricted (no full power on a backend model). DevOps is still judged by `devopsWorkProblem` and the adapter's start and chat guards, which do not read the override. On a gateway, Bedrock or Vertex AI its requests run in the inner and outer box, and its chats, scans and release prep are refused. The override never puts a backend credential into a DevOps session outside the box. Nothing falls back to Claude.

**Workstation override (GWP-462).** `workstations.model_override` (event `WorkstationModelOverrideSet`, `PUT /api/workstations/:id/model-override`, owner only) runs every agent of the workstation on one backend and model. The server applies it with `resolveRoute` (`packages/shared/src/models/workstation-override.ts`) in `agentSpecFor` for every start and with `effectiveAgentRow` in every dispatch gate; agent rows are never written. A card's or chat's model choice wins only when `accountForAgent` says the workstation can run it now. The runner refuses a plain Claude model on the main account with no Claude credential at all (`claude_not_signed_in`) before `claude` is spawned. Runner message `workstation.override.local` (installer request, applied once and only when no override is set) is accepted by the server. **Warning shown in the UI:** non-Claude models behind a gateway may follow Claude Code's tools and instructions less reliably, and Anthropic does not support that setup. Cost: priced from the model id when it is a known Claude id, otherwise unknown.

### Gemini CLI runtime

The `gemini` runtime runs Google's Gemini CLI (checked against `@google/gemini-cli` 0.65.0) for card shifts and chats. It is registered **only when the `gemini` binary is found** and is `available` only where the runner's own sandbox runs (Linux or WSL2 with bubblewrap and `socat`, or macOS with `/usr/bin/sandbox-exec`); there is no unsandboxed mode. See "Sandbox parity of the other runtimes" below for the sandbox.

```
gemini -p '' --output-format stream-json --approval-mode yolo --skip-trust -e none --allowed-mcp-server-names aom-no-mcp-server --model <id>
       [--resume <session uuid>] --admin-policy <policy.toml> --include-directories <readonly dirs>      # prompt on stdin
```

- `--approval-mode yolo` is required headless (there is nobody to approve); the safety is the sandbox and the admin policy, not the CLI's prompts. `--skip-trust` stops the folder-trust prompt. The CLI's own sandbox options (seatbelt, docker, podman, runsc, lxc) are **not** used: the runner's bubblewrap wraps the whole CLI.
- `--admin-policy` is the policy tier above user and workspace settings, so nothing in the repository or the owner's folder can override it: the role's allowed `aom` command and the role's denied shell prefixes (`git push`, ...) as `commandPrefix` rules; a role with no shell tool gets a shell restricted to `aom`.
- Output: one JSON event per line: `init {session_id, model}`, `message`, `tool_use`, `tool_result`, `error`, `result {status, stats}`. `stats.input` is the non-cached prompt, `cached`, `output_tokens`; usage is `gemini:<model>`. Other lines (startup notes) are ignored.
- **Sign-in.** `login`: the owner's login (`gemini-credentials.json`, the encrypted file store whose key derives from hostname and user, or the legacy `oauth_creds.json`; the OS keychain is not read, set `GEMINI_FORCE_FILE_STORAGE` by signing in with the file store) is **copied into a private `GEMINI_CLI_HOME`** per agent and a refreshed copy (newer file) is harvested back when the session ends, so parallel agents cannot clobber each other's rotated token. Inside the box the login files are hidden from the agent's shell. `api_key`: the stored `google` key; it never enters the sandbox, the egress proxy adds `x-goog-api-key` on a route and the CLI is pointed at the proxy with `GOOGLE_GEMINI_BASE_URL`. An unsigned or expired login ends the session with `authFailed` and the runtime reports `auth: expired`. A quota message ("Your quota will reset after 3h5m20s") is a usage limit with that reset time, not a crash. **Login files and the agent's tools (0.1.56).** The admin policy has a rule at priority 990 that denies the file tools (`read_file`, `read_many_files`, `list_directory`, `glob`, `grep_search`, `write_file`, `replace`) and the shell any call whose arguments name `oauth_creds`, `gemini-credentials` or `google_accounts`; the tokens are registered with the redaction registry. A login found in the agent's home after a session goes back to the owner only if it parses, is the same account (same refresh token and id-token subject, scopes not wider), has no unexpected fields and an expiry not more than two hours ahead; the owner's file keeps its form (an encrypted `gemini-credentials.json` is sealed again in its own layout, a plain file is never put in its place) and the copy and hand-back run under a lock folder beside the owner's login (`<file>.aom-lock`, as for Codex). A private copy that fails the checks is replaced by the owner's. The policy rule uses the policy engine's `argsPattern`; it was written from the CLI's documented policy format and not run against a real gemini in this change (the opt-in `gemini-real.test.ts` still has to be run on a machine with the binary).
- **Session settings (GWP-698).** The CLI takes a system settings or system defaults file (`GEMINI_CLI_SYSTEM_SETTINGS_PATH`, `GEMINI_CLI_SYSTEM_DEFAULTS_PATH`) only from a folder owned by root and skips it otherwise (`Security Warning: Skipping system defaults file ...`), so the runner never hands a session its settings that way: without its auth type the CLI guessed one from the environment (`gateway` from `GOOGLE_GEMINI_BASE_URL`, none for a Google account) and ended with exit code 41. Each session's **whole** settings (the shared settings, its auth type, its own `GEMINI.aom-<key>.md` first in `context.fileName`) are written to `<GEMINI_CLI_HOME>/aom-sessions/<key>/settings.json`. On Linux/WSL that file is bound read-only over the user file `<GEMINI_CLI_HOME>/.gemini/settings.json` in the session's own bubblewrap box (`fileBinds`; a missing source or mount point refuses the box), so two sessions of one agent see two files at the same path and neither can change its own. The host's user file is the mount point and stays constant. On macOS (no mount namespace) the session's settings are written into the user file under a per-home start lock, released when the CLI prints its `init` event, exits, or after 120 s, and the file is read-only in the Seatbelt box. The runner refuses to start the CLI (normal sessions and the DevOps box) while the system policies folder (`/etc/gemini-cli/policies`, `/Library/Application Support/GeminiCli/policies` on macOS) holds `*.toml` files, because the CLI then ignores `--admin-policy`. Exit code 41 is reported as `Gemini sign-in failed (exit code 41): ...` with the cause, without the CLI's warnings; an auth type the CLI could not use is a configuration error and never marks the owner's login expired. A host administrator's root-owned `/etc/gemini-cli/settings.json` still outranks everything, by design.
- **Instructions and skills** use the same provider-neutral renderer as `CLAUDE.md` and `AGENTS.md` (written to the agent's private home as `GEMINI.md`); granted skills are materialised into the agent's private `GEMINI_CLI_HOME/.gemini/skills`; the repository's `AGENTS.md` is read as well; the owner's `~/.gemini` is never read.
- **macOS (Seatbelt box).** On macOS the whole CLI runs under `sandbox-exec` with a profile the runner generates (`launchMacScopedBox` / `macScopedProfile`, the box of "Path-limited edit on macOS (Seatbelt)", no second generator). The box allows writes to the agent's workspace (read-only for roles without `edit`; the write scope only for a path-limited role such as the architect or the writer), the agent's tmp and `GEMINI_CLI_HOME`, and nothing else. It reads the whole disk minus the runner's data directory, the owner's secret paths, the keychains and the login folders of the runtimes (`~/.gemini`, `~/.codex`, the named login accounts `~/.gemini-gw-*` and `~/.codex-gw-*`, opencode's folders); its only network is the runner's loopback bridge to the egress proxy. The process list shows `/usr/bin/sandbox-exec -f .../scoped.sb gemini ...` and the runner log has `[gemini] started in the runner's Seatbelt box (sandbox-exec)`. **Sign-in on macOS is a Google Gemini key only.** The key never enters the box: the proxy route adds `x-goog-api-key` and the CLI holds a per-session stand-in bearer (`GEMINI_API_KEY`) that works only on this Mac's loopback port while the session runs. The Google login cannot be hidden here: macOS cannot nest a second sandbox, so the agent's commands would inherit the CLI's read access to the token file. A workstation with only a login is refused with a clear message, reports no login accounts, and its login copies in the agent's home are masked. The CLI runs shell commands without a pseudo-terminal (`tools.shell.enableInteractiveShell: false`). No `sandbox-exec`, or a probe that fails, refuses the runtime with `the runner's macOS sandbox (Seatbelt) cannot start here (...)`. DevOps stays refused on Gemini.
- **The session home is reset at every start (GWP-710).** The CLI loads MCP servers, hooks, commands, policies and sub-agents from `<GEMINI_CLI_HOME>/.gemini` (`extensions/`, `commands/`, `policies/`, `agents/`) and environment variables from `.gemini/.env` and `<GEMINI_CLI_HOME>/.env` (the home `.env` is read even with `advanced.ignoreLocalEnv`). Before every normal start (work, review, chat) the runner resets the home by a keep list (`GEMINI_HOME_KEEP` in `gemini.ts`; anything not on it, and any link, is removed): kept are `tmp/` (chats and session data, without `tmp/bin`), `projects.json`, the login copy (`oauth_creds.json`, `gemini-credentials.json`, `google_accounts.json`, `installation_id`), the runner's `settings.json`, the live sessions' `GEMINI.aom-*.md`, `skills/` (the skill lease) and `aom-sessions/`. A `<name>.lock` folder or `<name>.<id>.tmp` file of those data files (the CLI's proper-lockfile writes) is kept while younger than 10 minutes. `extensions/`, `commands/`, `policies/`, `agents/` and `<GEMINI_CLI_HOME>/.agents` are emptied in place and both `.env` files truncated in place, never removed: they are mount points in the boxes of other live sessions of the agent. In every box those paths are read-only binds, and `.gemini` is bound on itself so it cannot be renamed; a missing one refuses the start (`gemini_home_overlay_missing`). `skills/` is not read-only (the lease removes it when no live session holds a skill; a skill is text).
- **Pins (GWP-710, GWP-720).** Every session, normal or DevOps box, starts with `-e none` (no extension loads, whatever the settings say) and `--allowed-mcp-server-names aom-no-mcp-server` (argv outranks every settings layer; the adapter grants no MCP server). `buildGeminiCommand` always emits both, and an empty or missing list becomes the placeholder. The settings carry the DevOps box pins (`geminiBoxSystemSettings`): hooks off, empty `tools.discoveryCommand` / `callCommand` / `mcp.serverCommand`, no `mcpServers`, `advanced.ignoreLocalEnv`, with `mcp.allowed: ["aom-no-mcp-server"]`. No runner settings carry `admin.*` (Gemini CLI 0.65.0 and 0.74.1 ignore admin settings from files) or `mcp.allowed: []` (an empty list means no allow-list, so every server is allowed).
- **The repository's `.gemini` (GWP-710 decision).** In a normal session the runner hides `<cwd>/.gemini/settings.json` and `.gemini/.env` behind read-only stand-ins (`{}` and an empty file) and `.gemini/commands/`, `policies/`, `agents/` and `extensions/` behind empty tmpfs masks, each only when it exists; nothing is created in the worktree, and what a session writes under a mask never reaches it. Why: the workspace settings layer outranks every settings file the runner can write without root, so it would undo the pins (hooks, discovery commands, MCP servers, `.env`); the CLI reads workspace extensions not at all and hooks only through settings, so those are covered too. **Still loaded:** the repository's `GEMINI.md` and `AGENTS.md` (instructions, as before) and `.gemini/skills/`; other files in `.gemini` (for example Gemini Code Assist's `styleguide.md`, `config.yaml`) are not touched. The whole folder is not masked, because it is in a git worktree and tracked files would show as deleted. A link at `.gemini` or at one of the masked names, or an entry of the wrong kind, refuses the start (`gemini_workspace_config_link`, `gemini_workspace_config_kind`). Known side effect: a repository that tracks one of the masked names shows it changed in `git status` inside the session. macOS (Seatbelt cannot replace a file): a start is refused while any of these names exists, and they cannot be created during the session.
- Models: built-in list plus `runtimes.gemini.models`; data-driven in the pickers.

### opencode runtime

The `opencode` runtime runs the open-source opencode CLI (checked against `opencode-ai` 1.19.4) with the provider keys held on the workstation (OpenAI-compatible, Anthropic, Google, OpenRouter, ... whichever keys exist). Models are `provider/model`; global instructions are the session's own `AGENTS.md` (named in the inline `instructions`) and granted skills `opencode/skills/` in the session's own XDG config folder. Registered only when the `opencode` binary is found; same sandbox requirement as Gemini (Linux or WSL2 bubblewrap, or the macOS Seatbelt box).

```
opencode run --format json -m <provider>/<model> [-s <ses_...>]       # prompt on stdin
```

- Everything the runner decides is in the environment, so a repository's or the owner's own opencode files cannot loosen it: `OPENCODE_CONFIG_CONTENT` (permission table, `enabled_providers` limited to the held keys so the vendor's hosted models are unreachable, provider base URLs pointing at the egress proxy), `OPENCODE_DISABLE_PROJECT_CONFIG`, `OPENCODE_DISABLE_CLAUDE_CODE` and `OPENCODE_DISABLE_EXTERNAL_SKILLS` (the repository's `.claude` and `.agents` are not read), `OPENCODE_DISABLE_MODELS_FETCH`, `OPENCODE_DISABLE_AUTOUPDATE`, `OPENCODE_DISABLE_LSP_DOWNLOAD`, `OPENCODE_DISABLE_DEFAULT_PLUGINS`, `OPENCODE_PURE`, and `XDG_*`: `XDG_CONFIG_HOME` and `XDG_CACHE_HOME` are the session's own (`agents/<id>/opencode/aom-sessions/<session>/xdg/{config,cache}`, GWP-719), `XDG_DATA_HOME` and `XDG_STATE_HOME` the agent's shared `opencode/data` and `opencode/state` (the session store `opencode.db`, so a session can be resumed).
- Permissions are **last match wins**: `bash: {"*": "deny", "aom *": "allow", ...}` for a role restricted to `aom`; a role without `edit` has the edit and write tools denied (opencode then hides the write tool); `external_directory`: every path outside the working folder is denied, except reads of the session's read folders (reference repositories, vault clones), for every role. The box mounts them read-only with secret files and sign-ins masked, so this opens reads only. A card shift's other vault projects and the vault's `.git` stay denied. Without read folders `external_directory` is simply `deny`.
- Events: `step_start`, `text`, `tool_use`, `step_finish {tokens: {input, output, cache}}` (input excludes cache), `error`. Usage is booked under the provider of the key (`keySource`, `keyProvider`).
- API keys are never in the sandbox: each provider has an egress route that adds the key header upstream.
- **Start reset (GWP-710).** opencode imports `tool/` and `tools/` files from its config folders whatever `OPENCODE_PURE` says, always searches `$HOME/.opencode`, merges a global `opencode.json` (and the legacy TOML `config`) under the inline config, installs the dependencies of a `package.json` in a config folder, puts `<XDG_CACHE_HOME>/opencode/bin` on PATH and looks up the tools it runs itself (ripgrep) in `<XDG_DATA_HOME>/opencode/bin`. A session of the agent that runs at the same time must not be able to put anything there either (GWP-719):
  - **Per-session config and cache.** Each session gets a new `xdg/config` and `xdg/cache` in its own session folder, writable only in its own box (the folder of all sessions stays read-only in every box). Its skills are written there at every start, also on a resume.
  - **Runner-owned shared paths.** `$HOME/.opencode` (only the runner's `.gitignore`, with opencode's own content, so opencode does not write it), `data/opencode/bin` (empty) and `data/opencode/auth.json` (`{}`: no well-known remote config) are rewritten before every normal start and read-only in every box. They are mount points in the boxes of live sessions, so they are emptied and written in place, never removed or renamed. Their parents `opencode/data` and `opencode/data/opencode` are writable binds of their own in every Linux box, so they are mount points too: Linux refuses to rename a mount point, so a session cannot move them aside and put its own `auth.json` or `bin` at the same path for another session. opencode's background plugin install into the read-only `$HOME/.opencode` fails with a warning only.
  - **Legacy folders.** The old shared `opencode/config` and `opencode/cache` are removed whole at start; no session reads them.
  - **No snapshots.** The inline config sets `snapshot: false` and the start removes `data/opencode/snapshot/`: opencode would run git in those repositories (a planted `core.fsmonitor` would run). The product uses none of what they serve (opencode's undo, revert and per-step diffs); it runs `opencode run` headless only.
  - The reset is synchronous and comes before any `await` in the start, so two starts in the runner cannot interleave.
  - Left open (backlog): `opencode.db` stays shared and writable, and normal sessions do not turn off opencode's formatters and language servers.
- **macOS (Seatbelt box).** The whole CLI runs under `sandbox-exec` in the same runner-generated box as Gemini (see above): writes only to the workspace (or the write scope of a path-limited role), the agent's tmp and the agent's private opencode home; opencode's own folders (`~/.config/opencode`, `~/.local/share/opencode`, `~/Library/Application Support/opencode`) and the other runtimes' logins are unreadable. Provider keys, organization keys and keyless endpoints work as on Linux: the proxy adds the key upstream. On macOS every route also carries a per-session bearer, and the config's `apiKey` of each provider is that bearer, so another local process cannot use the routes. DevOps on opencode stays Linux only. The runner log has `opencode: started in the runner's Seatbelt box (sandbox-exec)`.

### Sandbox parity of the other runtimes

Gemini CLI and opencode have no OS sandbox of their own that holds under Linux, and no split between "the CLI" and "the shell it starts", so the runner puts **the whole CLI** in bubblewrap (`sandbox/harness-sandbox.ts`) and exposes the network only through an egress proxy (`sandbox/egress-proxy.ts`). Requirements: Linux or WSL2 with `bwrap` and `socat`, or macOS with `/usr/bin/sandbox-exec` (the runner's Seatbelt box, see "Path-limited edit on macOS (Seatbelt)"); the runtime reports `sandbox: unavailable` with the reason otherwise and refuses every session. On macOS no login exists in the box: Gemini runs on a key only and the keys of both runtimes stay in the runner.

| Guarantee | Claude Code | Codex | Gemini CLI and opencode (harness sandbox) |
| --- | --- | --- | --- |
| What is sandboxed | the agent's shell | the agent's shell | the whole CLI and everything it starts |
| Private `HOME` and config | yes | yes | yes (`GEMINI_CLI_HOME` / XDG dirs in `agents/<id>`) |
| Runner environment kept out | allow-list | allow-list | new env; empty root, new user, pid, ipc, uts, cgroup namespaces |
| Owner's home, runner data dir and token, other agents, `~/.ssh`, Docker socket | hidden | hidden | not present in the box |
| Writes only in worktree, home, scratch, tmp, caches (plus `/tmp/.dotnet` and the pnpm lock folders on Linux) | yes | yes | yes (worktree read-only for roles without `edit` and for chats) |
| Secret files in reference repos | masked | deny globs fixed at start | masked with /dev/null at start |
| Network | domain allow-list | off | no interface; egress proxy with domain allow-list, ports 80 and 443, public addresses only (plus the shift's exact local test-service `host:port` entries) |
| Model API key | in the CLI process | in the CLI process | **not in the box**: the proxy adds it upstream (Google login excepted, see below) |
| CLI's own login files | in the agent's config dir | hidden from the shell | exist for the CLI, masked from the shell by a nested sandbox shim |
| `aom` over IPC | Unix socket | execpolicy allow outside sandbox | Unix socket through the box |
| Git: commit yes, push no | yes | yes | yes (no credentials, no network to git hosts) |
| Denied shell patterns | permission rules | execpolicy | Gemini admin policy / opencode permission table (best effort, the structure holds) |
| Shell limited to `aom` (roles without a shell) | `Bash(aom:*)` | harness sandbox: **yes** (the box's bash is the aom-only shim); macOS profile: not possible | **yes** |
| Per-role path scopes (writer, architect) | `Edit` globs | harness sandbox: runner write scope; macOS profile: no | runner write scope |
| Browser roles | opt-in | no | no |
| DevOps guard, DevOps and CEO | yes | DevOps: on Codex 0.163.0 and 0.180.0 only (GWP-650), in the inner and the outer box with the guard shell, scans and release prep; any other or unreadable version refused; no in its own sandbox; CEO restricted in the harness sandbox (the aom-only shim), no on macOS | DevOps: opencode and the Gemini CLI (a Google key, never a login) in the runner's inner box, and in the outer box with the runner's guard shell (Linux, WSL2; on opencode Docker only through the runner's gatekeeper and new tools only in the DevOps tools folder, and release prep in the outer box narrowed for it; the same on the Gemini CLI since GWP-576; read-only scans in the inner box on both); CEO restricted on both (aom-only shell, its scratch, no web, no extra host) |
| MCP servers | per role | none | none |
| Token cost | priced | unknown | Gemini priced by `gemini:<model>`; opencode by key provider where priced, else unknown |

Gaps, said plainly: the Gemini login files must exist inside the box for the CLI, so a prompt-injected model could use the CLI itself to call tools but cannot read them from the shell (masked); with a Google login the traffic goes straight to Google's hosts on the allow-list (`cloudcode-pa.googleapis.com`, `oauth2.googleapis.com`, `www.googleapis.com`) because the login flow cannot be routed through a key route. The proxy refuses private addresses, so a local Ollama or a self-hosted endpoint works only as a configured route target.

**Roles each runtime may take** (`agentPlacementProblem` in shared: `runtimeRoleProblem` plus the Claude Code backend rule; the same check on the server, in the hire forms, in "move agent", in delegate grants and in the CEO raise-model action, and again in the runner at session start with `runtime_not_for_role`). Every refusal names the guarantee that cannot be met (`RoleGuarantee`: the runner's DevOps safety box, a shell limited to aom, writes limited to certain paths), in the form "<role> needs <guarantee>; <runtime> cannot provide it because <reason>", and never names a vendor to switch to. A browser role is never refused for its browser: the runner's browser tool serves every runtime, and whether a browser can be provided is said at shift start (see "Runner browser tool"):

<!-- role-runtime-table: the same table is in docs/USER-GUIDE.md; change both together (a unit test checks they are equal) -->
| Role kind | Claude Code (Claude model) | Claude Code (gateway, Bedrock, Vertex) | Codex (runner box, Linux/WSL2) | Codex (own sandbox, macOS) | Gemini CLI | opencode | Direct model |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Builder, reviewer, planner, pre-reviewer, BA tasks and chats, custom roles with a shell | yes | yes | yes | yes | yes | yes | no: shell and edit tools |
| Read-only roles with no shell (analyst, researcher, checker, scout, curator) | yes | yes | yes (shell limited to `aom` by the box) | no: a shell limited to aom | yes (shell limited to `aom`) | yes (same) | no: shell and edit tools |
| Business roles (office work) | yes | yes | yes | yes | yes | yes | yes |
| Tester (browser; its E2E write scope is held by the commit guard) | yes | yes (a gateway with a local model too) | yes | yes | yes | yes | no: shell and edit tools |
| Writer, architect (path-limited edit) | yes in the runner's box (Linux, WSL2) and its Seatbelt box (macOS) | same as a Claude model (macOS: gateway only; Bedrock and Vertex refused) | yes | yes in the runner's Seatbelt box with an API key (a ChatGPT login refused) | yes (Linux, WSL2) | yes (Linux, WSL2) | no: shell and edit tools |
| DevOps | yes | yes on a gateway (local models too), on Bedrock and on Vertex AI (requests in the inner and outer box, release prep in the outer box narrowed for it; chats and scans refused) | yes on Codex 0.163.0 and 0.180.0 only (Linux, WSL2): inner box, and outer box with the runner's guard shell (an OpenAI API key under Model providers, never a login; the model through the audited route with the Codex profile and response gate); read-only scans in the inner box and release prep in the outer box narrowed for it, both with the guard shell. Any other Codex version, or one the runner cannot read, is refused naming the installed version (or unknown) and the two proven ones | no: approval ceiling, worktree protection, grant folders | yes (Linux, WSL2): inner box, and outer box with the runner's guard shell (an API key under Model providers, never a login; the model through the audited route; Docker only through the gatekeeper, new tools only in the DevOps tools folder); read-only scans in the inner box and release prep in the outer box narrowed for it, both with the guard shell | yes (Linux, WSL2): inner box, and outer box with the runner's guard shell (Docker only through the gatekeeper, new tools only in the DevOps tools folder); read-only scans in the inner box and release prep in the outer box narrowed for it (no git credentials, the release work its only writable folder), both with the guard shell | no: shell and edit tools |
| CEO | yes (restricted and full power) | yes, restricted¹ | yes, restricted¹ | no: a shell limited to aom | yes, restricted¹ | yes, restricted¹ | yes, restricted¹ (its typed `aom` tool) |

¹ Restricted: the CEO's actions go through `aom ceo ...` (on a direct model its `aom` tool runs the same parser and rpc) and the same server checks; it reads its scratch and the vault, its shell is `aom` only, no web and no MCP. Full power needs Claude Code on a Claude model: an owner turn elsewhere runs restricted and says so, and a standing-order turn is refused, naming "the full-power profile (Claude Code's deny floor, guard hook and permission relay)". On a gateway, Bedrock or Vertex model the CEO runs restricted only, for now: the full-power box's model route does not carry a backend model yet, so a CEO there acts end to end through `aom ceo ...` in the restricted profile, and its standing-order turns are refused.
<!-- /role-runtime-table -->

**Verified against real binaries and what was only faked.** gemini 0.65.0 and opencode 1.19.4 were installed and run in the real sandbox against fake local model APIs (`gemini-real.test.ts`, `opencode-real.test.ts`, opt-in with `AOM_GEMINI_REAL_BIN` / `AOM_OPENCODE_REAL_BIN`): argv, event format, policy enforcement (denied commands, hidden login files, no network except the proxy, key not visible), session resume. Real Google and provider accounts, real quota messages and the Google login flow were **not** exercised (a faked login file and a faked API only); Bedrock and Vertex were not called.

#### Java, Gradle and Maven through the egress proxy

Java does not read `HTTP(S)_PROXY`, so without more a JVM in a box has no route out and Gradle or Maven stop with `UnknownHostException`, even for an allowed host. Every runner-built box therefore also gets the JVM form of its proxy (`withProxyEnv` in `apps/runner/src/sandbox/java-proxy.ts`), in `JDK_JAVA_OPTIONS`:

- `-Dhttp.proxyHost=127.0.0.1 -Dhttp.proxyPort=<port> -Dhttps.proxyHost=127.0.0.1 -Dhttps.proxyPort=<port>`: the box's own bridge to the egress proxy, the same one every other tool uses. The allow list is the same: a host that is not on it is refused by the proxy (`Unable to tunnel through proxy. Proxy returns "HTTP/1.1 403 Forbidden"`). Nothing bypasses the proxy and no host is added.
- `-Dhttp.nonProxyHosts=localhost|127.*|[::1]|0.0.0.0|[::0]`: loopback never goes through the proxy (it also applies to `https`), so local test databases and test servers keep working.
- `-Djdk.http.auth.tunneling.disabledSchemes= -Djdk.http.auth.proxying.disabledSchemes=`: Basic sign-in to a proxy is allowed, which JDK 17 and 21 switch off for HTTPS tunnels by default. Only the session's JVMs get it; no shared JDK file (`net.properties`, `java.security`) is changed.
- `-Daether.connector.http.useSystemProperties=true -Daether.transport.apache.useSystemProperties=true`: Maven's resolver (1.9 and 2.x) takes the proxy from the properties above.

The `java` launcher (JDK 9 and newer) reads `JDK_JAVA_OPTIONS`: `./gradlew`, the Gradle client, daemon and workers, the Kotlin daemon, `mvn` and `./mvnw`, `java -jar`. The four places that give a box its proxy (`harnessCliEnv` for Gemini CLI, opencode and every boxed Claude Code session; Codex's box and scoped sessions, whose shell gets the variable through `shell_environment_policy`; `macBoxCommand` for the macOS boxes) all use the same helper, so the value is the same for every runtime.

- **No manual step.** An agent no longer copies host, port, user or password out of `HTTPS_PROXY` into `JAVA_TOOL_OPTIONS`; that workaround is not needed any more. Gradle still needs `export GRADLE_USER_HOME="$AOM_GRADLE_HOME"` and Maven `-Dmaven.repo.local="$AOM_MAVEN_REPO"` from the agent's instructions (cache folders, not proxy settings).
- **Credentials.** The runner's egress proxy asks for no user or password: access is the private socket and, on Linux, the box's own network namespace. So there is no credential to write, and none is put into `JDK_JAVA_OPTIONS`, a file, the repository, a shared folder or a log. The launcher prints `NOTE: Picked up JDK_JAVA_OPTIONS: ...` on stderr at every start; it shows `127.0.0.1`, the bridge port and the switches only. (A script that reads the first line of `java -version 2>&1` sees that note first.)
- **Proxy settings only.** `JDK_JAVA_OPTIONS` never names `user.home`, `gradle.user.home` or `maven.repo.local`: Claude Code's scrub removes JVM options that point a folder somewhere (see "Claude's scrub" under "Gradle wrapper distributions") and would take the proxy with them.
- **The agent's own settings.** `JAVA_TOOL_OPTIONS`, `GRADLE_OPTS`, `MAVEN_OPTS` and `-D` on a command line stay the agent's own and win over the runner's value (`JAVA_TOOL_OPTIONS` < `JDK_JAVA_OPTIONS` < command line). A `JDK_JAVA_OPTIONS` the session already had is kept, after the runner's arguments. To add options, use `export JDK_JAVA_OPTIONS="$JDK_JAVA_OPTIONS -Xmx2g"`; replacing the variable drops the proxy.
- **macOS.** The runner's Seatbelt boxes (DevOps, path-limited Claude Code, Gemini CLI, opencode, Codex Seatbelt sessions) get the same value; the port is then a runner-side loopback port. Claude Code roles on macOS that keep **Claude Code's own** sandbox (every role that is not path-limited) do not use the runner's egress proxy: their proxy and its per-session credential are Claude Code's, and they are not covered. Not verified on a Mac yet.

`apps/runner/test/java-egress-real.test.ts` runs every JDK 17 or newer it finds against the real egress proxy: an allowed host over HTTPS (CONNECT) and HTTP, a refused host, loopback (`127.0.0.1`, `localhost`, `::1`) going direct, and Basic sign-in to a proxy in front of it with a negative control without the switch. It is skipped where no Java is installed or Unix sockets cannot be opened.


### Path-limited edit (runner-enforced write scope)

A role that may edit only some paths (`writableGlobs`: the architect, the writer, a custom role; `isPathLimitedEdit` in shared)
is confined by the runner's own sandbox, not by the runtime's features: the whole working folder is bound **read-only** and
only the write scope is bound writable after it (`apps/runner/src/sandbox/write-scope.ts`, `HarnessSandboxInput.writeScope`).

- **The scope.** `X/**` (or `X/**/*`) with a literal `X` is a folder: created on the host before the launch (every bind target
  must exist) and bound writable. A literal file path is that file when it exists. Any other glob (`**/*.md`, `*.md`) gives the
  **existing** files it matches (`git ls-files --cached --others --exclude-standard`; ignored files never), bound one by one. So a
  new Markdown file can be created only inside an allowed folder: stricter than the globs, never wider. Conflicted files of a
  merge waiting at shift start join the scope. Never in it: a symlink, a path whose real path leaves the worktree, `.git` and
  the git pointers the runner protects. More than 2000 files is a refusal. The globs are the guard's own
  (`effectiveWritableGlobs`: the role's globs plus the architect's investigation folder and report path), passed by the
  supervisor in `ShiftStartInput.writeScopeGlobs`.
- **What fails.** A write outside the scope fails with EROFS; a write through a symlink lands on its real path and fails the
  same way; `ln` and `mv` from an allowed folder to a read-only one fail (EXDEV); deleting or renaming over a single bound file
  fails (EBUSY), so a tool that saves by writing a temp file and renaming it works only inside an allowed folder. That
  failure is closed (the edit is refused, nothing outside the scope changes). In-place writes work on bound files. The edit
  tools are expected to write in place (Claude Code's Edit/Write, Gemini CLI's `write_file`/`replace`, opencode's edit and
  write tools, Codex's `apply_patch`): this was not run against a single-file bind for each CLI in this change, so an
  existing Markdown file outside an allowed folder may turn out not editable on a CLI that saves by rename; the end-to-end
  run on a workstation with bubblewrap confirms it. With `mayCommit` the git admin folder, `objects`, `refs` and `logs` are
  writable as for a builder; `config`, `hooks` and the pointers stay read-only.
- **Which enforcement** (`pathLimitedEnforcement`, `apps/runner/src/sandbox/path-limited.ts`, table pinned by
  `apps/runner/test/path-limited-edit.test.ts`): Linux/WSL2 with a passing sandbox probe: the runner's box (`runner-box`).
  macOS with a passing Seatbelt probe: the runner's Seatbelt box (`seatbelt`, every runtime, Codex's own profile replaced; see
  "Path-limited edit on macOS"). Any other platform, a failing probe, or Codex in its own profile on Linux (`sandbox: 'native'`):
  **refused**, never started unconfined, with `path-limited edit cannot be enforced on this workstation: <reason>` (the reason
  never names the vendor). The CLIs' own
  sandboxes (Codex's profile, Gemini's) are not counted as equivalent: no test proves them. The runner's sandbox mode setting
  (`off`) does not apply to these sessions.
- **Who is path-limited.** An edit role with a **non-empty** `writableGlobs` (not the tester, not a browser role). An edit
  role with no write path at all (the business roles, `writableGlobs: []`, working in their scratch folder) is not: its
  sandbox, its permissions and its runtime answers are unchanged (still refused on Codex, Gemini CLI and opencode with the
  old write-scope message, unchanged on Claude Code on every platform).
- **Role checks.** `RUNTIME_GUARANTEES[*].pathScopedWrites` is true for Codex, Gemini CLI and opencode, with
  `pathScopedWritesNeedsHarness` on Codex: the server and the hire pickers offer the architect and the writer on every runtime;
  the runner decides at session start. Claude Code backends (Bedrock, Vertex, a gateway with any model, local ones included)
  never refused them.
- **Reported to the server.** Each CLI runtime's entry in `hello` and `runtimes.report` carries `writeLimit` (`proven`,
  `not_working` or `unknown`) and, for `not_working`, `writeLimitReason` (the refusal text above, at most 500 characters). The
  value comes from the same `pathLimitedEnforcement()` call the adapter makes at shift start (one input helper per adapter), is
  cached by `WriteLimitReport` (`sandbox/write-limit-report.ts`) and refreshed with fresh probes in the background after start
  (the hello is never held), on every rescan and after a runtime install. `direct-model` and the mock runtime report nothing.
  An older runner sends no field: the server reads that as `unknown`. The shift start still probes on its own and refuses as
  before: the report is only what lets the server decide at hiring.
- **Placement.** The server (`assertWriteLimit` in the sandbox gate: every hire, pack and crew hire, move, rehome, runtime and
  role change, the HR junior split) refuses an architect or writer (any path-limited role, `needsWriteLimit` in shared) on a
  runtime that reported `not_working`: `409 write_limit_not_working`, naming the computer, the runtime and the reason. `unknown`
  never blocks (the hire pickers show a note; the shift start decides). The hire and move dialogs show the reason and block.
- **Second layer.** The end-of-shift guard (`outOfScope`) stays: the OS layer cannot see git's index (`git update-index`).
- **Claude Code.** On Linux and WSL2 the whole claude process of an architect or writer card shift runs in the runner's box
  with the write scope (`claude-scoped-box.ts`), Claude Code's own sandbox off (never nested), the Edit glob rules kept as
  defence in depth. The box gets a Claude config dir of its own, `<agent dir>/config/scoped/<shift>`, fresh at every start
  (only the transcript of a resumed session is copied in) and removed at the end after its transcripts are copied back to the
  agent's config dir (regular files only). The agent's shared config dir (other sessions' transcripts and settings, the
  private login copy a chat of the same agent may hold) is never bound into the box, and nothing from the box's dir is
  harvested back as a login. The session's own settings folder (settings, MCP config, skill and subagent guard files) is
  read-only in the box. The login never enters the box: direct Anthropic goes through the model route (`/anthropic`, the
  credential added outside), a gateway through a `/gateway` route (its token added outside; a workstation's local or LAN
  endpoint is allowed as the upstream, an organization's must be public https), Bedrock and Vertex by their own hosts with the
  credential removed from every command claude starts and the Vertex key file hidden from the shell. Vertex's host is the one
  Claude Code picks for the region (`aiplatform.googleapis.com` for `global`, `aiplatform.us.rep.googleapis.com` and
  `aiplatform.eu.rep.googleapis.com` for the multi-regions `us` and `eu`, `<region>-aiplatform.googleapis.com` for a single
  region), plus `oauth2.googleapis.com` and the backend's own endpoint if it has one. Inside the box `WebFetch`
  reaches only the allowed hosts. On macOS the same plan runs in the runner's Seatbelt box (below); Bedrock and Vertex are
  refused there (their credential cannot be kept from the commands claude starts).
- **Merges.** A merge of main that conflicts in a file the session cannot write is undone (`git merge --abort` in the
  worktree, then checked: HEAD back at the pre-merge commit, no `MERGE_HEAD`, nothing unmerged, a clean status) and the paths
  are reported; no main commit is recorded. At shift start "cannot write" means outside the scope the session will get: its
  conflicted regular files still join the scope (the architect resolves them), so only paths that cannot be bound (a symlink,
  a protected git path, a missing file) undo the merge; the shift's note says so and the wire result is `skipped_conflict`.
  During a shift (`aom git merge-main`) it means outside the scope the running box started with (`RuntimeSession.writeScope`,
  set by every runtime); the command is refused with the paths. A merge left in progress by an earlier shift is never undone
  (it may hold uncommitted resolution work). The guard still rejects out-of-scope changes at the shift end.
- **Chats.** On Claude Code a chat of the architect or the writer in the card worktree runs in the same box: a working
  mention with its write scope, a read-only mention with an empty scope (the worktree read-only, its shell runs only `aom`).
  Each start gets a config dir of its own (`config/scoped/chat-<id>-<random>`). On macOS a working mention runs in the
  Seatbelt box; a read-only mention keeps its unboxed path there (the Seatbelt box cannot limit the shell to `aom`). Where the
  box cannot be enforced (no Seatbelt box, a failing probe) a working mention is refused as a shift is; a read-only mention
  keeps its unboxed path (it writes nothing).
- **Transcripts and failed starts.** When a boxed session ends only its own transcript (the session id Claude reported) goes
  back to the agent's config dir; nothing else leaves the box. A start that fails after the launch closes its egress proxy
  and removes its temp folder, the scoped config dir and the session's own settings; the cleanup is safe to run twice.

#### Path-limited edit on macOS (Seatbelt)

On macOS the write scope is enforced by a `sandbox-exec` profile (`macScopedProfile`, `apps/runner/src/box/macos-profile.ts`)
generated from the **same mount plan** as the Linux box (`harnessMounts`), every path resolved to its real path first
(`/tmp`, `/var` are links to `/private/...`). `launchMacScopedBox` (`box/macos-launch.ts`) starts the egress proxy, a
runner-side loopback bridge to it, writes the profile and wraps the command. The DevOps profile is not changed.

- **Reads:** the whole filesystem, minus the runner's data directory, the owner's secret paths, `~/.claude`, `~/.claude.json`
  and the keychains, and the login folders of the runtimes the runner drives (`MAC_RUNTIME_LOGIN_ENTRIES`: `~/.gemini`,
  `~/.codex`, `~/.config/opencode`, `~/.local/share/opencode`, `~/Library/Application Support/opencode`, and by pattern the
  named accounts `~/.gemini-gw-*` and `~/.codex-gw-*`); every path the plan mounts is re-opened; the masked secret files of
  reference repositories (and, for Gemini, the agent's login copies) stay denied.
- **Writes:** the mounts in bubblewrap's order (parents first); a writable bind allows, a read-only bind or mask denies, and
  the last matching rule wins. So the working folder is read-only, the scope folders and files are writable, and the
  protected git paths, the ref fence and the session's own settings are read-only again over their writable parents. Besides
  the mounts only `/dev/null`, `/dev/tty`, `/dev/stdout`, `/dev/stderr` and `/dev/dtracehelper`. `/tmp` is **not** writable:
  `TMPDIR` is the session's own temp folder. A write outside fails with `EPERM`.
- **Processes and network:** programs only from the system and developer-tool folders and the mounted paths; signals and
  process info only inside the box; the DevOps profile's `mach-lookup` allowlist; network only to the bridge's loopback port
  and the runner's IPC socket. The bridge port is visible to other local processes, so every route checks a per-session
  stand-in bearer.
- **Probe, fail closed:** `probeMacScopedBox` runs `sandbox-exec` with a one-folder scope; a write inside must work and a write
  next to it must fail (cached ten minutes). If `sandbox-exec` is missing, the profile is rejected or the outside write works,
  the role is refused: `the runner's macOS sandbox (Seatbelt) cannot start here (<cause>)`. No session runs without it.
- **No shell shim:** macOS has no second sandbox for the shell, so a launch that needs a file or variable hidden from the agent's
  commands is refused: Claude Code with Bedrock or Vertex, Codex with a ChatGPT login (an API key runs), a role without a
  shell on Codex. Claude Code direct and gateway run. Gemini CLI and opencode run the whole CLI in this box (`wholeCli`, any
  role, with or without a write scope) because nothing is hidden by a shim: their keys stay in the runner behind a route and a
  per-session bearer, and the Gemini Google login is refused on macOS (a Google Gemini key runs).
- **Shared rule:** `RuntimeEnvironment.osWriteLimit` (shared `runtimes.ts`): `false` refuses path-limited edit on every runtime
  with `OS_WRITE_LIMIT_MISSING_REASON`; `true` lets Codex in its own sandbox on macOS run these roles (the runner's box
  replaces its profile). The server and the web pass nothing and let the role through; the runner decides with the probe.
- Not run on a Mac in CI: the profile text, the probe's failure paths and the selector are unit tested on Linux; Mac QA is
  required.

### Provider keys: workstation and organization

Keys for direct-model providers, opencode and the Claude Code backends live in the provider store on the runner (`secrets/providers.json` for the workstation's own keys, organization keys in slots per organization id). The server and the browser never see them again: the browser seals a key to the runner's public key (`provider.key.set`), and `provider.key.clear` removes one. **Organization keys** (Settings > Model providers, Owner or Admin) are sealed once per target workstation in the admin's browser, so the server stores only ciphertexts per workstation. A workstation added later receives its copy when the admin enters the key again, or through "Share to this workstation": the server sends the durable `provider.key.reseal` command to a runner that holds the key, the runner re-seals to the new workstation's public key and the server stores the result once an Owner or Admin approved. Revoking deletes the key on every workstation. Resolution order for a run: the workstation's own key, else the organization's key for the agent's organization, else none. A workstation key overrides the organization's and is not capped. A runner older than 0.1.49 (no `provider-keys:2` in its capabilities) can use workstation keys as before and cannot receive organization shares (the server answers 422 `runner_too_old`).

**Keys are bound to their purpose (0.1.56, `provider-keys:3`).** The browser seals every provider and backend credential as `h2.` (the `h1.` scheme plus AES-GCM associated data) over: the scope (workstation or organization), the organization id, the provider, the endpoint (`baseUrl`, also the one inside a Bedrock, Vertex or gateway credential), the organization key's **generation** and the runner key id. The runner rebuilds that string from the command it received, so a ciphertext the server relabelled (an organization OpenAI key presented as an `openai-compatible` key aimed at another host, a copy moved to another organization, another endpoint) does not open. Organization keys carry a generation (`org_providers.key_generation`, one more each time the key is set); the runner keeps the highest generation it revoked or replaced (`secrets/providers-org-floor.json`) and refuses a copy at or below it, so a replayed old key is refused. The older unbound forms are accepted only for a workstation's **own** key (with a warning in the answer, and never to replace a bound one); an **organization** key in the old form is refused and an old stored one is not used: the Owner or Admin sets the key again (Settings > Model providers). A run that names no organization uses the workstation's own key only; the runner no longer picks the single organization that holds a key. An organization's endpoint (an OpenAI-compatible URL, a gateway, Bedrock or Vertex base URL) must be https to a public address or an exact entry in the workstation owner's private endpoints; loopback is not exempt.

**Sharing an organization key to another workstation needs an approval made in the admin's browser.** The page shows the target runner's key id; on "Approve and share" it seals `{organization, provider, generation, source key id, target key id, SHA-256 of the target's public key, nonce, expiry (15 minutes), admin}` to the **source** runner's key (`h2`, bound to organization, provider and source key id). `provider.key.reseal` carries that approval. The source runner opens it, recomputes the target key id and the hash from the public key it is asked to seal to and refuses any difference, checks the generation against its stored key, the expiry and that the nonce was not used before (`secrets/reseal-approvals.json`), and only then seals the key to the target, bound to the same organization, endpoint and generation. Without a valid approval the runner answers an error. Residual risk: a server that can seal to a public key can make a well-formed approval itself; the approval stops a server (or a database change) that swaps the target key behind an admin's back, a stale or foreign command, and a replay, but it is not a signature by the admin (there is no admin signing key). Setting, replacing or revoking the key fails pending reshares on the server, and an answer whose generation is not the current one is dropped.


### R2 hardening on the runner (0.1.50)

- **Skill guard timeout.** The `aom skill-guard` hook answers "deny" itself after 7 seconds, below its 10 second hook timeout, because Claude Code lets a call through when a hook is killed at its limit. A guard that cannot read its input, its configuration or finish in time refuses the skill. Set `AOM_SKILL_GUARD_DEADLINE_MS` (below 10000) only in tests.
- **Delegates.** A delegate on a CLI runtime (Claude Code, Codex, Gemini CLI, opencode) is stopped after 10 tool calls; Claude Code has no max-turns flag in print mode, so the runner counts the stream. The runner sends a heartbeat to the server every 15 seconds while a delegate runs; if the runner stops or disconnects the delegate's slot is freed within about 45 seconds (at once on disconnect).
- **Codex login.** `auth.json` is copied to the agent's private `CODEX_HOME` and a refreshed copy handed back under a lock directory next to the owner's file (`auth.json.aom-lock`; stale after 10 seconds). Newer `last_refresh` wins; a login the owner made in the meantime is not overwritten. A leftover `auth.json.aom-lock` folder after a crash is harmless. **Checked on the way back (0.1.56).** The agent's tools can write its private Codex home (`apply_patch`), so a copy is accepted back only if it has the shape Codex writes, its tokens are single tokens, it is the same account (`account_id`, id-token subject; the refresh token may rotate), it does not change the API key setting and its `last_refresh` is not in the future; otherwise the owner's file is left alone and a warning is logged. A private copy that fails the same checks is replaced by the owner's at the next session. The tokens are registered with the redaction registry. Codex has no per-path switch for `apply_patch`, so the login stays hidden from the agent's shell and this check is the control.
- **Provider keys of any length.** Keys are sealed in the browser as `h2.` (RSA-OAEP wrapped AES-GCM key, with the purpose as associated data, see "Provider keys: workstation and organization"; `h1.` before 0.1.56) and the runner opens the older forms only for a workstation's own key. For Google Gemini a service-account JSON can be entered in place of an API key; the runner exchanges it for short-lived tokens at `oauth2.googleapis.com` only.
- **Prompt caching and cost.** The direct-model runtime marks the system prompt for Anthropic's prompt cache, gives OpenAI a stable cache key and keeps the prompt stable-first for Gemini. Cache reads and writes are in the turn's usage and priced.
- **Chat history retention.** Chats on a direct-model provider keep their text in `<data dir>/direct-chats/`. Files not written for `directChatRetentionDays` (config.json, default 90; 0 keeps them forever) are deleted at start and every six hours.

### Mock adapter

Token-free test adapter driven by a script in `card.fields.mock`.

**Behavior per stage (default):**
- `build`: write files, commit, report `aom handoff`
- `review`: approve (score 4)
- `test`: pass
- Other stages: first success outcome

**Script format:** `{ "<stage>": ["<action>", ...] }`

Actions (consumed by attempt index):

| action | effect | outcome |
| --- | --- | --- |
| `ok` | stage default | reported |
| `changes` | review bounces (score 2); test fails | reported |
| `fail` | review/test fails | reported |
| `question` | raises a blocking question | no_report |
| `crash` | exits 1 immediately | crashed |
| `hang` | never exits; stopped at `maxShiftMinutes` | timeout |
| `no_report` | finishes work but exits 0 without reporting | no_report |
| `edit_outside_scope` | writes out-of-scope file; reported as ok; guard rejects | no_report + guardViolations |

**Example:**
```json
{
  "review": ["changes", "ok"],
  "test": ["fail", "pass"]
}
```

First review bounces, second approves; first test fails (the card goes back to Build as rework), second passes.

**Testing options:**
- `AOM_MOCK_STEP_MS=50` (default 100): speed up mock progress steps (in milliseconds)
- `AOM_RUNNER_MAX_SHIFT_MS=5000`: override maxShiftMinutes for testing (milliseconds)
- `--mock` flag or `AOM_RUNNER_MOCK=1` env var: enable mock runtime

## Sandbox isolation

Each agent runs with its own home directory and config, wiped when the agent is fired (or when the DevOps engineer is reset).
On top of that, Claude Code sessions run inside Claude Code's own sandbox and permission system. Read
[Threat model](#threat-model-and-residual-risk) for what this does and does not protect against.

### The agent box on Linux

On Linux, with the sandbox `required` (or `best_effort` and a working box), every Claude Code session runs in the runner's own
box (bubblewrap), the same box the other runtimes use; Claude Code's own sandbox is switched off inside it. The box decides
what an agent's shell may write:

| Session | Working folder | Also writable |
| --- | --- | --- |
| A role that may edit, on its card or in a working mention | writable | the agent's own home, scratch and temp folders, the shared package caches, the git folders the role writes today |
| A path-limited role (architect, writer) | only its write scope | as above |
| A read-only role (reviewer, planner, BA, CEO, consult) and read-only mentions | read-only | the agent's own home, scratch and temp folders, the shared package caches |

The root of the box is read-only; everything not bound into it is absent. The tool folder is bound read-only, and Python
writes its compiled files into the agent's own home (`PYTHONPYCACHEPREFIX`), so a toolchain run never changes the tool folder.
A role that does not move its branch gets the worktree's `HEAD` read-only. The shell-environment setting
(`runtimes.claude.scrubSubprocessEnv`) is unchanged and stays on by default.

Sessions that stay on their own launch path: DevOps work (its own boxes), the DevOps read-only scan, the CEO full-power turn,
the CEO read box (already a runner box), `sandbox: "off"`, `best_effort` with `allowUnsandboxed` and no working box, and
every platform other than Linux. When the box cannot start, a session is refused with the reason (`sandbox: "required"`).

**Web access in the box.** The model's web search goes through the runner's model route for roles whose settings allow it.
The CLI's own web fetches go through the box's proxy: roles with the `shell` tool reach the allow-listed hosts only; roles
without it (their shell runs only `aom`) reach any host at a public address on ports 80 and 443, never a loopback, private,
link-local or metadata address.

**Sign-in.** The login never enters the box. The runner renews it for the main account and every named account shortly
before it expires, and once more when a request finds it expired, while a boxed session runs.

**Write check.** At runner start, and the first time the runner sees a new Claude Code version, a real shell in the box of
an editing session and of a read-only session tries to write into folders outside its list (the account's home, its
settings and programs folders, the Guildwise app data and tool folders, the runtime's install, `/var/tmp`); the runner then
checks on disk which files exist. The result is kept per runtime, CLI version and runner version in
`<runner root>/state/write-probe.json`, so the check runs once per version. When a write got through, the runtime is not
reported as `sandbox: enforced` and shifts on it do not start; the status and the log say, in plain words, what could be
written and which runtime and version. A check that cannot run is logged, tried again after 10 minutes, and leaves the status
unchanged.

The same check covers the other boxes on Linux (bubblewrap):

| Box | When it runs | What a finding does |
| --- | --- | --- |
| Claude Code agent box | at start and at a new Claude Code version, before the first status report | Claude Code is not `enforced`; its shifts do not start |
| Codex (in the runner's box) | in the background after the first status report: at start and at a new Codex version | Codex is `unavailable` with the message; its sessions and chats do not start |
| Gemini CLI | as Codex, at a new Gemini CLI version | Gemini CLI is `unavailable`; its sessions and chats do not start |
| opencode | as Codex, at a new opencode version | opencode is `unavailable`; its sessions and chats do not start |
| DevOps box (inner and outer level) | in the background after the first status report, and at a new bubblewrap version | the DevOps box is reported missing with the message; DevOps jobs do not start on any runtime |

- The runtime checks run in the box a real session of that runtime gets (built by the same code as a session start), once
  for an editing session and once for a read-only one. Only runtimes that are installed and switched on are checked.
- The background checks run one at a time and never hold the first status report (they start after it, or a minute after the
  runner starts when no server answers). A session that starts while its runtime's check is still running waits for it (at
  most 3 minutes). A result that changes a status is reported at once.
- The result is kept in the same `write-probe.json`, per runtime, CLI version (for the DevOps box: bubblewrap version) and
  runner version: a restart with the same versions runs nothing.
- For the DevOps box, writes a DevOps job may make by design are not findings: its request, config and temp folders,
  `devops-tools`, the approved write folders and, in the outer box, the tool folder. Any other write is.
- A finding on one runtime does not change any other runtime. A check that cannot run is logged, tried again after 10
  minutes, and changes no status.
- Not checked: macOS boxes, and Codex when it runs in its own sandbox.

**Sign-in folders of the AI tools are hidden from every agent.** One list (`HOME_SECRET_ENTRIES`, `devops/home-secrets.ts`)
feeds the Claude Code sandbox, the run sandbox, the reference-folder check, the macOS profiles and the DevOps guard. Besides
the credential stores (`~/.ssh`, cloud tools, browsers) it holds `~/.claude`, `~/.claude-gw-*`, `~/.gemini`, `~/.gemini-gw-*`,
`~/.codex`, `~/.codex-gw-*`, `~/.config/opencode` and `~/.local/share/opencode`. The runner also hides the folders its own
environment moves (`CODEX_HOME`, `GEMINI_CLI_HOME`/`.gemini`, `XDG_CONFIG_HOME`/`opencode`, `XDG_DATA_HOME`/`opencode`,
`CLAUDE_CONFIG_DIR`; a value that is the home folder or a parent of it hides only the login files), at the real path as well as
the linked one, and the account folders you chose in the configuration. The variables are read from the runner's environment,
never from an agent's. Each tool still signs in: a session starts from a copy of its login inside its own folder under the
runner's data folder, never from the real folders. A new `*-gw-*` account folder made while a session runs is covered by
Claude's permission rules and the guard, but a raw shell read in an already running Linux session is not blocked until the
next session. The run sandbox and the DevOps guard now also hide `~/.pgpass`, `~/.my.cnf`, `~/.config/rclone` and the other
credential files the guard already named.

**Exception: the DevOps engineer.** The workstation's DevOps engineer (the agent with `isDevops`, built-in role `devops`)
runs its shifts **and its chats** outside this sandbox by design, so that it can deploy to the local Docker stack
(`docker compose -p myapp ... up -d --build`), to remote hosts (ssh, scp, docker contexts) and install stack tools in the runner's own home (it has no sudo).
See [DevOps shifts are unsandboxed](#devops-shifts-are-unsandboxed).

### Reviewer runs (PR-only repositories)

A reviewer run reads one pull request of a PR-only repository and posts its findings. It is built so that it cannot change
the repository and cannot reach any credential.

- **A fresh, standalone checkout per run.** The runner fetches the pull request head (`refs/pull/<n>/head`) into the owner's
  clone under a private ref, builds a separate repository from it at `<data dir>/reviews/<runId>/checkout` with one local
  fetch of the head and base commits, detaches it, and deletes the private ref again. The checkout has its own `.git`, **no
  remote**, no credential or include configuration and no hooks. Then the whole tree loses its write bit (`chmod -R a-w`), so a
  write, `git add` or `git commit` fails even outside the sandbox. A push has nowhere to go.
- **The shell is read-only and offline.** The checkout is the working directory with `readOnlyWorktree`, there is no git dir
  or extra folder, and the sandbox profile is `offline`: no domain is allowed, so github.com is unreachable. `git push` is denied by the policy as for every role.
- **Fresh home, scratch and tmp.** Each run gets `reviews/<runId>/{home,scratch}` and its own `/tmp/aom-r-<hash>`. They are removed when the
  run ends, and a startup sweep removes any `reviews/*` and `aom-r-*` left by a crash. Nothing an earlier run left is visible to the next one.
- **The runner posts, not the agent.** The runner sends **one** pull request review with the event hard-coded to `COMMENT` and the
  `commit_id` of the head, using `fetch` and the reviewer token only. It never calls `gh` and never falls back to the owner's own
  login. If the host rejects a line comment (422, a line outside the diff) the same findings are sent once more in the review body.
- **No token, no run.** Before anything is created, the runner refuses with `reviewer_token_missing` when it holds no token for the
  repository (or the sandbox is not enforced, or the git host is not GitHub). The server also lists no pull request of such a
  repository for review (`listReviewablePrs`), and the repository shows "Reviewer token missing" in the project settings.

**Token setup (DevOps / Anvil).** The token is created by DevOps, not by this card:

1. Create a dedicated bot account and give it the **Read** role on the repository. Read is enough to comment on pull requests and can
   never push or merge, even if the token were scoped too widely.
2. Create a fine-grained personal access token for that account, limited to that one repository, with **Pull requests: read and write**,
   **Contents: read** and **Metadata: read**, and an expiry date. (A GitHub App with the same three permissions works the same way.)
3. On the workstation: `guildwise-runner reviewer-token set <remote url>` (`--pairing <id>` for one pairing). The token is read from a
   hidden prompt or from stdin, never from an argument. It is checked against the repository, and a classic token that carries a write scope (`repo`, `public_repo`, `write:*`)
   is refused. `reviewer-token status [<remote url>]` shows present or missing, `reviewer-token remove <remote url>` deletes it.

The first reviewer runs as two server commands (announced as `pr-review:1`):

- `pr_review.run` looks up the pull request's head and base commits (`gh pr view --json headRefOid,baseRefOid`, with the owner's
  own login), builds the read-only checkout above, writes `pr.diff` into the run's scratch and runs a Sonnet chat session under
  the reviewer policy (offline, checkout read-only, no git dir). Each run has its own agent dir, `agents/pr-review-<runId>/`, so
  two concurrent runs never share a `settings.json`; it is wiped at the end and swept at startup. A 10-minute timer covers the
  whole run (also a checkout that hangs). The run never posts: it answers `completed` (findings), `timeout` or `failed`.
- `pr_review.post` is only sent for a completed run. It first looks for a review that already holds the run marker
  (`<!-- review-run:<runId> -->`), then posts one `COMMENT` review with the comment-only token. A command sent again for a live run
  id awaits the same run.

- `pr_review.cancel` stops a live `pr_review.run` (the other run of a two-reviewer round timed out or failed): the run answers
  `failed` with code `cancelled` and its folders are removed. A cancel that arrives before its run is remembered for 15 minutes,
  and the run then answers `cancelled` without a checkout or a model session. A runner that can do this announces
  `pr-review-pair:1`; the server starts a two-reviewer round only on such a workstation.

### Drafting a project plan (`project.plan`, capability `project-plan:1`)

When a user describes a new project in one sentence (web `/new`), the server sends `project.plan` to the user's computer.
Ada (the organization's chief of staff, role `ceo`) drafts the plan **on the runner**, with her runtime and model and the
AI sign-in of this computer. The server never calls a model for this.

- Code: `apps/runner/src/plan/` (`plan.ts` runs it, `instructions.ts` holds the prompt, `mock-plans.ts` the scripted
  answers). Payload and result types: `packages/shared/src/projects/plan-run.ts`; the plan type and its rules:
  `packages/shared/src/projects/plan.ts`.
- One read-only chat session in a fresh, empty working folder in Ada's sandbox (no repository, no IPC, no shift or git
  token), with a 4-minute limit. The account gate is checked first (`signed_out`, `usage_limit`, `runtime_unavailable`).
- The model writes JSON after `===PLAN-JSON===`: only the parts that need judgement (name, key, the stack pick with
  exactly two alternatives, the crew, repository kind, first cards), or `{kind: 'question'}` with one question that
  starts with "I need to know". The runner checks it with `AdaPlanAnswerSchema`, then fills in the facts with
  `completePlan` (tools from the stack catalogue, the computer, a free key). Anything that does not pass becomes
  `failed/bad_output`, never a part of a plan.
- The answer is one `command.result ok:true` with `{outcome: 'plan' | 'question' | 'failed', requestId, ...}`. Runner-side
  problems are a `failed` outcome with a code, not `ok:false`. A command sent again for a live run awaits the same run.
- `project.plan.cancel {requestId}` stops a live run (the user threw the draft away or changed the sentence).
- The server checks the payload with `ProjectPlanPayloadSchema` on the runner side and the result with
  `ProjectPlanRunResultSchema` plus the plan rules on the server side, and ignores a result whose `requestId` is not the
  draft's current one.
- **Mock runtime:** a message carrying `<!--project-plan-->` gets a scripted answer: a booking site (Next.js, Product
  crew), a phone app (Expo), a research digest (no code, Solo crew), a fixed plan for each starting point, and for a vague
  sentence the question "I need to know who will use it and what they should be able to do." Test hooks: a sentence with
  `[mock:bad-plan]` answers JSON that fails the schema; `[mock:slow]` waits `AOM_MOCK_STEP_MS` x 3.

- `pr_review.notice` (announced as `pr-notice:1`) tells the author of a pull request that is over the size budget to split it. It
  looks for a review that already holds the notice marker (`<!-- size-check:<noticeId> -->`), then posts one body-only `COMMENT`
  review with the same comment-only token (Pull requests: read and write). It never uses `gh`. `repo.list_prs` also asks `gh pr list`
  for `changedFiles`, `isCrossRepository` and `headRefOid` next to the added and removed lines; the server adds the sizes of stacked
  pull requests.

The token lives sealed in `secrets/reviewer-tokens.json` (mode 0600, keyed by the normalized remote url), separate from the
git host logins in `git-tokens.json`. The server learns only present or missing per repository (`repos.report`,
`workstation_repos.reviewer_token`), never the token.

**Hard size check status (`repo.commit_status`, announced as `commit-status:1`).** The server decides the status of each open
pull request; the runner only posts it. `repo.commit_status` sets one commit status (context `size-budget`, state, a description of
at most 140 characters) with `POST /repos/{owner}/{repo}/statuses/{sha}` on `api.github.com`, or `<host>/api/v3` for GitHub
Enterprise Server, over `fetch`. It uses a token of its own, never the `gh` login and never the reviewer token. Create a
fine-grained token with **Commit statuses: Read and write** only, then run `guildwise-runner status-token github [--host <host>]`
(hidden prompt; `--status` lists hosts, `--remove` deletes). The token lives sealed in `secrets/status-tokens.json` (mode 0600, keyed
`github@<host>`), separate from `git-tokens.json` and `reviewer-tokens.json`. The server learns only the keys
(`git.report` `statusTokens`), never a token, and a token never appears in a log or an answer. Answers: `no_token` (none saved, or
GitHub answered 401), `forbidden` (403), `not_found` (404), `invalid_sha` (422), `no_clone`, `unsupported`, `error`.

### Per-agent directories

- `agents/<agentId>/home/`: HOME directory with a `.gitconfig` that holds the commit identity of the current shift (see "Commit identity")
- `agents/<agentId>/claude/`: CLAUDE_CONFIG_DIR for Claude Code (credentials, auto-memory, caches)
- `agents/<agentId>/scratch/`: working directory for agent's scratch files

All are cleaned up when the agent is fired. `scratch/` is also pruned by a retention policy while the agent lives, see
"Scratch retention" below.

### Agent temp directory (`TMPDIR`), cleaned after every shift

The agent's `TMPDIR`/`TMP`/`TEMP` and `CLAUDE_CODE_TMPDIR` is `/tmp/aom-<10 hex>` (hash of data dir + agent id), mode 0700,
on Linux/macOS. It is a short path on purpose: Unix socket paths are limited to 108 bytes and Claude Code puts its
sockets (`cc-socks/`, `claude-http-*.sock`) and `claude-<uid>/<cwd>/` temp there. Claude Code's sandboxed shell uses
`claude-<uid>/` inside it as its `$TMPDIR`, which is where reviewers' and testers' build copies landed. On a machine
where `/tmp` is a RAM tmpfs nothing removed them, and they filled it (24 GB tmpfs, about 21 GB of
`/tmp/aom-*/claude-1000/*`).

- **End of every shift** (done, crash, stop, timeout, rejected after start) and end of every chat: everything in the
  agent's temp dir is removed except `node-compile-cache/`. The card attachments are copied again at the next start. The
  cleanup is skipped while another shift or chat of the same agent (this process) uses the same dir, and it only ever
  lists the direct entries of the dir, so a symlink is unlinked and never followed, a dir that is itself a symlink or is
  not named `aom-*` is refused, and another agent's or runner's dir is never touched.
- **Runner start**: before shifts are resumed, the temp dirs of all agents under `<data dir>/agents/` are cleaned
  (agents with a shift about to be resumed are skipped), which also removes what a killed runner left behind. Then the
  temp dirs of this runner's agents whose `agents/<id>` folder no longer exists are removed whole: each temp dir holds a
  `.aom-owner` file (data dir and agent id, kept by the end-of-shift cleanup), and a dir is removed only when that file
  names this runner and an agent whose temp dir is exactly that dir; dirs without it are never touched.
- The reviewer instructions (role version 5) tell the reviewer to delete its build copy when done and say that
  `$TMPDIR` is emptied after the shift.
- **Not moved to disk**: the temp dir stays under `/tmp` because of the socket length limit, and Claude Code's shell
  derives its `$TMPDIR` from `CLAUDE_CODE_TMPDIR`, so a long on-disk path would break the sockets; cleaning is the fix.
  The agent's `scratch/` is on disk under the data dir.

### Scratch retention (`scratch.*` in `config.json`)

`agents/<id>/scratch/` is on disk and used to grow without limit (200 GB of repository copies made by
reviewers and testers). The runner now prunes it. Only the top-level entries of the folder are judged, each as a unit
(its age is the newest file inside it):

| Setting | Default | Meaning |
|---|---|---|
| `scratch.enabled` | `true` | Master switch. |
| `scratch.maxAgeDays` | `3` | Entries not touched for this long are removed. |
| `scratch.maxBytes` | `10737418240` (10 GB) | Per-agent cap; the oldest entries are evicted first until the folder fits. `0`: no cap. |
| `scratch.keep` | `[]` | Top-level names that are never pruned (small notes an agent keeps across shifts; nothing in Guildwise needs this, reports and QA steps are consumed in the shift that writes them). |
| `scratch.sweepIntervalHours` | `4` | Period of the sweep of all agents (it also runs at runner start). The stale-worktree sweep runs on the same period. |

When it runs: after every shift (right after the TMPDIR cleanup), at runner start and every `sweepIntervalHours`. It never
touches an agent that has a shift or chat running in this process (the same hold as for TMPDIR) or whose shift is about to
be resumed, and it refuses a `scratch` that is a symlink. It uses `lstat` only: a symlink is unlinked and never followed.
Each removal is logged to `logs/runner.log` (`scratch prune of agent <id>: removed ... (name MB reason)`). Build copies
belong in `$TMPDIR` (emptied after every shift): the reviewer (role v9) and tester (role v11) instructions say so.

The stale-worktree sweep (above) now also runs every `scratch.sweepIntervalHours`, and removes orphan folders under
`worktrees/<KEY>-<project>/`: a folder that is not a registered git worktree (no `.git`, or one pointing at a clone that no
longer lists it), that the server does not report as live, that no shift uses and that has been idle for an hour. A
worktree of a live card, a busy one, or one with uncommitted changes is still never removed.

### DevOps request folders and scratch clones

A DevOps request works in `agents/<id>/devops/<requestId>/`. A conflict request in the inner box also gets a scratch clone,
a full copy of the repository (often several GB), in `devops/<requestId>/clone/`.

- **Checks before a conflict move (GWP-164).** After a terminal `Resolved:` report the runner reads the resolution into
  `refs/guildwise/quarantine/<shift>/conflict/<name>-aN` of the main clone and checks it in this order: (1) the guards
  (`tree_revert`, mass deletion), which always refuse; (2) a detached worktree of the resolution under
  `<data dir>/conflict-checks/`; (3) its submodules, filled offline only from a registered local clone that already holds
  the pinned commit (no fetch, never the submodule's url); (4) the offline dependency install (`prepareWorktree` through
  `checkLaunch` with no network and the shared package store; a submodule gets its own install only when the root
  workspace does not cover it), at most 5 minutes; (5) the configured checks; (6) the classification: a check that ran and
  failed refuses (the resolution is **set aside**); a check that could not run (missing tool, launch problem, timeout, or
  any blocking check when the offline install did not finish) does not, and is listed as not run. The outcome goes to
  the server as `conflictMove` on the `devops_done` data (`applied` with `checksNotRun`, `set_aside` with
  `quarantineRef`, or `not_applied`); any copy the agent sends is dropped. The server marks a set-aside request failed,
  starts its summary with `Set aside:` naming the quarantine branch, and raises a `conflict_set_aside` desk alert.
  Progress lines: `installing the dependencies for the checks before the move (offline)`, `dependencies for the checks:
  ...` or `... not fully installed: ...`, `<branch> was set aside: <why>; the resolution is kept on <ref> in <repo>`, and
  `checks that did not run before the move (review and test run them again): ...`.
- **Format and lint first, safe fixes, findings back to the shift (GWP-634).** Between the install and the checks of the
  bullet above: for a card target (never a working branch, whose tip must stay one merge with two parents), when the
  install finished and the shift has a commit identity, the runner applies Biome's **safe** fixes (`biome check --write
  --no-errors-on-unmatched --files-ignore-unknown=true --colors=off <files>`, never `--unsafe`; planned for each check
  folder with a `biome.json(c)` whose check runs Biome directly or through a package script such as `pnpm lint` whose
  body runs Biome; the script itself is never run) only to the files the merge produced: regular files that differ from the branch head and from every merged-in parent
  (`resolutionOwnPaths`, at most 500). A change is committed in the check worktree as a separate commit (`Apply safe lint
  and format fixes to the conflict resolution`, signed off when the setting is on), kept on
  `refs/guildwise/quarantine/<shift>/autofix/<conflict branch>`, guarded again, and that commit is what is checked and
  moved. A file the fixer changed outside that set is restored, never committed. A fix step that fails (missing linter,
  exit other than 0 or 1, timeout) refuses the move. Then the format and lint checks run (`isFastCheck`) before every
  other check; while they fail no other check starts, and the findings (check, file:line, message) go back to the **same
  DevOps shift** as the answer to its `aom devops-done`. It repairs on its `conflict/*` branch and reports again (format
  and lint first again; the same commit reported again gets the same answer without a new run), or reports `Not
  resolved:`. At most 3 returns per shift; the next failing report, a `Not resolved:` after a return, or a shift that
  ends without repairing sets the resolution aside with the lint finding as the reason (a server stop or cancel reports
  nothing, as before). The other checks then run as before, with what is left of the same budget; a failing one sets
  aside and is never returned. `conflictMove` carries `autoFix` (`sha`, `files`, `fixes`) and `returnedToShift`.
  Progress lines: `applying the safe lint and format fixes to the files the resolution changed (N files)`, `safe fixes
  applied automatically: N fixes in <files> (commit <sha>)`, `format and lint (before the other checks): ...`,
  `format/lint findings returned to this shift (return n of 3); no other check was started`, and `format and lint
  passed; the other checks start: ...`.
  The step can take minutes, so the conflict note tells DevOps to give `aom devops-done` a Bash timeout of 15 minutes
  and to run the same command again if it was cut off. Terminal reports of a conflict shift run one after another: a
  repeated `devops-done` waits for the first and then gets "already recorded", so no report leaves without `conflictMove`.

- **Order at the start of a DevOps shift.** The server releases a shift it has not seen accepted within 30 seconds, and
  a scratch clone of a large repository takes longer, so nothing slow runs before the accept: (1) the checks that can
  refuse the shift (cancelled request, another shift of the same request, grant and box route, free shift slot, account
  and login, commit identity, the app identity of the request, the box, the request id, disk room for a clone, and the
  conflict branch's ref snapshot), (2) `shift.accepted`, (3) the scratch clone (its fetch is cut off after 20 minutes),
  (4) the card worktree snapshot of the card fence, (5) the agent's first command. A refused shift is never accepted. A
  clone that fails after the accept still ends the shift as rejected with the same reason and message as before
  (`internal`, `the scratch clone for the conflict could not be made: ...`), and the shift end removes the partial
  clone, frees the slot and empties the agent's temp folder. A resumed shift sends no second accept but still makes a
  fresh clone and snapshot before its agent starts.
- **At the end of every shift** (success, failure, cancel, stop, timeout, idle stop, a crash of the runtime, a handover to
  work outside the box, a pause for an approval) the runner removes `clone/`, after it has read the resolution from it. It
  first renames it to `clone.removing-<shift>` (so a next shift of the same request can make its own clone at once) and
  then removes it in the background. The request folder itself stays: it marks the request as seen on this workstation
  and is reused on a handover and on a resume; a later shift that needs a clone makes a fresh one.
- **A sweep at runner start and every hour** removes, in every agent's `devops/`: a `clone/` whose newest file is older
  than 24 hours, any leftover `clone.removing-*` folder, and a request folder nothing inside has touched for 72 hours.
  It skips every agent with a shift in progress, a shift about to resume after a restart, or a DevOps request held for a
  yes or handed over to work outside the box. It uses `lstat` only: a link is unlinked and never followed, a `devops`
  that is a link is left alone, and nothing outside `devops/` is removed.
- **Disk.** A conflict shift is refused (`disk_full: a scratch clone for this conflict needs about ... but only ... is
  free. Free disk space ...`, reason `worktree_failed`) before the clone is made when free space is below the
  repository's size (its objects plus the checkout) plus 1 GB. Every other DevOps shift stays exempt, so DevOps can
  still free a full disk.
- **Logs.** `logs/runner.log` gets `devops clean-up: shift <id> agent <a> request <r>: removed the scratch clone (<size>)`
  at a shift end and `devops sweep: removed <n> (agent <a> request <r> clone|request folder|leftover clone <size>; ...),
  freed <size> in total` for a sweep. A removal that fails is a warning (`could not remove <path>: <error>`); it never
  fails the shift or stops the sweep, and the next sweep tries again.
  Every DevOps shift that sends an accept logs `devops accept: shift <id> card <REF|-> conflict yes|no: accepted <ms> ms
  after it was received` (from the start message's arrival to the accept), and after its preparation `devops prepare:
  shift <id> card <REF|-> conflict yes|no: scratch clone <ms> ms|none, card worktree snapshot <ms> ms` (a failed clone:
  `scratch clone failed after <ms> ms`, a warning). The accept time should stay well under 30 000 ms; tens of seconds for
  the clone are normal on a large repository. A large accept time with a small clone time points at the checks before
  the accept.
- **Package caches in a DevOps job dir.** Each request has a private dir per box level,
  `agents/<id>/config/<inner|outer>/<requestId>` (the job dir), with the box's HOME in `home/` and, for opencode, its XDG
  dirs in `opencode/`. Package installs there leave the package managers' caches behind. The runner removes exactly
  these, relative to the job dir (one list, `JOB_CACHE_DIRS` in `devops/job-home-caches.ts`): `home/.local/share/pnpm/store`,
  `home/.pnpm-store`, `home/.cache/pnpm`, `home/Library/pnpm/store`, `home/Library/Caches/pnpm`, `home/.npm/_cacache`,
  `home/.cache/yarn`, `home/Library/Caches/Yarn`, `home/.yarn/berry/cache`, `opencode/data/pnpm/store`,
  `opencode/cache/pnpm` and `opencode/cache/yarn`. Everything else stays (the Claude transcript under `projects/`,
  opencode's session data under `opencode/data`, settings, history, work files), so a resumed job starts normally and at
  most downloads its packages again. When: at the end of every DevOps shift (both levels of its request, after the
  session process is gone; the caches are renamed to `.cache-removing-*` at once and removed in the background, never
  delaying or changing the shift's report), and in the DevOps sweep at runner start and every hour for what is left (a
  runner that was down, a removal that failed, leftover `.cache-removing-*`). Kept: a job whose request has another shift
  running, held or about to resume; in the sweep also every job of an agent with any shift, chat, delegate or held yes;
  and every job while a persisted shift in `active-shifts/` cannot be read. Links are never followed: every folder from
  the agent dir down to the cache is checked with `lstat`, a link anywhere on the way (or at the cache itself) is left as
  it is and logged once, and the cache's parent must resolve to the job dir. The runner's own shared caches
  (`<data dir>/cache`, `install-cache`) are not under `agents/` and are never touched. Logs: `job-home caches: agent <a>
  request <r> (<level>): removed <path> <size>, ...; freed <size>` (`job-home caches (sweep)` for the sweep); a failure is
  a warning `could not remove <path>: <error>; the next sweep tries again`.

In-use cases (0.1.57): every turn that gets a sandbox through `ensureSandbox` also holds its TMPDIR (`holdAgentTmp`), and the
scratch prune checks that hold before and during each removal: shifts of every runtime (Claude Code, Codex, Gemini, opencode,
direct-model), plain and persona chats, session turns (discovery and boardroom) and delegation child runs. A delegate child has
its own private agent folder (its scratch is pruned like any other, never while it runs, and it is wiped when it ends); it
shares the parent's working directory, so the parent's hold on that worktree covers it. A chat that reads a card worktree (and
the delegates it starts) marks that folder busy for the orphan and stale-worktree sweep (`ChatManager.worktreePaths()`).

### Shared package caches and .NET in the sandbox

Every agent has a private HOME, so `~/.nuget/packages`, `~/.npm`, the pnpm store, pip, Gradle and Maven caches used to
start empty for every agent and every shift: a full package restore each time. The runner now keeps one set of caches
per runner, under `<data dir>/cache/`, created at the first shift and shared by all of its agents:

| Directory | Variable the agent's environment gets |
| --- | --- |
| `cache/nuget`, `cache/nuget-http`, `cache/nuget-plugins` | `NUGET_PACKAGES`, `NUGET_HTTP_CACHE_PATH`, `NUGET_PLUGINS_CACHE_PATH` |
| `cache/npm`, `cache/pnpm`, `cache/yarn` | `npm_config_cache`, `npm_config_store_dir` (pnpm), `YARN_CACHE_FOLDER` |
| `cache/pip` | `PIP_CACHE_DIR` |
| `cache/gradle` | `GRADLE_USER_HOME` and `AOM_GRADLE_HOME` (Claude Code's scrub removes the first from its shells, so agents export it from the second; see "Gradle wrapper distributions") (caches only: a `gradle.properties` there is removed when the folder is handed out, the agents' homes hold no credentials, and the user's `~/.gradle` is not shared), plus `wrapper/dists`, where the runner sets up the Gradle wrapper's distribution (see "Gradle wrapper distributions") |
| `cache/maven` | `MAVEN_OPTS=-Dmaven.repo.local=<dir>` and `AOM_MAVEN_REPO=<dir>` (Claude Code's scrub removes the first; agents pass `-Dmaven.repo.local="$AOM_MAVEN_REPO"` from the second). The user's `~/.m2/settings.xml` is not read |
| `cache/go-mod`, `cache/go-build` | `GOMODCACHE`, `GOCACHE` |

The cache directories are in the sandbox's `allowWrite` (and nothing else under the data dir is). Cargo is not shared:
its home also holds installed binaries and registry credentials. Your own `~/.nuget/packages`, when it exists, is
offered read-only as a NuGet fallback folder (`NUGET_FALLBACK_PACKAGES`, and in the sandbox's `allowRead`): packages you
already restored are found without a download, and nothing can write to that folder. The sandbox's network allowlist
includes `api.nuget.org` and `*.nuget.org`.

**Trade-off.** Agents of one runner share these caches, and they run as the same OS user. An agent could therefore put a
modified package into the shared cache that another agent later builds with. That is the same trust level as the rest
of the sandbox (see "Threat model and residual risk"): the packages come from the registries the agent can already reach,
the caches are content-addressed by package id and version, and they never reach your own caches. Delete
`<data dir>/cache` at any time to start clean; it is recreated on the next shift. The DevOps engineer is unsandboxed and
keeps using your own caches.

**.NET.** `dotnet build`, `test` and `restore` failed inside the sandbox with
`System.IO.IOException: The system cannot open the device or file specified. : NuGet-Migrations`. On Linux .NET keeps
the shared memory and lock files behind named mutexes in `/tmp/.dotnet` (it ignores `TMPDIR`), the sandbox's `/tmp` is
read-only, and NuGet takes a named mutex at startup. The runner creates `/tmp/.dotnet` (mode 0777, as .NET does) and
puts it in `allowWrite`. Each agent also gets `DOTNET_CLI_HOME` (its own home), `DOTNET_SKIP_FIRST_TIME_EXPERIENCE=1`,
`DOTNET_NOLOGO=1`, `DOTNET_CLI_TELEMETRY_OPTOUT=1`, `NUGET_CERT_REVOCATION_MODE=offline` (the sandbox does not allow
the certificate revocation hosts, which only delayed restores) and, so that no build server outlives the shift,
`MSBUILDDISABLENODEREUSE=1`, `DOTNET_CLI_USE_MSBUILD_SERVER=0`, `UseSharedCompilation=false` and
`DOTNET_PROCESSOR_COUNT=1` (see "MSBuild worker nodes" below). If the `dotnet` install
is under your home (for example `~/.dotnet`) it is found automatically, see "Agent toolchains". Verified in the real
sandbox (`dotnet new console` and `dotnet build`, with a package from the fallback folder and one downloaded into the
shared cache); `test/sandbox-caches.test.ts` repeats it under bubblewrap and skips when `bwrap` or `dotnet` is missing.

**pnpm 12 lock folders.** pnpm 12 takes its locks in three fixed folders,
`/tmp/pnpm-{store-operation,dir,verify-deps-install}-locks-<uid>`, and ignores `TMPDIR`, so every `pnpm install` (and
every `pnpm run`/`pnpm exec` that installs first) failed in a shift with `ERR_PNPM_STORE_DIR_OPEN_OPERATION_LOCK`. Before
a sandbox starts, the runner creates the three folders for its own uid (mode 0700, never through a symlink) and puts
them in the write list of every agent sandbox (Claude Code, Codex and the harness box). A folder that is a symlink, not a
directory or owned by another uid is not granted, and the runner logs why once; pnpm in shifts then fails as before
until that folder is removed. Under `/tmp` only these three folders and `/tmp/.dotnet` are writable; the rest stays
read-only. The folder names are `PNPM_LOCK_DIR_NAMES` in `sandbox/sandbox.ts`. Run environments have a private `/tmp`
and need none of this.

**MSBuild worker nodes.** A `dotnet build`/`test` of more than one project makes MSBuild start one worker node per CPU.
The nodes talk to the build over a named pipe, which .NET implements as a Unix socket at the hard-coded path
`/tmp/MSBuild<pid>` (it ignores `TMPDIR`). In the sandbox that fails twice over: the Linux seccomp filter refuses
`socket(AF_UNIX)` (`SocketException (13): Permission denied` in `NamedPipeServerStream`, the stack seen in production
card P4-7), and with Unix sockets opened the `bind()` still fails on the read-only `/tmp` and the build hangs.
Allowing `/tmp` writes would expose other sessions' files, so the runner avoids the nodes instead: every agent gets
`DOTNET_PROCESSOR_COUNT=1`, MSBuild sizes its node count from the processor count and builds in one process, and a plain
`dotnet build`/`dotnet test` works. The trade-off is that every .NET process of the agent (also the test host) sees one
CPU, so builds are not parallel. An explicit `-m:N` with N above 1 still fails; the agent instructions say not to pass it.
Verified through `claude -p` in the real sandbox (4-project solution, two xunit projects) and under bubblewrap in
`test/sandbox-caches.test.ts`, which also shows the same build failing without the variable. The unsandboxed DevOps
engineer is not affected.

### Agent toolchains

The sandbox hides `/home`, and the PATH of the runner service rarely has the tools a project needs (a system `dotnet`
with SDK 8 first, Node under nvm, Go under `~/go/sdk`). The runner therefore keeps one list of **agent toolchains**, each
`{ name, binDirs, readDirs, env, source }`, and gives all of it to every sandboxed agent and chat (new shifts and chats
pick up a change; no restart):

- **PATH:** every `binDirs` (that exists) goes after the `aom` shim and before the service PATH, in a stable order:
  registered by DevOps, then configured, then detected. The unsandboxed DevOps engineer gets the same PATH.
- **Read access:** `binDirs` and `readDirs` are added to the sandbox's readable toolchain paths (with the Node install
  and `toolchainPaths`). They are read-only.
- **Variables:** `env` is merged (the first entry that sets one wins). Credentials are refused: a name containing TOKEN,
  SECRET, PASSWORD, KEY, CREDENTIAL, AUTH, COOKIE or SESSION unless it is on the allowlist (`DOTNET_ROOT`, `JAVA_HOME`,
  `GOROOT`, `ANDROID_HOME`, `RUSTUP_HOME`, ...), a value that looks like a token, key or URL with a password, and the
  names the runner owns (`PATH`, `HOME`, `TMPDIR`, `LD_*`, `AOM_*`, `CLAUDE*`, `GIT_*`, `NUGET_*`, ...).

Sources: **detected** (directory reads only, nothing is started): the .NET root, nvm's default Node, pyenv shims, uv
Pythons, `/usr/local/go` and `~/go/sdk/go*` (`GOROOT`), `~/.cargo/bin` (the bin folder only: the cargo home holds
credentials; the rustup toolchains are readable), sdkman Java/Gradle/Maven (`JAVA_HOME`), mise and asdf shims and
`~/.local/bin`; **config** (`runtimes.claude-code.toolchainPaths`, read access only as before, and the top-level
`dotnetRoot`); **devops**, stored in `<data dir>/toolchains.json` (mode 0600, re-validated on every load).

**.NET.** The `dotnet` muxer resolves SDKs only inside its own root, so one root has to hold them all. The candidates are
`$DOTNET_ROOT`, `~/.dotnet`, `/usr/share/dotnet`, `/usr/lib/dotnet`, `/usr/local/share/dotnet`, `/opt/dotnet`, the
Homebrew locations and the root behind `dotnet` on PATH (symlinks resolved); SDKs are the names under `<root>/sdk`,
runtimes those under `shared/Microsoft.NETCore.App`. The root with the most SDK versions wins (a superset of the others
when there is one; a tie goes to the highest SDK), `dotnetRoot` in `config.json` overrides. The agent gets
`DOTNET_ROOT=<root>` and the root first on PATH. On the owner's machine this is `~/.dotnet` (8.0.425 and 10.0.401), not
`/usr/local/bin/dotnet`. The environment check ("Development environment") no longer asks `dotnet --version`: it reads
`global.json` (with its `rollForward`, default `latestPatch`) and the `TargetFramework(s)` of the projects against the
chosen root and reports `missing SDK 10.0.100 (global.json)`, `missing SDK 10.0 (target framework net10.0)` or
`missing runtime 8.0`, plus a line **.NET SDKs 8.0.425, 10.0.401 (~/.dotnet)**. With "Install packages and tools"
allowed it installs into the chosen root from Microsoft's release metadata, checking each file's sha512 (the default root
is `~/.local/share/guildwise/toolchains/dotnet`); a root that is not writable (`/usr/share/dotnet`) is reported with what to do.

**`aom toolchain`** (outside the sandbox, over the IPC like `aom git`):

```
aom toolchain list
aom toolchain add <name> --bin <dir> [--bin <dir>]... [--read <dir>]... [--env KEY=VALUE]...
aom toolchain remove <name>
```

Everyone may `list`; only the DevOps engineer (shift or chat) may `add` and `remove`. The runner checks every path: it
must be absolute (`~` allowed) and exist, is resolved with `realpath` (a symlink into `~/.ssh` is refused), and may not
be `/`, the home folder or a parent of it, the runner's data folder or anything inside it, or a credential store
(`~/.ssh`, `~/.aws`, `~/.config/gh`, ...); a bin folder must contain an executable. A registered name replaces a detected
one. The DevOps instructions say: after installing a tool for the agents, register it, and prefer user-space installs
(`~/.dotnet`, `~/.local`, `~/go/sdk`, nvm, pyenv/uv, sdkman, mise/asdf). The agents' instructions list the toolchains
(`Toolchains available to you: dotnet 8.0.425, 10.0.401; node-nvm 22.1.0; ...`) and tell them to ask `aom devops`
instead of installing a tool themselves.

**Workstations page.** The runner reports the list (`toolchains.report`: names, versions, folders and variable *names*,
never a value) after `welcome`, when it changed and after every `aom toolchain add|remove`; the card shows **Agent
toolchains** with the source ("detected", "added by DevOps on <date>") and, for the owner, **Remove** on the ones DevOps
registered (`toolchain.remove` command). Verified in the real bubblewrap sandbox with `/home` hidden: net8.0 and
net10.0 projects build and run from `~/.dotnet` although `/usr/local/bin/dotnet` (SDK 8 only) is first on PATH
(`test/sandbox-dotnet-roots.test.ts`, skipped without bwrap or dotnet).

### Commit identity

Every commit the runner or an agent makes carries the owner's own name, so the work reads as the owner's.
One resolver (`src/git/identity.ts`) picks the identity, in this order:

1. the project setting **Commit as** (name and e-mail, Project settings; arrives as `commitAs` in `shift.start`,
   `finalize.execute`, `repo.create` and, per repository, in the `spec` of `housekeeping.run` and of the DevOps
   hygiene request, which the nightly check uses for its saved-work stashes; null = none, absent = an older server),
2. the clone's repository-level `git config user.name` / `user.email` (a card worktree shares the clone's config),
3. the workstation user's global git config, then the system one, as the runner's OS user sees it,
4. none: the runner refuses to commit. A shift that works in a repository is rejected (`internal`, detail
   `no_commit_identity: ...`); the card gets a note and the desk one alert per workstation and project; a finalize returns
   the same message. It names the three places to set the identity. There is no fallback to an agent or product name.

Name and e-mail come from the same level (a level with only one of them is skipped). The identity is used as author and
committer by: the agent sandbox (its `.gitconfig` and `GIT_AUTHOR_*` / `GIT_COMMITTER_*`, so an agent commits as the owner
whatever it types), the shift-end leftovers commit, finalize merges, the merge of main into the working branch and the card
branch, rebases, saved-work stashes, the first commit of `repo.create`, and the knowledge vault clones (vaults have no
project: steps 2 and 3 only). Messages are plain: `[<ticket>: ]Work in progress`, `[<ticket>: ]<title>` for merges and
pull requests, `Update notes <time>` for vault syncs; the ticket is the tracker key the card came from, never a card ref.
The runner reports the identity each clone would use (`identity: {name, email, source}`) in `hello` and `repos.report`; the
web app shows it in Project settings. Tests set `GIT_CONFIG_GLOBAL` to a temporary file (`test/setup-git.ts`); nothing reads
the real `~/.gitconfig`.

### Sign off commits (DCO), capability `sign-off:1`

The project setting **Sign off commits (DCO)** (default off, with a per-repository override) reaches the runner as
`postAs.signOff`: the normalized remote URLs whose value in effect is on (`signOffFor(plan, url)` in `packages/shared`).
The plan is `null` when no app is selected and nothing signs off, so payloads of everyone else are unchanged. One rule
lives in `src/git/sign-off.ts`: the setting on means every commit gets `Signed-off-by: <name> <email>` of the identity
resolved above (the author; never another one, and no identity still fails as before). The setting off means every path
does what it did before: the release paths (`landByMerge`, `mergeBack`, `commitRelease`, `commitPrepare`) use the explicit
request, else `detectSignOff` (`dco.ts`), the submodule pin always signs, and everything else adds nothing. `addSignOff`
never adds an identical line twice.

Agents run git themselves and no hook can force a trailer (`--no-verify`, `commit-tree`, `core.hooksPath`), so the runner
signs what they made, with no agent process running: `sealBranch` rewrites the commits of the card branch that lack the
line (same tree, author, committer and dates; merges included) and moves the branch by compare-and-swap. It runs at a
build handoff, before the diff and the evidence head are measured, at the end of a shift before the shift-end tip is
recorded, and again at finalize after the rebase, before anything is merged or pushed. Commits that are on origin or on the
base branch are never rewritten. The runner's own commits (leftovers, merges, syncs of main, rebases, release and docs-prep
commits, saved-work stashes, the first commit of `repo.create`) carry the trailer when they are made. The server refuses a
command with `runner_too_old` when a repository signs off and the workstation lacks `sign-off:1`. The repository scan
reports `signOffRequired` (from `detectSignOff`) for the hint in project settings.

### Acting as the project's app (push, fetch, `gh`)

A project that posts as a GitHub App sends its post-as plan (`postAs`) with `shift.start`, `finalize.execute`,
`repo.create` and the forge commands (`repo.open_pr`, `repo.release_facts`, `repo.list_prs`, `repo.list_merged_prs`,
`repo.clone`, `repo.access`, `pr_review.run`, `pr_review.post`, `branch.check_merged`, `repo.sync`). The commit identity
of an app repository is the bot (`<slug>[bot]`, from `postAs`), ahead of every step above. The credentials come from `forge/app-actor.ts`:
`actorScope(forgeEnv, broker, plan, tripwire)` returns the forge env, the git `auth` and `actorFor(url)` for one payload.
Without a plan, or for a repository whose plan entry is not `source: 'app'`, it is exactly today's env and `gitAuthFor`.

- **git:** `GitHubForge.gitAuth` gives an app repository a credential helper env with `x-access-token` and a token minted
  for that one git process (plus `AOM_GIT_APP`). The token is never in a remote URL, a git config file or a long-lived
  env var. Every push and fetch (completion, rebase, sync-main, merged-branch checks, release ship/publish/docs prep,
  submodule pins, `repo.create`) asks for its auth right before the git command, so a push hours later gets a token
  that is valid then (the broker refreshes it before expiry).
- **`gh`:** each call gets `GH_TOKEN` (`GH_ENTERPRISE_TOKEN` on GHES) freshly fetched for that call. The review poster
  posts with the app token for app repositories.
- **Fail closed:** a mint failure is `AppIdentityError` (`app_identity_failed: <app>: <reason>`), never a fallback to the
  owner's login. An `ssh` origin on an app repository fails at shift or command start, before any bot commit. A push
  tripwire (per runner root, `forge/app-repos.ts`) refuses a push to an app repository that carries no app credential.
  It follows the server's current plan: a `shift.start`, or a command whose payload schema has a `postAs` field, that
  acts on a repository (the payload's own `remoteUrlNormalized` or its worktree's; reference repositories do not count)
  without an app entry for it in its plan, including a payload with no plan once the owner deselects the app, releases
  that repository, so its pushes go out with today's credentials again. A command that never carries a plan
  (`repo.commit_status`, `release.ref_cleanup`, runs, DevOps environments, ...) releases nothing. Pushes
  that have no app path (DevOps hygiene, saved work, branch cleanup) are refused for an app repository: they fail
  closed rather than push as the owner.
- **Branch protection:** a refused push is described by `describePushRejection` (`git/gh.ts`): the rule and the bypass or
  permission the bot needs.
- **Agents** stay credential-free: their sandbox has the bot identity for commits and no token; the runner pushes. A
  delegate that works in its caller's worktree commits with the caller shift's identity.

### `repo.release_facts` (read-only)

Read for the "Ship release" proposal. For a repository the runner fetches the main branch, the working branch and the
release tags (a tag fetch that fails is not fatal), then reads the last `vX.Y.Z` tag reachable from the working branch
(pre-release tags count), the commits since it (at most 1000), the files changed since it, `CHANGELOG.md` at the head and
each component rule's version file at the head and at the tag. It counts the files each rule's globs match itself and
sends the raw file text; the server reads the version. It never pushes, tags, creates a branch or checks anything out, and
a missing clone, a missing branch or an unsafe ref come back as an answer (`ok: false` with the reason), not a failure.
Runners announce the capability `release-facts:1`; the server asks only a runner that has it.

When the working-branch head has a `.gitmodules`, the answer also lists `submodules`: for each declared submodule its
path, normalized url and pinned commit (the gitlink at the head). The payload's `projectRepos` names the project's other
repositories by normalized url; a submodule whose url matches one is compared with that repository's latest release tag
(highest `vX.Y.Z`, pre-release tags count), read from the runner's own registered clone of it under that clone's lock with
its origin's credentials (a tag fetch, and a fetch of the pinned commit when it is missing; these are the only writes, and
only into that clone). The state is `pinned` (the pin is the latest tag's commit), `behind` (the latest tag is not in the
pin), `not_on_release_tag` (an untagged commit after the latest tag), `not_checked` (outside the project, no release
tags, or no `projectRepos` sent) or `unknown` with the reason (no clone on this workstation, the fetch failed, the pin is
not in the clone). Only the normalized url is stored, never the raw url. Without a `.gitmodules` the field is absent.

### `release.ship`

The release commit of an approved "Ship release". It runs under the per-clone lock, in a throwaway integration
worktree cut from `origin/<working branch>` (never in the user's checkout, never on the main branch):

1. **prepare**: fetch the working branch and the tags; refuse when tag `v<version>` already exists.
2. If `origin/<working branch>` already has `## [<version>]` in CHANGELOG.md, the answer is `alreadyDone` with that commit
   and nothing is made; a kept ref left by an earlier run that was lost after its push is removed then. A commit made by
   an earlier attempt but not pushed (kept under `refs/guildwise/release/<version>`) is pushed as it is when its parent is
   still the branch tip; if the branch moved, it is made again and a notice says so.
3. **components**: the shared `componentBumps` reads each rule's version file at the tag and at the head; only a rule whose
   files changed since the tag and whose version is not already raised is written (`replaceComponentVersion` with the
   approved version). A missing file or a pattern that does not match stops the step. The version file is read
   byte-exact (`git show` with `keepFinalNewline`: the final newline, CRLF and a BOM are kept) and only the version value
   changes; a bump that would change any other byte (a different length delta or final line ending) stops the step. No
   newline is added to a file that had none (the format check adds it when the repository's formatter asks for it).
4. **changelog**: `## [Unreleased]` moves under `## [<version>] - <date>`, an empty `## [Unreleased]` stays above it, and the
   intro line gets one sentence per rule (`Runner 0.1.64.` or `Runner 0.1.63 (unchanged).`). Without a CHANGELOG.md the
   approved notes become a new one. The CHANGELOG always ends with exactly one line ending, in the file's own style
   (trailing blank lines are dropped; CRLF stays CRLF).
   **format check**: the repository's own formatter runs on exactly the files steps 3 and 4 wrote, in the integration
   worktree, before anything is committed (`apps/runner/src/git/release-format.ts`). The tool is found from the
   configuration at the worktree root: `biome.json`/`biome.jsonc` (biome first), else a prettier config (`.prettierrc*`,
   `prettier.config.*` or a `"prettier"` key in package.json). Its program is `<clone>/node_modules/.bin/<tool>`, then
   the first one on the toolchain PATH; never `npx`, an install or the network. It runs a fix pass (biome
   `check --write --no-errors-on-unmatched --files-ignore-unknown=true`, prettier `--write --ignore-unknown`) and then a
   verify pass (`check` / `--check`) on the files as `./<path>` arguments; the verify exit code decides. A fix lands in the
   release commit, and the notice `Format check: <tool> ran on <files> (<commands>): passed; it fixed <files>.` goes into
   the result. A verify failure (or a timeout, 2 minutes per pass) stops at step `commit` with the files it names and the
   tool's output: nothing is committed, kept or pushed, so Retry starts over. No configuration, no program, or a Windows
   runner skips the check with the notice `Format check skipped: <reason>.`; the byte-exact writes above still hold. A
   formatter that touched any other file is refused by step 5 (unexpected changes).
5. **commit**: `chore(release): <version>` as the project's commit identity (the same resolution as a merge). `--signoff` is added
   when the repository asks for a DCO (`.github/dco.yml`, a workflow or `.gitlab-ci.yml` that checks `Signed-off-by`, or a
   CONTRIBUTING.md naming the Developer Certificate of Origin).
6. **push**: the commit goes to `refs/heads/<working branch>` as a fast-forward. A push is never forced, and a protected
   branch is reported with the host's own message.

A failure comes back as an answer (`ok: false`, the `step` and git's message), never a crash. Runners announce `release-ship:1`.

### `release.ref_cleanup`

Sent when the owner dismisses a stopped release, to every workstation with the clone that announces
`release-ref-cleanup:1`. The payload carries `shipId`, `repoId`, `remoteUrlNormalized` and the `version` (a release
version, checked by the schema), never a ref name: the runner builds `refs/guildwise/release/<version>` itself, checks it
with `isSafeGitRef` and the prefix (one level under `refs/guildwise/release/`, nothing else is ever deleted) and deletes it
under the per-clone lock. A missing ref, or no clone on this workstation, is a success (`{ ok: true, deleted: false }`);
an unsafe ref is refused (`ok: false`). The server treats the answer as terminal and does not retry it. An offline
workstation gets the command when it reconnects; an older runner without the capability is never sent it.

### `release.docs_prep`

One step of Release prep (docs and videos) in one repository (`apps/runner/src/git/release-docs-prep.ts`), always under `withRepoLock`. The payload carries `runId`, `releaseBranch`, `mainBranch`, `step` (`analyse`, `commit` with `phase` `prepare` or `push`, or a content step) and, after `analyse`, its `summary` and `base`.

- **analyse** fetches the release branch, the main branch and the tags and reads (writes nothing): commits, merges with card keys, and files by area since the newest release tag merged into the branch (`lastReleaseTagAt`), else since the merge base with main. A branch missing on origin answers `state: skipped`. It deletes kept refs of other runs.
- **content steps** (handlers in `release-docs-prep-steps.ts`) run in a throwaway worktree and commit locally to `refs/guildwise/docs-prep/<run>/work`. A step must produce byte-identical files when its content is already on the branch.
- **Project commands run in the sandbox.** Every command a step runs (the PDF guide build, the assistant pack, the videos voice probe, build, Playwright install, recorder and database cleanup) goes through `ctx.exec`, which `release-docs-prep-exec.ts` runs inside the runner's bubblewrap profile (`runs/sandbox.ts`): the step's worktree and scratch folder are writable, plus the shared caches in `<data dir>/cache` (the pnpm store, `ms-playwright` for the browsers and `corepack` for pnpm itself) and a private `/tmp`; the runner's data dir, the machine data dir (other pairings), the credential folders of the home and the session sockets are hidden; the environment is scrubbed of the runner's own and secret variables (videos also gets `AOM_VIDEO_HOME`, bound read-write, and `AOM_FFMPEG`, `AOM_KOKORO_PYTHON`, `AOM_PIPER`, `AOM_E2E_PG_HOSTPORT`); the network is the host's, as for run steps (a cold cache fetches pnpm and packages from `registry.npmjs.org` and Chromium from Playwright's CDN; the recorder uses loopback). It fails closed: without Linux and a working bubblewrap, or on a bubblewrap setup error, the step fails with `release prep step '<step>' ...` and the command is never run unsandboxed. The runner's sandbox mode setting does not apply here. No step may start a process itself (`test/release-docs-prep-sealed.test.ts`); the runner's own git work (worktree, lock, commit, push) is not a project command and runs as before.
- **The assistant pack step is a safety net.** Cards keep the pack fresh (the writer's regeneration and the "assistant pack" handoff check, see "Handoff checks"), so this step normally changes nothing and reports `regenerated: 0`. It uses the same generator command.
- **commit / prepare** squashes `work` into one commit on the branch tip (carried over by cherry-pick when the branch moved), as the project identity; no change, no commit. **commit / push** pushes it to `refs/heads/<release branch>` with `pushFastForward` (no force, never main, never a tag) and answers `alreadyPushed` when it is on origin already.

- **videos** (Generate videos, `release-docs-prep-videos.ts`) has phases. **plan** (under the lock) checks the voice and ffmpeg, maps the full `base..head` diff to videos with `e2e/video/screens.json` and compares each selected video's inputs hash with `e2e/video/renders.json` (`up_to_date` videos are not rendered again); a repository without `screens.json` answers `skipped: no videos`. **render** runs **outside the repo lock**: the lock is held only to add its own detached worktree from the work ref and, at the end, to commit the files locally to it. It runs `pnpm install` and `pnpm build`, then `AOM_VIDEO_SLUG=<slug> pnpm --filter @aom/e2e video` per video into a staging `AOM_VIDEO_OUT` with its own `AOM_VIDEO_PORT` and `AOM_VIDEO_DB` (dropped at the end), checks the sidecar voice, copies the four files to `media/videos/` and updates `renders.json`. Rendered files are kept in a render cache in the data dir (`release-prep/videos/<repo>/<slug>/<inputs>/`), so a retry or a redelivered command copies them instead of rendering again. Every failure is named per video.
- **What the workstation needs for videos:** the offline voice (Kokoro `af_heart`, `e2e/video/setup-voice.sh`), ffmpeg, the Playwright chromium browser, Postgres on 127.0.0.1:5433 and Mailpit on 1025. The step never sets `AOM_VIDEO_TTS`, `AOM_VIDEO_VOICE` or `AOM_VIDEO_SPEED`; it fails with `voice unavailable: ...` when the voice is missing, when the runner's environment selects another voice, or when the existing videos disagree on their voice, and with `ffmpeg unavailable: ...` without ffmpeg; a missing browser, Postgres or Mailpit fails each video's recording with the harness's own error. It never renders silent or with another voice.

Answers are `{ok, state: passed|failed|skipped, error?, summary?, report?, files, commit?, pushed?}`, never a crash. Runners announce `release-docs-prep:1`. A runner that handles the per-repository user guide path also announces `release-docs-prep-guide-path:1`; the server fails the guide step of a repository that has its own path on a workstation without it.

The `guide` step's `stepInput` carries `guidePath` (repository-relative, default `docs/USER-GUIDE.md`), `guidePathConfigured` and `repoName`. The path is checked with the shared `normalizeGuidePath` (no leading `/`, drive letter or `..`, must end in `.md`) and must stay inside the worktree after symlinks are resolved. A missing file fails the step naming the path, branch and repository when `guidePathConfigured` is true, and is skipped (`no user guide`) when it is not. The PDF guide is rebuilt only for a file named `USER-GUIDE.md`, because the repository's scripts read that name; for another name the output says `no PDF build` with a note.

**Writer work of the content steps (GWP-134).** Write changelog, Update user guide and Generate videos get their text from *release prep tasks*: `release_prep` shifts (see `shift.start`), not from `release.docs_prep`. The runner's changelog and guide handlers only apply and check what the writer proposed: the guide has phases `check` (is there a guide, which changes still need describing; no guide answers `state: skipped`, note `skipped: no user guide in this repository`) and `apply` (applies the checked edits, rebuilds the PDF guide); the changelog applies `payload.changelog`. A writer shift runs in a detached worktree of the release work and may change only `release-prep-proposal.json` (changelog and guide) or the video files; at `aom prep done` the runner checks the proposal (the guide edits with `checkGuideUpdate`) and refuses the report with the findings so the agent fixes it in the same shift. **Update Help articles (GWP-136)** works the same way: phases `check` (reads the direct `*.md` children of `stepInput.helpDir`, default `apps/web/src/help/articles`; no articles answers `state: skipped`, note `skipped: no Help articles in this repository`; the report lists the uncovered changes that match a Help section or touch the app that shows the Help), `write` (a `help_edits` release prep task) and `apply` (applies the checked edits with `applyHelpEdits` and `checkHelpUpdate`; a refused update writes nothing and fails the step, and any changed path outside the Help folder fails it). Edits name an article by slug and a section by anchor id, so a write outside the folder cannot be expressed; every anchor (explicit or derived), every article header and every heading line must survive. **Workstation needs:** an active BA, architect or builder agent (videos: a builder) with a working model account **on the workstation that has the repository**; a BA on another workstation is no longer used. A runner that predates this change cannot take writer tasks: it does not announce `release-docs-prep-writer-tasks:1`, and the server fails the step with "needs a newer runner ... Update the runner and retry prep" before its first phase. Runners announce `release-docs-prep-writer-tasks:1` as well.

### `release.publish`

After the release commit: bring it to the main branch, tag it, create the forge release. It runs under the per-clone lock
and works every step out again from git and the forge on each run, so a repeat or a Retry continues where it stopped.
It never forces a push, never uses `--tags`, never moves a tag and never edits a release. It fetches the main branch and the
working branch (never tags with force, never checks out in the clone).

1. **land**: the release commit `R` (from `release.ship`) must be on `origin/<main>`. If `R` is an ancestor, the commit to tag is
   the first-parent commit of main that brought it in (the merge commit; `R` itself after a fast-forward). Otherwise, in
   `pr` mode with the release PR's address, the forge is asked (`changeState`): open or unknown means `waiting`, closed fails
   `land`, merged reads the merge commit (squash and rebase merges) and waits until main shows it. In `merge` mode (the
   project lands work without pull requests) `R` is merged `--no-ff` into main in a throwaway worktree as the project identity
   (signed off when the payload says so or the repository asks for a DCO) and pushed to `refs/heads/<main>` without force; a
   conflict fails `land` and aborts the merge; a protected main falls back to opening the release PR.
2. **tag**: `git tag -a v<version> -m "<release name> <version>"` on that commit (the tagger is the commit identity) and
   `git push origin refs/tags/<tag>`. A tag already on the remote at the commit is reported (`existed`); on another commit it
   fails `tag` and is never moved; a local tag the remote lacks is pushed. CHANGELOG.md at the tag target must hold
   `## [<version>]` (else `tag` fails and nothing is tagged).
3. **publish**: GitHub through `gh release create <tag> --verify-tag --title ... --notes-file - --latest|--latest=false`
   (notes on stdin), GitLab through `POST /projects/:id/releases`. The release exists already: reported, not touched.
   Azure DevOps, Bitbucket and plain git have no release pages: the answer is `release.state: none` with the text that no
   release page was created. `--latest` only for the highest non-pre-release version among the remote release tags.

The release name is the repository's **Release name** setting (default: the project name) and is what the card calls
"<Project name>". A failure comes back as an answer (`ok: false`, `failedStep` land, tag or publish, and git's or the
forge's message). Runners announce `release-publish:1`.

### Git worktrees

Worktrees are created under `worktrees/<KEY>-<project id prefix>/<REF>/` (project keys are only unique per
organization, so the project id keeps two same-keyed projects on one workstation apart) and reused across stages of the
same card. Worktrees created by older runner versions under `worktrees/<KEY>/<REF>` keep working: reuse follows the path
the server recorded for the card. They are removed after finalize (`worktree.remove`), when the card ends without a merge, and by the sweep below.

#### A new card worktree is prepared (1.7.0)

**Build for E2E before a Test shift.** Before a tester's card shift in a repository with an E2E suite and a root build
script (`<pm> run build` of the detected node stack), the runner builds the worktree through the same preparation
(run-step sandbox, network `none`, as the runner user), with its own limit (`e2eBuildTimeoutMin`, default 15; switch
`e2eBuild`). The stamp (`<data dir>/worktree-builds/<hash of the worktree path>.json`, in `RUNNER_PRIVATE`) holds the
commit and hashes of the tracked and changed files outside the project's E2E globs and `docs/`, and of the dependency
files. Equal hashes: no build (`Build up to date at <commit>`). Changed sources: rebuild; changed dependency files:
install first. A failed install or build rejects the shift with `worktree_failed` (command, exit code, output tail);
the stamp is written only after success. Without a run-step sandbox the build is skipped and the shift says so.

When a card shift's `git worktree add` creates the card worktree (not when it reuses one, and never for a resumed shift),
the runner prepares it after it accepted the shift and before the agent starts: the project's dependency installs from the toolchain table (`pnpm install`, `npm install`, `dotnet restore`,
`uv sync`, `go mod download`, ...; the same steps the Development environment check runs) run in the project folder, in
the run-step sandbox the handoff checks use (shared package caches, credentials masked) with `CI=true` (poetry and pipenv keep their virtualenv in the project; `bundle install` and `cargo fetch`, whose output
would stay in the sandbox's private home, are not run). Without a run-step sandbox on the workstation the installs are
skipped, not failed. It does not depend on the "Install packages and tools" DevOps access, which governs installing tools on
the workstation itself. The whole preparation has a 5-minute budget and stops with the shift. Afterwards `git status` is as before: a tracked file an
install rewrote (a lockfile) is restored, a new file outside `.gitignore` is removed, and both are reported. Nothing is
retried: a failed or cut-off preparation is a line in the shift's progress, a note on the card, `shift.started.worktreePrep`,
and a paragraph in the agent's instructions that names what was not prepared (the agent asks DevOps only for that). The
config switch `prepareWorktrees` (default `true`) turns it off.

**Offline, from the shared package store (handoff checks release).** The installs run with no network: the run-step
sandbox gets a network namespace of its own (`--unshare-net`) and the offline package-manager environment of the handoff
checks (below). pnpm cannot re-verify a lockfile against its supply-chain policies offline (that needs registry metadata),
so the preparation trusts the committed lockfile (`pnpm_config_trust_lockfile`); the config switch `prepTrustLockfile`
(default `true`) turns that off, and such an install then fails at once with a plain reason. A package missing from the
store fails fast with "not in the shared package store: <package>; ... run the install in your shell (it fills the store)";
nothing waits for the time limit. A worktree whose dependencies were never prepared (a card in flight, a reused worktree)
is prepared once, before the first handoff checks of a shift.

### Handoff checks

Every **success handoff of a builder, a tester and a writer** on a card with a worktree (`aom handoff`, `aom test pass`,
`aom outcome done`), and any role's build handoff at a stage that keeps build evidence (a custom role), runs the project's confirmed checks (kind `check`: lint, format, typecheck), and at a builder's
handoff the unit tests of the files the card changed. The server sends them in `brief.checks` (`suites`, and `units` for a
builder only); the runner runs them, never the agent, on the committed head (a tester's or writer's leftovers are committed
first, as a builder's are), one after the other in the order format, lint, typecheck, then the unit runs, which run in parallel where the workstation allows ("Parallel unit runs" below). Each check and
each unit run has its own limit (a check's `timeoutMin`, a unit suite's `handoffTimeoutMin`, default 5 minutes); together
they share one total (below).

- **Time bound.** The runner's whole work for one handoff has one deadline, the total handoff budget
  (`handoffBudget` in `packages/shared/src/cards/lean-v6.ts`, the same function the Environments page uses): the smaller of
  the sum of the own limits of the suites that run at that handoff (every confirmed check's `timeoutMin`, and at a builder's
  handoff every confirmed unit suite with a handoff command: `handoffTimeoutMin`) and the project's **handoff budget cap**
  (`handoffBudgetCapMin` in the project's test settings: whole minutes, 8 to 60, default 20 for every project, edited on
  the Environments page; delivered in `brief.checks.handoffBudgetCapMin`, an older server sends none and the runner uses
  20). Three suites of 10 minutes get 20 minutes with the default cap, a 3-minute and a 4-minute suite get 7, and with the
  cap at 40 the three get 30. With no suite that has a limit to add up, the fixed fallback `HANDOFF_WORK_BUDGET_MS` (8
  minutes) is the total. The dependency refresh (at most `HANDOFF_PREP_BUDGET_MS`, 1 minute, retried at the next handoff
  when it did not finish) counts against the total, so with a small total less is left for the runs. The group limits
  follow the total; a suite still ends at its own limit while the total has time left. A check (lint, format, typecheck) cut by the total is a
  `timeout`, which refuses; a unit run cut by it follows "Not finished, no failures" below, and its summary names the real total ("the 20-minute handoff budget ran out"); a run that hit
  its own limit says so. The runner logs the total and its reason at each handoff, and the Environments page shows it
  ("Total handoff budget: 20 min (sum 30 min, capped at 20)"). A cap above 20 minutes is for large suites: the checks
  come out of the card's shift.
- **Timeout retry (GWP-454).** At a builder's, tester's or writer's handoff (`RunChecksInput.timeoutRetry`, passed only
  by `ShiftSupervisor.handoffChecks`), a run stopped at its own limit (every check, the assistant pack check, every unit
  and guard run) runs once more with `timeoutRetryMin(limit)` = min(2 x limit, `CHECK_TIMEOUT_MAX_MIN` = 10) minutes
  before its result counts; a 10-minute run is retried at 10. Not retried: a run cut by the handoff budget (its "budget
  ran out" text stays), findings, a unit run with a failure seen before the cut, a run that could not start, a stopped
  shift. Before the retry the runner SIGKILLs the first run's process group and waits up to 5 s until it is gone
  (`reapGroup`; it skips the retry if the group stays). The retry launches afresh (key suffix `r`, new tmp dir, run id
  and forwarders) and writes `<check>-<sha8>-retry.log`. It moves the handoff deadline by its own limit, so it is never
  cut by the budget and later runs lose no time; all retries of one handoff add at most the handoff budget again (worst
  case twice the budget; without allowance left the row says "not retried"). At most one retry per run per `aom handoff`.
  The progress line says when a retry starts; the row's `timeoutRetry` evidence field holds both limits; the summary
  says "passed on retry" or "timed out after 5 minutes, retried with 10 minutes, timed out again" (a unit run keeps the
  GWP-118 "not finished, no failures" prefix); the accepted summary adds "Timeout retries added up to N min". A refusal
  for a timed-out row and the "cannot run" desk alert (`brokenCheckAlertBody`) name the limit field
  (`checkTimeLimitHint`). The conflict pre-move step, post-merge runs, regression units, CI jobs and the pack
  regeneration never retry.
  An overloaded timeout (GWP-744, below) waits for the load to drop inside this same retry: a run still gets at most one
  automatic retry per `aom handoff`, whichever reason applies.
- **Machine load at a timeout (GWP-744).** After a run that timed out (also one cut by the budget, and in the conflict
  pre-move step), the runner reads the machine load once (`checks/machine-load.ts`; never on a timer, capped at 5 s, a
  probe failure never changes a verdict): `os.loadavg()` and the cores, and each process's share of the processor time.
  On Linux that share comes from two `/proc/<pid>/stat` samples 1 s apart against the total ticks of `/proc/stat`; on
  macOS from one `ps -A -ww -E -o pid=,ppid=,%cpu=,command=` (the recent average). No root is needed. A process whose
  environment holds `AOM_SHIFT_ID` heads its shift's subtree (descendants by ppid); a process under a running shift is
  labelled "<card ref> <role>" (other shift kinds: their kind and role; an unknown id: "session <id8>"); the runner's own
  descendants are "handoff checks (runner)"; the rest is "other". The top 5 by share plus "other" are kept. Other
  platforms record nothing. The row's evidence field `load` holds `first` (and `retry` when the retry also timed out,
  and `waitedMs`).
  - **Overloaded** means max(load1, load5) > `handoffOverloadFactor` (default 1.5) x cores; the last timeout of a row
    decides. The status stays `timeout`; the summary starts with "the machine was overloaded (load 112 on 16 cores;
    busiest: ...)". The refusal calls it an environment problem, not a failure in the code or the check, and says to wait
    a few minutes and run `aom handoff` again; when every blocking row is an overloaded timeout it does not tell the
    agent to ask a question. A timeout that is not overloaded keeps its text and gets one "Machine load at the timeout"
    line.
  - **The wait.** An overloaded first timeout that qualifies for the GWP-454 retry first waits for the load to drop:
    load1 is read every 15 s until it is below the threshold, for at most `handoffOverloadWaitMin` (default 5 min), cut
    to what the retry allowance has left, and ended by the shift's stop. The grant and the wait are claimed together, in
    the same tick, and the unused part of the wait is given back. The deadline and the in-flight "at most N more
    minutes" grow by the time waited. The progress line names the load, the busiest shifts and the wait.
  - **Where it shows.** The refusal note on the card names the load and the busiest shifts of each timed-out row. The
    server leaves overloaded rows out of the `handoff_check_broken` alert and its "twice in a row" rule, raises one open
    `machine_overloaded` notice per workstation ("Workstation "x" was overloaded during handoff checks", an environment
    item), and adds the load line to the broken-check alert of a normal timeout. An accepted handoff whose check passed
    on its retry after an overloaded first timeout gets a system card note. A question that says "the machine was
    overloaded" gets the environment problem key `env:<ws>:machine:overloaded`, so cards share one Desk question.
- **One run, many short waits.** An agent's shell command is capped (15 minutes for Claude Code) and a command that is
  silent for 20 minutes trips the idle watchdog, so a total of 20 minutes or more cannot be one blocking `aom handoff`.
  The checks therefore run once in the background of the shift (`ActiveShift.checksInFlight`), and one `aom handoff` call
  waits for them at most `HANDOFF_CALL_WAIT_MS` (8 minutes, plus the server's verdict wait of at most 2 minutes). When they
  are still running it answers that they are still running and to run the same command again. That answer is not posted on
  the card and is not a check status. A repeat call at the same commit joins the same run (the checks are not started
  again); only the call that sees the result sends the report. A call at another commit is refused until the run ends,
  and a second call that arrives while another one waits is refused as before. A failing check still refuses the handoff.
  A run that ends while no call waits is not lost: the next `aom handoff` at the same commit finds every finished result in
  the cache. A shift with confirmed checks but no card worktree or start commit is refused, never let through.

- **Where they run.** `RunManager.checkLaunch`: the run-step sandbox profile (credential folders, the runner's data dir and
  the buses masked, no .NET user secrets), with `network: 'none'` (bubblewrap `--unshare-net`, only loopback; where the host
  forbids unprivileged network namespaces the runner logs a warning once and goes on with the environment only) and the
  offline package-manager environment (`checks/offline-env.ts`): `pnpm_config_verify_deps_before_run=false`,
  `pnpm_config_offline=true` and their `npm_config_*` twins (pnpm 11+ reads only `pnpm_config_*`, pnpm 8-10 and npm read
  `npm_config_*`), `npm_config_yes=false` (`npx` never downloads), Yarn Berry, Corepack (`COREPACK_HOME` at the real home's
  cache when it exists) and `UV_OFFLINE`/`PIP_NO_INDEX`; `dotnet format` gets `--no-restore`. Nothing is downloaded during
  a check. Root cause this fixes (1.8.0): pnpm 11+ checks the install state before every `pnpm run` and, finding the
  worktree's `node_modules` missing or stale, starts an install that first verifies the lockfile against its supply-chain
  policies (registry metadata) and then fetches tarballs with retries; with no resolver in the sandbox (the `/run/systemd`
  mask hid `/etc/resolv.conf`'s target on systemd-resolved hosts; run steps now get that one file back, see the Service sandbox) every check timed out after 5 minutes. Now such a check
  fails at once ("biome: not found", `ERR_PNPM_NO_OFFLINE_META`) and is reported as a missing tool.
- **Test temp root in unit runs (GWP-102).** The account home is read-only in the check sandbox, so a suite cannot make
  its folders under `~/.aom-test` there. Each sandboxed unit run (a builder's handoff unit runs and a suite card's
  regression unit suites) gets one private folder: `<check tmp>/test-root` on the host (mode 0700, emptied first), bound
  read-write at `<runner data dir>/check-test-root` inside the box (a mount point in the tmpfs that already masks the
  data dir, so nothing is created under the home and the path lies outside every tmp root) and passed as `AOM_TEST_TMP`.
  It is the only writable path a unit run adds; lint, format and typecheck get neither the folder nor the variable, and
  neither does an unsandboxed run (it uses `~/.aom-test`). The folder goes with the check tmp when the run ends, pass or
  fail; at start the runner removes `aom-check-*` dirs a crashed runner left under the agent temp root after 24 h
  (`removeStaleCheckTmps`). With a symlinked data dir there is no tmpfs to mount it in: the runner logs a warning once
  and the run gets no test root.
- **Test services in unit runs (GWP-248).** A builder's handoff unit runs reach the local test services the project
  declared in Project settings > Local test services (see "Local test services (GWP-41)"), and nothing else. The route
  does not use any proxy: for each declared service that `decideCheckServices` (`sandbox/test-services.ts`) allows (a
  builder card shift, a loopback host, not the runner's own or a run environment's port, not 3128 or 1080, Linux only)
  the runner listens on one Unix socket in the check's private tmp dir (`<check tmp>/svc/<port>.sock`, `/tmp/svc/<port>.sock`
  inside; `runs/forward.ts startServiceForwards`) and connects each connection to that declared `host:port` only.
  `RunManager.checkLaunch` wraps the unit command in `CHECK_BRIDGE_SCRIPT` (`shims.ts`), which starts one `socat
  TCP-LISTEN:<port>,bind=127.0.0.1 UNIX-CONNECT:<socket>` inside the check's `--unshare-net` namespace, so the project's
  default URL (`127.0.0.1:5433`) works unchanged; any other host or port inside the check is still refused. The wrapper is
  used only when the check is sandboxed and has a network namespace of its own; with the host network (no unprivileged
  namespaces) or unsandboxed the database is reached directly and nothing is added. Lint, format and typecheck get no
  services. The forwarders are closed after every run, also on a timeout.
  - **Isolation.** Each unit run gets `AOM_TEST_RUN_ID` (`c` + 8 of the shift id + 8 of the head + 4 random hex). The
    `apps/server` suite then uses the database `aom_test_<id>`: `test/global-setup.ts` creates it, marks it with the
    comment `aom-test-run <time>`, migrates it and drops it (`WITH (FORCE)`) at teardown; a killed run's database is
    dropped by the next run's sweep after 12 hours. Only marked databases are ever dropped (never `aom_test`, `aom_test_core` or one made by
    hand). An explicit `AOM_TEST_DB_URL` still wins. Two handoffs at once, the parallel unit runs of one handoff, or a handoff during a regression run, never
    share data. Regression runs (`startRegressionUnits`) are unchanged: host network, no run id, the shared `aom_test_core` (the
    suite's default without a run id; only core migrations run there, so the hosting extension's tables never reach it).
  - **Environment problem.** When the runner's forwarder cannot connect to a declared service, the bridge cannot start
    (exit 125, `aom-check: environment: ...`, for example socat missing), or the output has a refused connection to a
    loopback `host:port` and names no failing test file, the unit run is `error` with the summary `environment problem:
    ...` and the evidence field `environment` (the `host:port`). It is never `passed` and lists no failing tests; the
    refusal says it is not a failure in the builder's code and to ask DevOps or ask with `--topic environment`.
  - **Counts.** A unit run's summary carries the real counts the test runner printed (vitest and jest), for example
    `passed: 12 tests in 3 files` or `1 test file failing (1 failed, 11 passed of 12 tests in 1 file)`.
  - **Time.** The bridge adds under 0.1 s. A fresh `aom_test_<id>` database (create plus all migrations) adds about
    4 seconds to an `apps/server` run on a developer workstation (measured 2026-11-16: one test file in 16.4 s against
    12.6 s on an already migrated database). It counts against the existing unit-run budget; no budget changed.
  - **Setup for a workstation or project.**
    1. Postgres on the workstation: `docker compose -f docker-compose.dev.yml up -d postgres` (`127.0.0.1:5433`, user
       `aom` with `CREATEDB`, the test-only password from `docker-compose.dev.yml`; the suite reads its URL from
       `apps/server/vitest.config.ts`, never from the setting). It gets 1 GB of shared memory; see "Local test
       services".
    2. Project settings > Local test services: name `postgres-test`, host `127.0.0.1`, port `5433` (plus Mailpit `1025`
       and `8025` if the server mail tests should run at handoff).
    3. Project settings > checks: the `apps/server` unit suite with a handoff command, for example
       `pnpm exec vitest related --run {files}` (folder `apps/server`). Without one the suite stays `regression_only`.
    4. Each handoff run uses `aom_test_<AOM_TEST_RUN_ID>`, which it creates and drops itself; regression uses `aom_test_core`.
    5. Check with `aom-runner doctor`: `ok handoff checks: GWP postgres-test 127.0.0.1:5433 reachable now`, or `warn ...
       not answering now` (the runner probes it live), `warn ... not bridged: no network namespace for checks on this
       platform`, `warn handoff checks: socat not installed`. The `test service shm` line reports the Postgres
       container's shared memory (see "Local test services").
- **What blocks.** Whole repository: a finding in **any** file at the card's head refuses the handoff, whoever introduced
  it; the refusal groups the findings as "In files this card changed" and "In other files", both blocking. A check that
  produced no verdict refuses too: `timeout`, and `error` (missing tool or script, with the "X: not found" line quoted;
  could not start; budget used up; output incomplete with no findings; a non-zero exit naming no file). The refusal names
  the check, its command, the last 20 output lines for an error or timeout (and, when the output is longer, its first 10
  lines too), the fix command, the log path, and what to do:
  fix it, commit and hand off again, or `aom question --topic environment` when the check itself cannot run. A project with
  no confirmed check of a kind is unaffected, except for the built-in assistant pack check below. Error and timeout results are never cached; other results are cached per head.
  A package install through `aom devops install` in the worktree drops the cached results of the shifts working there
  (other worktrees keep theirs); a run already in flight finishes as it is and is not cached.
  `aom checks rerun` does the same for the agent's own worktree (GWP-879): after a change outside git (an ignored folder
  such as node_modules removed or reinstalled) the next handoff runs every check again, and its result decides as always.
  It is refused while the checks are running. A refusal that came from the cache says so and names the command. An empty
  commit is never needed. The "Handoff check ... cannot run" desk alert shows the first lines of the check's output (at
  most 10 lines and 1500 characters, ANSI codes removed) when it produced any; without output the alert is unchanged.
- **Assistant pack (GWP-120).** The assistant knowledge pack (`apps/server/src/assistant/pack`: `index.md` and `topics/*.md`) is
  generated from the in-app help articles (`apps/web/src/help/articles/`), `docs/assistant/topics/`,
  `docs/assistant/product-facts.md` and the generator itself (`pack-builder.ts`, `scripts/build-assistant-pack.ts`). A built-in
  check named "assistant pack" runs first, only when the repository has the generator and the card diff touches one of those
  inputs or the pack; with no confirmed suites it still runs, and on any other diff it does not exist (no evidence, no cost).
  It runs `pnpm --filter @aom/server assistant:pack --check` through the same sandbox launch as the other checks: the
  generator compares and writes nothing, prints one `assistant-pack: stale|missing|extra <file>` line per pack file that
  differs and exits 1. Those marker lines decide the verdict: `failed` names the stale files and the fix (`pnpm --filter
  @aom/server assistant:pack`, never edit the pack by hand, commit the result); a hand edit of a topic file fails the same
  way. A non-zero exit with no marker line (a missing tool, a crash) is an `error` worded as an environment problem, never
  "stale". A tester's stale-pack finding is owed by the builder and still blocks. It never runs the server unit suite.
  At a writer's handoff (the docs stage) the runner first runs the generator when the same trigger applies, and commits only
  the changed pack files (`Regenerate the assistant knowledge pack`, with the shift's identity and sign-off); no diff, no commit;
  no trigger, no run; a change outside the pack refuses the handoff; a generator that cannot run is only a progress line (the
  check then reports it). The writer brief asks the writer to run the generator before committing, so the pack normally lands
  in the docs commit.
- **Guard tests (GWP-323).** Some test files check the whole codebase rather than the modules they import, so a related run
  never selects them for a new page, a new file that pushes or a new CI trigger. They are listed in one table,
  `HANDOFF_GUARDS` (`packages/shared/src/runs/handoff-guards.ts`): per guard its `name`, the `workspace` (a unit suite folder),
  the `tests` (relative to the workspace), the `triggers` (repository-relative globs, picomatch with dot files), an `about`
  line, an optional `fixIn` and an optional `timeoutMin` (default 3). The entries:

  | Guard | Test file | Triggers |
  |---|---|---|
  | video-screens | `apps/web/src/test/video-screens.test.ts` | `apps/web/src/**`, `e2e/video/**` (fix in `e2e/video/screens.json`) |
  | private-pushes | `apps/runner/test/private-pushes.test.ts` | `apps/runner/src/**` |
  | mail-paths-from | `apps/server/test/mail-paths-from.test.ts` | `apps/server/src/**`, `apps/server/scripts/**` |
  | ci-audit | `apps/server/test/ci-audit.test.ts` | `.github/**` |

  `private-pushes-ops.test.ts` is not a guard: it drives real git repositories rather than scanning the code, and related
  runs already select it. A guard exists in a repository only when all its test files do (`presentGuards`); another
  repository gets none and no report line. Matching (`apps/runner/src/checks/guards.ts`) is on the card diff against its
  base: added, modified and deleted files and both sides of a rename count (no "still exists" filter). A matched guard runs
  in the confirmed unit suite of its workspace (else the deepest one containing it) with that suite's handoff command and
  the guard file in place of `{files}`. A unit suite without a `{files}` handoff command (one that is `regression_only`,
  such as GuildwiseHQ's apps/runner and apps/server `pnpm test`) still runs the guard: its `cmd` with the guard file
  appended, when that command is a vitest or jest run, directly or as a package script whose text runs one (`npm` gets
  `--` before the file; a watch or `related` command is never used; `guardArgv`). Either way it is the same toolchain,
  sandbox launch, test services and run id as a unit run. Guard
  jobs run first in the unit group, inside the existing unit budget, and never go through the related-scope narrowing, so
  they run when the related run was narrowed. They are judged like unit runs (row `guard <name>`, with counts; an
  environment problem or a missing tool is could-not-run), plus: exit 0 with no test counted is an `error` (a wrong path
  never passes through `--passWithNoTests`), and a failure lists the failing assertions (`FAIL <file> > <test>: <first
  line>`). The refusal names the guard, its file, what it checks and the changed path that triggered it. When the role
  defers (a builder) and may not edit the guard's `fixIn` (video-screens: `e2e/video/screens.json`), a failure is
  `deferred`, owed by the tester; the tester's handoff runs it again and is refused while it fails. Guards run at a
  builder's handoff (in its unit suites) and at a tester's (in `checks.guardSuites`, the repository's unit suites the server
  sends a tester only for this; an older server sends none and the guards are skipped with "no unit suite for its
  workspace"). The result (`RunChecksResult.guards`) and one summary sentence, added to the handoff note and the refusal,
  list each guard as ran (passed or failed, with counts) or skipped ("no changed path matched", "no unit suite for its
  workspace", or "its unit suite's command cannot run one test file" when the suite's command is neither a `{files}`
  handoff command nor a vitest or jest run). No match: no job and no extra
  time. At shift start the runner sets `checks.guards` in a builder's or tester's brief to the guards present, and the
  shift prompt's "Checks on handoff" lists them. Adding a guard is one table entry and its unit test.
- **Files the role may not edit.** Each finding's paths are classified with the guard's own scope (`guard.ts` `mayEdit`).
  A builder's findings only in E2E test content are `deferred`, owed by the tester: stored, shown to the reviewers, not
  blocking. Only when every finding was seen and matched to a file: an incomplete output (cut by the tool, a recursive run
  without `--no-bail`, the 2 MiB capture) or a diagnostic line that names no file of the repository keeps the check
  `failed`, so findings nobody saw never pass (the tester's own handoff then runs the same checks and blocks on them). A tester or writer is refused for a
  finding in code it may not edit, with "only a builder can fix ..." and how to hand it on (`aom test fail` for a tester,
  `aom question --topic code` for a writer). The 1.7.0 filter that hid E2E findings from a builder is gone.
- **Unit tests at a builder's handoff.** A confirmed `unit` suite with a `handoffCmd` (it must contain `{files}` as an
  argument of its own; one argument per file, a name starting with `-` given as `./-name`) gets the card's changed paths that exist at the head and lie in the suite's folder (the deepest folder wins), relative to it; more
  than 200 runs the whole suite. A failing test file, a timeout or an error refuses. A suite without `handoffCmd` is
  `regression_only` ("not run at handoff: runs at regression") and does not block. Testers never get unit suites.
- **Parallel unit runs (GWP-119).** The checks (format, lint, typecheck) always run first and one at a time. The unit
  runs of one handoff (for example `apps/server`, `apps/web` and `packages/shared`) then run at the same time, so a slow
  suite no longer leaves the others unreached when the total deadline passes.
  - **The limit** is half the CPUs of the workstation (`os.availableParallelism()`), and 1 (one after another, the
    earlier behaviour) on 2 CPUs or fewer. It is divided by the number of handoffs running their checks in this runner at
    that moment (two builders on 8 CPUs get 2 runs each), never above the number of unit runs or 16. The runner config key
    `handoffChecksConcurrency` (1 to 16) replaces "half the CPUs"; 1 turns the parallel run off. Three test processes use
    more memory than one: lower the key on a small workstation.
  - **Only with isolation.** The limit is 1 when the checks have no sandbox of their own, or bubblewrap cannot give them a
    network namespace (the host network and its fixed ports would be shared). Each parallel run has its own sandbox,
    network namespace, tmp dir (its launch key is `u<index>-<head>`, so HOME, `/tmp` and the service forwarders' sockets
    are not shared) and `AOM_TEST_RUN_ID`, so its own database.
  - **`exclusive`.** A unit suite may name resources it must not share with another unit run of the same handoff (field
    `exclusive`, "Never at the same time as" on the Environments page; up to 5 names such as a test service name or
    `port-5173`, compared without regard to case). Runs that name the same resource run one after another; the others
    run next to them. Set it for a suite that uses a declared test service without a database of its own per run, or
    anything else shared. Absent: independent.
  - **Time.** Each run still stops at its own `handoffTimeoutMin` and all stop at the total deadline; a run that had to
    wait for a slot or a resource gets what is left when it starts, and is "not run: the handoff deadline was reached" when
    nothing is left, as in a sequential run.
  - **Same report.** The rows, the summary and the refusal are in the same order and format as a sequential run (the
    order of the suites, with each run's own duration); a failing suite refuses with the same text and the other suites'
    rows are still reported. The runner adds only a status line ("handoff unit runs: up to N at a time"), never to the
    evidence.
- **Not finished, no failures.** A unit run that runs out of time (its own timeout, the group budget or the handoff
  deadline) is read for failures first: any failing test in its output (a `FAIL <file>` line, a vitest `file (N tests | M
  failed)` line or `×` mark, which a non-TTY vitest prints before its final summary, a jest `✕`, or an `N failed` count)
  makes it `failed`, which refuses every time. With none it is `timeout` with `unfinished: 'timed_out'` ("not finished, no
  failures: ..."); a unit job the deadline never reached is `timeout` with `unfinished: 'not_run'` ("not run: deadline
  reached"). No new status exists, so an older server or runner sees a plain `timeout` and refuses as before. Checks (lint,
  format, typecheck) get no such allowance: a timeout or an unreached check refuses every time, because the Test stage has
  no way to rerun a check in full. When every blocking result is such an unfinished unit run, the runner does not refuse:
  it sends the handoff and the **server decides**. The first time on a card it refuses with "Handoff checks not finished
  (no failures)" and records it as a card thread message with `data.handoffChecks.unfinished` (the builder runs `aom
  handoff` again; the runs that passed at this commit are cached for the shift, so the unfinished ones get the whole time).
  The count is those messages (no extra column): per card, never reset by a rework round, new shift, runner restart or a
  failure, and only the server writes it. The second time the handoff is accepted, the card follows its normal path
  (review, then Test), and a system note names the suites ("Handoff checks not finished (no failures): unit apps/server
  timed out, apps/web and packages/shared not run; the full suites run in Test."). In Test, the tester's brief carries
  those suites as `regressionUnits` and `handoffUnfinished {note, suites}`; the runner runs them whole, each with its own
  `timeoutMin` and its own `AOM_TEST_RUN_ID`, and `aom test pass` is refused until each has a passing measured result (a
  tester runner without `checks:2` gets a card note instead). A failing test never gets the allowance. If the server is
  unreachable when the first such report is sent, the agent is told "Queued" and the refusal arrives later, as for any
  server refusal.
- **Narrowed related runs.** Before a unit suite's handoff run (not a whole-suite run), the runner scans the suite
  folder's JS/TS files for relative imports (no test runs, no tool launch; it gives up after 20,000 files or 5 seconds
  and the run stays as is) and estimates how many test files `related` would select: the test files that reach a changed
  file through imports, plus changed test files (all of them for `package.json` / `vitest.config.*` /
  `vite.config.*`). Over `RELATED_SHARE_MAX` (50%) of the suite's test files, it runs only the changed test files, the
  test files that import a changed file directly, and the test files named after a changed source file (`shifts.ts` →
  `shifts.test.ts`, `x/index.ts` → `x.test.ts`), through the same handoff command. The result's summary ends with
  "related scope too wide: ran the package's own tests; the full unit suites run after the merge (related would select N
  of M test files, ran K)" when the project runs the unit suites after each merge (`brief.project.postMergeUnits`), and
  without the part after the semicolon when it does not (no later run is promised). It carries
  `narrowed: { wouldSelect, suiteFiles, ran }`. No such test file: the suite passes with the
  note and nothing runs. A failing test in the narrowed set refuses as before. At or under the share the related run is
  unchanged. The whole unit suites run after each merge (below), on regression and full-suite cards and in CI.
- **Post-merge unit run (`postmerge.run`, `post-merge-units:1`).** After a finalize merges a card, the server sends the
  repository's confirmed unit suites to a workstation of the project (`checks/post-merge.ts`, `PostMergeRuns`). One run
  at a time, in a queue of its own; it never takes a shift slot and does not hold a runner restart or update. It waits
  while the workstation is busy (handoff checks running, a CI run, every shift slot taken), then sends
  `postmerge.progress started`, and checks again before each image build and each suite. When the server announces
  `post-merge-progress:2`, a wait after the start is framed by `postmerge.progress waiting` and `resumed` (none when the
  workstation is idle), so the server deadline covers the wait: `waiting` moves it to the cap
  `started_at + run_budget_ms + POST_MERGE_QUEUE_MS` (6 h), `resumed` to `min(now + run_budget_ms, cap)`. An older server
  gets only `started`. It checks the merged commit out detached, installs the dependencies offline (`prepareWorktree`), then runs each
  suite with its full `cmd` (never `handoffCmd`, never a related selection) and its own `timeoutMin`, in the check
  sandbox with no network, the declared test services (the same per-service rules as handoff runs, without the builder
  gate) and a per-launch `AOM_TEST_RUN_ID` (`p` + 8 of the run id + 8 of the head + 4 random hex). Its processes run at
  niceness 10. Each suite is `passed`, `failed` (with the failing tests: file, test name and the test's assertion
  output, at most 40 lines and 1500 characters, masked like the logs) or `could_not_run` (with what it needed, when the
  runner could tell; the
  GWP-164 split: a missing tool, a test service that did not answer, a timeout with no failure seen). Idempotent per run
  id; a run cut by a restart answers `not_run` (`interrupted`). Logs: `<logs>/post-merge/<runId>/`, the last 20 runs.
- **Post-merge images (`post-merge-images:1`).** `checks/post-merge-images.ts` runs inside `PostMergeRuns.execute` first, on the fresh checkout before dependencies are prepared and any suite runs (so the build context holds no installed or generated files), and before the checkout is cleaned up. Docker is the runner's own (`docker` CLI, argv only, never the check sandbox), allowed only when `runDockerAccess(payload.allowDocker, localRunDockerOff(policy))` says so; otherwise each image is `skipped`. Touched images come from `dockerfile-inputs.ts` (stage closure, `.dockerignore`) over the range since `sinceSha`. Build: `docker build --iidfile` with a `guildwise.post-merge=<runId>` label, never `-t`, `--push`, `--output`, `--secret` or `--ssh`. Checks run the repository script inside the image (`docker run --rm --network none --pull never --cap-drop ALL`). Cleanup in `finally`: image, labelled containers, build cache to a cap; `cleanupLeftovers` does the same for a crashed run at runner start. A compose source is resolved first with `docker compose config --format json` into a Dockerfile source (`resolveCompose`). The build uses `--load`, so the image lands in the local daemon whatever the default builder; it is never tagged or pushed. A size limit with an unreadable image size is `could_not_run`. Docker not answering, no buildx or too little free disk is `could_not_run`.
- **Stored and shown.** An accepted handoff carries `checks` and `checksPolicy: 2` in `shift.report`. A refusal goes to the
  server as a non-terminal comment with `checks`, `headSha` and `checksPolicy` (once per distinct refusal text in a shift):
  the card thread gets the comment with `data.handoffChecks`, and the same check erroring or timing out a second time in a
  row on a project raises one non-blocking desk alert (`handoff_check_broken`). The server refuses a policy-2 report whose
  checks do not pass (defence in depth); an older runner's results keep the old behaviour (only `failed` refuses, the rest is
  a card warning) for one release. The agent's `--lint-*` and `--test-*` text is shown as its note; the checks are the
  evidence.
- **Release order: the server first.** An older server does not know the statuses `deferred` and `regression_only` or
  more than 10 results and drops such a `shift.report` silently (a log line on the server only): the runner answers the
  agent "Queued" after its 2-minute wait, the outbox keeps redelivering, and the card stays in Build with no handoff.
  Deploy the server before (or with) the runners. A newer server serves older runners: it keeps their warning, gives them
  the new statuses as `preexisting` and at most 10 results, and leaves suite cards as they were (below).
- **Suite cards.** On a regression or full-suite card the tester's brief carries `regressionUnits` (every confirmed unit
  suite of the repository). The runner runs each whole in the background (`checkLaunch` with `network: 'host'`: reviewed
  code, a suite may reach a local database) and reports it with `test.suite` (`kind: 'unit'`, `measured: true`); the tester
  may not report one. `aom test pass` is refused while a unit suite runs, failed or is unreported (runner and server); `aom
  test fail` gets a `Bug: Unit tests fail in <file> (<suite>)` / `Test: unit:<suite>:<file>` section per failing test file,
  so the server files one bug card per file and records a rerun's same failure as seen again. A runner without `checks:2`
  gets no `regressionUnits` and its suite-card pass is not gated on unit results (one release); the card gets a note that
  the unit suites did not run.
- **Detection.** `detect` proposes checks, `detectUnits` (builder) proposes one unit suite per package with a `test:unit`
  or `test` script, from the base branch, with a `vitest related` or `jest --findRelatedTests` handoff command where the
  runner knows one. Proposals wait unconfirmed (Environments > Test copies > Tests and settings).

**Submodules are filled before the preparation.** For every card shift with a card worktree (fresh or reopened, never a
resumed shift, DevOps conflict attempts included) the runner fills the submodules listed in the worktree's `.gitmodules`
at the commits the index pins, after it accepted the shift and before the agent starts (not inside the worktree creation,
which runs before the 30-second accept and under the clone's lock). A repository without `.gitmodules` gets no extra git
call. The url comes from the one shared resolver (`apps/runner/src/git/submodule-fill.ts`, also used by run worktrees and
deploy checkouts): the submodule's repository registered on this workstation (a pinned commit it lacks is fetched into it
first, under that clone's lock), else the submodule's own url with the credentials of that url's host. Nothing is written
to any git config: each submodule is one `git -c submodule.<name>.active=true -c submodule.<name>.url=<url> submodule
update -- <path>` (no `--init`, no `--recursive`), so `.git/config` stays byte-for-byte the same (also when it is
read-only) and `git status --porcelain` stays empty. A failed submodule does not stop the shift: the runner logs the
submodule's name and git's error (url userinfo and secret shapes removed), adds a progress line and reports a
`submodules` step in `shift.started.worktreePrep` and the agent's instructions. The fill has a 10-minute timeout.

The trust conditions (they replace the 1.7.0 rule "never fill submodules on the host"):
1. Only into a submodule repository created in that call. A submodule whose repository (`<git dir>/modules/<name>`)
   already exists in any form, or whose folder holds anything, counts as initialised or as agent content: it is left as
   it is and no git runs inside it. That is also why reopening a worktree never clones again. A `modules` folder that is
   a symbolic link skips the fill.
2. Through the runner's hardened git (hooks off, no fsmonitor, no system config, pointer check), with
   `GIT_LFS_SKIP_SMUDGE=1`; submodule names and paths that could escape a `-c` key or the worktree are skipped.
3. `protocol.file.allow=always` only when the url is a registered local clone. A `.gitmodules` url that is a local path
   or `file://` with no registered clone gets no file protocol, so git refuses it and the failure is reported.
4. Credentials are those of the submodule url's own host, so an agent that points `.gitmodules` at another host gets no
   token sent there.
5. It runs before the agent session starts, so the sandbox keeps the new `modules/<name>/config` and `hooks` read-only
   for the whole session.

The preparation itself still runs no `git submodule`, `fetch` or `clone`; without a fill (an older caller) a repository
with submodules gets the fixed line "the runner does not fill submodules when it prepares a worktree; ask DevOps if you
need them".

#### Base branch and the per-clone lock

When a working branch has to be created and the project has no main branch set, the runner asks the host for its default
branch (`git ls-remote --symref origin HEAD`, with the repository's git credentials) and points the clone's `origin/HEAD`
at it; the clone's own `origin/HEAD` is only a fallback because it is fixed at clone time and goes stale. If the host
cannot be asked and the clone has more than one of `main`, `master`, `develop`, `trunk`, the runner does not guess: the
shift start (or pull request, or merge of main) fails with "Set the main branch for <repo> in Project settings". A working
branch created without an explicit main branch is noted on the card and on the desk.

All changes to one clone (worktree add and remove, branch create and delete, config writes, fetches, merging main, merge
completions) run one after another under a per-repository lock, so shifts starting together in one clone do not collide
on `.git/config.lock`. A git command that still hits "could not lock" or `index.lock` is retried a few times.

#### The DevOps git broker (`aom git fetch|push --repo`)

The DevOps engineer's box has no route to a git server on this computer (loopback) or on the local network (private
addresses): `privateEndpoints` stays empty and a raw `ssh` or `git` from the box to such a host is refused. For a
repository registered to a project the engineer uses `aom git fetch --repo <dir>` and `aom git push --repo <dir>
<branch>`: the runner runs git itself, outside the box, with its own credentials. The DevOps prompt lists the registered
clones whose origin is on this computer or network (project, repository, folder, origin `host:port`).

Where it runs: only in a clone inside `repoRoots` or the runner's `worktrees` folder, compared by real path. The
temporary folder, an agent's folder (`agents/`, the agent tmp `/tmp/aom-<hash>`, which a box can write) and a folder
opened for DevOps to write are refused: a box-written `.git/config` could start programs on this computer.

Before any git command (check first, then act; a check that fails or cannot be read is a refusal and nothing runs):

1. **Origin as written.** The clone's own `config` is read as one file without includes
   (`git config --no-includes --file <common .git>/config --list -z`; a symlink or a file over 256 KiB is refused) and
   `remote.origin.url` must occur once. Nothing uses `git remote get-url`, which follows `url.*.insteadOf`. Local paths,
   `file://` and `<transport>::` origins are refused (tests only, `AOM_ALLOW_LOCAL_REMOTES=1`).
2. **Class of the host.** An IP literal by its address class, `localhost` as loopback, any other name by every address it
   resolves to (the worst wins). Link-local, metadata and reserved addresses are refused. A leading-zero IPv4 address, a
   password in the url and a zone id are refused.
3. **Every origin**: a local key that starts a program is refused: `include.*`, `includeIf.*`,
   `remote.*.uploadpack|receivepack|vcs`, `core.gitProxy`, `core.askPass`, `credential.*`, `gpg.program`, and a
   `core.sshCommand` that is not the runner's own (the one it wrote when it cloned). On a public origin an `insteadOf`
   whose target is loopback, private or local is refused too.
4. **Loopback or private origin**, in addition: `url.*.insteadOf|pushInsteadOf`, `remote.*.pushurl|proxy`, any `http.*`
   key; the origin must be the registered repository of a project with a clone on this workstation: same host, same
   protocol, the registered port (or the protocol default: 22 ssh, 443 https, 80 http, 9418 git), same path and, when the
   registered url names one, the same ssh user. The server sends the registered urls with the DevOps request
   (`registeredRepos`); an older server sends none, so these origins are refused. No card session may write in the clone
   (live writer, checked under the per-clone lock); it works again when the session has ended.
5. **Hardened run.** `GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_NOSYSTEM=1`, `GIT_ALLOW_PROTOCOL` limited to the origin's
   protocol, `GIT_SSH_COMMAND` the runner's own ssh command, and `-c` overrides for `uploadpack`, `receivepack` and
   `push.gpgSign`. A self-hosted https server needs the workstation's own git login (`guildwise-runner git-connect`).

A refusal names the key (the subsection of `url`, `credential`, `http` and `includeIf` keys is left out) and never a value,
is returned to the agent and appears in the shift progress. Rule A, the card-branch rules and the app push refusal are
unchanged for every origin. The runner's own git work (clone, fetch, worktrees, merge and push of card branches) does not
go through the broker.

#### Stale-worktree sweep

A safety net for worktrees nobody removed (a crash, a card cancelled while the runner was offline, a database that was
reset). About 15 seconds after the first connection of the runner process, and again for every repository hygiene run
(the server sends the command `worktrees.sweep`), and every `scratch.sweepIntervalHours`, the runner:

1. lists `worktrees/<KEY>-<project id prefix>/<REF>` and asks the server (`worktrees.query`) which of those paths still
   belong to a live card of this workstation (a card that is not done or cancelled, or is done with its finalize still
   pending). A worktree of a finalized or cancelled card, or one the server has never heard of, is stale;
2. removes the stale ones (`git worktree remove`; the branch is kept);
3. removes empty project folders and runs `git worktree prune` in every known clone.

It is conservative: it removes nothing when the server does not answer within 15 s (`sweepAnswerMs`) or when messages
to the server are still queued in `outbox/`; it never touches the worktree of a running shift; and it never deletes a
worktree with uncommitted changes. For a stale worktree that has some, nothing is deleted: the server records a
finding (a BA signal in the daily report) with the paths of the changed files. A non-empty folder that is not a git
worktree is removed only as an idle orphan (see "Scratch retention"), otherwise left alone. The result is logged to `logs/runner.log` when anything was removed or reported.

Read-only checkouts (a design before the dependencies landed, planning, consult) are named per shift:
`worktrees/<KEY>-<project id prefix>/<REF>-design-<shift id>` and `worktrees/consult-<consultation id prefix>-<shift id>`.
Two shifts never share one (a planning shift still ending overlaps the design shift of the same card), and each shift
removes only its own at its end. Leftovers of a crashed shift, the older names `<REF>-design` and `consult-<id prefix>`
included, are removed at the start of the next read-only shift on the same repository: every detached checkout with
such a name that no running or resuming shift uses. Design checkouts are also removed by the sweep above at runner
start.

Everything the server sends that ends up in git or on the filesystem is treated as untrusted:
branch names and base branches must be valid git refs without a leading `-` (checked again on the runner, `--` is passed
before every ref and path), vault and repository URLs must be `https://`, `ssh://` or `git@host:path` without
credentials, and every worktree, integration and vault path is resolved with `realpath` and must lie strictly inside the
runner's `worktrees/`, `integration/` or `vaults/` directory; a path outside (a `..`, an absolute path, a symlink) is
refused and never deleted. `file://` and local-path remotes exist for tests only (`AOM_ALLOW_LOCAL_REMOTES=1`).

### CI runs

A `ci.run` command runs one repository's approved CI checks (`delivery/ci/<repo>.yml` of the project vault) on one exact
commit. The runner re-reads the file at the approved vault commit and refuses when its sha256 is not the approved one,
checks the commit out detached under `<data dir>/ci/<runId>/checkout` (submodules at their pins) and runs each step as
`bash --noprofile --norc -eo pipefail -c <run>` through the handoff checks' launch with `requireSandbox`: Linux and
bubblewrap only, no network namespace beyond the job's test Postgres, the offline package-manager environment. There is
no host fallback: without bubblewrap the run answers `error` and nothing runs. Only a Linux runner announces `ci-run:1`.

- `maxConcurrentCiRuns` (config.json, default 2, at most `maxConcurrentShifts`): CI runs at once; more wait in order. CI
  runs never take shift slots. Use 1 on a small machine.
- Deadline: the runner sends `ci.progress { runId, phase: 'started' }` (not acked) when a run leaves its CI queue, and
  again when a running `ci.run` is redelivered after a reconnect; it announces `ci-run-started:1` with `ci-run:1`. The
  server's deadline for the run counts from that report (server clock): the jobs' own limits plus 10 minutes. Before it,
  a run may wait up to 6 hours in the queue (plus the 1 hour the command waits to be picked up) and is then closed as
  "did not start it in time"; a command never picked up is closed when it expires after 1 hour. An older runner without
  the report keeps the deadline counted from the request (1 hour + the jobs' limits + 10 minutes).
- A test Postgres needs Docker (`ceiling.docker`) and `testServicesBridgeImage`. The image is `ciPostgresImages["16"]`
  when set (`postgres@sha256:…`), else the official `postgres:<version>` pulled through the runner's daemon and used by its
  digest (the digest goes into the result). Each job gets its own network and containers, removed after the job.
- Crash leftovers: at start the runner removes the CI job containers, port bridges and networks that a stopped or
  crashed run left behind. Only its own: labelled `guildwise.runner=<this runner's instance>` and named after a CI job
  (project label `ci<8 hex>j<n>`, bridge `gw-<instance>-ci<8 hex>j<n>-bridge`); recipe test services and other containers
  are never touched. CI runs wait until that sweep has finished, at most 30 s. A failure is logged and does not stop the
  runner.
- The job's database password is masked in its logs and result while the job runs, and dropped from the mask list
  when the job ends (what was written stays masked).
- Logs: `<data dir>/logs/ci/<runId>/<n>-<job>.log`, masked; the last 50 runs are kept.
- Full log in the browser: the server sends `ci.log.fetch { requestId, runId, job, deadlineMs }` (live, not acked) to
  the workstation that ran the run; the runner announces `ci-log-fetch:1` with `ci-run:1` and the server refuses an
  older runner up front ("needs an update"). The runner finds the file only from the run id and the job index (it lists
  `logs/ci/<runId>/` and takes the regular file named `<n>-<slug>.log`; symlinks are not followed, no path is ever taken
  from the message), masks it like the tail (secrets redacted, ANSI codes stripped) and answers
  `ci.log.fetch.result` with at most the last 1 MiB, the file's total size and `truncated`. A cut log starts on a line
  boundary. Once the run's logs are pruned it answers `not_found`. The server stores nothing; it waits 15 s.
- Secrets: a job gets one only with the server grant, a stored value (`deploy.secret.set`) and a local yes for exactly
  this CI checks version: the held kind `ci.secret_release` (passkey-approvable). Any change of the CI checks asks again.
  A release waits as **one** held item per project, CI file, job, secret and CI checks version: further runs while it
  waits do not ask again (they report "waiting for your yes"), and a newer CI checks version replaces the older waiting
  item. A denied or expired item is asked again by the next run.

### Merge check service (Linux with systemd)

The merge check runs the confirmed unit suites on a card merged onto the newest working branch, before the merge. It is
plain code in its own process (`aom-runner merge-check serve`), started by a second system unit next to the runner's:

- **Install and update.** `guildwise-admin service install` writes `guildwise-runner-merge-check.service` (an instance:
  `guildwise-runner-<name>-merge-check.service`) together with the runner unit; `service remove` removes both and
  `service start|stop|restart` controls both. The unit is `PartOf` and `WantedBy` the runner unit, so it stops, starts
  and restarts with it. It runs `<runner root>/current/aom-runner`, so a runner update also updates it: the service
  watches `current` and, when it moves, puts the running job back in the queue and exits; systemd starts the new
  version. A computer installed before the merge check gets the unit with `guildwise-admin fix merge-check-unit` (also
  through `fix --needed`; `guildwise-runner doctor` shows the "Merge check" line with that fix).
- **Limits.** Root sets the totals in the unit: `--merge-check-cpu` (`CPUQuota`, default half of the cores, at least
  `100%`) and `--merge-check-memory` (`MemoryMax`, default a quarter of the RAM, at least 4G), with low CPU and IO
  weights, so shifts keep their share. Each job gets its own cgroup below them (`Delegate=cpu memory pids`); the runner
  config block `mergeCheck` (`cpus`, `memoryMb`, `pids`, `jobMinutes`, `tmpfsMb`, `concurrency`; whole numbers,
  checked when the config is read) narrows a job, never above the
  totals. A job over its time is killed as a whole (`cgroup.kill`) and reported `timed_out`, never green. A job that
  runs out of memory is killed in its own cgroup and the service goes on (`OOMPolicy=continue`).
- **Queue.** Jobs are kept under `<data>/merge-check/jobs/`. After a stop, crash or update the queue resumes and the job
  that was running runs again from the start (after three cut attempts it ends `interrupted`); before that, what the cut
  run left is removed: its cgroup, the box folder, and the checkout with its worktree entry in the clone. A result is
  written only when the job is done, so a half-run is never green. Done jobs are kept 14 days (at most 500); a pruned
  job's `refs/merge-check/<jobId>` pin is dropped from the clone.
- **Request jobs (`aom test run`).** During a shift an agent can run named test files of its own card:
  `aom test run <test file>...` (at most 20 files; `--no-wait` returns at once, `aom test runs` lists the card's runs).
  The runner checks each path at the committed card head (a relative test file that exists, no symlink), asks the
  server, which takes the card and the repository from the shift only, maps each file to the deepest confirmed unit
  suite whose `handoffCmd` has `{files}` and sends the runner command `testrun.request` with the suite and the files
  relative to its folder, never a command line. The runner fetches the working branch for the base commit and submits a
  job with purpose `request` (the job id is the run id). Request jobs are a class of their own: every waiting merge and
  baseline job starts before them (`queueOrder` in `store.ts`; inside a class the order stays first in, first out), so
  they never jump the merge queue. Each has its own limit of 20 minutes (`jobMinutes`), within the service's
  processor and memory totals, and runs in the same box as a merge job. A named file that is not there after the merge
  ends the job `could_not_run`. The runner redacts the logs again with its own secrets before they leave the computer.
  Limits per card: one open run at a time and 30 a day; a run with no answer within 60 minutes is closed as an error.
  The runner announces `agent-test-run:1`; when the service does not answer its health check, the command is refused
  with that reason.
- **The box.** Merges run outside the box with hooks off; the tested commit is kept as `refs/merge-check/<jobId>`. The
  tests run in a bubblewrap box built from an allow-list: system folders read-only, a throw-away checkout, a throw-away
  `/tmp` and HOME (removed after each job), the toolchains and the package cache (writable only while dependencies are
  installed). The toolchains are the agents' list (see "Agent toolchains": detected, `toolchainPaths`, `dotnetRoot`,
  and DevOps-registered ones once pinned; never the DevOps tool prefix): their folders are bound read-only at the same
  path, their bin folders go on `PATH` and their variables into the environment. A toolchain folder the box may not show
  (a credential folder, the home itself, the runner data) is left out and named in the service log; so is an approved
  program installed in such a folder. The home folder, sign-ins, SSH keys, the runner data and secrets are not there at all, the environment
  carries no tokens, and there is no network except the project's declared test services. Inside, tests may start a
  nested bubblewrap, use Unix sockets, start a throw-away Postgres and nginx, and run the approved `claude`, `codex`,
  `gemini` and `opencode` programs (no sign-in). Once the socket listens, the service probes the job limits, bubblewrap,
  what a test in the box can do (a box with `--unshare-net`, a nested bubblewrap, a Unix socket in the box's `/tmp`; on
  Linux with a working bubblewrap only) and each approved program (its version, run with an empty environment and a throw-away home, 10 seconds at most).
  `guildwise-runner merge-check status` lists each program as `available` or `left_out` with the reason (not installed,
  or a folder the box may not show); a left-out program is never bound into the box. A failed version probe is only
  noted: the program stays available.
- **Elsewhere** (macOS, WSL without systemd, the background launcher) the service answers every job "unavailable" and
  the run after the merge stays the only check. It never runs a job without its limits.
- **Real-box tests** need a host outside any sandbox:
  `AOM_BOX_REAL=1 pnpm --filter @aom/runner exec vitest run test/merge-check-box-real.test.ts`.

### Local test services

A local test service is a loopback service (name, host, port) that a project's Owner declares in Project settings >
Local test services, for example `postgres-test` on `127.0.0.1:5433`. How shifts reach it is described in "Local test
services (GWP-41)" under "Integration tests by the tester", and how handoff unit runs reach it in "Handoff checks",
"Test services in unit runs (GWP-248)".

- **Shared memory for Postgres.** Postgres keeps parallel-query shared memory in `/dev/shm`. A Postgres used by
  parallel E2E workers (or parallel unit runs) needs `/dev/shm` of **at least 512 MB**; 1 GB is recommended. With
  Docker's default of 64 MB, global setup and migrations fail with:

  ```
  could not resize shared memory segment "/PostgreSQL.…" to 33554432 bytes: No space left on device
  ```

- **The compose file sets 1 GB.** `docker-compose.dev.yml` gives the `postgres` service `shm_size: 1g`. Check it with
  `docker exec aom-postgres df -h /dev/shm` (about `1.0G`) or `docker inspect -f '{{.HostConfig.ShmSize}}' aom-postgres`
  (`1073741824`).
- **Fixing an existing container.** The size cannot be changed in place (`docker update` has no shared-memory option);
  the container has to be recreated. After pulling the change, run
  `docker compose -f docker-compose.dev.yml up -d --force-recreate postgres`; the data stays in the `aom-pgdata` volume.
  For a container made by hand: `docker rm -f <name>`, then `docker run` it again with `--shm-size=1g` and the same
  volume and port.
- **Test services from a recipe.** When the runner starts test services from a project's recipe, a Postgres image
  (`postgres`, `postgis`, `pgvector`, `timescaledb`, `bitnami/postgresql`, ...) gets 1 GB of shared memory
  automatically; other services keep their settings.
- **The doctor.** `guildwise-runner doctor` looks up the container behind each declared loopback port on the Docker
  daemons this user can read (the runner's own socket, a `unix://` `DOCKER_HOST`, `/run/user/<uid>/docker.sock`,
  `/var/run/docker.sock`). It only reads container metadata (2 s per request) and never changes a container. It prints
  `warn test service shm: GWP postgres-test 127.0.0.1:5433: container aom-postgres has 64 MB of shared memory ...` with
  the fix for a small one, `ok test service shm: ... shared memory 1024 MB` for a healthy one, and `ok ... shared
  memory not checked: ...` when it cannot tell (the container is stopped, not a container, uses the daemon default or a
  shared `/dev/shm`, or no daemon is readable).

### Claude Code sandbox and permissions (per role)

Verified against the Claude Code docs (settings reference, permissions and sandboxing pages, https://code.claude.com/docs)
and `claude --help` of version 2.1.288. The runner writes the policy of every session to its own `<configDir>/session-settings/<id>.<hex>/settings.json` (passed as `--settings`, removed when the session ends; the shared `<configDir>/settings.json` holds only agent-wide constants) and starts
`claude` with `--permission-mode dontAsk --setting-sources user`, so a cloned repository's own `.claude/settings*.json`
cannot loosen anything.

| Setting | Value | Why |
| --- | --- | --- |
| `permissions.defaultMode` | `dontAsk` | anything no allow rule approves is denied (`acceptEdits` approved every edit in the worktree whatever the role) |
| `permissions.allow` | per `allowedTools`: `Read, Glob, Grep`; `Bash`; `WebFetch, WebSearch`; `Edit(//<worktree>/**)` or one `Edit(//<worktree>/<glob>)` per `writableGlobs` entry | explicit allow |
| `permissions.deny` | `ListAgents`, `SendMessage`, `RemoteTrigger`, `Cron*`, `ScheduleWakeup`, `PushNotification`, `EnterWorktree`/`ExitWorktree` (tools that reach other Claude sessions on the machine or outside the shift; `dontAsk` would otherwise still run them); `Edit, Write, NotebookEdit` when the role has no `edit` tool; `WebFetch, WebSearch` without `web`; `Bash` without `shell`; the role's `deniedShellPatterns` and `git push/reset --hard` (and, for every role except the builder, `git rebase/checkout/switch`: see "Builders may rebase" below); `Edit` on the vault, the agent's config dir and the worktree `.git`; `Read` on the runner's `config.json`, `outbox`, `outbound`, `active-shifts`, `vaults.json`, `status.json`, `logs`, `session-env` and on `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.config/gh`, `~/.claude`, ... | deny wins over allow in every scope |
| `permissions.blockReadsOutsideWorkingDirectories` | `true` | the Read/Grep/Glob tools only see the worktree (or scratch dir), the agent's scratch dir, the vault and the project's read-only folders (`--add-dir`; see "Reference repositories and other read-only folders" below); other agents' sandboxes and other cards' worktrees are out of reach |
| `sandbox.enabled`, `failIfUnavailable`, `allowUnsandboxedCommands` | `true`, `true` (`sandbox: "required"`), `false` | Bash runs inside bubblewrap (Linux/WSL2) or Seatbelt (macOS); no `dangerouslyDisableSandbox` retry; no silent fallback to unsandboxed |
| `sandbox.filesystem.denyRead` | the runner data dir, `~/.ssh`, `~/.aws`, `~/.azure`, `~/.gnupg`, `~/.kube`, `~/.docker`, `~/.netrc`, `~/.npmrc`, `~/.pypirc`, `~/.git-credentials`, `~/.config/gh`, `~/.config/gcloud`, `~/.claude`, `~/.claude.json` | runner token, Jira and provider credentials, the copied `.credentials.json` |
| `sandbox.filesystem.allowRead` | its worktree, the vault, the `aom` shim and script, the Node install the runner runs on, and `runtimes.claude-code.toolchainPaths` | with the read block on, sandboxed commands lose read access to all of `/home`; this re-opens only what the shift needs (toolchains such as `~/.nvm/...` included) |
| `sandbox.excludedCommands` | `aom`, `aom *`, `<runner>/bin/aom`, `<runner>/bin/aom *` | entries use `Bash(...)` rule syntax, so a bare `aom` would only match `aom` with no arguments; `aom` must run outside because Linux sandboxes cannot connect Unix sockets |
| `sandbox.filesystem.allowWrite` / `denyWrite` | agent `home` + `scratch` + `tmp` + the main repository's `.git` (a linked worktree commits into it) + the runner's shared package caches (`<data dir>/cache`) + `/tmp/.dotnet` on Linux (see "Shared package caches and .NET") + the three pnpm lock folders `/tmp/pnpm-*-locks-<uid>` on Linux when they pass the ownership check / the repository's `.git/hooks` and `.git/config`, the other cards' `.git/worktrees/<other>` admin folders, the vault, the runner's private files, and the worktree itself for roles with no `edit` tool that may not commit | hooks and git config run outside the sandbox the next time the user uses git; see "Git metadata in the shift sandbox" below |
| `sandbox.network` | `strictAllowlist: true`; `allowedDomains`: package registries and source hosts for roles with `shell` (npm, yarn, PyPI, crates.io, Go proxy, RubyGems, Maven/Gradle, Google's Maven for Android (`dl.google.com`, `maven.google.com`), github.com), nothing for others; the same list (`REGISTRY_DOMAINS`) is the shell list of the harness box (OpenCode, Codex, Gemini CLI), a read box gets none of it; `allowUnixSockets`: the runner's IPC socket; `allowAllUnixSockets: true` for browser roles only (see below); `allowLocalBinding` for `shell` roles on Linux/WSL2 (no effect there); on macOS only for builder, tester and browser roles (see "macOS: local binding (loopback) per role") | scouts and researchers reach the web through `WebFetch`/`WebSearch` (permission rules, not the sandbox); builders reach registries from the shell. Add private mirrors with `runtimes.claude-code.extraAllowedDomains` |

**Git metadata in the shift sandbox.** A card worktree is a linked worktree: git keeps its index, `HEAD`, `logs`,
`ORIG_HEAD` and `MERGE_*` files in the main clone's `.git/worktrees/<card>` admin folder, and its commits in the clone's
`objects`, `refs` and `logs`. What the shell may write there depends on the role:

| Path (card worktree of clone `R`) | Role that may edit or commit (builder, architect, tester, ...) | Read-only role (no `edit`, no commit: reviewer, ...) | Read-only checkout (design before dependencies land), chats |
| --- | --- | --- | --- |
| the worktree | writable (the Edit tool only within the role's globs) | read-only | read-only folder |
| `R/.git/worktrees/<card>` (`index`, `index.lock`, `HEAD`, `logs`, `ORIG_HEAD`, `MERGE_*`) | writable | as before: writable with the common `.git`, except where a read-only folder covers it | not writable (no git dir is opened) |
| `R/.git/objects`, `refs`, `logs`, `packed-refs` | writable | as before | not writable |
| the worktree's `.git` file; `commondir`, `gitdir`, `config`, `config.worktree`, `hooks` of its admin folder | read-only | read-only | read-only |
| `R/.git/hooks`, `R/.git/config` | read-only | read-only | read-only |
| `R/.git/worktrees/<other card>` | read-only | read-only | read-only |
| `R`'s own working tree (the owner's checkout) | not writable; not opened to the Read tool; its secret files stay masked | read-only folder | read-only folder |

Claude Code's sandbox binds every `denyWrite` path after every `allowWrite` path, so a read-only folder that *contains*
a writable path covers it. This was the cause of `index.lock: Read-only file system` in architect shifts: the
organization source folder (and sometimes a reference repository with a different id) opened the card's own main clone
as a read-only folder, and its read-only bind covered the writable `.git` beneath it. A read-only folder that holds the
shift's working folder or git dir is therefore split off for roles that may edit or commit. It gets no `--add-dir`, no
`additionalDirectories`, no `allowRead`, no `denyWrite` and no `Edit` deny. Only its secret-file `Read` denies stay.
It cannot be written anyway, because the sandbox's write list is allow-only. Other cards' admin folders are denied entry
by entry (a worktree added after the shift started is not covered). The runner logs a warning when a generated
`denyWrite` entry is a parent of an `allowWrite` entry or of the working folder. Codex and the harness box are not
affected: Codex resolves the most specific path, and the harness box mounts parents before children. A read-only role is
told in its instructions that a "Read-only file system" error from a write in its worktree is by design.

**Bash "denied in don't ask mode".** Roles with a shell get the bare `Bash` allow, so any command is approved except the
deny list (`git push`, `git reset --hard`, `sudo`, `rm -rf /*`, the role's own patterns). One thing the rules cannot
fix: Claude Code (2.1.296) runs its own analysis of compound commands and forces an "ask" for some of them, for example
`cd <subfolder> && <cmd>` followed by a separate statement that starts with `VAR=1` (a heredoc script, then
`VAR=1 dotnet test ... | grep ...`, was denied in card P4-7). In `dontAsk` mode an ask is a denial. Tried and still
denied: `Bash(*)`, a `PreToolUse` hook that allows, a `PermissionRequest` hook, and `sandbox` off. A denial is per
command, not per session: the next call is allowed (verified), so one denial does not block the rest of the shift. What
protects the shift is the agent: the instructions ("How to report" in the agent's `CLAUDE.md`) tell it to retry with a
simpler equivalent (one command per call, no `cd` chains or heredocs, `git -C`, the Edit/Write tools) and, if still
blocked, to end with `aom question`/`aom handoff` and the state, never silently. Should the shift end anyway, the runner
posts a card note listing the uncommitted files (next paragraph).

**Shifts that end without a report.** When a shift ends without a report (`no_report`, `crashed` or `timeout`) and
the worktree has changes, the runner posts a card note ("The shift ended without a report (...) with N uncommitted files
in the worktree", up to 30 files with their `git status` codes, and the leftovers commit it made) before it sends
`shift.ended`. The work itself was already kept by the shift-end auto-commit; the note makes it visible to the next shift
and the owner. Read-only roles (reviewer, ...) leave nothing behind and get no note.
The leftovers commit is also refused as `branch_gone` when the worktree's `HEAD` points at a card branch that is gone from
the clone (another process removed it) while the branch had commits before: a commit then would start a branch without
history. Nothing is touched. When the runner's own tip record (or the shift's start commit) still exists in the clone, the
branch is put back on it first (created only while absent, no file touched) and the normal checks and commit follow. A new,
empty repository with no commit anywhere still gets its first commit.
The leftovers commit is refused (nothing is committed, reset, restored or deleted; the changes stay uncommitted) when it
deletes more than 25 tracked files, or more than 10% of them from 5 deleted files on, or when its tree equals the tree
of one of the last 1000 earlier commits. The runner then logs a WARN and posts a second card note ("The runner did not
commit the leftovers of shift ...") with the shift, the deleted-file count, the reason and up to 30 paths; the unreported
note says the runner refused to commit. See ARCHITECTURE section 13.7.

Claude Code's sandbox wraps shell commands only; the Read/Edit/Write/WebFetch tools are governed by the permission rules
above, which is why both exist. Chat sessions get the same layer with only `Read, Glob, Grep, Bash(aom:*)` and `Edit(//<scratch>/**)` (Edit covers Write and NotebookEdit; the agent's scratch dir only, so a card's worktree and the vault stay read-only), and `Edit`
denied when a card worktree is in context. The one exception is the DevOps engineer's chat, which is unsandboxed like its
shifts (see [DevOps shifts are unsandboxed](#devops-shifts-are-unsandboxed)); every other role's chat stays as described here.

Config keys (`runtimes.claude-code`): `sandbox` (`required` default, `best_effort`, `off`), `extraAllowedDomains`
(array of hosts), `toolchainPaths` (array of directories sandboxed commands may read, e.g. `["~/.dotnet", "~/.cargo"]`;
the home directory itself and credential stores are refused), `scrubSubprocessEnv` (boolean, default `true` since 1.10.0; `false` opts out). With `sandbox: "required"` the runtime reports itself
unavailable (no agent is scheduled on it) when `bwrap` and `socat` are missing on Linux (`sudo apt-get install
bubblewrap socat`; on Ubuntu 24.04+ see the AppArmor note in the Claude Code sandboxing docs) or on native Windows (use
WSL2; see "Windows: run the runner inside WSL2"); `claude` must be 2.1.257 or newer.

Effective sandbox state, reported per runtime in `hello` (and again whenever a re-probe changes it), shown by
`guildwise-runner doctor` and in the web UI:

| State | Meaning |
|---|---|
| `enforced` | the OS sandbox (Seatbelt, or bubblewrap + socat) is in force |
| `unsandboxed` | no OS boundary, by explicit opt-in: `sandbox: "off"`, or `sandbox: "best_effort"` with `allowUnsandboxed: true` on a platform that cannot sandbox |
| `unavailable` | no sandbox and no opt-in: the runtime refuses agents. The reason says why (native Windows: install the runner in WSL2; Linux: `bwrap`/`socat` missing; `best_effort` without `allowUnsandboxed`) |

`allowUnsandboxed` (boolean, default `false`, `runtimes.claude-code`) is the acknowledgement that agents may run with no
OS sandbox; it only matters for `best_effort`. Test only: `AOM_RUNNER_MOCK_SANDBOX=unsandboxed|unavailable|enforced`
makes the mock runtime report that state.

**Package installs go through DevOps (owner, 1.10.0).** With the scrub on (the default), Claude Code 2.1.330 makes the
worktree root's `package.json`, lockfiles (`package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `bunfig.toml`, `.npmrc`,
`.yarnrc*`), `node_modules/.bin`, `scripts/`, `.github/`, `.claude/` and `.env*` read-only inside an agent's Bash. An agent
in a card shift whose role edits the worktree asks instead: `aom devops install <npm|pnpm|yarn|bun>` (the locked
dependencies), `aom devops install <tool> add <pkg>[@range]... [--dev]` or `... remove <pkg>...`. What the runner enforces:
- **Atomic, boxed staging.** The files that decide what is fetched (every `package.json` and `pnpm-workspace.yaml`, the
  lockfiles, `.npmrc`, `.yarnrc`, `.yarnrc.yml`, `bunfig.toml`, in the root and any folder, not `node_modules`) are copied
  into a stage under the runner's data folder, which no agent can reach. The listing (`find`, no symlink followed, one
  file system, at most depth 9 and 2000 files) and the copy run in a bubblewrap box that sees only the worktree
  (read-only), the stage and the system binaries, so a symlink resolves inside that view: one that leaves the worktree,
  or a file that is not a regular file, refuses the install. The check below runs on the stage and the package
  manager runs in it, so a change the shift makes in its worktree meanwhile is not installed. Afterwards a second box that
  sees only the worktree, the stage and the pristine copy puts back the files the install changed, a new lockfile, Yarn
  PnP state and the `node_modules` of each package folder. It first checks every target (a folder whose real path leaves
  the worktree stops it before anything is written), then writes each file through a temporary file and a rename and
  builds each new `node_modules` beside the old one and swaps it in with renames, so a failure leaves the old one in place. A refusal names the file and the rule, never a value from it.
- **Registry packages only.** Names on the command line must be registry names with an optional range. In the copy,
  every dependency, `overrides`, `resolutions` and `packageExtensions` entry (`package.json`, its `pnpm` block,
  `pnpm-workspace.yaml` overrides/catalog/catalogs/packageExtensions, `.yarnrc.yml` packageExtensions) must be a registry
  version (a range or tag, `npm:<name>@<range>`, `workspace:`, `catalog:`) or, in a dependency field of a `package.json`, a
  relative `link:` (below); git, `github:`, `owner/repo`, `file:`, absolute `link:`, `patch:`, URLs and tarballs refuse the
  install, and so do patched dependencies. `pnpm-lock.yaml` is read entry by entry (every YAML document of it: importers,
  packages, snapshots, catalogs): each importer's specifier and version, each package's resolution (an integrity, optionally
  a tarball on an allowed registry) and each snapshot dependency follow the same rules, so a package whose name ends in
  `-file` or `-patch` is not mistaken for a `file:` or `patch:` spec. The other lockfiles are checked as text for git,
  `file:`, `patch:` and absolute `link:` specs. Every URL in a lockfile or registry setting is parsed as Node parses it: it must be
  https, without user or password or backslash, and its host must be `registry.npmjs.org` or `registry.yarnpkg.com`
  (others only if listed in policy.json `installRegistries`; a listed host may also be a private or LAN address, which the
  egress proxy then reaches on 443, and only then). A binary `bun.lockb` refuses the install (use the text
  `bun.lock`).
- **Workspaces with packages in a submodule.** A pnpm workspace may list packages inside a git submodule of the same
  worktree (for example `core/packages/*`). The submodule's manifests are staged like those of any folder, and the
  submodule needs no allowance of its own: it is part of the hosting repository. A relative `link:` is resolved against
  the importer (or the `package.json` folder) that declares it; in the staging box, with every symlink followed, it
  passes when the final target is the worktree root or inside it (a submodule of the worktree counts as inside), and it
  refuses the install when it leaves the worktree. A `link:` in `overrides` is still refused. A nested
  `pnpm-workspace.yaml` or `pnpm-lock.yaml` (the submodule's own) is checked with the same rules from its own folder; it
  is not a second root, and a clean one never refuses an install.
- **Refusal format.** `DevOps did not run it: only registry packages are installed this way.` followed by at most ten
  lines such as `- pnpm-lock.yaml importer server dependencies "<name>": <rule>` or
  `- <dir>/package.json dependencies: an entry is not a registry package ("<name>": <rule>)`, the rule being one of
  `link escapes the worktree` (or `(through a symbolic link)`), `absolute link`, `file: spec`, `patch: spec`, `git URL`,
  `non-registry URL`, `not a registry package`, or a URL rule (`a URL goes to a host that is not an allowed registry`).
  Lockfiles checked as text name the line. A spec value is never echoed.
- **Symbolic links are judged as seen inside the check box.** The worktree is mounted at `/w` there, so a symbolic link
  inside the worktree must be relative to count as inside it; an absolute symbolic link (a host path) is outside `/w`
  and the link is refused as `link escapes the worktree (through a symbolic link)`.
- **No proxy or TLS settings from the project.** `.npmrc` `proxy`, `https-proxy`, `http-proxy`, `noproxy`, `strict-ssl`,
  `ca`, `cafile`, `cert`, `key` (and the like), `.yarnrc` `proxy`/`https-proxy`/`strict-ssl`/`ca`/`cafile`, `.yarnrc.yml`
  `httpProxy`, `httpsProxy`, `enableStrictSsl`, `caFilePath`, `httpsCaFilePath`, `httpsCertFilePath`, `httpsKeyFilePath`,
  `unsafeHttpWhitelist`, and `bunfig.toml` `ca`/`cafile`/proxy keys refuse the install unless the owner turns on policy.json
  `installNetworkConfig`.
- **Sandboxed (Linux, bubblewrap), own network.** The package manager runs in the runner's bubblewrap profile with a
  network namespace of its own (only loopback): its only way out is the runner's egress proxy, reached through a bridge on
  `127.0.0.1` inside the box, which lets a CONNECT through only to the allowed registry hosts, on port 443, and only to
  public addresses. So no other host, no host loopback service and no abstract Unix socket of the host is reachable.
  Writable are only the stage, this worktree's own package cache (`<data dir>/install-cache/<hash>`: no cache is shared
  between worktrees, and no agent sandbox can see or write it, unlike the shared agent cache `<data dir>/cache`; the
  caches of worktrees that are gone are removed at runner start and before each install) and a private `/tmp`. The runner's data folder (worktrees, tokens, keys) and the whole real home are
  hidden; re-opened read-only are exactly the package manager (the binary file itself, or for a JavaScript one its package
  folder) and the Node install, never the home, `~/.local`, `~/.local/share`, `~/.config`, `~/.cache` or a folder that holds
  a masked path. Every container socket and runtime dir is hidden too: `/run/user` as a whole (every user's runtime dir,
  so another user's rootless Docker or Podman, the own one included), `/run/docker*`, `/run/docker-svc`,
  `/var/run/docker.sock`, `/run/containerd`, `/run/podman`, `/run/crio`, `/run/buildkit`, `/run/k3s`, `/run/libpod`,
  `/run/lxd`, `/run/incus`, any other container-looking entry of `/run`, and the real target of each such entry that is a
  symlink. Without bubblewrap (and `socat` for the bridge) the install is refused: on macOS and Windows
  `aom devops install` always refuses (fail closed); there the owner or DevOps installs by hand.
- **Minimal environment.** The install gets only PATH (the Node install and the system), a private HOME, temp, its
  package cache settings, locale and CA variables, the box's egress bridge as its proxy, git with no system or global
  config, and the package-manager switches. No token, SSH agent, git credential helper, `AOM_*`, cloud variable or proxy
  of the runner's own.
- **Script-free** (`--ignore-scripts` and the like, Yarn plugins refused) unless the owner allowed install scripts for the
  repository (`guildwise-runner repo allow-scripts <url>`); those scripts then run in the same box, with the same
  environment and network.
- **One install per worktree at a time**; a second request while one runs is refused.
The agent gets the result and carries on; package.json and the lockfile are committed with its work. An install typed in
Bash is refused up front with this way to ask (a hint only: the read-only files are what stop it). Writing `scripts/`,
`.github/` or `.env*` from Bash stays blocked.

`scrubSubprocessEnv: true` sets `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1`: Claude Code then strips credentials from the
environment of everything its shell starts and, on Linux, isolates the PID namespace so `/proc/<pid>/environ` of other
processes is unreadable. Since Claude Code 2.1.251 the scrub also removes `AOM_SHIFT_TOKEN` from the shell. So every
session that gets a shift token (background shifts, chats, CEO owner turns, delegates, the role smoke test) also gets
`AOM_SHIFT_ENV_FILE`, the absolute path of `<data dir>/session-env/<session>.<8 hex>/env.json` (dir 0700, file 0600,
written atomically). The file holds `AOM_IPC_URL`, `AOM_IPC_SOCKET`, `AOM_SHIFT_TOKEN`, `AOM_SHIFT_ID` (and
`AOM_CEO_TURN_DIR` for an owner turn). `aom` uses `AOM_SHIFT_TOKEN` from the environment when it is there and reads
nothing; otherwise it fills the missing variables from that file. Only the session's own dir is added to its sandbox
`allowRead`; `session-env` is runner-private for every other agent. The runner removes the dir when the session ends and
sweeps leftovers at start and stop. It is still off by default: turn it on for one workstation, run a shift and check
that `aom card` works.

### macOS: local binding (loopback) per role

`sandbox.network.allowLocalBinding` means different things per platform. Under macOS Seatbelt it lets a sandboxed
command listen on ports **and connect to any port on localhost**: the runner's IPC HTTP endpoint, databases, debuggers,
the Docker API, and any other local service. Seatbelt cannot allow one without the other. On Linux and WSL2 every Bash
call has its own network namespace, so `localhost` is private to the command and the key has no effect. The runner
keeps it as before there (`true` for shell roles).

On macOS the runner sets it only for roles that run the project's tests or the app:

| Role | Why it keeps local binding on macOS |
| --- | --- |
| builder | runs the unit tests it writes; many suites start a server on `127.0.0.1` and connect to it |
| tester | runs suites and browsers against the app under test on localhost (macOS has no `aom-env` forwarder or test-service opening) |
| any role with `"browser": true` | browsers against localhost, the tester's reason |

The list is `DARWIN_LOCAL_BINDING_ROLES` in `apps/runner/src/adapters/claude-policy.ts` (with `keepsLocalBindingOnDarwin`
for browser roles). Every other shift (BA, planner, architect, reviewer, pre-reviewer, writer, CEO), every chat, @mention
work and the DevOps scan get `false`. The reviewer and the pre-reviewer are off on purpose: their role rules say they
never build or run the tests, and they read untrusted diffs. The platform is the runner's own `process.platform` when the
settings are generated, not a config key.

What a role loses with it off: it cannot start a server on a local port, connect to one, or reach a host service on
localhost from its shell. The package registries still work (they go through the sandbox proxy). `aom` still works: it
is an excluded command that runs outside the sandbox, and it talks over the Unix socket in `AOM_IPC_SOCKET` (which stays
in `allowUnixSockets`).

Residual risk: on macOS the builder, tester and browser roles can still reach every localhost service. The
runner's IPC endpoint needs the shift's own bearer token, but an unauthenticated local service (a debugger, a database
without a password, Docker on TCP) is reachable from those shifts. Run the runner as a dedicated unprivileged user and do
not leave unauthenticated services listening on a Mac that runs agents. A custom role that runs tests without
`"browser": true` loses local binding on macOS; give it the browser permission or add its key to the list with a reason.

### Runner browser tool (`aom browser`)

A browser role's card shift (the tester, any role with `"browser": true`; never DevOps) gets a browser the runner owns, the
same on every runtime, so tester instructions never branch per vendor. The agent runs `aom browser <action>` in its shell; every
runtime can already run `aom` (Claude Code `Bash(aom:*)`, the Codex execpolicy rule, the harness box's IPC socket, the aom-only
shim). Actions: `open <url>`, `snapshot [--text]`, `click <selector>`, `fill <selector> <value>`, `type <selector> <text>`,
`press <key>`, `wait <selector>` / `wait --text "<t>"`, `screenshot [--name <n>]`, `console`, `status`, `close`.

- **Where it runs: the browser box** (`apps/runner/src/browser/box.ts`). Chromium runs in bubblewrap with the harness box's
  namespace flags (`--unshare-net`, new user, PID and IPC namespaces, `--die-with-parent`). Bound: the system folders read-only,
  the pinned browser folder read-only and a runner-private 0700 session folder (`mkdtemp`, outside every agent folder) holding
  the launcher, the profile and the sockets. Not bound: the worktree, the agent's home, tmp and caches, toolchains, the IPC
  socket, the runner's data and secret folders. The launcher bridges, inside the box, the browser's own egress proxy and one
  listener per forwarded port; its background `socat` children close fds 3 and 4 (Playwright's debugging pipe). Chromium is
  started with loopback off the proxy (`127.0.0.1,localhost,[::1]` bypass), so it connects straight to those in-box listeners
  (environment ports through the private forwards, test services through the bridges to the proxy), and with a minimal
  environment (`HOME` in the session folder, `PATH`, `LANG`), never the runner's own.
- **Where it runs on macOS: the Seatbelt browser box** (`apps/runner/src/box/macos-browser-profile.ts`,
  `apps/runner/src/browser/mac-box.ts`). The same pinned Chromium starts as `/usr/bin/sandbox-exec -f browser.sb
  <chrome-headless-shell>`, with a runner-generated `(deny default)` profile: read the Chromium build and the system folders
  (`/usr`, `/bin`, `/sbin`, `/System`, `/Library/Apple`, `/Library/Fonts`, `/private/etc`, the time-zone database), write only
  the box data folder `<session>/box` (Chromium's profile, `HOME`, `TMPDIR`), and network only to one runner-side loopback port,
  the TCP bridge to the browser's own egress proxy. Chromium starts without a loopback bypass, so every request, loopback
  included, goes through that proxy, which lets the shift's environment ports through while the environment still allows them
  (asked per request, as the Linux forwards do) and refuses every other loopback port. The account home, the runner data folder
  and the shift's agent folders are denied after the system allows (the browser build under the home is re-opened read-only);
  writes to `~/Library/LaunchAgents` and the mach services for launchd, LaunchServices, AppleEvents, the keychain
  (SecurityServer), the clipboard, the window server and TCC are denied last. Every path in the profile is a real path
  (`/var` is `/private/var`). The session folder itself (launcher, profile, proxy socket) is runner-only; the screenshot is
  written by the runner, so the evidence folder is not granted to the box. The runner logs
  `browser of <shift>: started Chromium in the macOS browser box: /usr/bin/sandbox-exec -f <profile> <executable>` at each launch
  (`sandbox-exec` execs Chromium, so `ps` shows no `sandbox-exec` parent: check Activity Monitor's "Sandbox" column or the
  log line). Prerequisites: macOS with `/usr/bin/sandbox-exec` and the pinned Chromium for `darwin-x64` or `darwin-arm64`. At
  the first status with Chromium ready the runner runs a start probe (`--dump-dom about:blank` in a throw-away box); the status
  then gives one reason per missing prerequisite: `sandbox-exec` missing, Chromium not installed (or not trusted), or `the
  macOS browser box did not start: <first error line>` (also recorded when a launch fails, cleared by the next successful
  launch; a failed probe runs again five minutes later, a failed launch at the next status, so no runner restart is needed).
  The profile lets the folders above the build and the data folder be stat-ed (Chromium resolves its own path) after the home
  denial, since the last matching rule wins. Known differences from Linux: the loopback is shared with the host (guarded by the profile and the proxy), there is
  no PID namespace (Chromium can list processes but signal only its own), and the bridge port is reachable by local processes
  (it leads only to this shift's browser proxy). To see what the profile refuses on a Mac:
  `log stream --style compact --predicate 'sender == "Sandbox"'`.
- **Network.** Only the shift's local environment ports, its allowed local test services and a deployed target's hosts
  (`browser/scope.ts`, `urlProblem`). Only `http`/`https` (and `about:blank`); `file:`, `chrome:` and other loopback addresses
  are refused. A server the agent starts in its own shell is not reachable by the browser box (use in-shell Playwright for that).
  Pages that load third-party hosts (fonts, CDNs, SSO) see those requests refused, as in the agent's shell.
- **Files.** No action reads a host file (no uploads, no `file://`). Screenshots go to `$AOM_E2E_DIR/browser` (the shift's
  artefacts) and are attached to the card as evidence.
- **Provisioning.** The browser is the runner's own pinned Chromium (the PDF renderer's build for the runner's
  `playwright-core`), installed at runner start and by `guildwise-runner setup --with-playwright-browser`, checksum verified.
  Never `playwright install` inside a shift.
- **Said at start.** Every browser shift's instructions carry a "Browser" section (`browser/note.ts`, `browserNote`): whether the
  tool is available and what it reaches, or the reason it is not (also posted as a progress line), and whether browser suites
  can run from the agent's own shell (the shared cache in `$PLAYWRIGHT_BROWSERS_PATH`) or why not. No shift finds out late that
  Chromium is missing.

Which sandbox hosts the browser, per runtime:

| Runtime | `aom browser` | `playwright test` in the agent's shell |
| --- | --- | --- |
| Claude Code (Anthropic or gateway), Linux | the runner's browser box | Claude Code's sandbox (unchanged) |
| Claude Code, macOS | the runner's browser box (sandbox-exec) | Claude Code's sandbox (unchanged) |
| opencode, Gemini CLI | the runner's browser box | the runner's harness box |
| Codex, harness (Linux default) | the runner's browser box | the runner's harness box |
| Codex, native (macOS, or `sandbox: native`) | the runner's browser box (bubblewrap on Linux, sandbox-exec on macOS) | not possible (sockets and network blocked); said at start |

`RuntimeGuarantees.shellBrowser` records the last column; it is informational and never refuses a role.

#### Typed tool (MCP facade)

For models that work better with a typed tool than with a shell command, the same browser can also be offered as one MCP
tool, `browser` (`mcp__aom_browser__browser`). It is one tool with a typed `op` (one of the actions above) and the action's
fields (`url`, `selector`, `value`, `text`, `key`, `name`, `fullPage`, `attach`, `asText`, `all`, `timeout`). Its input
schema is generated from the browser RPC's own types (`BROWSER_OPS` / `BrowserParamsSchema` in `browser/rpc.ts`), so a new
action or field appears in the tool without a second list.

- **Same scope, results and refusals as `aom browser`.** Every call goes through the same checks as the command
  (`browser/params.ts`, `browserCallParams`: an unknown action, a missing argument or a bad timeout is refused with the
  same usage text; a timeout above 60 s is cut to 60) and then the same `browser` IPC request with the shift's token, to
  the same `BrowserService` and `browserRpc`. The URL scope, the screenshot folder and cap, the card attachment and the
  redaction are theirs. A refusal is an MCP tool error whose text is what `aom browser` prints after `aom browser: `.
- **How it runs.** The tool is served by the runner's own `aom browser-mcp` (a hidden verb, not for the model), a stdio MCP
  server that Claude Code starts from the session's `mcp.json` like the guard hooks: `cd <config dir>`, the path of the
  session's 0600 env file (`AOM_SHIFT_ENV_FILE`), never the token itself. It reads no file, logs no argument and takes no
  path or command from its input.
- **When it is offered.** Only when all hold: the shift is a browser shift and `aom browser` is available in it (so on
  macOS exactly when `aom browser` is); the runtime's adapter can serve it (only Claude Code for now); and the runner config
  `browserMcp` lists the runtime (and the model, when `models` is not empty). Switch it on with
  `"browserMcp": { "runtimes": ["claude-code"], "models": [] }` in `config.json`; it applies from the next shift. The
  shift's instructions then name the tool in the "Browser" section. Off (the default), nothing changes for any shift.
- **What it adds.** One entry `aom_browser` in the session's `mcp.json` and one allow rule `mcp__aom_browser__browser`.
  It is not a plugin server: it needs no project grant or role `mcp:` permission, changes no grant, and is not in the MCP
  report. The sandbox's file and network rules and the deny rules are unchanged.
- **Progress.** A call shows in the shift's progress like any tool call (`mcp__aom_browser__browser` with its input), and
  the card's "External tools used" lists `aom_browser`.

### Browser roles (testers) and Unix sockets

Playwright/Chromium needs `socket(AF_UNIX)` (Chromium's profile singleton fails with `process_singleton_posix.cc:297
socket() failed: Operation not permitted` without it). On Linux/WSL2 Claude Code's sandbox seccomp filter blocks every
Unix socket, `sandbox.network.allowUnixSockets` is ignored there, and the only switch is
`sandbox.network.allowAllUnixSockets: true` (settings reference; on WSL2 it also reopens the interop socket that
launches Windows binaries). The runner sets it only for shifts of roles that run browsers: the built-in tester (always,
including agents hired before the flag existed) and any role whose permissions say `"browser": true` (default `false`;
a checkbox "runs browsers" in the role editor; granting it to an agent beyond its role definition needs the
organization owner). It also keeps `aom` working, since a browser role may now connect to the runner's IPC socket directly.

What that opens, and how it is compensated: a shell that can create Unix sockets can connect to any socket it can reach
by path. A path in the sandbox's `filesystem.denyRead` is masked and cannot be connected to, so browser shifts
additionally hide `/var/run/docker.sock`, `/run/docker.sock`, `/run/containerd`, `/run/podman`, `/run/docker*`,
`/run/docker-svc`, `/run/crio`, `/run/buildkit`, `/run/k3s`, `/run/libpod`, `/run/lxd`, `/run/incus` and any other
container-looking entry of `/run` (with the real target of each that is a symlink), `/run/WSL` (WSL interop),
`/run/dbus`, `/run/systemd`, all of `/run/user` (every user's runtime dir: session buses, keyrings, ssh/gpg agents and
another user's rootless Docker or Podman socket) and any `/tmp/ssh-*`, `keyring-*`,
`gpg-*`, `dbus-*` entries present when the shift starts, on top of the credential stores listed above (`~/.ssh`, ...).
`WSL_INTEROP`, `SSH_AUTH_SOCK`, `DBUS_SESSION_BUS_ADDRESS`, `XDG_RUNTIME_DIR` and `DOCKER_HOST` never reach any agent
(the agent environment is an allow-list; there is a test). Residual risk: a socket in a location not listed (a custom
agent socket under `/var/tmp` or a project directory, a service listening on an abstract socket such as the X server
or `@/tmp/.X11-unix`) is reachable from tester shifts. Run the runner as the dedicated unprivileged user recommended
below, and keep the host's own agents out of paths the runner user can read.

Playwright's `test-results/`, `playwright-report/` and `blob-report/` (at the worktree root or in a package folder) are
treated as artifacts: they are no guard finding, are removed (untracked ones) before the shift-end autocommit, and are
never committed. Ignore them in `.gitignore` too.

### Vault access

The server decides which one vault a conversation may read (`vaultForProject`, `vaultForConversation` in
`apps/server/src/commands/vaults.ts`); the runner opens only that vault's clone. A vault is never opened without a `.git`
clone under `vaults/`; with none, the instructions say the vault is not cloned here and nothing crashes.

| Work | Server sends | Runner opens | How |
|---|---|---|---|
| Card shift | `shift.start.vaults` (the organization vault on an Owner/Admin workstation, and the project vault); an older server sends only `shift.start.vault` | every vault clone that exists here | read-only folders (`readDirs`, listed under "Folders you can read": Edit denied, sandbox `denyWrite`, secret-file deny list); PROJECT.md, standing orders (and taste) of all of them added to the brief; `vault` stays the write target |
| Question shift, BA task shift | `shift.start.vault`, same rule, for the shift's project | the vault clone | read-only folder (as reference repositories: secret files denied); PROJECT.md and standing orders in the brief |
| Chat about a project or card | `chat.start` `context.vault` `{ vaultId, kind, folder }`, same rule | the vault clone | read-only folder (`readDirs`: `--add-dir`, Edit denied, sandbox `denyWrite`, secret-file deny list); PROJECT.md and standing orders (clipped to 3,000 characters each) in the chat instructions |
| Chat with no project | `context.vault` `{ vaultId, kind: 'org' }` (no `folder`), only on an Owner/Admin workstation | the vault clone | as above; only the root standing orders |
| DevOps | none | reads anywhere anyway | n/a |

The vault is listed in "Folders you can read" as read-only; writes go through `aom` commands (`aom publish`,
`aom investigation record`, ...), never directly. A vault of another organization is never sent.

**Other projects' folders in the organization vault (card shifts).** A card shift reads the organization vault clone
without the other projects: the root files, everything outside `projects/` and its own project folder (the `folder` the
server sent with the vault, `projectVaultFolder`, never derived from the key) stay readable; every other entry of
`projects/` is denied to the Read, Grep and Glob tools (`Read(<path>)` and `Read(<path>/**)`) and to the shell
(`denyRead`, and the clone is opened to `allowRead` entry by entry so those folders are not re-opened). Secret files stay
denied as before, in the card's own folder too. The clone's own `.git` is denied the same way (its history holds every
project; vault writes go through `aom` and the runner syncs the clone outside the sandbox), and symbolic links at the
clone's root and in `projects/` are not opened to the shell (the sandbox would bind their target). A project with no folder yet sees the root and `org/` only. The
`projects/` entries are listed when the shift's settings are built (`vaultSiblingMasks` in `claude-policy.ts`), so a
project folder created after the shift started is not masked in that shift; the next shift masks it. Delegated
sub-tasks of the shift get the same masks. The project's own vault clone, question, BA task and CEO shifts, and chats
are not masked. This is hardening only: the workstation user can see every project of the organization anyway.

The runner's own box applies the same list (`scopedVaultHidden`) for the runtimes it boxes: opencode, the Gemini CLI,
Codex in the harness box and Claude Code's path-limited sessions (whose own sandbox is off there). In bubblewrap an
other project's folder and the clone's `.git` get an empty tmpfs (a file: `/dev/null`), mounted after the vault and with
nothing bound below them, so the CLI's own file access and every command its shell starts see them empty; a symbolic link
into a masked folder reaches the mask. In the macOS Seatbelt box the same masks become read and write denies after the
vault is opened. Codex's own profile (the macOS default) names the same paths `deny`. The box lists `projects/` strictly:
if the listing fails for any reason other than a missing `projects/` (or `projects` is a symbolic link), the whole clone
is hidden in that session (fail closed, with a `WARN sandbox:` line). Folder names stay visible in `ls projects/`; their
contents do not. The DevOps box and launches without card scope are unchanged.

### The CEO shift (`kind: 'ceo'`) and `aom ceo`

The organization's CEO agent (docs/design/ceo-agent-v2.md) runs on one of the owner's workstations in two ways: **wake shifts**
and the **owner's chat**. A wake shift is `shift.start` with `kind: 'ceo'` and the additive field `ceo`
(`{ purpose: 'wake' | 'review', batchId, wakeIds, reasons, brief }`; the `brief` text carries the snapshot, the owner's rules
and the policy in words, with every title written by an agent or a ticket inside an untrusted block). It has **no card, no
worktree and no `--resume`**: the working directory is the agent's scratch directory, the brief carries a placeholder card
(`CEO`), and a review shift has 30 minutes, a wake 15. The runner announces the capability `ceo:1` in `hello`; the server
sends a CEO shift only to a runner that has it (an older runner is shown "update the runner" on the CEO page).

The CEO shift has a slot of its own: it does not count against `maxConcurrentShifts` (nor do card shifts count it),
and only one CEO shift runs at a time (a second is refused `busy`: "a CEO shift is already running"). Before #79 a workstation
running its limit of card shifts refused the CEO's shift every time. Every `shift.rejected` now carries a `detail` and is
logged as `shift <id> rejected (<reason>): <detail>`; the server keeps the text on the batch (`ceo_batches.error`) and shows it
on the CEO Overview. The `brief` stays small: counts per reason and the 25 most important wakes when many have piled up, and the
snapshot is read with `aom ceo snapshot`, not inlined.

**Sandbox profile** (`buildCeoSettings`, the same for the wake shift and the chat): allow `Read`, `Glob`, `Grep`, `Bash(aom:*)`
and `Edit` in the agent's scratch directory only; deny `WebFetch`, `WebSearch`, every MCP server, `NotebookEdit` and the
usual git denies; `sandbox.network.allowedDomains` is empty; the organization vault is a read-only folder (`--add-dir`
equivalent: `additionalDirectories`, `Edit` denied, sandbox `denyWrite`, secret files denied); the runner's data directory and
other agents' directories stay unreadable. Even a role definition that grants more tools gets this profile (tested in
`apps/runner/test/ceo-settings.test.ts`).

**`aom ceo ...`** is one IPC rpc method, `ceo`, with an `op` (`snapshot`, `show`, `search`, `costs`, `act`, `recommend`,
`notify`, `task`, `memory`, `review_reply`); the runner forwards it unchanged as `rpc.request` under the shift or chat id, and refuses it
unless the shift is a `ceo` shift (or a chat) of an agent whose role is `ceo`. The server checks the agent again, applies the
policy, the limits and the audit, and answers `{ status: 'executed' | 'recommended' | 'refused' | 'dry_run' | 'duplicate', ... }`.
A refusal is exit code 1; a recommendation is not an error. A wake shift ends with exactly one terminal report: `aom ceo done
--summary "..."` (outcome `ceo_done`) or, for the daily review, `aom ceo report --summary-file <md>` (outcome `ceo_report`).
The mock runtime has a scripted CEO (`mock-agent` in `ceo` mode, and a mock CEO chat) for the simulated workstation and the
tests; it drives the same verbs.

**`aom ceo route "<request>"` and `aom ceo route --drafts`** (read-only, organization scope, CEO shifts and the owner's CEO
chat). The server only passes the request on; the runner answers from the organization graph (`org/graph/` in the
organization vault on this workstation, see "Project graphs"). `route` lists candidate projects and areas for the request,
each with its reason, in at most 800 bytes. `route --drafts` lists the links the code suggests that the owner has not
confirmed yet, in at most 1.8 KB. Retired projects never appear. The CEO judges; the graph only ranks.

### Reference repositories and other read-only folders

`repoRoots` (see Configuration) only says where repositories are found and cloned. It grants no read access, and there
is no config key that does: what an agent may read beyond its own work folder comes from the server, per project.

- **Reference repositories** are set by the project owner in the project settings (event `ProjectReferenceReposSet`, by
  repository id; the picker offers repositories of the organization's other active projects: all of them to organization Owners and
  Admins, else those the owner belongs to).
  `shift.start` (card shifts) and the `chat.start` context carry them as `readRepos` (`{ repoId, name,
  remoteUrlNormalized, kind: 'project' | 'reference' }`), never as paths. The runner resolves each to the clone **its own
  repository scan found** (`repoRoots`); a repository that is not cloned on this workstation is skipped. A resolved folder
  that is the runner data dir (or contains or lies inside it), the home directory (or a parent), `/` or a credential
  store (`~/.ssh`, ...) is refused. Nothing else under `repoRoots` is opened: not the other projects' clones, not
  this platform's own checkout unless the owner picked it.
- **Clones picked on a workstation.** Any repository under `repoRoots` can be picked, not only project repositories. The
  runner reports every clone it finds (with or without an `origin` remote) as `repoCatalog` in `hello` and `repos.report`:
  `{ name, localKey, remoteUrlNormalized | null }` (optional field, absent from older runners). `localKey` is the path
  **relative to the repoRoot** (never an absolute path), the stable identifier of a clone without a remote. The runner's
  data dir, the home directory (or a parent), `/` and credential stores are left out of the catalog. The server keeps it
  per workstation (`workstation_repo_catalog`, replaced on each report) for the picker. A pick is stored in
  `ProjectReferenceReposSet.workstationRepos` (`{ workstationId, localKey, name, remoteUrlNormalized | null }`, optional,
  backward compatible: an event without it leaves the list as it was) and goes to runners as `localReadRepos`
  (`{ name, localKey?, remoteUrlNormalized? }`) on `shift.start` and in the `chat.start` context, a separate field so older
  runners ignore it. Resolution: on the workstation it was picked on the runner opens the clone with that `localKey` (the
  only way for a clone without a remote); a clone **with** a remote is also opened on any other workstation where its own
  scan finds a clone of the same remote (the same repository, so it is not a wider grant); a clone without a remote is
  never sent to another workstation. The same refusals apply as for project repositories (data dir, home, credential
  stores). A pick is validated on the server: the workstation must be one of the picker's own active workstations that
  serves the organization and the clone must be in its reported catalog (a pick made earlier by another owner stays while
  its workstation is active and its user is still in the organization).
- **Who can pick what.** Organization Owners and Admins see every active project's repositories of the organization;
  other users the projects they are an active member of. The picker and the validation of `PUT
  /api/projects/:id/reference-repos` share one query (`eligibleProjectRepos`). Only the project owner changes the list.
- **Card shifts** get the reference repositories. **Chats** get the reference repositories plus, when there is no card
  worktree on this workstation (a chat about a project, or about a card not started here), the project's own clones
  (`kind: 'project'`). A chat about a card whose worktree is here keeps its read-only worktree as working directory. The
  DevOps engineer is unsandboxed and reads anywhere, so it gets none of this.
- **The card's own clone is not a read-only folder for a role that edits or commits.** When a read-only folder contains
  the shift's worktree or its git dir (the organization folder or a reference repository can name the card's own main
  clone), only its secret-file deny rules are kept. A read-only bind over it would cover the writable `.git` (see "Git
  metadata in the shift sandbox").
- **How it is enforced** (`ClaudePolicyContext.readDirs`, `claude-policy.ts`): the folders are passed with `--add-dir` and
  listed in `permissions.additionalDirectories` (the Read, Grep and Glob tools); `Edit(//<dir>/**)` (which covers Write
  and NotebookEdit) is denied, and the folder is in the sandbox's `denyWrite`, so a shell cannot write there either; the
  sandbox `allowRead` re-opens it for the shell. **Secret files stay unreadable inside the folder**: `.env`, `.env.*`,
  `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.jks`, `*.keystore`, `id_rsa*`, `id_dsa*`, `id_ecdsa*`, `id_ed25519*`, `.npmrc`,
  `.netrc`, `.pypirc` and `.git-credentials` (`SECRET_FILE_GLOBS` in `read-only-dirs.ts`) get `Read(//<dir>/**/<name>)`
  deny rules for the built-in tools. Because an `allowRead` path wins over `denyRead`, the shell cannot be fenced by adding
  the secret to `denyRead`; instead the folder is opened to the shell entry by entry, leaving the secret files out
  (`node_modules`, `.git`, `dist`, `build` and similar folders are opened whole, not scanned). A folder with more than
  40,000 entries is not opened to the shell at all (the built-in tools still read it, minus the deny rules). The secret
  list is read when the shift starts: a secret file created later is covered by the tool rules only.
- **Git metadata.** A card shift or chat may now read the repository's `.git` (the worktree's `gitdir` under
  `.git/worktrees/<card>` and the main repository's common dir): read-only for chats; for shifts it is the same folder that
  is already writable in the sandbox so the worktree can commit (`hooks` and `config` stay write-denied). This ends the
  harmless Read/Grep refusals on `<repo>/.git/worktrees/<card>/HEAD`.
- **Per-role extras.** `ClaudePolicyContext.readDirs` is a plain list, so a role that needs more (a future Architect that
  reads every repository under the organization's source folder) only passes a longer list to `buildShiftSettings` and
  `buildChatSettings`; the write denial and secret rules apply to every entry.
- **What the agent is told.** The instructions of a card shift and of a chat end with "Folders you can read" (working
  directory, each read-only folder, and that the owner manages reference repositories in the project settings and that no
  configuration key exists for it).


**`aom file read|list` (GWP-652).** Codex reads files only through its shell, and in the CEO read box that shell runs only
`aom`. So `aom file read <path> [--from <line>] [--lines <1-250>]` and `aom file list [<dir>]` read inside the box the `aom`
process runs in, where the box's masks apply (secret files are `/dev/null`, no real home, read-only binds). The folders come
only from the runner (`file.roots` over the shift's IPC): it names them (the working folder plus `readDirs`) only to a session
the adapter marked `inBoxReadRoots`, today only the Codex CEO read box. Every other session gets exit 2 ("available only in a
Codex CEO read box"): on Claude Code `aom` may run outside the sandbox, so it never reads files for the agent there.
The command refuses (exit 1, the reason on stderr, never content): a path outside the folders, a `..` or link whose real
location is outside them, a secret file name (the scan list), anything inside a sign-in or credential folder
(`HOME_SECRET_ENTRIES`), `.git/config`, a masked or other non-regular file, a binary file and a file above 4 MiB. One call
shows at most 250 lines or 16 KiB, with a trailer naming the next `--from`; a listing shows at most 500 entries, refused names
marked `[not readable]`. It writes nothing.

### Jira on the runner

Agent sandboxes have no network (a shell reaches package registries and `extraAllowedDomains` only; chats reach
nothing), and agents hold no Jira credentials. The Atlassian plugin's MCP server (see "Plugin MCP servers") holds its own
sign-in and returns attachment names and sizes, not the files. So the **runner** reads Jira's REST API itself, on the
workstation, with the owner's own API token, and hands the agent local files.

**Connect (once per workstation, by the owner):**

```
guildwise-runner jira-connect                     # asks for the base URL, your e-mail and the API token (hidden)
guildwise-runner jira-connect --status            # connected as ..., or why not (exit code 1 when not connected)
guildwise-runner jira-connect --disconnect        # removes the saved credentials
guildwise-runner jira-connect --base-url https://yourcompany.atlassian.net --email you@company.com   # token on stdin
```

Jira Cloud: create an API token at https://id.atlassian.com/manage-profile/security/api-tokens and use your Atlassian
e-mail. Jira Data Center: leave the e-mail empty and use a personal access token. The command checks the credentials
with `GET /rest/api/2/myself` and saves nothing when Jira refuses them. Use the classic "Create API token", not "with scopes" (a scoped token must be called through `api.atlassian.com`, which is not done yet). The Integrations page connects Jira the same way. The token is stored in
`<data dir>/secrets/jira.json`, encrypted with this runner's key (mode 0600, directory 0700), like the git tokens, never
in `config.json`; a `jira` block in `config.json` (the older form) is still read when there is no secrets file, and the
secrets file wins. It is not read when the secrets file exists but cannot be opened (see "Sealed credential files"
below). With several
pairings the credentials go to all of them unless `--pairing` names one. A running runner picks the change up within
the minute (no restart); the same file posts the approved updates to Jira.

### Sealed credential files

Reviewer tokens (`secrets/reviewer-tokens.json`, set with `guildwise-runner reviewer-token set`) are sealed the same way; only present or missing is reported to the server.

`secrets/jira.json` and `secrets/git-tokens.json` are sealed like the storage, WhatsApp and Google Sheets secrets:
AES-256-GCM with a key derived from `secrets/runner-key.pem` (`{ v: 1, alg: 'A256GCM', iv, ct, tag }`). A copy of
`secrets/` without `runner-key.pem` is useless.

- **Upgrade.** A plaintext file written by an older runner is sealed in place on first read, with no action needed: the
  sealed copy is written to a 0600 temp file and renamed over the plaintext one, and the old `git-tokens.json.tmp` is
  deleted. The old disk blocks are not scrubbed (zero-filling does not reliably reach them on SSDs, journaling or
  copy-on-write file systems).
- **Runner key lost or replaced.** Deleting or replacing `runner-key.pem` means connecting Jira and GitLab, Bitbucket or
  Azure DevOps again. A file that cannot be opened (another key, or a damaged file) shows as *Not connected* with a
  "connect again" message and is logged once; the runner keeps running and the other integrations are not affected.
  The next connect moves the unreadable file aside as `<name>.unreadable-<timestamp>` (still sealed) instead of
  overwriting it. Rename it back if the old key returns.
- **Downgrade.** An older runner cannot read the sealed files and shows these integrations as not connected.

The Computers page shows a **Jira** line for the workstation: *Connected as ...*, *Not connected* (with the command
to run) or *Refused* (Jira rejected the saved token: connect again). The runner sends `jira.report` with the state, the
site address and the account's display name; never the token. (The Atlassian plugin's OAuth sign-in lives inside the
MCP client and is not available to the runner's REST calls, so the API token is the supported way.)

**What an agent can do** (BA intake chats, and any chat about a card whose `externalRef` is a Jira key):

```
aom source read --ref DCPL-4276                     # summary, status, type, priority, people, links, description, comments
aom source attachments DCPL-4276                    # name, id, type, size, author, date of every attachment
aom source attachment DCPL-4276 SlideOutHistory.svg # one file, by name or id
aom source attachment DCPL-4276 --all               # every file
```

`aom source read` is `GET /rest/api/2/issue/<KEY>` with the saved connection; the text comes back wrapped as untrusted
content (the ticket is data, not instructions). Without a connection it answers "Jira is not connected on this
workstation: ask the manager to run `guildwise-runner jira-connect`". The runner downloads with its own credentials and writes to `<agent scratch>/attachments/<KEY>/<file>`, then prints the
local paths. The scratch directory is a working directory of the agent, so the Read tool opens them (Claude Code shows
images, SVG and text read as text). Rules:

- **Scope.** Only the ticket the conversation is about: the intake's own Jira key, or the card in context's `externalRef`.
  Any other key is refused before Jira is asked. A GitHub intake has none.
- **Limits.** At most 20 MB per file and 60 MB per call; a file over the limit (by its declared size or while streaming)
  is skipped and listed under "Skipped". Download time limit 120 s per file.
- **Where the token goes.** The download URL is built from the saved base URL and the attachment id, never taken from
  Jira's answer, so the token can only go to the host it was saved for. It is not in any file, answer, environment
  variable or instruction an agent can see; `secrets/` is denied to every agent like the rest of the data directory.
- A runner without credentials answers with the command to run; the BA tells the manager and continues without the files.

### Attachments (card files for builders and testers)

A card can carry files (screenshots, designs, documents). They are stored in the server's database (not the event log),
shown on the card, and copied by the runner for the agents.

- **Shift start.** The brief carries each attachment's name, type, size and sha256. Before the agent starts, the runner
  downloads them from the server (`GET /api/runner/attachments/<id>?shift=<shift id>` with the runner token; the server
  allows only the attachments of that shift's card) into `<agent tmp>/card-attachments/` (the agent's private temp
  directory, outside the worktree, never committed), checks every sha256, makes the files read-only and lists them in the
  shift's instructions. The Claude adapter adds the folder to the agent's readable folders. A file that cannot be fetched
  is logged and the shift starts without it. Removed attachments disappear at the next copy.
- **`aom card attachments [REF]`** copies them again on demand (builders, reviewers, testers, the DevOps engineer for the
  card of its request, and chats about the card). In an intake chat it copies the files of every card of the intake.
- **`aom card attach <path> [--card REF]`** (the BA in its intake chat): attaches a file to a card **of that intake** (the
  card may be a draft or specified; without `--card` the intake must have exactly one card). The runner reads the file,
  which must lie in the agent's scratch or temp directory (a path outside is refused), runs the same type and size checks
  as the server, asks the server for a one-time upload ticket (`card.attach.begin`; the server decides whether the agent may
  attach to that card), then sends the bytes with `PUT /api/runner/uploads/<id>` and the runner token. A file downloaded
  from Jira is recorded as coming from `jira <KEY>`. Every other role is refused.
- **Limits and types.** 20 MB per file, 100 MB and 50 files per card. Images (png, jpg, gif, webp, bmp, ico), svg, pdf,
  zip and Office files (docx, xlsx, pptx) and text (txt, md, csv, tsv, json, xml, yaml, log, diff, patch, har, html) are
  accepted; programs and scripts (exe, dll, bat, sh, ps1, js, jar, ... and any file starting with an executable or `#!`
  header) and every other type are refused, as is content that does not match its extension. SVG and HTML are served
  with a sandboxing Content-Security-Policy and `nosniff`; HTML is delivered as a plain-text download.

### Plugin MCP servers

External tools (Jira, Confluence, ...) reach sandboxed agents only through MCP servers that come from **Claude Code
plugins** installed and enabled on the workstation. Every agent runs with its own `CLAUDE_CONFIG_DIR` and `HOME` and
`--strict-mcp-config --mcp-config <configDir>/mcp.json`, so nothing of the owner's own Claude Code setup is visible to
it: the `mcp.json` is `{ "mcpServers": {} }` unless the three conditions below hold. (Hand-added servers and claude.ai
connectors are not covered yet; `discoverPluginMcpServers` is the one source to extend.)

**Three keys, all required.** (1) The server is installed and enabled on this workstation. (2) The organization's
**Owner** granted it to the project (project settings, MCP servers; server-enforced: Admins and project owners are
refused). (3) The hired agent has the permission `mcp:<name>`: from a custom role (role builder, "What it may do") or, for any agent including built-in roles, switched on by the org Owner on the agent's card (Agents page, "External tools (MCP)"; `PATCH /api/agents/:id`, Owner only for additions). The runner gates on the hired agent's effective `allowedTools`. `mcp:*` does not exist
(the role validator only accepts `mcp:` plus a name of letters, digits, `_`, `.` and `-`), so a role names each server.
The DevOps engineer, question shifts and BA tasks never get plugin servers; the DevOps chat and shifts behave as before.
The runner's own typed browser tool (`aom_browser`, see "Runner browser tool", "Typed tool") is not a plugin server and
none of these keys applies to it: it is the runner's `aom` with fixed arguments, started by Claude Code like the guard hooks,
it reads only the session env file and talks only to the runner's IPC, and the sandbox's file and network rules are unchanged.

**Discovery** (`src/mcp/plugins.ts`, the way Claude Code does it; files are read, nothing is executed):

- the Claude Code home is `$CLAUDE_CONFIG_DIR` of the runner's own environment, else `~/.claude`;
- a plugin counts when it is in `plugins/installed_plugins.json` with a **user-scope** install (project- and local-scope
  installs belong to one repository, not to the workstation) and `enabledPlugins["<plugin>@<marketplace>"]` in
  `settings.json` is `true` (absent or `false`: skipped, so a disabled plugin offers nothing);
- servers are read from `<installPath>/.claude-plugin/plugin.json` (or `plugin.json`) `mcpServers` (an inline object, a
  path inside the plugin, or a list of those) and the `.mcp.json` at the plugin root (`{ "mcpServers": {...} }` or the
  bare map; a server in `plugin.json` wins over the same name in `.mcp.json`). A path that leaves the plugin is ignored.
  The agent-plugins `mcp.json` (no dot) is not read: Claude Code does not read it either;
- `${CLAUDE_PLUGIN_ROOT}` (and `$CLAUDE_PLUGIN_ROOT`) is expanded to the install path. Other `${VAR}` references are
  **left as they are**: the agent's environment is an allow-list, so a server that needs a variable of the owner's shell
  does not start. Resolving them would copy that variable into a file the agent can read, so it is deliberately not done;
- the type is `http` (also `streamable-http`), `sse`, or `stdio` (a `command`).

**The name.** Claude Code calls a plugin server `plugin:<plugin>:<server>` and its tools `mcp__plugin_<plugin>_<server>__<tool>`.
Guildwise uses the tool-prefix form, `plugin_atlassian_atlassian`, as the server's name everywhere: the project grant, the
role permission `mcp:plugin_atlassian_atlassian` (which becomes the allow rule `mcp__plugin_atlassian_atlassian`) and the
tool log. In the agent's `mcp.json` the entry is keyed `plugin:atlassian:atlassian`, so the tool names match, and Claude
Code finds the OAuth token it stored for that name.

**What the runner reports** (`mcp.servers`, after `welcome` and after a re-scan that changed it; off with the mock runtime
and under tests, `Runner` option `mcpReport`): per server `name`, `plugin`, `server`, `transport` and, for a remote server,
the **host name** only. Never the command, arguments, environment, headers, URL path or query, or any token. `tools` (tool
names) is in the schema for the settings screen's write warnings, but the runner does not start servers to ask for them, so
today it is empty and the screen shows the general warning per server. The server keeps the last report per workstation
(`workstations.mcp_servers`, kept over a projection rebuild) and drops invalid entries.

**The grant.** Event `ProjectMcpServersSet { projectId, servers: string[], by }` (whole list, names only; projection
`projects.mcp_servers`). Each name must be reported by one of the Owner's own active workstations that serve the
organization, or already be granted. `PUT /api/projects/:id/mcp-servers { servers }` (org Owner only, 403 otherwise);
`GET /api/mcp-servers` lists the caller's candidates for the role builder. `shift.start` (card shifts only) and the
`chat.start` context carry `mcpServers` (names). On another member's workstation that lacks the plugin the name is simply
not found and nothing is written.

**At the start of a card shift or chat** (`ClaudeCodeAdapter.writeMcpConfig`): the server entries that are granted, found
locally and allowed by the role's `mcp:<name>` permissions are written, with their **full local configuration**
(command, args, env, headers, as the plugin declares them), into `<configDir>/mcp.json` with mode 0600. That configuration
never travelled through the server. A chat also gets `mcp__<name>` allow rules in its settings (chats ignore the role's
other tool permissions); a card shift gets them from the role's `mcp:` entries as before. The BA intake chat keeps its
`runtimes.claude-code.intake.mcpConfig` file and the granted servers are added to it.

**How the servers authenticate inside the agent's `CLAUDE_CONFIG_DIR`.** Claude Code keeps the OAuth tokens of remote
servers in `~/.claude/.credentials.json` under `mcpOAuth`, keyed `<server key>|<hash of the connection>` (for example
`plugin:atlassian:atlassian|60c89fc9e49f37c7`), next to the model login (`claudeAiOauth`). Stdio servers get their
`env` from their config entry.

- With the default login (`authMode: default`) the agent's config dir holds a copy of the file, so the entry is found as long
  as the server key and connection are unchanged. The whole file is copied, not narrowed: it holds the model login whose
  refresh token Claude Code rotates, and a narrowed copy would lose the rotated token. Refreshed MCP tokens are written back
  to the owner's file after the session. (This is the same exposure agents already had; the file stays unreadable to the
  agent's shell by the `~/.claude` read deny.)
- With a configured token (`authMode: oauth` or `api_key`) nothing was linked before and nothing broader is linked now:
  when servers are in use the runner writes a private copy (mode 0600) containing **only** the `mcpOAuth` entries whose key
  is, or starts with `<server key>|`, for the servers in use. No model login, no other server's token. Without servers there
  is no credentials file (a stale one is removed). Limitation: a refreshed token is not written back to `~/.claude`; if the
  server rotates refresh tokens the owner may have to sign in to that plugin again (`/mcp` in Claude Code).
- If the stored token does not match (Claude changed how the key is derived, or the owner has not signed in to the plugin),
  the server starts unauthenticated and its tools fail; the agent reports that in its shift. Sign in to the plugin once
  in Claude Code on the workstation.

**The sandbox.** The checks are unchanged: `~/.claude` and `~/.claude.json` stay in `HOME_SECRETS` (Read denied for the
built-in tools and `denyRead` for the shell), the agent's `HOME` is its own directory, and the config dir is write-denied.
Claude Code starts **stdio MCP servers itself, outside the Bash tool's OS sandbox** (the sandbox wraps the shell tool
only; this is why the "Security" section says MCP servers run with the runner user's rights). So a stdio server can read
and write what the runner user can, whatever the role's permissions, and sees the agent's `HOME`, not the owner's. That is
why granting is the Owner's alone and why the screen asks for read-only use. Remote servers are reached by Claude Code
itself with the stored token. (Test on the real workstation: a granted stdio server starts, a remote one authenticates, and
`Read(~/.claude/**)` is still refused.)

**The card's log.** The tool calls an agent makes already appear in the shift's progress as `mcp__<server>__<tool>: <input>`.
The server tallies them per shift (`shifts.mcp_calls`, `[{ server, tool, count }]`, kept over a rebuild) and the card shows
**External tools used** per shift (`mcpUsage` in the card detail).

**Sign-in state** (`authState` of each reported server: `signed_in`, `needs_sign_in`, `not_needed`). The runner decides it
from the **keys** of `mcpOAuth` in `~/.claude/.credentials.json` only (`plugin:<plugin>:<server>` or `<key>|<hash>`); no
token value is read into a report, a log or the server. An entry whose access token expired counts as signed in while it
holds a refresh token (Claude Code refreshes it on use). stdio servers, and remote servers that carry their own `headers`
or `headersHelper` (an API key), are `not_needed`; any other remote server without a stored sign-in is `needs_sign_in`.
It is re-scanned every minute and reported when it changed. The Computers page and the project's MCP servers panel
then say: *Needs sign-in: On <workstation>, run `claude`, then `/mcp`, choose <server>, Authenticate.* When such a server
is granted to a project the owner also gets a desk notice (cleared by the system once it is signed in), and an agent
whose shift or chat starts with a granted server that needs sign-in is told so in its instructions, with the sentence to
give the manager, so it does not retry the tools. Older runners report no state and raise nothing. The sign-in can be done from the Integrations page (`claude mcp login <key> --no-browser` with a paste-back of the redirect address; see "Integrations (connect from the web)"), and the desk notice has a "Sign in from the web" action.

### The architect: organization source folder, git and the main merge

The architect (built-in role `architect`, claims every `investigate*` stage) is the only role with `permissions.readOrgRepos`
(docs/design/architect-and-workflows.md).

- **Reading the organization.** `shift.start` and the `chat.start` context carry `readRepos` entries of `kind: 'org'`:
  every repository of an active project of the organization (interest projects and removed repositories excluded) of
  which the workstation's owner is an active member, named by remote like the reference repositories and resolved to the
  clones the runner found itself (the same refusals apply). On top of that, `shift.start.orgId` (and `chat.start`
  `context.orgId`) lets the runner open **every git repository under the organization source folder** of
  `config.orgSourceFolders[orgId]` (`resolveOrgFolderRepos` in `read-repos.ts`: the scan of `repoRoots`, depth 3, each
  repository confined to the folder after symlinks are resolved). Both go to the agent as read-only folders: `--add-dir`,
  `Edit(...)` denied, `denyWrite`, and the secret file list above (`SECRET_FILE_GLOBS`) unreadable. A folder that stops
  passing `checkOrgSourceFolder` (moved out of `repoRoots`, now the home directory ...) opens nothing. Other roles never
  get the folder.
- **Setting it from the app.** The owner of the workstation (and only a member of the organization) presses *Set folder* /
  *Clear* on the Computers page: `PUT /api/workstations/:id/org-folder {orgId, path|null}` queues the runner command
  `org.folder` `{orgId, path|null}`. The runner validates exactly like the CLI (`changeOrgFolder`: strictly inside a
  `repoRoots` entry, never the home directory, the data directory or a credentials folder, real paths compared), rewrites
  `config.json` atomically with mode 0600 only on success, and answers `{ok, error?}` (a refusal is an answer, not a
  command failure). It then sends `org.folders` `{folders: [{orgId, folder, valid, reason, repoCount}], candidates}`; the
  same message follows `welcome` and every re-scan (10 minutes), so a folder that stops being valid shows up. `candidates`
  are absolute sub folders (depth 1 and 2) of the repo roots that are not repositories themselves and pass the same check,
  at most 200. The server stores the latest report and the reason of the last refusal per workstation (migration 1680) and
  shows them to the workstation's owner only, never in the admin list. The server queues; it never bypasses the runner's
  validation. An older runner answers the unknown command with an error and the page keeps showing "not reported yet".
- **Writing.** `writableGlobs: ['docs/**', '**/*.md']` plus the project's investigation folder and the card's report path
  (`brief.investigation.folder` / `reportPath`, repository location). The post-shift guard reports
  `architect_edited_non_docs`, with one exception: what a merge commit whose second parent is an `origin/<main>` SHA the
  runner recorded in this shift changed (the "merge latest main first" step, `aom git merge-main`; kept across a runner
  restart in the persisted shift record). Edits made to those files after the merge, committed or not, are not exempt.
  The same exemption covers a merge of the card's base or working branch (for example `origin/release/1.5.0`): a merge
  parent that is, or is an ancestor of, a branch tip the runner recorded (`origin/<b>` and `<b>`, at the shift start and
  after `aom git fetch` / `merge-main`; persisted like the main SHAs), or a fast-forward onto such content. Because other
  shifts of the same clone fetch and land on the base while this one runs, the tips are refreshed again before the
  report-time guard and the shift-end discard; then only `origin/<b>` counts, and only when the latest entry of its reflog
  is the runner's own fetch or push (`update by push`, written by a landing push from this clone). A ref moved by hand
  (`update-ref`) and `refs/heads/<b>` are not trusted mid-shift. Paths changed by
  hand inside the merge commit are still judged. The shift-end discard never reverts exempt content, leaves out-of-scope
  paths it did not make itself alone, and skips entirely (WARN plus a card note naming the old and new HEAD) when the
  branch was reset or rewritten during the shift.
  A main merge left unresolved is reported as `merge_unresolved`; it is never committed half done (auto-commit and the
  out-of-scope discard skip a worktree with `MERGE_HEAD`), and the next architect shift inherits it.
- **Commit, push, merge, fetch.** The agent keeps `git push*`, `git fetch*`, `git pull*`, `git remote*`, `git rebase*`,
  `git checkout*`, `git switch*` and `git reset --hard*` denied; it may `git add`, `git commit` and `git merge`.
  `aom git push` (rpc `git.push`) is **always refused** (no card or agent branch is pushed unless the goal is a pull request, and then the runner pushes it at finalize); `aom git fetch` (`git.fetch`) fetches origin; `aom git merge-main`
  (`git.merge_main`) merges the latest `origin/<main>` into the card branch and leaves a conflict in the worktree;
  `aom git verify-merge` (`git.verify_merge`) checks that a resolution is complete (no merge in progress, no unmerged
  file, no conflict marker, HEAD is the merge commit). The rpcs work only in `investigate*` stages of card shifts.
- **Merge latest main first** (`git/sync-main.ts`, `prepare.syncMain`). Before the card worktree is created, under the
  per-clone lock (shared with the merge completion): fetch `origin/<main>` and `origin/<working>`; when main is not
  already in the working branch, merge it (`--no-ff`) in a throwaway integration worktree (branch `guildwise/integration/<ref>-sync`; a leftover `aom-integration/<ref>-sync` of an older runner is deleted with it) and push the working branch
  (one retry when it moved). On a conflict, a protected branch (`isProtectedBranchRejection`) or another failed push the
  card branch is cut normally and takes the merge inside its worktree: clean, or a conflict left for the architect, or
  aborted (`skipped_conflict`) when the shift is not the architect's. The result is reported in `shift.started.syncMain`.
  Never on reuse, never for a resumed shift; an absent `mainBranch` is resolved from `origin/HEAD`.
- **Bring the card branch up to date before a build** (`git/update-branch.ts` `mergeWorkingIntoCard`,
  `prepare.updateBranch`). The server asks for it on build claims (a first build on a branch the design cut earlier, a
  rework, a branch left in the clone); never for a stacked card, a card in another card's worktree, a read-only
  checkout, a classic card after its review verdict, or when the pre-shift rebase runs. The runner skips it for a
  resumed shift, when another shift works in the worktree, a repair holds it, or the previous shift of the card was
  still ending. It runs outside the box: origin's tip (ls-remote, Rule B) is merged into the card head in the private
  merge repository, with the commit-as identity and sign-off, and the branch moves by compare-and-swap. A branch that
  already contains the tip is left alone. A conflict touches nothing in the worktree (no merge in progress, no markers,
  no files); the shift still starts and its text lists the files and asks the builder to resolve them first. A dirty
  tracked tree, a merge or rebase in progress, commits only on the local working branch or a missing identity leave the
  branch as it is (`failed`, the reason is in the shift text). After a move the shift text says from which commit to
  which, and the "Base commit" is the merged tip. The result is reported in `shift.started.branchUpdate` (the server
  posts a card message on a conflict). Older runners ignore the field; a runner never does this without it. During the
  shift the builder can do the same with `aom git update-branch` (below).
- **`aom git update-branch [--resolve | --abort]`** (rpc `git.update_branch`, `git/update-branch.ts`
  `updateBranchInShift`, `prepare.updateBranchCommand`). The builder's one command to bring the card branch up to date
  with origin's working branch during a shift; the builder uses it instead of `git rebase` or `git merge`, which fail in
  the box on read-only folders (`scripts/`, `package.json`, the other `SANDBOX_STUB_NAMES`) and leave half-done files.
  Every git step runs in the runner process, outside the box.
  - Default: `mergeWorkingIntoCard`, the same function as the build-start update (reflog `(aom git update-branch)`).
    A committed empty sandbox placeholder on the card branch (`.github`, `scripts`, ...) that the working branch replaces with
    a folder is dropped by the merge itself; a file with content, or an empty file that is not a placeholder name, stays a conflict.
    Already up to date: it says so and makes no commit. Moved: it prints the old and the new commit. A conflict changes
    nothing (no merge in progress, no files of the working branch left) and lists the files, with `--resolve` as the next
    step, or, when a file is one the box cannot write, says the conflict cannot be resolved in this shift. Uncommitted
    tracked changes or a merge or rebase in progress refuse it (commit first; `--abort`).
  - `--resolve`: `mergeMainIntoCard` with the working branch as main: the runner writes every file that merges cleanly and
    leaves only the conflicted ones for the builder (`git add`, `git commit --no-edit`, then `aom git verify-merge`, which
    serves this merge too). A conflict in a file the box cannot write undoes the merge (`aborted_out_of_scope`).
  - `--abort`: undoes a merge or rebase in progress and checks nothing of it is left; untracked files are never removed.
  - On a move the runner advances the shift's base (`baseSha`, the main SHAs the guard exempts, the base tips), so what
    the working branch brought in (an E2E spec, for instance) never counts as the builder's change. The state
    (`ActiveShift.inShiftUpdate`) is persisted with the shift.
  - The server decides at claim (`claim.ts` `updateBranchCommand`): offered for a card worktree that is not read-only;
    `refused` is `stacked` (built on another card's branch, or in another card's worktree), `reviewed` (a classic card
    after its review verdict: the reviewed commit is the one that lands) or `stage` (not the build stage). The runner
    answers a refusal, an absent offer (an older server) or a role that may not commit and edit with a clear message.
  - The shift instructions name the command (`updateBranchCommandNote`) only when it is offered and allowed, and the
    build-start conflict note then says `aom git update-branch --resolve` instead of a merge in the box. An older runner
    drops the unknown `prepare` key and its instructions stay as they were.
  - When the working branch adds the first file under a protected name (such as `scripts/` or `.github/`), the runner
    takes the sandbox's empty placeholder for that name out of the way (`placeholdersInTheWay`, `setPlaceholdersAside`).
    Placeholders for names that still do not exist stay. If the update cannot be done, it stops with one line (git's own
    text goes to the runner log only), and the work copy, placeholders included (`putPlaceholdersBack`), is as before.
    `--resolve` (`mergeMainIntoCard`) does the same.
  - Texts about a merge in progress (the guard's `merge_unresolved`, the build-start note, the command's replies) name
    `--abort` and `verify-merge` only when they work in the shift (`unfinishedMergeSteps`, `GuardInput.unfinishedMergeCommands`);
    otherwise they name `git add`, `git commit --no-edit` and `aom question`.
- **Reports.** `aom design` / `aom investigate` send the outcome with `InvestigationData`. The runner commits leftovers,
  then checks the report: in the repository it must be a file inside the worktree (no symlink out), committed, and free of
  obvious secrets (`scanReportForSecrets`); the commit is attached. For the vault location the file is read from the
  agent's scratch or temp directory (or the worktree), scanned, and written into the project's vault folder with a vault
  commit; nothing is committed in the repository.

### Card branch already exists (worktree creation)

`ensureWorktree` never creates a card branch that exists: it asks `show-ref` for the local ref, prunes stale worktree
registrations, and uses `worktree add <path> <branch>`. If the branch appears between that check and `worktree add -b`
(the fetches in between take seconds, and a second runner or the owner's git can share the clone) the add falls back to
the branch that is there, so a shift is no longer rejected with `fatal: a branch named '...' already exists` (#72).

### Read-only roles and path scopes

A role without the `edit` tool that may not commit (reviewer, business analyst, custom read-only roles) gets a
read-only worktree in the sandbox: its worktree path is in `sandbox.filesystem.denyWrite`, while its scratch, temp and
home directories stay writable. A reviewer that needs a build or tests that write caches copies the worktree into its
scratch dir (`rsync -a ./ "$TMPDIR/review/"`) and runs it there; the reviewer instructions say so (role version 2).
The shared package caches stay writable, so a read-only shift can still restore, build and test in its copy.

The Edit/Write permission rules of such a role are **path-scoped** (runner 0.1.24): `Edit`, `Write` and `NotebookEdit` are
denied for the worktree only, and the role's scratch folder is allowed (`Edit(<scratch>/**)`, `Write(<scratch>/**)`). The
earlier bare `Edit`/`Write` deny also beat the scratch allow, so a reviewer could not write the file its
`aom review approve --risk-file` or a tester's `aom outcome steps --note-file` reads. (A role whose working folder is its
own scratch folder has no worktree deny.) The role smoke test checks this rule for every role on every runner start.

A read-only worktree used to make **every** shell command of such a role fail with
`bwrap: Can't create file <worktree>/.gitconfig: Read-only file system`. Real cause, reproduced with the
real Claude Code binary and bubblewrap (`apps/runner/test/claude-sandbox-real.test.ts`, which runs `claude -p` against a
fake local API with the settings the runner generates): Claude Code 2.1.296 and later mounts `/dev/null` over its
protected dotfile names in the working directory (`.gitconfig`, `.gitmodules`, `.bashrc`, `.bash_profile`, `.zshrc`,
`.zprofile`, `.profile`, `.ripgreprc`, `.vscode`, `.idea`), creating each missing one as a mount point first. With a
read-only working directory that creation fails, and every Bash command dies. The earlier 0.1.10 attempt (masking the data
dir entry by entry, `denyAround`) did not touch this and is kept only as a tighter mask. Fix
(`src/adapters/sandbox-placeholders.ts`): before a read-only shift the runner creates the missing names in the worktree
(empty), the sandbox then binds `/dev/null` over files that exist, and the runner removes exactly what it made when the
shift ends. If a future Claude Code protects more names, the real-sandbox test (skipped without `claude` and `bwrap`) is
the signal. The risk analysis of a review goes in a file in the scratch directory (`$TMPDIR/risk.md`) or inline with
`--risk-analysis "<text>"`; an unreadable `--risk-file` now says so.
Since 0.1.24 the stubs are removed at the end of a shift only when no other shift of this runner works in the same worktree
(another shift may be using them as mount points); they stay empty files, which every check above already ignores.
Hotfix #77: those stubs exist while the shift runs, so a report (`aom finalize`, `aom review`) used to be refused by the guard
(`readonly_role_modified_code` for `.bash_profile`, `.gitmodules`, `.profile`, ...). The guard, the leftovers autocommit, the
unreported-work note, the read-only rollback check, the worktree sweep and the finalize dirty check now ignore exactly the
sandbox stubs: untracked, empty files at the worktree root with one of the protected names (list exported from
`sandbox-placeholders.ts`; the empty directories are invisible to git). A non-empty file (a real `.gitmodules`) or a tracked
one that was modified still counts. The runner also removes such empty untracked stubs (its own and Claude Code's) when the
shift ends, before the guard, discard and autocommit run, and `autoCommit` excludes them from `git add` for every role.

Other writers' branches. The read-only rollback puts back only what its own shift changed: a ref change whose new value is a
commit of the read-only checkout, or a tag, runner ref, main, the working or the base branch, is restored and reported as
`readonly_ref_changed`; a branch checked out in another worktree of the clone, one the runner touched during the shift,
another card's branch, or any branch while another session ran on the clone (or since before a runner restart) is left as
it is and named in a card comment. The ref writes are compare-and-swap; a ref moved during the rollback is left. A
committing session that ran without the other-branch fence (no main-clone shield: switched off, bubblewrap older than 0.9,
WSL folders) has other cards' branches it moved, created or deleted put back at the end of the shift, with a card comment
naming the removed value (a violation when the new tip is the shift's own commit). Codex's own profile keeps only the
stable ref fence on Linux, shielded or not, and empty loose ref files are removed before the read-only snapshot and restore.

Hotfix #78 (merges failed at Finalize with "could not create the integration worktree ... could not lock config file
.git/config: File exists"): Claude Code's sandbox protects `<gitDir>/config` together with `config.lock`,
`config.worktree`, `config.worktree.lock` and `commondir` (strings of the claude 2.1.300 binary). bubblewrap creates a missing
protected name on the host as an empty read-only file, and the stub outlives the sandbox. With agents running on a
clone (demo-flow-5: 6 shifts, `.git/config.lock` 0 bytes, `r--r--r--`, created while they ran) every git command that
writes `.git/config` failed, among them the tracking set-up of `git worktree add -B <branch> <path> origin/<x>` of the
integration worktree. The sandbox deny on `config` and `hooks` stays (an agent must never write them). Fixes
(`src/git/config-lock.ts`):
- The runner no longer writes `.git/config` for its routine work: integration, card and sync worktrees use `--no-track`,
  and `git push -u` became a plain `git push origin <local>:<remote>` (completion, release-pr, branch creation, hygiene).
  `repo.create` keeps `push -u` (a new clone, no agent yet).
- `git()` recovers: a command that failed on `config.lock` / `config.worktree.lock` looks for a lock in the clone's common
  git dir that is certainly a sandbox stub (regular file, 0 bytes, no write permission), removes it and runs the command
  again. A real lock (non-empty, or writable, which every git creates) is never deleted.
- Each sandboxed shift holds its clone (`holdSandboxRepo`, ref-counted: many shifts share one `.git`); the stubs are removed
  when the last shift on the clone ends, so no `config.lock` stays on the host while no agent runs there.

Residual window: while an agent shift runs on a clone, the stub is there, so the owner's own `git config` / `git branch -u`
in that clone can fail with "could not lock config file"; the runner removes it before its own writes and at the end of
the last shift. After a runner crash a stub can survive: the owner can delete the 0-byte `.git/config.lock`, or the
runner's next config write removes it.

A role that may not commit (reviewer, scout, ...) is also rolled back after every shift, which stays as the safety net
and is still recorded as a guard violation: `git checkout -f <branch>`,
`git reset --hard <start sha>`, `git clean -fd` inside its worktree. Roles with `writableGlobs` (tester: the project's
E2E globs; writer: documentation; any custom role) may only change matching paths: the post-shift guard reports
`edited_outside_writable_globs` (or the tester/writer rules), and out-of-scope edits are discarded before the shift-end
autocommit.

### Repository hygiene (DevOps)

Once a day per workstation (the cadence is set on the Computers page, `AOM_HYGIENE_SCHEDULE` on the server turns the
schedule off) and on "Run hygiene now", the server sends the workstation a repository hygiene request listing the
project repositories: local path, remote and working branch (the active phase's, else the repository's). The runner does
not start a DevOps session for it: its own git code, a fixed routine with its own approval ("Tidy the code folders every
day" on Approvals on this computer), runs as your user with your git credentials, and for each repository:

- fetches `origin`, lists the branches (agent branches under the project's prefix, `guildwise/...` or the legacy `aom/...`, left out);
- **working branch not confirmed** (`project_repos.working_branch` is empty): does nothing else. It does not commit,
  pull or push. The uncommitted files and the branches are reported, and the server asks you on the desk which branch is
  the working branch (the answer is stored on the repository and in the ledger, so it is not asked again);
- **uncommitted edits in your own checkout** (on the working branch or any other branch): stored as a **stash
  entry** (`saved work <ISO date>: N file(s) not committed`, visible in `git stash list`; the same content is never
  saved twice in a row). It is never pushed and no branch is made: the repository gets no trace of the product. The
  entry is built from throwaway indexes (`git commit-tree`, then `git stash store`): a commit W with parents HEAD and
  the index commit I, plus a third parent for untracked files, so `git stash show/apply` work. Your files, your index
  and your branch are untouched and nothing reaches the working branch. Files that look like secrets (`.env*`, `*.pem`, `*.key`, `id_rsa`, names containing
  key, secret, token, password or credential, unless they are source or notes) are skipped and named in a desk notice
  (`saved_work`) that tells you where your work is;
- **a repository with a running card shift** (a worktree of the clone belongs to a running shift) is skipped and
  reported as "deferred": hygiene moves refs in the `.git` the shift shares, so it waits for the next run. The
  post-shift guard additionally ignores housekeeping refs (`conflict/*`, `guildwise/integration/*`, the legacy `aom-integration/*`, and the `guildwise/saved-work/*` of older runners)
  and branches whose new commits are all on a remote-tracking ref or were there at shift start (a pull); a commit on
  another branch that is on no remote ref is still `commits_on_other_branch`;
- **a working branch the remote rewrote** (force-push; an earlier value of `origin/<branch>`, read from its reflog,
  was dropped and the local branch is at, behind or on top of it): the local branch follows the remote, it is never
  merged and never pushed. Checked out: `git reset --keep origin/<branch>` (your uncommitted edits stay; if they are in
  the way the realignment waits). Not checked out: `git branch -f`. Local commits that were never on the remote are first
  kept in a stash entry (`saved work <date>: N local commit(s) of <branch> ...`, W's first parent is the old tip, so
  `git branch <name> stash@{n}^1` recovers them; no branch, nothing pushed) and listed in a desk notice. **Older
  runners' `guildwise/saved-work/*` branches** are migrated by every hygiene run: each local one is stored as a stash and
  deleted, each one on origin is fetched, kept the same way and deleted from origin (`git push origin --delete`); only
  that exact prefix is touched. A rewrite is not a conflict: no conflict
  branch, no DevOps request, and DevOps conflict resolution never pushes the working branch;
- **on the working branch**: pulls (fast-forward; with unsaved edits in the way it waits instead of rebasing over them;
  a clean tree falls back to a rebase that is aborted on conflict), and pushes what is unpushed;
- **on another branch**: leaves the working tree alone, moves the working branch forward from `origin` and pushes it
  when it is only ahead;
- deletes local `guildwise/...` (or legacy `aom/...`) branches of finished cards that are merged into the working branch and not checked out in a
  worktree, and runs `git worktree prune`;
- **removes the branches of finished cards** (`devops/branch-cleanup.ts`; the project setting "Remove finished card
  branches", default on, empties the list the server sends). For each done or cancelled card (a reopened card is not in
  the list) whose branch starts with `guildwise/`, `guildwise/integration/`, the legacy `aom/` or `aom-integration/`, or the project's prefix, and is not the working or
  main branch: a pull request that is still open keeps it; otherwise it goes when (a) every tip (local and origin) is
  contained in the working branch, (b) every commit's patch is already in the working branch or main (`git cherry`, so
  rebased and cherry-picked work counts), or (c) the card's pull request was merged (the runner asks its
  forge adapter through rpc `hygiene.change_state`; unknown state falls back to (a) and (b)). A declined pull request
  does not release a branch by itself: only (a) or (b) can, otherwise the branch holds the only copy of the work and is
  kept (note "kept: pull request declined, has unmerged commits"). Deleted, in this order:
  the card's worktree (`git worktree remove`, no force: edits or a running shift keep the branch), the branch on origin
  (`git push --delete` with a lease on the fetched SHA, so work pushed since the fetch survives), the local branch.
  Without a fetched origin nothing is removed. The result lists `cleaned[]` (card, branch, reason, where); the server
  logs a line on each card and posts one `branch_cleanup` notice per run.

It never force-pushes, resets or discards anything. What it cannot resolve (a conflict, a branch that is not there, an
authentication failure, a missing clone) is reported and becomes a signal in the
BA's daily report; it closes when a later run finds the repository in order. The commands that changed something are
logged in the request's record (`devops_done`). The DevOps agent may `git push` from its own shell (owner decision: it is the workstation-management agent);
the pushes of the tidy-up are the runner's, not the model's.

#### Builders may rebase in their own worktree

A builder (and only a builder) may run `git rebase`, plus the `git checkout` / `git switch` that a rebase needs, inside its
own card worktree, to reconcile its branch with the working branch (for example when the runner's pre-test rebase
conflicted and the card is in Rework). The worktree is the only repository the builder can write to (the sandbox and the
`Edit` rules keep everything else read-only), so this can only move its own branch. `git push` and `git reset --hard` stay
denied for every role; all other roles keep denying `rebase`, `checkout` and `switch`. The built-in builder role is version 2
for this change.

### How finished work lands (protected branches)

The completion action `merge` is the project default (`projects.default_completion`, `merge` or `pr`; a card's own
action wins, and a card created without one takes the project's). Before a merge the runner asks the code host whether
the working branch is protected (`gh api repos/{owner}/{repo}/branches/<branch>/protection`; success means protected,
"Branch not protected" means open, anything else is unknown) and treats a rejected push (GH006, "protected branch hook
declined", GH013 and the like) the same way: the card branch is pushed and a pull request is opened instead
(`FinalizeResult.protectedBranch`, `action: pr`). The server records `pr` on the card and switches the project default
to `pr` with a note on the card. Nothing is forced. Hosts other than GitHub are covered by the rejected-push path only.

**When a card branch reaches origin.** Only when the completion action needs it: `pr` (the pull request needs the
branch) and the protected-branch fallback above (a pull request); a pull request branch goes out as `<prefix>/<ticket>`, never under the `guildwise/` (or legacy `aom/`) card name. (The retired `push_branch` action is refused.) With `merge` the runner merges the
card branch into the working branch in a local integration worktree and pushes only the working branch; the card branch
never leaves the workstation. The architect's `aom git push` is refused for every card (with the reason): its design commits stay in the
worktree until finalize, and are pushed only if the card ends in a pull request. Hygiene removes
a card branch once the card is finished and the work is elsewhere (see "Repository hygiene"). If a reopened card's branch
was removed, the next shift recreates it: `ensureWorktree` in `reuse` mode takes `origin/<branch>` when it still exists,
else cuts the branch from the working branch.

### Run a branch (supervised services)

(`docs/design/run-and-integration-tests.md`, phases 1 and 2). Someone presses **Run this branch** (card page) or
**Run branch...** (the project's board); the server sends `run.start` and files a DevOps request of kind `run`. The runner
and the DevOps engineer split the work:

- **The runner prepares and supervises.** `run.start` creates one detached worktree per repository at
  `worktrees/<KEY>-<project>/run-<env>/<repo>` (the local branch head, else `origin/<branch>`; `git worktree add --detach`, **no
  branch is created**, nothing is written into the repository). It answers the command with `ok:false` and the reason when the
  cap (`maxRunEnvironments`) is reached, there is no clone or the branch does not exist.
- **Build guides.** The runner finds the guides itself and passes their text in the brief, nearest first and
  without duplicates, each with its absolute path: the `BUILD.md` of the repository's project folder and root (as before), then
  every `BUILD.md` in the **folders above the clone**, up to and including the `repoRoots` entry that holds it (the organization
  source folder sits inside one), case-insensitively, never the home directory or anything above it, and nothing for a clone that
  is not under a repo root. A guide that sits above several clones is listed once, with the repositories it applies to. Only when
  no `BUILD.md` exists anywhere are README files (`README.md`, `README`, `.txt`, `.rst`) used as a fallback. The project's **Build
  guide** setting (absolute paths on this workstation, Environments > Your app; sent as `buildGuides` in `run.start`)
  **replaces all discovery**, the repository's own `BUILD.md` included; the runner reads those files, they are never stored on
  the server. Guides outside the run worktrees are passed as text, and the brief carries the pairs *user's checkout => run
  worktree* (`pathMap`) with the instruction to map paths in a guide accordingly. The plan fingerprint (the runner's `buildHash`)
  covers the repository guides and every parent or configured guide (path and content hash; a README fallback is not part of
  it, and with no guide above the repositories the value is the same as before). A new parent guide, or a changed one, makes
  the plan stale. **Submodules:** a new run worktree fills its submodules through the shared resolver of card worktrees (the
  registered local clone first, else the submodule's own url with that host's credentials; nothing written to the clone's
  `.git/config`), then runs `git submodule update --init --recursive` inside each filled submodule that has submodules of
  its own; a failure does not stop the start, the runner logs it (credentials redacted) and `aom run info` shows
  "WARNING: the submodules could not be initialised: ...".
- **The DevOps engineer works out how.** Its brief carries the guides above, the project's run instructions and the declared
  services, and the rules of the role: follow the guide first and literally, check the environment's own configuration
  (`appsettings.{Environment}.json`, `launchSettings.json`, `.env.development`) before it calls a dependency missing, start
  services in the environment the guide implies (`ASPNETCORE_ENVIRONMENT=Development`), count a host on the private network as
  available, and when it is still blocked **ask the owner** with `aom devops-approval --action "Question: ..." --reason
  "<options>"` instead of failing. The request then waits (`needs_approval`) and the environment shows as **waiting for you**
  in the app until the owner answers on the desk; `aom run fail` is for when asking cannot help, and its reason is what the
  failed environment shows. It calls `aom run step|service`
  (above). The runner runs them: **it** spawns each service, never the Claude session, so a service outlives the shift. The
  command is an argument list (no shell). `${port}`, `${<port name>}`, `${<service>.port}` and `${<service>.<port name>}` are
  substituted in arguments, `--env` values and health URLs. `--env` values must pass the toolchain credential filter
  (`checkEnvVar`: no TOKEN/KEY/SECRET names or secret-looking values); secrets go in `--env-file`, an absolute path outside the
  worktrees and the data folder, of which only the path is kept. Values from env files are replaced by `***` in `aom run logs`
  and in streamed logs. A service declared in the project settings cannot be contradicted (command, folder, ports, health,
  `after`). Docker commands (`docker`, `docker compose`, `podman`) are refused unless the project allows them.
- **Services.** Each runs in its own process group (Node `detached`, i.e. `setsid`), stdout and stderr go to
  `runs/<env>/<service>.log` (copy-truncate rotation at 20 MB, one older file `.log.1`), state to `runs/<env>/state.json`
  (pid and process start time). Ports: the default is used when it is free (a real bind test) and not held by another
  environment, otherwise one is allocated from `runPortRange` and written to the port's environment variable. The free check binds
  `127.0.0.1`, `0.0.0.0`, `::1` and `::` (IPv4 and IPv6). When a saved plan is replayed, every port of the plan is
  **reserved before the setup steps run**, so two environments that start together cannot take the same port. Each
  service (and each setup step) gets the standard variables: `PORT` (the service's own first port), `WEB_PORT`,
  `API_PORT`, `<SERVICE>_PORT` and `<SERVICE>_<PORTNAME>_PORT`; services also get `BASE_URL` and `API_URL`, and a tester's
  shell gets `BASE_URL` (the web app) and `API_URL` (the server) of its own environment. A key the plan's `env` sets itself
  wins over a standard variable; a port's own `envVar` always wins. `${WEB_PORT}`, `${API_URL}` and the like also work in
  commands, `env` values and health URLs. Loopback URLs in `env` values and http health checks that name a port which moved
  (`http://127.0.0.1:4600`) are rewritten to the allocated port; commands are never rewritten. A service that fails with
  "address already in use" on a port that can move is started again on another port (twice at most).
  **The queue.** A port that cannot move (no variable, or the start command hard-codes it) and is held by another
  environment, by an environment that could not stop, or by a process outside every environment puts the new environment in
  the state `queued`: "waiting for the environment of GWP-77 to stop" (or "manual (branch)"). It starts by itself when the
  holder's teardown and port check finished (`finish` and `portsFreed` wake the queue), oldest first. A queued environment never
  stops or signals the holder; it only reads port state. A holder outside every environment (or one that could not stop)
  that does not free within `queueExternalMs` (10 minutes) fails the replay like any other replay failure. The DevOps path
  (`aom run service`, no plan yet) does not queue: it fails with a message naming the holder. `after` is honoured (the dependency must be healthy).
  Health: `http` (2xx, or 2xx and 3xx), `tcp`, `log` (regex), `none` (alive after a grace period), re-checked every 10 s once
  healthy (three failures: unhealthy). A service that was healthy and exits after `aom run ready` is restarted three times
  (1, 5 and 15 s); the fourth exit fails the environment. Stop: `--stop-cmd`, then SIGTERM to the group, SIGKILL after 10 s.
- **Waiting.** `aom run step` and `aom run service` answer after at most about 100 seconds ("still running", exit code 3) so a
  long build never trips Claude's Bash time limit; the work goes on in the runner.
- **`aom run ready`** checks every wanted service is healthy, sends `run.plan.saved` (the steps that worked, the services, the
  notes and a hash of `BUILD.md`) and moves the environment to `healthy`. The server records the plan (`run_plans`) together
  with the two halves of its fingerprint (the `BUILD.md` hash from the runner, a hash of the run instructions and structured
  fields from the server). The runner keeps the plan on the environment (it is what Restart starts again). `aom run fail`
  ends the environment as `failed`.
- **Plan replay (phase 2, `runs:2`).** When a plan for the project on this workstation is `active` and both halves of its
  fingerprint match (or, with no plan of its own, an active **project-wide** plan that the owner saved or confirmed from a
  scan: `workstationId` null, `source` `owner|scan`, sent with `replay.buildHash: null`, which means "do not compare with
  `BUILD.md`"; an owner plan never goes stale by itself, a failed start only flags it and files the DevOps repair, whose fix
  is a plan of this workstation; "Test these steps" replays an unsaved plan the same way, a failure ends the environment
  instead of filing a request), the server sends `run.start` with the plan (`replay`) and files **no DevOps request**: the runner prepares
  the worktrees, compares the plan's `BUILD.md` hash with the one it computes from the run worktrees, then replays the plan
  with no model call. Setup steps run in order and honour `when`: `always` (default), `first` (only in a fresh worktree) and
  `changed:<glob>` (in a fresh worktree, and after Update & restart when a changed file matches; the glob is matched against
  paths relative to the repository root, dotfiles included). Services start in `after` order (only the wanted ones and what they
  need), each until healthy, within its `startTimeoutSec`. The runner re-validates every step: `cwd` inside the worktree, env
  files outside every worktree and the data dir, the credential filter on `env`, Docker only with the project opt-in. **Any
  failure** (a step, a service, a vanished repository, a runner restart in between) stops what the replay started, empties the
  environment, forgets the request id and sends `run.replay.failed` (acknowledged: persisted and resent) with the reason and the
  last 40 log lines (secrets redacted). The server then files a DevOps `run` request whose brief carries the failure and the
  current plan; the engineer repairs it with `aom run` and `aom run ready` saves a new plan version. The first `aom run` call
  from that request adopts the environment. A `BUILD.md` that differs from the plan's hash is the same path with `stale: true`:
  the server marks the plan `stale` (`RunPlanMarkedStale`); a change to the run instructions or the declared services marks it
  stale as soon as it is saved. Plans saved before phase 2 have no hashes and are not replayed.
- **Scan with DevOps (`setup-scan:1`).** The server files a DevOps request of kind `run_scan` (design:
  `docs/design/deploy-run-ux-design.md` section 5); the shift's `devops.scan` carries the project's repositories, the run
  instructions and the current plan, and the supervisor fills each repository's `clonePath` (the user's checkout, passed as
  `--add-dir` so the DevOps settings deny editing it). The guard (`devops/guard.ts`, `readOnlyScan`) refuses every command that
  starts, builds, installs, connects (ssh, curl) or writes (redirects outside the scratch directory, `rm`, `git` verbs that
  change anything, `docker` verbs other than the read-only ones); it is defence in depth on top of the brief. The shift ends
  with **`aom setup propose --area run --file <json>`** (IPC `setup.propose`, forwarded to the server): the file is a
  `SetupProposal` (`packages/shared/src/setup/proposal.ts`: the proposed `run` plan, `items` with `found|guessed|unknown`,
  evidence and JSON pointers, `questions`, `secretsNeeded`, `notes`); the server validates it (schema, pointers, run plan,
  repository ids) and answers with the error so the engineer can fix and resubmit in the same shift. The proposal is data:
  nothing it names runs or is saved until the user confirms it in the app.
  **The scan's shell is an allowlist** (final review; `scanSandboxBlock`): the whole real home, `/run/WSL`, `/run/user/<uid>`,
  `/mnt/*/Users` and the Docker sockets are unreadable (so `~/.config`, browser profiles, shell history and
  every other project are gone without being listed), and only the scratch folder, the `aom` shim, the toolchain and each clone
  are opened again, read-only. Secret files (`.env*`, `*.env`, `*.pem`, `*.key`, `id_*`, `.npmrc`, `.pypirc`, `.netrc`, ...) are
  masked by path wherever the walk finds them, `build/` and `dist/` included (a clone over 400,000 entries is not opened at all;
  a dependency folder over 60,000 entries is hidden). `.git` is opened without its `config` (remote URLs may carry tokens, so
  `git remote -v` prints nothing during a scan). Links in a clone's top level are not opened (bubblewrap would bind their target).
  A scan passes no `--add-dir` (Claude Code would open the whole clone to the sandbox and undo the masks), and gets no
  `SSH_AUTH_SOCK`, `DOCKER_HOST` or `XDG_RUNTIME_DIR` and the agent's private `HOME`. Claude Code itself runs outside this
  sandbox (only its Bash commands run in it), so it needs no part of the home; `scan-sandbox-real.test.ts` runs the real
  `claude` binary and bubblewrap against a fake API to prove a normal file reads, bash runs and the secrets do not.
- **Service sandbox (D10, phase 2).** Steps and services run under the runner's own bubblewrap profile
  (`apps/runner/src/runs/sandbox.ts`), not the DevOps session's: `--ro-bind / /` (read-only), `--unshare-pid`, `--cap-drop ALL`,
  the **host network** (no `--unshare-net`: a dev server must listen where a browser can reach it), and the same unreadable
  set agents get (`HOME_SECRETS` in the real home and the runner data dir, masked with an empty tmpfs; the worktrees and caches
  are bound back inside it). Unix sockets are not filtered by bubblewrap, so the system and session buses, `/run/systemd`,
  `/run/user/<uid>` (the user's systemd manager: `systemd-run --user` would start a unit outside the sandbox) and the Docker
  socket are masked too. **DNS:** on systemd-resolved hosts `/etc/resolv.conf` links into `/run/systemd/resolve/`, which the
  mask would leave dangling (every lookup fails). So when the file resolves to a regular file under a masked system path,
  exactly that file (for example `stub-resolv.conf`) is bound back **read-only** after the masks; never the `resolve/`
  folder (it holds resolved's sockets) and never `private`, `journal` or `notify`. The stub `127.0.0.53` is reachable because
  steps and services use the host network. A plain `/etc/resolv.conf` needs nothing. When the config is missing or dangling
  the runner logs one warning per message (`run sandbox: DNS unavailable, ...`) and binds nothing. Runs with `network: none`
  (the handoff checks) stay offline: no bind, no warning. Only this sandbox is affected: agent shells go through the egress
  proxy and the reviewer sandbox is offline. Writable: the run worktrees, the shared caches (`<data dir>/cache`, with the same cache variables
  agents get) and a private `/tmp` (`/tmp/aom-run-<env>`, removed when the environment stops) in which `HOME` lives
  (`/tmp/home`). **.NET user secrets:** `~/.microsoft/usersecrets` of the real home is bound **read-only** at
  `/tmp/home/.microsoft/usersecrets` (the services' `HOME`), because `dotnet run` in Development reads its secrets there; only
  run steps and services get it, an agent's shell never does, and nothing else of the home is opened. The environment is scrubbed of credentials (names like TOKEN/SECRET/KEY, `SSH_AUTH_SOCK`, the bus variables,
  `AOM_*`, `CLAUDE*`, `ANTHROPIC*`); env-file values are injected on top. There is **no `--die-with-parent` and no
  `--new-session`**: a service is detached (its own process group) and outlives the runner and the shift. The sandbox follows
  `runtimes["claude-code"].sandbox`: `required` (default) refuses to start a step or service when bubblewrap cannot run;
  `best_effort` with `allowUnsandboxed` runs unsandboxed; `off` runs unsandboxed. A service that runs outside the sandbox is
  flagged in the environment panel (`No sandbox`). **Docker** (`docker`, `docker compose`, `podman`, or a service declared
  `docker`) needs the project's "Branch code may use Docker" opt-in, runs **outside the sandbox** as the runner's user and is
  flagged `Docker: outside the sandbox`. Env files are read by the runner and injected into the process environment; the
  values never leave the runner and are replaced by `***` in logs. A plan's `stopCmd` runs in the same sandbox.
- **Restart, Update & restart.** `run.restart` stops the services (reverse order), optionally fast-forwards every run worktree
  to the head of its branch (`git checkout --detach <head>`; refused with the reason when the branch was rewritten, i.e. the
  old commit is not an ancestor, and then nothing is changed), and replays the environment's plan in the same worktrees, so
  incremental build outputs survive. Setup steps `first` are skipped, `changed:<glob>` steps run only when Update changed a
  matching file, `always` steps run. The expiry restarts from now. If the replay fails the usual fallback to the DevOps engineer
  applies. The same command **revives** a stopped manual environment: a manual environment that has a plan keeps its run
  worktrees for 24 hours after a stop (a test environment, a failed one, or one without a plan removes them at once); the
  server allows Restart on it for that long, within the cap and when the same branch is not running again.
- **Run worktree sweep.** `worktrees.sweep` (and the start-up sweep) also looks at `run-<env>` folders. The runner asks the
  server (`worktrees.query`) which are live: an environment that runs, or a stopped manual one with a plan stopped less than
  24 hours ago. Anything else (older, failed, a test environment, unknown to the server) is removed worktree by worktree; a
  worktree with uncommitted changes is **reported (`dirty`) and not deleted**, and the folder stays. With no answer from the
  server nothing is removed, and the runner never touches the folders of its own live or kept environments.
- **Reports.** `run.status` on every change (debounced, and immediately before an `aom run` call answers; also for every
  known environment after each `welcome`, so a missed final state is resent); `run.log` only while a browser follows
  (`run.follow`), first the last 500 lines, then new ones every half second. Neither is acknowledged.
- **Restart of the runner.** Services are *not* stopped when the runner stops (a self-update, a restart): on start the runner
  re-adopts every service whose pid and start time still match and goes on supervising it. An environment whose services are
  gone ends as `runner_restarted`; one that was in the middle of a replay is handed to the DevOps engineer. systemd's default
  `KillMode=control-group` would kill the services with the runner, so each service is started with
  `systemd-run --user --scope --unit=aom-run-<env>-<service>-<n>`: the scope is a unit of its own under the user manager, outside
  the runner service's cgroup, and systemd-run enters it by itself (the pid stays that of the command, so the pid and start
  time re-adoption works unchanged; for a sandboxed service the user-bus variables are passed to systemd-run only and removed
  with `env -u` before bubblewrap). It is used when `systemd-run --user --scope true` works (a systemd user session with
  `XDG_RUNTIME_DIR`: the installer's lingering gives that); without it (no systemd, a container, macOS) services start as
  plain detached processes as before, and then `KillMode=process` on the unit is the only way to keep them across a restart.
  `AOM_RUN_NO_SCOPE=1` turns the scope off. `systemctl --user list-units 'aom-run-*'` lists the scopes. Restarting
  environments automatically after a reboot or a crash comes in phase 3.
- **Time limit.** The server stops manual environments at their expiry (8 hours by default, **Extend** adds the project's TTL);
  the runner also stops one itself ten minutes after its expiry if the server could not.
- **Residual risk.** A sandboxed service shares the host network, so it can reach anything the machine can (internal hosts,
  databases on localhost); only Docker steps (opt-in) and a runner with the sandbox off run with the user's full rights. The
  tester access (forwarders and `aom-env`, D6) is described under "Integration tests by the tester" below.
- Not available on native Windows (the hello does not announce `runs:1`, `runs:2` or `runs:3` there).

### Integration tests by the tester

The project setting (Environments > Test copies > Tests and settings: `off`, `local`, `remote`) decides whether the `test` stage of workflow `code` v4 runs. With `local`, the server provisions a test environment per card and the tester works against it. Details of the design are in `docs/design/run-and-integration-tests.md` (sections 4 and 7, P3).

- **Provisioning.** A card queued at an `environment: 'project'` stage waits until an environment for it is `healthy` on its workstation. The server sends `run.start` with `purpose: 'test'` and `rebaseCard {repoId, cardWorktreePath, baseBranch}`: the runner first rebases the card branch onto its base branch in the card worktree (the stage's `rebaseBefore`, so the tester's own rebase finds nothing to do; a conflict fails the start and sends the card to Rework with the files, `run.status.rebaseConflictFiles`), then cuts the detached run worktrees from the rebased commit and replays the saved run plan (or the DevOps engineer works it out, as for a manual start). The environment lives until the tester's verdict (`run.stop` with `reason: verdict`), or `keepOnFailureMin` after a failed card, or four hours at most.
- **Forwarders (D6).** Each Bash call of a sandboxed agent has its own network namespace, so `localhost:<port>` there is empty. For a tester shift with an environment the runner listens on one Unix socket per environment port in the agent's private tmp dir (`<tmp>/env/<port>.sock`), connects each connection to `127.0.0.1:<that port>` and nothing else, and refuses it as soon as the environment stops. `AOM_ENV_FORWARDS=<port>=<socket>,...` and `AOM_ENV_ID` are set in the agent's environment. The wrapper `bin/aom-env [--timeout <minutes>] -- <command>` (written next to the `aom` shim, needs `socat` and `timeout`, which the sandbox prerequisites already include) starts a `socat TCP-LISTEN:<port>,bind=127.0.0.1,fork UNIX-CONNECT:<socket>` per forward inside the command's namespace, waits until they listen and runs the command, which finds `http://localhost:<port>` exactly as on the host (same port numbers: cookies, CORS and hard-coded URLs keep working). `--timeout` kills the command's whole process group (exit status 124) so a hanging suite cannot keep the shift busy. Ports 3128 and 1080 (the sandbox proxy bridges) are never forwarded. The tester role already has `allowAllUnixSockets` (browsers) and `allowLocalBinding` (on macOS see "macOS: local binding (loopback) per role"). **Spike (a), 2026-10-14:** a real bubblewrap call with `--unshare-net` (the flags the Claude sandbox uses), `socat` bridging a host Unix socket to a host HTTP server, `curl` and Playwright Chromium to `http://localhost:<port>` inside it: both reach the app. Not available on macOS (Seatbelt has no network namespace; the environment stage is refused there with a message, phase 4).
- **Commands for the tester** (all answered by the runner, over the IPC): `aom env info` (the environment, its ports and URLs, the suites), `aom env logs <service> [--lines N]`, `aom env restart` (same commit; needs a plan), `aom env suites` and `aom env suites propose --name ... --cmd "..."` (answered by the server: the suites the owner confirmed, and unconfirmed suggestions), and `aom test suite --name <suite> --status passed|failed|timeout|skipped [--junit <glob>] [--log <file>]`. The runner reads the JUnit report (relative to the worktree, scratch or temp folder only; a report with failing cases cannot be recorded as passed), attaches the log or report to the card as an attachment (redacted: values of the environment's env files become `***`) and sends `test.suite` to the server, which records `TestSuiteReported`. The server turns a pass after an earlier failure of the same suite in the same shift into `flaky` and counts attempts. `aom test pass` is refused while a confirmed suite of the project has no passing (passed, flaky, skipped) result in the shift. A tester may attach to its own card only suite logs (`source: test suite`).
- **Local test services (GWP-41).** A project's Owner declares loopback test services (name, host, port) in Project settings; the server stores the list with the project and sends it with the `shift.start` of a card shift whose agent is a builder, reviewer or tester (never DevOps, and no other shift kind carries it). The runner never hard-codes a host or port. `sandbox/test-services.ts` decides which declared services the shift gets: the host must be `127.0.0.1`, `::1` or `localhost`, the port 1 to 65535. A service is refused, and nothing is opened for it, when the role has no shell, the runtime has no per-port opening (neither `claude-code` nor a harness runtime behind the runner's egress proxy), the platform is not Linux or the sandbox is not enforced (macOS Seatbelt has no per-port loopback rule), on Claude Code only, Claude Code is older than 2.1.229 (the first version with port-qualified IP entries) or unknown, the port is the runner's own local HTTP port or a run environment's port, the port is already forwarded to the tester's environment, or the port is 3128 or 1080. The runner never falls back to a wider opening. Each allowed service becomes one exact `host:port` entry (`127.0.0.1:5433`, `[::1]:6379`) in the shift's `sandbox.network.allowedDomains`, which Claude Code's own proxy enforces; there is never a bare `127.0.0.1` or `localhost` entry. With no declared services the generated settings are byte-identical to before. Database drivers ignore proxy variables, so `bin/aom-env` also starts, for each allowed service in `AOM_TEST_SERVICES` (`127.0.0.1:5433,[::1]:6379`), a `socat TCP-LISTEN:<port>,bind=<loopback>,fork PROXY:<proxy>:<host>:<port>` inside the command's namespace that tunnels through the sandbox proxy in `HTTPS_PROXY` with its per-session credential (the way `GIT_SSH_COMMAND` does); the credential is never printed, and without a usable proxy nothing is listened on. The agent runs `aom-env --timeout 20 -- <command>` (for example the `apps/server` suite) and the service is at `127.0.0.1:<port>` as on the host. The shift's instructions have a "Local test services" section naming the reachable pairs, and the reasons for the refused ones; a refused service also adds a progress line. The change applies from the next shift that starts. The runner records the latest decision per project in `status.json` (`testServices`) and `aom-runner doctor` lists it (`ok test service: GWP postgres-test 127.0.0.1:5433 ...`, `warn ... not opened: <reason>`). The harness runtimes whose shell reaches the network only through the runner's egress proxy (Gemini CLI, opencode, and Codex in the harness box; `RuntimeAdapter.usesEgressProxy`) get the same decision, without the Claude Code version gate: each allowed service becomes one exact entry in the egress proxy's `testServices` option (`HarnessLaunch.testServices`), which is kept apart from `privateEndpoints` and is never read by the private-endpoint or org credential checks. The proxy lets a CONNECT or plain `http` request through only when host and port both exactly match an entry (`[::1]` and `::1` are the same host), connects straight to that loopback address, and refuses any other port, loopback address or private address as before (logged through the same `denied()`/`onDeny` path). Entries that are not a loopback test-service host with a valid port are dropped when the proxy starts. `aom-env` tunnels through the box bridge on `127.0.0.1:3128` (`HTTPS_PROXY`), so no shim changes. Only a builder, reviewer or tester card shift passes the list to the proxy, never a chat. Codex with its native sandbox (macOS, or `sandbox: native`) has no egress proxy and still gets no opening. Known limitation: the whole harness box shares one network namespace, so when two commands run through `aom-env` at the same time the second one reuses the first one's listener and loses it when the first ends; run it again. Credentials stay in the project's test configuration, not in the setting. A builder's handoff unit runs reach the same declared services through the runner's own forwarders, see "Handoff checks", "Test services in unit runs (GWP-248)". A Postgres test service needs at least 512 MB of shared memory; see "Local test services".
- **Tester shifts and the E2E suite (GWP-102).** A plain command never used an opened port: each Bash call has its own network namespace and `NO_PROXY` covers `127.0.0.1`, so only `aom-env` bridged it. A tester card shift with at least one allowed service now gets `BASH_ENV=<bin>/aom-bridges.sh` (and `SHLVL=1`: `bash -c` with a socket for stdin and `SHLVL` below 2 reads `~/.bashrc` instead of `BASH_ENV`). The sourced file holds the same bridge as `aom-env` (`shims.ts` `TEST_SERVICE_BRIDGE`): silent, once per shell, it skips a port that already listens, detaches each `socat` from the caller's output and ties it to the shell with `setpriv --pdeathsig KILL`, and installs no trap. So `curl`, `psql`, Node and Playwright reach the declared ports in any Bash call; the proxy still lets through only the exact `host:port` entries, so editing `AOM_TEST_SERVICES` opens nothing. Builders and reviewers keep `aom-env`. Every tester card shift also gets a per-shift scratch under its TMPDIR (in the write allow-list, swept at shift end): `AOM_E2E_DIR=<tmp>/e2e`, `PLAYWRIGHT_HTML_OUTPUT_DIR=<tmp>/e2e/playwright-report` and `AOM_AGENT_TMP_ROOT=<tmp>/e2e/agent-tmp`. A runner started inside the shift (the suite's mock runner) puts its agents' tmp dirs and run environments' tmp under `AOM_AGENT_TMP_ROOT` instead of `/tmp`, which is read-only in the sandbox (`agentTmpRoot()`; unset, production paths stay `/tmp/aom-*`). At shift start the runner connects to each allowed service (1 s); one that does not answer adds a progress line and a note line naming it and `Project settings > Local test services`, and the doctor shows `opened but not answering`. Refused lines name the setting too, and the tester note says every other local port is closed and only the Owner opens one. Docker is not available in any tester sandbox: specs that run docker are run through DevOps (`aom devops`).
- **The browser for tester shifts (shared Playwright cache).** A repository with an E2E suite (a `playwright.config.*` or `@playwright/test` in a `package.json`) gets a `Playwright (E2E)` stack in the Development environment check with one tool, `Playwright Chromium`, which counts toward Ready like any tool. The check reads the Playwright version the lockfile pins (`pnpm-lock.yaml`, `package-lock.json`, `yarn.lock` or `bun.lock`; the exact `x.y.z`, the highest when there are several, never a range and never "latest"), maps it to the Chromium revision that release uses (`PLAYWRIGHT_CHROMIUM` in `toolchain/pins.ts`, for example Playwright 1.65 to revision 1254, Chrome 158.0.8127.18) and downloads that revision's Chrome Headless Shell (the browser a headless Playwright launch uses) through the same checksum-verified installer as `aom toolchain ensure`. Neither Playwright nor Chrome for Testing publishes a checksum, so the sha256 of each file is pinned in `pins.ts` (read from `cdn.playwright.dev` and `storage.googleapis.com/chrome-for-testing-public`; both digests must agree). An entry is added only with a verified digest, never with a placeholder (a unit test refuses an empty or non-hex sha256). **Pinned platforms:** Chrome 158.0.8127.18 is pinned (2026-12-05, both hosts agreed, owner-approved) for linux-x64, linux-arm64, darwin-x64 and darwin-arm64; any other platform (for example Windows) reports the item as `skipped` (not managed, advisory), nothing is downloaded and testers still need the browser from elsewhere. `playwright install` is never run: it verifies nothing. A mismatch fails the step with `checksum mismatch: refused` and installs nothing. The browser goes into one folder shared by every agent of the workstation account, `~/.local/share/guildwise/toolchains/playwright-browsers/chromium_headless_shell-<revision>` (an `INSTALLATION_COMPLETE` file is written with the content, so a revision is installed once; Check again with the same pin downloads nothing, a new pin installs the new revision and the old one is no longer used). Nothing is written into an agent's `~/.cache/ms-playwright`. A Playwright version this runner has no digest for (a newer release than the runner knows) fails the item: update the runner, or keep `@playwright/test` at a version it knows. A repository without a lockfile pin fails it only on a pinned platform (commit the lockfile); on a platform without a pinned file the item is `skipped` and advisory whether or not there is a lockfile, because the platform is decided before the version. A tester role in an organisation whose project has no E2E suite installs the runner's own Playwright revision too, but only as an advisory item: it never changes Ready. `PLAYWRIGHT_BROWSERS_PATH` is set to the cache only when the cache exists, which means only on a pinned platform after Check again has installed the browser (on an unpinned platform it is never set and a tester asks DevOps for the browser); it is set in tester shifts (only when the sandbox can read it; the `guildwise` toolchain entry also counts when only the cache exists), in the recipe and deps tool boxes and in run environments; the folder is read-only to agents and to the deps box. The tester note tells the tester not to run `playwright install`. **Missing system libraries:** after the install the check runs `ldd` on the browser in the recipe box. If libraries are missing it adds one item, `Chromium system libraries` (`needs_access`), listing them with the exact command for this machine (for example `sudo apt-get install -y libnss3 libasound2t64`; the `t64` names on Ubuntu 24.04+ and Debian 13+), for the machine owner to run. Guildwise installs no system package. The item is advisory: the environment stays Ready, the shift is not marked failed, and the tester records the browser E2E as not run instead of asking DevOps. The runner entry point `installPlaywrightChromium()` (`toolchain/playwright.ts`) installs the runner's own revision through the same guarded path; `guildwise-runner setup` uses it for item 11 of the one screen ("The one screen of choices"), the opt-in pre-install on a new workstation, and runs the same missing-libraries check (`chromiumLibraryCheck` in `toolchain/ensure.ts`). The runner and this repository's `e2e/` suite both pin Playwright 1.65, so for this project a browser pre-installed at setup is the revision a later Check again looks for (a project pinning another version gets its own revision on Check again). The PDF renderer uses the same shared copy (its start-up repair is an `env.ensure` of this one tool, under the same lock and tool folder pin).
- **Deployed targets (phase 4).** With the project in `remote` mode `brief.environment` has `mode: 'remote'` and a `target` (the deploy target's URL, extra hosts, whether destructive suites may run, the names of its test accounts). Nothing is started. The runner first probes the target URL (any answer below 500 except 502 to 504 counts) and rejects the shift with `environment_not_ready` / `target_unreachable` when it does not answer; the server answers with a blocking desk item. The adapter is given `extraAllowedDomains` = the hostnames of the URL and the extra hosts, so the sandbox's `allowedDomains` is the package registries plus exactly those hosts (an entry without a port opens every port of that host; an entry with a port, such as `127.0.0.1:5433`, opens only that port, see "Local test services"). `AOM_TARGET_URL` and `AOM_TARGET_NAME` are set. **Test accounts** are `env.secret.set` commands (the value sealed in the browser with the runner's public key, as for the sudo password; the payload is emptied on the server when answered and expires after a day): the runner keeps ciphertext only, in `secrets/targets.json` (0600), registers the plain values with the redaction registry at start-up, and for a tester shift on that target writes the declared names to a 0600 dotenv file in the shift's private tmp dir, named by `AOM_ENV_SECRETS_FILE`. Values are also removed from the logs the runner attaches. A name with no value on the workstation is noted in the shift's progress. **Spike (b), 2026-10-14**, a filtering proxy standing in for the sandbox's, reached through a socat bridge inside a real `bwrap --unshare-net` call: `curl` and Chromium pages (Playwright launched with its defaults) reach an allowed host and a blocked host answers 403; Node's `fetch` does only with `NODE_USE_ENV_PROXY=1` (`aom-env` sets it) and fails with `ENOTFOUND` without; Playwright's `request` fixture (APIRequestContext) ignores the proxy variables and needs `proxy: { server: process.env.HTTPS_PROXY }` (the tester instructions say so). **Spike (c), private-address targets (the 192.168.x UAT), not run**: it needs the sandbox's own proxy, which runs only inside an authenticated Claude session; known from the design: the sandbox's `NO_PROXY` covers private ranges, so a tool bypasses the proxy and finds no route in the empty network namespace whatever `allowedDomains` says. Proposal (not built): forward a private target's port through the same Unix-socket forwarders (the runner connects to `<private host>:<port>` instead of `127.0.0.1`), which also keeps the host name out of the sandbox; TLS certificates for a private address make `localhost:<port>` awkward, so it is a decision for when a private target is wanted. Not available on macOS (no network namespace; Seatbelt filters differently).
- **Instructions.** The runner appends an "Environment" section to the tester's instructions (where the app is, `aom-env`, the suites to run) from `brief.environment`, so testers hired before the role gained its own Environment section (tester v6) work too.
- **Capability.** The hello announces `runs:3` (not on native Windows). A server provisions only for a workstation that did.
- **Builders under "Test without an environment".** The project settings "Test without an environment" (`projects.test_without_environment`) and "Integration tests" (`off`/`local`/`remote`) are two separate settings; only the first drives this. A builder who needs DB-backed (environment-dependent) tests run asks with `aom question --topic tests`. With the setting on and a runner that announced `question-continue:1`, the server asks the workstation's DevOps engineer (an open gap request of the card is reused) and does **not** park the card: no `TestEnvironmentParked`, no claim release, no environment-not-ready item. It records `BuilderTestsNotRun` (table `card_test_gaps`) and answers `shift.report.result` with `continueShift: true`, so the runner keeps the session (the report is accepted but not terminal and the builder can still hand off). The builder's brief says to use the topic (`builderTestsNonBlocking`), and to say in the handoff note that the tests were not run. The reviewer's and the tester's briefs carry the section "Tests the builder did not run" (`brief.testGaps`), and the card view shows it in the evidence panel. When the request completes, the dispatcher (`testGapResultPass`) posts the result on the card thread and records `BuilderTestsResultArrived`, in whatever stage the card is; stage, status and claim do not change. Other DevOps topics (`environment`, `sandbox`, `tooling`) keep parking the card, with the setting on as well as off. A runner without `question-continue:1`, and a waiting question that is not a gap, keep today's park. A duplicate delivery of the report (an outbox resend) loses `continueShift`, so the runner then treats the report as terminal. When the workstation has no DevOps engineer, the server files no request: it records `BuilderTestsNotRun` without a request (`reason: no_devops_engineer`, once per card and stage), posts the reason on the card thread and answers with `continueShift: true`; no result ever arrives for such a gap, and the brief carries `requestId: ''` for it (older runners drop a `shift.start` whose brief fails their schema).

### DevOps boxes (quiet approvals)

Since quiet approvals, no DevOps request runs unboxed. The runner decides where (`policy/devops-route.ts`), never the server:

- **Inner box, no click.** Every DevOps request shift and DevOps chat turn starts here: the builder profile with fixed `read`, `edit`, `shell` and no web (`buildDevopsBoxSettings`), cwd `<root>/agents/<id>/devops/<requestId>`, the project's clones read-only, a private HOME, the subprocess scrub on, no guard (except a read-only scan on opencode, which runs here with the guard shell and the scan allowlist). Only builder-equivalent runner verbs (`insideBoxRpc`); everything else answers `aom devops-outside --needs <what> --why <why>`, which ends the session and holds the same shift as one `devops.task`. Where the outer box cannot run (a runtime or backend refused for outer work, or opencode on a computer where the guard shell cannot run; see "DevOps on every runtime and backend") the box note and the refusals never offer that way out: `aom devops-outside` answers with the guarantee that cannot be held and the reason, nothing is held, and the session goes on and reports what it could not do in `aom devops-done`. Otherwise the box messages say that the yes continues the request in the outer safety box (`outsideWay` in `devops/requests.ts`, one wording for the box note, the verb refusals, a refused approval and `aom toolchain ensure`). `aom toolchain ensure <tool>` downloads one checksum-verified tool under the `toolInstall` tick.
- **Outer box, after a local yes.** The DevOps profile with its guard (file read-only beside the config dir), the outer mount plan, and Docker only through the gatekeeper. A local yes remembers exactly that job (`approved-requests.json`, sealed, 24 h): the identical re-dispatch runs here without asking; a resume runs here only within the C2 rule (differences only in the approval, appended history, its own session and the resume message, for commands its session asked for; the runner renders the resume text).
- **Both boxes are built by the runner** with bubblewrap (0.8.0 or newer with `--bind-fd`; `--unshare-all --unshare-user --disable-userns --cap-drop ALL`, `--unshare-net` with the egress proxy, an empty root, `/etc/ssh` hidden) around Claude Code, whose own sandbox is off, or around opencode (the outer box with the guard shell in front of the box's bash; a computer where the guard shell cannot run refuses outer work, naming the approval ceiling; opencode's DevOps box opens only the owner's private endpoints its model routes go to, and their hosts only through the route). Writable: the request folder, `config/<inner|outer>/<requestId>` (reset at every start, at every level, for every runtime: only the runner's files and the resumed session's data stay, see "Box config files between turns" below; package caches in it go at the shift end, see "DevOps request folders and scratch clones") and its tmp; the outer box also `<root>/devops-tools`. Never present: the policy dir, `held/`, `window/`, `keys/`, other agents, `~/.claude*`, `/run/user/<uid>`, `~/.config/systemd`, the Docker socket. On macOS the boxes are `(deny default)` Seatbelt profiles applied with `sandbox-exec` (Mac QA required).
- **Box config files between turns (GWP-654).** No file a turn leaves in the box home or config dir is loaded by the CLI at the next start. At every start of every level (inner, outer, scan, prep, chat) the config dir is reset to an allowlist (`resetBoxDir`, links removed, never followed): Claude Code keeps only `projects/<key>/<resumed id>.jsonl`; Codex keeps nothing (CODEX_HOME is rebuilt and removed at exit); opencode keeps only its session store (`opencode/data/opencode/opencode.db` with its journal, or `storage/`), never `bin/`, `snapshot/`, `repos/`, plugins, tools or sign-in files; the Gemini CLI keeps only `home/.gemini/tmp/<hash>/chats/` and `home/.gemini/projects.json`. Nothing is kept without a session to resume. The box home is therefore empty at every start on every runtime: a tool a turn installs into `~` is gone at the next turn (tools that must live on belong in `devops-tools`). Beside the config dir the runner writes `<configDir>.ro` at every start, read-only in the box and removed at exit: opencode's `XDG_CONFIG_HOME` (no global config, plugin, tool, agent or command folder; only the `opencode/.gitignore` opencode would otherwise write at its start, which it must be able to find or write, or it stops) and the Gemini CLI's system settings (`GEMINI_CLI_SYSTEM_SETTINGS_PATH`: hooks, tool discovery and call commands and the Gemma server off, `mcpServers: {}`, `mcp.allowed: ["aom-no-mcp-server"]`, `advanced.ignoreLocalEnv`). Extensions are kept off by argv `-e none`, and MCP servers by argv `--allowed-mcp-server-names aom-no-mcp-server` plus the `mcp_*` deny of the admin policy (GWP-720); user policies do not survive the reset. `admin.*` and an empty `mcp.allowed` are not used, because the CLI ignores the first from files and reads the second as no limit (0.65.0 and 0.74.1); `policyPaths: []` only drops a computer `policyPaths` in the merge with the computer's settings. Gemini CLI 0.65 skips a system settings file whose folder is not owned by root, which a runner file never is, so the same pins are also in the user `home/.gemini/settings.json` the runner rewrites at every start; with the workspace layer masked (below) nothing outranks them. Codex gets `-c notify=[]` (accepted under `--strict-config` by 0.163 and 0.180). opencode's inline config also pins `shell` (the box's bash), `mcp: {}`, `formatter: false`, `lsp: false`, `plugin: []` and `snapshot: false`; `mcp: {}` and `plugin: []` remove nothing from a lower layer (opencode merges deeply and adds plugin lists up), so they hold only because the lower layers are empty at every start and `OPENCODE_PURE` is set (GWP-719). The request folder's `.gemini` is hidden behind an empty tmpfs in the box (a link or file at that name is removed first). What stays writable, and why it is safe: the request folder (its config layers are not read: Claude Code `--setting-sources user` and `--strict-mcp-config`, opencode `OPENCODE_DISABLE_PROJECT_CONFIG`, Codex an untrusted project, Gemini masked); the config dir and box home during a turn (deleted at the next start); the per-request tmp (no CLI loads config from it); the resumed session's transcript, store or chats (conversation data, never executed). There is no sign-in file to keep: the model route adds the credential outside the box.
- **The model proxy.** No AI login in a box: `ANTHROPIC_BASE_URL` points at a route of the egress proxy that accepts only `/v1/messages` and `/v1/messages/count_tokens` with the session's bearer and adds the API key, OAuth token or the login's current access token outside. Without a credential it can carry, the work is held: "needs an API key for DevOps on this computer". A DevOps agent on a Claude Code gateway model gets a gateway route instead (`ModelCredential` kind `gateway`): the box sees only a one-session bearer and the proxy's address, the proxy adds the gateway's token and forwards only the two model paths to the gateway's base URL (a private upstream such as a local model only for the workstation's own gateway credential). An opencode, Gemini CLI or Codex agent's provider key is added the same way on its provider route (GWP-576 for the Gemini CLI and Codex): their DevOps box (inner and outer) gets the same `modelProxyPlan` as Claude Code, with one route for its model's provider only (an Anthropic key: Claude Code's API-key route; OpenAI: `/v1/responses`; Google: the model's two `generateContent` paths with `?alt=sse`; an OpenAI-compatible endpoint: `<base path>/chat/completions` under the gateway's rules), the session's bearer as opencode's provider key, a request filter that allows function tools only (no MCP, web search, file search, code execution, stored state or URL-fetched files and images), and the model ledger that writes each `bash` call to `devops-audit.jsonl` as `proxy:requested <id>`, the same entries as Claude Code's. Other paths of the provider (`/v1/files`, other models) are refused, so a box command that used the route for another purpose stops working. A provider whose route cannot be built (no key, no or a bad endpoint, a Gemini model id that is not a plain id) or a shift without the audit is refused with the reason (`runtime_role_refused`, the approval ceiling), and `boxMissing` names it before the request is held.
- **The local ceiling** (`policy.json` `ceiling`, setup line 10 and the approvals page `#ceiling`): Docker (default yes), extra folders (default none; checked by real path, the never-list always refused, bound through an `O_PATH` fd) and test-container internet (default no). The effective access is the server's switches intersected with it; more raises a `devops.ceiling` local step per missing folder (`devops.ceiling:folder:<sha256 of the path, 16 hex>`) or for Docker (`devops.ceiling:docker`), whatever the number of requests that ask. `Approvals.listSteps` drops the step once the ceiling covers it (`satisfied`, with the folder check injected as `ceilingCovers`); a request that asked for more still runs narrowed to the ceiling.
- **A missing grant or a broken DevOps box parks the work.** The runner refuses such a shift with `shift.rejected` reason `devops_blocked` and a `devopsBlocked` field (cause `grant` or `box`, what is missing, the exact local command), when the server announced `devops-park:1`; an older server gets `internal` with the same text. It also pushes `devops.state` (the granted organization and agent pairs, the box state) at welcome and when it changes. The server parks the requests of that workstation, organization and agent (they stay queued and keep their place), raises one `devops_parked` Desk item, probes with a backoff (4 to 30 minutes with `devops.state`, 3 to 15 for a runner that does not push it) and resumes within about a minute of the fix; the item then closes itself. The runner's `devops.grant` local step is not shown as a second item while the park lasts.
- **The Docker gatekeeper** (`box/docker-proxy.ts`): canonical re-serialised JSON per endpoint, the `guildwise.runner` label on everything, proxy-made networks only, binds only at exact runner roots, no privileges, host modes, devices or off-loopback ports, ambiguous framing and API versions below 1.40 refused. Fronts the policy's daemon (own rootless, shared, Desktop or installed).
- **Test services** (`aom test-services up <recipe.json>`, approved requests): the runner creates an internal network, the digest-pinned services and a digest-pinned port bridge on 127.0.0.1 (`config.json` `testServicesBridgeImage`). Internet only when the ceiling allows it and a passkey on the Desk approved exactly that recipe (`test.recipe_egress`).
- **Conflicts** run in the inner box in a scratch clone the runner makes in the request folder; at `Resolved:` the runner fetches the `conflict/*` handover ref (never forced) and T7 moves the branch. The clone is removed at the end of the shift (see "DevOps request folders and scratch clones").
- **Hygiene** is a fixed routine with no AI session (`hygiene: run` tick, else one local yes); clones must realpath inside `repoRoots`.
- **The Docker gatekeeper, after Rework 1:** an attach or exec upgrade is spliced only after the daemon's `101`; networks only from the gate's own record of successful creates; a container without a network mode goes on the gate's own internal network; network connect and disconnect check the target container; only the gate's labelled volumes; exec create without `Privileged` or `User`; image pulls by name only; card worktrees bound read-only. BuildKit (`/session`, `/grpc`, `/build`) is not available through it, so `docker build` does not work in the outer box.
- **The Docker gatekeeper and the real CLI (gate-fixes-2):** the docker CLI and compose send many keys at their zero value (`Domainname: ""`, `Privileged: false`, `CapAdd: null`, `LogConfig {Type:"",Config:{}}` and so on). A key off an allowlist passes only when its value is a zero value (`""`, false, 0, null, or an array or object whose leaves are all zero, looked at to depth 32) or one of four daemon defaults (`MemorySwappiness: -1`, network `Driver: "bridge"`, network `IPAM` with driver `default` and nothing else, volume `Driver: "local"`); such keys are dropped, never forwarded, and every level of the body is rebuilt from filtered objects (nested allowlists for health checks, restart policy, endpoints, port bindings and mount options). Any other value off a list is refused (`Privileged: true`, `CapAdd: ["SYS_ADMIN"]`, `MaskedPaths: ["0"]`); `__proto__` is refused anywhere; a check that fails in any way answers 400. The CLI's `default` endpoint is re-keyed to the gate's internal network. Compose v5 names its volumes in `Binds`: a named-volume bind gets the same labelled check as a volume mount (options rw, ro, nocopy); a host-path bind takes only `rw` or `ro`. The answer headers of a streamed request (`wait`) are flushed at once, and a container `resize` (`docker run -t`) is a scoped route. Supported: `docker run`, `docker create`, `docker exec`, network and volume create, and `docker compose up -d --wait` (attached `compose up` needs `/events` and `/info`, which stay refused). Fixtures captured from the real CLI: `apps/runner/test/fixtures/docker-cli/` (`capture.mjs`).
- **DevOps containers: labels, teardown and keep (GWP-183):** every container the gatekeeper creates for a DevOps request carries runner-set labels `guildwise.runner`, `guildwise.devops.request`, `guildwise.devops.shift`, `guildwise.devops.card` (when the request has a card) and `guildwise.devops.created`. The shift's own `guildwise.*` labels are dropped before the runner's are set, so it cannot override or strip them; a container create from a session without a request is refused (403). When the server sees a request become terminal (done, failed or cancelled; a retire or a timeout is a `failed`) it sends the runner `devops.closed`; the runner stops and force-removes (with its anonymous volumes) every container carrying this runner's label and the request's label, also `restart=unless-stopped` ones. A container already gone is success; a failure is logged and shows up in the next hygiene report, never in the request's outcome. Another request's containers, the run manager's and CI services are never matched. A **keep** is decided at create time (Docker cannot add labels later): `guildwise.keep.until` (ISO time, in the future, at most 14 days ahead) and `guildwise.keep.reason` (1 to 200 characters) together; anything else drops both and sets `guildwise.keep.rejected=<why>`, and the container goes with the request. A kept container is listed in the request's result (`containers.kept`, measured by the runner, never taken from the session) and removed once its expiry has passed: at runner start, hourly, and by a timer set to the next expiry, always read from the labels, so a restart changes nothing. Each removal is logged with the container, the request and the reason. Hygiene also scans the daemon: it removes containers of a finished request and expired keeps through the same teardown, and raises ONE Desk item per workstation (`leftover_containers`, updated while open, not repeated for containers the owner already saw) for what it could not remove and for containers without a request label that are older than three days (`DEVOPS_CONTAINER_REPORT_AGE_MS`). It never removes a container without a DevOps request label, and skips the run manager's host ports and CI/test-service containers.
- **Push records (gate-fixes-2 P1):** every agent session that may commit can write the clone's shared `.git`, so the runner sends to origin, merges and finalizes only tips it made or recorded itself (`<dataDir>/pushable-tips.json`, mode 600; seeded once at the first start of this version). It reads origin's tips with `ls-remote`, never `refs/remotes`, and moves branches detached with a compare-and-swap (integration worktrees are detached too). A working-branch commit you make while no agent session runs on that clone is pushed as before; one made while a session runs, or on top of what a session left, is not pushed and shows as an error finding (`NOT PUSHED: ...`): push it yourself if it is yours. A card branch is finalized only at its last shift's end or a runner move (otherwise the card goes back to Build). Outside commits on origin are still fetched and taken; a conflicting one takes the normal conflict path. Sessions may write only their worktree's admin dir, objects, refs and logs; `packed-refs`, remote-tracking refs, tags, replace refs, the runner's refs and the other branches are read-only for them (also in a DevOps outer box over a code folder). The DevOps push tool sends a protected branch only from itself at a recorded fast-forward tip, a tag only at a recorded sha, never a card branch and never `--tags`. Known gap until the follow-up (D1): a session can rewrite object files in the shared store.
- **The outer box's network:** besides the model and the registries, only the hosts of the project's own git remotes (https; ssh as the exact `host:port` through a `ProxyCommand` to the egress proxy) and the deploy targets this computer deployed to (`deploy-hosts.json`), by name only. Since 1.10.1 an IP literal or `localhost` (a loopback or LAN git host such as `ssh://uat-git@127.0.0.1/...`, or a deploy target written as an IP) gives the outer box no endpoint at all: an ssh session cannot be limited to upload-pack and receive-pack, so such an endpoint was a tunnel to everything that host reaches. The runner's own git (clone, fetch, card worktrees, the finalize merge and push) and `deploy.exec` run in the runner process, never through this proxy, and still reach those hosts.
- **Tool versions and checksums (outer box, 1.10.1):** `api.github.com` stays unreachable (CONNECT cannot filter paths, so opening it would open the whole REST API, writes included). A release's version is found through `curl -fsSI https://github.com/<owner>/<repo>/releases/latest` (the tag is in `location:`) or `git ls-remote --tags --refs https://github.com/<owner>/<repo>`. A tool with a published checksum is checked against it; a tool without one (for example `fd`) still installs into the DevOps tool folder, and the owner's `toolchain approve`, which hashes every file, is the trust step. The DevOps note says both.
- **A box that cannot start** (bubblewrap older than 0.8.0, no model credential): the request is refused with the reason and one Desk step ("DevOps cannot work on this computer yet"); the doctor and setup say so too. Ubuntu 22.04 ships bubblewrap 0.6.1.
- **`env.ensure`** runs in a tool box (toolchains root and user-space tool folders writable, the clone writable for dependency steps, nothing private); the tool folders reach a PATH only while they match the runner's sealed content pins (`tree-pins.json`). A pin hashes a bin folder's own entries (a link by its target text) and is re-pinned after every `env.ensure`, so it is exactly as strong as the tool box. On macOS and Windows `env.ensure` still runs unboxed as before (a recorded gap; a Seatbelt tool profile is a follow-up).
- **CEO full-power turns** run in the outer box with a private config dir (the owner's own Claude plugins, MCP servers and skills do not load).
- **Doctor:** warns when the runner's Docker also runs a Guildwise server stack ("fine for a local UAT; never in production").

### DevOps on every runtime and backend

The DevOps engineer's three guarantees are the **approval ceiling** (work above it waits for a local yes), **worktree protection** (it never writes a card worktree or a protected repository path) and **grant folders** (it writes only in the folders granted to it, recorded as before). They are held by the runner, not by a runtime's settings, hooks or the owner's login: the routing and hold (`policy/devops-route.ts`, `gateDevopsShift`), the runner-built box (card worktrees not mounted, the project's clones read-only), the fd grants and the grant record (`box/devops-launch.ts` `openBoxGrants`, `recordGrantFolder` before the bind), the Docker gatekeeper and the card fence. So DevOps runs wherever the runner can start that box, and is refused elsewhere with a message that names the guarantees that cannot be held (`devopsGuaranteeProblem`, `DEVOPS_GUARANTEES` in shared):

- **Rules in shared.** `runtimeRoleProblem` returns `devopsRuntimeProblem` for DevOps before the permission checks (a runtime with `devopsBox` runs it; `devopsBoxNeedsHarness` refuses it outside the runner's harness sandbox). `claudeBackendRoleProblem` allows DevOps on a gateway, on Bedrock and on Vertex AI (`DEVOPS_BOX_BACKENDS`); `backendRoleProblem` in the runner and `codexRoleProblem` use the same rules, so the hire dialog, the server's hire, patch and grant checks and the runner agree. `devopsWorkProblem(runtime, model, work)` says whether a kind of DevOps work (`box`, `outer`, `scan`, `prep`) can run there.
- **Refused before anything is held.** The runner asks one outer rule, `devopsOuterProblem` (`policy/devops-route.ts`: `devopsWorkProblem` plus, for opencode, the computer's guard shell probe), before it routes a DevOps shift and again when a box session asks to work outside the box (`holdOutside`), in `aom toolchain ensure` and in the supervisor; such work ends as `shift.rejected` with `runtime_role_refused: <guarantees and why>` and no `approvals.held` item, so the owner is never asked to approve a job the runtime would refuse. In the box of such a runtime, `aom devops-outside` and the refusal of a DevOps verb name the guarantee and point to `aom devops-done`; the box note does not offer the way out.
- **Claude Code on a Claude model (subscription, API key, login).** Unchanged: inner box, outer box after a yes, read-only scans, release prep. `devops-subscription-box-snapshot.test.ts` compares the model routes, the box environment, the inner and outer mount plans and the grant lines with a fixture taken from the code before this change.
- **Claude Code on Bedrock (GWP-521).** The same work as on a gateway. The Bedrock route (`ModelCredential` kind `bedrock`, prefix `/bedrock`) forwards only the two invoke paths of the session's model, rebuilt by the filter's Bedrock dialect, and signs each request last (`EgressRoute.signRequest`, SigV4 service `bedrock`, or the Bedrock API key as a bearer); without a credential the request gets 503. The box's bearer arrives in one header only (GWP-560: `EgressRoute.bearerHeader`, `x-api-key` in the shipped mode, `presentedBearer`); the other bearer header, both or none get 401, and every client credential header is stripped before the filter rebuilds the request and the signer adds its own last. Startup lookups (`GET /inference-profiles…`) and count-tokens are refused (403) on purpose; Claude Code does without them. Which header the real binary sends is checked by the opt-in `bedrock-box-guard-real.test.ts` (`AOM_CLAUDE_REAL_BIN`, bubblewrap and a Unix socket, so on devbox outside any agent sandbox); it prints a `GWP-560 finding:` line with the binary version, the mode, what the route saw and what the proxy refused, and stops the session at once when a model path or the bearer is refused. Settled on devbox (GWP-560) with Claude Code 2.1.332: the box sends the bearer as `x-api-key` (`ANTHROPIC_CUSTOM_HEADERS`) and the strict route admits it; fallback used: no. The same run showed the box's `--model` still carrying the runner's `bedrock:` prefix (the model path was refused); a boxed session now gets the backend's own model id (`withBackendModel`, also for `vertex:`), as an unboxed one already did. The next run showed the model path still refused: Claude Code 2.1.332 sends the model id's colon as is, and the route held only the %-encoded form. It now allows both forms of the session's own model id (as the Vertex route does); the signer encodes whichever path goes upstream once more for the canonical request, so both sign right. `GET /inference-profiles` stays refused. The final devbox run (Claude Code 2.1.332, 31 passed) got a model reply in both modes (`x-api-key` and the `bearer` fallback); the request reached the fake Bedrock with the runner's SigV4 signature and without `x-api-key`, and both guard cases (inner and outer box) passed. The owner's devbox runs and their output are recorded on GWP-560. The ledger reads usage and the Bash audit from the AWS event stream. An expired AWS token (403) does not end the session; a Bedrock 429 parks it as a limit (5 minutes by default), as on a gateway. GWP-561: on an AWS profile or role source (`ModelCredential.renewing`, `direct/aws-credentials.ts`) the signer is async (`bedrockRouteSigner`; `EgressRoute.signRequest` may return a promise, and a `RouteCredentialError` is a 502 with its message, any other throw or null the fixed 503), the keys come from the source's cache, and the route's observer drops them on a 401 or a 403 `ExpiredToken…`; `boxCredentialReady` fetches the first keys before the box starts. Stored keys keep the synchronous signer that re-reads the store per request.
- **Claude Code on a gateway (a local model behind one included).** Requests run in the inner box and, after a yes, the outer box with its command guard; the gateway route above carries the model calls. Refused, naming all three guarantees: DevOps chats (not boxed on a backend model yet), release prep and read-only scans (they run outside any box).
- **The workstation override.** With the switch on, every DevOps shift and chat of that workstation runs on Claude Code with the switch's backend model (an opencode DevOps engineer too). The rules above for that backend apply. A gateway, Bedrock or Vertex AI: requests in the inner and outer box, while chats, scans and release prep are refused. The override exception in `backendRoleProblem` does not reach `devopsWorkProblem` or the adapter's start and chat guards.
- **opencode (Linux, WSL2).** Requests and chat turns run in the runner's inner box (opencode's own permissions are opened inside it, the role's denied prefixes kept; the box is the boundary). Work outside the inner box (an approved job, a resume of one, an `aom devops-outside` ask, held for a yes as on Claude Code) runs in the outer box with the guard shell in front of opencode's bash (GWP-518), which holds a command above the approval ceiling, blocks a write in a card worktree and a write outside the grant folders, and audits each command. The outer box reaches Docker only through the runner's gatekeeper (its socket folder read-only in the box, `DOCKER_HOST` only to it, an inherited `DOCKER_HOST` or `DOCKER_CONTEXT` dropped) and writes new tools only in the DevOps tools folder (`devops` by its checked fd after the grant folders, pinned versions read-only, GitHub's download hosts only with the write), as on Claude Code: both use the same helpers (`startBoxDockerGate`, `openOuterToolchainWrite` in `box/devops-launch.ts`, GWP-565). Each is lifted only where its own protection opens: without a daemon or with Docker off in the ceiling, Docker is unavailable with that reason; without the "download tools" tick or when the tool folder fails its checks, there is no tool write. On a computer where the guard shell cannot run (`devopsGuardShellProbe`), outer work is refused before anything is held, naming the approval ceiling and the reason. Release prep (GWP-566) runs in the outer box narrowed for it (see "Release prep in the safety box"). A read-only scan (GWP-563) runs in the inner box: the request folder is its scratch, the clones read-only, no grants, no Docker, no push, no extra hosts (the proxy still allows the package registries every harness launch allows; the scan allowlist refuses every networking command). The guard shell holds the scan allowlist (`readOnlyScan`, the same classifier as Claude Code's hook) and audits each command (`untrusted:`, refusals confirmed by the runner as `runner:`). When the box cannot start, the scan is refused and parked with the reason (`routeDevopsShift`, `scanInBox`); when the guard shell cannot run, it is refused naming the approval ceiling.
- **Release prep in the safety box (GWP-566).** A DevOps agent's release prep (`kind: 'release_prep'`) runs in the outer box with the command guard (Claude Code's hook, opencode's guard shell), narrowed for it (`BoxPlanInput.outer.releasePrep`, `ShiftStartInput.releasePrepBox`): the prep worktree (the cwd) is the box's only writable work folder, for this shift only (never recorded as a grant folder, so the runner's git keeps working there); the project's clone, its objects, refs and the worktree's admin dir are read-only, so the box can write the task's files but cannot commit, move or delete a ref; the card worktrees stay read-only. No `~/.ssh` or `~/.gitconfig`, no `GIT_SSH_COMMAND`, no grant folders, no devops-tools write, no Docker, no egress besides the model route. The guard freezes the release branch (`frozen_branch`) and refuses every `git push` and `git send-pack` (`noPush`, rule `push_through_runner`). The box id is `prep-<shiftId>`; the model-call audit is the trusted one of the box. The runner commits the files after `aom prep done` (`finishPrepTask`, unchanged) and pushes the release work itself later, as before. Fail closed: where the box cannot start, the prep is refused before any yes with the reason (`prepBoxBrokenText`); a start without its narrowed box or carrying an outer extra is refused by every adapter (`releasePrepBoxProblem`); the Gemini CLI runs it in the same narrowed box (GWP-576); Codex refuses it until its guard-shell check passes (`guardShellMissing`). On macOS (GWP-584) the Seatbelt outer profile is narrowed for a release prep (`MacProfileInput.releasePrep`, outer level only): none of the git sign-ins in the owner's home is readable (`~/.ssh`, `~/.gitconfig`, `~/.git-credentials`, `~/.config/git`, `~/.netrc`, `~/.config/gh`, an explicit deny after the read allow), the worktree's git pointer (`<worktree>/.git` and the other pointer files inside it, `macGitPointers`) is never writable, and the project's clone is read-only; every other profile is unchanged. The real Mac check is the owner's. A release prep's guard carries no DevOps access switches, so it never refuses a command
  for a switch that is off: an `aom devops-approval --switch` from a release prep finds no recorded switch refusal and is
  handled as an ordinary approval (`checkedSwitch`; `release-prep-switch.test.ts`). The routing hook (`prepBoxMissing`, `prepBoxNarrowText`) stays for a runtime whose box cannot narrow itself. The prep box is marked boxed in the supervisor like the other boxed shifts, so what it reports to the audit is untrusted (GWP-584). Claude Code on a workstation without a working box: release prep, which ran unboxed before, is now refused with the box reason.
- **The Gemini CLI and Codex in the runner's harness sandbox (GWP-509, GWP-576, Linux, WSL2).** opencode, the Gemini CLI and Codex share one DevOps launcher (`box/harness-devops-box.ts` `launchHarnessDevopsBox`; each CLI gives only its binary, config writer, model route and stream parser through `HarnessBoxCli`): requests and chat turns in the inner box, approved work in the outer box with the guard shell over the box's bash, Docker only through the runner's gatekeeper and the DevOps tools-folder write (GWP-565, the same helpers and guard builder as Claude Code's outer box, so the same approval prompts and audit entries), read-only scans in the inner box with the scan guard (GWP-563) and release prep in the narrowed outer box (GWP-566); the shared rows set `devopsScanInBox` and `devopsPrepInBox` for all three. The model goes only through the audited model route of the model proxy bullet above: the Gemini CLI on the `google` route (`/google`, the session model's two generate paths, `GEMINI_API_KEY` = the session's bearer, the ledger reads `run_shell_command`), Codex on the `openai` route (`/openai/v1/responses`, `CODEX_API_KEY` = the session's bearer, the ledger reads `shell`, `shell_command` and `exec_command`, with the command from a `command` string or argv or a `cmd` string). The old `/gemini` and `/openai` key routes are gone from the DevOps box; a route that cannot be built (no key, a model id that is not a plain id, no model-call audit) refuses the session with `the runner could not set up the audited model route for <provider> (<why>), and DevOps never runs without it`, and `boxMissing` names it before anything is held. Codex in the box runs with `CODEX_BOX_OVERRIDES` (`features.code_mode` and `features.apply_patch_freeform` off; Codex 0.163 does not know `features.local_shell` or `include_apply_patch_tool`, and `--strict-config` stops on an unknown key). The Responses filter drops `client_metadata`, which Codex sends on every request, after checking it is an object (`PROVIDER_DROPPED`; it never goes upstream and the lists are unchanged). **GWP-650: DevOps on Codex runs only on Codex 0.163.0 and 0.180.0** (`devopsProvenVersions` on the shared Codex row, checked by `devopsRuntimeProblem` with `RuntimeEnvironment.runtimeVersion`): Codex sends no top-level `tools`; its tools come in an `additional_tools` input item and every command is a `custom_tool_call` to `exec`, a JavaScript tool, which the route reads since GWP-622, and the real-program proof passed with both versions on 24 December. The Codex DevOps route has a Codex profile of the Responses filter (`providerRequestFilter({ profile: 'codex' })`: the `additional_tools` item, the custom `exec` tool, `custom_tool_call` and its output, and the Lite header; every tool name must be on the allow list `exec`, `wait`, `exec_command`, `write_stdin`, `apply_patch`, `update_plan`, `view_image`, plus a direct `shell_command`; any other tool, a second custom tool, `web_search`, `mcp` or a nested namespace is refused with its name; GWP-650: every top-level namespace other than `functions` is dropped from the request whole, whatever it holds) and a response gate (`EgressRoute.responseGate`, `box/codex-exec-gate.ts`): each tool-call item of the streamed answer is held until its `done` event, checked, recorded and only then forwarded. GWP-650: a `function_call` must name a (namespace, tool) pair the request as sent offered (`codexDeclaredFunctions`; the route passes the sent body to the gate): in the code-mode form, where tools come only in `functions`, a call without a namespace is refused; in the plain form a call names a top-level tool without one. `gatedResponse` always answers with the upstream status: a 4xx or 5xx event stream keeps its status (and is still gated), never a 200. An `exec` script must be a straight-line script (top-level `const`/`let`, `await tools.<name>({literal arguments})`, data-only values; no functions, loops, `if`, `try`, aliasing, computed access or other globals) and its `exec_command` calls take no `shell`, `tty`, `login: true`, `prefix_rule` or escalation; `write_stdin` only polls (`chars` empty). Every shell command is a ledger entry `proxy:requested <id>#<n>` (script order); a refused call is `proxy:refused <id>`, the answer ends with `response.failed`, every later request on the route is refused (403), and the shift ends with `CODEX_DEVOPS_TOOL_FORM_REFUSED` and the reason (`the runner refused a Codex tool call in a DevOps box because it is not on the allow list (…), so it did not run: <why>`). Codex's own guard-shell path is unchanged: every command still starts through the box's guard bash. A Google or ChatGPT login never enters the box. Gemini's shell tool wraps each command (`_bgpids_file=... ( trap ... EXIT ... )`); the guard shell unwraps exactly that form (`unwrapCliShellForm`) so the audit entry and the approved-command match are those of the inner command, and judges the wrapper's own write; any other form is judged as a whole. Codex starts commands with the runner user's login shell: a login shell the guard shell does not cover refuses outer work (`codexShellCoverage`), and so does a Codex version that is not one of the proven ones (`codexShellCoverage` takes the binary's version; one proven version never proves another). The guard is a guardrail for an agent that follows its instructions; the boundary is the box, the egress proxy, the fd grants and the hold.
- **What still differs from Claude Code on the Gemini CLI and Codex (each refused with its reason).** (1) Codex in its own sandbox (macOS, `sandbox: native`): all three guarantees, before routing. (2) Codex on a version other than 0.163.0 and 0.180.0, or one the runner cannot read, every DevOps session (inner box, outer box, scans, release prep, chats): all three guarantees, `Codex <version> is installed here` (or `the Codex version here is unknown (the runner could not read it)`) `, but DevOps runs only on Codex 0.163.0 and 0.180.0, the versions proven to send every command through the runner's guard: install one of them or pick another runtime for the DevOps engineer`, from the shared rule (server and runner alike; the proof is `apps/runner/test/codex-devops-guard-real.test.ts`, run with `AOM_CODEX_REAL_BIN` on a devbox, and a new version needs it first). (3) Codex with a login shell other than bash: the approval ceiling, the login-shell text. (4) The Gemini CLI and Codex DevOps on macOS: `runs only on Linux here`, the request parks. (5) Only an API key, never the Google or ChatGPT login: `boxMissing` names the missing key. (6) A model route that cannot be built: `the runner could not set up the audited model route for <provider> (<why>)`. (7) No web search in the box (Claude Code's outer box has web search on its model route): not a refusal, the box offers none. (8) A computer where the guard shell cannot run: the approval ceiling and the reason, as on opencode.
- **Codex in its own sandbox (macOS, or `runtimes.codex.sandbox: "native"`).** Refused for every kind of DevOps work, naming all three guarantees: the runner cannot put its safety box and command guard around Codex's own sandbox. The refusal names the way out (`runtimes.codex.sandbox: "harness"` on Linux and WSL2, or another runtime). The runner asks the adapter where Codex runs (`devopsEnvironment`) and refuses before it routes the shift (`devopsRuntimeProblem`), so no setup step is asked and nothing is held.
- **Still refused, naming all three guarantees.** Codex in its own sandbox (above).
- **Tool config files in the DevOps box.** See the next section.
- **Tests.** `packages/shared/test/devops-guarantees.test.ts` (every runtime and backend, each refusal names its guarantees), `apps/runner/test/devops-guard-matrix.test.ts` (every route per runtime and backend), `opencode-devops-box.test.ts` (the opencode box plan: no worktrees, an Always folder bound by fd and recorded, a folder outside the ceiling never bound, the prompt on stdin), `opencode-devops-runner.test.ts` (the runner wiring: with the guard shell an approved outside job starts in the outer box without Docker or the tool-folder write and an outside ask is held without the tool lines; without it both are refused with no hold and the in-box ask keeps the session running; the three box messages), `devops-box-messages.test.ts` (the box message texts and the narrowed private endpoints), `devops-gateway-box.test.ts` (the gateway route), `harness-devops-box.test.ts` (the Gemini and Codex boxes, run per runtime; Codex in its own sandbox and its login shell), `harness-devops-runner.test.ts` (the runner wiring on Gemini and Codex, per runtime: with the guard shell an approved job starts in the outer box and an outside ask is held; without it both are refused with no hold; Codex in its own sandbox is refused before routing, with no hold, no box step and no grant step), `devops-guard-shell.test.ts` (the guard-shell table run once per runtime form, Gemini's wrapper included).

### Tool config files in the DevOps box

Inside one DevOps turn, a command the guard allowed must not plant a file that makes a later command of the same turn (or the CLI itself) run code the guard never checked. The box HOME and the CLI's config dir are writable, so every file there that a program reads back as configuration is either bound read-only for the turn or outranked by an environment pin to a runner-written file. The runner writes these files outside the box, in `<configDir>.ro` (read-only in the box, removed at the session's end); the box's writable list is unchanged.

**Read-only overlays** (`HarnessSandboxInput.roOverlays`: a `--ro-bind` of the path over itself, mounted after the writable config dir; `box/config-dir.ts` `roOverlay`, `claudeBoxRoOverlays`). On macOS the same paths get a Seatbelt `deny file-write*` after the write allow (`MacProfileInput.denyWrite`).

| Where | Entry | Decision |
|---|---|---|
| Claude Code config dir | `settings.json`, `mcp.json`, `CLAUDE.md` | Read-only (the runner's files). |
| Claude Code config dir | `shell-snapshots/` (sourced before every Bash call), `skills/`, `agents/`, `commands/`, `output-styles/`, `plugins/`, `hooks/`, `session-env/` | An empty read-only folder over each. `CLAUDE_CODE_SHELL` is a runner-written bash wrapper that drops `-l` and runs `--noprofile --norc -p`, so a Bash call without a snapshot never reads `~/.bash_profile`, `~/.bashrc` or (macOS) `~/.zshenv`. |
| Claude Code config dir | `.claude.json` | Stays writable (the CLI rewrites it). MCP from it is ignored (`--strict-mcp-config`); permission rules never get past the guard hook. Plant-tested. |
| Claude Code config dir | `projects/`, `todos/`, `statsig/`, `debug/`, `file-history/`, `plans/`, `paste-cache/` | Stay writable: session data, never run. |
| Codex `CODEX_HOME` | `AGENTS.md`, `config.toml` (an empty runner file), `rules/`, `shell_snapshots/` | Read-only. At the session's end and at the next start only `sessions/**/rollout-*.jsonl` is kept (`codexRolloutKeep`), so resume works and no planted `config.toml`, `hooks.json`, `*.config.toml`, skills or MCP entry survives. |
| Gemini | `home/.gemini/settings.json` (the computer's `/etc/gemini-cli/settings.json` merged under the runner's pins, `mergeUnderPins`), `GEMINI.md`, `aom-policy.toml` | Read-only. `<cwd>/.gemini` stays behind an empty tmpfs (GWP-654). |
| opencode | `AGENTS.md`, `data/opencode/bin` | Read-only; its XDG config folder is the runner's (GWP-654). |

**Environment pins** (`box/tool-pins.ts` `writeBoxToolPins`, set on every harness box; Codex passes them to its commands through `shell_environment_policy.set`):

| Tool | What a planted file could run | Pin or reason it is safe |
|---|---|---|
| git | `~/.gitconfig`, `~/.config/git/config`: `core.fsmonitor`, `core.pager`, `core.sshCommand`, aliases, `core.hooksPath`, `include.path` | `GIT_CONFIG_GLOBAL=<ro>/tools/gitconfig` (the runner identity, no include, never the owner's file), `GIT_PAGER=cat`, `core.fsmonitor=false` at command scope (`GIT_CONFIG_COUNT`). |
| npm, pnpm | `~/.npmrc`, `$XDG_CONFIG_HOME/pnpm/rc`: `script-shell`, `node-options`, `shell`, `git` | `npm_config_userconfig=<ro>/tools/npmrc`, `npm_config_script_shell`/`shell=/bin/sh`, `npm_config_node_options=`, `npm_config_git=git`, the same `pnpm_config_*`, and `XDG_CONFIG_HOME`. |
| XDG tools (gh, go, pnpm, pip, curl) | `~/.config/*` | `XDG_CONFIG_HOME=<ro>/tools/xdg` (empty), `GH_CONFIG_DIR`. |
| Python, pip | user site `*.pth`, `pip.conf` | `PYTHONNOUSERSITE=1`, `PIP_CONFIG_FILE=/dev/null`. |
| curl, wget | `.curlrc`, `.wgetrc` | `CURL_HOME`, `WGETRC` to empty runner files. |
| docker | `config.json` credential helpers, `cli-plugins/` | `DOCKER_CONFIG=<ro>/tools/docker` (`{}`), `BUILDX_CONFIG` in the box HOME (data). |
| kubectl, aws, terraform | exec credential plugins, `credential_process`, `dev_overrides` | `KUBECONFIG`, `AWS_CONFIG_FILE`, `AWS_SHARED_CREDENTIALS_FILE`, `TF_CLI_CONFIG_FILE` to empty runner files. |
| bash, zsh | `.bashrc`, `.bash_profile`, `.profile`, `BASH_ENV`, `ENV`, `.zshenv` | Closed by the guard shell, `CLAUDE_CODE_SHELL` and `stripShellStartupEnv`. |
| PATH | an entry in a writable box folder would let one command plant `git` for the next | `boxPath` drops every entry inside the config dir, tmp or the request folder (the outer box's `devops-tools` stays). |
| ssh | `~/.ssh/config` `ProxyCommand`, `LocalCommand` | Safe without a pin: OpenSSH finds `~/.ssh` through the passwd entry, not `$HOME`; in the box that is read-only or absent, and `GIT_SSH_COMMAND` is the runner's. |
| readline | `~/.inputrc` | Safe: commands run in non-interactive shells. |
| yarn | `.yarnrc`, `.yarnrc.yml` (`yarnPath`, plugins) | Safe while yarn is not among the box toolchains (unit test); adding it needs a `YARN_RC_FILENAME` pin first. |
| cargo, gem, gradle, maven, composer | their HOME config files | Safe while they are not among the box toolchains; adding one needs a pin first. |
| .NET | `NuGet.Config` | Safe: sources only, no code from HOME. |
| Node | `~/.node_modules`, `~/.node_libraries` | Low risk: only a bare `require` of a package that is not installed reaches them. |

**The guard's own node.** The Claude Code hook is `/usr/bin/env -u NODE_OPTIONS -u NODE_PATH … node aom.mjs devops-guard` (`guardCommandWords`), and the guard shell runs its check in a subshell that unsets the same `GUARD_LOADER_ENV` list (the checked command keeps its environment).

**macOS.** The Seatbelt `deny file-write*` is path-based: it holds on the paths above but cannot pin an inode the way a bind does (a name recreated after a rename matches the deny again). It is unit-tested only (`devops-box-same-turn.test.ts`); the real Mac check is the owner's.

**Tests.** `devops-box-same-turn.test.ts` (the pins, overlays, keep rules, the Gemini merge, real git/npm/pnpm and node on the host) and `devops-box-same-turn-real.test.ts` (the real bubblewrap: the guard with planted `NODE_OPTIONS`/`NODE_PATH`, git with a planted `~/.gitconfig`, Gemini's hidden workspace settings and read-only user settings, Codex's `CODEX_HOME` across two turns, and the real Claude Code with a planted shell snapshot and `settings.json`; each skips without bubblewrap or the binary). `codex-devops-guard-real.test.ts` resumes a real Codex DevOps shift in a second turn (`AOM_CODEX_REAL_BIN`).

### DevOps shifts are unsandboxed (before quiet approvals)

For a DevOps shift (`agent.isDevops`) `settings.json` has no `sandbox` block, whatever `runtimes.claude-code.sandbox` says
(`required` does not refuse the shift when `bwrap`/`socat` are missing; the runtime's own `unavailable` state still stops
every agent, DevOps included, because the runtime is reported unavailable as a whole). The permissions are:

- allow: `Bash`, `Read`, `Glob`, `Grep`, `Edit` (covers Write), `WebFetch`, `WebSearch`, anywhere on the machine; no
  `blockReadsOutsideWorkingDirectories`; `defaultMode` stays `dontAsk` (no human at the terminal);
- deny: the session tools (`ListAgents`, `SendMessage`, ...), the role's shell patterns (`rm -rf /*`), Read and
  Edit of the runner's private files (`config.json`, `outbox`, `outbound`, `active-shifts`, `vaults.json`, `status.json`,
  `logs`, `mock-state`, `session-env`), Read of the user's `~/.claude` and `~/.claude.json`, and Edit of the agent's own Claude config dir.
  `git push` is not denied for DevOps (it is for the other roles). The credential-store read denies (`~/.ssh`, `~/.docker`, `~/.kube`, ...) are dropped: it needs them.
- environment: `HOME` is the user's real home (docker, ssh and kube configs work); `CLAUDE_CONFIG_DIR` and `TMPDIR` stay the
  agent's own; `SSH_AUTH_SOCK`, `DOCKER_HOST`, `DOCKER_CONTEXT`, `DOCKER_CONFIG`, `KUBECONFIG` and `XDG_RUNTIME_DIR` are
  passed through when set; `scrubSubprocessEnv` is not applied.
- `git push` is **allowed** for the DevOps engineer (it keeps vaults in sync with the user's own git credentials); the
  no-force-push rule and creating a new repository (`aom repo create`) are unchanged.

**The DevOps chat is unsandboxed too (G-Q1).** The DevOps agent is the workstation-management agent: it runs as the user.
A chat with it gets exactly the settings, environment and tool permissions of a DevOps shift (no `sandbox` block, the real
home, the same denies), so a command, a `docker build` or a deploy asked for in the conversation runs on the workstation. A
missing `bwrap`/`socat` does not stop a DevOps chat either. Every other agent's chat is unchanged: sandboxed, read-only,
scratch directory only. In a DevOps chat the verb `aom devops "<instruction>"` (`devops.request`) is available, which turns an
instruction into a DevOps task with its own thread (the same request the Ask DevOps dialog can send); other chats cannot use it.
Commands in a DevOps chat run at once, with no approval step, except the ones the guardrails below refuse. The decision is deliberate: it is the user's own machine and the
chat is the user talking to their own engineer.

**DevOps guardrails (runner 0.1.24).** Every Bash command of a DevOps shift and a DevOps chat goes through a Claude Code
PreToolUse hook (`aom devops-guard`, configured in the agent's own `settings.json`; its inputs are in
`<agent config dir>/devops-guard.json`, found through `AOM_DEVOPS_GUARD`). The hook reads the command line (pipes, `&&`, `;`,
`$( )`, backticks, `bash -c`, `eval`, `env`/`nohup`/`timeout`/`xargs`, and `cd` are looked through) and:

- **always refuses**: deleting outside the worktrees and the runner's data folders (and the OS temp folder); disk and partition
  tools (`fdisk`, `parted`, `mkfs`, `dd of=/dev/...`, ...); user, group, password and sudo changes, raw `sudo`/`su` and `aom sudo`
  (removed in 1.10.0: the agent tells the machine owner the exact command instead); force-pushing or
  deleting `main`, `master`, `develop`, `trunk` or the project's working branch; dropping a database or schema;
- **refuses unless the manager approved that exact command**: anything that leaves this workstation (`ssh`, `scp`, `sftp`,
  `rsync` with a remote, `docker` with `-H`/`--context`/another `DOCKER_HOST`, `kubectl`, `helm`, cloud CLIs, `terraform`, ...).
  The message tells the agent to ask with `aom devops-approval --action ... --reason ... --command "<exact command>"`; after the
  manager approves, the request resumes with `devops.approval.commands`, and those commands pass. In a chat the same refusal
  tells the agent to file a request (`aom devops "<request>"`), because a chat has no shift to resume;
- **audits** every command, allowed or refused (secrets in the command line are masked): appended to
  `<data dir>/logs/devops-audit.jsonl` and sent to the server (`devops.audit`, table `devops_audit`,
  `GET /api/platform/devops-audit`, super admin).

In a DevOps chat `aom devops-approval` posts the request into the conversation for the owner.
This is a guardrail for an agent that follows its instructions, not a security boundary against one that tries to get around it
(`python -c`, a script it wrote itself): the threat model below still applies.

**Access checkboxes stay guidance (G-Q5).** The ticked rights on the Computers page (install, Docker, administrator,
paths) are instructions to the DevOps engineer and a precondition of the toolchain step, not an enforced boundary: shifts and
chats of the DevOps engineer are unsandboxed, so a prompt-injected agent is not stopped by an unticked box. The runner's own
toolchain code (below) does honour them.

**Approvals on a member's workstation (G-Q8).** When a DevOps shift asks for approval (`aom devops-approval`), the approver
must be an Owner or Admin of the organization, and the workstation's own user must be that approver or agree. When they are
the same person (an Owner on their own machine) one answer is enough. When they differ, the request waits until both said
yes (the desk item stays open after the first answer); either of them rejecting ends the request.

**Conflicts (G-Q2).** When a card's rebase conflicts (before test, at finalize) or repository hygiene cannot combine a
working branch with its remote, the DevOps engineer tries to resolve it **on a temporary branch first** (`conflict/<ref>-aN`),
runs the build and tests, and only moves the real branch if they pass. The attempt is visible: a note on the card's thread, a
notice on the desk, and the request in the DevOps thread. The card waits for the attempt and then goes on to Rework, so
review and test run again. After two attempts that did not hold, the conflict goes to the desk as an escalation and the
builder (who may rebase, above) takes the card as before.

The runner's rebase and merge are plain `git rebase` / `git merge` in the card worktree, so they honour the repository's
`.gitattributes` merge drivers: a file marked `merge=union` (Guildwise HQ marks its own `CHANGELOG.md`) keeps both sides'
added lines instead of conflicting. A pull request merged on the forge may not honour the attribute.

What this implies: a DevOps shift has the full privileges of the runner's OS user on that workstation, and root through
`sudo` or the Docker socket (access to `docker.sock` is root). The `devops_access` flags (install, Docker, sudo, paths) and
`aom devops-approval` are guidance in the agent's prompt, not enforcement. The Read/Edit denies above do not stop a shell
command from reading the runner's `config.json` (no sandbox `denyRead` applies), so a prompt-injected DevOps agent can reach
the runner token and every credential of the user. Treat the DevOps agent as you would an admin shell: only hire it on a
workstation you are willing to give it to, keep it to requests from your own cards, and prefer a dedicated runner user and
machine (see the recommendation below).

### Repository setup, toolchain and rights (DevOps)

The DevOps engineer prepares a workstation for a project. This is plain runner code driven by server commands (no agent is
involved), so it is deterministic and tested; every command it runs is logged.

**1. A repository added to a project is put on the workstations** (Project settings, Repositories, "Add repository").
The server queues `repo.clone` on every active workstation of the project's members. The runner (`src/repo/clone.ts`):
uses a clone it already has (anywhere under the repository folders, matched by the normalized remote); refuses to touch a
non-empty folder that is not that clone; probes the remote (`git ls-remote`, again with gh's credential helper for https
hosts); then clones into the **first repository folder** (`guildwise-runner repos add`), the same place `repo.create` uses. If the
manager chose **Create a new repository** and the remote does not exist, the runner creates it with `gh repo create`
(the same `RepoCreator` as the approved `aom repo create`: private or public as chosen, a first commit on the working
branch, then a clone) on ONE workstation; the others clone it afterwards. When the cause is access (no `gh` login, no SSH
key) the state is `needs_manager` with the reason. The state per workstation (`repo_clones`: Cloning, Cloned, Created,
Failed, Needs you) shows under the repository, with "Try again". It is idempotent. Creating without a desk approval is a
decision: the manager asking from the settings page is the approval (agents still need the desk, see `aom repo create`).

**2. The toolchain is made ready before build work.** When a project's repository first appears on a workstation (after a
clone, a hand clone, or a new workstation joining) the server queues `env.ensure`; the table `project_environments` goes
`preparing`, and **every agent card of the project waits on that workstation** until it is `ready` (D3; dispatcher
eligibility clause `env`; only the DevOps engineer's own stages are exempt, they are how it gets fixed; the card shows "the development environment on <workstation> is not ready (...)"). Projects
with no row (everything that existed before) are never held back. The runner (`src/toolchain`):

- detects the stacks from the repository files (depth 3, build and dependency folders skipped) using the **table in
  `src/toolchain/stacks.ts`**: .NET (`*.csproj`, `*.sln`, `global.json`; SDK major from `global.json`, else the highest
  target framework), **.NET MAUI** (`<UseMaui>`, a `Microsoft.Maui.*` package or MAUI platform target frameworks; the
  `maui` workload, plus `android`, `ios`, `maccatalyst` as the target frameworks and the OS require; on Linux only
  `maui-android`, which is all Linux can build; a JDK for Android), Node (`package.json`; pnpm/yarn/bun/npm from
  `packageManager` or the lock file; the Node major from `.nvmrc`, `.node-version`, `.tool-versions` or `engines`), Python
  (`pyproject.toml`, `requirements*.txt`, `Pipfile`; venv, uv, poetry, pipenv), Docker (`Dockerfile`, compose files: the
  CLI and a daemon the runner user may use), Go, Rust, Java (Maven, Gradle; a wrapper means no build tool is needed),
  Ruby, PHP, **native Android** (the Android application or library plugin in a Gradle build script, named directly or
  through `gradle/libs.versions.toml` (`alias(libs.plugins.<name>)`), at the root or in a subfolder: the modules named in
  `settings.gradle(.kts)` are read by path, so `android/app/src/main/AndroidManifest.xml` is found without a deeper scan
  (the 3-level file list and its skipped folders stay as they are; an `include` path with `..`, an absolute path or a
  skipped folder such as `node_modules` or `build` is not read); a module with `src/main/AndroidManifest.xml` counts, a
  manifest outside a module's `src/main` does not) and **Playwright (E2E)** (a
  `playwright.config.*` or `@playwright/test`; its Chromium at the lockfile's version, see "The browser for tester shifts").
  Re-pin the browser digests in `src/toolchain/pins.ts` by downloading each file from both `cdn.playwright.dev` and
  `storage.googleapis.com/chrome-for-testing-public` and pinning it only when the two sha256 agree. Adding a stack is one
  object in that table plus a fixture test (`test/toolchain-detect.test.ts`);
- verifies each tool with its own check (`dotnet --version`, `dotnet workload list`, `node --version`, `docker info`, ...)
  against the version the repository asks for;
- installs what is missing **only if the manager allowed it** ("Install packages and tools"; Docker also needs "Docker"):
  with the OS package manager (apt, dnf, yum, pacman, zypper, apk, brew, winget, choco; Homebrew is also found at /opt/homebrew, /usr/local and on Linux under linuxbrew when PATH lacks it) or the official installer (`dotnet-install.sh`, rustup, bun,
  `npm -g`). Administrator rights come from root, passwordless sudo or the stored sudo password and need "Elevated privileges
  (sudo)" ticked; an installer that needs root is not used without it, and a user-level installer is preferred then.
  Otherwise the report says `needs_access` with what to tick and the manual command;
- **installs the Android SDK** (D6) for MAUI projects that target Android and for native Android projects, at user level in
  `$ANDROID_HOME` (else `~/Android/Sdk`, `~/Library/Android/sdk`, `%LOCALAPPDATA%\Android\Sdk`): the command-line tools
  (downloaded from Google, licences accepted; needs `curl` and `unzip`, a JDK first), `platform-tools`, the platform the
  project targets and the build-tools. Native Android: the platform comes from `compileSdk` in the classic forms
  (`compileSdk 34`, `compileSdk = 34`, `compileSdkVersion 34`, `"android-34"`, with `compileSdkMinor`), the block form
  (`compileSdk { version = release(37) { minorApiLevel = 2 } }` gives `platforms;android-37.2`), a `[versions]` entry of
  the version catalog (`libs.versions.<name>.get().toInt()`), a root `ext`/`extra` value or `gradle.properties`; the
  highest level over the Android modules is installed. A level that cannot be read (a `buildSrc` constant, a variable,
  `preview(...)`) is never guessed: the Android SDK platform check is `failed`, names the build script and what it could
  not read, and says to set the level or install the platform, so the environment is not ready. Build-tools come from
  `buildToolsVersion` (either script form, or the catalog); without it the check is `skipped` ("the Android Gradle plugin
  uses its default build-tools") and nothing is installed. MAUI: the platform from `net8.0-android34.0` or the .NET
  release default, build-tools `<API>.0.0` (the .NET for Android default); a target framework from a property is the same
  `failed` "level unknown". Only with "Install packages and tools" ticked; native Windows gets the manual command;
- **installs the project's dependencies** (D6), once the tools are fine and with "Install packages and tools" ticked, in
  the repository folder and in this table-driven order per stack: Node `pnpm|yarn|npm|bun install`; Python `uv sync`,
  `poetry install`, `pipenv install --dev`, or pip into the project's own `.venv` (`-r requirements.txt`, `-e .`; never the
  system Python); .NET `dotnet restore` (the solution at the root, else the project); Go `go mod download`; Rust
  `cargo fetch`; Maven `mvn dependency:resolve` (or `./mvnw`); Ruby `bundle install`; PHP `composer install`. A step waits
  for its tools. A failing install makes the verdict `failed` (log tail and the command to run by hand in the report);
  without the install right the steps are reported `skipped`. The logs are the same as for the tools;
- reports per tool `ok | installed | missing | failed | needs_access | skipped` and a verdict `ready | failed |
  needs_access`; when a project's environment on a workstation becomes `needs_access` or `failed` the server puts one
  notice on the desk (deduplicated per project and workstation; closed again when it is ready); the last 80 log lines are in the report (Project settings, Development environment) and the full log is in
  `logs/env/<project id>.log` on the workstation. Changing the DevOps access, entering the sudo password or "Check again"
  re-runs it. A tool installed at user level (`~/.dotnet`, `~/.cargo`) is found by the runner through the user bin folders it
  adds to `PATH`; agents in the sandbox see it through the agent toolchains ("Agent toolchains": `~/.dotnet` is found automatically, `aom toolchain add` registers anything else). A missing tool's "How to fix" ends with that registration step, so the Fix-with-DevOps button asks DevOps to install and register it.

**3. Ticked rights are proven.** For every right the manager ticks on a DevOps engineer the runner checks it on the
machine (`rights.verify`, sent when the ticks change and on "Verify now") and the Computers page shows
`verified` or `failed` with the reason and the fix: Docker (`docker info` as the runner user: not installed, permission
denied -> `usermod -aG docker`, daemon stopped), sudo (root, `sudo -n true`, or the stored password with `sudo -S -v`; on
Windows the runner must be elevated), install (a package manager usable with the rights there are) and writable paths.

**4. The sudo password.** Design (open question for the owner): *encrypted in the browser with a key only the runner holds*.

1. The runner creates an RSA-2048 key pair on first start (`<data dir>/secrets/runner-key.pem`, mode 0600 in a 0700 folder)
   and announces the public key and its id (first 16 hex digits of the SHA-256 of the key) in `hello.sudoKey`.
2. The browser fetches it (`GET /api/workstations/:id/sudo-key`), encrypts the password with WebCrypto RSA-OAEP / SHA-256
   and sends only the ciphertext (`PUT /api/workstations/:id/sudo-password`). The server cannot read it. It travels in
   the durable runner command `sudo.set`; when the runner answers, the command payload is emptied. No event carries it
   (`DevOpsSudoPasswordSet` has the key id and whether sudo accepted it).
3. The runner decrypts it in memory, stores the **ciphertext** in `<data dir>/secrets/sudo.enc` (mode 0600), checks it with
   `sudo -S -v`, and registers the plain text with the redaction registry: the runner log, command output and install logs
   replace it with `***`. After a restart it is registered again before the first log line.
4. It is used only through `sudo -S -p ''` with the password on **stdin** (never an argument or environment variable): by the
   toolchain installer, and by the DevOps engineer through `aom sudo -- <command>` (an IPC call to the runner; refused for
   any agent but the DevOps engineer, and only while "Elevated privileges (sudo)" is ticked). The password never enters the
   agent's context. "Forget it" deletes the file.

Limits, stated plainly: the browser trusts the public key the server gives it, so a malicious server could substitute its own
key; compare the key id shown on the page with `guildwise-runner doctor` on the machine if you do not trust the server. The DevOps
engineer is unsandboxed (previous sections) and runs as the runner user, so a prompt-injected DevOps agent can read the
`secrets` folder like it can read `config.json`; the alternative (the OS keychain) is no stronger against a same-user process.
Windows has no sudo: the runner must run elevated and no password is stored.

### Threat model and residual risk

What the layers above protect against: an agent (or a prompt injection that steers it) reading the runner's
`config.json` (runner token, Jira token, provider credentials), other agents' sandboxes and worktrees, the user's SSH
keys and cloud credentials; writing outside its worktree, into the vault, into the repository's hooks or config;
reaching hosts other than package registries from the shell; inheriting `GH_TOKEN`, `SSH_AUTH_SOCK` or cloud keys; and a
manipulated server or project owner steering `git` or `rm -rf` with option-like refs or `..` paths.

Where the runner token lives: in `config.json` (mode 0600) inside the runner data directory, which every agent session
is denied (sandbox `denyRead` and a `Read` deny rule). We did not move it to the OS keyring: the runner needs it
unattended at boot, and a keyring that is unlocked for the runner is as reachable by a same-user process as the file.

**Residual risk, stated plainly.** Agents run as the same OS user as the runner. That is not a hard security boundary.
The DevOps engineer is outside the sandbox altogether (previous section): everything below applies to it in full.
- Anything outside the sandbox boundary runs with the runner user's rights: Claude Code itself, MCP servers, hooks, and
  any command you add to `sandbox.excludedCommands` yourself.
- Without `scrubSubprocessEnv`, a process of the same user can read `/proc/<pid>/environ` of the runner's other child
  processes (it contains other shifts' IPC tokens and the provider credential).
- The sandbox depends on Claude Code and the OS (bubblewrap/Seatbelt) being correct; the permission rules are matched on
  command text and are not a boundary by themselves.
- A same-user local attacker (outside the agent) can read `config.json` regardless.
- The agents of one runner share the package caches under `<data dir>/cache` (see "Shared package caches and .NET"):
  one agent can leave a modified package for another to build with.

**Recommendation:** run the runner as a dedicated, unprivileged OS user with its own home directory and a data directory
only that user can read (`sudo useradd -m aom-runner`, install the service from the section above under that user).
Then even a sandbox escape finds no SSH keys, no `gh` login, no other projects and no personal files. Put Docker access
for tester shifts behind a rootless Docker of that user.

## Vaults: sync and write

(M3 and later)

### Vault sync loop

Every `vaultSyncIntervalSec` (default 300 s = 5 min):

1. **Pull**: `git pull` all vaults
2. **Discover changes**: find local edits from agent shifts
3. **Commit**: stage and commit new files/edits
4. **Push**: `git push` to origin

If a push conflicts, sync pauses and a desk item is posted asking you to resolve it.

### Vault write from shifts

Agents can write to vaults via `aom` commands (BA intake, posting decisions, ratings):
```sh
aom answer --item <id> --text "..."        # writes decision to vault
aom digest --file <...>                    # appends to feed file
```

Vault writes are staged and included in the next sync commit.

### Domain vaults

- **Work vault**: shared with your team
- **Personal vault**: visible only to you
- **Project vault**: shared with project members

A builder on a work-domain card sees only the work vault; personal cards see only personal.

## Capability packs

Owners add skill, persona and playbook packs from git (Settings, Capabilities, Packs). The server pins a commit and keeps the owner's approval; the runner does the git work. Needs runner 0.1.46 (`packs:1`).

- **Where.** `<data dir>/packs/<packId>/repo` (a shallow clone checked out at the pinned commit) and `packs/state.json` (what the server last asked for, so shifts that resume before the server answers still find their skills). Delete a pack in the web app and the folder goes on the next `packs.sync`.
- **Git.** Public repositories over `https`. A private repository over `https` (an access token) or `ssh` (a deploy key), both sealed to this workstation and used for that one pack's fetch only (see "Deploy keys and tokens" below). The runner never uses the user's own ssh keys, ssh agent or git credentials for a pack. The runner runs git with hooks off, no submodules, no LFS, only the `https` and `ssh` protocols (`AOM_PACKS_ALLOW_LOCAL=1` also allows `file` and local paths; tests only) and a minimal environment (`PATH`, `HOME`). No token is ever put in a URL.
- **Nothing runs from a pack.** Files are read as text. Script files (`scripts/`, `.sh`, `.py`, `.js`...) are listed in the review and are removed from what agents are given unless the owner enabled scripts for that pack; enabled scripts only run inside the agent's normal sandbox.
- **Approval and integrity.** A pack is served only when the owner approved exactly the commit that is checked out and the files on disk still hash to the approved content hash (checked on use). Editing a file under `packs/` by hand therefore disables the pack on this workstation until you restore it (the web app shows "files changed").
- **Updates.** "Check for updates" fetches a ref into a second worktree and reports what changed; the pin only moves when the owner accepts.
- **Skills for agents.** A role's `skills` that name skills are written into the agent's own Claude Code config folder (`agents/<id>/claude/skills`) at the start of every shift or chat; an agent with no granted skills keeps Claude Code's skills switched off. Only the granted ones can be used: a hook (`aom skill-guard`) refuses every other skill, including the ones synced to your Claude account.
- **Project repositories.** At the start of a card shift the runner looks for `.agents/skills`, `.claude/skills` and `.claude/agents` in the card's checkout and makes them available to that project's agents.
- **Authored and private packs (0.1.53, `pack-authoring:1`).** An authored pack is a plain folder per revision (`packs/<id>/revs/<sha>/`, `authored.json`); the editor's files arrive sealed to this runner's key (`pack.author.save`) and are checked (text files, layout, limits) before they are stored. A private pack (`visibility private`) is served only to the sessions of its owner (a session turn whose creator is this workstation's user) and to the agents the owner granted it to; any other session, chat or shift on a shared workstation sees nothing of it, in `aom skill list|show`, personas, the capability index and materialised skills. Organization packs authored elsewhere arrive sealed from their author's runner (`pack.bundle.put`) and are stored only if the files hash to the content hash the owner approved. Reads for the editor (`pack.read`) are sealed to a key the browser made for that one read.
- **Deploy keys and tokens.** (0.1.56, `pack-credentials:2`: the credential is sealed `h2` with the pack id, the kind, the host of the git URL and this runner's key id as associated data, and stored with that host; the runner uses it for no other host and refuses a pack whose URL now names another one. The older unbound form is refused: the admin enters the key or token again.) `pack.credential.set` carries a deploy key or token sealed to this runner. It is opened once and written to `packs/.cred/<packId>/key|token` (0600, folder 0700), registered with the redaction registry, and used only for that pack's clone and fetch: ssh through `GIT_SSH_COMMAND` (`-F /dev/null -i <key> -o IdentitiesOnly=yes -o IdentityAgent=none -o BatchMode=yes -o UserKnownHostsFile=<pack file>`; `StrictHostKeyChecking=accept-new` for the first fetch, which records the host key in the pack's own `known_hosts` and reports it once, `yes` ever after), https through a one-shot `GIT_ASKPASS` script (`packs/.githome/askpass.sh`, no secret in it, answers only for the pack's host; the token is in that git process's environment only). Nothing is written to a git config or a URL. The private, loopback, link-local and metadata address blocks apply to ssh hosts too. Delete the folder under `.cred` (or remove the pack in the app) to forget a key.
- **Member opt-in.** A pack the server did not list is not cloned; one assigned to this workstation by another member's admin is listed only after the owner of this workstation accepted it (desk item, or Capabilities). Declining or removing it deletes its folder and credential on the next `packs.sync`.
- **Delegation and child runs (0.1.54, `delegate-grants:1`).** `aom delegate <target> "<task>"` works only for the targets the start message listed (the agent's or the session's grants); `--model` is refused (the target runs on its own model). A child that only reads runs as a chat turn with the parent's worktree as read-only working directory; a child that may edit or run commands runs as a shift-style run in the **same worktree** as its parent, under the intersection of the target's permissions and the parent's (never wider; no commit, push, web, MCP or browser), with its own private home, config dir and instructions. The parent waits inside its `aom delegate` call; children that write take a lock per working directory (one at a time), readers run in parallel. Limits: the grant's time (default 110 s, run the Bash call with a timeout above it), 10 tool calls for a reading child and 80 for a working one, a 15 s heartbeat. Its cost is booked on the parent (`delegate.cost`) even when it failed. A running child reports `run.usage` (kind `delegate`) when the server announced `delegate-grants:1` and is stopped by `chat.cancel` with its id (the provider cap) or when its caller ends. Residual risk: the lock cannot see the parent's own edits, so the instructions tell the parent to run `aom delegate` alone.
- **Native subagents (Claude Code).** Every Claude Code shift, chat and turn (except DevOps and the CEO) has the `Agent` and `Task` tools denied unless the agent holds targets: Claude Code's own subagent types (`general-purpose`, `Explore`, ...) used to be callable on the parent's model whatever the permission mode (verified with 2.1.309). With targets, only those are defined (`--agents <config dir>/agents.json`, the target's model, `tools` narrowed to its profile and the parent's), `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` keeps them in the foreground, and a PreToolUse hook on `Agent|Task` (`aom subagent-guard || exit 2`, config `subagent-guard.json`, own 7 s deadline) refuses any other type and asks the runner (`delegate.guard`), which asks the server before each one starts. After the session the runner reads each subagent's transcript under `<config dir>/projects/*/<session id>/subagents/` and books its tokens as a delegate (`native`); the parent's own reported cost is dropped when it called the tool. Only plain Claude Code models of the account are exposed natively, and only targets whose profile a native subagent can honour exactly (reading, or the parent's own edit paths): the rest stay `aom delegate`. A native subagent has no per-call time limit and no tool-call cap. Other runtimes have no native subagents; Codex, Gemini CLI and opencode use `aom delegate`, the direct-model runtime the `delegate` tool.

### Security review fixes on the runner (0.1.56)

Capabilities announced: `provider-keys:3` (credentials bound to their purpose, organization key generations, reshare on an approval) and `pack-credentials:2` (deploy keys and tokens bound to their pack and host). The server sends keys and credentials only to runners that announce them, so a runner older than 0.1.56 gets 422 `runner_too_old` for those and keeps working for everything else. What has to be entered again after the update: every **organization** provider key (the old stored ones are not used; Settings > Model providers > Replace key), and the deploy key or token of every **private git pack** (Capabilities > Packs > the pack's workstations). A workstation's own provider keys keep working (stored before binding), and are bound the next time they are entered.

- **Provider and backend credentials, organization key generations, reshare approval.** See "Provider keys: workstation and organization".
- **Pack deploy keys and tokens.** See "Capability packs", "Deploy keys and tokens".
- **Gemini and Codex logins.** See "Codex login" (R2 hardening) and "Gemini CLI runtime", Sign-in.
- **Vertex key file.** Removed when a session fails to start, random name, swept at start (see "Claude Code on Bedrock, Vertex AI or a gateway").
- **Organization key use needs an organization.** `ProviderStore.get`, `getBackend` and `configured` take the organization of the run; without one only the workstation's own key is returned. `report`, `reportKeys` and `reportConfigured` (names, models and whose key, never a key) still list organization keys, so the server's resolution and the availability of a runtime are unchanged. One side effect: the model list of an organization-only OpenAI-compatible endpoint is not refreshed from the endpoint in the background (no run, no organization); the models the admin listed are still offered.

### Security review fixes on the runner, part two (0.1.56)

Findings 6, 7, 9, 14 and 16, and decision Q68 (above, "Codex without a shell").

- **Organization endpoints (6).** A base URL an organization admin chose is untrusted on a member's workstation. `orgCredentialEndpointProblem(url, allowList)` (`packages/shared/src/models/private-endpoints.ts`): https to a public address, or an exact entry in the workstation owner's private endpoints (any scheme); loopback is not exempt; metadata and link-local never. It is enforced in the egress proxy (`EgressRoute.orgSourced`: opencode routes of an org-sourced key, checked on every request; `allowPrivateUpstream` is ignored for them), in the direct-model guard (`guardedFetch` with `isOrgUrl`: the address a name resolves to is judged without the loopback exemption) and, for Claude Code backends, by `backendEndpointProblem` / `validateBackendFields(id, fields, { orgSourced, endpoints })`. The workstation's own keys keep loopback (the owner typed it).
- **One address normaliser (7).** `classifyIp` (shared) is the one judge: IPv4, IPv6 in any notation, and the IPv4 an address carries: IPv4-mapped (dotted or hex, `::ffff:7f00:1`), IPv4-compatible `::/96`, NAT64 (`64:ff9b::/96`, `64:ff9b:1::/48`), 6to4 (`2002::/16`), Teredo (`2001::/32`), site-local `fec0::/10`; the worst class wins, a tunnel form never counts as "this machine". The egress proxy, the direct-model guard, the pack URL check and the private-endpoint list all use it; `*.localhost` is always loopback; a listing matches an IPv6 literal however it is written.
- **Egress proxy requests (16).** The allowed ports (80, 443) apply to plain absolute-URL requests too (a listed `host:port` is the exception). A route path with `..`, `.`, an encoded dot, slash or backslash, or a control character is refused (400), and the joined URL must stay on the upstream's origin and under its path prefix.
- **The repository's configuration (9).** The agent's sandbox writes its worktree and the worktree's administrative folder, and the runner (or the owner) runs git there later, so a `core.fsmonitor` or a hook the agent wrote would run on the host. (a) The `.git` file of the worktree and the admin folder's `commondir`, `gitdir`, `config`, `config.worktree` (and, for a plain clone, `.git/config` and `.git/hooks`) are read-only in the harness box (`protectedGitPaths`, bound read-only after the writable binds, so they can be neither rewritten nor replaced) and denied in Claude Code's sandbox settings (`denyWrite`, and `Edit` rules for the file tools). (b) Every git the runner starts gets `-c core.fsmonitor=false -c core.hooksPath=/dev/null -c protocol.ext.allow=never` and `GIT_CONFIG_NOSYSTEM=1` (`GIT_HARDEN_ARGS`, `GIT_HARDEN_ENV` in `git/harden.ts`; `git()`, clone, access, repo create, ssh/plain probes, delivery bundles, the graph's `cat-file`). (c) `git()` refuses a worktree whose `.git` file does not lead to `<repo>/.git/worktrees/<name>` outside the working folder whose `commondir` leads to that repository and whose `gitdir` leads back (`gitPointerProblem`; exit 128, "refusing to run git"). `safe.directory` is deliberately not widened. Proved by `git-harden.test.ts` (a real fsmonitor and a real hook do not run; the real bubblewrap box cannot rewrite or remove the pointers and still commits). Claude Code's sandbox has the same exposure and now carries the same denies; the Codex native profile (macOS) is unchanged.
- **Submodules and nested repositories (1.7.0).** A repository inside the worktree is agent-made content (`git init x && git add x`), and a submodule's own repository (`<git dir>/modules/<name>`) is writable by the agent because it commits there. Git reads such a repository's `config` whenever it runs inside it, and a `filter.*.clean`, a diff driver or `remote.<n>.uploadpack` there is a program started on the workstation, outside the sandbox. Confirmed with git 2.53 before the fix: `git status`, `git diff`, `git add -A`, `git commit -a`, a non-quiet `git checkout` and a `git fetch` that brought a moved pin, run in the superproject with the earlier hardening, all ran a nested repository's program; an agent-written `.gitmodules` (`ignore = none`, `fetchRecurseSubmodules = true`) switches the looking-inside back on over any configuration default. The rule now: **the runner never runs git inside a submodule or a nested repository of a worktree, and no superproject command it starts does either.** (a) `GIT_HARDEN_ARGS` sets the defaults (`diff.ignoreSubmodules=dirty`, `submodule.recurse=false`, `fetch.recurseSubmodules=false`, `push.recurseSubmodules=no`, `diff.submodule=short`, `status.submoduleSummary=false`). (b) `git()` adds the option forms `.gitmodules` cannot override (`withSubmoduleGuards` in `git/git.ts`): `--ignore-submodules=dirty` on status and diff, `-q` on checkout and switch (no local-changes report), `--no-recurse-submodules` on fetch and pull, and an exclude pathspec for every gitlink on `git add` (the add is refused when the index cannot be read). A superproject therefore compares a submodule's commit with its pin in-process: a moved pin still shows, uncommitted content inside a submodule does not, and the leftovers commit never stages a pin (an agent that changes a pin commits it itself, in its sandbox). (c) Where the runner needs a submodule's commit (the drift check at a report, the dirty-at-start snapshot) it reads `HEAD` from the repository's files (`headShaFromFiles`); a submodule off its pin is reported to the agent with the one command that puts it back (`git -C <path> checkout <pin>`), which the agent can run in its sandbox - the runner no longer resets it. (d) The sandbox also keeps `config`, `config.worktree` and `hooks` of the submodule repositories that exist at launch read-only (`protectedGitPaths`), for the owner's and the DevOps engineer's own git. Known limits: a file a read-only role leaves inside a submodule's checkout is not seen by the guard (it cannot reach the card branch); deploy and run checkouts still run `git submodule update` on the branch's `.gitmodules`. `apps/runner/test/git-submodule-exec.test.ts` runs real git against a nested repository whose programs leave a marker file, with controls showing plain git runs them.
- **Native subagents (14).** (a) A running native subagent's transcript is read incrementally (`readNativeSubagentUsage` keeps an offset per file) every five seconds and reported as `run.usage` of its delegate, so the organization key's live cap sees it; the server's stop (`chat.cancel` with the subagent's id) stops the parent session the subagent lives in (`DelegateRunner.attachNative`, `stopDelegate`). (b) Each native delegate's server row is kept alive with `delegate.heartbeat` (it used to lapse after 45 s on a long call, which also freed the per-caller count). (c) A journal (`<runner root>/native-pending/<caller>.json`: caller, config dir, session id, the delegate ids) is kept while a session with subagents runs; at the next start `startNativeRecovery` books what the transcripts hold (`delegate.cost` is idempotent by id) and removes it. The server keeps a released delegate's row for two days for exactly this (`released_at`), and `delegate.cost` requires the row. (d) `aom subagent-deadline` fails closed: a marker or state folder it cannot read refuses the tool call; `subagent-guard` refuses to start a call whose marker it cannot write (markers are written whole and renamed). The markers live in the Claude config dir, which the shell sandbox cannot write (not in `allowWrite`); the finding's "writable from the shell sandbox" is not so for Claude Code's sandbox as built.

## Project graphs (the code map)

The project graph is a derived index of a repository's code and docs: the "code map" that agents query with `aom graph`.
It is built on the workstation that holds the clone, kept in the project vault, and never sent to Guildwise HQ. Design:
`docs/design/project-graphs.md`. Architecture: `docs/ARCHITECTURE.md` section 36. Code: `apps/runner/src/graph/`.

### What the indexer reads and skips

- It needs a clone with an `origin` remote on this workstation. It reads the commit through the git object store
  (`git ls-tree`, `git cat-file --batch`), never the working tree. It calls no model and makes no network request.
- Skipped before any file is read: sensitive names (`.env*` except templates, keys and certificates, credential-like data
  files, `.ssh`, `.aws` and similar folders), vendored and build folders (`node_modules`, `vendor`, `dist`, `bin`, `obj`,
  `.venv`, `venv`), binaries, generated files, and files over 1 MB.
- Code: TypeScript and TSX, JavaScript, Python, Go and C# give symbols, imports and calls. Other languages give file and
  module nodes only. Markdown gives headings and links.
- Each link has a confidence: `EXTRACTED` (an import that resolves exactly), `INFERRED` (a call matched by name inside the
  imported files), `AMBIGUOUS` (2 to 5 candidates, all listed). No candidate, or more than five, means no edge.
- The same commit, indexer version and grammar versions give the same bytes. A file that fails to parse drops its symbols
  and is counted in the manifest; the rest of the graph is kept.

### Where the graph is stored

The project graph is the `graph/` folder inside the project vault folder. The organization graph is `org/graph/` inside the
organization vault.

```
graph/
  manifest.json                       schema and indexer versions, repo keys, commits, counts
  modules.md                          navigation summary: top modules, entry points, card counts
  work.md                             card and merge references per module (no bodies)
  repos/<repoKey>/<module>.jsonl      nodes and edges of one module, sorted by id
  repos/<repoKey>/_edges.jsonl        links between modules
  repos/<repoKey>/_work.jsonl         merge (card) links to modules
  repos/<repoKey>/communities.json    module clusters and their labels
```

- `repoKey` is the first 12 hex characters of the SHA-256 of the normalised remote URL. Ids use paths relative to the repo
  root, so they are the same on every machine.
- The files are sorted and written only when their bytes change. An unchanged commit writes nothing, so it makes no vault
  commit.
- Above `maxExportNodes` (default 50,000) the vault keeps `modules.md`, the manifest and the module-level shards. Symbol
  shards stay in the local cache.
- Local cache: `<data dir>/graph-cache/<repoKey>/`. It holds per-file facts keyed by blob id and can be deleted; the next
  index rebuilds it.

### When it is (re)built

- `graph.index` runs when a workstation that holds the clone connects and the project has no graph yet, when the server
  requests one, and on **Index again** in project settings.
- `graph.update` runs when a card merges. The runner diffs the indexed commit against the merge commit, parses only the
  changed files and rewrites only the shards that changed. A force-push or rebase that removes the indexed commit from
  history causes a full re-index.
- Communities are recomputed every 10th merge. Between those, `communities.json` keeps the last result.
- Conflicts in generated `graph/` files during vault sync are resolved by the runner (the remote side wins, then the graph
  is rebuilt from the clones). They never raise a desk item.

### Local vaults

A vault with storage `local` is a plain folder at `<data dir>/vaults/<vaultId>`, marked by a `.guildwise-local-vault` file (a `.aom-local-vault` written by an older runner is still recognised). It has
no remote, no sync and no commits.

- The runner logs one warning per folder: the folder is not synced, so the owner backs it up. If the folder sits under
  OneDrive, iCloud Drive, Dropbox or Google Drive, the warning names that tool. The runner never runs `git init`.
- Only the workstation that holds the folder can read the graph. Other workstations get no graph unless they hold the vault.
- When a git repository is registered for the vault, the runner moves the folder aside as `<vaultId>.was-local-<timestamp>`
  (kept, not deleted) and clones the repository in its place.

### Organization graph

Built by the runner on the workstation that holds the organization vault, as `org/graph/`: `projects.jsonl` (project names,
area names and package names; no symbols, files or lines), `links.jsonl`, `drafts.md` and `manifest.json`. Links derived from
code are drafts. They stay on the workstation and count for routing only after the owner asserts them (see the Project
links tab in `docs/USER-GUIDE.md`). `aom ceo route` reads this graph (see "The CEO shift").

### Turning it off

Server setting `AOM_PROJECT_GRAPHS` (default on). When it is off, new projects get no vault from the graph code, nothing is
indexed, no graph is offered to agents, and the organization graph is not built.

### Parser and bundled grammars

- Parser: `@vscode/tree-sitter-wasm` 0.3.1 (MIT), pinned exactly as a devDependency in `apps/runner/package.json`. It is the
  tree-sitter runtime as WASM, so there is no native module and no install script.
- Grammars: TypeScript, TSX, JavaScript, Python, Go and C# (all MIT).
- `apps/runner/tsup.config.ts` runs `scripts/copy-grammars.mjs` after every build. It copies these into `dist/grammars/`:
  `tree-sitter.cjs` (the runtime; `.cjs` because the runner package is `type: module`), `tree-sitter.wasm`,
  `tree-sitter-typescript.wasm`, `tree-sitter-tsx.wasm`, `tree-sitter-javascript.wasm`, `tree-sitter-python.wasm`,
  `tree-sitter-go.wasm` and `tree-sitter-c-sharp.wasm`. Nothing is fetched at install time.
- Licences: `apps/runner/THIRD_PARTY_NOTICES` lists each shipped file with its origin, copyright and licence text. The copy
  script also places it at `dist/THIRD_PARTY_NOTICES`, so the release tarball carries it at its root. Update it when a grammar
  is added or changed.
- Size: the packaged grammars add about 3.4 MB to the runner tarball.

### Checking a packaged runner

```
guildwise-runner graph-check <repo> [--out <dir>]
```

Indexes a clone into a scratch folder (or `--out`) and prints the file, node, edge and module counts, the time and the commit.
It writes no vault. It exits 1 when the parser fails on any file. On the reference laptop (2026-10-19) a cold index of this
repository (2,176 files) took about 6 s and gave 12,300 nodes and 27,300 edges in 8 modules.

## Deploys from a delivery recipe

A project in **Recipe** delivery mode deploys by a script in its project vault (`<folder>/delivery/`, see the user guide, "Deploying
with a recipe"). The runner announces the `delivery:1` capability and does three things for it, all as deterministic code (no model):

- **`recipe.inspect`**: reads `delivery/` of the project vault at a commit (`git ls-tree` and `git cat-file`, never the working tree;
  a local vault folder is read as it is), computes the content hash, parses `recipe.yaml`, lints it (a secret in a file, a missing or
  non-executable script) and reports the result. It reports kinds ("a private key"), never the secret.
- **Guided deploy setup (`deploy-setup:1`).** Two more durable commands and one `aom` verb (design: `docs/design/deploy-run-ux-design.md`
  sections 4 and 6). **`recipe.write`** replaces `<folder>/delivery/` with the files the server compiled from `setup.json`
  (`packages/shared/src/delivery/setup-compile.ts`) in one commit (a local vault is rewritten in place), carrying over the
  hand-written scripts named in `keep`; it refuses a path outside `delivery/`, a file the secret scan flags, and files that
  do not hash to `expectedHash` (what the preview showed), then reports what `delivery/` holds now like `recipe.inspect` (which
  also returns the parsed `setup.json`, so the server can find scripts edited by hand). **`deploy.probe`** (`delivery/probe.ts`)
  answers fixed read-only questions, never a free command: scope `local` (`docker version`, `docker compose version|ls`,
  `docker ps` with compose labels, `docker volume ls`, each compose file reduced to structure, backups next to it, a GET of the
  hinted addresses), `ssh_hosts` (the non-wildcard `Host` aliases of `~/.ssh/config`, text only, each tested with
  `ssh -o BatchMode=yes -o StrictHostKeyChecking=yes`) and `ssh_target` (one `ssh` running the bundled read-only script
  `probe-remote.ts`, with only key names of `.env` files and the value of keys that name an image). Results are names and shapes:
  never a secret value, a private key or a compose `environment:` value; a changed host key is a hard stop (`ssh_host_key_changed`)
  with no override; the whole probe has a 60 s budget and a 64 KB report. **`aom deploy probe --local | --ssh-hosts | --host
  <alias> [--dir D] [--compose-file F] [--url U]`** (DevOps, in a scan) runs the same probe through IPC. The scripts `compileSetup`
  generates run unchanged through `deploy.exec`; `generated-scripts.test.ts` runs them against fake docker/ssh/curl.
- **Guided connect, dedicated keys and server preparation (`deploy-connect:1`, v2).** Five more durable commands (design: section
  7.4 and 8). Keys live in `<data dir>/keys/deploy/<target id>/` (`id_ed25519` 0600 in a 0700 folder, its `.pub`, an `ssh_config` that
  is passed to ssh with `-F`, a `known_hosts` of its own with the one host key the person confirmed, `meta.json`); a key made before
  its target exists sits under `pending/<ref>` for up to a week. Nothing here edits `~/.ssh`. **`deploy.hostkey`** runs `ssh-keyscan`
  and returns type and SHA256 fingerprint (it trusts nothing). **`deploy.key`** makes (or finds, never replaces) the ed25519 key with
  the comment `guildwise-deploy:<id>:<computer>` and returns the public half. **`deploy.connect`** (an envelope command: the sealed
  value is a password or key file, hybrid RSA-OAEP + AES-GCM, `h1.` format, expires after 10 minutes, emptied once answered) pins
  exactly the confirmed fingerprint, appends the public key to the server's `authorized_keys` once with `grep -qxF` and a dated copy
  (`authorized_keys.guildwise-bak-<time>`), by `SSH_ASKPASS` with `SSH_ASKPASS_REQUIRE=force` (OpenSSH 8.4+, else the copy-paste
  option) for a password (in the environment of that one ssh process only), a 0600 temp file for a key file, the person's own alias
  (`-F <their config>` only when given) for "also add a dedicated key", or not at all for a pasted key; then tests the new key in
  BatchMode. The password, passphrase and key text are registered with the redaction registry for the call and never logged.
  **`deploy.revoke`** removes the line of ONE key whose comment starts `guildwise-deploy:` (by its public key, dated copy first);
  never its own key, never a line it did not add. **`deploy.prepare`** is a closed list (`install_docker`, `create_dir`,
  `write_compose` from the project's checkout, `caddy_site`, `start_services`), every action idempotent, `dryRun` changes nothing, each
  reports `done|skipped|would|failed`; the server scripts are fixed POSIX shell passed to ssh as a base64 argument with quoted
  positional arguments. `deploy.exec` exports `AOM_DEPLOY_SSH="ssh -F <config>"` for a target this computer holds a key for (the
  generated scripts use it), `deploy.probe` scope `ssh_check` is the cheap reachability look (the server asks for it by itself daily and after a failed deploy only for targets connected through the guided flow, i.e. with a managed `ssh_config`: `IdentitiesOnly yes`, `IdentityAgent none`; a target on the person's own alias is checked only by the Check connection button or by a deploy), and a DevOps scan's `aom deploy
  probe` result is also reported to the server (`deploy.probe.record`). Tests: `deploy-connect.sshd.test.ts` runs all of it against a
  real sshd container (skipped without Docker), `deploy-prepare.test.ts` against fake docker/systemctl/caddy.
- **Read-only scans are an allowlist (v1a review).** In a `run_scan` or `deploy_scan` shift the guard allows only listed read
  commands with an exact list of flags per command (an unknown flag or abbreviation is refused; `$`, backticks and `<(` are refused;
  credentials, `.env` files and the runner's `secrets`/`keys` cannot be read; no web tools), refuses shells, interpreters, wrappers and every redirect to a file, and limits
  Edit/Write to the shift's scratch folder; the shift carries `devops.scanKind` so a scan whose brief cannot be built fails instead
  of running unrestricted.
- **`deploy.exec`**: runs an approved deploy. It re-exports `delivery/` at the approved commit into `<data dir>/deploys/<run id>/recipe`
  and **recomputes the hash; a mismatch refuses** (`hash_mismatch`). It resolves the secrets the recipe names from
  `<data dir>/secrets/deploy.json` (mode 0600; sealed by the browser to this runner's key, the same way as the test accounts of a
  target), else from the recipe's `envFile` (a `KEY=value` file you keep on this machine); a missing one refuses the run
  (`missing_secret:NAME`). It prepares a clean checkout of the commit (a detached git worktree of the repository clone, removed
  afterwards), runs the script in its own process group with the recipe's timeout, with your own environment minus the runner's
  `AOM_*` settings plus `AOM_DEPLOY_COMMIT`, `AOM_DEPLOY_CHECKOUT`, `AOM_DEPLOY_ENV`, `AOM_DEPLOY_TARGET`, `AOM_DEPLOY_HOST`,
  `AOM_DEPLOY_APP_URL`, `AOM_DEPLOY_DRY_RUN` and the secrets. Then the health check (a web address polled until it answers, a port,
  or a line in the script's output) and the smoke script. The log is `<data dir>/logs/deploys/<run id>.log` with secrets hidden. A
  refusal or a failed deploy is an answer, never a retry; the same command delivered twice runs once.
- **`aom recipe save`** (the DevOps engineer, in a recipe request): copies a scratch folder into `<folder>/delivery/` of the vault
  (a git vault: one commit, pushed; a local vault: rewritten in place) and reports the new hash. A folder that holds a secret, a
  symlink or no `recipe.yaml` is refused.

- **Moving to a new server (`deploy-move:1`, v3).** One durable command `deploy.move` with a step per command (design J6): `check`, `copy_config`,
  `copy_image`, `start_database`, `stop_and_backup`, `restore`, `start_app`, `restart_old`, `retire_keys`. The server builds the payload from the
  approved guided setup (compose file, app and database services, backup folder, health path) and chains the steps; the computer is stateless
  between steps. It signs in to BOTH servers with the sign-ins it has (a target's managed `ssh_config`, else the person's own config named with
  an explicit `-F` and `UserKnownHostsFile`: OpenSSH reads `~/.ssh/config` through the account database, not `$HOME`, so every ssh call
  names its config) and moves data as streams through itself, never to disk: the compose file and `.env`/`env_file` files (written 0600 on the
  new server, never over a different file: `config_differs`), the image (`docker save | gzip` to `gunzip | docker load`, skipped when present),
  and the database (the last backup is made on the old server with the app stopped, dated in the backup folder and kept; it is streamed into
  an EMPTY database in one `--single-transaction` psql, `new_database_not_empty` otherwise, and the table counts of both databases must match).
  A step that stops the old app puts it back by itself when its own work fails (`oldAppRunning` in the answer); a failed `start_app` leaves the
  old app stopped (the data is on the new server) and the person chooses Try again or `restart_old`. `retire_keys` removes every line whose
  comment starts `guildwise-deploy:` after a dated copy (atomic: copy, filter, rename) and nothing else. Nothing is ever `down`, removed,
  pruned or deleted on either server. Answers carry plain-words checks and counts, never a value. Tests: `deploy-move.test.ts` (fake ssh and
  docker, hermetic: a fake `ssh` first on PATH) and `deploy-move.sshd.test.ts` (two real sshd containers with a fake docker and a real httpd).
- **Scan shifts run in the OS sandbox.** A "Scan with DevOps" shift is the one DevOps session that is sandboxed: the clones are read-only with
  their settings files (`.env*`, keys) left out of what the shell sees, the scratch folder is the only writable place, credential folders,
  the runner's data, Windows user folders and the Docker sockets are masked, and the shell has no network. It is refused (fail closed) when
  bubblewrap is not available, whatever the runner's sandbox mode says. The command guard stays as a second layer. A scan probes only its
  project's own servers (`aom deploy probe --target <name>`).

The script runs as you, on your machine, outside the Claude sandbox: that is the point of a recipe (Docker, ssh, a remote host).
What protects you is that it only runs the exact version you approved, only when its gate holds and only when the recipe's releaser
(you, an Admin, or the CEO where the recipe names it) says so. `aom deploy run|trial|status` only ask the server.

## Simulated workstation

A simulation organization (see `docs/ARCHITECTURE.md` section 33) has no workstation of yours. The server pairs one for the Owner and runs a normal runner process on the server itself: mock runtime only (`--mock`, `AOM_RUNNER_MOCK=1`), its own data directory `AOM_SIMULATION_DIR/<org id>/runner`, repo root `.../repos`, and local bare "origin" repositories `.../origin`. The pace is `AOM_MOCK_STEP_MS` (100, 1500 or 5000 ms for fast, normal and slow) and `AOM_MOCK_CHAT_TOKEN_MS`. Chat replies come from `AOM_MOCK_REPLIES_FILE`, a JSON map whose keys are an exact message, a `/regular expression/flags`, or `*` for the default; a value is a reply or a list of replies (`{name}` is the agent, `{message}` the user's text). The same file format is used for the training video. `ANTHROPIC_API_KEY`, `GH_TOKEN` and `GITHUB_TOKEN` are blanked in its environment. It needs `git` and the built runner on the server (`AOM_SIMULATION_RUNNER_BIN`, or the packaged release in `AOM_RUNNER_RELEASE_DIR`, which the server unpacks once).

## Integrations (connect from the web)

The Integrations page (`/settings/computers/<id>/integrations`) lists every integration of a workstation as a tile (Claude Code, GitHub,
GitLab, Bitbucket Cloud, Azure DevOps, SSH keys, Jira, MCP servers) with its status and the actions Connect, Replace, Test and
Remove. The kinds, methods, fields, scopes and help steps come from one registry (`packages/shared/src/integrations/registry.ts`); a
runner adapter per kind (`apps/runner/src/integrations/`) does the work. Needs runner 0.1.11 or newer; an older runner shows its
state read-only and the page says which command to run instead. Every command-line path stays (`git-connect`, `jira-connect`,
`auth`) and uses the same adapters, so the page and the terminal agree and a change made in one shows in the other within seconds.

**How a secret gets from the browser to the runner.** The browser seals the values with the runner's public key (the key whose id
`guildwise-runner doctor` prints, shown on the page): a random AES-256-GCM key encrypts the fields, RSA-OAEP-256 wraps that key, and the
authenticated data binds the envelope to one workstation, request, kind, instance and operation. The server relays the ciphertext
in the durable command queue and cannot read it; it empties the payload when the runner answers (or after ten minutes) and never
logs it. The runner opens it, refuses an expired envelope (10 minutes), one already used (the seen refs survive a restart), another
key id and one moved to another request, checks the values with the provider and saves them only when the provider accepts them.
An active, malicious server could still serve altered page code or swap the public key: that is why the key id is shown in both
places and why you can turn web connect off.

**Local policy** (`config.json`, `integrations`; commands below):
- `guildwise-runner integrations` lists the status of every integration (the same facts the page shows) and the policy.
- `guildwise-runner integrations allow-web off|on` refuses (or accepts again) every credential and sign-in submitted from the web on this workstation. Test stays allowed.
- Machine-wide logins (`~/.claude`, `gh`, MCP sign-ins) belong to the whole machine, not to one pairing. From the web they can be changed only by the machine's primary pairing (the first one, or the one named with `guildwise-runner integrations machine-admin <pairing>`); `machineScopeFromWeb: "never"` in `config.json` turns that off completely. The tile shows why an action is disabled.

**Claude from the web.** "Sign in with your Claude subscription" runs `claude setup-token` in a pseudo-terminal made with `script(1)`
(Linux and macOS; native Windows has none, so the tile shows the command). The page shows the sign-in link; the owner signs in
at claude.ai and pastes the code the Anthropic page shows; the runner writes it to the CLI, captures the year-long token it
prints, stores it in `secrets/claude.json` and switches that workstation to `oauth` mode without a restart. Agents then get
`CLAUDE_CODE_OAUTH_TOKEN` and no longer depend on the refresh token of `~/.claude`. Plugin MCP sign-ins are still passed to
agents as private copies. The token never reaches the server. A subscription token is for individual use. Output the runner does not
recognise ends the sign-in as failed with the command to run in a terminal; it never hangs (limit: 10 minutes, two sign-ins at a time).

**MCP servers from the web.** `claude mcp login <server key> --no-browser` prints the provider's authorization link and asks for
the redirect URL. The page shows the link (with its host) and a field. After signing in the provider redirects to
`http://localhost:<port>/callback?...`: if the browser is on the workstation itself, the CLI also listens there and finishes by
itself; otherwise that page does not load, which is expected: copy the whole address and paste it into the field (up to three
tries; a wrong address is asked for again). Limits: claude.ai connectors and hand-added servers are not listed; a provider that needs
the redirect delivered another way needs "on the workstation run `claude`, `/mcp`, Authenticate".

**GitHub, GitLab, Bitbucket Cloud, Azure DevOps, Jira.** GitHub: a device code (`gh auth login --web`, the code and link shown on the
page) or a classic token handed to `gh auth login --with-token` on stdin, then `gh auth setup-git`. GitLab, Azure DevOps and
Bitbucket Cloud: the token goes through the same `saveAndVerify` as `git-connect` (`secrets/git-tokens.json`); the GitLab tile also
shows the scopes and expiry from `personal_access_tokens/self`. Jira: base URL, e-mail and a classic API token, checked with
`GET /rest/api/2/myself` (scoped Atlassian tokens need the `api.atlassian.com` route and are a later phase).

**Files.** `secrets/claude.json`, `secrets/integration-seen.json`, `logs/integrations.jsonl`, `tmp/integrations/` (the working
directory of the sign-in CLIs, never a repository). **Protocol:** runner messages `integrations.report` (every status, plus the
policy) and `integration.session` (progress of a sign-in; acked), `hello.integrationsVersion`; server commands
`integration.connect|begin|input|cancel|test|remove`. Recorded transcripts of the real CLIs (claude 2.1.299, gh 2.102) are the
fixtures under `apps/runner/test/fixtures/integrations/`; Claude's screens can change between versions, so the matchers live in
one place each (`claude-code.ts`, `mcp.ts`, `github.ts`) and a version bump should re-run `claude setup-token` once to check them.

### Journey webhook calls

The runner command `journey.webhook.call` (`apps/runner/src/outbound-delivery/journey-webhook.ts`) sends the outbound call of a journey `webhook_call` step. Header values and signing secrets are not in the journey: the step names a credential and the runner reads it from the sealed file `secrets/webhooks.json` on the workstation. The server never holds them. The call has a timeout, follows no redirects and answers the status and a short error to the server, never the response body. There is no screen yet that writes `secrets/webhooks.json`.

### AI sign-in from the app (no terminal)

The **Sign in to your AI** page drives these runner paths. None of them opens, copies, links or writes the logged-in user's
`~/.claude` or `~/.codex`:

- **Found sign-ins.** In `current` runner-user mode the runner runs `claude auth status --json` and `codex login status` as
  the user (login variables removed) and reports provider, e-mail and plan on the main account's status (`found`). In
  `dedicated` mode it reads `<data>/found-sign-ins.json`, written by a process of the logged-in user (the terminal installer
  now, the Guildwise app later): a JSON list of `{provider: "claude-code"|"codex", label?, plan?, checkedAt, source}`. The
  file is untrusted: at most 4 KB and 4 entries, labels of at most 120 printable characters, entries older than 30 days
  dropped, other fields ignored.
- **The runner's own main sign-in.** `dedicated`: Claude `claude auth login --claudeai` in the runner user's own home (its
  `~/.claude`); Codex `codex login --device-auth` in the runner's `~/.codex`. `current`: Claude `claude setup-token` (the
  token goes to `secrets/claude.json`); Codex logs in to the runner-owned folder `<data>/accounts/codex-main` (owner marker),
  saved as `runtimes.codex.loginDir`. Before a Codex login the runner writes `cli_auth_credentials_store = "file"` into that
  folder's `config.toml`, only in a folder it owns. The status names the method (`signInMethod`).
- **Install** (`integration.install`, Claude Code or Codex, main account only): `npm install -g --prefix ~/.local <package>`
  with the npm next to the runner's own Node, as the runner user, 10-minute limit, one at a time. Codex is pinned to the
  version the runner was verified with; Claude Code is installed unpinned, as the terminal installer does. Never under the
  toolchains root. Afterwards `runtimes.<runtime>.bin` points at the new program and Codex is registered at once (no
  restart). The status of a missing runtime says `installable`.
- **Codex API key** (`api_key`): `codex login --with-api-key` in the runner's own Codex folder, the key on stdin only. Only
  the last 4 characters (`keyEnding`) leave the runner; Claude API keys report the same.

## Credentials and secrets

**Credentials stay on the machine:**
- Runner token: stored in `config.json` (mode 0600); agents are denied the data directory (see the threat model)
- Claude token or API key: `secrets/claude.json` (mode 0600; written by the Integrations page and `guildwise-runner auth`; `config.json` is the fallback)
- Claude credentials: stored in the agent's `CLAUDE_CONFIG_DIR` (mode 0700) as a copy of your `~/.claude/.credentials.json` (or of an additional account's `<configDir>/.credentials.json`; the sandbox denies reading the real file to shell commands; Claude Code itself reads it). Token accounts keep their token in `secrets/claude-accounts/<key>.json` (mode 0600)
- Jira token: stored by `guildwise-runner jira-connect` in `secrets/jira.json`, sealed with the runner key (mode 0600, directory 0700; an older `jira` block in `config.json` is still read); agents are denied `secrets/` and never see it; only connected / not connected / refused is reported to the server
- Git hosts: the `gh` / `glab` logins, or tokens saved by `guildwise-runner git-connect` in `secrets/git-tokens.json` (sealed with the runner key, 0600); only connected / not connected is reported to the server
- Vault SSH keys: used from machine's SSH agent or keyfiles

- Values typed on the Integrations page travel sealed (see below); `secrets/integration-seen.json` holds the refs of used envelopes (no values); `logs/integrations.jsonl` records who changed what (time, kind, operation, result; no values)

**Nothing leaves the runner:**
- Credentials are never sent to the server
- Vault content stays local (only commits/pushes pushed to origin)
- Session transcripts stay in the agent's sandbox

## Testing and smoke tests

### Test environment check

A tester shift needs something to test against. Two cases:

- **A test environment for the card** (integration tests are on for the project, runner capability `runs:3`): the server starts the card's commit on this workstation before it hands the card to a tester (section "Integration tests by the tester" below). `shift.start` then carries `brief.environment`; the runner checks that environment is `healthy` on this workstation and rejects the shift with `environment_not_ready` / `run_failed` when it is not (the server then asks the DevOps engineer and parks the card). Docker is not checked.
- **No environment** (the project has integration tests off, a runner without `runs:3`, suite and regression cards): as before. Before a tester shift starts, the runner checks that Docker is installed and responsive (`docker info`).

**`.aom/test-env.json` is retired** (design D12): the runner no longer reads it. The health check comes from the run plan (Environments > Your app); the file can be deleted from the repository.

**Mock mode** (testing): the card's `fields.mockEnv` field names a problem (`"docker_missing"` or `"app_not_deployed"`). The mock persists the problem in `.aom-runner/mock-state/` until fixed by mock DevOps.

### Unit and integration tests

Run the test suite (uses the in-process fake server):
```sh
pnpm --filter @aom/runner test
```

Where the runner suite puts its temp folders (`apps/runner/test/tmp-root.ts`):

- `tmpdir()` folders go under a per-run `aom-vt*` root in the system temp dir, one folder per test file, removed when the
  file and the run end.
- Folders that must lie outside every tmp root (binary homes, ceiling roots, box homes: the bare-binary rule refuses a
  binary under `/tmp`, the system tmp, the agent tmp root and the runner data dir) go under the test root:
  `$AOM_TEST_TMP` when it is set to an absolute path, else `~/.aom-test`. The runner's check sandbox sets
  `AOM_TEST_TMP` for handoff and regression unit runs (see "Handoff checks", "Test temp root in unit runs"); a developer
  machine, CI and a tester shift leave it unset and use `~/.aom-test`. A developer can point it at any absolute folder
  outside the tmp roots.
- Each such folder has an owner pid file and is removed after its file and the run; a killed run's folders are swept
  after 6 h. The old `~/.cache/aom-runner-tests` folder is swept only when `AOM_TEST_TMP` is unset, so a sandboxed run
  never touches the account home.

### Smoke test (real Claude)

Spends tokens; requires Claude credentials:

```sh
export AOM_CLAUDE_SMOKE=1
export CLAUDE_CODE_OAUTH_TOKEN=...       # or `claude setup-token`, or omit for local login
export AOM_CLAUDE_SMOKE_MODEL=haiku      # optional (default opus)
pnpm --filter @aom/runner test:smoke
```

Runs one real builder shift on a toy repo and asserts a handoff was recorded.

## Troubleshooting

### Check runner status and logs

```sh
guildwise-runner status                         # shows process and connection state
guildwise-runner doctor                         # checks prerequisites
tail -f ~/.aom-runner/logs/runner.log     # watch runner events
tail -f ~/.aom-runner/logs/shifts/*.jsonl # watch specific shifts
```

### Runner is not connecting

1. Check `guildwise-runner doctor` output for server connectivity
2. Verify `config.json` has the correct `serverUrl`
3. Check the server is running: `curl https://aom.example.com/api/health`
4. Check the firewall allows WebSocket connections to the server

### The Claude login: expiry, pause and resume

Interactive Claude Code logins (`claude` then `/login`, kept in `~/.claude/.credentials.json`) can expire. Symptom in a
shift log: `Failed to authenticate: OAuth session expired and could not be refreshed` (an error result, 0 tokens).

- **Detection.** The runner recognises such a failure in the stream result, an assistant message flagged as an
  authentication failure, or the stderr of a failed session ("Please run /login", "OAuth refresh token is no longer
  valid", `authentication_error`, 401 `invalid_api_key`). It marks that account `expired` (main, or the additional account
  the shift ran on) and reports it (`runtimes.report`, `accounts[]`; main also in the top-level `auth` field). An expired
  account is unusable: the project's tickets fall back to main or pause, and main-only work pauses only if main itself is out.
- **The failing shift** is returned as `shift.rejected` with the reason `auth_expired`, not as a crash: the card goes back
  to the queue without penalty (not counted by the loop breaker, back-off or the digests), with a note on the card.
- **Notice.** The server raises one desk notice for the workstation's owner and e-mails once: *Claude login expired on
  <workstation>: run `claude` then `/login` on that machine (or `claude setup-token`)*. The Computers page shows it too.
  (There is no push-notification channel yet; the e-mail is the out-of-app notification.)
- **Probe and resume.** While expired, every 3 minutes (`authProbeMs`) the runner runs `claude auth status --json` and then
  one minimal `claude -p` call (one turn, the smallest model). When it works the runtime is reported available again,
  dispatching resumes and the server closes its notice by itself. The state is kept in `claude-accounts-state.json`, so a
  restart does not forget it. For an additional account (see "Claude accounts") only that account is paused.
- **Why it expired so often, and the fix.** Agents used to get `.credentials.json` as a **symlink** to the machine's file.
  Every agent's Claude Code refreshes the access token on its own and the refresh token rotates, so concurrent agents
  raced each other: an atomic rename by one replaced the link, leaving its refreshed token in an agent directory and the
  others holding a refresh token that was already used. Now each agent session gets a **private copy**, made under a
  runner-wide lock (`claude-credentials.lock` in the data directory). When the machine's access token expires within 10
  minutes, one refresh probe runs under the lock first, so agents start with a fresh token. After the session, a copy whose
  `claudeAiOauth.expiresAt` (or a plugin sign-in in `mcpOAuth`) is newer than the machine's is written back atomically,
  under the same lock; nothing older ever overwrites. The files stay mode 0600, token values are never logged.
- **Most robust: a long-lived token.** Run `claude setup-token` once and set `"authMode": "oauth"` and `"oauthToken"` for
  the runtime (see "Setting credentials"). The token is passed to agents as `CLAUDE_CODE_OAUTH_TOKEN`; no credentials file is
  shared (only the `mcpOAuth` entries of granted servers are copied), so nothing races or rotates. If that token is
  revoked the same detection, pause and resume apply.

### The model usage limit: pause until it resets

A Claude subscription has a session limit (5 hours) and a weekly limit. When one is hit every shift would fail
(`You've hit your session limit · resets 6pm (Africa/Johannesburg)`, `5-hour limit reached ∙ resets 3am`,
`Claude AI usage limit reached|<epoch>`), so the runner pauses instead of failing and retrying.

- **Detection.** On a failed session the runner looks for a limit message in the stream result, in an assistant message flagged as
  an API error, and in the stderr tail. Ordinary text that talks about limits does not count. The reset time is read from the
  message: a named zone (`6pm (Africa/Johannesburg)`) is used as given, a bare `3am` or `18:30` is read in the runner's own
  zone, `Oct 20, 9am` is a date, `|1760000000` is an epoch (seconds or milliseconds). A time that cannot be read means one hour
  from now; the probe below then re-checks.
- **State.** The Claude runtime is reported `usage: limited` with `limitedUntil` (ISO) and `limitedLabel` (the time in the
  machine's zone, for notices) in `runtimes.report`, and as `available: false`. Both are additive; older servers ignore them.
- **The failing shift** returns as `shift.rejected` with the reason `usage_limited` and `limitedUntil`: the card goes back to the
  queue without penalty, with the note *Paused: the model usage limit resets at 18:00 (Africa/Johannesburg)*. It is not a crash:
  no loop-breaker count, no back-off, not in the digests.
- **Server.** The dispatcher dispatches nothing to that runtime until `limitedUntil`. A project whose Claude agents all sit on
  limited workstations shows *Paused until 18:00 (usage limit on <workstation>)* on its board and settings page; work on other
  workstations continues. One desk notice and one e-mail (*Claude usage limit reached on <workstation>; work resumes at ...*),
  closed by the system on recovery. The CEO is woken as information, not as an incident.
- **Probe and resume.** Once `limitedUntil` has passed, the runner (checked every minute, at most every `usageProbeMs`, default
  3 minutes) runs one minimal `claude -p` call (one turn, the smallest model; `claude auth status` shows no limits). Clean: the
  runtime is available again and the server resumes. Still limited: the freshly read time extends the pause. Network trouble: the
  state stays and the probe is tried again. A real session that succeeds (a chat, for example) also ends the pause at once.
- **Chats** that hit the limit answer *The Claude usage limit on this computer has been reached ... work again at ...* instead
  of an error. The limit is kept in `claude-accounts-state.json` across a restart. Additional accounts have their own limit:
  `guildwise-runner accounts list` shows each one (see "Claude accounts").


### Shift did not complete

1. Check the shift log in `logs/shifts/<shiftId>.jsonl`
2. If the runner crashed, check `logs/runner.log` for errors
3. If the shift timed out (>1 hour), the card was returned to the queue with the last handoff
4. Check agent permissions and vault access; restart the runner and retry

### "already reported" error

The agent tried to report twice in the same shift. Only one terminal report (handoff, review, test, finalize) is accepted per shift.

### Vault sync conflicts

Sync pauses and a desk item is posted. Resolve the conflict manually:
1. Go to `~/.aom-runner/worktrees/<vault>/` (or wherever the vault is cloned)
2. Resolve the conflict using `git` (e.g., `git status`, `git add`, `git commit`)
3. `git push` to clear the conflict
4. Restart the runner to resume sync

### Agent sandbox is full

Clear old shift logs and agent caches:
```sh
rm -rf ~/.aom-runner/logs/shifts/*.old
rm -rf ~/.aom-runner/agents/*/claude/cache
```

## See also

- `apps/runner/README.md`: quick reference
- `docs/USER-GUIDE.md`: manager features and agent hiring
- `docs/SELF-HOSTING.md`: server deployment
- `docs/BYO-VPS.md`: running agents on a server you rent
- `docs/ARCHITECTURE.md`: technical design and protocol

### R2 session side on the runner (0.1.51)

- **`aom board score --option "<o>" --score 1-5 [--why "<w>"]`** (rpc `board.score`): option scoring for a speaker; the server decides who may call it (speakers of an option-scoring boardroom).
- **Project-repository capabilities** are reported with their `path` (`.claude/skills/<name>`, `.agents/skills/<name>`, `.claude/agents/<name>.md`) for the owner's review list.
- **Blocked list.** `packs.sync` may carry `blocked: [{projectId, kind, key}]`; `CapabilityRegistry.setBlocked` leaves those project-repository capabilities out of every effective view (they are still indexed and reported, so the list shows them). An older server sends none.

### Private endpoints (R2, 0.1.52)

Off by default. The workstation's owner lists exact `host:port` entries (Workstations, your workstation, Model providers, **Private endpoints**); they are kept in `secrets/private-endpoints.json` and reported with the direct-model runtime. The Gemini CLI and opencode egress proxy then lets the sandbox's requests and CONNECTs, and a configured model route, reach those addresses and no others on private networks (loopback for a configured route works as before). Link-local, cloud-metadata and multicast addresses are never reachable, even if listed or if a listed name resolves to one. The direct runtime accepts an OpenAI-compatible endpoint on a private IP address only when it is listed; removing the entry stops the provider from being used. Announces `private-endpoints:1`.

### R3c on the runner (0.1.55)

All additive; an older server never sends the new fields and an older runner ignores them (the server falls back, see below).

- **Reviewed project capabilities.** `packs.sync` may carry `reviewed: [{projectId, kind, key, contentHash}]`: the project-repository skills and personas the owners approved at that content. `CapabilityRegistry.setReviewed` marks every other project-repository entry unusable (listed, with the reason "needs review"); a changed file is unreviewed again. An older server sends none, and the runner then keeps its earlier behaviour (all usable).
- **Reading a pack for review.** `pack.read` may carry `withPinned: true` to return the pinned (previously approved) version beside the working copy, for the diff a reviewer sees. The text goes sealed to the reviewer's browser; the server relays ciphertext.
- **Attempt ids.** `chat.start` for a session turn carries an `attemptId`; the runner echoes it in `chat.delta`, `chat.done`, `chat.error` and in `rpc.request`, so a late reply from an earlier attempt is matched to its attempt and a stale one is ignored. A runner that does not echo it (older than 0.1.55) is treated as before.
- **Native subagent time limit.** A native Claude Code subagent (a granted target offered as a Claude subagent) has the grant's per-call time limit. The `Agent|Task` PreToolUse hook starts the clock (`aom subagent-guard` writes a deadline marker); every other tool call (hook `*`) asks `aom subagent-deadline`, and past the deadline the call is refused with "the time limit of N seconds for this call is over, answer with what you have"; the PostToolUse `Agent|Task` hook (`aom subagent-done`) clears the marker, so the parent is not held back. The limit is per call of the subagent, not a kill: a single long tool call finishes. Checked with the real Claude Code 2.1.309 against a fake API (`claude-subagents-real.test.ts`). Claude Code's own subagent types stay denied for an agent without a grant.
- **Direct-model endpoints.** A base URL's host name is resolved by the runner (`direct/guarded-fetch.ts`, an undici `connect.lookup`) and judged on the address it resolves to: a name that points to a private address is refused unless the owner listed `host:port` under Private endpoints, so DNS cannot be used to reach the internal network.
- **Project packs for a member's session.** A project's approved packs follow a session to its creator's workstation when the member opted in (`pack_assignments`, "follow sessions"); the existing `packs.sync` carries them.
- **Reading an existing repository (`repo.inspect`, capability `repo-inspect:1`).** Read-only. The command carries a git address or the `localKey` of a clone in the runner's own catalogue (never a path). A git address is probed and shallow-cloned (`--depth 1`, no submodules, LFS not smudged) with this computer's own access (`repo/remote-access.ts`, shared with `repo.clone`) into `<runner data folder>/inspect/<requestId>`, never under a repository root; the folder is removed in every case and swept at start-up. Detection is `detectStacks(STACKS)` plus the stack catalogue's `identify` rules for the framework name; a stack with `role: 'support'` (Docker, Playwright) adds tools but never makes a repository "recognised". Present or missing comes from `checkTools()` (the tools' own checks in the same lock and tool box as `env.ensure`); nothing is installed. At most two run at once. A repository that cannot be read is an answer (`ok:true`, `result.ok:false`, `failure`), not an error.

## Bootstrap steps (`bootstrap.step`)

A runner that announces `bootstrap:1` can do the machine steps of "Start the project" (docs/USER-GUIDE.md, section 3.6): `repository`
(create the repository on the host or the local code folder, or clone existing code; a created repository gets no first
commit), `tools` (the same installer as `env.ensure`, tools only; the installer's report, which names tools by display
name, is mapped to catalogue ids with `toolReportsById`, and every wanted tool gets one answer: one that is missing,
failed, not reported at all or skipped while "waiting for" another tool fails the step with its tool id and the
done/total counts, one that needs the owner's yes holds the step on the Desk), `starter` (the starter's create command in the deps tool
box, in a temporary folder next to the clone, then moved into it) and `commit` (one first commit with a `Bootstrap-Job:
<jobId>` trailer, pushed without force). Each step checks the world first: an existing clone, starter files or a commit with
this job's trailer on origin answer "done", so the command can be delivered again after a restart. A step answers with a code
and a few facts (tool id, counts, `~`-relative folder, sha); the runner's own error text stays in its log.
