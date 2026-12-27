import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { tamperEnd } from './helpers/tamper.ts';

describe('tamperEnd', () => {
  it('replaces the end of an ordinary value with A and keeps the length', () => {
    const out = tamperEnd('abcdef', 2);
    expect(out).toBe('abcdAA');
    expect(out).not.toBe('abcdef');
    expect(out).toHaveLength(6);
  });

  it('uses B when the value already ends in the A replacement', () => {
    expect(tamperEnd('xyzAA', 2)).toBe('xyzBB');
    expect(tamperEnd('xyzAAA', 3)).toBe('xyzBBB');
    expect(tamperEnd('A', 1)).toBe('B');
  });

  it('uses A when only part of the end is A', () => {
    expect(tamperEnd('xyzAB', 2)).toBe('xyzAA');
    expect(tamperEnd('xyzBA', 1)).toBe('xyzBB');
  });

  it('always differs from a base64url signature, also one that ends in A, AA or AAA', () => {
    for (let i = 0; i < 5000; i++) {
      const sig = randomBytes(32).toString('base64url');
      const values = [sig, `${sig.slice(0, -1)}A`, `${sig.slice(0, -2)}AA`, `${sig.slice(0, -3)}AAA`];
      for (const value of values) {
        for (const count of [1, 2, 3]) {
          const out = tamperEnd(value, count);
          expect(out).not.toBe(value);
          expect(out).toHaveLength(value.length);
          expect(out.slice(0, -count)).toBe(value.slice(0, -count));
          expect(out).toMatch(/^[A-Za-z0-9_-]+$/);
        }
      }
    }
  });

  it('refuses a count that is not a whole number from 1 to the length', () => {
    expect(() => tamperEnd('abc', 0)).toThrow();
    expect(() => tamperEnd('abc', -1)).toThrow();
    expect(() => tamperEnd('abc', 1.5)).toThrow();
    expect(() => tamperEnd('abc', 4)).toThrow();
    expect(() => tamperEnd('abc', Number.NaN)).toThrow();
  });
});
