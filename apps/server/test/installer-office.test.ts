import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseWinAppLine } from '@aom/shared';
import { afterAll, describe, expect, it } from 'vitest';
import { OFFICE_NODE_PINS, usableOfficeNode } from '../src/installer/office-node.ts';
import { renderBash, renderPowerShell } from '../src/installer/render.ts';
import { have, shParams } from './helpers/installer-sh.ts';

/** Office work only on Windows: the checks before elevation, the drawn choices and the native office install. */
const base = {
  ...shParams,
  scriptUrl: 'https://hq.example.com/install/t/install.ps1',
  linuxScriptUrl: 'https://hq.example.com/install/t/install-linux-wsl.sh',
};
const DIGEST = 'a'.repeat(64);
const X64 = { url: 'https://nodejs.org/dist/v22.23.4/node-v22.23.4-win-x64.zip', sha256: DIGEST };
const render = (officeNode?: Parameters<typeof renderPowerShell>[0]['officeNode']): string =>
  renderPowerShell({ ...base, officeNode }).replace(/\r\n/g, '\n');

/** The text of one function in the rendered script. */
function fn(ps: string, name: string): string {
  const start = ps.indexOf(`function ${name}`);
  expect(start, name).toBeGreaterThanOrEqual(0);
  const next = ps.indexOf('\nfunction ', start + 1);
  return ps.slice(start, next < 0 ? undefined : next);
}

