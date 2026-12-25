import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { WorktreeSpec } from '@aom/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { knowClone, recordTip, setTipStore, TipStore, tipStore } from '../src/git/pushable-tips.ts';
import { stackReviewRefs } from '../src/git/review-refs.ts';
import { ensureWorktree, WorktreeError } from '../src/git/worktrees.ts';
import { cleanupTmp, makeRepo, sh, tmp } from './helpers.ts';

// Build ahead: a card branch cut from another card's branch at its reviewed commit, and checked on every shift.
cleanupTmp();

let saved: TipStore | null;
beforeEach(() => {
  saved = tipStore();
  setTipStore(TipStore.forRoot(mkdtempSync(join(tmp(), 'tips-'))));
});
afterEach(() => setTipStore(saved));

const commit = (cwd: string, file: string) => {
  writeFileSync(join(cwd, file), file);
  sh(cwd, 'git', ['add', '-A']);
  sh(cwd, 'git', ['commit', '-qm', file]);
  return sh(cwd, 'git', ['rev-parse', 'HEAD']);
};

const spec = (stack: WorktreeSpec['stack'], o: Partial<WorktreeSpec> = {}): WorktreeSpec => ({
  mode: 'create',
  repoId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a1',
  remoteUrlNormalized: 'x',
  baseBranch: 'main',
  branchName: 'aom/toy-2-builds-on',
  ...(stack ? { stack } : {}),
  ...o,
});

/** Card A's branch with one commit, recorded by the runner (as a shift end records it). */
async function cardA() {
  const repo = makeRepo();
  await knowClone(repo.clone);
  const aPath = join(tmp(), 'wt', 'TOY-1');
  sh(repo.clone, 'git', ['worktree', 'add', '-b', 'aom/toy-1-base', aPath, 'main']);
  const reviewed = commit(aPath, 'a.txt');
  await recordTip(repo.clone, 'refs/heads/aom/toy-1-base', reviewed, 'shift-end');
  const stack = { baseCardRef: 'TOY-1', baseBranch: 'aom/toy-1-base', baseSha: reviewed };
  return { repo, aPath, reviewed, stack };
}

describe('build ahead: a stacked card branch', () => {
  it("is cut from the base card's reviewed commit, never from the working branch, and A's branch is not moved", async () => {
    const { repo, reviewed, stack } = await cardA();
    const path = join(tmp(), 'wt', 'TOY-2');
    const r = await ensureWorktree({
      repoPath: repo.clone,
      roots: ['/'],
      spec: spec(stack),
      defaultPath: path,
    });
    expect(r.created).toBe(true);
    expect(r.headSha).toBe(reviewed);
    expect(r.stackedOn).toEqual({ baseCardRef: 'TOY-1', baseSha: reviewed });
    expect(sh(repo.clone, 'git', ['rev-parse', 'refs/heads/aom/toy-1-base'])).toBe(reviewed);
    // B's own commit on top; the next shift (reuse) checks again that A's commit is in the branch
    commit(path, 'b.txt');
    const again = await ensureWorktree({
      repoPath: repo.clone,
      roots: ['/'],
      spec: spec(stack, { mode: 'reuse', path }),
      defaultPath: path,
    });
    expect(again.stackedOn?.baseSha).toBe(reviewed);
    // the review diff counts only B's commits: base = A's commit
    const refs = await stackReviewRefs(path, stack);
    expect(refs).toMatchObject({ baseSha: reviewed, baseFrom: 'recorded', label: 'TOY-1 aom/toy-1-base' });
    expect(sh(path, 'git', ['diff', '--name-only', `${refs.baseSha}...HEAD`])).toBe('b.txt');
  });

  it('is refused when the base commit is not one the runner recorded for the base card', async () => {
    const { repo, aPath, stack } = await cardA();
    // a commit the runner never recorded on A's branch (a session moved it)
    const forged = commit(aPath, 'forged.txt');
    await expect(
      ensureWorktree({
        repoPath: repo.clone,
        roots: ['/'],
        spec: spec({ ...stack, baseSha: forged }),
        defaultPath: join(tmp(), 'wt', 'TOY-2'),
      }),
    ).rejects.toBeInstanceOf(WorktreeError);
  });

  it('a later shift is refused when the card branch no longer contains its base commit', async () => {
    const { repo, aPath, stack } = await cardA();
    const path = join(tmp(), 'wt', 'TOY-2');
    await ensureWorktree({ repoPath: repo.clone, roots: ['/'], spec: spec(stack), defaultPath: path });
    // A moved on (rework) and was recorded; the spec now names A's new commit, which B does not contain yet
    const next = commit(aPath, 'a2.txt');
    await recordTip(repo.clone, 'refs/heads/aom/toy-1-base', next, 'shift-end');
    await expect(
      ensureWorktree({
        repoPath: repo.clone,
        roots: ['/'],
        spec: spec({ ...stack, baseSha: next }, { mode: 'reuse', path }),
        defaultPath: path,
      }),
    ).rejects.toThrow(/does not contain its base TOY-1/);
  });
});
