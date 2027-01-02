import { describe, expect, it } from 'vitest';
import { branchUpdateNote, ShiftStartedSchema, ShiftStartSchema } from '../src/index.ts';

const OLD = '0cde6cfa4'.padEnd(40, '0');
const NEW = '1234567ab'.padEnd(40, '1');
const TIP = '96186fec0'.padEnd(40, '2');

describe('prepare.updateBranch and shift.started.branchUpdate on the wire', () => {
  const prepare = ShiftStartSchema.shape.prepare;
  it('a shift.start with updateBranch parses; one without it parses as before', () => {
    expect(prepare.parse({ rebase: false, updateBranch: { workingBranch: 'development' } })).toEqual({
      rebase: false,
      updateBranch: { workingBranch: 'development' },
    });
    expect(prepare.parse({ rebase: false })).toEqual({ rebase: false });
  });
  it('an unknown prepare key (a newer server, an older runner) is dropped, never an error', () => {
    expect(prepare.parse({ rebase: false, somethingNewer: { x: 1 } })).toEqual({ rebase: false });
  });
  it('shift.started carries branchUpdate; without it (an older runner) it parses as before', () => {
    const field = ShiftStartedSchema.shape.branchUpdate;
    expect(field.parse({ result: 'conflict', from: OLD, tip: TIP, files: ['scripts/a.mjs'] })).toEqual({
      result: 'conflict',
      from: OLD,
      tip: TIP,
      files: ['scripts/a.mjs'],
    });
    expect(field.parse(undefined)).toBeUndefined();
    expect(() => ShiftStartedSchema.shape.branchUpdate.parse({ result: 'somewhere', from: OLD })).toThrow();
  });
});

describe('branchUpdateNote', () => {
  it('merged: says the branch was brought up to date, from which commit to which', () => {
    const t = branchUpdateNote({ result: 'merged', from: OLD, to: NEW, tip: TIP }, 'development');
    expect(t).toContain('## Branch brought up to date');
    expect(t).toContain("merged origin's `development` (`96186fe`)");
    expect(t).toContain('from commit `0cde6cf` to commit `1234567`');
  });
  it('conflict: lists the files and says to resolve them first', () => {
    const t = branchUpdateNote(
      { result: 'conflict', from: OLD, tip: TIP, files: ['scripts/a.mjs', 'README.md'] },
      'development',
    );
    expect(t).toContain("## Your branch is behind origin's `development`");
    expect(t).toContain('- `scripts/a.mjs`\n- `README.md`');
    expect(t).toContain('left the branch as it was (`0cde6cf`)');
    expect(t).toContain('Resolve the conflict first: merge `96186fe` into the branch');
  });
  it('failed: one line with the reason', () => {
    expect(branchUpdateNote({ result: 'failed', reason: 'origin has no branch x' }, 'x')).toBe(
      "The runner could not bring your branch up to date with origin's `x`: origin has no branch x.",
    );
  });
  it('up_to_date and skipped: no text', () => {
    expect(branchUpdateNote({ result: 'up_to_date', tip: TIP }, 'development')).toBe('');
    expect(branchUpdateNote({ result: 'skipped', reason: 'another shift' }, 'development')).toBe('');
  });
});
