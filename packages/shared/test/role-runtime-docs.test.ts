import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CEO_GUARANTEES } from '../src/index.ts';

const docs = join(__dirname, '..', '..', '..', 'docs');

/** The rows of the role x runtime table between the markers (the comment line itself names the other file). */
function table(file: string): string {
  const text = readFileSync(join(docs, file), 'utf8');
  const start = text.indexOf('<!-- role-runtime-table:');
  const end = text.indexOf('<!-- /role-runtime-table -->');
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return text.slice(text.indexOf('\n', start) + 1, end).trim();
}

describe('the one role x runtime table', () => {
  it('is the same in docs/RUNNER.md and docs/USER-GUIDE.md', () => {
    expect(table('USER-GUIDE.md')).toBe(table('RUNNER.md'));
  });

  it('matches the shared rule for the CEO: refused only on Codex in its own sandbox, naming the guarantee', () => {
    const ceo = table('RUNNER.md')
      .split('\n')
      .find((l) => l.startsWith('| CEO |'));
    const cells =
      ceo
        ?.split('|')
        .slice(2, -1)
        .map((c) => c.trim()) ?? [];
    expect(cells).toHaveLength(7);
    expect(cells.filter((c) => c.startsWith('no'))).toEqual([`no: ${CEO_GUARANTEES.aomShell}`]);
    expect(cells[3]).toBe(`no: ${CEO_GUARANTEES.aomShell}`);
  });
});
