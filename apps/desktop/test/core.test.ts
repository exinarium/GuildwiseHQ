import type { PreflightCheck, PreflightReport, ResolvedFix } from '@aom/shared';
import { describe, expect, it, vi } from 'vitest';
import { elevate, elevatedCommand, elevationOutcome, privileged } from '../src/core/elevate.ts';
import { canFix, parseAdminResults, planFixes, runPlan } from '../src/core/fix-plan.ts';
import {
  parseLaunchctlPrint,
  parseSystemctlShow,
  readCommand,
  settleConnecting,
} from '../src/core/service.ts';
import { setupView } from '../src/core/setup-steps.ts';
import { trayModel } from '../src/core/tray-model.ts';
import { connectedWords, WORDS } from '../src/core/words.ts';

const rec = (id: string, state: PreflightCheck['state'], fixId?: string): PreflightCheck => ({
  id,
  title: id,
  detail: `${id} says ${state}`,
  state,
  ...(fixId ? { fixId } : {}),
});
const report = (...checks: PreflightCheck[]): PreflightReport => ({ version: 1, checks });
const FIXES: Record<string, ResolvedFix> = {
  'userns-bwrap': { runAs: 'admin', available: true },
  'set-up-docker': { runAs: 'admin', available: true },
  'install-wsl2': { runAs: 'admin', available: true },
  'install-pdf-renderer': { runAs: 'runner', available: true },
  'install-yt-dlp': { runAs: 'runner', available: true },
  'sign-in-ai': { runAs: 'manual', available: false },
};

