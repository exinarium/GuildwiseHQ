# GWP-814: Windows installer (office work only): say how long it waits for the AI key, and let the person skip it

Card 209, bug fix for 2.0. Windows counterpart of GWP-796 (Linux, Mac and the Linux part inside WSL). Only
`apps/server/src/installer/templates/windows.ps1` (office branch) and its tests change.

## 1. The question

The office branch of the Windows installer (`Install-Office`, steps 5 and 6) has two silent waits:

1. **The runner's page** (development L404-411): up to 60 x 1 s for `window\port` and `office-token` under
   `%USERPROFILE%\.config\aom-runner`. Nothing is printed first. On time-out: `Stop-Office 'This PC did not connect.'`
   (wrong words: the PC *did* pair a few lines earlier).
2. **The AI key** (L412-433): opens `http://127.0.0.1:<port>/office#<token>`, prints
   `Enter your AI API key on the page that opened in your browser. This window waits for it.`, then polls
   `/api/office/state` 180 x 5 s (15 min). No limit on screen, no skip key. On time-out:
   `Stop-Office 'No key was entered in time. Run the same command again to carry on.'` (exit 1, summary `failed`).

How do we make both say what they wait for and for how long, make the AI key wait skippable with the GWP-796 key and
words, keep the install successful after a skip or a time-out, tell the person how to add the key later, and never fail
on reading a key when nobody is at the keyboard?

## 2. Findings

### 2.1 What GWP-796 delivers (branch `guildwise/gwp-796-installer-linux-mac-safety-choice-right`, stage test)

Read from the branch's `common.sh` diff and its design report. The Windows design copies these words exactly:

| GWP-796 (bash) | Text |
|---|---|
| `wait_line` | `    Waiting for <what> (at most <limit>). Press S to skip.` |
| `wait_required` (CEO ruling, ledger 34718d02) | `    Waiting for <what> (at most <limit>). This step cannot be skipped; Ctrl+C stops the install.` |
| `step_skipped` | `    [-]  Skipped (<why>). Later: <how to finish>` (yellow); `<why>` is `you pressed S` or `nothing came within <limit>` |
| `skipped_list` (summary) | `  Not finished yet; you can finish each one later:` then `    - <step>: <how>` |
| `human_secs` | 30 -> `30 seconds`, 60 -> `1 minute`, 300 -> `5 minutes`, 900 -> `15 minutes`, 1 -> `1 second` |
| skip key | **S**, either case, one key press, no Enter; Ctrl+C keeps its meaning (abort) |
| progress | `report <step> waiting <what> <limitSeconds>`, `report <step> skipped <why>`; shared schema gets `waiting`/`skipped`/`off` and optional `limitSeconds` (1..86400, only kept with `waiting`) |
| exit / summary | skips never change the exit code or the `summary done success` report |

GWP-796 does not touch `windows.ps1` (its diff has no Windows file). The WSL part already runs `linux.sh`, so it gets the
GWP-796 waits by itself. GWP-244 (which built the office branch) is done and merged: no open branch overlaps.

### 2.2 The office branch today

- `Install-Office` runs in the person's own PowerShell window (`irm | iex`, terminal path, then `exit 0`) or in the
  desktop app's hidden window (`--app-phase=office`, `-NonInteractive`, stdin = the link token pipe, `$script:AppMode`).
- The whole script has `trap { Stop-Install "Unexpected problem: …" }`. Any terminating .NET exception that is not
  caught locally ends the install. `[Console]::KeyAvailable` and `[Console]::ReadKey()` **throw**
  `InvalidOperationException` when input is redirected or there is no console (the app's hidden window, a scheduled
  task, the test harness). So an unguarded key read would turn every unattended run into "Unexpected problem".
- The office token is new on every runner start and stays valid while that runner runs (`window/server.ts`
  `writeOfficeToken`, checked per request). The port is in `window\port`. Both files are rewritten on every start, and
  the runner starts at every sign-in (HKCU Run, `start-runner.cmd`).
