import type { WinFacts } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { armResumeCommand, disarmResumeCommand, isResumeStart, resumeData } from '../src/core/win-resume.ts';
import {
  adminExitCode,
  adminFixCommand,
  parseAdminArgs,
  splitWindowsAdmin,
  windowsAdminOutcome,
  windowsAdminSteps,
  windowsDir,
} from '../src/core/windows-admin.ts';
import {
  ARMED_PHASES,
  initialWinState,
  needsElevation,
  resumeWinState,
  type WinAction,
  type WinEffect,
  type WinSetupState,
  winLines,
  winTransition,
} from '../src/core/windows-setup.ts';

const BOOT = '2026-12-17T08:00:00.0000000+00:00';

function facts(over: Partial<WinFacts> = {}): WinFacts {
  return {
    type: 'facts',
    build: 26100,
    caption: 'Microsoft Windows 11 Pro',
    memoryGb: 16,
    freeGb: 212,
    maker: 'Dell Inc.',
    model: 'XPS 15 9530',
    modelName: '',
    cpuVendor: 'GenuineIntel',
    arch: 'AMD64',
    canElevate: true,
    elevated: false,
    virtualization: 'pass',
    virtualizationDetail: '',
    features: { VirtualMachinePlatform: 'Disabled', 'Microsoft-Windows-Subsystem-Linux': 'Disabled' },
    wslPackage: '',
    rebootPending: false,
    distros: [],
    dedicated: false,
    olderRunner: '',
    officeAvailable: true,
    bootTime: BOOT,
    ...over,
  };
}
const WSL_ON = {
  features: { VirtualMachinePlatform: 'Enabled', 'Microsoft-Windows-Subsystem-Linux': 'Enabled' },
  wslPackage: '2.3.26.0',
};

function run(actions: WinAction[], start: WinSetupState = initialWinState()) {
  let s = start;
  const effects: WinEffect[][] = [];
  for (const a of actions) {
    const [n, e] = winTransition(s, a);
    s = n;
    effects.push(e);
  }
  return { s, effects, all: effects.flat() };
}

