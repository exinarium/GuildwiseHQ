import { describe, expect, it } from 'vitest';
import { renderPowerShell } from '../src/installer/render.ts';
import { shParams } from './helpers/installer-sh.ts';

/**
 * Windows setup from the desktop app (one prompt, one restart): the hidden, unelevated phases of windows.ps1
 * (--app-phase=preflight|continue|office). The app's own helper is the only elevated step, so these phases never elevate,
 * restart, ask, or touch the Windows features; the terminal path keeps its flow.
 */
const ps = renderPowerShell({
  ...shParams,
  scriptUrl: 'https://hq.example.com/install/app/windows.ps1',
  linuxScriptUrl: 'https://hq.example.com/install/app/linux.sh',
  officeNode: {
    x64: { url: 'https://nodejs.org/dist/v22.11.0/node-v22.11.0-win-x64.zip', sha256: 'a'.repeat(64) },
    arm64: { url: 'https://nodejs.org/dist/v22.11.0/node-v22.11.0-win-arm64.zip', sha256: 'b'.repeat(64) },
  },
}).replace(/\r\n/g, '\n');

/** The text of one function, from `function Name` to its closing brace. */
function fn(name: string): string {
  const start = ps.indexOf(`function ${name}`);
  if (start < 0) throw new Error(`no function ${name}`);
  let depth = 0;
  let opened = false;
  for (let i = start; i < ps.length; i++) {
    const c = ps[i];
    if (c === '{') {
      depth++;
      opened = true;
    } else if (c === '}') {
      depth--;
      if (opened && depth === 0) return ps.slice(start, i + 1);
    }
  }
  throw new Error(`unclosed function ${name}`);
}

const appSection = ps.slice(ps.indexOf('# ---- app mode:'), ps.indexOf('trap {'));
const dispatch = ps.slice(
  ps.indexOf('# App mode: the Guildwise app runs one'),
  ps.indexOf('# ---- 0. administrator'),
);

describe('windows.ps1 app mode', () => {
  it('dispatches only the three phases, before the terminal path asks for administrator rights', () => {
    expect(dispatch).toContain("'^--app-phase=(preflight|continue|office)$'");
    expect(ps.indexOf('$script:AppMode = $true')).toBeLessThan(ps.indexOf('# ---- 0. administrator'));
    expect(dispatch).not.toMatch(/RunAs|Read-Host|wsl\.exe/);
  });

  it('preflight only reads: no wsl.exe, no feature cmdlet, no change, no report, no question', () => {
    const body = [
      fn('Invoke-AppPreflight'),
      fn('Get-DistrosFromRegistry'),
      fn('Test-RebootPending'),
      fn('Get-FreeGb'),
      fn('Get-OlderRunnerDistro'),
      fn('Get-FeatureStateNoElevation'),
    ].join('\n');
    // the WSL package is read by its file version only: wsl.exe itself is never started
    expect(body).not.toMatch(/&\s*(wsl|\$wslExe)/);
    for (const bad of [
      'wsl.exe --',
      'Get-Distros ',
      'Get-WindowsOptionalFeature',
      'Enable-',
      'Set-',
      'New-Item',
      'Remove-',
      'Register-',
      'Unregister-',
      'Send-Report',
      'Read-Host',
    ])
      expect(body, bad).not.toContain(bad);
    expect(body).toContain('Test-CanElevate');
    expect(body).toContain('Get-Virtualization -NoElevation');
    expect(body).toContain("type = 'facts'");
    expect(body).toContain('olderRunner');
    expect(body).toContain('officeAvailable');
  });

  it('continue never installs or updates WSL, never turns on features, never restarts or asks', () => {
    const body = [fn('Invoke-AppContinue'), fn('Install-DedicatedDistro')].join('\n');
    for (const bad of [
      /wsl\.exe --install/,
      /wsl\.exe --update/,
      /Enable-WindowsOptionalFeature/,
      /Get-WindowsOptionalFeature/,
      /Enable-WslFeatures/,
      /Get-WslReadiness/,
      /Request-Restart/,
      /RunOnce/,
      /-Verb RunAs/,
      /Show-NeedsYou/,
      /Read-Choice/,
      /Read-Host/,
      /--app\b/,
    ])
      expect(body, String(bad)).not.toMatch(bad);
    expect(fn('Invoke-AppContinue')).toContain('Windows did not finish turning on the Linux feature.');
    expect(fn('Invoke-AppContinue')).toContain('Install-DedicatedDistro');
  });

  it('Install-DedicatedDistro reuses an existing guildwise-runner and reports done in app mode', () => {
    const body = fn('Install-DedicatedDistro');
    expect(body).toContain('if (-not (Get-Distros | Where-Object { $_ -eq $DedicatedDistro }))');
    expect(body).toContain("Write-AppEvent @{ type = 'done'");
  });

  it('office pairs with the link token on stdin, never on the command line, and asks nothing', () => {
    const office = fn('Invoke-AppOffice');
    expect(office).toContain('[Console]::In.ReadLine()');
    expect(office).not.toMatch(/Read-Host|Read-Choice/);
    const install = fn('Install-Office');
    expect(install).toContain(
      '$script:AppLinkToken | & $nodeExe $cli pair --server $ServerUrl --link-token-stdin',
    );
    expect(install).not.toMatch(/--link-token(?!-stdin)/);
    expect(install).not.toContain('Read-Host');
  });

  it('a stop in app mode writes a failed event and exits before any wait for Enter', () => {
    const stop = fn('Stop-Install');
    expect(stop.indexOf("type = 'failed'")).toBeGreaterThan(-1);
    expect(stop.indexOf('exit 1')).toBeLessThan(stop.indexOf('Wait-Close'));
    expect(fn('Stop-Office')).toContain("type = 'failed'");
    expect(fn('Wait-Close')).toContain('if (-not $script:AppMode)');
  });

  it('events are single GWAPP lines on stdout', () => {
    expect(fn('Write-AppEvent')).toContain(
      "[Console]::Out.WriteLine('GWAPP ' + ($E | ConvertTo-Json -Compress",
    );
  });

  it('the app section has no elevation and no restart', () => {
    expect(appSection).not.toMatch(/-Verb RunAs|Restart-Computer|shutdown|RunOnce|Request-Restart/);
  });

  it('the terminal path keeps its HKLM resume entry, its administrator step and its choices', () => {
    expect(ps).toContain('HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\RunOnce');
    expect(ps).toContain("Start-Process -FilePath 'powershell.exe' -Verb RunAs");
    expect(ps).toContain('$officeReason = Get-OfficeReason');
    expect(fn('Get-FeatureStateNoElevation')).toContain('Win32_OptionalFeature');
  });

  it('stays ASCII', () => {
    // biome-ignore lint/suspicious/noControlCharactersInRegex: the check is for non-ASCII
    expect(/[^\x00-\x7F]/.test(ps)).toBe(false);
  });
});
