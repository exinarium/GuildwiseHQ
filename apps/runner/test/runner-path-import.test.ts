import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// A name imported from node:path but never used is dead code that hides where PATH handling really happens.
describe('runner.ts node:path imports', () => {
  it('uses every name it imports from node:path', () => {
    const src = readFileSync(new URL('../src/runner.ts', import.meta.url), 'utf8');
    const pathImport = src.match(/import\s*\{([^}]*)\}\s*from\s*'node:path'/);
    expect(pathImport).not.toBeNull();
    const body = src.replace(pathImport![0], '');
    const names = pathImport![1]!
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const unused = names.filter((n) => !new RegExp(`\\b${n}\\b`).test(body));
    expect(unused).toEqual([]);
  });
});
