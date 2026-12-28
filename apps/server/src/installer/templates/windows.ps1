# ---------------------------------------------------------------------------------------------------------------------
# Windows: turns on WSL2, gives the runner its own WSL distribution (guildwise-runner, cut off from Windows: no Windows
# programs, no Windows PATH, no Windows drives), keeps it running, then runs the Linux installer inside it. An existing
# runner in your Ubuntu is kept (unless this server requires signed runners or you ask to replace it); choosing to stay in
# your default distribution is possible with GUILDWISE_WSL_DISTRO=default, without that isolation.
# Safe to run again at any time. If Windows must restart, this script continues by itself when you sign in again.
# ---------------------------------------------------------------------------------------------------------------------
# Native commands (wsl.exe) write progress to stderr; cmdlets that must fail loudly say -ErrorAction Stop.
$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch { }

$WorkDir = Join-Path $env:LOCALAPPDATA 'GuildwiseHQ'
$SelfPath = Join-Path $WorkDir 'install.ps1'
$LinuxScriptPath = Join-Path $WorkDir 'install-linux.sh'
$StatePath = Join-Path $WorkDir 'state.json'
$script:StepNumber = 0
$script:StepTotal = 9
$script:CurrentStep = 'installer'
$RunnerTaskName = "$AppName runner"
$OldTaskName = 'WSL Boot'
# The runner's own distribution [rv6-4] and the pinned Ubuntu 24.04 WSL image it is made from (sha256 from Canonical's
# SHA256SUMS of that release folder).
$DedicatedDistro = 'guildwise-runner'
$UbuntuRootfs = @{
  amd64 = @{ Url = 'https://cloud-images.ubuntu.com/wsl/releases/24.04/20240423/ubuntu-noble-wsl-amd64-24.04lts.rootfs.tar.gz'; Sha256 = '2a790896740b14d637dbdc583cce1ba081ac53b9e9cdb46dc09a2f73abbd9934' }
  arm64 = @{ Url = 'https://cloud-images.ubuntu.com/wsl/releases/24.04/20240423/ubuntu-noble-wsl-arm64-24.04lts.rootfs.tar.gz'; Sha256 = 'e113b8c49af3ab49b992b8e29550fc921e689f211abc338176f8243786173a32' }
}
# Installer choices that may be set in Windows and are passed on to the Linux installer (never values from the server).
$ForwardedVars = @('GUILDWISE_YES', 'GUILDWISE_LEGACY', 'GUILDWISE_DEVOPS_ORGS', 'GUILDWISE_DOCKER', 'GUILDWISE_DOCKER_SOCKET', 'GUILDWISE_ACCEPT_ROOT_EQUIVALENT', 'GUILDWISE_ACCEPT_SHARED_DAEMON', 'GUILDWISE_SKIP_BASELINE', 'GUILDWISE_DEPLOY', 'GUILDWISE_DEPLOY_PIN_COMMIT', 'GUILDWISE_ALLOW_UNSIGNED_FROM', 'GUILDWISE_WITH_YTDLP', 'GUILDWISE_WITH_PLAYWRIGHT_BROWSER','GUILDWISE_SKIP_CLAUDE_INSTALL', 'GUILDWISE_DEVOPS_REQUESTS', 'GUILDWISE_ALLOW_SCRIPTS', 'GUILDWISE_WSL_DISTRO_NAME', 'GUILDWISE_NEW_WORKSTATION')

# App mode (--app-phase=...): the Guildwise app runs a phase unelevated in a hidden window and reads one GWAPP line per
# event from stdout. In the terminal nothing below prints such a line.
$script:AppMode = $false
function Write-AppEvent([hashtable]$E) {
  if ($script:AppMode) { [Console]::Out.WriteLine('GWAPP ' + ($E | ConvertTo-Json -Compress -Depth 5)) }
}
# The terminal waits for Enter before its window closes; the app's hidden window has nobody to press it.
function Wait-Close {
  if (-not $script:AppMode) { Read-Host 'Press Enter to close this window' | Out-Null }
}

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

function Write-Info([string]$Text) { Write-Host "    $Text" -ForegroundColor DarkGray }
function Write-Good([string]$Text) { Write-Host "    [ok] $Text" -ForegroundColor Green }
function Write-Warn([string]$Text) {
  Write-Host "    [!]  $Text" -ForegroundColor Yellow
  Write-AppEvent @{ type = 'step'; step = $script:CurrentStep; status = 'warn'; detail = $Text }
}

function Send-Report([string]$Step, [string]$Status, [string]$Detail = '', [string]$Reason = '', [int]$LimitSeconds = 0) {
  if (-not $SessionToken) { return }
  try {
    if ($Detail.Length -gt 400) { $Detail = $Detail.Substring(0, 400) }
    $report = @{ step = $Step; status = $Status; detail = $Detail }
    if ($Reason) { $report.reason = $Reason }
    # the longest a wait lasts (the install page shows it): only with waiting
    if ($Status -eq 'waiting' -and $LimitSeconds -gt 0 -and $LimitSeconds -le 86400) { $report.limitSeconds = $LimitSeconds }
    $body = $report | ConvertTo-Json -Compress
    Invoke-RestMethod -Method Post -Uri "$ServerUrl/install/$SessionToken/progress" -ContentType 'application/json' -Body $body -TimeoutSec 6 | Out-Null
  } catch { }
}

function Start-Step([string]$Title) {
  $script:StepNumber++
  $script:CurrentStep = $Title
  Write-Host ''
  Write-Host ("[{0}/{1}] {2}" -f $script:StepNumber, $script:StepTotal, $Title) -ForegroundColor White
  Send-Report $Title 'start'
  Write-AppEvent @{ type = 'step'; step = $Title; status = 'start' }
}
function Complete-Step([string]$Text) {
  Write-Good $Text
  Send-Report $script:CurrentStep 'ok' $Text
  Write-AppEvent @{ type = 'step'; step = $script:CurrentStep; status = 'ok'; detail = $Text }
}

function Stop-Install([string]$What, [string]$Todo = '') {
  if ($script:AppMode) {
    Write-AppEvent @{ type = 'failed'; step = $script:CurrentStep; detail = $What; help = $Todo }
    exit 1
  }
  Write-Host ''
  Write-Host "[x] $What" -ForegroundColor Red
  if ($Todo) { Write-Host "    $Todo" }
  Send-Report $script:CurrentStep 'fail' $What
  Send-Report 'summary' 'done' "failed: $What"
  Write-Host ''
  Write-Host "$AppName did not finish. Nothing is broken: run the same command again and it carries on where it stopped."
  Write-Host "  Help:        $ServerUrl/help#install-troubleshooting"
  Write-Host "  Contact us:  $ServerUrl/contact?from=installer"
  Wait-Close
  exit 1
}

function Get-State {
  if (Test-Path $StatePath) { try { return Get-Content $StatePath -Raw | ConvertFrom-Json } catch { } }
  return [pscustomobject]@{ rebootRequested = $false; wslRestarts = 0; ubuntuRestartRequested = $false; restartBootTime = '' }
}
function Save-State($State) { $State | ConvertTo-Json | Set-Content -Path $StatePath -Encoding ASCII }
# An older state file has no field for what was added later: Add-Member -Force sets it either way.
function Set-StateValue([string]$Name, $Value) {
  $state = Get-State
  $state | Add-Member -NotePropertyName $Name -NotePropertyValue $Value -Force
  Save-State $state
}

