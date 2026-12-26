import type { WinFacts } from '@aom/shared';

/**
 * Windows setup in the app: one prompt, one restart, resume after sign-in (2.0 A5). A pure state machine: it gets the
 * facts of the hidden preflight, the person's actions and the elevated helper's result, and says what to show and what
 * to do next. There is no edge to a second elevation or a second restart: a resume where WSL2 still cannot run fails.
 */

export type WinPhase =
  | 'checking'
  | 'older-runner'
  | 'virtualization-off'
  | 'no-admin'
  | 'asking'
  | 'turning-on'
  | 'restart-needed'
  | 'building'
  | 'refused'
  | 'failed'
  | 'cancelled'
  | 'other-way'
  | 'done';

export interface WinSetupState {
  phase: WinPhase;
  facts: WinFacts | null;
  /** How often this setup asked Windows for administrator rights (at most once). */
  elevations: number;
  /** How often this setup asked for a restart (at most once). */
  restartsRequested: number;
  /** "I switched it on, check again" was chosen once: a second maybe-off reading carries on (§3.3). */
  virtCheckAgain: boolean;
  /** When Windows last started, at the time the restart was asked for. */
  bootTimeAtRestart: string | null;
  /** Why it failed (plain words). */
  detail: string | null;
}

export type WinAction =
  | { type: 'facts'; facts: WinFacts }
  | { type: 'retry-admin' }
  | { type: 'check-again' }
  | { type: 'elevated'; outcome: WinAdminOutcome }
  | { type: 'built' }
  | { type: 'build-failed'; detail: string }
  | { type: 'other-way' }
  | { type: 'cancel' };

/** What `Guildwise.exe --admin fix` ended with (exit codes 0, 3010, 20, 21, 64), or the person said No. */
export type WinAdminOutcome = 'done' | 'restart' | 'refused' | 'failed';

/** What the app does after a transition. */
export type WinEffect =
  | 'run-preflight'
  | 'elevate'
  | 'arm-resume'
  | 'disarm-resume'
  | 'run-continue'
  | 'report-virtualization-off'
  | 'report-no-admin'
  | 'report-restart'
  | 'link';

export function initialWinState(): WinSetupState {
  return {
    phase: 'checking',
    facts: null,
    elevations: 0,
    restartsRequested: 0,
    virtCheckAgain: false,
    bootTimeAtRestart: null,
    detail: null,
  };
}

/** WSL2 can run without the elevated step: both features on and the WSL package there. */
export function needsElevation(f: WinFacts): boolean {
  const on = (n: string) => f.features[n] === 'Enabled';
  return !(on('VirtualMachinePlatform') && on('Microsoft-Windows-Subsystem-Linux') && f.wslPackage !== '');
}

/** Has Windows started again since the restart was asked for? */
export function restartedSince(then: string | null, now: string): boolean {
  if (!then || !now) return true;
  const a = Date.parse(then);
  const b = Date.parse(now);
  if (Number.isNaN(a) || Number.isNaN(b)) return true;
  return Math.abs(b - a) > 60_000;
}

/** The phases in which the resume entry is armed; every other phase has it removed. */
export const ARMED_PHASES: ReadonlySet<WinPhase> = new Set(['restart-needed', 'virtualization-off']);

function decide(s: WinSetupState, f: WinFacts): [WinSetupState, WinEffect[]] {
  const base = { ...s, facts: f, detail: null };
  if (f.olderRunner) return [{ ...base, phase: 'older-runner' }, ['disarm-resume']];
  if (f.virtualization === 'off' || (f.virtualization === 'maybe-off' && !s.virtCheckAgain))
    return [{ ...base, phase: 'virtualization-off' }, ['arm-resume', 'report-virtualization-off']];
  if (!needsElevation(f)) {
    // back after the one restart, or WSL was already here: build, never ask again
    return [{ ...base, phase: 'building' }, ['disarm-resume', 'run-continue']];
  }
  if (s.restartsRequested > 0 || s.elevations > 0) {
    // the one prompt and the one restart are spent and WSL2 still cannot run
    return [
      { ...base, phase: 'failed', detail: 'Windows did not finish turning on the Linux feature.' },
      ['disarm-resume'],
    ];
  }
  if (!f.canElevate) return [{ ...base, phase: 'no-admin' }, ['disarm-resume', 'report-no-admin']];
  return [{ ...base, phase: 'asking', elevations: 1 }, ['elevate']];
}

