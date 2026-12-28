import type { InstallerStatus, InstallerStep } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { humanLimit, installerView, nowLine } from '../lib/installer-progress.ts';

const ID = '0192f3a0-0000-7000-8000-000000000901';
let clock = 0;
/** One report, a second after the one before. */
const r = (
  step: string,
  status: InstallerStep['status'],
  detail = '',
  extra: Partial<InstallerStep> = {},
) => ({
  step,
  status,
  detail,
  at: new Date(Date.UTC(2026, 9, 7, 8, 30, clock++)).toISOString(),
  ...extra,
});
const at = (s: number) => new Date(Date.UTC(2026, 9, 7, 8, 30, s)).toISOString();

const statusOf = (steps: InstallerStep[], over: Partial<InstallerStatus> = {}): InstallerStatus => ({
  id: ID,
  os: 'linux',
  state: 'running',
  result: null,
  expiresAt: '2026-10-07T09:00:00.000Z',
  workstationId: null,
  workstationName: null,
  steps,
  doctor: [],
  ...over,
});

const states = (v: ReturnType<typeof installerView>) => v.rows.map((x) => [x.name, x.state]);
const busyCount = (v: ReturnType<typeof installerView>) =>
  v.rows.filter((x) => x.state === 'busy' || x.state === 'waiting').length;

describe('installerView', () => {
  it('no status: nothing to show', () => {
    expect(installerView(undefined)).toEqual({ rows: [], current: null, checks: 'pending' });
  });

  it('follows the installer order; earlier open steps are done, the last started one is current', () => {
    clock = 0;
    const v = installerView(
      statusOf([
        r('installer', 'start', 'linux'),
        r('Pairing with Guildwise HQ', 'start'),
        r('Paired', 'ok', 'Desk'),
        r('Choosing your code folder', 'start'),
        r('Code folders', 'ok'),
        r('Setting local permissions', 'start'),
        r("Installing GitHub's sign-in tool", 'start'),
        r('Installing the PDF renderer', 'start'),
        r('Sign in to your AI', 'start'),
        r('Sign in to your AI', 'ok'),
        r('Connect your code', 'start'),
      ]),
    );
    expect(states(v)).toEqual([
      ['Pairing with Guildwise HQ', 'done'],
      ['Choosing your code folder', 'done'],
      ['Setting local permissions', 'done'],
      ["Installing GitHub's sign-in tool", 'done'],
      ['Installing the PDF renderer', 'done'],
      ['Sign in to your AI', 'done'],
      ['Connect your code', 'busy'],
    ]);
    expect(v.current?.name).toBe('Connect your code');
    expect(v.checks).toBe('pending');
  });

  it('sub-reports and meta reports make no rows', () => {
    clock = 0;
    const v = installerView(
      statusOf([
        r('installer', 'start', 'linux'),
        r('Pairing', 'info', 'trying'),
        r('Paired', 'ok'),
        r('Connected', 'ok'),
        r('Docker', 'ok', 'host'),
        r('linux-feature', 'needs_you'),
        r('summary', 'done', 'success'),
      ]),
    );
    expect(v.rows).toEqual([]);
    expect(v.current).toBeNull();
  });

  it('Docker off makes its own Off row with no start, and the open step stays current', () => {
    clock = 0;
    const v = installerView(
      statusOf([r('Setting local permissions', 'start'), r('Docker', 'off', '--docker none')]),
    );
    expect(states(v)).toEqual([
      ['Setting local permissions', 'busy'],
      ['Docker', 'off'],
    ]);
    expect(v.rows[1]?.detail).toBe('--docker none');
    expect(v.current?.name).toBe('Setting local permissions');
  });

  it('a wait reads waiting and carries its limit; needs_you reads waiting too', () => {
    clock = 0;
    const v = installerView(
      statusOf([
        r('Connect your code', 'start'),
        r('Connect your code', 'waiting', "GitHub's sign-in code", { limitSeconds: 30 }),
      ]),
    );
    expect(v.current).toMatchObject({ name: 'Connect your code', state: 'waiting', limitSeconds: 30 });

    const n = installerView(statusOf([r('Turning on Linux', 'start'), r('Turning on Linux', 'needs_you')]));
    expect(n.current?.state).toBe('waiting');
    expect(n.current?.limitSeconds).toBeUndefined();
  });

  it('a wait followed by any later report, or a later check line, reads busy (a good end is not reported)', () => {
    clock = 0;
    const steps = [
      r('Starting the runner and checking everything', 'start'),
      r('Starting the runner and checking everything', 'waiting', 'the runner to connect', {
        limitSeconds: 120,
      }),
    ];
    expect(installerView(statusOf(steps)).current?.state).toBe('waiting');
    expect(installerView(statusOf([...steps, r('Connected', 'ok')])).current?.state).toBe('busy');
    const doctor = [{ step: 'node', status: 'ok' as const, detail: 'v22', at: at(50) }];
    const v = installerView(statusOf(steps, { state: 'checking', doctor }));
    expect(v.current?.state).toBe('busy');
    expect(v.current?.limitSeconds).toBeUndefined();
  });

  it('skipped, off, fail and warn map straight across; the next started step is current', () => {
    clock = 0;
    const v = installerView(
      statusOf([
        r('Checking Docker', 'start'),
        r('Checking Docker', 'off', '--docker none'),
        r('Installing the PDF renderer', 'start'),
        r('Installing the PDF renderer', 'warn', 'no fonts'),
        r('Preparing a thing', 'start'),
        r('Preparing a thing', 'fail', 'broke'),
        r('Connect your code', 'start'),
        r('Connect your code', 'waiting', "GitHub's sign-in code"),
        r('Connect your code', 'skipped', 'GitHub did not answer'),
        r('Starting the runner and checking everything', 'start'),
      ]),
    );
    expect(states(v)).toEqual([
      ['Checking Docker', 'off'],
      ['Installing the PDF renderer', 'warn'],
      ['Preparing a thing', 'failed'],
      ['Connect your code', 'skipped'],
      ['Starting the runner and checking everything', 'busy'],
    ]);
    expect(v.current?.name).toBe('Starting the runner and checking everything');
  });

  it('a skipped step with nothing after it leaves the earlier open step current, never a later one', () => {
    clock = 0;
    const v = installerView(
      statusOf([r('Setting local permissions', 'start'), r('Preparing your projects', 'skipped')]),
    );
    expect(v.current?.name).toBe('Setting local permissions');
    expect(busyCount(v)).toBe(1);
  });

  it('a finished or expired run has no current row', () => {
    clock = 0;
    const steps = [r('Connect your code', 'start'), r('summary', 'done', 'success')];
    for (const state of ['done', 'expired'] as const) {
      const v = installerView(statusOf(steps, { state, result: state === 'done' ? 'success' : null }));
      expect(v.current).toBeNull();
      expect(states(v)).toEqual([['Connect your code', 'done']]);
    }
  });

  it('a re-run starts a fresh list; the Linux run inside WSL does not cut the Windows steps', () => {
    clock = 0;
    const again = installerView(
      statusOf([
        r('installer', 'start', 'linux'),
        r('Old step', 'start'),
        r('installer', 'start', 'linux'),
        r('New step', 'start'),
      ]),
    );
    expect(states(again)).toEqual([['New step', 'busy']]);

    const wsl = installerView(
      statusOf(
        [
          r('installer', 'start', 'windows'),
          r('Turning on WSL', 'start'),
          r('installer', 'start', 'linux'),
          r('Installing the baseline', 'start'),
        ],
        { os: 'windows' },
      ),
    );
    expect(states(wsl)).toEqual([
      ['Turning on WSL', 'done'],
      ['Installing the baseline', 'busy'],
    ]);
  });

  it('an older installer (start/ok only) shows nothing busy that it did not report', () => {
    clock = 0;
    const paired = installerView(statusOf([], { state: 'paired', workstationId: ID }));
    expect(paired).toEqual({ rows: [], current: null, checks: 'pending' });
    const old = installerView(
      statusOf(
        [r('Pairing with Guildwise HQ', 'start'), r('Paired', 'ok'), r('Pairing with Guildwise HQ', 'ok')],
        {
          state: 'paired',
        },
      ),
    );
    expect(states(old)).toEqual([['Pairing with Guildwise HQ', 'done']]);
    expect(old.current).toBeNull();
    expect(old.checks).toBe('pending');
  });

  it('the Health checks milestone: pending after pairing, current with check lines, done after them or on success', () => {
    clock = 0;
    const steps = [
      r('Pairing with Guildwise HQ', 'start'),
      r('Paired', 'ok'),
      r('Starting the runner and checking everything', 'start'),
    ];
    expect(installerView(statusOf(steps, { state: 'paired' })).checks).toBe('pending');
    const doctor = [{ step: 'node', status: 'ok' as const, detail: 'v22', at: at(40) }];
    expect(installerView(statusOf(steps, { state: 'checking', doctor })).checks).toBe('current');
    const checks = [{ id: 'node', title: 'Node', detail: '', state: 'ok' as const, at: at(40) }];
    expect(installerView(statusOf(steps, { state: 'checking', checks })).checks).toBe('current');
    const later = [
      ...steps,
      { step: 'Preparing your projects', status: 'start' as const, detail: '', at: at(45) },
    ];
    const moved = installerView(statusOf(later, { state: 'checking', doctor }));
    expect(moved.checks).toBe('done');
    expect(moved.current?.name).toBe('Preparing your projects');
    expect(installerView(statusOf(steps, { state: 'done', result: 'success' })).checks).toBe('done');
    expect(installerView(statusOf(steps, { state: 'done', result: 'failed', doctor })).checks).toBe(
      'pending',
    );
  });
});

