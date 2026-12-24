import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { holdWorktree, withWorktreeHeld } from '../src/adapters/sandbox-placeholders.ts';
import { sweepWorktrees } from '../src/git/sweep.ts';
import { worktreeRemovalRefusal } from '../src/git/worktree-guard.ts';
import { removeWorktree } from '../src/git/worktrees.ts';
import { cleanupTmp, makeRepo, sh, tmp } from './helpers.ts';

cleanupTmp();

/** A card worktree at `<worktrees>/<proj>/<ref>` on a fresh branch of the clone, from origin's main. */
function setup(ref = 'TOY-1') {
  const repo = makeRepo();
  const worktrees = join(tmp(), 'worktrees');
  const path = join(worktrees, 'TOY-aaaaaaaa', ref);
  mkdirSync(join(worktrees, 'TOY-aaaaaaaa'), { recursive: true });
  sh(repo.clone, 'git', ['worktree', 'add', '-b', `guildwise/${ref.toLowerCase()}`, path, 'main']);
  return { repo, worktrees, path };
}

const commit = (cwd: string, file: string, text: string) => {
  writeFileSync(join(cwd, file), text);
  sh(cwd, 'git', ['add', '-A']);
  sh(cwd, 'git', ['commit', '-m', `add ${file}`]);
};

const refusal = (path: string, worktrees: string, over: Record<string, unknown> = {}) =>
  worktreeRemovalRefusal({ path, roots: [worktrees], cardFinished: true, wb: 'main', ...over });

describe('worktree removal guard', () => {
  it('lets a clean worktree of a finished card whose commits are on origin go', async () => {
    const { path, worktrees } = setup();
    expect(await refusal(path, worktrees)).toBeNull();
  });

  it('refuses a worktree a running shift holds (the registry) and one in the busy list', async () => {
    const { path, worktrees } = setup();
    const release = holdWorktree(path, 'shift-1');
    try {
      expect(await refusal(path, worktrees)).toMatchObject({ rule: 'held_by_shift', needsPerson: false });
    } finally {
      release();
    }
    // the runner's own hold (the removal itself) is not a shift
    await withWorktreeHeld(path, 'remove', async () => expect(await refusal(path, worktrees)).toBeNull());
  });

  it('refuses a worktree of a shift about to resume (passed as busy)', async () => {
    const { path, worktrees } = setup();
    expect(await refusal(path, worktrees, { busyPaths: [path] })).toMatchObject({ rule: 'held_by_shift' });
  });

  it('refuses while the card is not finished', async () => {
    const { path, worktrees } = setup();
    expect(await refusal(path, worktrees, { cardFinished: false })).toMatchObject({
      rule: 'card_not_finished',
    });
  });

  it('refuses uncommitted work: a modified and an untracked file', async () => {
    const { path, worktrees } = setup();
    writeFileSync(join(path, 'README.md'), '# changed\n');
    writeFileSync(join(path, 'new.txt'), 'new');
    const r = await refusal(path, worktrees);
    expect(r).toMatchObject({ rule: 'uncommitted', needsPerson: true });
    expect(r?.detail).toContain('README.md');
    expect(r?.detail).toContain('new.txt');
  });

  it('fails closed when git status cannot be read', async () => {
    const { path, worktrees } = setup();
    // a broken .git pointer: git status fails in the folder
    chmodSync(join(path, '.git'), 0o644);
    writeFileSync(join(path, '.git'), 'gitdir: /nonexistent/worktree\n');
    const r = await refusal(path, worktrees);
    expect(r?.rule).toBe('status_unreadable');
  });

  it('refuses commits on an attached branch that are not on origin', async () => {
    const { path, worktrees } = setup();
    commit(path, 'work.txt', 'only here');
    const r = await refusal(path, worktrees);
    expect(r).toMatchObject({ rule: 'unpushed', needsPerson: true });
    expect(r?.detail).toContain('add work.txt');
  });

  it('refuses a detached HEAD with a commit on no branch (the lost-work shape)', async () => {
    const { path, worktrees } = setup();
    sh(path, 'git', ['checkout', '--detach']);
    commit(path, 'detached.txt', 'on no branch');
    expect(await refusal(path, worktrees)).toMatchObject({ rule: 'unpushed' });
  });

  it('lets commits go that are pushed to origin, or whose patch is already in origin main', async () => {
    const { path, worktrees, repo } = setup();
    commit(path, 'work.txt', 'pushed');
    sh(path, 'git', ['push', 'origin', 'HEAD:refs/heads/guildwise/toy-1']);
    expect(await refusal(path, worktrees)).toBeNull();
    // a second commit cherry-picked into main on origin
    commit(path, 'more.txt', 'picked');
    const sha = sh(path, 'git', ['rev-parse', 'HEAD']).trim();
    sh(repo.clone, 'git', ['cherry-pick', sha]);
    sh(repo.clone, 'git', ['push', 'origin', 'main']);
    expect(await refusal(path, worktrees)).toBeNull();
  });

  it('a run environment checkout (detached) may go when a local branch holds its commits; a card worktree may not', async () => {
    const { path, worktrees } = setup();
    commit(path, 'work.txt', 'on the local card branch only');
    sh(path, 'git', ['checkout', '--detach']);
    expect(await refusal(path, worktrees)).toMatchObject({ rule: 'unpushed' });
    expect(await refusal(path, worktrees, { localBranchesKeep: true })).toBeNull();
  });

  it('fails closed when origin cannot be read', async () => {
    const { path, worktrees, repo } = setup();
    commit(path, 'work.txt', 'x');
    sh(repo.clone, 'git', ['remote', 'set-url', 'origin', join(tmp(), 'gone.git')]);
    expect(await refusal(path, worktrees)).toMatchObject({ rule: 'origin_unreadable', needsPerson: false });
  });

  it('refuses a folder outside the worktree roots and a protected branch', async () => {
    const { path, worktrees, repo } = setup();
    expect(await refusal(repo.clone, worktrees)).toMatchObject({ rule: 'outside_roots' });
    sh(path, 'git', ['checkout', '-b', 'release/1.0']);
    expect(await refusal(path, worktrees)).toMatchObject({ rule: 'protected' });
  });
});

