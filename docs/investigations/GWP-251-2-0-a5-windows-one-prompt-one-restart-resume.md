# GWP-251 (2.0 A5): Windows: one prompt, one restart, resume

Design report. First written against `development` at `bac67e06c`. **Revised on 2026-12-17 against `d132c5b83`**, after
A4a (GWP-266), A4b (GWP-267) and A12 (GWP-244) landed. Section 0 lists what the landed code changed. The rest of the
report already includes those changes; any text marked **(rev)** is new or replaced.

Read it alongside these designs:

- A4a (GWP-266): desktop app shell, `docs/investigations/GWP-266-…md`.
- A4b (GWP-267): pairing by download link, `docs/investigations/GWP-267-…md`.
- A12 (GWP-244): office work only, `docs/investigations/GWP-244-…md` (landed).
- A2 (GWP-233): preflight checks as data (landed).
- GWP-253: the virtualization detector in `windows.ps1`.

## 0. Assumption review (rev)

| # | Assumption | Result | What changes |
|---|---|---|---|
| 1 | A4a provides `apps/desktop` with `core/elevate.ts`, a single-instance lock, `PREFLIGHT_FIXES` win32 admin ids, the six lines, the "not given" state and `runner-locate` | **Mostly holds.** `elevate.ts` (Windows `Start-Process -Verb RunAs -Wait -PassThru; exit $p.ExitCode`, refused = stderr matching `canceled by the user` or `1223`), `requestSingleInstanceLock` in `src/main/index.ts`, `turn-on-windows-feature` and `install-wsl2` (`runAs:'admin'`, `win32`) in `packages/shared/src/preflight/fixes.ts`, the six lines (`PreflightStepId`, `stepTitle`), and `WORDS.refusedTitle`/`refusedBody`/`tryAgainAdmin` all exist. Three things differ: (a) there is **no `runner-locate`**; the app finds the runner only through `wsl -d guildwise-runner -u root -- systemctl show`. (b) `privileged()` sends **every** `adminTool` command on Windows into WSL as root, so the two Windows fix ids would run in the wrong place. (c) `elevationOutcome` turns any non-zero exit into `failed`, so 3010/20/21/64 are lost. | §4.3: the Windows flow plugs into `Controller.install` (win32 only). `privileged`/`runPlan` send the two Windows fix ids to `Guildwise.exe --admin fix`. The Windows admin call reads the raw exit code. An older runner in the user's Ubuntu is found by preflight (read-only) and stops the app flow before elevation (§4.2, §4.3). |
| 2 | The bash installer has A4a's `--app` flag, used by the continue phase inside `guildwise-runner` | **Does not hold as assumed.** `--app` exists but demands `--for-user <person account>`, root, and the `/var/run/guildwise-app` progress file. It is the Linux/macOS elevated install. Inside the dedicated distro there is no person account. A4a instead made the app's copy of the Linux installer (`/install/app/linux.sh`, no code and no token, so `APP_SCRIPT=1`) answer yes by itself. On Windows the app link is made afterwards by the app (`windowsLink()`: `guildwise-admin app-link --stdout` inside WSL). | The continue phase passes **no** `--app` and no `GUILDWISE_YES`. `Install-DedicatedDistro` runs the app copy of `linux.sh` unchanged, and A4a's `windowsLink()` makes the app link. |
| 3 | The `windows.ps1` the app runs carries `$SessionToken`, which authorises `POST /install/:token/progress` through an `installer_sessions` row with `user_id` | **Does not hold.** `/install/app/windows.ps1` renders with `sessionToken:''` and `pairingCode:''`, so `Send-Report` is a no-op. A4b's desktop download makes an `installer_sessions` row (`channel='desktop'`, `user_id`) whose `token_hash` is a random value nobody knows. Its credential is the **link token** (`gwpl_…`, `pairing_codes.kind='link'`), which the app holds in memory (`Controller.pending`). | §4.5: the **app** (main process), not the script, reports to a new route `POST /desktop/progress` with the link token as a Bearer credential. It resolves A4b's desktop session, appends the step (shared helper with `recordInstallerProgress`), and sends the guide once (`installer_sessions.guide_sent_at`). Without a link token, nothing is reported and the guide shows without the phone sentence. |
| 4 | Pairing happens at the end of the continue phase; an expired token falls back to the 6-character code | **Partly holds.** `pairByLink` runs on `refresh()` once the runner answers, so after the continue phase plus `windowsLink()`. That part holds. But the token lives **only in memory**. The RunOnce restart starts a new process with `--resume-setup` and no link, so after the restart the app **cannot pair by link at all**. | §4.3: on arming the resume entry, the app saves the pending link `{server, token}` encrypted with Electron `safeStorage` (DPAPI, this Windows user) in `setup-state.json`. On resume it restores it into the controller (no second "Connect to …?" question) and deletes it at once. Every disarm point deletes it too. If `safeStorage` is unavailable, nothing is saved, and A4b's code fallback applies. Expiry (30 minutes from the download) stays A4b's: its `expired` failed state. |
| 5 | A12 lands `Test-CanElevate`, `Get-Virtualization -NoElevation`, `OfficeReason`, `OFFICE_TEXT`, `linux-feature needs_you` reports and the office branch | **Holds for the names.** `Test-CanElevate`, `Get-Virtualization -NoElevation`, `Get-OfficeReason`, `OfficeReasonSchema`, `OFFICE_TEXT` (`packages/shared/src/setup/office.ts`), `Send-Report … 'needs_you' … $Reason` (a 4th **string** argument) and `Install-Office` are all in. Four things differ: (a) A12's choices (`Show-NeedsYou`/`Read-Choice`) are console questions, so app mode must not call them. (b) `Install-Office` pairs with `$PairingCode`, which is empty in the app script. (c) The app script gets no `officeNode`, so office reads as "not available". (d) `OfficeReasonSchema` has no `restart_needed`. | §4.2: app mode calls the readers only. The office phase pairs with the link token the app passes on stdin (runner `pair --link-token-stdin`, small runner change), and `appInstallerScript` passes `OFFICE_NODE_PINS`. With no link token, "Start with office work only" opens the web page's office path. `restart_needed` is a separate progress `status`/step (§4.5), not an `OfficeReason`. |

