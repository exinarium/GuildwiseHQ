import { describe, expect, it } from 'vitest';
import { ACTIONS } from '../src/ceo/registry.ts';
import type { Prepared } from '../src/ceo/types.ts';

const undoable = (name: string, pr: Partial<Prepared>) => {
  const u = (ACTIONS as Record<string, { undoable?: unknown }>)[name]?.undoable;
  return typeof u === 'function'
    ? (u as (p: unknown, pr: Prepared) => boolean)({}, pr as Prepared)
    : u === true;
};

describe('undoable actions (never lifted by go with your recommendations unless they return an inverse)', () => {
  it('an answer that performs its action is irreversible', () => {
    expect(undoable('answer', { data: { item: { subkind: 'tester_loop' } } })).toBe(false);
    expect(undoable('answer', { data: { item: { subkind: 'needs_split_question' } } })).toBe(false);
    expect(undoable('answer', { data: { item: { subkind: 'plain' } } })).toBe(true);
  });
  it('only a model change recommendation is reversible', () => {
    const rec = (type: string) => ({ data: { rec: { action: { type } } } });
    expect(undoable('apply-rec', rec('change_model'))).toBe(true);
    for (const t of ['fire', 'split_role', 'standing_order'])
      expect(undoable('apply-rec', rec(t))).toBe(false);
  });
});
