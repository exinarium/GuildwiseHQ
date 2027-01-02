import type { CheckEvidence } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import {
  brokenCheckAlertBody,
  outputExcerpt,
  overloadedAlertBody,
  overloadedAlertTitle,
  passedAfterOverloadNote,
} from '../src/commands/handoff-checks.ts';

describe('brokenCheckAlertBody', () => {
  it('names the timeout, both limits and the time-limit field of a check', () => {
    const body = brokenCheckAlertBody(
      {
        name: 'typecheck',
        kind: 'check',
        status: 'timeout',
        summary: 'timed out after 5 minutes, retried with 10 minutes, timed out again',
      },
      'devbox',
      'GWP-1',
    );
    expect(body).toContain('"typecheck" timed out on devbox');
    expect(body).toContain('timed out after 5 minutes, retried with 10 minutes, timed out again');
    expect(body).toContain('Tests and settings > Checks');
    expect(body).toContain('Longest run (minutes)');
    expect(body).toContain('GWP-1');
  });

  it("names a unit suite's handoff limit field", () => {
    const body = brokenCheckAlertBody(
      { name: 'unit', kind: 'unit', status: 'timeout', summary: 'timed out after 5 minutes' },
      'devbox',
      'GWP-1',
    );
    expect(body).toContain('Longest handoff run (minutes)');
  });

  it('keeps the tool-or-command text for an error', () => {
    const body = brokenCheckAlertBody(
      { name: 'lint', kind: 'check', status: 'error', summary: 'missing tool: spawn x ENOENT' },
      'devbox',
      'GWP-1',
    );
    expect(body).toContain('"lint" cannot run on devbox: missing tool: spawn x ENOENT.');
    expect(body).toContain('Fix the tool or the command');
    expect(body).not.toContain('Longest run');
  });
});

describe('GWP-879: the first lines of the check output in the alert', () => {
  const error = {
    name: 'typecheck 2',
    kind: 'check' as const,
    status: 'error' as const,
    summary: 'failed (exit 1) without naming a file',
  };
  const plain = brokenCheckAlertBody(error, 'devbox', 'GWP-793');

  it('shows the first lines (head), ANSI codes removed', () => {
    const body = brokenCheckAlertBody(
      {
        ...error,
        head: [
          '\u001b[31mcheck-core-install: a package install was made inside core/\u001b[0m',
          'core/node_modules',
        ],
        tail: ['ELIFECYCLE Command failed with exit code 1.'],
      },
      'devbox',
      'GWP-793',
    );
    expect(body.startsWith(plain)).toBe(true);
    expect(body).toContain(
      '\nFirst lines of its output:\n  check-core-install: a package install was made inside core/\n  core/node_modules',
    );
    expect(body).not.toContain('\u001b');
    // head holds the first lines: the tail is not repeated in the alert
    expect(body).not.toContain('ELIFECYCLE');
  });

  it('uses the tail when there is no head (then the tail is the whole output)', () => {
    const body = brokenCheckAlertBody(
      { ...error, tail: ['first reason', 'second line'] },
      'devbox',
      'GWP-793',
    );
    expect(body).toBe(`${plain}\nFirst lines of its output:\n  first reason\n  second line`);
  });

  it('is bounded: at most 10 lines and 1500 characters', () => {
    const tail = Array.from({ length: 20 }, (_, i) => `${i}`.padEnd(300, 'x'));
    const excerpt = outputExcerpt({ tail });
    expect(excerpt.split('\n').length).toBeLessThanOrEqual(10);
    expect(excerpt.length).toBeLessThanOrEqual(1500);
    expect(excerpt.endsWith('[cut]')).toBe(true);
    expect(outputExcerpt({ tail: tail.slice(0, 12).map((l) => l.slice(0, 20)) }).split('\n')).toHaveLength(
      10,
    );
  });

  it('removes control characters and blank lines', () => {
    expect(outputExcerpt({ tail: ['a\u0007b\u0000c', '   ', '\u001b]0;title\u0007d'] })).toBe('  abc\n  d');
  });

  it('without output the body is exactly as before', () => {
    expect(brokenCheckAlertBody({ ...error, tail: [] }, 'devbox', 'GWP-793')).toBe(plain);
    expect(brokenCheckAlertBody({ ...error, tail: ['  ', '\u001b[0m'] }, 'devbox', 'GWP-793')).toBe(plain);
    expect(plain).toBe(
      '"typecheck 2" cannot run on devbox: failed (exit 1) without naming a file. It refused handoffs twice in a row (last on GWP-793): every card that hands off stays put until it runs. Fix the tool or the command, or unconfirm the check (Environments > Test copies > Tests and settings).',
    );
  });

  it('a timeout gets the excerpt after its own text', () => {
    const timeout = {
      name: 'typecheck',
      kind: 'check' as const,
      status: 'timeout' as const,
      summary: 'timed out',
    };
    const before = brokenCheckAlertBody(timeout, 'devbox', 'GWP-1');
    const body = brokenCheckAlertBody({ ...timeout, head: ['still compiling'] }, 'devbox', 'GWP-1');
    expect(body).toBe(`${before}\nFirst lines of its output:\n  still compiling`);
  });
});