- **There is no way today to reopen the key page later.** The runner CLI has no command for it, and the server never
  knows the token (the key never goes to the server). "Run the same command again" (today's time-out text) is not
  reliable either: the install link is short-lived and single use (`linkFailedLines`: "This install link has expired or
  was already used").
- The desktop app reads `GWAPP` lines with `WinAppEventSchema`: step statuses are only `start|ok|warn`; other lines are
  dropped (no error). `done` + exit 0 = success. Its office phase limit is 60 min (`CONTINUE_TIMEOUT_MS`), above 15 min.
- The web (`OfficeSetup.tsx` `officeView`): `summary done success` shows "connected" with **Meet your office agent**;
  the last `office-key` step otherwise shows "enter the key". It does not know `skipped` yet (GWP-797's area).
- Tests: `installer-office.test.ts` checks the rendered script as text (`fn(ps, name)` slices one function).
  `installer-wsl.test.ts` has a `pwsh` harness (`describe.skipIf(!hasPwsh)`) that loads named functions from the
  rendered script with the PowerShell parser and runs a body under `pwsh -NonInteractive` with stdin piped. CI runs on
  `ubuntu-24.04` (GitHub image ships PowerShell 7), so pwsh tests run in CI. This workstation has no `pwsh`.

## 3. Options compared

**A. The runner's page wait (60 s).**
- **A1 (chosen): a required wait.** It shows what and the limit and says it cannot be skipped (the GWP-796 ruling for
  waits that guard something the install needs). After the limit, the existing stop, with true words and how to finish.
  Without the page there is nothing to enter the key on; a page that does not come up in a minute usually means the
  runner did not start or its port is taken (the page then serves nothing), so going on would only hide the problem.
- A2: S skips it and the install goes on to "add the key later". Rejected: the "later" path needs the same page, so the
  person would be told to do something that does not work, and the card asks for a skip key only on the AI key wait.

**B. How the person adds the AI key later.**
- **B1 (chosen): a launcher file `add-ai-key.cmd` in the office folder** (`%LOCALAPPDATA%\GuildwiseHQ\office`), written
  next to `start-runner.cmd`. It reads the current port and token at click time and opens the key page. Installer-only,
  works for any runner release, nothing secret in it (it reads the token file, owner-only, at run time).
- B2: a runner CLI command (`aom-runner office open`). Rejected: needs a runner release change, and older releases on a
  server would not have it.
- B3: "Run the same command again". Rejected: the link is single use and short-lived (2.2).
- B4: the Computers page in the browser. Rejected: the server never knows the token or the key.

**C. Where the waiting logic lives.**
- **C1 (chosen): small shared helpers in `windows.ps1`** (`Format-Seconds`, `Test-Keyboard`, `Read-SkipKey`,
  `Clear-SkipKeys`, `Wait-Until`, `Write-Skipped`, `Write-SkippedList`) next to `Wait-Close`, mirroring the GWP-796
  bash helpers. Any later Windows wait can reuse them, and pwsh tests can run them alone.
- C2: inline loops in `Install-Office`. Rejected: untestable (downloads, pairing) and no reuse.
- Texts as `render.ts` parameters: rejected; they are fixed words, like the bash templates.

**D. The key read.**
- **D1 (chosen): guard first, then a local catch.** `Test-Keyboard` is false in app mode, with `GUILDWISE_YES=1`, when
  `[Console]::IsInputRedirected`, when `-not [Environment]::UserInteractive`, or when the host is not `ConsoleHost`
  (ISE and other hosts have no console keys). Only then `[Console]::KeyAvailable`/`ReadKey($true)`, inside a local
  `try { } catch { }` that returns `$false`, so even an odd host can never reach the script-level `trap`.
- D2: `$Host.UI.RawUI.KeyAvailable`. Rejected: also throws in some hosts and reads key-up events twice.

## 4. Design

### 4.1 Script variables (next to `$OfficeDir`)

```powershell
# The longest the office install waits: for the runner's page to start, and for the AI key on that page.
$OfficePageWaitSeconds = 60
$OfficeKeyWaitSeconds = 900
```

The limits are unchanged (60 s and 15 min; GWP-796 did not change an equivalent). Tests set them to 2.

### 4.2 Helpers (after `Wait-Close`, before `Write-Info`)

```powershell
# ---- waits: what it waits for, the longest it waits, and the key that skips it (the same words as the Linux installer) --
# A skip (S) and a time limit both end the wait and the installer goes on; the summary lists how to finish it later.
# Ctrl+C still stops the whole installation.
$script:Skipped = @()

# Format-Seconds 30 -> '30 seconds'; 60 -> '1 minute'; 900 -> '15 minutes'
function Format-Seconds([int]$Seconds) {
  if ($Seconds -ge 60 -and $Seconds % 60 -eq 0) {
    $m = $Seconds / 60
    if ($m -eq 1) { return '1 minute' }
    return "$m minutes"
  }
  if ($Seconds -eq 1) { return '1 second' }
  return "$Seconds seconds"
}

# A person at this window's keyboard: not the app's hidden window, not GUILDWISE_YES=1, a console host whose input is not
# redirected. Never throws.
function Test-Keyboard {
  if ($script:AppMode -or $env:GUILDWISE_YES -eq '1') { return $false }
  try { return ($Host.Name -eq 'ConsoleHost' -and [Environment]::UserInteractive -and -not [Console]::IsInputRedirected) }
  catch { return $false }
}

# $true when S was pressed since the last look. Never waits and never throws; without a keyboard always $false.
function Read-SkipKey {
  if (-not (Test-Keyboard)) { return $false }
  try {
    while ([Console]::KeyAvailable) {
      if ([Console]::ReadKey($true).Key -eq [ConsoleKey]::S) { return $true }
    }
  } catch { }
  return $false
}

# Keys typed before a wait (for example during the pairing) must not skip it.
function Clear-SkipKeys {
  if (-not (Test-Keyboard)) { return }
  try { while ([Console]::KeyAvailable) { $null = [Console]::ReadKey($true) } } catch { }
}

# Wait-Until <what> <seconds> <check> [-Every <s>] [-Step <name>] [-Required]: runs the check about every -Every seconds
# until it returns $true ('done'), S is pressed ('skipped') or the time runs out ('timeout'). The first line says what it
# waits for, the longest it waits and the key that skips it; -Required says instead that it cannot be skipped and reads no
# key. Counts rounds as well as the clock, so a stubbed Start-Sleep cannot make it endless.
# The check runs in a child scope of the caller: give it a hashtable to fill, and do not name its variables like these
# parameters.
function Wait-Until([string]$What, [int]$Seconds, [scriptblock]$Check, [int]$Every = 1, [string]$Step = $script:CurrentStep, [switch]$Required) {
  $limit = Format-Seconds $Seconds
  if ($Required) { Write-Host "    Waiting for $What (at most $limit). This step cannot be skipped; Ctrl+C stops the install." }
  else { Clear-SkipKeys; Write-Host "    Waiting for $What (at most $limit). Press S to skip." }
  Send-Report $Step 'waiting' $What -LimitSeconds $Seconds
  $clock = [Diagnostics.Stopwatch]::StartNew()
  $nextCheck = 0.0
  $rounds = 0
  while ($clock.Elapsed.TotalSeconds -lt $Seconds -and $rounds -lt ($Seconds * 4)) {
    if ($clock.Elapsed.TotalSeconds -ge $nextCheck) {
      if (& $Check) { return 'done' }
      $nextCheck = $clock.Elapsed.TotalSeconds + $Every
    }
    if (-not $Required -and (Read-SkipKey)) { return 'skipped' }
    Start-Sleep -Milliseconds 250
    $rounds++
  }
  if (& $Check) { return 'done' }
  return 'timeout'
}

# Write-Skipped <why> <how to finish later> <label> [-Step]: a step that did not happen; the installer goes on.
function Write-Skipped([string]$Why, [string]$Later, [string]$Label, [string]$Step = $script:CurrentStep) {
  Write-Host "    [-]  Skipped ($Why). Later: $Later" -ForegroundColor Yellow
  $script:Skipped += "${Label}: $Later"
  Send-Report $Step 'skipped' $Why
  # the app knows start/ok/warn only
  Write-AppEvent @{ type = 'step'; step = $Step; status = 'warn'; detail = "Skipped ($Why). Later: $Later" }
}

# The steps that were skipped (S or a time limit) and how to finish each one later.
function Write-SkippedList {
  if ($script:Skipped.Count -eq 0) { return }
  Write-Host '  Not finished yet; you can finish each one later:'
  foreach ($s in $script:Skipped) { Write-Host "    - $s" }
}
```

PowerShell 5.1 only: no `? :`, `??`, `&&`/`||`, no `-AsHashtable`. `[Console]::IsInputRedirected` is .NET 4.5, which
5.1 always has.

### 4.3 `Send-Report`: the time limit

```powershell
function Send-Report([string]$Step, [string]$Status, [string]$Detail = '', [string]$Reason = '', [int]$LimitSeconds = 0) {
  …
    if ($Reason) { $report.reason = $Reason }
    # the longest a wait lasts (the install page shows it): only with waiting
    if ($Status -eq 'waiting' -and $LimitSeconds -gt 0 -and $LimitSeconds -le 86400) { $report.limitSeconds = $LimitSeconds }
  …
}
```

All existing callers pass at most four arguments by position: unchanged.

### 4.4 `Stop-Office`: an optional "how to finish" line

`function Stop-Office([string]$What, [string]$Todo = '')`: in the terminal, print `    $Todo` after the `[x]` line
(like `Stop-Install`), before the existing `Help:` line. App mode is unchanged (`failed` with `detail = $What`,
`help = $OfficeHelp`). Existing one-argument callers are unchanged.

### 4.5 `Install-Office` steps 4 to 6

Step 4, after `start-runner.cmd`, also writes the launcher (ASCII; `%USERPROFILE%` stays literal so a non-ASCII user
name never goes through the ASCII encoding):

```powershell
  # how to add (or change) the AI key later: opens the key page with the token of the runner that runs now
  $keyLauncher = Join-Path $OfficeDir 'add-ai-key.cmd'
  Set-Content -Path $keyLauncher -Encoding ASCII -Value (@(
      '@echo off', 'set PORT=', 'set TOKEN=',
      'set /p PORT=<"%USERPROFILE%\.config\aom-runner\window\port"',
      'set /p TOKEN=<"%USERPROFILE%\.config\aom-runner\office-token"',
      "if not defined TOKEN (echo The $AppName runner is not running. Sign out of Windows and in again, then open this file again.& pause& exit /b 1)",
      'start "" "http://127.0.0.1:%PORT%/office#%TOKEN%"'
    ) -join "`r`n")
```

(Check the `$AppName` value has no `(`/`)`/`&`; the path literal must match `$policy`, which is
`Join-Path $env:USERPROFILE '.config\aom-runner'`.)

Step 5, the page (a required wait):

```powershell
  # 5. the runner's own page on this PC; the install needs it for the key, so it cannot be skipped
  $policy = Join-Path $env:USERPROFILE '.config\aom-runner'
  $page = @{ Port = ''; Token = '' }
  $found = Wait-Until "the runner's page on this PC to start" $OfficePageWaitSeconds {
    $page.Port = [string](Get-Content (Join-Path $policy 'window\port') -ErrorAction SilentlyContinue | Select-Object -First 1)
    $page.Token = [string](Get-Content (Join-Path $policy 'office-token') -ErrorAction SilentlyContinue | Select-Object -First 1)
    return [bool]($page.Port -and $page.Token)
  } -Required
  if ($found -ne 'done') {
    Stop-Office "The runner's page on this PC did not start within $(Format-Seconds $OfficePageWaitSeconds)." "Restart this PC (the runner starts when you sign in), then open $keyLauncher to add your AI API key."
  }
  Complete-OfficeKey $page.Port $page.Token $keyLauncher
}
```

Steps 5b-6 move into a new function (testable on its own, without downloads or pairing):

```powershell
# The AI key, on the runner's own page on this PC (the key never goes to the server). S or the time limit does not end
# the install: it finishes as ready and says how to add the key later.
function Complete-OfficeKey([string]$Port, [string]$Token, [string]$Launcher) {
  Start-Process "http://127.0.0.1:$Port/office#$Token"
  Send-Report 'office-key' 'needs_you' 'Paste key'
  Write-Host 'Enter your AI API key on the page that opened in your browser.'
  $key = @{ State = $null }
  $result = Wait-Until 'your AI API key on that page' $OfficeKeyWaitSeconds {
    try {
      $st = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/office/state" -Headers @{ Authorization = "Bearer $Token" } -TimeoutSec 5
      if ($st.keyStored -and $st.connected) { $key.State = $st; return $true }
    } catch { }
    return $false
  } -Every 5 -Step 'office-key'
  if ($result -eq 'done') { Complete-Step "$($key.State.pc) is connected for office work only" }
  else {
    $why = if ($result -eq 'skipped') { 'you pressed S' } else { "nothing came within $(Format-Seconds $OfficeKeyWaitSeconds)" }
    Write-Skipped $why "open $Launcher (it opens the AI key page on this PC)" 'Add your AI API key' -Step 'office-key'
  }
  Send-Report 'summary' 'done' 'success'
  Write-Host ''
  Write-Host "$AppName is ready for office work only." -ForegroundColor Green
  Write-SkippedList
  Write-Host "  Open $ServerUrl/settings/computers and meet your office agent."
  Write-Host '  Code projects need the Linux feature: run the same command again once it can run on this PC.'
  Write-AppEvent @{ type = 'done'; detail = 'office' }
  Wait-Close
}
```

`Complete-OfficeKey` has no `exit` and no `Stop-Office`: its caller (`Show-NeedsYou` -> `exit 0`, or
`Invoke-AppOffice` -> `exit 0`) ends with the same success as when the key arrived. The old
`Stop-Office 'No key was entered in time…'` and `'… This window waits for it.'` are removed.

What the person sees (terminal, skip):

```
Enter your AI API key on the page that opened in your browser.
    Waiting for your AI API key on that page (at most 15 minutes). Press S to skip.
    [-]  Skipped (you pressed S). Later: open C:\Users\ann\AppData\Local\GuildwiseHQ\office\add-ai-key.cmd (it opens the AI key page on this PC)

Guildwise HQ is ready for office work only.
  Not finished yet; you can finish each one later:
    - Add your AI API key: open C:\Users\ann\AppData\Local\GuildwiseHQ\office\add-ai-key.cmd (it opens the AI key page on this PC)
  Open https://…/settings/computers and meet your office agent.
  …
Press Enter to close this window
```

### 4.6 Non-interactive runs

- App mode (`-NonInteractive`, stdin piped, `$script:AppMode`): `Test-Keyboard` is false, so no key is read; the wait
  runs to 15 min (or the key arrives), then `Write-Skipped` emits a `warn` step event the app accepts, then `done`, exit 0.
  Before, the app got `failed` after 15 min.
- Scheduled task / redirected input / `GUILDWISE_YES=1` in the terminal: the same; `Wait-Close` already copes
  (`Read-Host` at end of input returns).
- Ctrl+C is untouched (`ReadKey($true)` with `TreatControlCAsInput` false keeps Ctrl+C a break).

### 4.7 Not changed

- `render.ts` / `WindowsParams`: no new parameters.
- Linux/Mac/WSL templates (GWP-796's work), the runner, the server, the web.
- Help articles: GWP-796 changed no help article text for its waits, so per the card none changes here. (Optional
  follow-up for the owner: one sentence in install-troubleshooting.md "Office work only" about S and `add-ai-key.cmd`.)

## 5. Differences from GWP-796 (name these in the PR)

1. "Later" is a file to open (`…\GuildwiseHQ\office\add-ai-key.cmd`), not a `guildwise-runner` command: the office
   runner has no CLI command for the key page and the server never knows the key or the page token.
2. S is read with `[Console]::KeyAvailable`/`ReadKey` (PowerShell has no `read -t`), at most 250 ms after the press; the
   key-state poll itself can hold it up to its 5 s HTTP limit in the worst case (localhost answers at once).
3. The 60 s wait is shown as `at most 1 minute`, which is how GWP-796's `human_secs` writes 60 s (same duration as the
   card's "60 seconds").
4. Keys typed before the wait are drained first (`Clear-SkipKeys`); bash `read` has no such buffer problem.

## 6. Tests

Static tests run everywhere; `pwsh` tests use `describe.skipIf(!hasPwsh)` and run in CI (ubuntu-24.04 has PowerShell 7).
Put them in `apps/server/test/installer-office.test.ts`. For the pwsh harness, either move the `pwsh()` loader from
`installer-wsl.test.ts` into `test/helpers/installer-ps.ts` (and import it in both, behaviour unchanged) or copy the
small loader; the harness already pipes stdin and passes `-NonInteractive`, which is exactly the unattended case.
Mocks are plain functions defined in the body after the loaded ones (a function wins over a cmdlet):
`Invoke-RestMethod`, `Start-Process`, `Wait-Close`, and `Send-Report` (collects `"$Step|$Status|$Detail|$LimitSeconds"`).

| # | Test | Kind | AC |
|---|---|---|---|
| S1 | `Install-Office` calls `Wait-Until "the runner's page on this PC to start" $OfficePageWaitSeconds` with `-Required`; script has `$OfficePageWaitSeconds = 60` and `$OfficeKeyWaitSeconds = 900` | static | 1 |
| S2 | `Wait-Until` holds `Press S to skip.` and `This step cannot be skipped; Ctrl+C stops the install.`; `Write-Skipped` holds `Skipped ($Why). Later: $Later`; `Write-SkippedList` holds `Not finished yet; you can finish each one later:`; **the same phrases are in `templates/common.sh`** (read the template file), so the wording is shared, not copied loosely | static | 2, 3 |
| S3 | the script no longer contains `This window waits for it.` or `No key was entered in time` | static | 2 |
| S4 | `Complete-OfficeKey` has no `exit` and no `Stop-Office`; it sends `'summary' 'done' 'success'` | static | 4, 5 |
| S5 | `Read-SkipKey` and `Clear-SkipKeys` call `Test-Keyboard` before `[Console]::KeyAvailable`; `Test-Keyboard` checks `AppMode`, `GUILDWISE_YES`, `IsInputRedirected`, `UserInteractive` | static | 7 |
| S6 | `Send-Report` adds `limitSeconds` only with `waiting`; the launcher text holds `%USERPROFILE%\.config\aom-runner\office-token` and `/office#%TOKEN%`; the page time-out stop names `$keyLauncher` | static | 1, 6 |
| P1 | `Format-Seconds` 1/30/60/900 -> `1 second`/`30 seconds`/`1 minute`/`15 minutes` | pwsh | 1, 2 |
| P2 | with `$ErrorActionPreference = 'Stop'` and stdin piped: `Test-Keyboard` and `Read-SkipKey` print `False`, no error, exit 0 | pwsh | 7 |
| P3 | `Wait-Until` check true -> `done`; check false, 2 s -> `timeout` in under ~4 s and prints `(at most 2 seconds). Press S to skip.`; `Read-SkipKey` mocked `$true` -> `skipped`; `-Required` with `Read-SkipKey` mocked `$true` -> still `timeout`, prints the cannot-be-skipped line | pwsh | 1, 4, 5 |
| P4 | `Complete-OfficeKey` time-out: `$OfficeKeyWaitSeconds = 2`, `Invoke-RestMethod` throws; prints `Skipped (nothing came within 2 seconds). Later: open …add-ai-key.cmd`, `is ready for office work only`, `Not finished yet`; reports `office-key|waiting|…|2`, `office-key|skipped|…`, `summary|done|success`; a line printed after the call proves it returned; exit 0 | pwsh | 3, 5, 6, 7 |
| P5 | `Complete-OfficeKey` skip: `Read-SkipKey` mocked `$true` -> `Skipped (you pressed S)`, same summary and reports, returns well before the limit | pwsh | 4, 6 |
| P6 | `Complete-OfficeKey` key arrives: `Invoke-RestMethod` returns `keyStored/connected/pc` -> `PC1 is connected for office work only`, no `Skipped`, no `Not finished yet` | pwsh | regression |
| P7 | app mode: `$script:AppMode = $true`, time-out path prints `GWAPP` lines that `parseWinAppLine` (packages/shared) accepts: a `step` `warn` and a `done` | pwsh | 7 |
| R | whole suites: installer-office, installer-windows-app, installer-render, installer-wsl (incl. its PowerShell parser test), installer-ai-provider, installer-gh | regression | 9 |

What the suites cannot cover (name in the PR): a real key press in a real Windows console (pwsh tests have no console,
so the press is mocked at `Read-SkipKey`), Windows PowerShell 5.1 itself (CI has PowerShell 7 on Linux), and opening
`add-ai-key.cmd` on Windows. These are the card's manual steps 6-8.

## 7. Acceptance criteria -> design

| AC | Where |
|---|---|
| 1. page wait says what and max | 4.5 step 5 (`Wait-Until … -Required`, `at most 1 minute`), S1, P1, P3 |
| 2. AI key wait says AI key, 15 min, skip key; old text gone | 4.5 `Complete-OfficeKey`, S2, S3, P1 |
| 3. same wording, key and "later" as GWP-796; differences named | 2.1 table, 5, S2 |
| 4. S ends the wait at once, install finishes | `Read-SkipKey` every 250 ms, P3, P5 |
| 5. time limit -> install goes on and succeeds | `Complete-OfficeKey` no exit, `summary done success`, S4, P4 |
| 6. told how to add the key later | `Write-Skipped` + `Write-SkippedList` + `add-ai-key.cmd`, P4, P5 |
| 7. no interactive console -> no key-read failure | 4.6, `Test-Keyboard` guard + local catch, S5, P2, P4, P7 |
| 8. tests, gaps named | 6 |
| 9. existing tests pass | R |

## 8. Risks

- **Web after a skip**: `officeView` shows "connected" + Meet your office agent once `summary done success` arrives,
  even without a key. That matches GWP-796's "ready, with a not-finished list" but the browser does not say the key is
  missing. Showing `skipped` in the wizard belongs to GWP-797 (same group, web part): it should treat the last
  `office-key` `skipped` as "AI key not added yet: open add-ai-key.cmd on that PC".
- **Scope trap in `Wait-Until`**: the check scriptblock runs in a child scope of `Wait-Until`; assignments to plain
  variables are lost, so it must fill a hashtable (`$page`, `$key`) and must not use the names `$What`, `$Seconds`,
  `$Check`, `$Every`, `$Step`, `$Required`. Do **not** use `.GetNewClosure()`: it hides script-scope functions and
  would break the test mocks.
- **The check must return one boolean**: pipe any output to `Out-Null`; an array is always true.
- **GWP-796 may still change words in review/test.** Then update the Windows strings and S2 reads both from the
  templates, so it fails loudly if they drift.
- No pwsh on this workstation: the builder cannot run P1-P7 locally (they skip). `scripts/lint-installers.sh` parses
  the script in the `mcr.microsoft.com/powershell` image when Docker can pull it; otherwise CI is the first run. Ask
  DevOps for pwsh only if the tester needs it.

## 9. Assumptions about unlanded dependencies (GWP-796)

1. The wait line is `Waiting for <what> (at most <limit>). Press S to skip.` and the required one ends
   `This step cannot be skipped; Ctrl+C stops the install.` If different: change the two strings in `Wait-Until`; S2
   follows the template.
2. The skip line is `Skipped (<why>). Later: <how>` with `you pressed S` / `nothing came within <limit>`, and the summary
   heading is `Not finished yet; you can finish each one later:`. If different: change `Write-Skipped`,
   `Write-SkippedList` and `Complete-OfficeKey`'s `$why`.
3. 60 s is written `1 minute`, 900 s `15 minutes` (`human_secs`). If GWP-796 writes seconds instead: change
   `Format-Seconds`.
4. The skip key is S (either case, one press). If another key: change `Read-SkipKey` and the line.
5. The server accepts `waiting` and `skipped` with optional `limitSeconds` (1..86400, kept only with `waiting`) on
   `POST /install/:token/progress`. If not merged: the reports fail with 400, which `Send-Report` swallows; the install
   is unaffected but the page shows no waiting state. That is why the build waits for GWP-796 to merge.
6. GWP-796 does not touch `windows.ps1`. If it does: merge, keep its words.