export function winTransition(s: WinSetupState, a: WinAction): [WinSetupState, WinEffect[]] {
  switch (a.type) {
    case 'facts':
      if (s.phase !== 'checking') return [s, []];
      return decide(s, a.facts);
    case 'check-again':
      if (s.phase !== 'virtualization-off') return [s, []];
      return [{ ...s, phase: 'checking', virtCheckAgain: true }, ['run-preflight']];
    case 'retry-admin':
      // "Try again as administrator" (fr-10, or after No): the one prompt, if it was not used yet
      if ((s.phase !== 'no-admin' && s.phase !== 'refused') || s.elevations > 1) return [s, []];
      return [
        { ...s, phase: 'asking', elevations: s.elevations + (s.phase === 'refused' ? 0 : 1) },
        ['elevate'],
      ];
    case 'elevated':
      if (s.phase !== 'asking') return [s, []];
      if (a.outcome === 'refused') return [{ ...s, phase: 'refused' }, ['disarm-resume']];
      if (a.outcome === 'failed')
        return [
          { ...s, phase: 'failed', detail: 'Windows did not finish turning on the Linux feature.' },
          ['disarm-resume'],
        ];
      if (a.outcome === 'restart')
        return [
          {
            ...s,
            phase: 'restart-needed',
            restartsRequested: s.restartsRequested + 1,
            bootTimeAtRestart: s.facts?.bootTime ?? null,
          },
          ['arm-resume', 'report-restart'],
        ];
      return [{ ...s, phase: 'building' }, ['disarm-resume', 'run-continue']];
    case 'built':
      if (s.phase !== 'building') return [s, []];
      return [{ ...s, phase: 'done' }, ['disarm-resume', 'link']];
    case 'build-failed':
      if (s.phase !== 'building') return [s, []];
      return [{ ...s, phase: 'failed', detail: a.detail }, ['disarm-resume']];
    case 'other-way':
      if (s.phase !== 'virtualization-off' && s.phase !== 'no-admin') return [s, []];
      return [{ ...s, phase: 'other-way' }, ['disarm-resume']];
    case 'cancel':
      if (s.phase === 'done') return [s, []];
      return [{ ...s, phase: 'cancelled' }, ['disarm-resume']];
  }
}

/**
 * Back after sign-in (`--resume-setup`): the saved state, checked again. A restart that was asked for but did not happen
 * (Later, then the app reopened) is not counted as spent.
 */
export function resumeWinState(saved: WinSetupState, bootTimeNow: string): WinSetupState {
  const restarted = restartedSince(saved.bootTimeAtRestart, bootTimeNow);
  return {
    ...saved,
    phase: 'checking',
    detail: null,
    restartsRequested: restarted ? saved.restartsRequested : Math.max(0, saved.restartsRequested - 1),
  };
}

/** Line states of the six setup lines this flow draws over (line 1 computer, line 2 separation, line 3 private space). */
export type LineState = 'ok' | 'running' | 'waiting' | 'needs_you' | 'failed';

export function winLines(phase: WinPhase): { computer: LineState; separation: LineState; space: LineState } {
  switch (phase) {
    case 'checking':
      return { computer: 'running', separation: 'waiting', space: 'waiting' };
    case 'older-runner':
    case 'no-admin':
      return { computer: 'failed', separation: 'waiting', space: 'waiting' };
    case 'virtualization-off':
    case 'refused':
      return { computer: 'ok', separation: 'failed', space: 'waiting' };
    case 'asking':
    case 'turning-on':
      return { computer: 'ok', separation: 'running', space: 'waiting' };
    case 'restart-needed':
      return { computer: 'ok', separation: 'needs_you', space: 'waiting' };
    case 'building':
      return { computer: 'ok', separation: 'ok', space: 'running' };
    case 'failed':
      return { computer: 'ok', separation: 'failed', space: 'waiting' };
    case 'done':
      return { computer: 'ok', separation: 'ok', space: 'ok' };
    case 'cancelled':
    case 'other-way':
      return { computer: 'ok', separation: 'waiting', space: 'waiting' };
  }
}
