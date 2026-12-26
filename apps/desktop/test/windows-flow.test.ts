import { OFFICE_TEXT, WIN_SETUP_TEXT, type WinFacts } from '@aom/shared';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { Controller, type ControllerDeps, type WindowsSetupDriver } from '../src/core/controller.ts';
import type { Command } from '../src/core/elevate.ts';
import { runPlan } from '../src/core/fix-plan.ts';
import {
  forgetSetupState,
  type LinkCrypto,
  saveSetupState,
  takeSetupState,
} from '../src/core/setup-state.ts';
import {
  phaseCommand,
  phaseEvents,
  phaseResult,
  phaseStdin,
  preflightFacts,
} from '../src/core/win-script.ts';
import {
  ADMIN_EXIT,
  elevateWindowsAdmin,
  isAdminStart,
  runAdminFix,
  WINDOWS_ADMIN_FIXES,
} from '../src/core/windows-admin.ts';
import {
  computerDetail,
  WindowsFlow,
  type WindowsFlowDeps,
  type WinSetupView,
  winView,
} from '../src/core/windows-flow.ts';
import { initialWinState, type WinAdminOutcome, type WinSetupState } from '../src/core/windows-setup.ts';
import { WORDS } from '../src/core/words.ts';
import { type Bridge, GuideModal, WindowsSetupPanel } from '../src/renderer/App.tsx';

const SERVER = 'https://hq.self-hosted.example';
const BOOT = '2026-12-17T08:00:00.0000000+00:00';
const AFTER = '2026-12-17T09:00:00.0000000+00:00';