describe('Windows setup state machine', () => {
  it('clean PC: one prompt, one restart, then builds after sign-in without asking again', () => {
    const a = run([
      { type: 'facts', facts: facts() },
      { type: 'elevated', outcome: 'restart' },
    ]);
    expect(a.s.phase).toBe('restart-needed');
    expect(a.effects[0]).toEqual(['elevate']);
    expect(a.effects[1]).toEqual(['arm-resume', 'report-restart']);
    const resumed = resumeWinState(a.s, '2026-12-17T08:10:00.0000000+00:00');
    const b = run([{ type: 'facts', facts: facts(WSL_ON) }, { type: 'built' }], resumed);
    expect(b.all).not.toContain('elevate');
    expect(b.effects[0]).toEqual(['disarm-resume', 'run-continue']);
    expect(b.s.phase).toBe('done');
    expect(b.effects[1]).toEqual(['disarm-resume', 'link']);
    expect(b.s.elevations).toBe(1);
    expect(b.s.restartsRequested).toBe(1);
  });

  it('still not usable after the restart: fails, never a second prompt or restart', () => {
    const a = run([
      { type: 'facts', facts: facts() },
      { type: 'elevated', outcome: 'restart' },
    ]);
    const b = run([{ type: 'facts', facts: facts() }], resumeWinState(a.s, '2026-12-17T09:00:00Z'));
    expect(b.s.phase).toBe('failed');
    expect(b.all).toEqual(['disarm-resume']);
  });

  it('existing WSL: no prompt, no restart, straight to building', () => {
    const a = run([
      {
        type: 'facts',
        facts: facts({ ...WSL_ON, dedicated: true, distros: ['Ubuntu', 'guildwise-runner'] }),
      },
    ]);
    expect(a.s.phase).toBe('building');
    expect(a.all).not.toContain('elevate');
    expect(a.all).not.toContain('arm-resume');
  });

  it('no administrator rights: fr-10 before any change; Try again as administrator asks once', () => {
    const a = run([{ type: 'facts', facts: facts({ canElevate: false }) }]);
    expect(a.s.phase).toBe('no-admin');
    expect(a.all).toEqual(['disarm-resume', 'report-no-admin']);
    const b = run([{ type: 'retry-admin' }], a.s);
    expect(b.s.phase).toBe('asking');
    expect(b.all).toEqual(['elevate']);
  });

  it('virtualization off: fr-09 before any change, armed; maybe-off passes after one check again', () => {
    const off = run([{ type: 'facts', facts: facts({ virtualization: 'off' }) }]);
    expect(off.s.phase).toBe('virtualization-off');
    expect(off.all).toEqual(['arm-resume', 'report-virtualization-off']);
    const maybe = run([
      { type: 'facts', facts: facts({ virtualization: 'maybe-off' }) },
      { type: 'check-again' },
      { type: 'facts', facts: facts({ virtualization: 'maybe-off' }) },
    ]);
    expect(maybe.effects[0]).toContain('arm-resume');
    expect(maybe.effects[1]).toEqual(['run-preflight']);
    expect(maybe.s.phase).toBe('asking');
    const stillOff = run([{ type: 'facts', facts: facts({ virtualization: 'off' }) }], {
      ...initialWinState(),
      virtCheckAgain: true,
    });
    expect(stillOff.s.phase).toBe('virtualization-off');
    const unknown = run([{ type: 'facts', facts: facts({ virtualization: 'unknown' }) }]);
    expect(unknown.s.phase).toBe('asking');
  });

  it('an older runner in the user\u2019s Ubuntu stops before any elevation', () => {
    const a = run([
      { type: 'facts', facts: facts({ olderRunner: 'Ubuntu', canElevate: false, virtualization: 'off' }) },
    ]);
    expect(a.s.phase).toBe('older-runner');
    expect(a.all).not.toContain('elevate');
  });

  it('refused or failed elevation ends without a restart, and every exit from an armed state disarms', () => {
    expect(
      run([
        { type: 'facts', facts: facts() },
        { type: 'elevated', outcome: 'refused' },
      ]).s.phase,
    ).toBe('refused');
    expect(
      run([
        { type: 'facts', facts: facts() },
        { type: 'elevated', outcome: 'failed' },
      ]).s.phase,
    ).toBe('failed');
    const restart = run([
      { type: 'facts', facts: facts() },
      { type: 'elevated', outcome: 'restart' },
    ]).s;
    const virt = run([{ type: 'facts', facts: facts({ virtualization: 'off' }) }]).s;
    for (const armed of [restart, virt]) {
      expect(ARMED_PHASES.has(armed.phase)).toBe(true);
      expect(winTransition(armed, { type: 'cancel' })[1]).toEqual(['disarm-resume']);
    }
    expect(winTransition(virt, { type: 'other-way' })[1]).toEqual(['disarm-resume']);
    const building = run([{ type: 'facts', facts: facts(WSL_ON) }]).s;
    expect(winTransition(building, { type: 'build-failed', detail: 'x' })[1]).toEqual(['disarm-resume']);
  });

  it('a restart that never happened (Later, then reopened) is not counted as spent', () => {
    const a = run([
      { type: 'facts', facts: facts() },
      { type: 'elevated', outcome: 'restart' },
    ]);
    expect(resumeWinState(a.s, BOOT).restartsRequested).toBe(0);
  });

  it('needs elevation unless both features are on and the WSL package is there', () => {
    expect(needsElevation(facts())).toBe(true);
    expect(needsElevation(facts(WSL_ON))).toBe(false);
    expect(needsElevation(facts({ ...WSL_ON, wslPackage: '' }))).toBe(true);
  });

  it('draws the three lines per phase', () => {
    expect(winLines('asking')).toEqual({ computer: 'ok', separation: 'running', space: 'waiting' });
    expect(winLines('restart-needed').separation).toBe('needs_you');
    expect(winLines('no-admin').computer).toBe('failed');
    expect(winLines('virtualization-off').separation).toBe('failed');
    expect(winLines('building').space).toBe('running');
  });
});

