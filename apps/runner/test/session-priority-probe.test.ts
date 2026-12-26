import { afterEach, describe, expect, it } from 'vitest';
import {
  configureSessionPriority,
  PROBE_NO_ANSWER,
  type ProbeResult,
  probeResultOf,
  resetSessionPriority,
  sessionPriority,
} from '../src/adapters/session-priority.ts';

/**
 * GWP-748: a priority probe that gets no answer (a loaded start) does not switch session priority off for the runner's
 * lifetime: it is tried again before the next session. A real refusal still does, with one warning.
 */

afterEach(() => resetSessionPriority());

const NICE = ['/usr/bin/nice', '-n', '10'];

/** A probe answering from `answers` in turn (the last one repeats), counting its calls. */
function fakeProbe(...answers: ProbeResult[]) {
  let calls = 0;
  return {
    calls: () => calls,
    probe: () => answers[Math.min(calls++, answers.length - 1)],
  };
}

function configure(probe: () => ProbeResult) {
  const warns: string[] = [];
  const pr = configureSessionPriority(
    { nice: 10, autogroup: false },
    {
      log: { warn: (m) => warns.push(m) },
      niceBin: '/usr/bin/nice',
      probe,
      ownNice: () => 0,
      platform: 'darwin',
    },
  );
  return { pr, warns };
}

describe('session priority probe with no answer', () => {
  it('stays undecided at start, probes again at the next session and lowers the sessions after an answer', () => {
    const p = fakeProbe(PROBE_NO_ANSWER, 10);
    const { pr, warns } = configure(p.probe);
    expect(pr.prefix).toEqual([]);
    expect(p.calls()).toBe(1);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toMatch(/no answer/);
    // the next session probes again and uses the answer
    expect(sessionPriority().prefix).toEqual(NICE);
    expect(p.calls()).toBe(2);
    // settled: no more probes
    expect(sessionPriority().prefix).toEqual(NICE);
    expect(p.calls()).toBe(2);
    expect(warns).toHaveLength(1);
  });

  it('repeated no-answers: one probe per session, one warning in all', () => {
    const p = fakeProbe(PROBE_NO_ANSWER);
    const { warns } = configure(p.probe);
    for (let i = 0; i < 5; i++) expect(sessionPriority().prefix).toEqual([]);
    expect(p.calls()).toBe(6);
    expect(warns).toHaveLength(1);
  });

  it('a real refusal turns it off for good: one warning, no more probes', () => {
    const p = fakeProbe(0);
    const { pr, warns } = configure(p.probe);
    expect(pr.prefix).toEqual([]);
    for (let i = 0; i < 3; i++) expect(sessionPriority().prefix).toEqual([]);
    expect(p.calls()).toBe(1);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toMatch(/session priority could not be lowered/);
  });

  it('no answer, then a refusal: off for good, one warning of each kind', () => {
    const p = fakeProbe(PROBE_NO_ANSWER, undefined);
    const { warns } = configure(p.probe);
    expect(sessionPriority().prefix).toEqual([]);
    expect(sessionPriority().prefix).toEqual([]);
    expect(p.calls()).toBe(2);
    expect(warns).toHaveLength(2);
    expect(warns[0]).toMatch(/no answer/);
    expect(warns[1]).toMatch(/session priority could not be lowered/);
  });

  it('nice 0: off without a probe or a warning', () => {
    const p = fakeProbe(PROBE_NO_ANSWER);
    const warns: string[] = [];
    configureSessionPriority(
      { nice: 0, autogroup: false },
      { log: { warn: (m) => warns.push(m) }, probe: p.probe, platform: 'darwin' },
    );
    expect(sessionPriority().prefix).toEqual([]);
    expect(p.calls()).toBe(0);
    expect(warns).toEqual([]);
  });
});

describe('probeResultOf', () => {
  it('a timeout, a kill or a resource shortage is no answer', () => {
    expect(probeResultOf({ error: { code: 'ETIMEDOUT' }, signal: 'SIGTERM', status: null })).toBe(
      PROBE_NO_ANSWER,
    );
    expect(probeResultOf({ signal: 'SIGKILL', status: null })).toBe(PROBE_NO_ANSWER);
    for (const code of ['EAGAIN', 'EMFILE', 'ENFILE', 'ENOMEM'])
      expect(probeResultOf({ error: { code }, status: null })).toBe(PROBE_NO_ANSWER);
  });

  it('a missing or forbidden program, a non-zero exit or no number is a refusal', () => {
    expect(probeResultOf({ error: { code: 'ENOENT' }, status: null })).toBeUndefined();
    expect(probeResultOf({ error: { code: 'EACCES' }, status: null })).toBeUndefined();
    expect(probeResultOf({ status: 1, stdout: '10' })).toBeUndefined();
    expect(probeResultOf({ status: 0, stdout: 'nice: cannot set niceness' })).toBeUndefined();
  });

  it('a printed value is the answer', () => {
    expect(probeResultOf({ status: 0, stdout: '10\n' })).toBe(10);
    expect(probeResultOf({ status: 0, stdout: '0' })).toBe(0);
  });
});