describe('setup view', () => {
  it('shows every step as not checked yet before the first report, with its drawn sentence', () => {
    const v = setupView(null, {}, 'linux');
    expect(v.steps).toHaveLength(6);
    for (const s of v.steps) expect(s).toMatchObject({ state: 'not_checked', stateLabel: 'not checked yet' });
    expect(v.steps.map((s) => s.detail)).toEqual([
      WORDS.notChecked,
      'Your team cannot see your documents or your own account.',
      'A locked room on this computer for code and tools.',
      'One choice now. You can change the details later.',
      'Your passkey signs your approvals.',
      'Signed, outgoing connection. No ports opened on this computer.',
    ]);
    expect(v.steps[0]?.title).toBe('Check this computer');
    expect(setupView(null, {}, 'win32').steps[0]?.title).toBe('Check this PC');
    expect(v.fixAll).toBe(false);
  });

  it('uses the drawn sentences of each system', () => {
    const win = setupView(null, {}, 'win32').steps;
    expect(win[1]?.detail).toBe(
      'Your team works in its own private space, in Linux. It cannot see your documents or your Windows files.',
    );
    expect(win[4]?.detail).toBe(
      'Windows Hello signs your approvals. Replaces pairing codes and fingerprints.',
    );
    const mac = setupView(null, {}, 'darwin').steps;
    expect(mac[1]).toMatchObject({
      title: 'Create a separate account for your team',
      detail: 'Your team cannot see your documents or your own account.',
    });
    expect(mac[4]?.detail).toBe('Touch ID signs your approvals.');
  });

  it('keeps the drawn sentence under a passing or waiting step and shows the problem under a failing one', () => {
    const v = setupView(
      report(
        { ...rec('free-disk', 'ok'), detail: "212.0 GB free on the drive that holds the runner's data." },
        rec('sandbox', 'ok'),
        rec('server-connection', 'failed'),
      ),
      FIXES,
      'linux',
    );
    const by = (id: string) => v.steps.find((s) => s.step === id);
    expect(by('computer')?.detail).toBe("212.0 GB free on the drive that holds the runner's data.");
    expect(by('private-space')).toMatchObject({
      state: 'ok',
      detail: 'A locked room on this computer for code and tools.',
    });
    expect(by('safety')).toMatchObject({
      state: 'waiting',
      detail: 'One choice now. You can change the details later.',
    });
    expect(by('connected')).toMatchObject({ state: 'failed', detail: 'server-connection says failed' });
  });

  it('an off (optional) line is never a problem: its step is ok, nothing opens, connected stays true', () => {
    const all = report(
      rec('free-disk', 'ok'),
      rec('node', 'ok'),
      rec('sandbox', 'ok'),
      rec('devops-box', 'ok'),
      rec('approval-passkey', 'ok'),
      rec('server-connection', 'ok'),
      rec('claude-cli', 'optional'),
      rec('docker-daemon', 'optional'),
      rec('repos', 'optional'),
      rec('yt-dlp', 'optional', 'install-yt-dlp'),
    );
    const v = setupView(all, FIXES, 'darwin');
    expect(v.steps.every((s) => s.state === 'ok' || s.step === 'safety')).toBe(true);
    expect(v.steps.some((s) => s.open)).toBe(false);
    expect(v.moreOpen).toBe(false);
    expect(v.fixAll).toBe(false);
    expect(v.connected).toBe(true);
    const off = [...v.steps.flatMap((s) => s.checks), ...v.more].find((l) => l.id === 'docker-daemon');
    expect(off).toMatchObject({ state: 'optional', stateLabel: 'off' });
    expect(off?.button).toBeUndefined();
  });

  it('a warning line is shown, but is neither failed nor needs you', () => {
    const v = setupView(report(rec('sealing-key', 'warning'), rec('node', 'ok')), FIXES, 'linux');
    const all = [...v.steps.flatMap((s) => s.checks), ...v.more];
    expect(all.find((l) => l.id === 'sealing-key')).toMatchObject({
      state: 'warning',
      stateLabel: 'warning',
    });
    expect(v.fixAll).toBe(false);
  });

  it('passes the separation step on Linux and macOS, where no check reports it, once the runner answers', () => {
    const all = report(
      rec('free-disk', 'ok'),
      rec('node', 'ok'),
      rec('sandbox', 'ok'),
      rec('devops-box', 'ok'),
      rec('approval-passkey', 'ok'),
      rec('server-connection', 'ok'),
      rec('claude-cli', 'ok'),
    );
    for (const os of ['linux', 'darwin'] as const) {
      const v = setupView(all, FIXES, os);
      expect(v.steps.find((s) => s.step === 'separation')).toMatchObject({
        state: 'ok',
        stateLabel: 'ok',
        detail: 'Your team cannot see your documents or your own account.',
      });
      expect(v.connected).toBe(true);
    }
    // where a check does report it (Windows), that check decides
    const win = setupView(report(rec('virtualization', 'failed'), rec('node', 'ok')), FIXES, 'win32');
    expect(win.steps.find((s) => s.step === 'separation')?.state).toBe('failed');
    expect(win.connected).toBe(false);
  });

  it('shows Fix only on failing or needs-you lines whose fix is available', () => {
    const v = setupView(
      report(
        rec('node', 'ok'),
        rec('sandbox', 'failed', 'userns-bwrap'),
        rec('pdf-renderer', 'needs_you', 'install-pdf-renderer'),
        rec('claude-cli', 'failed', 'sign-in-ai'),
        rec('yt-dlp', 'running', 'install-yt-dlp'),
        rec('git', 'failed'),
      ),
      FIXES,
      'linux',
    );
    const all = [...v.steps.flatMap((s) => s.checks), ...v.more];
    const by = (id: string) => all.find((l) => l.id === id);
    expect(by('sandbox')?.button).toBe('fix');
    expect(by('pdf-renderer')?.button).toBe('fix');
    expect(by('claude-cli')?.button).toBeUndefined();
    expect(by('yt-dlp')?.button).toBeUndefined();
    expect(by('git')?.button).toBeUndefined();
    expect(by('node')?.stateLabel).toBe('ok');
    expect(v.fixAll).toBe(true);
    expect(v.moreOpen).toBe(true);
  });

  it('gives a step its worst member state and opens it', () => {
    const v = setupView(
      report(rec('node', 'ok'), rec('git', 'failed'), rec('server-ca', 'ok')),
      FIXES,
      'darwin',
    );
    const computer = v.steps.find((s) => s.step === 'computer');
    expect(computer).toMatchObject({ state: 'failed', open: true, detail: 'git says failed' });
    expect(v.steps.find((s) => s.step === 'connected')?.state).toBe('ok');
    expect(v.steps.find((s) => s.step === 'safety')?.state).toBe('waiting');
    expect(v.connected).toBe(false);
  });

  it('maps a refused prompt and a failed fix to the drawn failed states', () => {
    const v = setupView(
      report(rec('sandbox', 'failed', 'userns-bwrap'), rec('pdf-renderer', 'failed', 'install-pdf-renderer')),
      FIXES,
      'linux',
      {
        refused: ['userns-bwrap'],
        results: {
          'install-pdf-renderer': { id: 'install-pdf-renderer', ok: false, detail: 'No space left.' },
        },
        inFlight: [],
      },
    );
    const all = [...v.steps.flatMap((s) => s.checks), ...v.more];
    expect(all.find((l) => l.id === 'sandbox')).toMatchObject({
      state: 'failed',
      button: 'try-again-admin',
      callout: {
        title: 'Administrator rights were not given.',
        body: 'Nothing that needed them was changed.',
      },
    });
    expect(all.find((l) => l.id === 'pdf-renderer')).toMatchObject({
      button: 'try-again',
      callout: { title: 'No space left.' },
    });
  });

  it('shows lines with a fix in flight as running', () => {
    const v = setupView(report(rec('sandbox', 'failed', 'userns-bwrap')), FIXES, 'linux', {
      refused: [],
      results: {},
      inFlight: ['userns-bwrap'],
    });
    expect(v.steps.find((s) => s.step === 'private-space')?.state).toBe('running');
  });

  it('is connected when every step is ok and the safety step waits', () => {
    const v = setupView(
      report(
        rec('node', 'ok'),
        rec('virtualization', 'ok'),
        rec('sandbox', 'ok'),
        rec('approval-passkey', 'ok'),
        rec('server-connection', 'ok'),
      ),
      FIXES,
      'linux',
    );
    expect(v.connected).toBe(true);
    expect(connectedWords('darwin', 'Mac').body).toContain('menu bar');
    expect(connectedWords('linux', 'box').title).toBe('box is connected');
  });
});