function Test-Admin {
  ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

# Text for bash inside WSL. It travels as base64 inside the command line: piping a string to a native program makes
# PowerShell append a carriage return and line feed, and a trailing CR breaks bash ("fi" followed by CR is not "fi")
# and ends up inside a password. Unix line endings only.
function ConvertTo-Base64Unix([string]$Text) {
  $unix = ($Text -replace "`r", '').TrimEnd("`n") + "`n"
  return [Convert]::ToBase64String([System.Text.UTF8Encoding]::new($false).GetBytes($unix))
}
function Invoke-WslBash([string]$Distro, [string]$User, [string]$BashScript) {
  $b64 = ConvertTo-Base64Unix $BashScript
  $out = & wsl.exe -d $Distro -u $User -- bash -c "echo $b64 | base64 -d | bash" 2>&1
  $text = ($out | Out-String) -replace "`0", ''
  return @{ Code = $LASTEXITCODE; Text = $text.Trim() }
}

function Get-Distros {
  $raw = & wsl.exe -l -q 2>$null
  # With no distribution installed wsl.exe prints an explanation (and fails): that is not a list of names.
  if (-not $raw -or $LASTEXITCODE -ne 0) { return @() }
  return @(($raw | Out-String) -replace "`0", '' -split "`r?`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ })
}

# When Windows last started. Saved with every restart request: answering N to the prompt (or never restarting) leaves it
# unchanged, so the next run can tell "back after a restart" from "run again without one".
function Get-BootTime {
  try { return (Get-CimInstance -ClassName Win32_OperatingSystem -ErrorAction Stop).LastBootUpTime.ToString('o') } catch { return '' }
}
function Test-RestartedSince {
  $then = [string](Get-State).restartBootTime
  $now = Get-BootTime
  if (-not $then -or -not $now) { return $true }
  return ([Math]::Abs(([datetime]$now - [datetime]$then).TotalSeconds) -gt 60)
}

function Request-Restart([string]$Reason) {
  $state = Get-State
  $state.rebootRequested = $true
  $state | Add-Member -NotePropertyName restartBootTime -NotePropertyValue (Get-BootTime) -Force
  Save-State $state
  $runOnce = 'HKLM:\Software\Microsoft\Windows\CurrentVersion\RunOnce'
  $cmd = "powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$SelfPath`""
  Set-ItemProperty -Path $runOnce -Name 'GuildwiseHQInstall' -Value $cmd -ErrorAction Stop
  Send-Report $script:CurrentStep 'warn' "Windows must restart: $Reason"
  Write-Host ''
  Write-Host "Windows needs to restart ($Reason)." -ForegroundColor Yellow
  Write-Host 'After the restart, sign in as usual: this setup opens again by itself (Windows may ask you to allow it) and carries on.'
  $answer = Read-Host 'Restart now? (y/N)'
  if ($answer -match '^(y|yes)$') { Restart-Computer -Force } else { Write-Host 'Restart Windows when you are ready; setup continues after you sign in.' }
  exit 0
}

$WslFeatureNames = @('Microsoft-Windows-Subsystem-Linux', 'VirtualMachinePlatform')

# A Windows feature's state read through Win32_OptionalFeature, which a standard user may read (Get-WindowsOptionalFeature
# needs administrator rights): 'Enabled', 'Disabled' or 'unknown'. Throws when it cannot be read. The same reading as
# Get-Virtualization -NoElevation, which keeps its own copy so the terminal path does not change.
function Get-FeatureStateNoElevation([string]$Name) {
  $f = Get-CimInstance -ClassName Win32_OptionalFeature -Filter "Name='$Name'" -ErrorAction Stop
  if ($f -and [int]$f.InstallState -eq 1) { return 'Enabled' }
  if ($f) { return 'Disabled' }
  return 'unknown'
}

# Whether this PC can run the virtual machine WSL2 needs, read from Windows itself (never from wsl.exe: an older wsl.exe
# looks fine on a PC with virtualization off). 'pass': a hypervisor runs, or the firmware has virtualization on.
# 'off': no hypervisor although VirtualMachinePlatform is on and Windows restarted with it, and the firmware says off.
# 'maybe-off': the same readings before VirtualMachinePlatform is on (the firmware flag alone is not trusted to stop).
# 'unknown': could not read, or an ARM PC. Only 'off' stops the installer.
# -NoElevation (before asking for administrator rights): VirtualMachinePlatform is read through Win32_OptionalFeature,
# which a standard user may read (Get-WindowsOptionalFeature needs administrator rights).
function Get-Virtualization([switch]$NoElevation) {
  try {
    $cs = Get-CimInstance -ClassName Win32_ComputerSystem -ErrorAction Stop
    $cpus = @(Get-CimInstance -ClassName Win32_Processor -ErrorAction Stop)
    if ($NoElevation) {
      $f = Get-CimInstance -ClassName Win32_OptionalFeature -Filter "Name='VirtualMachinePlatform'" -ErrorAction Stop
      $vmp = if ($f -and [int]$f.InstallState -eq 1) { 'Enabled' } elseif ($f) { 'Disabled' } else { 'unknown' }
    } else {
      $vmp = [string](Get-WindowsOptionalFeature -Online -FeatureName VirtualMachinePlatform -ErrorAction Stop).State
    }
  } catch { return @{ State = 'unknown'; Detail = "could not read it: $($_.Exception.Message)" } }
  $fw = @($cpus | ForEach-Object { $_.VirtualizationFirmwareEnabled })
  $detail = "hypervisor running: $($cs.HypervisorPresent); on in firmware: $($fw -join ', '); VirtualMachinePlatform: $vmp"
  if ($cs.HypervisorPresent -eq $true) { return @{ State = 'pass'; Detail = $detail } }
  if (@($fw | Where-Object { $_ -eq $true }).Count -gt 0) { return @{ State = 'pass'; Detail = $detail } }
  $arm = @($cpus | Where-Object { $_.Architecture -in 5, 12 }).Count -gt 0
  $saysOff = ($cs.HypervisorPresent -eq $false) -and $fw.Count -gt 0 -and @($fw | Where-Object { $_ -ne $false }).Count -eq 0
  if ($arm -or -not $saysOff) { return @{ State = 'unknown'; Detail = $detail } }
  if ($vmp -eq 'Enabled') { return @{ State = 'off'; Detail = $detail } }
  return @{ State = 'maybe-off'; Detail = $detail }
}

$script:VirtState = 'unknown'
$VirtHelp = "$ServerUrl/help/install-troubleshooting#windows-virtualization"
$VirtHint = 'Virtualization (Intel VT-x, AMD-V or SVM) may be off in the BIOS/UEFI settings of this PC (on a virtual machine: nested virtualization in its host).'
$VirtErrorPattern = '0x80370102|0x80370114|HCS_E_HYPERV_NOT_INSTALLED|virtuali[sz]ation|Hyper-V|BIOS'

# A later step that failed because WSL2 could not run: the BIOS hint goes right after the short first sentence and
# before the raw output (clipped), so it survives the 400-character limit of the progress report.
function Format-WslFailure([string]$Lead, [string]$Output = '') {
  $out = (($Output -replace "`0", '') -replace '\s+', ' ').Trim()
  if ($out.Length -gt 200) { $out = $out.Substring(0, 200) + '...' }
  $hint = if ($script:VirtState -ne 'pass' -or $out -match $VirtErrorPattern) { " $VirtHint" } else { '' }
  $tail = if ($out) { " Output: $out" } else { '' }
  return "$Lead$hint$tail"
}

# ---- office work only: a PC that cannot run the Linux feature -------------------------------------------------------------
# Reasons (the setup page shows them): no_admin, virtualization_off, linux_feature_failed. Without one, nothing below runs
# and the installer goes the normal way.
$AdminHelp = "$ServerUrl/help/install-troubleshooting#administrator-rights"
$OfficeHelp = "$ServerUrl/help/install-troubleshooting#office-work-only"
$OfficeDir = Join-Path $WorkDir 'office'
# The longest the office install waits: for the runner's page to start, and for the AI key on that page.
$OfficePageWaitSeconds = 60
$OfficeKeyWaitSeconds = 900
$OfficeRunKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$OfficeRunName = 'GuildwiseHQOffice'

# Can this user become an administrator? A member of BUILTIN\Administrators (S-1-5-32-544), also when UAC filters the
# group to "deny only" (an administrator in a normal window). When it cannot be read: yes (the normal way, as before).
function Test-CanElevate {
  if (Test-Admin) { return $true }
  try {
    $groups = & whoami.exe /groups /fo csv 2>$null
    if ($LASTEXITCODE -ne 0 -or -not $groups) { return $true }
    return [bool](($groups | Out-String) -match 'S-1-5-32-544')
  } catch { return $true }
}

# Before asking for administrator rights: why this PC cannot run the Linux feature, or '' when it may.
function Get-OfficeReason {
  if (-not (Test-CanElevate)) { return 'no_admin' }
  $v = Get-Virtualization -NoElevation
  if ($v.State -eq 'off') { return 'virtualization_off' }
  return ''
}

function Get-OfficeArch { if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'x64' } }
function Get-OfficeNode {
  if ((Get-OfficeArch) -eq 'arm64') { return @{ Url = $OfficeNodeArm64Url; Sha256 = $OfficeNodeArm64Sha256 } }
  return @{ Url = $OfficeNodeX64Url; Sha256 = $OfficeNodeX64Sha256 }
}
function Test-OfficeAvailable { $n = Get-OfficeNode; return [bool]($n.Url -and $n.Sha256) }

# Numbered choices with no default: Enter (or anything else) asks again.
function Read-Choice([string[]]$Options) {
  while ($true) {
    for ($i = 0; $i -lt $Options.Count; $i++) { Write-Host ("  {0}. {1}" -f ($i + 1), $Options[$i]) }
    $answer = (Read-Host "Type a number (1-$($Options.Count))").Trim()
    $n = 0
    if ([int]::TryParse($answer, [ref]$n) -and $n -ge 1 -and $n -le $Options.Count) { return $n }
    Write-Host 'Please type one of the numbers.' -ForegroundColor Yellow
  }
}

# The drawn choices (fr-10 for no_admin, fr-09 for virtualization). Returns 'retry' (check again / ask for administrator
# rights) or ends the installer. 'Start with office work only' is always last and never chosen for the user.
function Show-NeedsYou([string]$Reason) {
  $script:CurrentStep = 'linux-feature'
  $officeLine = 'Start with office work only'
  if (-not (Test-OfficeAvailable)) { $officeLine = "$officeLine (not available: This server's release of the Guildwise app cannot install office work only yet.)" }
  if ($Reason -eq 'no_admin') {
    $title = 'This PC is managed by someone else.'
    $body = 'Setup needs an administrator once, to turn on one Windows feature. After that, nothing runs as administrator.'
    $help = $AdminHelp
    $options = @('Ask my IT person', 'Use another computer or a server', $officeLine, 'Try again as administrator')
  } else {
    $title = 'A setting inside this PC is switched off.'
    $body = 'It is called virtualization and only you can switch it on, in the screen that appears before Windows starts.'
    if ($Reason -eq 'linux_feature_failed') { $body = 'The Linux feature did not start on this PC.' }
    $help = $VirtHelp
    $options = @('Show me how', 'Use an always-on server instead', $officeLine, 'I switched it on, check again')
  }
  Send-Report 'linux-feature' 'needs_you' $title $Reason
  while ($true) {
    Write-Host ''
    Write-Host $title -ForegroundColor Yellow
    Write-Host "    $body"
    Write-Host "    Help: $help"
    Write-Host ''
    $n = Read-Choice $options
    switch ($n) {
      1 {
        if ($Reason -eq 'no_admin') {
          $note = "Please run the $AppName setup on this PC once as an administrator. It turns on one Windows feature, the Windows Subsystem for Linux (WSL2) with the Virtual Machine Platform, so the agents can work in their own Linux space, cut off from Windows. After that, nothing runs as administrator. Details: $AdminHelp"
          try { Set-Clipboard -Value $note } catch { }
          Write-Host ''
          Write-Host $note
          Write-Host '    (copied to the clipboard)' -ForegroundColor DarkGray
          Send-Report 'summary' 'done' 'failed: waiting for an administrator'
          Wait-Close
          exit 0
        }
        try { Start-Process $VirtHelp } catch { Write-Host "    $VirtHelp" }
      }
      2 {
        Write-Host ''
        Write-Host "Add another computer or a server on $ServerUrl/settings/computers. You still run everything from this PC's browser."
        Send-Report 'summary' 'done' 'failed: another computer or a server'
        Wait-Close
        exit 0
      }
      3 {
        if (-not (Test-OfficeAvailable)) {
          Write-Host "This server's release of the Guildwise app cannot install office work only yet." -ForegroundColor Yellow
          continue
        }
        Install-Office $Reason
        exit 0
      }
      4 { return 'retry' }
    }
  }
}

function Stop-Office([string]$What, [string]$Todo = '') {
  if ($script:AppMode) {
    Write-AppEvent @{ type = 'failed'; step = 'office'; detail = $What; help = $OfficeHelp }
    exit 1
  }
  Write-Host ''
  Write-Host "[x] $What" -ForegroundColor Red
  if ($Todo) { Write-Host "    $Todo" }
  Send-Report 'office' 'fail' $What
  Send-Report 'summary' 'done' "failed: $What"
  Write-Host "    Help: $OfficeHelp"
  Wait-Close
  exit 1
}

function Test-Sha256([string]$Path, [string]$Expected) {
  return ((Get-FileHash -Algorithm SHA256 -Path $Path).Hash.ToLowerInvariant() -eq $Expected.ToLowerInvariant())
}

# Office work only: a native runner for this user, with no WSL, nothing under HKLM and no administrator rights. Only
# business agents on an AI API key run there; the key is entered on the runner's own page on this PC.
function Install-Office([string]$Reason) {
  $script:CurrentStep = 'office'
  Send-Report 'office' 'start' $Reason
  Write-Host ''
  Write-Host 'Setting up office work only (no Linux feature) ...' -ForegroundColor White
  New-Item -ItemType Directory -Path $OfficeDir -Force -ErrorAction Stop | Out-Null
  # 1. the pinned Node build, checked against the digest this server rendered into the script
  $node = Get-OfficeNode
  $zip = Join-Path $OfficeDir 'node.zip'
  try { Invoke-WebRequest -UseBasicParsing -Uri $node.Url -OutFile $zip -ErrorAction Stop }
  catch { Stop-Office "Could not download Node from $($node.Url): $($_.Exception.Message)" }
  if (-not (Test-Sha256 $zip $node.Sha256)) { Stop-Office 'The Node download did not match its pinned checksum.' }
  $nodeDir = Join-Path $OfficeDir 'node'
  Remove-Item -Recurse -Force $nodeDir -ErrorAction SilentlyContinue
  Expand-Archive -Path $zip -DestinationPath (Join-Path $OfficeDir 'node-unpack') -Force
  $inner = Get-ChildItem (Join-Path $OfficeDir 'node-unpack') -Directory | Select-Object -First 1
  Move-Item $inner.FullName $nodeDir
  Remove-Item -Recurse -Force (Join-Path $OfficeDir 'node-unpack'), $zip -ErrorAction SilentlyContinue
  $nodeExe = Join-Path $nodeDir 'node.exe'
  Write-Good 'Node is ready'
  # 2. the runner release: the manifest's signature first, then the tarball's sha256 from the manifest
  $manifest = Join-Path $OfficeDir 'manifest.json'
  $sig = Join-Path $OfficeDir 'manifest.json.minisig'
  try {
    Invoke-WebRequest -UseBasicParsing -Uri "$ServerUrl/api/runner/releases/manifest.json" -OutFile $manifest -ErrorAction Stop
    Invoke-WebRequest -UseBasicParsing -Uri "$ServerUrl/api/runner/releases/manifest.json.minisig" -OutFile $sig -ErrorAction Stop
  } catch { Stop-Office "Could not fetch the Guildwise app release from $ServerUrl." }
  if ($ReleasePubkey) {
    $env:GW_PUB = $ReleasePubkey; $env:GW_FILE = $manifest; $env:GW_SIG = $sig
    $verify = 'const fs=require("fs"),c=require("crypto");const f=(m)=>{process.stderr.write(m+"\n");process.exit(1)};const pk=Buffer.from(String(process.env.GW_PUB).trim(),"base64");if(pk.length!==42||pk[0]!==0x45||pk[1]!==0x64)f("not a minisign key");const l=fs.readFileSync(process.env.GW_SIG,"utf8").split(/\r?\n/);const s=Buffer.from(l[1]||"","base64");if(s.length!==74)f("not a minisign signature");const a=s.subarray(0,2).toString("latin1");if(a!=="Ed"&&a!=="ED")f("unknown algorithm");if(!s.subarray(2,10).equals(pk.subarray(2,10)))f("signed by another key");const k=c.createPublicKey({key:Buffer.concat([Buffer.from("302a300506032b6570032100","hex"),pk.subarray(10)]),format:"der",type:"spki"});let m=fs.readFileSync(process.env.GW_FILE);if(a==="ED")m=c.createHash("blake2b512").update(m).digest();if(!c.verify(null,m,k,s.subarray(10)))f("the signature does not match");const t=(l[2]||"").slice(17),g=Buffer.from(l[3]||"","base64");if(g.length!==64||!c.verify(null,Buffer.concat([s.subarray(10),Buffer.from(t,"utf8")]),k,g))f("the trusted comment was changed");'
    & $nodeExe -e $verify 2>&1 | Out-Null
    if ($LASTEXITCODE -ne 0) { Stop-Office 'The signature of the Guildwise app release did not verify. Do not install it; tell your administrator.' }
  } elseif ($RequireSignedRunners) { Stop-Office 'This server requires signed releases of the Guildwise app but has no release key.' }
  $m = Get-Content $manifest -Raw | ConvertFrom-Json
  if ([string]$m.version -notmatch '^\d+\.\d+\.\d+' -or [string]$m.sha256 -notmatch '^[0-9a-f]{64}$' -or [string]$m.file -notmatch '^aom-runner-[0-9A-Za-z.+-]+\.tgz$') { Stop-Office 'The Guildwise app release manifest is not valid.' }
  $tgz = Join-Path $OfficeDir $m.file
  try { Invoke-WebRequest -UseBasicParsing -Uri "$ServerUrl/api/runner/releases/$($m.file)" -OutFile $tgz -ErrorAction Stop }
  catch { Stop-Office "Could not download the Guildwise app from $ServerUrl." }
  if (-not (Test-Sha256 $tgz $m.sha256)) { Stop-Office 'The Guildwise app download did not match the checksum in its release manifest.' }
  $runnerDir = Join-Path $OfficeDir "runner\$($m.version)"
  New-Item -ItemType Directory -Path $runnerDir -Force | Out-Null
  & tar.exe -xzf $tgz -C $runnerDir 2>&1 | Out-Null
  if ($LASTEXITCODE -ne 0) { Stop-Office 'Could not unpack the Guildwise app.' }
  Remove-Item -Force $tgz -ErrorAction SilentlyContinue
  $cli = Join-Path $runnerDir 'aom-runner\dist\aom-runner.mjs'
  Write-Good "Guildwise app $($m.version) is ready"
  # 3. pair in office mode
  $name = if ($DefaultName) { $DefaultName } else { $env:COMPUTERNAME }
  if ($script:AppLinkToken) {
    # the app's download link token, on stdin only (never on a command line or in the environment)
    $script:AppLinkToken | & $nodeExe $cli pair --server $ServerUrl --link-token-stdin --name $name --office --office-reason $Reason
  } else {
    & $nodeExe $cli pair --server $ServerUrl --code $PairingCode --name $name --office --office-reason $Reason
  }
  if ($LASTEXITCODE -ne 0) { Send-Report 'office' 'fail' 'This PC did not connect.'; Stop-Office 'This PC did not connect.' }
  Send-Report 'Paired' 'ok' 'office work only'
  # 4. start at sign-in for this user only (HKCU, no administrator rights), and now, never as administrator
  $launcher = Join-Path $OfficeDir 'start-runner.cmd'
  Set-Content -Path $launcher -Encoding ASCII -Value "@echo off`r`n`"$nodeExe`" `"$cli`" start"
  Set-ItemProperty -Path $OfficeRunKey -Name $OfficeRunName -Value "cmd.exe /c start `"`" /min `"$launcher`"" -ErrorAction Stop
  Start-Process -FilePath 'explorer.exe' -ArgumentList "`"$launcher`""
  # how to add (or change) the AI key later: opens the key page with the token of the runner that runs now
  $keyLauncher = Join-Path $OfficeDir 'add-ai-key.cmd'
  Set-Content -Path $keyLauncher -Encoding ASCII -Value (@(
      '@echo off', 'set PORT=', 'set TOKEN=',
      'set /p PORT=<"%USERPROFILE%\.config\aom-runner\window\port"',
      'set /p TOKEN=<"%USERPROFILE%\.config\aom-runner\office-token"',
      "if not defined TOKEN (echo The $AppName runner is not running. Sign out of Windows and in again, then open this file again.& pause& exit /b 1)",
      'start "" "http://127.0.0.1:%PORT%/office#%TOKEN%"'
    ) -join "`r`n")
  # 5. the runner's own page on this PC; the install needs it for the key, so it cannot be skipped
  $policy = Join-Path $env:USERPROFILE '.config\aom-runner'
  $page = @{ Port = ''; Token = '' }
  $found = Wait-Until "the Guildwise app's page on this PC to start" $OfficePageWaitSeconds {
    $page.Port = [string](Get-Content (Join-Path $policy 'window\port') -ErrorAction SilentlyContinue | Select-Object -First 1)
    $page.Token = [string](Get-Content (Join-Path $policy 'office-token') -ErrorAction SilentlyContinue | Select-Object -First 1)
    return [bool]($page.Port -and $page.Token)
  } -Required
  if ($found -ne 'done') {
    Stop-Office "The Guildwise app's page on this PC did not start within $(Format-Seconds $OfficePageWaitSeconds)." "Restart this PC (the Guildwise app starts when you sign in), then open $keyLauncher to add your AI API key."
  }
  Complete-OfficeKey $page.Port $page.Token $keyLauncher
}

# The AI key, on the runner's own page on this PC (the key never goes to the server). S or the time limit does not end
# the install: it finishes as ready and says how to add the key later.
function Complete-OfficeKey([string]$Port, [string]$Token, [string]$Launcher) {
  Start-Process "http://127.0.0.1:$Port/office#$Token"
  Send-Report 'office-key' 'needs_you' 'Paste key'
  Write-Host 'Enter your AI API key on the page that opened in your browser.'
  # 6. wait until the key is stored and the runner is connected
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

# The office runner's command line (node + the newest unpacked release), or $null when this PC never ran office work only.
function Get-OfficeCli {
  $nodeExe = Join-Path $OfficeDir 'node\node.exe'
  if (-not (Test-Path $nodeExe)) { return $null }
  $cli = Get-ChildItem (Join-Path $OfficeDir 'runner') -Directory -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending |
    ForEach-Object { Join-Path $_.FullName 'aom-runner\dist\aom-runner.mjs' } |
    Where-Object { Test-Path $_ } | Select-Object -First 1
  if (-not $cli) { return $null }
  return @{ Node = $nodeExe; Cli = $cli }
}

# The upgrade from office work only: the office runner writes its pairing proof (workstation and token) to a file in this
# user's own folder, never on a command line. The Linux runner pairs with it as `previous`, so the SAME workstation is
# re-linked (its agents stay) and its first hello without office-only makes it a full one. Returns the file, or ''.
function Export-OfficePairing {
  $office = Get-OfficeCli
  if (-not $office) { return '' }
  $proof = Join-Path $WorkDir 'office-pairing.json'
  Remove-Item -Force $proof -ErrorAction SilentlyContinue
  $name = if ($DefaultName) { $DefaultName } else { $env:COMPUTERNAME }
  & $office.Node $office.Cli pairing-proof --server $ServerUrl --name $name --out $proof 2>&1 | Out-Null
  if ($LASTEXITCODE -ne 0 -or -not (Test-Path $proof)) { Remove-Item -Force $proof -ErrorAction SilentlyContinue; return '' }
  return $proof
}

# After the Linux runner took the workstation over: the office runner forgets its pairing (its token is no longer valid
# anyway). Its folder stays for one release as a way back.
function Remove-OfficePairing {
  $office = Get-OfficeCli
  if (-not $office) { return }
  $name = if ($DefaultName) { $DefaultName } else { $env:COMPUTERNAME }
  & $office.Node $office.Cli unpair $name 2>&1 | Out-Null
}

# The normal setup on a PC that ran office work only before (the upgrade): the native runner stops at sign-in. Its folder
# stays for one release as a way back.
function Remove-OfficeAutostart {
  if (Get-ItemProperty -Path $OfficeRunKey -Name $OfficeRunName -ErrorAction SilentlyContinue) {
    Remove-ItemProperty -Path $OfficeRunKey -Name $OfficeRunName -ErrorAction SilentlyContinue
    Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
      Where-Object { $_.CommandLine -like "*$OfficeDir*" } |
      ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    Write-Info 'Office work only on this PC ends: the full Guildwise app takes over this computer.'
  }
}

# WSL2 can be used when VirtualMachinePlatform is on and wsl.exe answers --status. The legacy feature does not decide:
# the Store version of WSL runs without it. Pending is true when a feature waits for a restart.
function Get-WslReadiness {
  $states = [ordered]@{}
  foreach ($n in $WslFeatureNames) { $states[$n] = [string](Get-WindowsOptionalFeature -Online -FeatureName $n -ErrorAction Stop).State }
  $code = 1
  $raw = ''
  try { $raw = & wsl.exe --status 2>&1; $code = $LASTEXITCODE } catch { $raw = $_.Exception.Message }
  $lines = @((($raw | Out-String) -replace "`0", '') -split "`r?`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ })
  $last = if ($lines.Count -gt 0) { $lines[$lines.Count - 1] } else { '(no output)' }
  $pending = @($states.Values | Where-Object { $_ -match 'Pending' }).Count -gt 0
  $summary = (($WslFeatureNames | ForEach-Object { "$_ is $($states[$_])" }) -join '; ') + "; wsl.exe --status said: $last"
  return @{ Ready = ($states['VirtualMachinePlatform'] -eq 'Enabled' -and $code -eq 0); Pending = $pending; States = $states; Summary = $summary }
}

