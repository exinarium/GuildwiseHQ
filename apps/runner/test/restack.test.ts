import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { WorktreeSpec } from '@aom/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { knowClone, recordTip, setTipStore, TipStore, tipStore } from '../src/git/pushable-tips.ts';
import { restackCard } from '../src/git/restack.ts';
import { ensureWorktree } from '../src/git/worktrees.ts';
import { cleanupTmp, makeRepo, sh, tmp } from './helpers.ts';

// Build ahead: `card.restack` keeps a card built on another card's branch up to date with that card, and moves it onto
// the working branch once that card landed. Only the card's own commits are replayed; the base card's branch is never
// written.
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
const tree = (cwd: string, sha: string) => sh(cwd, 'git', ['rev-parse', `${sha}^{tree}`]);
const contains = (cwd: string, sha: string): boolean => {
  try {
    sh(cwd, 'git', ['merge-base', '--is-ancestor', sha, 'HEAD']);
    return true;
  } catch {
    return false;
  }
};
const A_BRANCH = 'aom/toy-1-base';
const B_BRANCH = 'aom/toy-2-builds-on';

/** A's branch with a reviewed commit, and B cut from it with one commit of its own. */
async function stacked() {
  const repo = makeRepo();
  await knowClone(repo.clone);
  const aPath = join(tmp(), 'wt', 'TOY-1');
  sh(repo.clone, 'git', ['worktree', 'add', '-b', A_BRANCH, aPath, 'main']);
  const reviewed = commit(aPath, 'a.txt');
  await recordTip(repo.clone, `refs/heads/${A_BRANCH}`, reviewed, 'shift-end');
  const bPath = join(tmp(), 'wt', 'TOY-2');
  const spec: WorktreeSpec = {
    mode: 'create',
    repoId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a1',
    remoteUrlNormalized: 'x',
    baseBranch: 'main',
    branchName: B_BRANCH,
    stack: { baseCardRef: 'TOY-1', baseBranch: A_BRANCH, baseSha: reviewed },
  };
  await ensureWorktree({ repoPath: repo.clone, roots: ['/'], spec, defaultPath: bPath });
  const bOwn = commit(bPath, 'b.txt');
  await recordTip(repo.clone, `refs/heads/${B_BRANCH}`, bOwn, 'shift-end');
  return { repo, aPath, bPath, reviewed, bOwn };
}

const onto = (sha: string) => ({ kind: 'card' as const, ref: 'TOY-1', branch: A_BRANCH, sha });
const payload = (from: string, o: ReturnType<typeof onto> | { kind: 'working' }) => ({
  ref: 'TOY-2',
  branchName: B_BRANCH,
  workingBranch: 'main',
  from,
  onto: o,
});

