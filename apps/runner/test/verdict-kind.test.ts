import { describe, expect, it } from 'vitest';
import { reportVerdictKind, verdictHeadPath } from '../src/shifts/verdict-kind.ts';

const outcome = (id: string, verdict?: 'review' | 'test' | null) => ({
  id,
  label: id,
  kind: 'success' as const,
  data: 'none',
  ...(verdict !== undefined ? { verdict } : {}),
});

describe('reportVerdictKind: the server names the verdict, an older server falls back to the stage', () => {
  it("the server's word wins, whatever the stage", () => {
    expect(reportVerdictKind({ stage: 'qa', outcomes: [outcome('ok', 'test')] }, 'ok')).toBe('test');
    expect(reportVerdictKind({ stage: 'security', outcomes: [outcome('ok', 'review')] }, 'ok')).toBe(
      'review',
    );
  });

  it('null means not a verdict, even on a review or test stage', () => {
    expect(
      reportVerdictKind({ stage: 'review', outcomes: [outcome('approve', null)] }, 'approve'),
    ).toBeNull();
    expect(reportVerdictKind({ stage: 'test', outcomes: [outcome('pass', null)] }, 'pass')).toBeNull();
    expect(reportVerdictKind({ stage: 'build', outcomes: [outcome('handoff', null)] }, 'handoff')).toBeNull();
  });

  it('absent (an older server) or an outcome not in the brief: the stage id decides', () => {
    for (const stage of ['pre_review', 'review', 'merge_review'])
      expect(reportVerdictKind({ stage, outcomes: [outcome('approve')] }, 'approve')).toBe('review');
    expect(reportVerdictKind({ stage: 'test', outcomes: [outcome('pass')] }, 'pass')).toBe('test');
    expect(reportVerdictKind({ stage: 'test', outcomes: [] }, 'pass')).toBe('test');
    for (const stage of ['build', 'planning', 'investigate', 'finalize', 'custom'])
      expect(reportVerdictKind({ stage, outcomes: [outcome('handoff')] }, 'handoff')).toBeNull();
  });
});

describe('verdictHeadPath: who measures the head', () => {
  it('a test verdict of a role that may commit measures its own commits; every other verdict is the start commit', () => {
    expect(verdictHeadPath('test', true)).toBe('tester');
    expect(verdictHeadPath('test', false)).toBe('reviewer');
    expect(verdictHeadPath('review', true)).toBe('reviewer');
    expect(verdictHeadPath('review', false)).toBe('reviewer');
  });
});