describe('office work only: the Windows installer render', () => {
  it('carries no office Node when none is pinned (the option is then listed as not available)', () => {
    const ps = render(null);
    expect(ps).toContain("$OfficeNodeX64Url = ''");
    expect(ps).toContain("$OfficeNodeX64Sha256 = ''");
    expect(ps).toContain("$OfficeNodeArm64Url = ''");
    expect(fn(ps, 'Show-NeedsYou')).toContain(
      "This server's release of the Guildwise app cannot install office work only yet.",
    );
  });

  it('carries a pinned Node zip and its digest per CPU', () => {
    const ps = render({ x64: X64, arm64: null });
    expect(ps).toContain(`$OfficeNodeX64Url = '${X64.url}'`);
    expect(ps).toContain(`$OfficeNodeX64Sha256 = '${DIGEST}'`);
    expect(ps).toContain("$OfficeNodeArm64Url = ''");
  });

  it('drops a pin that is not a nodejs.org Windows zip with a 64-hex digest', () => {
    expect(usableOfficeNode({ url: X64.url, sha256: '' })).toBeNull();
    expect(usableOfficeNode({ url: X64.url, sha256: 'A'.repeat(64) })).toBeNull();
    expect(
      usableOfficeNode({ url: 'http://nodejs.org/dist/v22.23.4/node-v22.23.4-win-x64.zip', sha256: DIGEST }),
    ).toBeNull();
    expect(
      usableOfficeNode({ url: 'https://evil.example/node-v22.23.4-win-x64.zip', sha256: DIGEST }),
    ).toBeNull();
    expect(usableOfficeNode(X64)).toEqual(X64);
    const ps = render({ x64: { url: 'https://evil.example/node.zip', sha256: DIGEST }, arm64: null });
    expect(ps).toContain("$OfficeNodeX64Url = ''");
  });

  it('ships no unverified pin: every shipped pin is usable or null', () => {
    for (const pin of Object.values(OFFICE_NODE_PINS))
      expect(pin === null || usableOfficeNode(pin) !== null).toBe(true);
  });

  it('gives the office branch the pairing code and the release key', () => {
    const ps = render(null);
    expect(ps).toContain(`$PairingCode = '${shParams.pairingCode}'`);
    expect(ps).toMatch(/^\$ReleasePubkey = '/m);
  });
});

describe('office work only: the Windows installer script', () => {
  const ps = render({ x64: X64, arm64: null });

  it('checks the PC before asking for administrator rights', () => {
    const check = ps.indexOf('$officeReason = Get-OfficeReason');
    const elevate = ps.indexOf('-Verb RunAs');
    expect(check).toBeGreaterThan(0);
    expect(check).toBeLessThan(elevate);
  });

  it('maps no administrator group to no_admin and virtualization off to virtualization_off, read without elevation', () => {
    const reason = fn(ps, 'Get-OfficeReason');
    expect(reason).toContain("return 'no_admin'");
    expect(reason).toContain('Get-Virtualization -NoElevation');
    expect(reason).toContain("return 'virtualization_off'");
    expect(fn(ps, 'Test-CanElevate')).toContain('S-1-5-32-544');
    expect(fn(ps, 'Get-Virtualization')).toContain('Win32_OptionalFeature');
  });

  it('offers the choices instead of stopping when virtualization is off or WSL2 never got ready', () => {
    expect(ps).toContain("Show-NeedsYou 'virtualization_off'");
    expect(ps).toContain("Show-NeedsYou 'linux_feature_failed'");
    // the choices come first; the old stop is what 'check again' ends in while it is still off
    expect(ps.indexOf("Show-NeedsYou 'virtualization_off'")).toBeLessThan(
      ps.indexOf('Stop-Install "Virtualization is off in the BIOS'),
    );
  });

  it('reports needs_you with the reason on the linux-feature step', () => {
    expect(fn(ps, 'Show-NeedsYou')).toContain("Send-Report 'linux-feature' 'needs_you' $title $Reason");
    expect(fn(ps, 'Send-Report')).toContain('$report.reason = $Reason');
  });

  it('uses the drawn words, with office work only last and no default choice', () => {
    const show = fn(ps, 'Show-NeedsYou');
    expect(show).toContain(
      "@('Ask my IT person', 'Use another computer or a server', $officeLine, 'Try again as administrator')",
    );
    expect(show).toContain(
      "@('Show me how', 'Use an always-on server instead', $officeLine, 'I switched it on, check again')",
    );
    expect(show).toContain("'This PC is managed by someone else.'");
    expect(show).toContain("'A setting inside this PC is switched off.'");
    expect(show).toContain("$officeLine = 'Start with office work only'");
    const choice = fn(ps, 'Read-Choice');
    expect(choice).toContain('while ($true)');
    expect(choice).not.toMatch(/-or \$answer -eq ''|default/i);
  });

  it('treats an administrator who says No to Windows as "try again", not as office work only', () => {
    const at = ps.indexOf('-Verb RunAs');
    const around = ps.slice(at - 200, at + 600);
    expect(around).toContain('Try again as administrator');
    expect(around).not.toContain('Show-NeedsYou');
  });

  it('installs office work only for this user: pinned Node, signed manifest, no WSL, no HKLM, HKCU Run, the local key page', () => {
    const office = fn(ps, 'Install-Office');
    expect(office).toContain('Test-Sha256 $zip $node.Sha256');
    expect(office).toContain('manifest.json.minisig');
    expect(office).toContain('Test-Sha256 $tgz $m.sha256');
    expect(office).toContain('--office --office-reason $Reason');
    expect(office).toContain('$OfficeRunKey');
    const key = fn(ps, 'Complete-OfficeKey');
    expect(office).toContain('Complete-OfficeKey $page.Port $page.Token $keyLauncher');
    expect(key).toContain('/office#$Token');
    expect(key).toContain('/api/office/state');
    expect(office).not.toMatch(/HKLM|wsl\.exe|RunAs/);
    expect(key).not.toMatch(/HKLM|wsl\.exe|RunAs/);
    expect(ps).toContain("$OfficeRunKey = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'");
  });

  it('ends office work only when the normal setup finishes WSL2 (the upgrade path)', () => {
    const wslOn = ps.indexOf("Complete-Step 'WSL2 is on'");
    const remove = ps.indexOf('\nRemove-OfficeAutostart');
    expect(wslOn).toBeGreaterThan(0);
    expect(remove).toBeGreaterThan(wslOn);
    expect(remove).toBeLessThan(ps.indexOf("Start-Step 'Looking for an older Guildwise app'"));
  });

  it('hands the office workstation over to the Linux runner, so the same workstation becomes a full one', () => {
    // the office runner writes its proof to a file in this user's folder; the token is never on a command line
    const exportFn = fn(ps, 'Export-OfficePairing');
    expect(exportFn).toContain('pairing-proof --server $ServerUrl --name $name --out $proof');
    expect(exportFn).toContain("Join-Path $WorkDir 'office-pairing.json'");
    expect(exportFn).not.toMatch(/runnerToken|--token/);
    // its path travels to Ubuntu in WSLENV (translated), before the Linux installer runs
    const handOver = ps.indexOf('$OfficeProof = Export-OfficePairing');
    const linux = ps.indexOf("& wsl.exe -d $Distro -u $LinuxUser --cd '~' -- bash -c \"echo $runB64");
    expect(handOver).toBeGreaterThan(ps.indexOf("Start-Step 'Running the Linux setup inside Ubuntu'"));
    expect(handOver).toBeLessThan(linux);
    const between = ps.slice(handOver, linux);
    expect(between).toContain('$env:GUILDWISE_PREVIOUS_FILE = $OfficeProof');
    expect(between).toContain('$env:WSLENV = "$($env:WSLENV):GUILDWISE_PREVIOUS_FILE/p"');
    // afterwards the file is deleted whatever happened, and the office pairing is forgotten only on success
    const after = ps.slice(linux, ps.lastIndexOf("Start-Step 'Finishing'"));
    expect(after).toContain('Remove-Item -Force $OfficeProof');
    expect(after).toContain('if ($code -eq 0) { Remove-OfficePairing }');
    expect(fn(ps, 'Remove-OfficePairing')).toContain('unpair $name');
  });

  it('passes the handed-over proof to the pair of the Linux installer', () => {
    const sh = renderBash('linux', shParams);
    const pair = sh.slice(sh.indexOf('pair_runner() {'), sh.indexOf('pair_runner() {') + 3000);
    expect(pair).toContain(
      'if [ -n "${GUILDWISE_PREVIOUS_FILE:-}" ] && [ -f "${GUILDWISE_PREVIOUS_FILE}" ]; then',
    );
    expect(pair).toContain('extra+=(--previous-file "${GUILDWISE_PREVIOUS_FILE}")');
    expect(pair.indexOf('--previous-file')).toBeLessThan(pair.indexOf('out="$(runner pair'));
  });
});

/** The office waits: what they wait for, the longest they wait, S skips the AI key, and a skip never ends the install. */
describe('office work only: the waits for the page and the AI key (the same words as the Linux installer)', () => {
  const ps = render({ x64: X64, arm64: null });
  const common = readFileSync(join(__dirname, '../src/installer/templates/common.sh'), 'utf8');

  it('the page wait says what and at most how long, cannot be skipped, and stops with how to finish', () => {
    const office = fn(ps, 'Install-Office');
    expect(ps).toContain('$OfficePageWaitSeconds = 60');
    expect(ps).toContain('$OfficeKeyWaitSeconds = 900');
    expect(office).toContain(
      'Wait-Until "the Guildwise app\'s page on this PC to start" $OfficePageWaitSeconds {',
    );
    expect(office).toContain('} -Required');
    expect(office).toContain(
      'Stop-Office "The Guildwise app\'s page on this PC did not start within $(Format-Seconds $OfficePageWaitSeconds)."',
    );
    expect(office).toContain('then open $keyLauncher to add your AI API key.');
    expect(office).not.toContain("Stop-Office 'This PC did not connect.' }\n  Start-Process");
  });

  it("uses the Linux installer's words for the wait line, the skip line and the summary list", () => {
    const wait = fn(ps, 'Wait-Until');
    for (const phrase of ['Press S to skip.', 'This step cannot be skipped; Ctrl+C stops the install.']) {
      expect(wait).toContain(phrase);
      expect(common).toContain(phrase);
    }
    expect(wait).toContain('Waiting for $What (at most $limit).');
    expect(common).toContain('Waiting for $1 (at most $(human_secs "$2")).');
    expect(fn(ps, 'Write-Skipped')).toContain('Skipped ($Why). Later: $Later');
    expect(common).toContain('Skipped ($1). Later: $2');
    expect(fn(ps, 'Write-SkippedList')).toContain('Not finished yet; you can finish each one later:');
    expect(common).toContain('Not finished yet; you can finish each one later:');
    const key = fn(ps, 'Complete-OfficeKey');
    expect(key).toContain("'you pressed S'");
    expect(key).toContain('"nothing came within $(Format-Seconds $OfficeKeyWaitSeconds)"');
    expect(common).toContain('you pressed S');
    expect(common).toContain('nothing came within');
  });

  it('the AI key wait names the key, 15 minutes and S; the old open-ended words are gone', () => {
    const key = fn(ps, 'Complete-OfficeKey');
    expect(key).toContain("Wait-Until 'your AI API key on that page' $OfficeKeyWaitSeconds {");
    expect(key).toContain("} -Every 5 -Step 'office-key'");
    expect(key).not.toContain('-Required');
    expect(ps).not.toContain('This window waits for it.');
    expect(ps).not.toContain('No key was entered in time');
  });

  it('a skip or a time limit never ends the install: no exit, no stop, summary done success, the later path', () => {
    const key = fn(ps, 'Complete-OfficeKey');
    expect(key).not.toMatch(/\bexit\b|Stop-Office|Stop-Install/);
    expect(key).toContain("Send-Report 'summary' 'done' 'success'");
    expect(key).toContain(
      "Write-Skipped $why \"open $Launcher (it opens the AI key page on this PC)\" 'Add your AI API key' -Step 'office-key'",
    );
    expect(key.indexOf('Write-SkippedList')).toBeGreaterThan(key.indexOf('is ready for office work only.'));
  });

  it('reads a key only with a person at a console keyboard, and never lets a key read end the install', () => {
    const kb = fn(ps, 'Test-Keyboard');
    for (const guard of [
      '$script:AppMode',
      "$env:GUILDWISE_YES -eq '1'",
      'IsInputRedirected',
      'UserInteractive',
      "'ConsoleHost'",
    ])
      expect(kb).toContain(guard);
    expect(kb).toContain('catch { return $false }');
    for (const name of ['Read-SkipKey', 'Clear-SkipKeys']) {
      const f = fn(ps, name);
      expect(f.indexOf('Test-Keyboard'), name).toBeGreaterThan(0);
      expect(f.indexOf('Test-Keyboard'), name).toBeLessThan(f.indexOf('[Console]::KeyAvailable'));
      expect(f, name).toMatch(/try \{[\s\S]*\} catch \{ \}/);
    }
    // the only key reads in the script are these two guarded ones
    expect(ps.split('[Console]::ReadKey').length - 1).toBe(2);
  });

  it('reports the limit only with waiting, and writes a launcher that opens the key page later', () => {
    expect(fn(ps, 'Send-Report')).toContain(
      "if ($Status -eq 'waiting' -and $LimitSeconds -gt 0 -and $LimitSeconds -le 86400) { $report.limitSeconds = $LimitSeconds }",
    );
    const office = fn(ps, 'Install-Office');
    expect(office).toContain("$keyLauncher = Join-Path $OfficeDir 'add-ai-key.cmd'");
    expect(office).toContain('set /p TOKEN=<"%USERPROFILE%\\.config\\aom-runner\\office-token"');
    expect(office).toContain('set /p PORT=<"%USERPROFILE%\\.config\\aom-runner\\window\\port"');
    expect(office).toContain('start "" "http://127.0.0.1:%PORT%/office#%TOKEN%"');
    // the launcher is written before the page wait, so the stop at the page limit can name it
    expect(office.indexOf('add-ai-key.cmd')).toBeLessThan(office.indexOf('Wait-Until'));
    // the brand name goes into a cmd line: nothing cmd would read as syntax
    expect(ps).toMatch(/\$AppName = '[^'()&|<>^]+'/);
    expect(fn(ps, 'Stop-Office')).toContain('if ($Todo) { Write-Host "    $Todo" }');
  });
});

const hasPwsh = have('pwsh', '-Version');
const psDir = mkdtempSync(join(tmpdir(), 'aom-office-ps-'));
afterAll(() => rmSync(psDir, { recursive: true, force: true }));

/**
 * Loads the named functions from the rendered script and runs `body` in pwsh with stdin piped and -NonInteractive: the
 * unattended case. Send-Report, Start-Process, Wait-Close and Invoke-RestMethod are replaced by plain functions in the
 * body (a function wins over a cmdlet); reports land in $script:Reports as "step|status|detail|limitSeconds".
 */
function officePwsh(names: string[], body: string, env: Record<string, string> = {}) {
  const scriptFile = join(psDir, 'install.ps1');
  writeFileSync(scriptFile, renderPowerShell({ ...base, officeNode: { x64: X64, arm64: null } }));
  const runner = join(psDir, `run-${Math.random().toString(36).slice(2)}.ps1`);
  writeFileSync(
    runner,
    `$ErrorActionPreference = 'Stop'
$AppName = 'Guildwise HQ'
$ServerUrl = 'https://hq.example.com'
$OfficePageWaitSeconds = 2
$OfficeKeyWaitSeconds = 2
$script:AppMode = $false
$script:CurrentStep = 'office'
$script:Skipped = @()
$script:Reports = @()
$t = $null; $e = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile('${scriptFile}', [ref]$t, [ref]$e)
foreach ($f in $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] }, $true)) {
  if (@(${names.map((n) => `'${n}'`).join(', ')}) -contains $f.Name) { . ([scriptblock]::Create($f.Extent.Text)) }
}
function Send-Report([string]$Step, [string]$Status, [string]$Detail = '', [string]$Reason = '', [int]$LimitSeconds = 0) {
  $script:Reports += "$Step|$Status|$Detail|$LimitSeconds"
}
function Start-Process { }
function Wait-Close { }
${body}
`,
  );
  const r = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-File', runner], {
    encoding: 'utf8',
    input: '',
    env: { ...process.env, HOME: psDir, GUILDWISE_YES: '', ...env },
  });
  return { out: r.stdout.trim(), err: r.stderr, status: r.status };
}

