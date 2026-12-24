import { renderAssessment } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { criterionStatus } from '../src/review/run.ts';

describe('criterionStatus: "never ran" is told apart from "failed"', () => {
  it('maps met', () => {
    expect(criterionStatus('met')).toEqual({ status: 'met', neverRan: false });
    expect(criterionStatus(' MET ')).toEqual({ status: 'met', neverRan: false });
  });

  it('maps a check that ran and failed to not_met', () => {
    for (const v of ['not met', 'not_met', 'Not-Met', 'unmet', 'failed', 'fails'])
      expect(criterionStatus(v)).toEqual({ status: 'not_met', neverRan: false });
  });

  it('maps a check that never ran to unclear with neverRan', () => {
    for (const v of [
      'never ran',
      'not run',
      'not tested',
      'untested',
      'skipped',
      "didn't run",
      'could not run',
    ])
      expect(criterionStatus(v)).toEqual({ status: 'unclear', neverRan: true });
  });

  it('maps anything else to unclear without neverRan', () => {
    for (const v of ['unclear', 'maybe', '', undefined, 3])
      expect(criterionStatus(v)).toEqual({ status: 'unclear', neverRan: false });
  });

  it('the posted review says "Unclear (never ran)"', () => {
    const text = renderAssessment({
      goal: 'criteria',
      workItem: 'card',
      criteria: [
        { id: 'C1', text: 'Works on a phone', status: 'unclear', evidence: 'no device', neverRan: true },
        { id: 'C2', text: 'Saves', status: 'not_met', evidence: 'test fails' },
      ],
      files: [],
      leaner: null,
      tests: [],
    });
    expect(text).toContain('- Unclear (never ran): C1 Works on a phone');
    expect(text).toContain('- Not met: C2 Saves');
  });
});
