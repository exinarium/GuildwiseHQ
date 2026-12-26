import { describe, expect, it } from 'vitest';
import { choiceLabel, recommendedChoiceOf } from '../src/desk/recommendation.ts';

describe('recommendedChoiceOf', () => {
  it('maps an exact label, ignoring case, quotes and a trailing full stop', () => {
    expect(recommendedChoiceOf('requirement_gap', { text: 'Finish anyway' })).toBe('approved');
    expect(recommendedChoiceOf('requirement_gap', { text: ' "finish  anyway". ' })).toBe('approved');
    expect(recommendedChoiceOf('requirement_gap', { text: 'Keep it open' })).toBe('rejected');
  });
  it('maps a choice id given as the option, and aliases', () => {
    expect(recommendedChoiceOf('manual_qa', { option: 'skip' })).toBe('skip');
    expect(recommendedChoiceOf('manual_qa', { text: 'skip' })).toBe('skip');
    expect(recommendedChoiceOf('large_merge', { text: 'approve' })).toBe('approved');
  });
  it('never matches on "contains", an unknown subkind or an empty recommendation', () => {
    expect(recommendedChoiceOf('requirement_gap', { text: "Don't finish anyway" })).toBeNull();
    expect(recommendedChoiceOf('requirement_gap', { text: 'send back' })).toBeNull();
    expect(recommendedChoiceOf('taste_rule', { text: 'Approve' })).toBeNull();
    expect(recommendedChoiceOf('approval_step', null)).toBeNull();
    expect(recommendedChoiceOf(null, { text: 'Approve' })).toBeNull();
  });
  it('names a choice with the button label', () => {
    expect(choiceLabel('requirement_gap', 'approved')).toBe('Finish anyway');
    expect(choiceLabel('requirement_gap', 'pass')).toBeNull();
  });
});