describe('the Now line', () => {
  const row = {
    name: 'Connect your code',
    detail: "GitHub's sign-in code, then your approval in a browser",
    at: at(1),
  };

  it('waiting: names the step in plain words, what it waits for and the limit, never a key', () => {
    const plain = nowLine({ ...row, state: 'waiting' });
    expect(plain.headline).toBe('Your terminal is waiting for you: connect your code');
    expect(plain.detail).toBe("Waiting for GitHub's sign-in code, then your approval in a browser.");
    const limited = nowLine({ ...row, state: 'waiting', limitSeconds: 30 });
    expect(limited.detail).toBe(
      "Waiting for GitHub's sign-in code, then your approval in a browser (at most 30 seconds).",
    );
    expect(`${limited.headline} ${limited.detail}`).not.toMatch(/press|key|skip|\bS\b/);
    expect(nowLine({ ...row, detail: '', state: 'waiting' }).detail).toBeNull();
  });

  it('busy: says what the computer is doing now', () => {
    expect(nowLine({ ...row, state: 'busy' })).toEqual({
      headline: 'Now on your computer: Connect your code',
      detail: null,
    });
  });

  it('words limits like the terminal', () => {
    expect(humanLimit(30)).toBe('30 seconds');
    expect(humanLimit(1)).toBe('1 second');
    expect(humanLimit(60)).toBe('1 minute');
    expect(humanLimit(180)).toBe('3 minutes');
    expect(humanLimit(90)).toBe('90 seconds');
  });
});