const WAIT_FNS = ['Format-Seconds', 'Test-Keyboard', 'Read-SkipKey', 'Clear-SkipKeys', 'Wait-Until'];
const KEY_FNS = [
  ...WAIT_FNS,
  'Write-Skipped',
  'Write-SkippedList',
  'Write-AppEvent',
  'Write-Good',
  'Complete-Step',
  'Complete-OfficeKey',
];
const noState = 'function Invoke-RestMethod { throw "no page" }';

describe.skipIf(!hasPwsh)('office work only: the waits (PowerShell, no keyboard)', () => {
  it('writes limits the way the Linux installer does', () => {
    const r = officePwsh(WAIT_FNS, 'foreach ($n in 1, 30, 60, 900) { Write-Output (Format-Seconds $n) }');
    expect(r.out.split(/\r?\n/)).toEqual(['1 second', '30 seconds', '1 minute', '15 minutes']);
  });

  it('with stdin piped there is no keyboard: no key is read and nothing fails', () => {
    const r = officePwsh(
      WAIT_FNS,
      'Write-Output (Test-Keyboard); Write-Output (Read-SkipKey); Clear-SkipKeys; Write-Output end',
    );
    expect(r.status).toBe(0);
    expect(r.out.split(/\r?\n/)).toEqual(['False', 'False', 'end']);
  });

  it('Wait-Until: done, a time-out after its limit, S skips, and -Required never reads S', () => {
    const r = officePwsh(
      WAIT_FNS,
      `Write-Output ('A=' + (Wait-Until 'thing A' 2 { $true }))
$clock = [Diagnostics.Stopwatch]::StartNew()
Write-Output ('B=' + (Wait-Until 'thing B' 2 { $false } -Step 'b'))
Write-Output ('Bsecs=' + [int]$clock.Elapsed.TotalSeconds)
function Read-SkipKey { $true }
Write-Output ('C=' + (Wait-Until 'thing C' 2 { $false }))
Write-Output ('D=' + (Wait-Until 'thing D' 2 { $false } -Required))
Write-Output ($script:Reports -join ';')`,
    );
    expect(r.status).toBe(0);
    expect(r.out).toContain('A=done');
    expect(r.out).toContain('Waiting for thing B (at most 2 seconds). Press S to skip.');
    expect(r.out).toContain('B=timeout');
    const secs = Number(/Bsecs=(\d+)/.exec(r.out)?.[1]);
    expect(secs).toBeGreaterThanOrEqual(1);
    expect(secs).toBeLessThanOrEqual(4);
    expect(r.out).toContain('C=skipped');
    expect(r.out).toContain(
      'Waiting for thing D (at most 2 seconds). This step cannot be skipped; Ctrl+C stops the install.',
    );
    expect(r.out).toContain('D=timeout');
    expect(r.out).toContain('b|waiting|thing B|2');
  });

  it('the AI key time limit: skipped with how to add it later, then ready, and the install goes on', () => {
    const r = officePwsh(
      KEY_FNS,
      `${noState}
Complete-OfficeKey '5555' 'tok' 'C:\\office\\add-ai-key.cmd'
Write-Output 'AFTER'
Write-Output ($script:Reports -join ';')`,
    );
    expect(r.status).toBe(0);
    expect(r.out).toContain('Waiting for your AI API key on that page (at most 2 seconds). Press S to skip.');
    expect(r.out).toContain(
      'Skipped (nothing came within 2 seconds). Later: open C:\\office\\add-ai-key.cmd (it opens the AI key page on this PC)',
    );
    expect(r.out).toContain('Guildwise HQ is ready for office work only.');
    expect(r.out).toContain('Not finished yet; you can finish each one later:');
    expect(r.out).toContain('- Add your AI API key: open C:\\office\\add-ai-key.cmd');
    expect(r.out).toContain('AFTER');
    expect(r.out).toContain('office-key|waiting|your AI API key on that page|2');
    expect(r.out).toContain('office-key|skipped|nothing came within 2 seconds|0');
    expect(r.out).toContain('summary|done|success|0');
    expect(r.out).not.toContain('summary|done|failed');
  });

  it('S during the AI key wait: skipped at once, the same summary', () => {
    const r = officePwsh(
      KEY_FNS,
      `${noState}
function Read-SkipKey { $true }
$OfficeKeyWaitSeconds = 60
$clock = [Diagnostics.Stopwatch]::StartNew()
Complete-OfficeKey '5555' 'tok' 'C:\\office\\add-ai-key.cmd'
Write-Output ('secs=' + [int]$clock.Elapsed.TotalSeconds)
Write-Output ($script:Reports -join ';')`,
    );
    expect(r.status).toBe(0);
    expect(r.out).toContain('Skipped (you pressed S). Later: open C:\\office\\add-ai-key.cmd');
    expect(r.out).toContain('Not finished yet; you can finish each one later:');
    expect(Number(/secs=(\d+)/.exec(r.out)?.[1])).toBeLessThan(5);
    expect(r.out).toContain('office-key|skipped|you pressed S|0');
    expect(r.out).toContain('summary|done|success|0');
  });

  it('the key arrives: connected, nothing skipped', () => {
    const r = officePwsh(
      KEY_FNS,
      `function Invoke-RestMethod { [pscustomobject]@{ keyStored = $true; connected = $true; pc = 'PC1' } }
Complete-OfficeKey '5555' 'tok' 'C:\\office\\add-ai-key.cmd'
Write-Output ($script:Reports -join ';')`,
    );
    expect(r.status).toBe(0);
    expect(r.out).toContain('PC1 is connected for office work only');
    expect(r.out).not.toContain('Skipped');
    expect(r.out).not.toContain('Not finished yet');
    expect(r.out).toContain('summary|done|success|0');
  });

  it('in the app the time limit gives a warn step and done, both lines the app reads', () => {
    const r = officePwsh(
      KEY_FNS,
      `${noState}
$script:AppMode = $true
Complete-OfficeKey '5555' 'tok' 'C:\\office\\add-ai-key.cmd'`,
    );
    expect(r.status).toBe(0);
    const events = r.out
      .split(/\r?\n/)
      .map((l) => parseWinAppLine(l))
      .filter((e) => e !== null);
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'step', step: 'office-key', status: 'warn' }),
    );
    expect(events.at(-1)).toEqual(expect.objectContaining({ type: 'done' }));
    expect(events.some((e) => e.type === 'failed')).toBe(false);
  });
});
