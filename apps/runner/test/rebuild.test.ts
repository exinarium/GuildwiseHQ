import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { WorktreeSpec } from '@aom/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { knowClone, recordTip, setTipStore, TipStore, tipStore } from '../src/git/pushable-tips.ts';
import { rebuildBackupRef, rebuildWithout } from '../src/git/rebuild.ts';
import { ensureWorktree } from '../src/git/worktrees.ts';
import { cleanupTmp, makeRepo, sh, tmp } from './helpers.ts';

// A cancelled dependency: `card.rebuild` rebuilds a card built on the cancelled card's branch on the working branch
// without that card's commit. Its own commits are replayed; on a conflict it starts again from the working branch and
// the old head is kept under a backup ref. The branch never carries the cancelled card's commit afterwards.
cleanupTmp();

let saved: TipStore | null;
beforeEach(() => {
  saved = tipStore();
  setTipStore(TipStore.forRoot(mkdtempSync(join(tmp(), 'tips-'))));
});
afterEach(() => setTipStore(saved));

const commit = (cwd: string, file: string, text = file) => {
  writeFileSync(join(cwd, file), text);
  sh(cwd, 'git', ['add', '-A']);
  sh(cwd, 'git', ['commit', '-qm', file]);
  return sh(cwd, 'git', ['rev-parse', 'HEAD']);
};
const contains = (cwd: string, sha: string, at = 'HEAD'): boolean => {
  try {
    sh(cwd, 'git', ['merge-base', '--is-ancestor', sha, at]);
    return true;
  } catch {
    return false;
  }
};
const A_BRANCH = 'aom/toy-1-cancelled';
const B_BRANCH = 'aom/toy-2-builds-on';

/** A's branch with a reviewed commit (A is then cancelled), and B cut from it with one commit of its own. */
async function stacked(aText = 'a.txt') {
  const repo = makeRepo();
  await knowClone(repo.clone);
  const aPath = join(tmp(), 'wt', 'TOY-1');
  sh(repo.clone, 'git', ['worktree', 'add', '-b', A_BRANCH, aPath, 'main']);
  const aSha = commit(aPath, 'shared.txt', aText);
  await recordTip(repo.clone, `refs/heads/${A_BRANCH}`, aSha, 'shift-end');
  const bPath = join(tmp(), 'wt', 'TOY-2');
  const spec: WorktreeSpec = {
    mode: 'create',
    repoId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a1',
    remoteUrlNormalized: 'x',
    baseBranch: 'main',
    branchName: B_BRANCH,
    stack: { baseCardRef: 'TOY-1', baseBranch: A_BRANCH, baseSha: aSha },
  };
  await ensureWorktree({ repoPath: repo.clone, roots: ['/'], spec, defaultPath: bPath });
  const bOwn = commit(bPath, 'b.txt');
  await recordTip(repo.clone, `refs/heads/${B_BRANCH}`, bOwn, 'shift-end');
  return { repo, aPath, bPath, aSha, bOwn };
}

const payload = (withoutSha: string) => ({
  ref: 'TOY-2',
  branchName: B_BRANCH,
  workingBranch: 'main',
  withoutSha,
});
const mainTip = (clone: string) =>
  sh(clone, 'git', ['ls-remote', 'origin', 'refs/heads/main']).split('\t')[0];

describe('card.rebuild', () => {
  it("replays only B's own commit onto the working branch: A's commit is gone, B's change stays", async () => {
    const { repo, bPath, aSha, bOwn } = await stacked();
    const r = await rebuildWithout({ worktree: bPath, repoPath: repo.clone, payload: payload(aSha) });
    expect(r).toMatchObject({ ok: true, outcome: 'rebased', headFrom: bOwn, kept: [] });
    expect(contains(bPath, aSha)).toBe(false);
    expect(sh(bPath, 'git', ['log', '--format=%s', `${mainTip(repo.clone)}..HEAD`])).toBe('b.txt');
    expect(r.ok && r.headTo).toBe(sh(bPath, 'git', ['rev-parse', 'HEAD']));
    expect(sh(bPath, 'git', ['symbolic-ref', '--short', 'HEAD'])).toBe(B_BRANCH);
  });

  it('on a conflict starts again from the working branch, keeps the old head under a backup ref and lists the own commits', async () => {
    const { repo, bPath, aSha } = await stacked('from A\n');
    // B edits the file A introduced: without A, B's change does not apply
    const bEdit = commit(bPath, 'shared.txt', 'from A\nand B\n');
    await recordTip(repo.clone, `refs/heads/${B_BRANCH}`, bEdit, 'shift-end');
    const tip = mainTip(repo.clone);
    const r = await rebuildWithout({ worktree: bPath, repoPath: repo.clone, payload: payload(aSha) });
    expect(r).toEqual({
      ok: true,
      outcome: 'reset',
      headFrom: bEdit,
      headTo: tip,
      kept: ['b.txt', 'shared.txt'],
    });
    expect(sh(bPath, 'git', ['rev-parse', 'HEAD'])).toBe(tip);
    expect(sh(bPath, 'git', ['symbolic-ref', '--short', 'HEAD'])).toBe(B_BRANCH);
    expect(contains(bPath, aSha)).toBe(false);
    expect(sh(bPath, 'git', ['rev-parse', rebuildBackupRef(B_BRANCH, bEdit)])).toBe(bEdit);
    expect(sh(bPath, 'git', ['status', '--porcelain'])).toBe('');
  });

  it("a branch with a merge of its own (which a restack would merge, keeping A's commit) starts again instead", async () => {
    const { repo, bPath, aSha } = await stacked();
    sh(bPath, 'git', ['checkout', '-q', '-b', 'side', aSha]);
    commit(bPath, 'side.txt');
    sh(bPath, 'git', ['checkout', '-q', B_BRANCH]);
    sh(bPath, 'git', ['merge', '-q', '--no-edit', 'side']);
    const bHead = sh(bPath, 'git', ['rev-parse', 'HEAD']);
    await recordTip(repo.clone, `refs/heads/${B_BRANCH}`, bHead, 'shift-end');
    const r = await rebuildWithout({ worktree: bPath, repoPath: repo.clone, payload: payload(aSha) });
    expect(r.ok).toBe(true);
    expect(contains(bPath, aSha)).toBe(false);
  });

  it('a branch that no longer carries the commit is left as it is', async () => {
    const { repo, bPath, aSha } = await stacked();
    await rebuildWithout({ worktree: bPath, repoPath: repo.clone, payload: payload(aSha) });
    const head = sh(bPath, 'git', ['rev-parse', 'HEAD']);
    const again = await rebuildWithout({ worktree: bPath, repoPath: repo.clone, payload: payload(aSha) });
    expect(again).toEqual({ ok: true, outcome: 'rebased', headFrom: head, headTo: head, kept: [] });
  });

  it('refuses when the working branch itself carries the cancelled commit, and leaves the branch where it was', async () => {
    const { repo, aPath, bPath, aSha, bOwn } = await stacked('from A\n');
    const bEdit = commit(bPath, 'shared.txt', 'from A\nand B\n');
    await recordTip(repo.clone, `refs/heads/${B_BRANCH}`, bEdit, 'shift-end');
    sh(aPath, 'git', ['push', '-q', 'origin', `${aSha}:refs/heads/main`]);
    const r = await rebuildWithout({ worktree: bPath, repoPath: repo.clone, payload: payload(aSha) });
    expect(r.ok).toBe(false);
    expect(sh(bPath, 'git', ['rev-parse', 'HEAD'])).toBe(bEdit);
    expect(bOwn).toBeTruthy();
  });
});
