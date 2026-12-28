import { describe, expect, it } from 'vitest';
import { branchUpdateNote, ShiftStartSchema, updateBranchCommandNote } from '../src/index.ts';

const OLD = '0cde6cfa4'.padEnd(40, '0');
const TIP = '96186fec0'.padEnd(40, '2');

describe('prepare.updateBranchCommand on the wire', () => {
  const prepare = ShiftStartSchema.shape.prepare;
  it('parses with and without a refusal; a prepare without it parses as before', () => {
    expect(prepare.parse({ rebase: false, updateBranchCommand: { workingBranch: 'development' } })).toEqual({
      rebase: false,
      updateBranchCommand: { workingBranch: 'development' },
    });
    expect(
      prepare.parse({
        rebase: true,
        updateBranchCommand: { workingBranch: 'development', refused: 'stacked' },
      }),
    ).toMatchObject({ updateBranchCommand: { refused: 'stacked' } });
    expect(prepare.parse({ rebase: false })).toEqual({ rebase: false });
  });
  it('an unknown refusal reason (a newer server) still parses', () => {
    expect(
      prepare.parse({ rebase: false, updateBranchCommand: { workingBranch: 'd', refused: 'something-new' } }),
    ).toMatchObject({ updateBranchCommand: { refused: 'something-new' } });
  });
});

describe('updateBranchCommandNote', () => {
  it('names the command and its modes, and says to use it instead of git rebase or git merge', () => {
    const t = updateBranchCommandNote('development');
    expect(t).toContain('`aom git update-branch`');
    expect(t).toContain('`aom git update-branch --resolve`');
    expect(t).toContain('`aom git update-branch --abort`');
    expect(t).toContain('`aom git verify-merge`');
    expect(t).toContain("origin's `development`");
    expect(t).toMatch(/instead of `git rebase` or `git merge`/);
  });
});

describe('branchUpdateNote with the command offered', () => {
  const conflict = { result: 'conflict' as const, from: OLD, tip: TIP, files: ['scripts/a.mjs'] };
  it('the conflict text names aom git update-branch --resolve instead of a merge in the box', () => {
    const t = branchUpdateNote(conflict, 'development', { command: true });
    expect(t).toContain('`scripts/a.mjs`');
    expect(t).toContain('run `aom git update-branch --resolve`');
    expect(t).not.toContain('merge `96186fe` into the branch');
  });
  it('without the command (an older server) the conflict text is as before', () => {
    const before = branchUpdateNote(conflict, 'development');
    expect(before).toContain('merge `96186fe` into the branch');
    expect(before).not.toContain('aom git update-branch');
    expect(branchUpdateNote(conflict, 'development', {})).toBe(before);
  });
});
