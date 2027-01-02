import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// The runner bundles every module the benchmark imports from the set. The set's validator loads the TypeScript compiler,
// whose CommonJS code (`__filename`) breaks the ESM runner bundle at start-up on every command.
const SET_TS = resolve(import.meta.dirname, '../src/review/benchmark/set.ts');

const specifiers = (file: string): string[] =>
  [...readFileSync(file, 'utf8').matchAll(/\bfrom\s+'([^']+)'/g)].map((m) => m[1] as string);

/** Every module reachable from `file` through relative imports, and every bare package it names. */
function graph(file: string, seen = new Set<string>(), packages = new Set<string>()) {
  if (seen.has(file)) return { seen, packages };
  seen.add(file);
  for (const s of specifiers(file)) {
    if (s.startsWith('.')) graph(join(dirname(file), s), seen, packages);
    else packages.add(s);
  }
  return { seen, packages };
}

describe('review benchmark set imports', () => {
  it('imports the set modules one by one, never the index or the validator', () => {
    const local = specifiers(SET_TS);
    expect(local.length).toBeGreaterThan(0);
    for (const s of local) expect(s).not.toMatch(/\/(index|validate)\.ts$/);
  });

  it('pulls in no TypeScript compiler through the set', () => {
    const { seen, packages } = graph(SET_TS);
    expect([...seen].some((f) => f.endsWith('validate.ts'))).toBe(false);
    expect(packages.has('typescript')).toBe(false);
  });
});
