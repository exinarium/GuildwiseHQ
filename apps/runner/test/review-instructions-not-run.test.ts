import { describe, expect, it } from 'vitest';
import { renderReviewerInstructions } from '../src/review/instructions.ts';

describe('reviewer instructions: criterion status', () => {
  it('names not_run next to met, not_met and unclear, and says when to use it', () => {
    const text = renderReviewerInstructions();
    expect(text).toContain('`status` is `met`, `not_met`, `unclear` or `not_run`');
    expect(text).toContain('no test, run or manual check exercised it');
  });
});