describe('GWP-744: the machine load in the alerts and the card note', () => {
  const load = {
    at: '2026-12-26T08:00:00.000Z',
    load1: 112,
    load5: 98,
    load15: 60,
    cores: 16,
    threshold: 24,
    overloaded: true,
    busiest: [
      { label: 'GWP-739 tester', cardRef: 'GWP-739', role: 'tester', cpuPct: 85, procs: 112 },
      { label: 'other', cpuPct: 3, procs: 1 },
    ],
  };
  const row = (over: Partial<CheckEvidence>): CheckEvidence => ({
    name: 'typecheck',
    command: 'pnpm typecheck',
    cwd: '.',
    kind: 'check',
    status: 'timeout',
    exitCode: null,
    durationMs: 1,
    summary: 'timed out after 10 minutes',
    introduced: [],
    elsewhere: [],
    elsewhereCount: 0,
    ...over,
  });

  it('a broken-check timeout body gets the load line; an old row without load reads as before', () => {
    const body = brokenCheckAlertBody(
      row({ load: { first: { ...load, overloaded: false } } }),
      'devbox',
      'GWP-1',
    );
    expect(body).toContain(
      'Machine load at the timeout: load 112 on 16 cores (5 min: 98). Busiest shifts: GWP-739 tester (85%, 112 processes), other (3%).',
    );
    expect(brokenCheckAlertBody(row({}), 'devbox', 'GWP-1')).not.toContain('Machine load');
  });

  it('the overloaded notice names the load, the busiest shifts, the retry and the environment problem', () => {
    const body = overloadedAlertBody(
      row({
        load: { first: load, retry: load, waitedMs: 180_000 },
        timeoutRetry: { firstLimitMin: 5, retryLimitMin: 10, firstDurationMs: 1 },
      }),
      'GWP-734',
    );
    expect(body).toContain(
      'The machine was overloaded: load 112 on 16 cores (5 min: 98). Busiest shifts: GWP-739 tester (85%, 112 processes)',
    );
    expect(body).toContain('The handoff of GWP-734 was refused because "typecheck" timed out.');
    expect(body).toContain(
      'It was retried once after waiting 3 minutes for the load to drop and timed out again.',
    );
    expect(body).toContain('an environment problem on the computer, not a failing check');
    expect(overloadedAlertTitle('devbox')).toBe('Computer "devbox" was overloaded during handoff checks');
  });

  it('an accepted handoff whose check passed on its retry after an overloaded timeout gets a card note', () => {
    const note = passedAfterOverloadNote([
      row({ status: 'passed', load: { first: load } }),
      row({ status: 'passed' }),
    ]);
    expect(note).toBe(
      'The handoff check "typecheck" timed out at first because the machine was overloaded: load 112 on 16 cores (5 min: 98). Busiest shifts: GWP-739 tester (85%, 112 processes), other (3%). It passed when run once more after the load dropped.',
    );
    expect(passedAfterOverloadNote([row({ status: 'passed' })])).toBeNull();
    expect(passedAfterOverloadNote([row({ load: { first: load } })])).toBeNull();
  });
});
