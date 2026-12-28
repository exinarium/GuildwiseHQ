import { describe, expect, it } from 'vitest';
import {
  branchUpdateNote,
  ShiftStartSchema,
  unfinishedMergeSteps,
  updateBranchCommandNote,
} from '../src/index.ts';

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

describe('unfinishedMergeSteps', () => {
  it('names the abort and verify commands when the shift offers them', () => {
    const t = unfinishedMergeSteps({ abort: true, verify: true });
    expect(t).toContain('`aom git update-branch --abort`');
    expect(t).toContain('`aom git verify-merge`');
    expect(t).toContain('`git commit --no-edit`');
    expect(t).not.toContain('aom question');
  });
  it('names the abort command without verify-merge when the merge is not the runner’s', () => {
    const t = unfinishedMergeSteps({ abort: true, verify: false });
    expect(t).toContain('`aom git update-branch --abort`');
    expect(t).not.toContain('verify-merge');
  });
  it('without the offered commands names only git add, git commit --no-edit and aom question', () => {
    const t = unfinishedMergeSteps({ abort: false, verify: false });
    expect(t).not.toContain('update-branch');
    expect(t).not.toContain('verify-merge');
    expect(t).not.toContain('git merge --abort');
    expect(t).toContain('`git add`');
    expect(t).toContain('`git commit --no-edit`');
    expect(t).toContain('`aom question`');
  });
});

describe('branchUpdateNote for a merge in progress', () => {
  const failed = { result: 'failed' as const, reason: 'a merge is in progress in the card worktree' };
  it('names the abort command only when the shift offers it', () => {
    const offered = branchUpdateNote(failed, 'main', {
      command: true,
      merge: { abort: true, verify: false },
    });
    expect(offered).toContain('`aom git update-branch --abort`');
    const not = branchUpdateNote(failed, 'main', { merge: { abort: false, verify: false } });
    expect(not).not.toContain('aom git update-branch');
    expect(not).not.toContain('verify-merge');
    expect(not).toContain('`aom question`');
    expect(branchUpdateNote(failed, 'main')).toBe(not);
  });
  it('another failure reason keeps its text with no steps', () => {
    const t = branchUpdateNote({ result: 'failed', reason: 'origin has no branch main' }, 'main', {
      merge: { abort: true, verify: true },
    });
    expect(t).toBe(
      "The runner could not bring your branch up to date with origin's `main`: origin has no branch main.",
    );
  });
});