describe('fix plan: one elevation per Fix or Fix all', () => {
  const checks = [
    rec('sandbox', 'failed', 'userns-bwrap'),
    rec('devops-box', 'failed', 'userns-bwrap'),
    rec('docker-daemon', 'needs_you', 'set-up-docker'),
    rec('virtualization', 'failed', 'install-wsl2'),
    rec('pdf-renderer', 'failed', 'install-pdf-renderer'),
    rec('yt-dlp', 'needs_you', 'install-yt-dlp'),
    rec('claude-cli', 'failed', 'sign-in-ai'),
    rec('node', 'ok', 'install-pdf-renderer'),
  ];

  it('splits Fix all into one admin batch and the runner fixes, dropping manual ones', () => {
    expect(planFixes(checks, FIXES, 'all')).toEqual({
      admin: ['userns-bwrap', 'set-up-docker', 'install-wsl2'],
      runner: ['install-pdf-renderer', 'install-yt-dlp'],
    });
    expect(planFixes(checks, FIXES, 'docker-daemon')).toEqual({ admin: ['set-up-docker'], runner: [] });
    expect(planFixes(checks, FIXES, 'claude-cli')).toEqual({ admin: [], runner: [] });
    expect(canFix(rec('x', 'ok', 'install-yt-dlp'), FIXES)).toBe(false);
  });

  it('runs three admin fixes behind exactly one elevation and the runner fixes apart', async () => {
    const elevateSpy = vi.fn(async () => ({
      ok: true as const,
      stdout: [
        JSON.stringify({ id: 'userns-bwrap', ok: true, detail: 'Done.' }),
        JSON.stringify({ id: 'set-up-docker', ok: false, detail: 'Docker did not start.' }),
        JSON.stringify({ id: 'install-wsl2', ok: true, detail: 'Done.' }),
      ].join('\n'),
    }));
    const runnerFix = vi.fn(async (ids: string[]) => ids.map((id) => ({ id, ok: true, detail: 'Done.' })));
    const out = await runPlan(planFixes(checks, FIXES, 'all'), {
      elevate: elevateSpy,
      adminTool: '/usr/local/lib/guildwise/guildwise-admin',
      runnerFix,
    });
    expect(elevateSpy).toHaveBeenCalledTimes(1);
    expect(elevateSpy).toHaveBeenCalledWith({
      file: '/usr/local/lib/guildwise/guildwise-admin',
      args: ['fix', 'userns-bwrap', 'set-up-docker', 'install-wsl2', '--json'],
    });
    expect(runnerFix).toHaveBeenCalledWith(['install-pdf-renderer', 'install-yt-dlp']);
    expect(out.refused).toEqual([]);
    expect(out.results.find((r) => r.id === 'set-up-docker')).toEqual({
      id: 'set-up-docker',
      ok: false,
      detail: 'Docker did not start.',
    });
  });

  it('a refused prompt runs no admin fix, still runs the runner fixes, and never asks again', async () => {
    const elevateSpy = vi.fn(async () => ({ ok: false as const, reason: 'refused' as const, detail: '' }));
    const runnerFix = vi.fn(async (ids: string[]) => ids.map((id) => ({ id, ok: true, detail: 'Done.' })));
    const out = await runPlan(planFixes(checks, FIXES, 'all'), {
      elevate: elevateSpy,
      adminTool: '/a',
      runnerFix,
    });
    expect(elevateSpy).toHaveBeenCalledTimes(1);
    expect(out.refused).toEqual(['userns-bwrap', 'set-up-docker', 'install-wsl2']);
    expect(out.results.map((r) => r.id)).toEqual(['install-pdf-renderer', 'install-yt-dlp']);
  });

  it('one admin fix ok and one failed with a non-zero exit: each line keeps its own reason', async () => {
    const elevateSpy = vi.fn(async () => ({
      ok: false as const,
      reason: 'failed' as const,
      detail: 'last stderr line',
      stdout: [
        JSON.stringify({
          id: 'userns-bwrap',
          ok: true,
          detail: 'The sandbox may now create its private space.',
        }),
        JSON.stringify({ id: 'set-up-docker', ok: false, detail: 'Docker did not start.' }),
      ].join('\n'),
    }));
    const out = await runPlan(
      { admin: ['userns-bwrap', 'set-up-docker', 'install-wsl2'], runner: [] },
      { elevate: elevateSpy, adminTool: '/a', runnerFix: async () => [] },
    );
    expect(out.results).toEqual([
      { id: 'userns-bwrap', ok: true, detail: 'The sandbox may now create its private space.' },
      { id: 'set-up-docker', ok: false, detail: 'Docker did not start.' },
      // no line of its own: the process's error
      { id: 'install-wsl2', ok: false, detail: 'last stderr line' },
    ]);
  });

  it('reports an admin fix that did not answer as failed', () => {
    expect(
      parseAdminResults('noise\n{"id":"userns-bwrap","ok":true,"detail":"Done."}', [
        'userns-bwrap',
        'set-up-docker',
      ]),
    ).toEqual([
      { id: 'userns-bwrap', ok: true, detail: 'Done.' },
      { id: 'set-up-docker', ok: false, detail: 'The fix did not report back.' },
    ]);
  });
});

