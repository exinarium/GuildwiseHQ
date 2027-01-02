import type { ChecklistItem } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { gapListKey } from '../src/commands/finalize.ts';

const gap = (text: string, over: Partial<ChecklistItem> = {}): ChecklistItem => ({
  kind: 'requirement',
  text,
  class: 'required',
  verdict: 'not_met',
  reason: 'no approved values',
  ...over,
});

describe('gapListKey: the identity of a missing list', () => {
  const list = [gap('Pin the digests'), gap('Sign the release')];

  it('is short, hex and the same for the same list', () => {
    expect(gapListKey(list)).toMatch(/^[0-9a-f]{24}$/);
    expect(gapListKey([gap('Pin the digests'), gap('Sign the release')])).toBe(gapListKey(list));
  });

  it.each([
    ['a gap added', [...list, gap('Docs')]],
    ['a gap removed', [list[0]!]],
    ['reordered', [list[1]!, list[0]!]],
    ['a text reworded', [gap('Pin the digests'), gap('Sign the build')]],
    ['a reason changed', [gap('Pin the digests'), gap('Sign the release', { reason: 'no key' })]],
    ['a verdict changed', [gap('Pin the digests'), gap('Sign the release', { verdict: 'deferred' })]],
  ])('changes with %s', (_, other) => {
    expect(gapListKey(other)).not.toBe(gapListKey(list));
  });
});