# Turns on every WSL feature that is not on yet. True when something changed, so that a restart is really pending.
# A failure is kept in $script:WslEnableError for the stop message instead of going to the trap.
$script:WslEnableError = ''
function Enable-WslFeatures {
  $changed = $false
  try {
    foreach ($f in $WslFeatureNames) {
      $before = [string](Get-WindowsOptionalFeature -Online -FeatureName $f -ErrorAction Stop).State
      if ($before -eq 'Enabled') { continue }
      Enable-WindowsOptionalFeature -Online -FeatureName $f -NoRestart -All -ErrorAction Stop | Out-Null
      $changed = $true
    }
  } catch { $script:WslEnableError = "Enabling $f failed: $($_.Exception.Message)" }
  return $changed
}

# ---- Docker Desktop and the runner's distribution [rv7-11] -----------------------------------------------------------------
# Docker Desktop's WSL integration gives a distribution its socket, which is root on the Docker Desktop VM, and that VM
# mounts the Windows drives: it must stay off for the runner's distribution.
function Get-DockerDesktopSettingsText {
  foreach ($n in @('settings-store.json', 'settings.json')) {
    $p = Join-Path $env:APPDATA "Docker\$n"
    if (Test-Path -LiteralPath $p) { return [System.IO.File]::ReadAllText($p) }
  }
  return ''
}
# '' when the integration is off for $Distro (or Docker Desktop is not installed); otherwise what is wrong.
function Get-DockerIntegrationProblem([string]$SettingsText, [string]$Distro, [bool]$IsDefault) {
  if (-not $SettingsText -or -not $SettingsText.Trim()) { return '' }
  try { $s = $SettingsText | ConvertFrom-Json -ErrorAction Stop } catch { return "Docker Desktop's settings could not be read, so its WSL integration cannot be confirmed off for $Distro" }
  if (@($s.integratedWslDistros | Where-Object { $_ -eq $Distro }).Count -gt 0) { return "Docker Desktop's WSL integration is on for $Distro" }
  if ($IsDefault -and $s.enableIntegrationWithDefaultWslDistro -eq $true) { return "Docker Desktop's WSL integration is on for your default WSL distribution, which is $Distro" }
  return ''
}
function Get-DefaultDistroName {
  try {
    $lxss = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Lxss'
    $guid = (Get-ItemProperty -Path $lxss -ErrorAction Stop).DefaultDistribution
    if (-not $guid) { return '' }
    return [string](Get-ItemProperty -Path (Join-Path $lxss $guid) -ErrorAction Stop).DistributionName
  } catch { return '' }
}
function Assert-NoDockerIntegration([string]$Distro) {
  $problem = Get-DockerIntegrationProblem (Get-DockerDesktopSettingsText) $Distro ((Get-DefaultDistroName) -eq $Distro)
  if ($problem) {
    Stop-Install "$problem. Its socket is root on the Docker Desktop VM, which mounts your Windows drives, so the Guildwise app would not be cut off from Windows." "Open Docker Desktop > Settings > Resources > WSL integration, switch off $Distro (and 'Enable integration with my default WSL distro' while $Distro is your default), choose Apply & restart, then run the command again. For deploys, install Docker Engine inside $Distro instead."
  }
}

