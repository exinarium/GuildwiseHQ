import { describe, expect, it } from 'vitest';
import {
  CHECKS_POLICY,
  type CheckEvidence,
  checkEvidenceProblem,
  checkStatusLabel,
  unfinishedAcceptedNote,
  unfinishedOnly,
  unfinishedRefusalText,
} from '../src/index.ts';

const ev = (over: Partial<CheckEvidence>): CheckEvidence => ({
  name: 'unit apps/server',
  command: 'x',
  cwd: '.',
  kind: 'unit',
  status: 'passed',
  exitCode: null,
  durationMs: 0,
  summary: '',
  introduced: [],
  elsewhere: [],
  elsewhereCount: 0,
  ...over,
});
const timed = ev({ status: 'timeout', unfinished: 'timed_out' });
const notRun = ev({ name: 'unit apps/web', status: 'timeout', unfinished: 'not_run' });

describe('unfinished check results', () => {
  it('unfinishedOnly: every blocking result is an unfinished unit run, policy 2 only', () => {
    expect(unfinishedOnly([ev({}), timed, notRun], CHECKS_POLICY)).toEqual([timed, notRun]);
    expect(unfinishedOnly([timed, ev({ status: 'failed' })], CHECKS_POLICY)).toBeNull();
    expect(unfinishedOnly([timed, ev({ kind: 'check', status: 'timeout' })], CHECKS_POLICY)).toBeNull();
    expect(unfinishedOnly([timed, ev({ status: 'error' })], CHECKS_POLICY)).toBeNull();
    expect(unfinishedOnly([ev({})], CHECKS_POLICY)).toBeNull();
    expect(unfinishedOnly([timed], undefined)).toBeNull();
  });
  it('checkEvidenceProblem refuses them unless allowed, and never allows a failure', () => {
    expect(checkEvidenceProblem([timed], CHECKS_POLICY)).toContain('did not finish (no failures)');
    expect(checkEvidenceProblem([timed, notRun], CHECKS_POLICY, { allowUnfinished: true })).toBeNull();
    expect(
      checkEvidenceProblem([timed, ev({ status: 'failed' })], CHECKS_POLICY, { allowUnfinished: true }),
    ).toContain('fails');
  });
  it('the refusal, the note and the labels', () => {
    expect(unfinishedRefusalText([timed, notRun])).toContain('unit apps/server timed out, apps/web not run');
    expect(unfinishedAcceptedNote([timed, notRun])).toBe(
      'Handoff checks not finished (no failures): unit apps/server timed out, apps/web not run; the full suites run in Test.',
    );
    expect(checkStatusLabel('timeout', 'timed_out')).toBe('not finished, no failures');
    expect(checkStatusLabel('timeout', 'not_run')).toBe('not run: deadline reached');
    expect(checkStatusLabel('timeout')).toBe('timed out');
  });
});