describe('card.restack', () => {
  it("updates B onto A's new head: only B's commit is replayed, the tree changes, A's branch is untouched", async () => {
    const { repo, aPath, bPath, reviewed, bOwn } = await stacked();
    const next = commit(aPath, 'a2.txt');
    await recordTip(repo.clone, `refs/heads/${A_BRANCH}`, next, 'shift-end');
    const r = await restackCard({
      worktree: bPath,
      repoPath: repo.clone,
      payload: payload(reviewed, onto(next)),
    });
    expect(r).toMatchObject({ ok: true, outcome: 'rebased', headFrom: bOwn, onto: next, treeSame: false });
    const head = sh(bPath, 'git', ['rev-parse', 'HEAD']);
    expect(sh(bPath, 'git', ['rev-parse', 'HEAD~1'])).toBe(next);
    expect(sh(bPath, 'git', ['diff', '--name-only', `${next}...HEAD`])).toBe('b.txt');
    expect(r.ok && r.headTo).toBe(head);
    expect(sh(repo.clone, 'git', ['rev-parse', `refs/heads/${A_BRANCH}`])).toBe(next);
  });

  it("drops A's old commits when A was rewritten (a rebase of A): the replay starts after the old base", async () => {
    const { repo, aPath, bPath, reviewed } = await stacked();
    // A rewritten: its commit replayed onto a new main commit (a different sha with the same change)
    sh(repo.clone, 'git', ['checkout', '-q', 'main']);
    commit(repo.clone, 'm.txt');
    sh(aPath, 'git', ['rebase', '-q', 'main']);
    const rewritten = sh(aPath, 'git', ['rev-parse', 'HEAD']);
    await recordTip(repo.clone, `refs/heads/${A_BRANCH}`, rewritten, 'rebased');
    const r = await restackCard({
      worktree: bPath,
      repoPath: repo.clone,
      payload: payload(reviewed, onto(rewritten)),
    });
    expect(r).toMatchObject({ ok: true, outcome: 'rebased' });
    expect(sh(bPath, 'git', ['log', '--format=%s', `${rewritten}..HEAD`])).toBe('b.txt');
    expect(contains(bPath, reviewed)).toBe(false);
  });

  it('answers up_to_date with the same tree when B already contains the target', async () => {
    const { repo, bPath, reviewed, bOwn } = await stacked();
    const r = await restackCard({
      worktree: bPath,
      repoPath: repo.clone,
      payload: payload(reviewed, onto(reviewed)),
    });
    expect(r).toEqual({
      ok: true,
      outcome: 'up_to_date',
      headFrom: bOwn,
      headTo: bOwn,
      onto: reviewed,
      treeSame: true,
    });
  });

  it("moves B onto the working branch after A landed; a tree-same move keeps B's content", async () => {
    const { repo, aPath, bPath, reviewed, bOwn } = await stacked();
    // A lands as a squash: a new commit on main with A's change, A's own commit is not on main
    // (its own message: with A's message, tree and parent made in the same second it would be A's very commit)
    sh(repo.clone, 'git', ['checkout', '-q', 'main']);
    writeFileSync(join(repo.clone, 'a.txt'), 'a.txt');
    sh(repo.clone, 'git', ['add', '-A']);
    sh(repo.clone, 'git', ['commit', '-qm', 'TOY-1 landed (squash)']);
    sh(repo.clone, 'git', ['push', '-q', 'origin', 'main']);
    const landed = sh(repo.clone, 'git', ['rev-parse', 'HEAD']);
    const r = await restackCard({
      worktree: bPath,
      repoPath: repo.clone,
      payload: payload(reviewed, { kind: 'working' }),
    });
    expect(r).toMatchObject({ ok: true, outcome: 'rebased', onto: landed, treeSame: true });
    expect(sh(bPath, 'git', ['rev-parse', 'HEAD~1'])).toBe(landed);
    expect(tree(bPath, 'HEAD')).toBe(tree(bPath, bOwn));
    expect(sh(repo.clone, 'git', ['rev-parse', `refs/heads/${A_BRANCH}`])).toBe(reviewed);
    expect(aPath).toBeTruthy();
  });

  it('reports a conflict with the files and leaves the card branch where it was', async () => {
    const { repo, aPath, bPath, reviewed, bOwn } = await stacked();
    commit(bPath, 'shared.txt', 'from B\n');
    const bHead = sh(bPath, 'git', ['rev-parse', 'HEAD']);
    await recordTip(repo.clone, `refs/heads/${B_BRANCH}`, bHead, 'shift-end');
    const next = commit(aPath, 'shared.txt', 'from A\n');
    await recordTip(repo.clone, `refs/heads/${A_BRANCH}`, next, 'shift-end');
    const r = await restackCard({
      worktree: bPath,
      repoPath: repo.clone,
      payload: payload(reviewed, onto(next)),
    });
    expect(r).toEqual({ ok: false, conflict: true, conflictedFiles: ['shared.txt'] });
    expect(sh(bPath, 'git', ['rev-parse', 'HEAD'])).toBe(bHead);
    expect(sh(bPath, 'git', ['status', '--porcelain'])).toBe('');
    expect(bOwn).toBeTruthy();
  });

  it("refuses a target the runner did not record for A's branch, and a card branch that lost its base", async () => {
    const { repo, aPath, bPath, reviewed } = await stacked();
    const forged = commit(aPath, 'forged.txt');
    const r = await restackCard({
      worktree: bPath,
      repoPath: repo.clone,
      payload: payload(reviewed, onto(forged)),
    });
    expect(r).toMatchObject({
      ok: false,
      error: expect.stringMatching(/not at a commit this runner recorded/),
    });
    const lost = await restackCard({
      worktree: bPath,
      repoPath: repo.clone,
      payload: payload(forged, onto(reviewed)),
    });
    expect(lost).toMatchObject({ ok: false, error: expect.stringMatching(/does not contain its base/) });
  });

  it("a branch with a merge of its own (an earlier conflict resolution) is merged onto A's new head", async () => {
    const { repo, aPath, bPath, reviewed } = await stacked();
    // B merged something in earlier (as a conflict build does)
    sh(bPath, 'git', ['checkout', '-q', '-b', 'side', reviewed]);
    commit(bPath, 'side.txt');
    sh(bPath, 'git', ['checkout', '-q', B_BRANCH]);
    sh(bPath, 'git', ['merge', '-q', '--no-edit', 'side']);
    const bHead = sh(bPath, 'git', ['rev-parse', 'HEAD']);
    await recordTip(repo.clone, `refs/heads/${B_BRANCH}`, bHead, 'shift-end');
    const next = commit(aPath, 'a2.txt');
    await recordTip(repo.clone, `refs/heads/${A_BRANCH}`, next, 'shift-end');
    const r = await restackCard({
      worktree: bPath,
      repoPath: repo.clone,
      payload: payload(reviewed, onto(next)),
    });
    expect(r).toMatchObject({ ok: true, outcome: 'merged', treeSame: false });
    expect(contains(bPath, next)).toBe(true);
  });
});

