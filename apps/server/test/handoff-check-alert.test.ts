import type { CheckEvidence } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import {
  brokenCheckAlertBody,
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
    expect(body).toContain('an environment problem on the workstation, not a failing check');
    expect(overloadedAlertTitle('devbox')).toBe('Workstation "devbox" was overloaded during handoff checks');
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
