import { describe, expect, it } from 'vitest';
import {
  ACTION_CLASSES,
  CEO_ACTIONS,
  CLASS_LABEL,
  clonePolicy,
  DEFAULT_CEO_POLICY,
  evaluatePolicy,
  HARD_NEVER,
} from '../src/index.ts';

const CLS = 'card.order';
const base = { confidence: 0.9 };

describe('the card.order policy class (set, change or remove the order between cards)', () => {
  it('is a listed class with a label, and the three actions exist', () => {
    expect(ACTION_CLASSES).toContain(CLS);
    expect(CLASS_LABEL[CLS]).toBe('Set, change or remove the order between cards');
    for (const a of ['depend-add', 'depend-change', 'depend-remove']) expect(CEO_ACTIONS).toContain(a);
  });

  it('is recommended by default, refused on never, allowed on decide', () => {
    expect(evaluatePolicy(DEFAULT_CEO_POLICY, CLS, base).verdict).toBe('recommend');
    const dec = clonePolicy(DEFAULT_CEO_POLICY);
    dec.classes[CLS] = { mode: 'decide' };
    expect(evaluatePolicy(dec, CLS, base).verdict).toBe('allow');
    const never = clonePolicy(DEFAULT_CEO_POLICY);
    never.classes[CLS] = { mode: 'never' };
    expect(evaluatePolicy(never, CLS, base).verdict).toBe('deny');
    const rec = clonePolicy(DEFAULT_CEO_POLICY);
    rec.classes[CLS] = { mode: 'recommend' };
    expect(evaluatePolicy(rec, CLS, base).verdict).toBe('recommend');
  });

  it('adds no bypass: a stored never is never lifted, and it is no owner-reserved or hard-never class', () => {
    expect(HARD_NEVER).not.toContain(CLS);
    const never = clonePolicy(DEFAULT_CEO_POLICY);
    never.classes[CLS] = { mode: 'never' };
    expect(evaluatePolicy(never, CLS, { ...base, untrustedOrigin: true }).verdict).toBe('deny');
  });
});
