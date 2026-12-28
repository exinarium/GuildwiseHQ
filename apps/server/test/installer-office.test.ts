import { describe, expect, it } from 'vitest';
import { OFFICE_NODE_PINS, usableOfficeNode } from '../src/installer/office-node.ts';
import { renderBash, renderPowerShell } from '../src/installer/render.ts';
import { shParams } from './helpers/installer-sh.ts';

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
    expect(office).toContain('/office#$token');
    expect(office).toContain('/api/office/state');
    expect(office).not.toMatch(/HKLM|wsl\.exe|RunAs/);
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