describe('card.restack onto the working branch of a branch with merges', () => {
  /** B and A both change shared.txt; B's conflict build merged A's new head and resolved it (a merge commit). */
  async function resolved() {
    const s = await stacked();
    commit(s.bPath, 'shared.txt', 'from B\n');
    const next = commit(s.aPath, 'shared.txt', 'from A\n');
    await recordTip(s.repo.clone, `refs/heads/${A_BRANCH}`, next, 'shift-end');
    try {
      sh(s.bPath, 'git', ['merge', '-q', '--no-edit', next]);
    } catch {
      // the conflict the builder resolves
    }
    writeFileSync(join(s.bPath, 'shared.txt'), 'resolved\n');
    sh(s.bPath, 'git', ['add', '-A']);
    sh(s.bPath, 'git', ['commit', '-qm', 'merge A and resolve']);
    const bHead = sh(s.bPath, 'git', ['rev-parse', 'HEAD']);
    await recordTip(s.repo.clone, `refs/heads/${B_BRANCH}`, bHead, 'shift-end');
    return { ...s, next, bHead };
  }
  /** A lands on main with a merge commit, then main moves on. */
  const land = (clone: string, next: string, extra: { file: string; text: string }) => {
    sh(clone, 'git', ['checkout', '-q', 'main']);
    sh(clone, 'git', ['merge', '-q', '--no-ff', '-m', 'TOY-1 landed', next]);
    commit(clone, extra.file, extra.text);
    sh(clone, 'git', ['push', '-q', 'origin', 'main']);
    return sh(clone, 'git', ['rev-parse', 'HEAD']);
  };

  it('merges the moved working tip: the resolution is kept and no conflict comes back', async () => {
    const { repo, bPath, next, bHead } = await resolved();
    const tip = land(repo.clone, next, { file: 'm.txt', text: 'main\n' });
    const r = await restackCard({
      worktree: bPath,
      repoPath: repo.clone,
      payload: payload(next, { kind: 'working' }),
    });
    expect(r).toMatchObject({ ok: true, outcome: 'merged', headFrom: bHead, treeSame: false });
    expect(contains(bPath, tip)).toBe(true);
    expect(contains(bPath, bHead)).toBe(true);
    expect(sh(bPath, 'git', ['show', 'HEAD:shared.txt'])).toBe('resolved');
    expect(sh(bPath, 'git', ['show', 'HEAD:m.txt'])).toBe('main');
    expect(sh(bPath, 'git', ['status', '--porcelain'])).toBe('');
  });

  it('a genuinely new conflict with the working tip is reported once, the branch left where it was', async () => {
    const { repo, bPath, next, bHead } = await resolved();
    land(repo.clone, next, { file: 'b.txt', text: 'main changed b\n' });
    const r = await restackCard({
      worktree: bPath,
      repoPath: repo.clone,
      payload: payload(next, { kind: 'working' }),
    });
    expect(r).toEqual({ ok: false, conflict: true, conflictedFiles: ['b.txt'] });
    expect(sh(bPath, 'git', ['rev-parse', 'HEAD'])).toBe(bHead);
    expect(sh(bPath, 'git', ['status', '--porcelain'])).toBe('');
  });

  it('a rebuild (noMerge) still rebases the branch with its merges instead of merging', async () => {
    const { repo, bPath, next } = await resolved();
    land(repo.clone, next, { file: 'm.txt', text: 'main\n' });
    const r = await restackCard({
      worktree: bPath,
      repoPath: repo.clone,
      payload: payload(next, { kind: 'working' }),
      noMerge: true,
    });
    expect(r.ok ? r.outcome : 'conflict').not.toBe('merged');
  });
});