describe('every removal path uses the guard', () => {
  it('worktree.remove (removeWorktree with a guard) keeps a dirty cancelled card worktree', async () => {
    const { path, worktrees } = setup();
    writeFileSync(join(path, 'wip.txt'), 'unsaved');
    const r = await removeWorktree({
      path,
      roots: [worktrees],
      branchName: 'guildwise/toy-1',
      deleteBranch: true,
      guard: { cardFinished: true },
    });
    expect(r).toMatchObject({ removed: false, branchDeleted: false, refused: { rule: 'uncommitted' } });
    expect(existsSync(join(path, 'wip.txt'))).toBe(true);
  });

  it('worktree.remove keeps unpushed commits and removes a clean pushed worktree', async () => {
    const { path, worktrees } = setup();
    commit(path, 'work.txt', 'only here');
    const kept = await removeWorktree({ path, roots: [worktrees], guard: { cardFinished: true } });
    expect(kept.refused?.rule).toBe('unpushed');
    expect(existsSync(path)).toBe(true);
    sh(path, 'git', ['push', 'origin', 'HEAD:refs/heads/guildwise/toy-1']);
    const gone = await removeWorktree({ path, roots: [worktrees], guard: { cardFinished: true } });
    expect(gone).toMatchObject({ removed: true });
    expect(existsSync(path)).toBe(false);
  });

  it('the stale sweep reports a refused worktree with unpushed commits and keeps it', async () => {
    const { path, worktrees, repo } = setup();
    commit(path, 'work.txt', 'only here');
    const r = await sweepWorktrees({
      worktreesDir: worktrees,
      liveOf: async () => new Set(),
      repoPaths: [repo.clone],
    });
    expect(r.removed).toEqual([]);
    expect(r.refused?.[0]).toMatchObject({ kind: 'worktree', path, rule: 'unpushed', needsPerson: true });
    expect(existsSync(path)).toBe(true);
  });

  it('the stale sweep fails closed on an unreadable status (it used to treat it as clean)', async () => {
    const { path, worktrees } = setup();
    writeFileSync(join(path, '.git'), `gitdir: ${join(tmp(), 'missing')}\n`);
    const r = await sweepWorktrees({ worktreesDir: worktrees, liveOf: async () => new Set() });
    expect(r.removed).not.toContain(path);
    expect(existsSync(path)).toBe(true);
  });
});