The split (§7), the elevation choice (§3.1), the resume entry (§3.2), the virtualization rule (§3.3) and the AC mapping
(§8) all stand.

## 1. The question

On Windows, the Guildwise app must take a user from the downloaded file to fr-08 "connected" with these limits:

- at most **one** UAC prompt;
- at most **one** restart;
- no terminal to type in;
- no Ubuntu name or password.

Before anything changes on the machine it must check two things:

- administrator rights, showing fr-10 if they are missing;
- firmware virtualization, showing fr-09 with a guide for the detected model, also sent to the phone.

An existing WSL must be reused. After a restart, setup must reopen by itself through a per-user resume entry. That entry
must never run elevated, and it must be gone after finish, cancel or failure.

The backlog asks the architect to split this LARGE card into buildable parts. Section 7 gives the split.

## 2. Findings

### 2.1 `windows.ps1` today (988 lines at `d132c5b83`; line numbers approximate)

| What | Where | Matters because |
| --- | --- | --- |
| Elevates the **whole script** at once (`Start-Process -Verb RunAs`, step 0) and passes `$env:USERPROFILE`. A different elevated user is refused. Before elevating, A12's step 0a asks `Get-OfficeReason` and shows the console choices (`Show-NeedsYou`). | ~l.674-707 | Everything runs elevated, including the per-user WSL work. |
| `Request-Restart` writes **HKLM** `RunOnce\GuildwiseHQInstall` from the elevated process, then `Read-Host 'Restart now? (y/N)'`. | ~l.120-135 | Machine-wide, elevated, console. The card needs a per-user entry that is never elevated. |
| Restart budget: up to **2** for WSL2 (`wslRestarts`) plus 1 for Ubuntu (default-distro path). | ~l.733-808 | Turning on both features **and** the WSL package in one elevated step means one restart is enough. |
| `Get-Virtualization` (GWP-253) plus A12's `-NoElevation` switch (VMP read through `Win32_OptionalFeature`). It returns `pass`/`off`/`maybe-off`/`unknown` and never calls `wsl.exe`. `off` needs VMP `Enabled`, so on a fresh PC with VT off the reading is `maybe-off`. | ~l.146-169 | A5 needs the §3.3 rule for `maybe-off`. |
| `Test-CanElevate`, `Get-OfficeReason` (A12). | ~l.194-209 | Reused as they are. |
| `Get-WslReadiness` needs admin and calls `wsl.exe --status`. | ~l.442 | Cannot be the pre-flight check. |
| **Dedicated-distro path** (`Install-DedicatedDistro`): `wsl --import` of a pinned, sha256-checked Ubuntu 24.04 rootfs as `guildwise-runner`; `/etc/wsl.conf` as root; the Linux installer as **root** inside (`exec bash /root/guildwise-install.sh`); `[user] default=…` at the end. | ~l.598-670 | **No Ubuntu name or password prompt on this path.** The prompt (~l.896-899) is only on the "default distribution" path. |
| Steps after step 2 need **no Windows admin**. | — | They can run **unelevated** after the single elevated step. |
| Console waits: `Read-Host` in `Stop-Install`, `Request-Restart`, `Read-Choice`, `Show-NeedsYou`, `Stop-Office`, `Install-Office`, the dedicated finish, the final line and the Ubuntu prompt. | — | None may run in app mode. |
| Progress: `Send-Report step status detail [reason]` to `POST /install/:token/progress`. **No-op in the app script (rev):** `$SessionToken` is empty there. | ~l.37-46 | The app reports instead (§4.5). |

### 2.2 What the dependencies give (rev: landed)

- **A12 (GWP-244), landed:**
  - step 0a in `windows.ps1`;
  - `Test-CanElevate`, `Get-Virtualization -NoElevation`, `Get-OfficeReason`;
  - `Show-NeedsYou` (console choices), `Install-Office` (pairs with `$PairingCode`);
  - `OfficeReasonSchema` and `OFFICE_TEXT` in `packages/shared/src/setup/office.ts`;
  - the `reason` field on progress reports.

  **A5 reuses all of these and adds no second detector or second copy of the words.**
- **A4a (GWP-266), landed:**
  - `apps/desktop` (Electron): `core/elevate.ts`, `core/controller.ts`, `core/installer.ts`, `core/setup-steps.ts`, `core/words.ts`, `core/fix-plan.ts`, `main/index.ts` with the single-instance lock and the tray.
  - On Windows today, `Controller.install` fetches `/install/app/windows.ps1` and runs **the whole script elevated** (`installCommand('win32')`). **A5 replaces this one Windows call.**
  - `windowsLink()` makes the app link through `wsl -u root guildwise-admin app-link --stdout`.
  - `privileged()` runs `adminTool` commands inside WSL as root on Windows (no prompt).
- **A4b (GWP-267), landed:**
  - `POST /api/workstations/desktop-links` makes a link token (`gwpl_`, 30 minutes), a fallback code and an `installer_sessions` row with `channel='desktop'` and `user_id`;
  - the web page follows that session (`useInstallerStatus(id)` in `DesktopAppDownload.tsx`);
  - the app receives `guildwise://connect?server&token`, keeps the token in `Controller.pending` (memory only) and pairs through the runner's app API (`pair({server, linkToken})`) once the runner answers.
- **A2 (GWP-233), landed:**
  - check id `virtualization`;
  - fix ids `turn-on-virtualization` (manual), `turn-on-windows-feature`, `install-wsl2`;
  - states `ok | running | needs_you | failed | waiting`.

### 2.3 The boards (words to use; GW2-02-SCREENS fr-04, fr-05, fr-09, fr-10, plus the prototype)