# /etc/wsl.conf of the runner's distribution: no Windows programs (interop), no Windows PATH, no Windows drives, systemd
# on; with -WithUser also the default user. Root inside the distribution can change this file, which is why the runner
# never gets sudo (1.10.0 has no sudo grant at all).
function Get-DedicatedWslConfScript([switch]$WithUser) {
  $user = if ($WithUser) { "`n[user]`ndefault=$DedicatedDistro" } else { '' }
  return @'
set -e
cat > /etc/wsl.conf <<'CONF'
# Written by the workstation installer: the runner's own Linux, cut off from Windows.
[boot]
systemd=true

[interop]
enabled=false
appendWindowsPath=false

[automount]
enabled=false
mountFsTab=false
'@ + $user + @'

CONF
echo 'wsl.conf written'
'@
}

# The bash line that exports the forwarded installer choices (each value travels as base64, so no quoting can break).
function Get-ForwardedExports {
  $parts = @()
  foreach ($n in $ForwardedVars) {
    $v = [Environment]::GetEnvironmentVariable($n)
    if ($v) { $parts += "export $n=`"`$(echo $(ConvertTo-Base64Unix $v) | base64 -d)`";" }
  }
  return ($parts -join ' ')
}

# Keeps a distribution running in the background: vmIdleTimeout=-1 in .wslconfig and a task that starts it at sign-in.
function Register-KeepAlive([string]$Distro) {
  $wslConfig = Join-Path $env:USERPROFILE '.wslconfig'
  $lines = @()
  if (Test-Path $wslConfig) { $lines = @([System.IO.File]::ReadAllLines($wslConfig)) }
  $hasSetting = $lines | Where-Object { $_ -match '^\s*vmIdleTimeout\s*=\s*-1\s*$' }
  $configChanged = $false
  if (-not $hasSetting) {
    $lines = @($lines | Where-Object { $_ -notmatch '^\s*vmIdleTimeout\s*=' })
    $at = [Array]::FindIndex([string[]]$lines, [Predicate[string]]{ param($l) $l -match '^\s*\[wsl2\]\s*$' })
    if ($at -ge 0) { $lines = @($lines[0..$at]) + @('vmIdleTimeout=-1') + @($(if ($at + 1 -lt $lines.Count) { $lines[($at + 1)..($lines.Count - 1)] } else { @() })) }
    else { $lines = @($lines) + @('', '[wsl2]', 'vmIdleTimeout=-1') }
    # UTF-8 without a byte order mark, whatever the file held (Set-Content -Encoding ASCII turns accents into '?').
    [System.IO.File]::WriteAllLines($wslConfig, [string[]]$lines, [System.Text.UTF8Encoding]::new($false))
    $configChanged = $true
  }
  $taskArgs = "-d $Distro --exec sleep infinity"
  $action = New-ScheduledTaskAction -Execute 'wsl.exe' -Argument $taskArgs
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
  $principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
  Register-ScheduledTask -TaskName $RunnerTaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Description "Keeps $Distro running so the Guildwise app stays online." -Force -ErrorAction Stop | Out-Null
  # Older installs called this task "WSL Boot". Remove it, but only when it is ours: it starts wsl.exe in a distribution
  # with `--exec sleep infinity`. A task of that name that does something else is left alone.
  $oldTask = Get-ScheduledTask -TaskName $OldTaskName -ErrorAction SilentlyContinue
  if ($oldTask) {
    if (Test-OurKeepAliveTask $oldTask '') {
      try { Unregister-ScheduledTask -TaskName $OldTaskName -Confirm:$false -ErrorAction Stop; Write-Info "Removed the old $OldTaskName task (it is now called $RunnerTaskName)." }
      catch { Write-Info "Could not remove the old $OldTaskName task: $($_.Exception.Message)" }
    } else { Write-Info "A task called $OldTaskName exists but is not ours; it was left alone." }
  }
  if ($configChanged) { & wsl.exe --shutdown 2>&1 | Out-Null }
  Start-ScheduledTask -TaskName $RunnerTaskName
}
# A keep-alive task of ours: wsl.exe with `--exec sleep infinity`, in $Distro when one is named.
function Test-OurKeepAliveTask($Task, [string]$Distro) {
  $a = @($Task.Actions) | Select-Object -First 1
  if (-not $a -or [string]$a.Execute -notmatch 'wsl(\.exe)?$' -or [string]$a.Arguments -notmatch '--exec\s+sleep\s+infinity') { return $false }
  if ($Distro) { return ([string]$a.Arguments -match ('-d\s+' + [regex]::Escape($Distro) + '(\s|$)')) }
  return $true
}

