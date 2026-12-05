import { describe, expect, it } from 'vitest';
import { canonicalJson, sameJson } from '../src/delivery/canonical-json.ts';

describe('sameJson', () => {
  it('ignores the order of object keys at any depth, as jsonb re-orders them', () => {
    const built = { state: 'failing', repos: [{ repoId: 'r1', commit: 'a', state: 'failed', ciRunId: 'x' }] };
    const readBack = {
      repos: [{ state: 'failed', ciRunId: 'x', commit: 'a', repoId: 'r1' }],
      state: 'failing',
    };
    expect(JSON.stringify(built)).not.toBe(JSON.stringify(readBack));
    expect(sameJson(readBack, built)).toBe(true);
  });

  it('sees a changed value, a changed array order and a missing key', () => {
    expect(sameJson({ a: 1 }, { a: 2 })).toBe(false);
    expect(sameJson({ a: [1, 2] }, { a: [2, 1] })).toBe(false);
    expect(sameJson({ a: 1, b: null }, { a: 1 })).toBe(false);
  });

  it('treats undefined keys as absent, like JSON, and null like undefined at the top', () => {
    expect(sameJson({ a: 1, b: undefined }, { a: 1 })).toBe(true);
    expect(sameJson(null, undefined)).toBe(true);
    expect(canonicalJson({ b: 1, a: 'x' })).toBe('{"a":"x","b":1}');
  });
});
