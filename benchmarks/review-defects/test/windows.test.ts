import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { isSeeded, loadManifest, type SeededCase } from '../src/manifest.ts';
import { windowProblems } from '../src/validate.ts';

const root = path.resolve(import.meta.dirname, '..');
const manifest = loadManifest(root);
const seeded = manifest.cases.filter(isSeeded);
const patchOf = (entry: SeededCase) => fs.readFileSync(path.join(root, entry.change), 'utf8');

function seededCase(id: string): SeededCase {
  const entry = seeded.find((c) => c.id === id);
  if (!entry) throw new Error(`no seeded case ${id}`);
  return structuredClone(entry);
}

/** The case with its defect and first location moved to `startLine`-`endLine`. */
function withWindow(id: string, startLine: number, endLine: number): SeededCase {
  const entry = seededCase(id);
  entry.defect = { ...entry.defect, startLine, endLine };
  const [first, ...rest] = entry.match.locations;
  if (!first) throw new Error(`${id} has no location`);
  entry.match = { ...entry.match, locations: [{ ...first, startLine, endLine }, ...rest] };
  return entry;
}

describe('match windows are new-file line numbers', () => {
  it('covers every seeded case of the set', () => {
    expect(seeded.length).toBeGreaterThan(30);
  });

  it.each(seeded.map((c) => [c.id, c] as const))(
    '%s: every window and sample is in file lines',
    (_id, entry) => {
      expect(windowProblems(entry, patchOf(entry))).toEqual([]);
    },
  );

  it('bloat-01 sits at receipt.ts 11-18', () => {
    const entry = seededCase('bloat-01');
    expect(entry.defect).toEqual({ path: 'src/notify/receipt.ts', startLine: 11, endLine: 18 });
  });

  it('flags bloat-01 with the old window 16-23 (patch line numbers) and names the file lines', () => {
    const entry = withWindow('bloat-01', 16, 23);
    entry.samples.caught.line = 16;
    entry.samples.wrongReason.line = 16;
    const problems = windowProblems(entry, patchOf(entry));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('receipt.ts:16-23');
    expect(problems[0]).toContain('file lines 11-18');
    expect(windowProblems(withWindow('bloat-01', 11, 18), patchOf(entry))).toEqual([]);
  });

  it('flags bloat-03 with the old window 31-34', () => {
    const entry = withWindow('bloat-03', 31, 34);
    entry.samples.caught.line = 31;
    entry.samples.wrongReason.line = 31;
    const problems = windowProblems(entry, patchOf(entry));
    expect(problems).toEqual([expect.stringContaining('discounts.ts:31-34')]);
  });

  it('flags a sample line outside the defect range', () => {
    const entry = seededCase('bloat-03');
    entry.samples.caught.line = 31;
    entry.samples.wrongReason.line = 31;
    const problems = windowProblems(entry, patchOf(entry));
    expect(problems).toHaveLength(2);
    expect(problems[0]).toContain('sample src/orders/discounts.ts:31 is not inside the defect');
  });

  it('flags a sample in another file and skips a file-level sample', () => {
    const entry = seededCase('bloat-01');
    entry.samples.caught.path = 'src/util/html.ts';
    entry.samples.wrongReason.line = null;
    expect(windowProblems(entry, patchOf(entry))).toEqual([
      expect.stringContaining('sample src/util/html.ts:11 is not inside the defect'),
    ]);
  });
});