describe('resume entry', () => {
  it('is per user, starts the app with --resume-setup and carries nothing else', () => {
    const exe = 'C:\\Users\\ann\\AppData\\Local\\Programs\\Guildwise\\Guildwise.exe';
    const arm = armResumeCommand(exe);
    expect(arm.file).toBe('reg.exe');
    expect(arm.args[1]).toBe('HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\RunOnce');
    expect(resumeData(exe)).toBe(`"${exe}" --resume-setup`);
    expect(resumeData(exe)).not.toMatch(/runas|powershell|-Verb|gwpl_/i);
    expect(disarmResumeCommand().args).toEqual([
      'delete',
      'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\RunOnce',
      '/v',
      'GuildwiseSetup',
      '/f',
    ]);
    expect(() => resumeData('C:\\a" --x')).toThrow();
    expect(isResumeStart(['Guildwise.exe', '--resume-setup'])).toBe(true);
  });
});

describe('the one elevated helper', () => {
  it('allows only the two Windows fix ids', () => {
    expect(
      parseAdminArgs(['Guildwise.exe', '--admin', 'fix', 'turn-on-windows-feature', 'install-wsl2']),
    ).toEqual(['turn-on-windows-feature', 'install-wsl2']);
    expect(parseAdminArgs(['Guildwise.exe', '--admin', 'fix', 'install-docker'])).toBeNull();
    expect(parseAdminArgs(['Guildwise.exe', '--admin', 'fix'])).toBeNull();
    expect(parseAdminArgs(['Guildwise.exe'])).toBeNull();
    expect(adminFixCommand('G.exe', ['install-wsl2'])).toEqual({
      file: 'G.exe',
      args: ['--admin', 'fix', 'install-wsl2'],
    });
  });

  it('turns on both features without a restart and installs WSL without a distribution', () => {
    const f = windowsAdminSteps('turn-on-windows-feature');
    expect(f.map((c) => c.args.join(' '))).toEqual([
      '/online /enable-feature /featurename:VirtualMachinePlatform /all /norestart',
      '/online /enable-feature /featurename:Microsoft-Windows-Subsystem-Linux /all /norestart',
    ]);
    expect(f.every((c) => c.file === 'C:\\Windows\\System32\\dism.exe')).toBe(true);
    expect(windowsAdminSteps('install-wsl2', 'D:\\WIN')).toEqual([
      { file: 'D:\\WIN\\System32\\wsl.exe', args: ['--install', '--no-distribution'] },
    ]);
  });

  it('takes the Windows folder only when it is a plain drive path', () => {
    expect(windowsDir('C:\\Windows')).toBe('C:\\Windows');
    expect(windowsDir('D:\\WIN\\')).toBe('D:\\WIN');
    expect(windowsDir(undefined)).toBe('C:\\Windows');
    expect(windowsDir('\\\\server\\share')).toBe('C:\\Windows');
    expect(windowsDir('relative')).toBe('C:\\Windows');
  });

  it('reads the raw exit code: 3010 is a restart, not a failure', () => {
    expect(
      adminExitCode([
        { id: 'turn-on-windows-feature', code: 3010 },
        { id: 'install-wsl2', code: 0 },
      ]),
    ).toBe(3010);
    expect(adminExitCode([{ id: 'turn-on-windows-feature', code: 5 }])).toBe(20);
    expect(adminExitCode([{ id: 'install-wsl2', code: 1 }])).toBe(21);
    expect(adminExitCode([{ id: 'install-wsl2', code: 0 }])).toBe(0);
    expect(windowsAdminOutcome({ code: 3010, stderr: '' })).toBe('restart');
    expect(windowsAdminOutcome({ code: 0, stderr: '' })).toBe('done');
    expect(windowsAdminOutcome({ code: 20, stderr: '' })).toBe('failed');
    expect(windowsAdminOutcome({ code: 21, stderr: '' })).toBe('failed');
    expect(windowsAdminOutcome({ code: 1, stderr: 'The operation was canceled by the user.' })).toBe(
      'refused',
    );
  });

  it('sends the Windows fix ids to the elevated helper and the rest to WSL root', () => {
    expect(splitWindowsAdmin(['turn-on-windows-feature', 'install-docker', 'install-wsl2'])).toEqual({
      elevated: ['turn-on-windows-feature', 'install-wsl2'],
      wslRoot: ['install-docker'],
    });
  });
});