describe('elevate', () => {
  const cmd = { file: '/usr/local/lib/guildwise/guildwise-admin', args: ['fix', 'userns-bwrap', '--json'] };

  it('builds one pkexec process on Linux with no shell', () => {
    expect(elevatedCommand('linux', cmd, 'x')).toEqual({ file: 'pkexec', args: [cmd.file, ...cmd.args] });
  });

  it('quotes for do shell script on macOS, quotes and all', () => {
    const c = elevatedCommand('darwin', { file: '/Apps/It\'s "here"/tool', args: ['a b'] }, 'Prompt');
    expect(c.file).toBe('/usr/bin/osascript');
    expect(c.args.at(-2)).toBe(`'/Apps/It'\\''s "here"/tool' 'a b'`);
    expect(c.args.at(-1)).toBe('Prompt');
  });

  it('runs through Start-Process -Verb RunAs on Windows', () => {
    const c = elevatedCommand('win32', { file: 'C:\\Temp\\windows.ps1', args: ["it's"] }, '');
    expect(c.file).toBe('powershell.exe');
    expect(c.args.at(-1)).toContain("-FilePath 'C:\\Temp\\windows.ps1' -ArgumentList 'it''s' -Verb RunAs");
    expect(() => elevatedCommand('linux', { file: 'relative', args: [] }, '')).toThrow();
  });

  it('maps a dismissed or refused prompt to refused and anything else to failed', async () => {
    expect(elevationOutcome('linux', { exitCode: 126, stdout: '', stderr: '' })).toMatchObject({
      reason: 'refused',
    });
    expect(elevationOutcome('linux', { exitCode: 127, stdout: '', stderr: '' })).toMatchObject({
      reason: 'refused',
    });
    expect(
      elevationOutcome('darwin', {
        exitCode: 1,
        stdout: '',
        stderr: 'execution error: User canceled. (-128)',
      }),
    ).toMatchObject({ reason: 'refused' });
    expect(
      elevationOutcome('win32', {
        exitCode: 1,
        stdout: '',
        stderr: 'The operation was canceled by the user.',
      }),
    ).toMatchObject({ reason: 'refused' });
    expect(elevationOutcome('linux', { exitCode: 1, stdout: 'lines', stderr: 'trace\nbroke' })).toEqual({
      ok: false,
      reason: 'failed',
      detail: 'broke',
      stdout: 'lines',
    });
    const spawn = vi.fn(async () => ({ exitCode: 0, stdout: 'out', stderr: '' }));
    expect(await elevate('linux', spawn, cmd, 'p')).toEqual({ ok: true, stdout: 'out' });
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it('Windows: guildwise-admin runs as root inside the runner distribution with no prompt and its output kept', async () => {
    const admin = '/usr/local/lib/guildwise/guildwise-admin';
    const spawn = vi.fn(async () => ({ exitCode: 0, stdout: '{"id":"set-up-docker"}', stderr: '' }));
    expect(
      await privileged('win32', spawn, { file: admin, args: ['service', 'restart'] }, 'p', admin),
    ).toEqual({
      ok: true,
      stdout: '{"id":"set-up-docker"}',
    });
    expect(spawn).toHaveBeenCalledWith({
      file: 'wsl.exe',
      args: ['-d', 'guildwise-runner', '-u', 'root', '--', admin, 'service', 'restart'],
    });
    const failing = vi.fn(async () => ({ exitCode: 1, stdout: 'lines', stderr: 'no unit' }));
    expect(await privileged('win32', failing, { file: admin, args: ['fix'] }, 'p', admin)).toEqual({
      ok: false,
      reason: 'failed',
      detail: 'no unit',
      stdout: 'lines',
    });
    // the Windows installer itself still goes through one UAC prompt
    const ps = vi.fn(async () => ({ exitCode: 0, stdout: '', stderr: '' }));
    await privileged('win32', ps, { file: 'C:\\T\\windows.ps1', args: [] }, 'p', admin);
    expect(ps).toHaveBeenCalledWith(expect.objectContaining({ file: 'powershell.exe' }));
    // Linux and macOS: the system prompt, as before
    const pk = vi.fn(async () => ({ exitCode: 0, stdout: '', stderr: '' }));
    await privileged('linux', pk, { file: admin, args: ['fix'] }, 'p', admin);
    expect(pk).toHaveBeenCalledWith({ file: 'pkexec', args: [admin, 'fix'] });
  });
});

describe('service state', () => {
  it('Windows reads the service inside the runner distribution', () => {
    expect(readCommand('win32', { unit: 'guildwise-runner', label: 'x' })).toEqual({
      file: 'wsl.exe',
      args: [
        '-d',
        'guildwise-runner',
        '-u',
        'root',
        '--',
        'systemctl',
        'show',
        'guildwise-runner',
        '-p',
        'LoadState,ActiveState,SubState,Result,ExecMainStatus',
      ],
    });
  });

  it('reads systemctl show', () => {
    const show = (a: string, sub = 'running', status = '0', result = 'success', load = 'loaded') =>
      `LoadState=${load}\nActiveState=${a}\nSubState=${sub}\nResult=${result}\nExecMainStatus=${status}\n`;
    expect(parseSystemctlShow(show('active'), true)).toEqual({ state: 'running' });
    expect(parseSystemctlShow(show('active'), false)).toEqual({ state: 'connecting' });
    expect(parseSystemctlShow(show('inactive', 'dead'), false)).toEqual({ state: 'stopped' });
    expect(parseSystemctlShow(show('failed', 'failed', '1', 'exit-code'), false)).toEqual({
      state: 'failed',
    });
    expect(parseSystemctlShow(show('inactive', 'dead', '78', 'exit-code'), false)).toEqual({
      state: 'failed',
      startupRefused: true,
    });
    expect(parseSystemctlShow(show('activating', 'auto-restart', '1'), false)).toEqual({ state: 'failed' });
    expect(parseSystemctlShow(show('inactive', 'dead', '0', 'success', 'not-found'), false)).toEqual({
      state: 'not-installed',
    });
    expect(settleConnecting({ state: 'connecting' }, 31_000)).toEqual({ state: 'failed' });
  });

  it('reads launchctl print', () => {
    expect(parseLaunchctlPrint('\tstate = running\n', 0, true)).toEqual({ state: 'running' });
    expect(parseLaunchctlPrint('\tstate = not running\n\tlast exit code = 0\n', 0, false)).toEqual({
      state: 'stopped',
    });
    expect(parseLaunchctlPrint('\tstate = not running\n\tlast exit code = 78\n', 0, false)).toEqual({
      state: 'failed',
      startupRefused: true,
    });
    expect(parseLaunchctlPrint('Could not find service', 113, false)).toEqual({ state: 'not-installed' });
  });
});

describe('tray', () => {
  it('offers Stop while running and Start otherwise; Open and Quit always', () => {
    const running = trayModel({ state: 'running' });
    expect(running.items.map((i) => i.action).filter(Boolean)).toEqual(['open', 'stop', 'quit']);
    expect(running.tooltip).toBe('Guildwise: Guildwise is running');
    for (const state of ['stopped', 'failed'] as const)
      expect(
        trayModel({ state })
          .items.map((i) => i.action)
          .filter(Boolean),
      ).toEqual(['open', 'start', 'quit']);
    const none = trayModel({ state: 'not-installed' });
    expect(none.items.find((i) => i.action === 'start')?.enabled).toBe(false);
    expect(none.items.find((i) => i.action === 'quit')?.enabled).toBe(true);
  });
});
