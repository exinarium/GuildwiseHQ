import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CEO_GUARANTEES,
  CODEX_RUNTIME,
  devopsRuntimeProblem,
  devopsWorkProblem,
  GEMINI_RUNTIME,
  OPENCODE_RUNTIME,
} from '../src/index.ts';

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

  it('matches the shared rule for DevOps: opencode refusals and the outer box only where devopsWorkProblem says so', () => {
    const row = table('RUNNER.md')
      .split('\n')
      .find((l) => l.startsWith('| DevOps |'));
    const cells =
      row
        ?.split('|')
        .slice(2, -1)
        .map((c) => c.trim()) ?? [];
    expect(cells).toHaveLength(7);
    // header order: Claude model, backend, Codex box, Codex own, Gemini, opencode, Direct
    const opencode = cells[5] ?? '';
    const opencodeRefuses = (['box', 'outer', 'scan', 'prep'] as const).some(
      (w) => devopsWorkProblem(OPENCODE_RUNTIME, '', w) !== null,
    );
    expect(opencode.includes('refused')).toBe(opencodeRefuses);
    expect(opencode.startsWith('yes')).toBe(devopsRuntimeProblem(OPENCODE_RUNTIME) === null);
    expect(opencode.includes('outer box with')).toBe(
      devopsWorkProblem(OPENCODE_RUNTIME, '', 'outer') === null,
    );
    expect(opencode.includes('scans refused')).toBe(devopsWorkProblem(OPENCODE_RUNTIME, '', 'scan') !== null);
    expect(opencode.includes('read-only scans in the inner box')).toBe(
      devopsWorkProblem(OPENCODE_RUNTIME, '', 'scan') === null,
    );
    expect(opencode.includes('release prep refused')).toBe(
      devopsWorkProblem(OPENCODE_RUNTIME, '', 'prep') !== null,
    );
    // Gemini and Codex in the runner box: "no:" exactly when the runtime refuses DevOps (GWP-576: Codex does, for its tool form)
    expect(cells[4]?.startsWith('no:')).toBe(devopsRuntimeProblem(GEMINI_RUNTIME) !== null);
    expect(cells[2]?.startsWith('no:')).toBe(devopsRuntimeProblem(CODEX_RUNTIME, { harness: true }) !== null);
    for (const [cell, runtime, env] of [
      [cells[2] ?? '', CODEX_RUNTIME, { harness: true }],
      [cells[4] ?? '', GEMINI_RUNTIME, {}],
    ] as const) {
      expect(cell.includes('outer box with')).toBe(devopsWorkProblem(runtime, '', 'outer', env) === null);
      expect(cell.includes('scans refused')).toBe(devopsWorkProblem(runtime, '', 'scan', env) !== null);
      expect(cell.includes('release prep refused')).toBe(
        devopsWorkProblem(runtime, '', 'prep', env) !== null,
      );
    }
    // Codex in its own sandbox: refused, naming all three
    expect(cells[3]).toBe('no: approval ceiling, worktree protection, grant folders');
    expect(devopsRuntimeProblem(CODEX_RUNTIME, { harness: false })).toMatch(
      /approval ceiling, worktree protection, grant folders/,
    );
  });
});