function facts(over: Partial<WinFacts> = {}): WinFacts {
  return {
    type: 'facts',
    build: 26100,
    caption: 'Microsoft Windows 11 Pro',
    memoryGb: 16,
    freeGb: 212,
    maker: 'Dell Inc.',
    model: 'XPS 15',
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

/** A fake machine: the preflight readings in order, the elevated outcome, the build result; records every effect. */
function machine(
  o: {
    readings?: WinFacts[];
    elevate?: WinAdminOutcome;
    build?: { ok: true } | { ok: false; detail: string };
    guideSent?: boolean;
    link?: boolean;
  } = {},
) {
  const readings = [...(o.readings ?? [facts()])];
  const log: string[] = [];
  const views: WinSetupView[] = [];
  let saved: WinSetupState | null = null;
  const servers: string[] = [];
  const deps: WindowsFlowDeps = {
    preflight: vi.fn(async (server: string) => {
      log.push('preflight');
      servers.push(server);
      return readings.length > 1 ? (readings.shift() as WinFacts) : (readings[0] ?? null);
    }),
    elevate: vi.fn(async () => {
      log.push('elevate');
      return o.elevate ?? 'done';
    }),
    build: vi.fn(async (server: string): Promise<{ ok: true } | { ok: false; detail: string }> => {
      log.push('build');
      servers.push(server);
      return o.build ?? ({ ok: true } as const);
    }),
    arm: vi.fn(async () => void log.push('arm')),
    disarm: vi.fn(async () => void log.push('disarm')),
    save: vi.fn(async (s: WinSetupState, server: string) => {
      log.push('save');
      servers.push(server);
      saved = s;
    }),
    forget: vi.fn(async () => void log.push('forget')),
    report: vi.fn(async (kind: string) => {
      log.push(`report:${kind}`);
      return o.guideSent ?? false;
    }),
    hasLink: () => o.link ?? true,
    onChange: (v) => views.push(v),
  };
  return { flow: new WindowsFlow(deps), deps, log, views, servers, saved: () => saved };
}

describe('Windows setup flow (one prompt, one restart, resume)', () => {
  it('a clean PC: checks first, asks once, arms the resume entry for the one restart, then builds after sign-in', async () => {
    const m = machine({ readings: [facts()], elevate: 'restart' });
    expect(await m.flow.start(SERVER)).toBe('restart-needed');
    expect(m.log).toEqual(['preflight', 'elevate', 'arm', 'save', 'report:restart']);
    expect(m.log.indexOf('preflight')).toBeLessThan(m.log.indexOf('elevate'));
    const saved = m.saved();
    expect(saved?.restartsRequested).toBe(1);
    expect(saved?.elevations).toBe(1);

    // after the restart: WSL2 runs, no second prompt, no second restart, the entry is gone
    const after = machine({ readings: [facts({ ...WSL_ON, bootTime: AFTER })] });
    expect(await after.flow.resume(saved as WinSetupState, SERVER)).toBe('done');
    expect(after.log).not.toContain('elevate');
    expect(after.log).not.toContain('arm');
    expect(after.log).toContain('build');
    expect(after.log.filter((e) => e === 'disarm').length).toBeGreaterThan(0);
    expect(after.log.at(-1)).toBe('forget');
  });

  it('after the restart WSL2 still cannot run: failed, never a second prompt or restart, the entry removed', async () => {
    const m = machine({ readings: [facts()], elevate: 'restart' });
    await m.flow.start(SERVER);
    const after = machine({ readings: [facts({ bootTime: AFTER })] });
    expect(await after.flow.resume(m.saved() as WinSetupState, SERVER)).toBe('failed');
    expect(after.log).not.toContain('elevate');
    expect(after.log).not.toContain('arm');
    expect(after.log).toContain('disarm');
    expect(after.flow.view().detail).toBe(WIN_SETUP_TEXT.featureNotFinished);
  });

  it('every phase and the saved state use the server setup started for, also after the restart', async () => {
    const m = machine({ readings: [facts()], elevate: 'restart' });
    await m.flow.start(SERVER);
    expect(m.flow.server()).toBe(SERVER);
    expect(m.servers).toEqual([SERVER, SERVER]); // preflight, save
    const after = machine({ readings: [facts({ ...WSL_ON, bootTime: AFTER })] });
    await after.flow.resume(m.saved() as WinSetupState, SERVER);
    expect(after.servers).toEqual([SERVER, SERVER]); // preflight, build
    expect(after.flow.server()).toBe(SERVER);
  });

  it('existing WSL is reused: no prompt, no restart, straight to building', async () => {
    const m = machine({
      readings: [facts({ ...WSL_ON, dedicated: true, distros: ['Ubuntu', 'guildwise-runner'] })],
    });
    expect(await m.flow.start(SERVER)).toBe('done');
    expect(m.log).not.toContain('elevate');
    expect(m.log).not.toContain('arm');
    expect(m.log).toContain('build');
  });

  it('virtualization off: fr-09 before any change, the resume entry armed, the guide sent to the phone', async () => {
    const m = machine({ readings: [facts({ virtualization: 'off' })], guideSent: true });
    expect(await m.flow.start(SERVER)).toBe('virtualization-off');
    expect(m.log).toEqual(['preflight', 'arm', 'save', 'report:virtualization_off']);
    const v = m.flow.view();
    expect(v.guideSent).toBe(true);
    expect(v.guide?.displayName).toBe('Dell XPS 15');
    expect(v.lines.separation).toBe('failed');
  });

  it('check again passes after virtualization off: tells the server setup goes on, once', async () => {
    const m = machine({ readings: [facts({ virtualization: 'off' }), facts(WSL_ON)] });
    await m.flow.start(SERVER);
    expect(await m.flow.act({ type: 'check-again' })).toBe('done');
    const reports = m.log.filter((e) => e.startsWith('report:'));
    expect(reports).toEqual(['report:virtualization_off', 'report:continuing']);
    expect(m.log.indexOf('report:continuing')).toBeLessThan(m.log.indexOf('build'));
  });

  it('check again while virtualization is still off sends no continuing report', async () => {
    const m = machine({ readings: [facts({ virtualization: 'off' })] });
    await m.flow.start(SERVER);
    expect(await m.flow.act({ type: 'check-again' })).toBe('virtualization-off');
    expect(m.log).not.toContain('report:continuing');
  });

  it('the resume after sign-in clears the restart notice before it builds', async () => {
    const m = machine({ readings: [facts()], elevate: 'restart' });
    await m.flow.start(SERVER);
    expect(m.log).not.toContain('report:continuing');
    const after = machine({ readings: [facts({ ...WSL_ON, bootTime: AFTER })] });
    await after.flow.resume(m.saved() as WinSetupState, SERVER);
    expect(after.log.filter((e) => e === 'report:continuing')).toHaveLength(1);
    expect(after.log.indexOf('report:continuing')).toBeLessThan(after.log.indexOf('build'));
  });

  it('a clean PC with no problem screen never sends a continuing report', async () => {
    const m = machine({ readings: [facts(WSL_ON)] });
    await m.flow.start(SERVER);
    expect(m.log.filter((e) => e.startsWith('report:'))).toEqual([]);
  });

  it('an unknown model gets the generic guide', () => {
    const s: WinSetupState = {
      ...initialWinState(),
      phase: 'virtualization-off',
      facts: facts({ maker: 'To be filled by O.E.M.', model: 'System Product Name' }),
    };
    const v = winView(s, false, true);
    expect(v.guide?.maker).toBe('generic');
    expect(v.guide?.displayName).toBeNull();
  });

  it('no administrator rights: fr-10, nothing changed, no prompt; the other way disarms', async () => {
    const m = machine({ readings: [facts({ canElevate: false })] });
    expect(await m.flow.start(SERVER)).toBe('no-admin');
    expect(m.log).not.toContain('elevate');
    expect(m.log).not.toContain('arm');
    expect(m.log).not.toContain('build');
    expect(await m.flow.act({ type: 'other-way' })).toBe('other-way');
    expect(m.log.slice(-2)).toEqual(['disarm', 'forget']);
  });

  it('refused, then Try again as administrator: still the same one prompt budget', async () => {
    const m = machine({ readings: [facts()], elevate: 'refused' });
    expect(await m.flow.start(SERVER)).toBe('refused');
    expect(m.log).toContain('disarm');
    await m.flow.act({ type: 'retry-admin' });
    expect(m.log.filter((e) => e === 'elevate')).toHaveLength(2);
  });

  it('cancel from an armed state removes the resume entry and the saved link', async () => {
    const m = machine({ readings: [facts({ virtualization: 'off' })] });
    await m.flow.start(SERVER);
    expect(await m.flow.act({ type: 'cancel' })).toBe('cancelled');
    expect(m.log.slice(-2)).toEqual(['disarm', 'forget']);
  });

  it('a build that fails disarms and keeps the script sentence', async () => {
    const m = machine({ readings: [facts(WSL_ON)], build: { ok: false, detail: 'The download failed.' } });
    expect(await m.flow.start(SERVER)).toBe('failed');
    expect(m.flow.view().detail).toBe('The download failed.');
    expect(m.log).toContain('disarm');
  });

  it('an older runner in the user Ubuntu stops before any elevation', async () => {
    const m = machine({ readings: [facts({ olderRunner: 'Ubuntu' })] });
    expect(await m.flow.start(SERVER)).toBe('older-runner');
    expect(m.log).not.toContain('elevate');
    expect(m.flow.view().detail).toBe(WIN_SETUP_TEXT.olderRunner('Ubuntu'));
  });

  it('line 1 says the Windows version, memory and free space', () => {
    expect(computerDetail(facts())).toBe('Windows 11, 16 GB memory, 212 GB free');
  });
});

describe('the headless elevated helper (Guildwise.exe --admin fix)', () => {
  const spawnWith = (codes: number[]) => {
    const calls: Command[] = [];
    const spawn = vi.fn(async (c: Command) => {
      calls.push(c);
      return { exitCode: codes.shift() ?? 0, stdout: '', stderr: '' };
    });
    return { spawn, calls };
  };

  it('runs the fixed steps, features first, and exits 3010 when Windows needs a restart', async () => {
    const { spawn, calls } = spawnWith([0, 3010, 0]);
    expect(
      await runAdminFix(
        ['Guildwise.exe', '--admin', 'fix', 'install-wsl2', 'turn-on-windows-feature'],
        spawn,
      ),
    ).toBe(ADMIN_EXIT.restart);
    expect(calls.map((c) => c.file)).toEqual([
      'C:\\Windows\\System32\\dism.exe',
      'C:\\Windows\\System32\\dism.exe',
      'C:\\Windows\\System32\\wsl.exe',
    ]);
  });

  it('exits 64 for any id outside the allowlist and runs nothing', async () => {
    const { spawn } = spawnWith([]);
    expect(await runAdminFix(['x', '--admin', 'fix', 'install-wsl2', 'rm-rf'], spawn)).toBe(ADMIN_EXIT.usage);
    expect(spawn).not.toHaveBeenCalled();
  });

  it('a failed feature stops before the WSL package (20); a failed package is 21', async () => {
    expect(await runAdminFix(['x', '--admin', 'fix', ...WINDOWS_ADMIN_FIXES], spawnWith([5]).spawn)).toBe(20);
    expect(await runAdminFix(['x', '--admin', 'fix', 'install-wsl2'], spawnWith([1]).spawn)).toBe(21);
  });

  it('the app reads the raw exit code of the one prompt (3010 is a restart, not a failure)', async () => {
    const elevated = (c: Command) => ({ file: 'powershell.exe', args: [c.file, ...c.args] });
    const r = (exitCode: number, stderr = '') =>
      vi.fn(async (_c: Command) => ({ exitCode, stdout: '', stderr }));
    expect(await elevateWindowsAdmin('G.exe', WINDOWS_ADMIN_FIXES, r(3010), elevated)).toBe('restart');
    expect(await elevateWindowsAdmin('G.exe', WINDOWS_ADMIN_FIXES, r(0), elevated)).toBe('done');
    expect(
      await elevateWindowsAdmin(
        'G.exe',
        WINDOWS_ADMIN_FIXES,
        r(1, 'The operation was canceled by the user.'),
        elevated,
      ),
    ).toBe('refused');
    const spawn = r(0);
    await elevateWindowsAdmin('G.exe', WINDOWS_ADMIN_FIXES, spawn, elevated);
    expect(spawn.mock.calls[0]?.[0]).toEqual({
      file: 'powershell.exe',
      args: ['G.exe', '--admin', 'fix', 'turn-on-windows-feature', 'install-wsl2'],
    });
  });

  it('only --admin takes the headless branch', () => {
    expect(isAdminStart(['Guildwise.exe', '--admin', 'fix', 'install-wsl2'])).toBe(true);
    expect(isAdminStart(['Guildwise.exe', '--resume-setup'])).toBe(false);
    expect(isAdminStart(['Guildwise.exe', 'guildwise://connect?server=x&token=y'])).toBe(false);
  });
});

describe('the saved setup state across the restart', () => {
  const store = () => {
    let text: string | null = null;
    return {
      read: () => text,
      write: (t: string) => {
        text = t;
      },
      remove: () => {
        text = null;
      },
      peek: () => text,
    };
  };
  const crypto = (available = true): LinkCrypto => ({
    available: async () => available,
    encrypt: async (t) => Buffer.from(`enc:${t}`).toString('base64'),
    decrypt: async (b) => Buffer.from(b, 'base64').toString().replace(/^enc:/, ''),
  });
  const state: WinSetupState = { ...initialWinState(), phase: 'restart-needed', restartsRequested: 1 };
  const LINK = { server: 'https://hq.example', token: 'gwpl_secret123' };

  it('keeps the link only encrypted, and gives it back once', async () => {
    const s = store();
    await saveSetupState(s, crypto(), state, 'https://hq.example', LINK);
    expect(s.peek()).not.toContain('gwpl_secret123');
    const back = await takeSetupState(s, crypto());
    expect(back?.link).toEqual(LINK);
    expect(back?.server).toBe('https://hq.example');
    expect(back?.state.restartsRequested).toBe(1);
    expect(s.peek()).toBeNull();
    expect(await takeSetupState(s, crypto())).toBeNull();
  });

  it('does not keep the link when encryption is not available', async () => {
    const s = store();
    await saveSetupState(s, crypto(false), state, 'https://hq.example', LINK);
    expect(s.peek()).not.toContain('pendingLink');
    expect((await takeSetupState(s, crypto(false)))?.link).toBeNull();
  });

  it('gives no link, and has already removed the file, when decrypt rejects', async () => {
    const s = store();
    await saveSetupState(s, crypto(), state, 'https://hq.example', LINK);
    const broken: LinkCrypto = {
      ...crypto(),
      decrypt: async () => {
        expect(s.peek()).toBeNull();
        throw new Error('another user');
      },
    };
    const back = await takeSetupState(s, broken);
    expect(back?.link).toBeNull();
    expect(back?.state.restartsRequested).toBe(1);
    expect(s.peek()).toBeNull();
  });

  it('does not keep the link when encrypt rejects', async () => {
    const s = store();
    const broken: LinkCrypto = {
      ...crypto(),
      encrypt: async () => {
        throw new Error('no key');
      },
    };
    await saveSetupState(s, broken, state, 'https://hq.example', LINK);
    expect(s.peek()).not.toContain('pendingLink');
  });

  it('forget deletes the state and the link', async () => {
    const s = store();
    await saveSetupState(s, crypto(), state, 'https://hq.example', LINK);
    forgetSetupState(s);
    expect(s.peek()).toBeNull();
  });
});

describe('the hidden windows.ps1 phases', () => {
  it('run hidden and unelevated, with no question asked', () => {
    const c = phaseCommand('C:\\t\\windows.ps1', 'preflight');
    expect(c.file).toBe('powershell.exe');
    expect(c.args).toEqual(
      expect.arrayContaining(['-NonInteractive', '-WindowStyle', 'Hidden', '--app-phase=preflight']),
    );
    expect(c.args.join(' ')).not.toMatch(/RunAs|gwpl_/);
    expect(phaseCommand('s', 'office', 'no_admin').args).toContain('--office-reason=no_admin');
  });

  it('passes the link token on stdin to the office phase only', () => {
    expect(phaseStdin('office', 'gwpl_abc')).toBe('gwpl_abc\n');
    expect(phaseStdin('continue', 'gwpl_abc')).toBeNull();
    expect(phaseStdin('preflight', 'gwpl_abc')).toBeNull();
    expect(phaseCommand('s', 'office', 'no_admin').args.join(' ')).not.toContain('gwpl_');
  });

  it('reads only GWAPP lines', () => {
    const out = `Checking...\r\nGWAPP ${JSON.stringify(facts())}\r\nnoise\r\nGWAPP {broken\r\n`;
    expect(phaseEvents(out)).toHaveLength(1);
    expect(preflightFacts(out)?.model).toBe('XPS 15');
    expect(preflightFacts('nothing')).toBeNull();
  });

  it('a failed event carries the script sentence; no event and a bad exit falls back', () => {
    const failed = `GWAPP ${JSON.stringify({ type: 'failed', step: 'x', detail: 'No disk space.' })}`;
    expect(phaseResult(failed, 1, 'fallback')).toEqual({ ok: false, detail: 'No disk space.' });
    expect(phaseResult('', 1, 'fallback')).toEqual({ ok: false, detail: 'fallback' });
    expect(phaseResult(`GWAPP ${JSON.stringify({ type: 'done' })}`, 0, 'f')).toEqual({ ok: true });
  });
});

describe('Fix all on Windows: one prompt for the Windows features, WSL root for the rest', () => {
  it('sends the Windows fix ids to --admin fix and the others to guildwise-admin', async () => {
    const elevate = vi.fn(async () => ({
      ok: true as const,
      stdout: '{"id":"set-up-docker","ok":true,"detail":""}\n',
    }));
    const windowsAdmin = vi.fn(async () => 'restart' as const);
    const out = await runPlan(
      { admin: ['turn-on-windows-feature', 'set-up-docker', 'install-wsl2'], runner: [] },
      { adminTool: '/a', elevate, runnerFix: async () => [], windowsAdmin },
    );
    expect(windowsAdmin).toHaveBeenCalledTimes(1);
    expect(windowsAdmin).toHaveBeenCalledWith(['turn-on-windows-feature', 'install-wsl2']);
    expect(elevate).toHaveBeenCalledTimes(1);
    expect(elevate.mock.calls[0]).toEqual([{ file: '/a', args: ['fix', 'set-up-docker', '--json'] }]);
    expect(out.results.find((r) => r.id === 'install-wsl2')?.detail).toBe(WIN_SETUP_TEXT.restart.title);
  });

  it('without the Windows route (Linux, macOS) everything goes to one elevated guildwise-admin', async () => {
    const elevate = vi.fn(async () => ({ ok: true as const, stdout: '' }));
    await runPlan(
      { admin: ['turn-on-windows-feature', 'set-up-docker'], runner: [] },
      { adminTool: '/a', elevate, runnerFix: async () => [] },
    );
    expect(elevate.mock.calls[0]).toEqual([
      { file: '/a', args: ['fix', 'turn-on-windows-feature', 'set-up-docker', '--json'] },
    ]);
  });

  it('a refused prompt marks the Windows ids refused', async () => {
    const out = await runPlan(
      { admin: ['install-wsl2'], runner: [] },
      { adminTool: '/a', elevate: vi.fn(), runnerFix: async () => [], windowsAdmin: async () => 'refused' },
    );
    expect(out.refused).toEqual(['install-wsl2']);
  });
});

function controllerDeps(o: Partial<ControllerDeps> = {}): ControllerDeps {
  return {
    os: 'win32',
    adminTool: '/usr/local/lib/guildwise/guildwise-admin',
    elevate: vi.fn(async () => ({ ok: true as const, stdout: '' })),
    readService: vi.fn(async () => ({ state: 'not-installed' as const })),
    api: () => null,
    prepareInstall: vi.fn(async () => ({ command: { file: 'x', args: [] }, progress: '' })),
    readProgress: async () => '',
    ...o,
  };
}

describe('the controller on Windows', () => {
  it('install goes through the Windows setup flow, not one elevated installer run', async () => {
    const driver: WindowsSetupDriver = {
      start: vi.fn(async () => 'done' as const),
      resume: vi.fn(),
      act: vi.fn(),
    };
    const d = controllerDeps({ windowsSetup: driver, onInstalled: vi.fn() });
    const c = new Controller(d);
    await c.install('https://hq.self-hosted.example');
    expect(driver.start).toHaveBeenCalledTimes(1);
    expect(driver.start).toHaveBeenCalledWith('https://hq.self-hosted.example');
    expect(d.elevate).not.toHaveBeenCalled();
    expect(d.prepareInstall).not.toHaveBeenCalled();
    expect(d.onInstalled).toHaveBeenCalled();
    expect(d.readService).toHaveBeenCalled();
  });

  it('Linux and macOS still run the one elevated installer', async () => {
    const driver: WindowsSetupDriver = { start: vi.fn(), resume: vi.fn(), act: vi.fn() };
    const d = controllerDeps({ os: 'linux', windowsSetup: driver });
    await new Controller(d).install('https://hq.example');
    expect(driver.start).not.toHaveBeenCalled();
    expect(d.prepareInstall).toHaveBeenCalled();
    expect(d.elevate).toHaveBeenCalledTimes(1);
  });

  it('a waiting screen (fr-09) stays on screen; cancel goes back to Set up', async () => {
    let phase: 'virtualization-off' | 'cancelled' = 'virtualization-off';
    const driver: WindowsSetupDriver = {
      start: vi.fn(async () => phase),
      resume: vi.fn(),
      act: vi.fn(async () => {
        phase = 'cancelled';
        return phase;
      }),
    };
    const c = new Controller(controllerDeps({ windowsSetup: driver }));
    c.showWindows({ phase: 'virtualization-off' } as WinSetupView);
    await c.install('https://hq.example');
    expect(c.get().phase).toBe('installing');
    expect(c.get().windows?.phase).toBe('virtualization-off');
    await c.windowsAction({ type: 'cancel' });
    expect(c.get().phase).toBe('not-installed');
    expect(c.get().windows).toBeNull();
  });

  it('after the restart the saved link waits without asking again, and pairs once the runner answers', async () => {
    const pair = vi.fn(async () => ({ ok: true, detail: '' }));
    let running = false;
    const api = {
      status: vi.fn(async () => ({
        version: '1',
        instance: null,
        runnerUser: 'r',
        paired: false,
        computerName: 'pc',
        organizations: [],
      })),
      checks: vi.fn(async () => ({ report: { version: 1 as const, checks: [] }, fixes: {} })),
      fix: vi.fn(),
      pair,
    };
    const driver: WindowsSetupDriver = {
      start: vi.fn(),
      act: vi.fn(),
      resume: vi.fn(async () => {
        running = true;
        return 'done' as const;
      }),
    };
    const c = new Controller(
      controllerDeps({
        windowsSetup: driver,
        trusted: [],
        readService: vi.fn(async () =>
          running ? { state: 'running' as const } : { state: 'not-installed' as const },
        ),
        api: () => (running ? api : null),
      }),
    );
    const link = { server: 'https://other.example', token: 'gwpl_tok' };
    c.restoreLink(link);
    expect(c.get().link?.state).toBe('waiting');
    expect(c.pendingLink()).toEqual(link);
    await c.resumeWindows({ ...initialWinState(), phase: 'restart-needed' }, link, link.server);
    expect(driver.resume).toHaveBeenCalledWith(expect.anything(), link.server);
    expect(pair).toHaveBeenCalledWith({ server: link.server, linkToken: link.token });
  });

  it('office work only: a waiting screen while it runs, a banner with the reason when it fails', async () => {
    const c = new Controller(controllerDeps());
    let finish: (r: { ok: false; detail: string }) => void = () => {};
    const done = c.runOffice(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    expect(c.get().phase).toBe('installing');
    expect(c.get().busy).toBe(true);
    expect(c.get().office).toBe(true);
    finish({ ok: false, detail: 'The download failed.' });
    await done;
    expect(c.get().phase).toBe('not-installed');
    expect(c.get().banner).toMatchObject({
      title: 'This PC did not connect.',
      body: 'The download failed.',
      retry: 'install',
    });
    expect(c.get().office).toBe(false);
  });

  it('office work only that cannot reach the server says so; a good run checks the computer', async () => {
    const c = new Controller(controllerDeps());
    await c.runOffice(async () => {
      throw new Error('offline');
    });
    expect(c.get().banner?.retry).toBe('install');
    const d = controllerDeps();
    const ok = new Controller(d);
    await ok.runOffice(async () => ({ ok: true }));
    expect(ok.get().banner).toBeNull();
    expect(d.readService).toHaveBeenCalled();
  });

  it('Fix on Windows routes the Windows fix ids to the one elevated helper', async () => {
    const windowsAdmin = vi.fn(async () => 'done' as const);
    const elevate = vi.fn(async () => ({ ok: true as const, stdout: '' }));
    const checks = {
      report: {
        version: 1 as const,
        checks: [
          { id: 'wsl', title: 'wsl', detail: '', state: 'failed' as const, fixId: 'turn-on-windows-feature' },
        ],
      },
      fixes: { 'turn-on-windows-feature': { runAs: 'admin' as const, available: true } },
    };
    const api = {
      status: vi.fn(async () => ({
        version: '1',
        instance: null,
        runnerUser: 'r',
        paired: true,
        computerName: 'pc',
        organizations: [],
      })),
      checks: vi.fn(async () => checks),
      fix: vi.fn(),
      pair: vi.fn(),
    };
    const c = new Controller(
      controllerDeps({
        windowsAdmin,
        elevate,
        readService: async () => ({ state: 'running' }),
        api: () => api,
      }),
    );
    await c.refresh();
    await c.fix('all');
    expect(windowsAdmin).toHaveBeenCalledWith(['turn-on-windows-feature']);
    expect(elevate).not.toHaveBeenCalled();
  });
});

describe('the Windows setup screens (fr-04, fr-05, fr-09, fr-10)', () => {
  const bridge = (): Bridge & { windows: ReturnType<typeof vi.fn> } =>
    ({ windows: vi.fn(async () => {}) }) as unknown as Bridge & { windows: ReturnType<typeof vi.fn> };
  const view = (
    phase: WinSetupState['phase'],
    over: Partial<WinFacts> = {},
    guideSent = false,
  ): WinSetupView => winView({ ...initialWinState(), phase, facts: facts(over) }, guideSent, true);
  const html = (v: WinSetupView, extra: Record<string, unknown> = {}) =>
    renderToStaticMarkup(createElement(WindowsSetupPanel, { view: v, bridge: bridge(), ...extra }));

  it('checking: line 1 running, lines 2 and 3 waiting', () => {
    const out = html(view('checking'));
    expect(out).toContain('Check this PC');
    expect(out).toContain('data-state="running"');
    expect(out.match(/data-state="waiting"/g)).toHaveLength(2);
  });

  it('fr-04: asked once, with the PC line ok', () => {
    const out = html(view('asking'));
    expect(out).toContain(WIN_SETUP_TEXT.askedOnce);
    expect(out).toContain('Windows 11, 16 GB memory, 212 GB free');
  });

  it('fr-05: the one restart, Restart now and Later', () => {
    const out = html(view('restart-needed'));
    expect(out).toContain('Windows needs one restart to finish this.');
    expect(out).toContain('Save your work first. Setup carries on by itself when you sign back in.');
    expect(out).toContain('>Restart now<');
    expect(out).toContain('>Later<');
    expect(html(view('restart-needed'), { toast: WIN_SETUP_TEXT.restart.laterToast })).toContain(
      'Setup waits. The tray icon reminds you.',
    );
  });

  it('fr-09: the callout, the model, the two options and check again', () => {
    const out = html(view('virtualization-off', { virtualization: 'off' }, true));
    expect(out).toContain('A setting inside this PC is switched off.');
    expect(out).toContain(OFFICE_TEXT.virtualization.body);
    expect(out).toContain('We found your model: Dell XPS 15.');
    expect(out).toContain('Show me how on a Dell XPS 15');
    expect(out).toContain(WIN_SETUP_TEXT.virtualization.showMeHowDetail);
    expect(out).toContain('Use an always-on server instead');
    expect(out).toContain('Skip this PC. Agents work on a server you rent.');
    expect(out).toContain('I switched it on, check again');
    // nothing was sent: the cut line, no phone promise
    const notSent = html(view('virtualization-off', { virtualization: 'off' }, false));
    expect(notSent).not.toContain('Sent to your phone too');
  });

  it('fr-09 guide: the model title, 4 steps, the phone callout when sent, Done', () => {
    const v = view('virtualization-off', { virtualization: 'off' }, true);
    const out = renderToStaticMarkup(createElement(GuideModal, { view: v, onDone: () => {} }));
    expect(out).toContain('Switch on virtualization: Dell XPS 15');
    expect(out.match(/<li>/g)).toHaveLength(4);
    expect(out).toContain('We sent these steps to your phone, so you can read them while the PC restarts.');
    expect(out).toContain('>Done<');
    const generic = view('virtualization-off', { virtualization: 'off', maker: 'Unknown', model: '' }, false);
    const g = renderToStaticMarkup(createElement(GuideModal, { view: generic, onDone: () => {} }));
    expect(g).toContain('Switch on virtualization<');
    expect(g).not.toContain('We sent these steps');
  });

  it('fr-10: the callout, the three ways forward and Try again as administrator', () => {
    const out = html(view('no-admin', { canElevate: false }));
    expect(out).toContain('This PC is managed by someone else.');
    expect(out).toContain(
      'Setup needs an administrator once, to turn on one Windows feature. After that, nothing runs as administrator.',
    );
    expect(out).toContain('Ask my IT person');
    expect(out).toContain('Use another computer or a server');
    expect(out).toContain('Start with office work only');
    expect(out).toContain('Try again as administrator');
  });

  it('the failed and refused states', () => {
    const failed = winView(
      { ...initialWinState(), phase: 'failed', facts: facts(), detail: WIN_SETUP_TEXT.featureNotFinished },
      false,
      true,
    );
    expect(html(failed)).toContain(WIN_SETUP_TEXT.featureNotFinished);
    expect(html(view('refused'))).toContain(WORDS.refusedTitle);
  });
});