These words are unchanged from the first version. A5 adds what appears under line 1 ("Check this PC") and line 2 ("Turn on
the Windows feature that keeps agents separate").

- **fr-04 (waiting for the prompt):**
  - line 1 ok with "Windows 11, 16 GB memory, 212 GB free";
  - line 2 running;
  - the system prompt;
  - "Asked once. Used to turn on one Windows feature and nothing else."
- **fr-05 (restart):**
  - callout **"Windows needs one restart to finish this."**;
  - "Save your work first. Setup carries on by itself when you sign back in.";
  - buttons **Restart now** and **Later**;
  - Later shows the toast "Setup waits. The tray icon reminds you.";
  - after the restart, line 3 is running.
- **fr-09 (virtualization off):**
  - callout **"A setting inside this PC is switched off."**;
  - "It is called virtualization and only you can switch it on, in the screen that appears before Windows starts. We found your model: Dell XPS 15.";
  - options **"Show me how on a Dell XPS 15"** / "4 steps with pictures, about 3 minutes. Sent to your phone too, because this PC will be restarting." and **"Use an always-on server instead"** / "Skip this PC. Agents work on a server you rent.";
  - primary button **"I switched it on, check again"**;
  - guide modal: title **"Switch on virtualization: Dell XPS 15"**, 4 steps, the callout "We sent these steps to your phone, so you can read them while the PC restarts.", and **Done**. Step 4 ends "Windows starts and Guildwise setup carries on.", so fr-09 arms the resume entry.
- **fr-10 (no rights):**
  - callout **"This PC is managed by someone else."**;
  - "Setup needs an administrator once, to turn on one Windows feature. After that, nothing runs as administrator.";
  - three options: "Ask my IT person" (the toast copies a short request), "Use another computer or a server", "Start with office work only";
  - primary button **"Try again as administrator"**.

## 3. Options compared

### 3.1 What runs elevated: **the signed app itself, headless `--admin fix` mode, fixed allowlist** (unchanged)

The elevated part is two Windows features and the WSL package: fixed commands, machine-wide and independent of the user.
UAC names the signed app ("Guildwise Setup, Verified publisher" once A4c signs it). It works over the shoulder (a
standard user plus an IT password). Everything per-user runs unelevated in `windows.ps1` app phases.

### 3.2 Resume entry: **HKCU `RunOnce`, value `GuildwiseSetup`** (unchanged)

The entry is per user and never elevated: Explorer starts HKCU RunOnce with the filtered token. Windows deletes the value
before running it. It needs no admin to write. It is removed explicitly on every exit from an armed state. The terminal
installer keeps its HKLM entry.

### 3.3 Virtualization before any change: **fr-09 on `maybe-off`, passable** (unchanged)

| Reading | Result |
|---|---|
| `off` | fr-09 always |
| `maybe-off` on the first reading of this setup | fr-09 |
| `maybe-off` after one "check again" | continue |
| `unknown` (ARM, read error) | continue |
| `pass` | continue |

### 3.4 "Send to my phone" (rev: who sends)

- **E-mail the full steps** to the sign-in address of the user who downloaded, and **also send a web push** (`notifyUsers`).
- Once per setup session.
- **(rev)** The **app** reports `virtualization_off` with the machine model to `POST /desktop/progress`, authorised by
  A4b's link token. The script cannot report: it has no token.
- No new credential: the link token already proves "this download, this user". The server sends only fixed content to
  the token owner's own address, and the token is not spent.
- Without a link token (the app opened without the link, or after a code-only start), there is no send. The guide shows
  without the phone sentence.

### 3.5 Where the code lives (unchanged)

- `windows.ps1` gains an unelevated **app mode** with three phases:
  - `preflight` (facts as JSON);
  - `continue` (build the private space);
  - `office` (A12's office install, non-interactive).
- The app keeps the flow logic as a pure state machine.
- The terminal path is byte-for-byte the same flow as today.

## 4. Design

### 4.1 The flow

```
App (unelevated)                       windows.ps1 --app-phase=…  (unelevated, hidden)      Guildwise.exe --admin fix … (UAC, once)
1 start / --resume-setup  (resume: restore the saved link, §4.3)
2 run preflight ─────────────────────▶ preflight: build, memory, disk, maker/model, CPU vendor,
                                         Test-CanElevate, Get-Virtualization -NoElevation, features
                                         (Win32_OptionalFeature), WSL package (file version), distros
                                         (HKCU Lxss), older runner task, reboot pending, boot time.
                                         NO wsl.exe, no change, no Send-Report.
   ◀──────────────────────────────── GWAPP {"type":"facts",…}
   app → POST /desktop/progress (link token) virtualization_off / no_admin ─▶ server: steps + guide e-mail + push (once)
3 decide (core/windows-setup.ts):
   older runner in the user's Ubuntu → failed ("use the terminal installer"), nothing elevated
   virt off / first maybe-off  → fr-09 (resume entry armed, link saved, guide)
   needsElevation && !canElevate → fr-10
   needsElevation               → fr-04 ───────────────────────────────────────────────▶ dism enable VMP + WSL feature /norestart,
                                                                                          wsl --install --no-distribution (or --update)
                                    ◀─────────────────────────────────────────────────── exit 0 | 3010 | refused | 20/21 | 64
   restart needed               → arm resume entry + save link, report restart_needed, fr-05
   … after restart + sign-in: RunOnce starts the app with --resume-setup → step 2 again
   ready                        → run continue ─────▶ continue: wsl --status, reuse or import guildwise-runner,
                                                       wsl.conf, keep-alive, the app copy of linux.sh as root
                                                       inside (answers yes by itself), default user.
                                   ◀──────────────── GWAPP step… / done | failed
4 disarm + forget the saved link; Controller.refresh(): windowsLink() → runner answers → pairByLink (A4b) → fr-08
```

With existing WSL (all features on, package present), `needsElevation=false`: **no prompt, no restart**, straight to
continue. An existing `guildwise-runner` is reused, because `Install-DedicatedDistro` already skips the import. The user's
own distributions are only read, from the registry.

### 4.2 `windows.ps1`: app mode (Part A5-1)

**Dispatch.** Put it after the function definitions and the `trap`, **before** `# ---- 0. administrator rights`:

```powershell
# App mode: the Guildwise app runs these phases unelevated with a hidden window; the terminal path below is unchanged.
$script:AppMode = $false
$AppPhase = ''
foreach ($a in $args) { if ([string]$a -match '^--app-phase=(preflight|continue|office)$') { $AppPhase = $Matches[1] } }
if ($AppPhase) {
  $script:AppMode = $true
  New-Item -ItemType Directory -Path $WorkDir -Force -ErrorAction Stop | Out-Null
  switch ($AppPhase) {
    'preflight' { Invoke-AppPreflight; exit 0 }
    'continue'  { Invoke-AppContinue; exit 0 }   # Stop-Install exits 1 in app mode
    'office'    { Invoke-AppOffice; exit 0 }
  }
}
```

**App events.** One line per event on stdout, prefixed:

```powershell
function Write-AppEvent([hashtable]$E) { if ($script:AppMode) { [Console]::Out.WriteLine('GWAPP ' + ($E | ConvertTo-Json -Compress -Depth 5)) } }
```

- `Start-Step`, `Complete-Step` and `Write-Warn` also call `Write-AppEvent @{type='step'; …}`.
- **`Stop-Install`** in app mode writes `@{type='failed'; step=…; detail=…; help=…}` and does `exit 1` **before** any `Read-Host`.
- `Wait-Close` replaces each bare `Read-Host 'Press Enter to close this window'` and does nothing in app mode. This includes A12's `Stop-Office` and `Install-Office`.
- The app runs the script with `-NonInteractive`.
- **(rev)** `Send-Report` stays as it is. It is a no-op in the app script (empty `$SessionToken`), and the app reports instead.

**`Invoke-AppPreflight`** reads only, calls no `wsl.exe` and sends nothing. It prints one `facts` event:

```powershell
function Invoke-AppPreflight {
  $os = Get-CimInstance Win32_OperatingSystem; $cs = Get-CimInstance Win32_ComputerSystem
  $csp = Get-CimInstance Win32_ComputerSystemProduct -ErrorAction SilentlyContinue      # Lenovo: friendly name in .Version
  $cpu = @(Get-CimInstance Win32_Processor)[0]
  $virt = Get-Virtualization -NoElevation                                                 # A12's switch (landed)
  $feat = @{}; foreach ($n in 'VirtualMachinePlatform', 'Microsoft-Windows-Subsystem-Linux') { $feat[$n] = Get-FeatureStateNoElevation $n }
  $wslExe = Join-Path $env:ProgramFiles 'WSL\wsl.exe'
  $wslVer = if (Test-Path $wslExe) { (Get-Item $wslExe).VersionInfo.ProductVersion } else { '' }
  $distros = @(Get-DistrosFromRegistry)
  Write-AppEvent @{ type = 'facts'; build = [Environment]::OSVersion.Version.Build; caption = [string]$os.Caption
    memoryGb = [math]::Round($cs.TotalPhysicalMemory / 1GB); freeGb = (Get-FreeGb $env:SystemDrive)
    maker = [string]$cs.Manufacturer; model = [string]$cs.Model; modelName = [string]$csp.Version
    cpuVendor = [string]$cpu.Manufacturer; arch = $env:PROCESSOR_ARCHITECTURE
    canElevate = (Test-CanElevate); elevated = (Test-Admin)
    virtualization = $virt.State; virtualizationDetail = $virt.Detail
    features = $feat; wslPackage = $wslVer; rebootPending = (Test-RebootPending)
    distros = $distros; dedicated = ($distros -contains $DedicatedDistro)
    olderRunner = (Get-OlderRunnerDistro $distros)                                        # (rev) '' or the distro name
    officeAvailable = (Test-OfficeAvailable)                                               # (rev)
    bootTime = (Get-BootTime) }
}
```

New helpers. Each needs no admin and calls no `wsl.exe`:

- `Get-FeatureStateNoElevation`: factor it out of A12's `-NoElevation` branch (one function, used by both).
- `Test-RebootPending`: the CBS `RebootPending` key.
- `Get-DistrosFromRegistry`: HKCU `Lxss\*\DistributionName`.
- `Get-FreeGb`.
- **(rev)** `Get-OlderRunnerDistro`: returns the name of an `Ubuntu*` distro when a scheduled task `"$RunnerTaskName"` or `$OldTaskName` exists and `Test-OurKeepAliveTask` matches it for that distro (`Get-ScheduledTask` is read-only, no admin). Otherwise `''`. This replaces the `runner-locate` the first version assumed. It is the pre-2.0 terminal install case.

**`Invoke-AppContinue`.** This is the dedicated path, unelevated. **Refactor, do not copy:**

1. `Start-Step 'Checking WSL2'`. If WSL2 is not usable (`wsl.exe --status` exit 0, and VMP `Enabled` through `Get-FeatureStateNoElevation`), then `Stop-Install "Windows did not finish turning on the Linux feature."` with help `#windows-restart`. No restart request, no feature call.
2. `Get-Virtualization -NoElevation`. If `off`, `Stop-Install` with the GWP-253 BIOS sentence; the app maps it to fr-09.
3. `& wsl.exe --set-default-version 2`.
4. **`Install-DedicatedDistro`**, unchanged apart from:
   - `Wait-Close` instead of `Read-Host`;
   - the closing console lines are skipped in app mode;
   - **(rev)** no `--app` flag and no `GUILDWISE_YES`. The script runs the app copy of `linux.sh` (fetched from `$LinuxScriptUrl` = `/install/app/linux.sh`), which has no code and no token, so `APP_SCRIPT=1` and it answers yes by itself. `--app` would fail there, because it needs a person account for `--for-user`.
5. **Never** in app mode:
   - `Request-Restart`, `Enable-WslFeatures`, `Get-WslReadiness`;
   - `wsl.exe --install`, `wsl.exe --update`;
   - step 0a's `Show-NeedsYou`/`Read-Choice`;
   - the step 2b legacy scan;
   - steps 3-8.
6. **(rev)** No app link step. When the app sees `done`, it calls `Controller.refresh()`, and A4a's `windowsLink()` makes the link.

**`Invoke-AppOffice` (rev).** A12's `Install-Office`, made non-interactive:

- The reason is the one the app chose (`no_admin` or `virtualization_off`), passed as `--office-reason=<r>` and checked against the three A12 values.
- **Pairing:** `Install-Office` uses `--code $PairingCode` today, and the app script has no code. In app mode the app writes the link token to the script's **stdin** (never argv, never env). The office runner pairs with `pair --link-token-stdin` (new, §4.3a).
- Its console waits become `Wait-Close`, and `Stop-Office` writes a `failed` app event.
- After `Install-Office`, A12's own office page (`http://127.0.0.1:<port>/office#…`) takes over, as on the terminal path.
- If there is no link token, the app does not run this phase. "Start with office work only" opens `${server}/workstations`, where the Add a workstation wizard has A12's terminal path. There is no `/workstations/add` route at `d132c5b83`.

**Server render (rev).** `appInstallerScript` passes `officeNode: OFFICE_NODE_PINS`, the same pins as the token route. Without it, `Test-OfficeAvailable` is false in the app script. `renderPowerShell`/`WindowsParams` keep their shape.

**The terminal path does not change.** It keeps step 0 and 0a, HKLM RunOnce, the two-restart budget and the Ubuntu prompt on the default path. The only edits it sees are `Wait-Close` (same behaviour) and the factored `Get-FeatureStateNoElevation`.

### 4.3 The app (Part A5-3, in `apps/desktop`)

New files (pure modules, unit-tested without Electron):

| File | What |
|---|---|
| `src/core/windows-setup.ts` | The state machine. Input: `facts`, user actions, the elevated exit code. Output: a `WinSetupView`. Phases: `checking` → `older-runner` (rev) \| `virtualization-off` \| `no-admin` \| `asking` \| `turning-on` \| `restart-needed` \| `resumed` \| `building` \| `failed` \| `cancelled` \| `done`. It holds the §3.3 rule, `needsElevation(facts)` and `restartedSince(bootTime)`. |
| `src/core/windows-admin.ts` | The **headless elevated mode** `Guildwise.exe --admin fix <ids…> --nonce <n>`. It is an allowlist of the A2 fix ids `turn-on-windows-feature` and `install-wsl2`, mapped to fixed argv with no shell. Exit codes: `0` done, `3010` restart needed, `20` feature failed, `21` WSL package failed, `64` bad arguments. A detail file goes to `%ProgramData%\Guildwise\setup\<nonce>.json` only when the folder is Administrators/SYSTEM-owned and neither the folder nor the file is a reparse point. It also exports **(rev)** `windowsAdminOutcome(r)`, which reads A4a's wrapper result: refused when stderr matches A4a's refusal pattern, otherwise the **raw exit code**. Do not use `elevationOutcome`: it turns 3010 into `failed`. |
| `src/core/win-resume.ts` | `armResume(exePath)`, `disarmResume()`, `isArmed()` through `reg.exe` (`execFile`, no shell). `HKCU\Software\Microsoft\Windows\CurrentVersion\RunOnce`, value `GuildwiseSetup`, data `"<exe>" --resume-setup`. The data never contains `runas`, `powershell`, `-Verb` **or a token** (tested). |
| `src/core/win-script.ts` | Runs `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File <script> --app-phase=<p>` with `windowsHide:true`, and optional stdin (the office phase). It parses `GWAPP ` lines with zod (`WinAppEventSchema`), times out preflight after 60 s and kills on quit. **(rev)** The script is fetched into a fresh temp folder by A4a's `prepareInstall`. After a restart, the app fetches it again (the route is public and holds no secret). |
| `src/core/setup-state.ts` (Windows part) | `%LOCALAPPDATA%\Guildwise\setup-state.json` = `{version:1, phase, bootTimeAtRestart?, virtCheckAgain, elevations, restartsRequested, startedAt, pendingLink?}`. **(rev)** `pendingLink` is `safeStorage.encryptString(JSON.stringify({server, token}))` as base64. It is written only when the resume entry is armed and a link is pending, read and **deleted at once** on resume, and deleted at every disarm point. If `safeStorage.isEncryptionAvailable()` is false, it is not written. The encrypt/decrypt functions are injected, so the module stays testable. |

**Controller integration (rev).** A4a's `Controller.install(server, code)` on **win32** stops calling `d.elevate(prepared.command)`. It delegates to an injected `windowsSetup` driver (`ControllerDeps.windowsSetup?`) that runs `windows-setup.ts`. Linux and macOS are untouched.

- `ControllerState` gains `windows: WinSetupView | null`. The renderer draws the fr-04/05/09/10 states from it over the six lines.
- When the driver ends in `done`, the controller goes `phase:'loading'` and calls `refresh()`: `windowsLink()`, then the runner answers, then `pairByLink`.
- A new controller method `restoreLink(link: PendingLink)` sets `pending` and `link.state='waiting'` **without** the trusted-server question (the person already answered it, or it was trusted, before the restart). Only the resume path calls it.
- `linkToken()` (main process only) gives the driver the pending token for `/desktop/progress` and the office phase. It never goes to the window.

**Fix routing (rev).** `privileged()` / `runPlan` on win32: when `plan.admin` holds `turn-on-windows-feature` or `install-wsl2`, those ids go to the elevated `Guildwise.exe --admin fix` (one prompt). The remaining admin ids keep going to WSL root. This keeps "at most one prompt" for Fix all.

**main.ts hook (A4a's file).** At the very top of `src/main/index.ts`, **before** the module-level `Controller`, `linkFromArgv` and `requestSingleInstanceLock`:

```ts
if (process.argv.includes('--admin')) { app.disableHardwareAcceleration(); runAdmin(process.argv).then((code) => app.exit(code)); }
else { /* everything that is in index.ts today */ }
```

Move today's top-level setup into a `startApp()` function, so the `--admin` process registers no protocol, no tray and no lock.

**`--resume-setup`.** The `second-instance` handler and the first start both look for it. Then the app:

- opens the window;
- calls `disarmResume()`;
- restores and deletes `pendingLink` (`controller.restoreLink`);
- re-runs preflight.

**`WinSetupView`** maps to the six lines (`computer`, `separation`, `private-space`):

| Phase | line 1 "Check this PC" | line 2 "Turn on the Windows feature…" | line 3 "Build the agents' private space" | Buttons |
|---|---|---|---|---|
| checking | running | waiting | waiting | — |
| older-runner (rev, undrawn) | **failed**: "A runner is already set up in {distro}. Use the terminal installer to move it." + help `#windows` | waiting | waiting | — |
| no-admin (fr-10) | **failed** + fr-10 callout and 3 options | waiting | waiting | Try again as administrator |
| virtualization-off (fr-09) | ok, `Windows {n}, {m} GB memory, {f} GB free` | **failed** + fr-09 callout and 2 options | waiting | I switched it on, check again |
| asking (fr-04) | ok | running + "Asked once. Used to turn on one Windows feature and nothing else." | waiting | (system prompt) |
| turning-on | ok | running | waiting | — |
| restart-needed (fr-05) | ok | needs_you + fr-05 callout | waiting | Restart now · Later |
| resumed / building | ok | ok | running | — |
| failed | ok | failed + reason + help link | waiting | Try again |
| refused | ok | failed + A4a's `refusedTitle`/`refusedBody` | waiting | Try again as administrator |

**Actions** (unchanged except where marked):

- **Restart now**: `shutdown.exe /r /t 0`.
- **Later**: toast "Setup waits. The tray icon reminds you."; the window hides to the tray.
- **fr-09:**
  - entering the state arms the resume entry and saves the link;
  - **Show me how** opens the guide;
  - **Use an always-on server instead** opens `${server}/start` (the setup hub; `/start/computer#server` once A3/A11 add it) and disarms;
  - **I switched it on, check again** re-runs preflight.
- **fr-10:**
  - **Ask my IT person** copies the IT note;
  - **Use another computer or a server** opens the page and disarms;
  - **Start with office work only** runs `--app-phase=office` with the link token on stdin (rev), or opens the web office path without one, and disarms;
  - **Try again as administrator** goes to `asking`.
- **Cancel or quit during setup**: `disarmResume()` and forget `pendingLink`.

**Disarm points (tested):**

- `done`, `failed`, `cancelled`, `refused`;
- the three "other way" options;
- after resume.

Each also deletes `pendingLink`. Only `restart-needed` and `virtualization-off` **arm**.

**One prompt, one restart, enforced in code (unchanged).** The transition table has no edge for a second automatic
elevation or restart. A resume where WSL2 is still not usable ends in `failed`.

### 4.3a Runner (rev, small)

`guildwise-runner pair --link-token-stdin`: reads one line from stdin, checks it with `PAIRING_LINK_TOKEN_PATTERN`, and
pairs through the same `pairForApp`/link path the app API already uses (`apps/runner/src/app-api/pair.ts`, `byLink`). It
works together with `--office`/`--office-reason`. The token is never echoed or logged. Only the office phase uses it.

### 4.4 Shared (`packages/shared`)

- `src/setup/windows.ts`:
  - `WIN_SETUP_TEXT`: the fr-04/fr-05 words, the Later toast, the guide modal words, the line-1 template and the undrawn strings, each marked `// undrawn`;
  - it imports fr-09/fr-10 from `OFFICE_TEXT` (landed);
  - `WinAppEventSchema` for `facts`, `step`, `failed`, `done`; `facts` includes `olderRunner` and `officeAvailable` (rev).
- `src/setup/firmware-guides.ts` (unchanged):
  - `FIRMWARE_GUIDES` (dell with the prototype text verbatim, hp, lenovo, asus, acer, msi, gigabyte, asrock, samsung, microsoft, generic);
  - every guide has exactly 4 steps;
  - `{setting}` per CPU vendor;
  - placeholder or VM names give the generic guide with `displayName=null`;
  - Lenovo uses `modelName`.
- **(rev)** `src/api/installer.ts`: a new `DesktopProgressRequestSchema`:
  - `step` and `status` as `InstallerProgressRequestSchema`, plus `needs_you`;
  - `reason` as `OfficeReasonSchema`, optional;
  - `restart: z.literal(true)`, optional;
  - `maker`, `model`, `modelName`, `cpuVendor`, each ≤ 80 and trimmed.

  `DesktopProgressResponseSchema` = `{ ok: true, guideSent: boolean }`. `OfficeReasonSchema` is **not** extended: a needed restart is `step:'linux-feature', status:'needs_you', restart:true`.

### 4.5 The guide and "send to my phone" (Part A5-2) (rev: route)

- **App** (unchanged):
  - the option title "Show me how on a {displayName}" ("Show me how" without a model);
  - the drawn second line when `guideSent`, otherwise the cut line;
  - the modal "Switch on virtualization: {displayName}" with 4 steps and the 4 generic inline SVGs;
  - the phone callout only when `guideSent`;
  - **Done**.
- **How the app learns `guideSent` (rev).** After preflight, when the result is fr-09 or fr-10 and the controller holds a link token, the app main process calls `POST ${server}/desktop/progress` with `Authorization: Bearer gwpl_…` and the body from §4.4. With no token, `guideSent=false` and no call. A network error counts as `false`; setup does not wait on it beyond 6 s.
- **Server (rev), new route in `routes/installer.ts`:**
  - `POST /desktop/progress`;
  - unauthenticated except for the Bearer link token;
  - rate limit 60/min;
  - `commands/desktop-link.ts` `recordDesktopProgress(ctx, token, input)`.
- **What `recordDesktopProgress` does:**
  1. Resolve the session in one transaction. Take `pairing_codes` where `kind='link' AND code_hash=sha256(token) AND used_at IS NULL AND expires_at > now`, join `installer_sessions` on `pairing_code_id` with `channel='desktop'`, and lock it `FOR UPDATE`. No row gives 404 (same as the token route). The token is **not** spent.
  2. Append the step through a helper factored out of `recordInstallerProgress` (`appendInstallerStep(tx, sessionId, entry)`, same `MAX_STEPS` and `reason`-only-with-`needs_you` rules). Both routes use it.
  3. When `status==='needs_you' && reason==='virtualization_off' && guide_sent_at IS NULL`, set `guide_sent_at=now` (the once-per-session lock).
  4. After commit, call `sendFirmwareGuide(ctx, userId, firmwareGuideFor(...))`:
     - mail template `virtualization-guide`;
     - push through `notifyUsers` (`runner_alerts`, subject `virt-guide:${sessionId}`, url `/help/install-troubleshooting#windows-virtualization`).
  5. Answer `guideSent = mailOk || pushSent.length > 0` when it sent. On a repeat report, answer whether it was sent before (`guide_sent_at` not null).
- **Logging.** Check that the request logger redacts the `authorization` header. `gwpl_` is already redacted in URLs (`app.ts` ~l.398), and the token is never in the URL here.
- **Web page following along (rev).** A4b's `DesktopAppDownload.tsx` already polls `useInstallerStatus(session.id)`. Render from the latest `linux-feature` step:
  - the fr-09 block with the model, as A12 draws it in `AddWorkstationWizard`, shared through a small component;
  - the fr-10 block;
  - the fr-05 callout without buttons when `restart:true`.

  It is read-only and needs no new web route.
- The app sends `restart_needed` (`restart:true`) when it enters `restart-needed`. It sends nothing else.

### 4.6 Help docs (Part A5-4) (unchanged)

Keep every anchor.

- `install-troubleshooting.md` `#windows-restart`, `#administrator-rights` and `#windows-virtualization`: the one-prompt/one-restart flow, the resume, fr-09/fr-10, the guide e-mail/push and the generic "UEFI Firmware Settings" route. Keep the terminal installer sentences.
- `workstations-and-installer.md` `#windows`.
- Regenerate the assistant pack (`assistant-pack.test.ts`).
- `docs/USER-GUIDE.md` §3.4.
- CHANGELOG.
- **(rev)** One sentence: if setup waits longer than 30 minutes after the download (for example "Later"), the app asks for a new link from the Add workstation page. This is A4b's expired state.

### 4.7 Data model and API summary (rev)

- Migration **`apps/server/migrations/3051_installer_guide_sent.sql`** (the next free number after 3050 on `d132c5b83`; recheck at build): `ALTER TABLE installer_sessions ADD COLUMN IF NOT EXISTS guide_sent_at timestamptz;`.
- New route `POST /desktop/progress` (Bearer link token). `POST /install/:token/progress` is unchanged apart from the shared append helper.
- No secret is stored or sent beyond A4b's own link token:
  - the token goes to the server it came from;
  - on disk it exists only DPAPI-encrypted, and only while a restart is pending;
  - it is never placed in RunOnce, argv or env.

## 5. Screen words

**Drawn (verbatim):** all quoted strings in §2.3. fr-09/fr-10 come from `OFFICE_TEXT`; the rest go in `WIN_SETUP_TEXT`.

**Undrawn (mark `// undrawn`, list them in the card thread):**

- the line 1 sentence for build < 22000;
- the no-model variants;
- the guide-not-sent line;
- "Windows did not finish turning on the Linux feature.";
- the IT note;
- the non-Dell guide steps;
- **(rev)** "A runner is already set up in {distro}. Use the terminal installer to move it."

## 6. Tests

**Server:**

- *Pre-flight:* `Invoke-AppPreflight` contains no `wsl.exe`, `Get-WindowsOptionalFeature`, `Enable-`, `Set-`, `New-Item`, `Remove-`, `Register-`, **`Send-Report`** (rev) or `Read-Host`. It uses `Test-CanElevate` and `Get-Virtualization -NoElevation`.
- *Continue:* its body (and the functions it calls, sliced by name) has no `wsl.exe --install`, `wsl.exe --update`, `Enable-WindowsOptionalFeature`, `Get-WindowsOptionalFeature`, `Request-Restart`, `RunOnce`, `Start-Process … RunAs`, `Show-NeedsYou`, `Read-Choice` or reachable `Read-Host`. **(rev)** `Install-DedicatedDistro` does **not** pass `--app`.
- *Office (rev):* `Invoke-AppOffice` has no `Read-Host`/`Read-Choice`. It pairs with `--link-token-stdin` and never puts the token in argv. The app script render carries the office pins (`$OfficeNodeX64Url` is not empty when pins exist).
- *Dispatch:* before `# ---- 0.`, only the three phase names.
- *Terminal path unchanged:* all installer-* tests pass; HKLM RunOnce and step 0/0a are still there; the bash output of `render-installers.ts` is identical to the base (`cmp` in the handoff).
- *Desktop progress (rev):*
  - a valid link token appends a step to the desktop session;
  - used, expired, unknown or script-channel tokens give 404;
  - the token is not spent (link pairing still works afterwards);
  - `virtualization_off` sends once (mail and push mocks called once over two reports, `guideSent` true both times);
  - an unknown model gives the generic guide;
  - there is no send for other reasons;
  - `restart:true` is stored and shown;
  - the Authorization header does not appear in logs.
- *ASCII:* the existing test.

**Shared:** `firmwareGuideFor` cases; 4 steps each; `{setting}`; `WIN_SETUP_TEXT`/`OFFICE_TEXT` verbatim against `GW2-02-SCREENS.md`.

**Runner (rev):** `pair --link-token-stdin` reads the token from stdin, rejects a bad pattern, never prints it, and works with `--office`.

**Desktop:**

- *Transition table:* as in the first version (clean, existing WSL, existing distro, no admin, `off`, `maybe-off` twice, refused, still not usable after resume, every exit from an armed state disarms), plus **(rev)**:
  - `olderRunner` set: `older-runner` before any elevation;
  - every disarm also clears `pendingLink`.
- *`windows-admin.ts`:* the allowlist; `windowsAdminOutcome` maps a refusal to `refused`, 3010 to restart, 20/21 to failed, 0 to done.
- *Fix routing (rev):* on win32, Fix all with `turn-on-windows-feature` plus a WSL admin fix makes one elevated `Guildwise.exe --admin fix` and one WSL-root call. On Linux and macOS it behaves as before.
- *`setup-state.ts` (rev):*
  - `pendingLink` is written only through the injected encrypt, never as plain text;
  - it is not written when encryption is unavailable;
  - it is deleted on read and on disarm.
- *Controller (rev):*
  - win32 `install` goes through `windowsSetup`, and Linux/macOS still use `elevate(installCommand)`;
  - `restoreLink` gives `waiting` without `confirm`;
  - after `done`, `refresh()` pairs by link.
- *main (rev):* `--admin` takes the headless branch, with no lock, tray or protocol registration (test the argument routing helper).
- *`win-resume.ts`:* the argv; no token, `runas` or `powershell` in the data.
- *`win-script.ts`:* only `GWAPP ` lines; stdin is passed for office only.
- *Renderer:* fr-04/05/09/10 words; the guide modal; Restart now/Later.

**Web:** `DesktopAppDownload` shows the fr-09 block with the model, fr-10, and the fr-05 callout (no buttons) from the desktop session's steps.

**E2E (tester, new spec `e2e/tests/windows-setup.spec.ts`).** Drive the desktop download page with simulated `POST /desktop/progress` reports using a link token minted through `/api/workstations/desktop-links`: virtualization off, no rights, restart needed, nothing (existing WSL). No existing spec changes.

**Manual (no Windows here), as in the first version, plus (rev):**

- after the restart, the app pairs by link without asking again, and `setup-state.json` has no `pendingLink`;
- a PC with a pre-2.0 terminal-installed runner in Ubuntu shows the older-runner state and changes nothing.

## 7. The split (four parts, built in this order on this card)

| Part | Scope | Needs | Size |
|---|---|---|---|
| **A5-1 Script app mode** | `windows.ps1` dispatch, `Write-AppEvent`, `Wait-Close`, `Invoke-AppPreflight` / `Invoke-AppContinue` / `Invoke-AppOffice`, the no-elevation helpers, `Get-OlderRunnerDistro`; office pins in `appInstallerScript`; runner `pair --link-token-stdin`; shared `WinAppEventSchema`; server and runner tests | A12 (landed) | ~300 lines |
| **A5-2 Phone guide** | shared `firmware-guides.ts`, `WIN_SETUP_TEXT`, `DesktopProgressRequestSchema`; `POST /desktop/progress`, `appendInstallerStep`, migration 3051, mail template, push; web blocks in `DesktopAppDownload` | A5-1 | ~350 lines |
| **A5-3 App flow** | `apps/desktop` `windows-setup.ts`, `windows-admin.ts` (+ `main/index.ts` `--admin` branch), `win-resume.ts`, `win-script.ts`, `setup-state.ts` with `pendingLink`; `Controller` win32 delegation, `restoreLink`; Fix routing; renderer states and the guide modal | A4a/A4b (landed) | ~650 lines |
| **A5-4 Docs** | help articles, assistant pack, USER-GUIDE, CHANGELOG | A5-1..3 | ~80 lines |

GWP-266 and GWP-267 have merged, so all four can be built now. Build A5-1 first.

## 8. Acceptance criteria → design (unchanged, with rev pointers)

| AC | Design |
|---|---|
| Clean Win11: ≤ 1 UAC, ≤ 1 restart, no terminal | §4.1; the single `--admin fix` (§4.3); no edge for a second elevation or restart; hidden `-NonInteractive` phases with no `Read-Host` (§4.2); the Fix-all routing keeps one prompt (rev) |
| No Ubuntu name or password | App mode takes only the dedicated path; the default-distribution path is unreachable (§4.2) |
| fr-05, resume after sign-in, entry gone | HKCU RunOnce, armed only in restart-needed / virtualization-off, disarmed everywhere; the link survives the restart encrypted, so pairing still works (rev, §4.3) |
| Virtualization off: before any change, model guide, phone | Read-only preflight; §3.3 rule; `firmwareGuideFor`; e-mail and push once per session through `/desktop/progress` (rev, §4.5) |
| No admin: fr-10, three ways, nothing changed | `Test-CanElevate` in preflight; fr-10 before any elevation; the office option non-interactive with the link token (rev) |
| Existing WSL reused | `needsElevation=false`; the dedicated distro reused; user distros only read; an older runner is detected, not touched (rev) |
| Drawn states, verbatim words | `WinSetupView` (§4.3); the words test (§6) |
| Old way keeps working | Terminal path unchanged; Linux/macOS app install unchanged (rev); existing tests; bash `cmp` |
| Help describes the new flow | §4.6 |

## 9. Assumptions (rev: reviewed against landed code)

See §0. #1 holds with three corrections, #2 and #3 did not hold, #4 held only before a restart, and #5 holds for the names
with four corrections. All are now designed against the landed code. No open assumptions remain about GWP-266, GWP-267
or GWP-244.

## 10. Risks

- **No Windows here.** Unverified:
  - that `Win32_OptionalFeature` is readable without admin;
  - that HKCU RunOnce runs unelevated;
  - that `Register-ScheduledTask` for one's own account works unelevated;
  - DISM 3010;
  - `shutdown /r` for an interactive user;
  - **(rev)** that `safeStorage` (DPAPI) works in a RunOnce-started process right after sign-in. It should, because DPAPI is tied to the user's logon.

  The manual tests are required.
- **Electron `--admin` mode** must run before the lock and the module-level setup. A mistake looks like "nothing happens after Yes". This is covered by the routing test.
- **Per-user app install**: a swapped exe shows an unknown publisher once A4c signs. Accepted.
- **The `maybe-off` pass** may waste the one restart on a real VT-off PC.
- **Maker guides** need checking against vendor pages.
- **(rev) Link expiry**: the token lasts 30 minutes from the download. A long "Later" ends in A4b's expired state, and the person gets a new link from the page. Not extended here, because extending it would change A4b's credential lifetime.
- **(rev) Reporting with the link token** widens what the token can do: it can append steps to its own session. It still cannot pair twice, cannot read anything, and is not spent.
- Rare cases go in the card thread, not the backlog:
  - Windows 10;
  - ARM;
  - Group Policy blocking WSL, DISM or scripts;
  - Smart App Control;
  - `hypervisorlaunchtype off`;
  - an already-pending Windows Update restart;
  - BitLocker recovery after BIOS changes;
  - **(rev)** a pre-2.0 runner in the user's Ubuntu: the app stops and points to the terminal installer.
