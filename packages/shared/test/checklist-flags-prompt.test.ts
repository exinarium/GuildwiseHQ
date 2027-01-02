import { describe, expect, it } from 'vitest';
import { BUILTIN_ROLES } from '../src/index.ts';

describe('the checklist JSON format names the security and neverRan flags', () => {
  it.each([
    ['reviewer', 17],
    ['ba', 21],
  ])('%s v%i', (key, version) => {
    const role = BUILTIN_ROLES.find((r) => r.key === key)!;
    expect(role.version).toBe(version);
    expect(role.instructions).toContain('"security":true,"neverRan":true}]}');
    expect(role.instructions).toContain(
      'Add `"security": true` to a security criterion and `"neverRan": true` when no test, run or manual check exercised the item',
    );
  });
});