# Waits for systemd in a distribution; with a user name, lets that user's services run without a login.
function Wait-Systemd([string]$Distro, [string]$LingerUser) {
  $linger = if ($LingerUser) { "loginctl enable-linger '$LingerUser' >/dev/null 2>&1 || true" } else { '' }
  $settle = @"
for i in `$(seq 1 40); do
  s=`$(systemctl is-system-running 2>/dev/null || true)
  case "`$s" in running|degraded) break ;; esac
  sleep 1
done
$linger
systemctl is-system-running 2>/dev/null || true
"@
  return (Invoke-WslBash $Distro 'root' $settle)
}

# The dedicated-distribution path (after step 2b): its own steps, then the end of the install.
function Install-DedicatedDistro {
  $script:StepTotal = $script:StepNumber + 5
  Start-Step "Building the private space (its own Linux, $DedicatedDistro)"
  if (-not (Get-Distros | Where-Object { $_ -eq $DedicatedDistro })) {
    $arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'amd64' }
    $rootfs = $UbuntuRootfs[$arch]
    $file = Join-Path $WorkDir "ubuntu-24.04-wsl-$arch.rootfs.tar.gz"
    if (-not (Test-Path $file) -or (Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash.ToLower() -ne $rootfs.Sha256) {
      Write-Info 'Downloading Ubuntu 24.04 for the private space (about 350 MB) ...'
      try { Invoke-WebRequest -UseBasicParsing -Uri $rootfs.Url -OutFile $file -ErrorAction Stop }
      catch { Stop-Install "Could not download Ubuntu for the private space: $($_.Exception.Message)" 'Check that this PC can reach cloud-images.ubuntu.com, then run the command again.' }
    }
    $got = (Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash.ToLower()
    if ($got -ne $rootfs.Sha256) {
      Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue
      Stop-Install "The Ubuntu download did not match its pinned checksum (got $($got.Substring(0, 12))...)." 'Run the command again; if it repeats, contact us.'
    }
    $before = Get-DefaultDistroName
    $dir = Join-Path $WorkDir "wsl\$DedicatedDistro"
    New-Item -ItemType Directory -Path $dir -Force -ErrorAction Stop | Out-Null
    $out = (& wsl.exe --import $DedicatedDistro $dir $file --version 2 2>&1 | Out-String) -replace "`0", ''
    if (-not (Get-Distros | Where-Object { $_ -eq $DedicatedDistro })) {
      Stop-Install (Format-WslFailure "Could not create the private space ($DedicatedDistro)." $out) "Run the command again. Help: $VirtHelp"
    }
    # Importing the first distribution makes it the default: your own distribution stays the default when there is one.
    if ($before -and $before -ne $DedicatedDistro) { & wsl.exe --set-default $before 2>&1 | Out-Null }
  }
  $r = Invoke-WslBash $DedicatedDistro 'root' (Get-DedicatedWslConfScript)
  if ($r.Text -notmatch 'wsl\.conf written') { Stop-Install (Format-WslFailure "Could not write /etc/wsl.conf in $DedicatedDistro." $r.Text) 'Run the command again.' }
  & wsl.exe --terminate $DedicatedDistro 2>&1 | Out-Null
  Complete-Step "$DedicatedDistro is ready: no Windows programs, no Windows PATH and no Windows drives inside it; systemd is on"

  Start-Step 'Checking Docker Desktop'
  Assert-NoDockerIntegration $DedicatedDistro
  Complete-Step "Docker Desktop's WSL integration is off for $DedicatedDistro (deploys that need Docker use Docker Engine inside it)"

  Start-Step "Keeping $DedicatedDistro running in the background"
  Register-KeepAlive $DedicatedDistro
  Complete-Step "vmIdleTimeout=-1 is set and the $RunnerTaskName task starts $DedicatedDistro when you sign in"

  Start-Step "Running the Linux setup inside $DedicatedDistro"
  $null = Wait-Systemd $DedicatedDistro ''
  # No Windows drives inside: the Linux installer is copied in through the distribution's own share.
  $copied = $false
  foreach ($share in @("\\wsl.localhost\$DedicatedDistro\root", "\\wsl$\$DedicatedDistro\root")) {
    try { Copy-Item -LiteralPath $LinuxScriptPath -Destination (Join-Path $share 'guildwise-install.sh') -Force -ErrorAction Stop; $copied = $true; break } catch { }
  }
  if (-not $copied) { Stop-Install "Could not copy the Linux setup into $DedicatedDistro." 'Run the command again.' }
  Write-Info "The next lines come from $DedicatedDistro. It installs the baseline, creates the user of the private space there (never with sudo) and its own rootless Docker."
  $name = if ($DefaultName) { $DefaultName } else { "$env:COMPUTERNAME (WSL2)" }
  $line = "export GUILDWISE_NAME=`"`$(echo $(ConvertTo-Base64Unix $name) | base64 -d)`" GUILDWISE_ALLOW_ROOT=1 GUILDWISE_RUNNER_USER=dedicated GUILDWISE_WSL_DISTRO_NAME=$DedicatedDistro; $(Get-ForwardedExports) exec bash /root/guildwise-install.sh"
  $runB64 = ConvertTo-Base64Unix $line
  & wsl.exe -d $DedicatedDistro -u root --cd '/root' -- bash -c "echo $runB64 | base64 -d | bash"
  $code = $LASTEXITCODE
  if ($code -ne 0) { Stop-Install "The Linux setup inside $DedicatedDistro finished with problems (exit code $code)." "Read the lines above (they come from $DedicatedDistro), fix what they say, and run the command again." }
  $r = Invoke-WslBash $DedicatedDistro 'root' (Get-DedicatedWslConfScript -WithUser)
  if ($r.Text -notmatch 'wsl\.conf written') { Write-Warn "Could not set $DedicatedDistro as the default user of the private space: $($r.Text)" }
  & wsl.exe --terminate $DedicatedDistro 2>&1 | Out-Null
  Start-ScheduledTask -TaskName $RunnerTaskName
  Assert-NoDockerIntegration $DedicatedDistro
  Complete-Step "The Guildwise app is installed in its private space ($DedicatedDistro) as the user $DedicatedDistro"

  Start-Step 'Finishing'
  Complete-Step "The Guildwise app runs in its private space ($DedicatedDistro) and starts when you sign in to Windows"
  if ($script:AppMode) {
    Write-AppEvent @{ type = 'done'; detail = $DedicatedDistro }
    exit 0
  }
  Write-Host ''
  Write-Host "$AppName is ready." -ForegroundColor Green
  Write-Host "  Open $ServerUrl/settings/computers to see this PC, then hire an agent onto it."
  Write-Host "  The Guildwise app works only in its own clones inside its private space ($DedicatedDistro); you get its work through git."
  Write-Host "  The Guildwise app has no sudo inside its private space ($DedicatedDistro); its Docker is its own rootless engine there (not Docker Desktop)."
  Write-Host '  Run the same command again any time to upgrade or repair.'
  Wait-Close
  exit 0
}

# ---- app mode: what the Guildwise app runs, unelevated and hidden (the terminal path below does not use it) ----------------
# The one step that needs administrator rights (the Windows features and the WSL package) is the app's own elevated
# helper, asked once. Nothing here elevates, restarts Windows, asks a question or waits for Enter.

# A restart Windows itself is waiting for (component servicing).
function Test-RebootPending {
  return (Test-Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing\RebootPending')
}
# This user's WSL distributions, read from the registry (no wsl.exe: it may not be there yet, and must not be started).
function Get-DistrosFromRegistry {
  $lxss = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Lxss'
  return @(Get-ChildItem -Path $lxss -ErrorAction SilentlyContinue | ForEach-Object {
      [string](Get-ItemProperty -Path $_.PSPath -ErrorAction SilentlyContinue).DistributionName
    } | Where-Object { $_ })
}
function Get-FreeGb([string]$Drive) {
  try {
    $d = Get-CimInstance -ClassName Win32_LogicalDisk -Filter "DeviceID='$Drive'" -ErrorAction Stop
    return [math]::Round($d.FreeSpace / 1GB)
  } catch { return 0 }
}
# A runner the terminal installer put in the user's own Ubuntu before 2.0: its keep-alive task is ours and names that
# distribution. Returns the distribution's name, or ''. Reads only (Get-ScheduledTask needs no administrator rights).
function Get-OlderRunnerDistro([string[]]$Distros) {
  foreach ($d in @($Distros | Where-Object { $_ -like 'Ubuntu*' })) {
    foreach ($t in @($RunnerTaskName, $OldTaskName)) {
      $task = Get-ScheduledTask -TaskName $t -ErrorAction SilentlyContinue
      if ($task -and (Test-OurKeepAliveTask $task $d)) { return $d }
    }
  }
  return ''
}

# Facts about this PC, read only: no wsl.exe, nothing changed, nothing sent.
function Invoke-AppPreflight {
  $script:CurrentStep = 'computer'
  $os = Get-CimInstance -ClassName Win32_OperatingSystem -ErrorAction SilentlyContinue
  $cs = Get-CimInstance -ClassName Win32_ComputerSystem -ErrorAction SilentlyContinue
  $csp = Get-CimInstance -ClassName Win32_ComputerSystemProduct -ErrorAction SilentlyContinue
  $cpu = @(Get-CimInstance -ClassName Win32_Processor -ErrorAction SilentlyContinue)[0]
  $virt = Get-Virtualization -NoElevation
  $feat = @{}
  foreach ($n in $WslFeatureNames) {
    $feat[$n] = try { Get-FeatureStateNoElevation $n } catch { 'unknown' }
  }
  $wslExe = Join-Path $env:ProgramFiles 'WSL\wsl.exe'
  $wslVer = if (Test-Path $wslExe) { [string](Get-Item $wslExe).VersionInfo.ProductVersion } else { '' }
  $distros = @(Get-DistrosFromRegistry)
  $memory = if ($cs) { [math]::Round($cs.TotalPhysicalMemory / 1GB) } else { 0 }
  Write-AppEvent @{
    type = 'facts'; build = [int][Environment]::OSVersion.Version.Build; caption = [string]$os.Caption
    memoryGb = [int]$memory; freeGb = [int](Get-FreeGb $env:SystemDrive)
    maker = [string]$cs.Manufacturer; model = [string]$cs.Model; modelName = [string]$csp.Version
    cpuVendor = [string]$cpu.Manufacturer; arch = [string]$env:PROCESSOR_ARCHITECTURE
    canElevate = [bool](Test-CanElevate); elevated = [bool](Test-Admin)
    virtualization = [string]$virt.State; virtualizationDetail = [string]$virt.Detail
    features = $feat; wslPackage = $wslVer; rebootPending = [bool](Test-RebootPending)
    distros = $distros; dedicated = [bool]($distros -contains $DedicatedDistro)
    olderRunner = [string](Get-OlderRunnerDistro $distros); officeAvailable = [bool](Test-OfficeAvailable)
    bootTime = [string](Get-BootTime)
  }
}

# After the app's elevated helper (or with WSL already there): the runner's own distribution, as this user. An existing
# guildwise-runner is reused; the user's own distributions are left alone.
function Invoke-AppContinue {
  $script:StepTotal = 1
  Start-Step 'Checking WSL2'
  $vmp = try { Get-FeatureStateNoElevation 'VirtualMachinePlatform' } catch { 'unknown' }
  $null = & wsl.exe --status 2>&1
  if ($LASTEXITCODE -ne 0 -or $vmp -ne 'Enabled') {
    Stop-Install 'Windows did not finish turning on the Linux feature.' "$ServerUrl/help/install-troubleshooting#windows-restart"
  }
  $virt = Get-Virtualization -NoElevation
  $script:VirtState = $virt.State
  if ($virt.State -eq 'off') {
    Stop-Install "WSL2 cannot run: virtualization is off in the BIOS/UEFI of this PC. ($($virt.Detail))" $VirtHelp
  }
  & wsl.exe --set-default-version 2 2>&1 | Out-Null
  Complete-Step 'WSL2 is on'
  try { Invoke-WebRequest -UseBasicParsing -Uri $LinuxScriptUrl -OutFile $LinuxScriptPath -ErrorAction Stop }
  catch { Stop-Install "Could not download the Linux setup from $ServerUrl." 'Check that this PC can open the address in a browser, then try again.' }
  Install-DedicatedDistro
}

# Office work only, chosen in the app (fr-09 or fr-10). The app writes its download link token to stdin; it pairs
# through the runner's stdin as well.
function Invoke-AppOffice([string]$Reason) {
  if ($Reason -notin @('no_admin', 'virtualization_off', 'linux_feature_failed')) {
    Stop-Office 'The app did not say why office work only was chosen.'
  }
  if (-not (Test-OfficeAvailable)) { Stop-Office "This server's release of the Guildwise app cannot install office work only yet." }
  $script:AppLinkToken = ([string][Console]::In.ReadLine()).Trim()
  if ($script:AppLinkToken -notmatch '^gwpl_[A-Za-z0-9_-]{40,64}$') { Stop-Office 'This PC did not connect.' }
  Install-Office $Reason
}

trap { Stop-Install "Unexpected problem: $($_.Exception.Message)" 'Run the command again; if it repeats, contact us.' }

# App mode: the Guildwise app runs one of these phases unelevated with a hidden window; the terminal path below is unchanged.
$AppPhase = ''
$AppOfficeReason = ''
foreach ($a in $args) {
  if ([string]$a -match '^--app-phase=(preflight|continue|office)$') { $AppPhase = $Matches[1] }
  elseif ([string]$a -match '^--office-reason=([a-z_]+)$') { $AppOfficeReason = $Matches[1] }
}
if ($AppPhase) {
  $script:AppMode = $true
  New-Item -ItemType Directory -Path $WorkDir -Force -ErrorAction Stop | Out-Null
  switch ($AppPhase) {
    'preflight' { Invoke-AppPreflight; exit 0 }
    'continue' { Invoke-AppContinue; exit 0 }
    'office' { Invoke-AppOffice $AppOfficeReason; exit 0 }
  }
}

# ---- 0. administrator rights, and keep a copy of ourselves for the restart --------------------------------------------
New-Item -ItemType Directory -Path $WorkDir -Force -ErrorAction Stop | Out-Null
if (-not (Test-Admin)) {
  # 0a. checked before asking: a PC that cannot run the Linux feature gets the choices instead of a dead end
  $officeReason = Get-OfficeReason
  while ($officeReason) {
    $null = Show-NeedsYou $officeReason
    # 'Try again as administrator' goes on to the request below; 'check again' reads virtualization once more
    if ($officeReason -eq 'no_admin') { break }
    $officeReason = Get-OfficeReason
  }
  Write-Host "$AppName needs administrator rights once, to turn on Windows' Linux support (WSL2). Windows will ask you to allow it."
  # After a restart this is the saved copy itself (the one-time link may be gone by then): only fetch when it is not.
  if (-not (Test-Path $SelfPath) -or $MyInvocation.MyCommand.Path -ne $SelfPath) {
    try { Invoke-WebRequest -UseBasicParsing -Uri $ScriptUrl -OutFile $SelfPath -ErrorAction Stop }
    catch { if (-not (Test-Path $SelfPath)) { throw } }
  }
  # The elevated copy is told whose PC this is: if Windows asked for another administrator's password, WSL and
  # Ubuntu would be set up for that account instead of yours.
  # An administrator who answers No is not a case for office work only: they can simply try again.
  try { Start-Process -FilePath 'powershell.exe' -Verb RunAs -ErrorAction Stop -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$SelfPath`"", "`"$env:USERPROFILE`"") }
  catch {
    Write-Host ''
    Write-Host 'Windows did not get permission to continue. Try again as administrator: run the same command again and choose Yes.' -ForegroundColor Yellow
    Read-Host 'Press Enter to close this window' | Out-Null
    return
  }
  Write-Host 'Carry on in the administrator window that opened. This window can be closed.'
  return
}
$OriginalProfile = if ($args.Count -gt 0) { [string]$args[0] } else { '' }
if ($OriginalProfile -and $OriginalProfile -ne $env:USERPROFILE) {
  Stop-Install "Windows ran setup as a different user ($env:USERNAME) than the one who started it." 'Run the command again in a PowerShell window you open as your own user, and choose Yes (not another account) when Windows asks for permission. WSL and Ubuntu belong to one Windows user.'
}
if (-not (Test-Path $SelfPath) -or $MyInvocation.MyCommand.Path -ne $SelfPath) {
  try { Invoke-WebRequest -UseBasicParsing -Uri $ScriptUrl -OutFile $SelfPath } catch { }
}
$state = Get-State
if ($state.rebootRequested) {
  Write-Host 'Welcome back: carrying on where setup stopped.' -ForegroundColor Green
  $state.rebootRequested = $false
  Save-State $state
  Remove-ItemProperty -Path 'HKLM:\Software\Microsoft\Windows\CurrentVersion\RunOnce' -Name 'GuildwiseHQInstall' -ErrorAction SilentlyContinue
}

Write-Host "$AppName`: set up this PC as a computer for your team" -ForegroundColor White
Write-Host 'Safe to run again at any time: it upgrades or repairs what is already here.' -ForegroundColor DarkGray
Send-Report 'installer' 'start' 'windows'

# ---- 1. this PC -----------------------------------------------------------------------------------------------------------
Start-Step 'Checking this PC'
$build = [Environment]::OSVersion.Version.Build
if ($build -lt 19041) { Stop-Install "This version of Windows (build $build) is too old for WSL2." 'Update to Windows 10 version 2004 (build 19041) or newer, or Windows 11, then run the command again.' }
Complete-Step "Windows build $build on $env:COMPUTERNAME"

# The Linux installer is fetched now, while the one-time link is fresh, and kept for after a restart.
try { Invoke-WebRequest -UseBasicParsing -Uri $LinuxScriptUrl -OutFile $LinuxScriptPath }
catch { if (-not (Test-Path $LinuxScriptPath)) { Stop-Install "Could not download the Linux setup from $ServerUrl." 'Check that this PC can open the address in a browser, then create a new command with Add a computer (Settings > Computers).' } }

# ---- 2. WSL2 --------------------------------------------------------------------------------------------------------------
Start-Step 'Turning on WSL2 (Linux on Windows)'
$wslRestarts = [int](Get-State).wslRestarts
# Windows has not restarted since the last request (the answer was N): that request does not count.
if ($wslRestarts -gt 0 -and -not (Test-RestartedSince)) { $wslRestarts--; Set-StateValue 'wslRestarts' $wslRestarts }
$virt = Get-Virtualization
$script:VirtState = $virt.State
if ($virt.State -eq 'off') {
  Set-StateValue 'wslRestarts' 0
  # fr-09: the choices (office work only last) instead of a dead end; 'check again' reads it once more
  $null = Show-NeedsYou 'virtualization_off'
  $script:CurrentStep = 'Turning on WSL2 (Linux on Windows)'
  $virt = Get-Virtualization
  $script:VirtState = $virt.State
}
if ($virt.State -eq 'off') {
  Stop-Install "Virtualization is off in the BIOS/UEFI of this PC, so WSL2 cannot run. Turn on virtualization (Intel VT-x, AMD-V or SVM) in the BIOS/UEFI settings, restart the PC and run setup again. ($($virt.Detail))" "How to turn it on: $VirtHelp   If the command has expired by then, create a new one with Add a computer (Settings > Computers)."
} elseif ($virt.State -eq 'maybe-off') {
  $msg = "Virtualization looks off in the BIOS/UEFI of this PC ($($virt.Detail)). WSL2 needs it: if setup stops after the restart, turn on Intel VT-x, AMD-V or SVM in the BIOS/UEFI. Help: $VirtHelp"
  Write-Warn $msg
  Send-Report $script:CurrentStep 'warn' $msg
} elseif ($virt.State -eq 'unknown') {
  Write-Warn "Could not confirm that virtualization is on ($($virt.Detail)). Carrying on."
  Send-Report $script:CurrentStep 'warn' "Could not confirm that virtualization is on: $($virt.Detail)"
}
$wsl = Get-WslReadiness
if (-not $wsl.Ready) {
  $changed = $false
  if ($wslRestarts -eq 0) {
    Write-Info 'Turning on WSL2 ...'
    & wsl.exe --install --no-distribution 2>&1 | Out-Null
    $installed = ($LASTEXITCODE -eq 0)
    $wsl = Get-WslReadiness
    # Enable the features ourselves when wsl.exe failed or left one of them off (not just waiting for a restart).
    $off = @($wsl.States.Values | Where-Object { $_ -ne 'Enabled' -and $_ -notmatch 'Pending' })
    if (-not $wsl.Ready -and (-not $installed -or $off.Count -gt 0)) {
      Write-Info 'Enabling the Windows features WSL2 needs ...'
      $changed = Enable-WslFeatures
      $wsl = Get-WslReadiness
    }
  } elseif ($wslRestarts -eq 1) {
    # Back after the restart and still not ready: do the enabling here, once.
    Write-Info 'WSL2 is not ready after the restart. Enabling the Windows features myself ...'
    $changed = Enable-WslFeatures
    $wsl = Get-WslReadiness
  }
  if (-not $wsl.Ready) {
    # A restart only when one is really pending, and never more than twice for WSL2.
    if (($wsl.Pending -or $changed) -and $wslRestarts -lt 2) {
      Set-StateValue 'wslRestarts' ($wslRestarts + 1)
      Request-Restart 'to finish turning on WSL2'
    }
    # Both features are on but this wsl.exe has no --status (older Windows 10 without the Store update): if it can
    # still set version 2 as the default, carry on rather than stop a PC that works.
    $allOn = @($wsl.States.Values | Where-Object { $_ -ne 'Enabled' }).Count -eq 0
    if ($allOn) {
      & wsl.exe --set-default-version 2 2>&1 | Out-Null
      if ($LASTEXITCODE -eq 0) { $wsl.Ready = $true }
    }
    if (-not $wsl.Ready) {
      Set-StateValue 'wslRestarts' 0
      $detail = $wsl.Summary
      if ($script:WslEnableError) { $detail = "$detail; $($script:WslEnableError)" }
      $todo = "Turn on virtualization in the BIOS/UEFI of this PC, or open PowerShell and run: wsl --install   Then run the same command again. Help: $VirtHelp"
      if ($wsl.Pending) { $todo = "Restart Windows first (a feature is waiting for it). $todo" }
      Write-Warn "WSL2 is still not ready. $VirtHint $detail."
      Send-Report $script:CurrentStep 'warn' "WSL2 is still not ready. $detail"
      # The restart budget is spent: the choices (office work only last) instead of a dead end. 'Check again' re-runs.
      $null = Show-NeedsYou 'linux_feature_failed'
      Stop-Install "WSL2 is still not ready. $VirtHint $detail." $todo
    }
  }
}
Set-StateValue 'wslRestarts' 0
& wsl.exe --update 2>&1 | Out-Null
& wsl.exe --set-default-version 2 2>&1 | Out-Null
Complete-Step 'WSL2 is on'
# the upgrade from office work only: the full runner takes over this workstation
Remove-OfficeAutostart

# ---- 2b. an older runner (R21) --------------------------------------------------------------------------------------------
# The Linux installer decides, with the same rules as on Linux: an existing runner is kept unless this server requires signed
# runners and it is not one this installer verified, or GUILDWISE_LEGACY=quarantine|remove asks to replace it.
Start-Step 'Looking for an older Guildwise app'
$script:LegacyResult = 'none'
$LegacyDistro = Get-Distros | Where-Object { $_ -like 'Ubuntu*' } | Select-Object -First 1
if ($LegacyDistro) {
  $legacyUser = (& wsl.exe -d $LegacyDistro -- whoami 2>$null | Out-String).Trim()
  if ($legacyUser -and $legacyUser -ne 'root') {
    if ($RequireSignedRunners) { Write-Info 'This server accepts only signed releases of the Guildwise app: a Guildwise app in your Ubuntu that this setup did not verify is stopped and quarantined.' }
    $env:GUILDWISE_SCRIPT = $LinuxScriptPath
    $env:WSLENV = 'GUILDWISE_SCRIPT/p:GUILDWISE_LEGACY/u'
    $legacyB64 = ConvertTo-Base64Unix 'exec bash "$GUILDWISE_SCRIPT" --legacy-only'
    $legacyLines = ''
    & wsl.exe -d $LegacyDistro -u $legacyUser --cd '~' -- bash -c "echo $legacyB64 | base64 -d | bash" 2>&1 | Tee-Object -Variable legacyLines | Out-Host
    $legacyCode = $LASTEXITCODE
    $legacyText = ($legacyLines | Out-String) -replace "`0", ''
    if ($legacyCode -ne 0) { Stop-Install "Could not deal with the older Guildwise app in $LegacyDistro (exit code $legacyCode)." 'Read the lines above, fix what they say, and run the command again.' }
    if ($legacyText -match 'LEGACY_RESULT=(none|kept|quarantined|removed)') { $script:LegacyResult = $Matches[1] }
  }
}
if ($script:LegacyResult -in @('quarantined', 'removed')) {
  # Its keep-alive tasks go too, and the distribution is stopped so nothing of the old runner keeps running.
  foreach ($t in @($RunnerTaskName, $OldTaskName)) {
    $task = Get-ScheduledTask -TaskName $t -ErrorAction SilentlyContinue
    if ($task -and (Test-OurKeepAliveTask $task $LegacyDistro)) {
      try { Unregister-ScheduledTask -TaskName $t -Confirm:$false -ErrorAction Stop; Write-Info "Removed the task $t of the old Guildwise app." } catch { Write-Info "Could not remove the task ${t}: $($_.Exception.Message)" }
    }
  }
  & wsl.exe --terminate $LegacyDistro 2>&1 | Out-Null
  Complete-Step "The older Guildwise app in $LegacyDistro is stopped and $($script:LegacyResult)"
} elseif ($script:LegacyResult -eq 'kept') {
  Complete-Step "The Guildwise app in $LegacyDistro is kept"
} else {
  Complete-Step 'No older Guildwise app on this PC'
}

$WslMode = [string]$env:GUILDWISE_WSL_DISTRO
if (-not $WslMode) { $WslMode = if ($script:LegacyResult -eq 'kept') { 'default' } else { 'dedicated' } }
if ($WslMode -notin @('dedicated', 'default')) { Stop-Install "GUILDWISE_WSL_DISTRO is dedicated or default (it is $WslMode)." 'Fix it, then run the command again.' }
if ($WslMode -eq 'dedicated' -and $script:LegacyResult -eq 'kept') {
  Stop-Install "The Guildwise app is still installed in $LegacyDistro." 'Keep it there: set GUILDWISE_WSL_DISTRO=default. Replace it with one in a private space: set GUILDWISE_LEGACY=quarantine. Then run the command again.'
}
if ($WslMode -eq 'dedicated') { Install-DedicatedDistro }
Write-Warn 'No isolation from Windows: the Guildwise app can start Windows programs and write your Windows profile (you chose your own Ubuntu; the default is a private space of its own, guildwise-runner).'
Send-Report $script:CurrentStep 'warn' 'default WSL distribution: no isolation from Windows'

# ---- 3. Ubuntu --------------------------------------------------------------------------------------------------------------
Start-Step 'Installing Ubuntu'
$Distro = Get-Distros | Where-Object { $_ -like 'Ubuntu*' } | Select-Object -First 1
if (-not $Distro) {
  Write-Info 'Downloading Ubuntu (this can take a few minutes) ...'
  $ubuntuOut = ''
  & wsl.exe --install -d Ubuntu --no-launch 2>&1 | Tee-Object -Variable ubuntuOut | Out-Host
  $ubuntuOut = ($ubuntuOut | Out-String) -replace "`0", ''
  $Distro = Get-Distros | Where-Object { $_ -like 'Ubuntu*' } | Select-Object -First 1
  if (-not $Distro) {
    $ubuntuExe = Get-Command ubuntu.exe -ErrorAction SilentlyContinue
    if ($ubuntuExe) { & $ubuntuExe.Source install --root 2>&1 | Out-Host }
    $Distro = Get-Distros | Where-Object { $_ -like 'Ubuntu*' } | Select-Object -First 1
  }
  if (-not $Distro) {
    if ((Get-State).ubuntuRestartRequested -and (Test-RestartedSince)) {
      Set-StateValue 'ubuntuRestartRequested' $false
      $listed = (& wsl.exe -l -q 2>&1 | Out-String) -replace "`0", ''
      Stop-Install (Format-WslFailure 'Ubuntu is still not installed after a restart.' "$ubuntuOut $listed") "Open PowerShell and run: wsl --install -d Ubuntu   Then run the same command again. Help: $VirtHelp"
    }
    Set-StateValue 'ubuntuRestartRequested' $true
    Request-Restart 'to finish installing Ubuntu'
  }
}
Set-StateValue 'ubuntuRestartRequested' $false
# A Store distribution that was just installed still has to be registered: running a command does that. It also shows
# whether WSL2 can start at all: stop only on a virtualization error, so the user is not asked for an Ubuntu password first.
$probe = (& wsl.exe -d $Distro -u root -- true 2>&1 | Out-String) -replace "`0", ''
if ($LASTEXITCODE -ne 0 -and $probe -match $VirtErrorPattern) {
  Stop-Install (Format-WslFailure 'Ubuntu could not start.' $probe) "Help: $VirtHelp"
}
$LinuxUser = (& wsl.exe -d $Distro -- whoami 2>$null | Out-String).Trim()
if (-not $LinuxUser -or $LinuxUser -eq 'root') {
  Write-Host ''
  Write-Host '    Ubuntu needs a user name and a password. They are only for Ubuntu on this PC (not your Windows password).'
  do {
    $LinuxUser = (Read-Host '    Choose a user name (lowercase letters and digits)').Trim().ToLower()
  } until ($LinuxUser -match '^[a-z_][a-z0-9_-]{0,30}$')
  do {
    $secure = Read-Host '    Choose a password' -AsSecureString
    $plain = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure))
  } until ($plain)
  $made = Invoke-WslBash $Distro 'root' "id -u '$LinuxUser' >/dev/null 2>&1 || useradd -m -s /bin/bash -G sudo '$LinuxUser'; echo ready"
  if ($made.Text -notmatch 'ready') { Stop-Install (Format-WslFailure 'Could not create the Ubuntu user.' $made.Text) 'Run the command again.' }
  $pwB64 = ConvertTo-Base64Unix "$LinuxUser`:$plain"
  $null = & wsl.exe -d $Distro -u root -- bash -c "echo $pwB64 | base64 -d | chpasswd" 2>&1
  $plain = $null
  $pwB64 = $null
  Complete-Step "Ubuntu user '$LinuxUser' created"
} else {
  Complete-Step "Ubuntu ($Distro) is ready for user '$LinuxUser'"
}

# ---- 4. systemd inside Ubuntu ---------------------------------------------------------------------------------------------
Start-Step 'Turning on systemd in Ubuntu (so the Guildwise app can start by itself)'
$wslConf = @"
set -e
f=/etc/wsl.conf
touch "`$f"
changed=0
if ! grep -Eq '^[[:space:]]*systemd[[:space:]]*=[[:space:]]*true' "`$f"; then
  sed -i '/^[[:space:]]*systemd[[:space:]]*=/d' "`$f"
  if grep -q '^\[boot\]' "`$f"; then sed -i '/^\[boot\]/a systemd=true' "`$f"; else printf '\n[boot]\nsystemd=true\n' >> "`$f"; fi
  changed=1
fi
if ! grep -Eq '^[[:space:]]*default[[:space:]]*=' "`$f"; then
  printf '\n[user]\ndefault=%s\n' '$LinuxUser' >> "`$f"
  changed=1
fi
if [ "`$changed" = 1 ]; then echo changed; else echo unchanged; fi
"@
$r = Invoke-WslBash $Distro 'root' $wslConf
if ($r.Text -notmatch 'changed|unchanged') { Stop-Install (Format-WslFailure 'Could not set systemd=true in /etc/wsl.conf.' $r.Text) 'Run the command again.' }
if ($r.Text -match 'changed' -and $r.Text -notmatch 'unchanged') {
  & wsl.exe --terminate $Distro 2>&1 | Out-Null
  Write-Info 'systemd switched on; Ubuntu is restarting.'
}
Complete-Step 'systemd=true and the default user are set in /etc/wsl.conf'

# ---- 5. keep WSL alive (.wslconfig) -----------------------------------------------------------------------------------------
Start-Step 'Keeping Ubuntu running in the background'
Register-KeepAlive $Distro
Complete-Step "vmIdleTimeout=-1 is set and the $RunnerTaskName task starts Ubuntu when you sign in"

# ---- 6. let the Ubuntu user run services without a login ----------------------------------------------------------------
Start-Step 'Starting Ubuntu services'
$r = Wait-Systemd $Distro $LinuxUser
if ($r.Text -match 'running|degraded') { Complete-Step 'systemd is running in Ubuntu' }
else { Write-Warn "systemd did not report ready ($($r.Text)). Setup continues and will tell you if the service could not start."; Send-Report $script:CurrentStep 'warn' $r.Text }

# ---- 7. the Linux installer ------------------------------------------------------------------------------------------------
Start-Step 'Running the Linux setup inside Ubuntu'
Write-Info 'The next lines come from Ubuntu. It may ask for your Ubuntu password to install tools.'
$env:GUILDWISE_NAME = if ($DefaultName) { $DefaultName } else { "$env:COMPUTERNAME (WSL2)" }
$env:GUILDWISE_SCRIPT = $LinuxScriptPath
# The copy-paste commands the app shows start with `wsl -d <this distro> --`, so they can be pasted into a Windows terminal.
$env:GUILDWISE_WSL_DISTRO_NAME = $Distro
# Your choices travel with it (WSLENV); GUILDWISE_RUNNER_USER too, since here the runner may run as you or as its own user.
$env:WSLENV = (@('GUILDWISE_NAME/u', 'GUILDWISE_SCRIPT/p', 'GUILDWISE_RUNNER_USER/u') + @($ForwardedVars | ForEach-Object { "$_/u" })) -join ':'
# The upgrade from office work only: the office runner's workstation is handed over (a proof file, its path only in WSLENV)
$OfficeProof = Export-OfficePairing
if ($OfficeProof) {
  $env:GUILDWISE_PREVIOUS_FILE = $OfficeProof
  $env:WSLENV = "$($env:WSLENV):GUILDWISE_PREVIOUS_FILE/p"
}
# The command carries no quote characters of its own (Windows PowerShell 5.1 strips embedded double quotes from native
# arguments, which would split a path with spaces such as C:\Users\Jane Doe): the line to run travels as base64.
$runB64 = ConvertTo-Base64Unix 'exec bash "$GUILDWISE_SCRIPT"'
& wsl.exe -d $Distro -u $LinuxUser --cd '~' -- bash -c "echo $runB64 | base64 -d | bash"
$code = $LASTEXITCODE
if ($OfficeProof) {
  # the token never stays on disk, whatever happened inside Ubuntu
  Remove-Item -Force $OfficeProof -ErrorAction SilentlyContinue
  Remove-Item Env:GUILDWISE_PREVIOUS_FILE -ErrorAction SilentlyContinue
  if ($code -eq 0) { Remove-OfficePairing }
}

# ---- 8. summary -------------------------------------------------------------------------------------------------------------
Start-Step 'Finishing'
if ($code -eq 0) {
  Complete-Step 'The Guildwise app is installed in Ubuntu and starts when you sign in to Windows'
  Write-Host ''
  Write-Host "$AppName is ready." -ForegroundColor Green
  Write-Host "  Open $ServerUrl/settings/computers to see this PC, then hire an agent onto it."
  Write-Host '  Run the same command again any time to upgrade or repair.'
} else {
  Stop-Install "The Linux setup inside Ubuntu finished with problems (exit code $code)." 'Read the lines above (they come from Ubuntu), fix what they say, and run the command again.'
}
Read-Host 'Press Enter to close this window' | Out-Null
