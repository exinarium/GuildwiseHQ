import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { architectMergeMain } from '../src/git/architect-git.ts';
import { git } from '../src/git/git.ts';
import { withRepoLock } from '../src/git/repo-lock.ts';
import { abortMerge, mergeInProgress, mergeMainIntoCard, syncMainIntoWorking } from '../src/git/sync-main.ts';
import { ensureWorktree } from '../src/git/worktrees.ts';
import { outsideScope, writeScopeFor } from '../src/sandbox/write-scope.ts';
import { mainSyncNote } from '../src/shifts/supervisor.ts';
import { cleanupTmp, makeRepo, sh, tmp } from './helpers.ts';

cleanupTmp();

const REPO_ID = '019e3f6a-7b1c-7a2d-8c3e-0123456789a1';

/** origin with `main` and a `work` branch cut from it, plus a second clone other people push from. */
function setup() {
  const repo = makeRepo();
  sh(repo.clone, 'git', ['checkout', '-b', 'work']);
  sh(repo.clone, 'git', ['push', '-u', 'origin', 'work']);
  sh(repo.clone, 'git', ['checkout', 'main']);
  const other = join(tmp(), 'other');
  sh(repo.root, 'git', ['clone', repo.origin, other]);
  sh(other, 'git', ['checkout', 'main']);
  const push = (branch: string, file: string, text: string, message: string) => {
    sh(other, 'git', ['fetch', 'origin']);
    sh(other, 'git', ['checkout', branch]);
    sh(other, 'git', ['reset', '--hard', `origin/${branch}`]);
    mkdirSync(join(other, file, '..'), { recursive: true });
    writeFileSync(join(other, file), text);
    sh(other, 'git', ['add', '-A']);
    sh(other, 'git', ['commit', '-m', message]);
    sh(other, 'git', ['push', 'origin', branch]);
  };
  const input = (over = {}) => ({
    repoPath: repo.clone,
    mainBranch: 'main',
    workingBranch: 'work',
    ref: 'TOY-1',
    integrationDir: join(tmp(), 'integration'),
    ...over,
  });
  const cardWorktree = async () => {
    const path = join(tmp(), 'wt');
    const w = await ensureWorktree({
      repoPath: repo.clone,
      roots: ['/'],
      spec: {
        mode: 'create',
        repoId: REPO_ID,
        remoteUrlNormalized: repo.remoteNormalized,
        baseBranch: 'work',
        branchName: 'aom/toy-1-x',
      },
      defaultPath: path,
    });
    return { path, w };
  };
  return { repo, other, push, input, cardWorktree };
}

const originFile = (repo: { origin: string }, branch: string, file: string) =>
  sh(repo.origin, 'git', ['show', `${branch}:${file}`]);

describe('merge latest main first: into the working branch', () => {
  it('merges origin/main into the working branch, pushes it, and the card branch is cut from it', async () => {
    const t = setup();
    t.push('main', 'main-only.txt', 'from main\n', 'main moves');
    const out = await syncMainIntoWorking(t.input());
    expect(out.kind).toBe('merged_into_working');
    // pushed: origin/work has main's file and a merge commit
    expect(originFile(t.repo, 'work', 'main-only.txt')).toBe('from main');
    expect(sh(t.repo.origin, 'git', ['log', '-1', '--format=%s', 'work'])).toBe('Merge main into work');
    expect(out.kind === 'merged_into_working' && out.commit).toBe(
      sh(t.repo.origin, 'git', ['rev-parse', 'work']),
    );
    // the card branch is cut from the new working branch
    const { path } = await t.cardWorktree();
    expect(readFileSync(join(path, 'main-only.txt'), 'utf8')).toBe('from main\n');
    // the throwaway integration worktree is gone
    expect(sh(t.repo.clone, 'git', ['worktree', 'list'])).not.toContain('aom-integration');
  });

  it('does nothing when main is already in the working branch, or main is the working branch', async () => {
    const t = setup();
    expect((await syncMainIntoWorking(t.input())).kind).toBe('nothing');
    t.push('main', 'm.txt', 'm\n', 'main moves');
    expect((await syncMainIntoWorking(t.input({ workingBranch: 'main' }))).kind).toBe('nothing');
    // the working branch ahead of main (a card landed there) with nothing new in main is also nothing to do
    t.push('work', 'w.txt', 'w\n', 'work moves');
    sh(t.repo.origin, 'git', [
      'update-ref',
      'refs/heads/main',
      sh(t.repo.origin, 'git', ['rev-parse', 'work']),
    ]);
    expect((await syncMainIntoWorking(t.input())).kind).toBe('nothing');
  });

  it('does nothing without a remote or when a branch is not on origin', async () => {
    const t = setup();
    t.push('main', 'm.txt', 'm\n', 'main moves');
    expect((await syncMainIntoWorking(t.input({ workingBranch: 'not-there' }))).kind).toBe('nothing');
    const lonely = tmp();
    sh(lonely, 'git', ['init', '-b', 'main']);
    expect((await syncMainIntoWorking(t.input({ repoPath: lonely }))).kind).toBe('nothing');
  });

  it('resolves an unset main branch from origin/HEAD', async () => {
    const t = setup();
    t.push('main', 'm.txt', 'm\n', 'main moves');
    sh(t.repo.clone, 'git', ['remote', 'set-head', 'origin', 'main']);
    const out = await syncMainIntoWorking(t.input({ mainBranch: undefined }));
    expect(out.kind).toBe('merged_into_working');
  });

  it('retries once when the working branch moved while merging', async () => {
    const t = setup();
    t.push('main', 'main-only.txt', 'from main\n', 'main moves');
    let calls = 0;
    // The credentials callback runs right before each push: the first time somebody else pushes to the working branch.
    const auth = async () => {
      calls++;
      if (calls === 1) t.push('work', 'raced.txt', 'raced\n', 'work moves under us');
      return { args: [], env: {} };
    };
    const out = await syncMainIntoWorking(t.input({ auth }));
    expect(out.kind).toBe('merged_into_working');
    expect(calls).toBe(2);
    expect(originFile(t.repo, 'work', 'raced.txt')).toBe('raced');
    expect(originFile(t.repo, 'work', 'main-only.txt')).toBe('from main');
  });

  it('falls back to the card branch when the working branch is protected; origin is untouched', async () => {
    const t = setup();
    t.push('main', 'main-only.txt', 'from main\n', 'main moves');
    const hook = join(t.repo.origin, 'hooks', 'pre-receive');
    writeFileSync(
      hook,
      '#!/bin/sh\nwhile read old new ref; do if [ "$ref" = "refs/heads/work" ]; then echo "protected branch: GH006 changes must be made through a pull request" >&2; exit 1; fi; done\n',
    );
    chmodSync(hook, 0o755);
    const before = sh(t.repo.origin, 'git', ['rev-parse', 'work']);
    const out = await syncMainIntoWorking(t.input());
    expect(out).toMatchObject({ kind: 'needs_card_merge', reason: 'protected' });
    expect(sh(t.repo.origin, 'git', ['rev-parse', 'work'])).toBe(before);
    // the card branch takes the merge instead
    const { path } = await t.cardWorktree();
    const r = await mergeMainIntoCard(path, { mainBranch: 'main', ref: 'TOY-1' });
    expect(r).toMatchObject({ result: 'merged_into_card' });
    expect(readFileSync(join(path, 'main-only.txt'), 'utf8')).toBe('from main\n');
    expect(sh(path, 'git', ['log', '-1', '--format=%s'])).toBe('Merge main into the card branch');
  });

  it('a conflict leaves the working branch alone; the merge is left in the card worktree, or aborted', async () => {
    const t = setup();
    t.push('work', 'shared.txt', 'work side\n', 'work edits shared');
    t.push('main', 'shared.txt', 'main side\n', 'main edits shared');
    const before = sh(t.repo.origin, 'git', ['rev-parse', 'work']);
    const out = await syncMainIntoWorking(t.input());
    expect(out).toMatchObject({ kind: 'needs_card_merge', reason: 'conflict', files: ['shared.txt'] });
    expect(sh(t.repo.origin, 'git', ['rev-parse', 'work'])).toBe(before);
    expect(sh(t.repo.clone, 'git', ['worktree', 'list'])).not.toContain('aom-integration');

    const { path } = await t.cardWorktree();
    const r = await mergeMainIntoCard(path, { mainBranch: 'main', ref: 'TOY-1' });
    expect(r).toMatchObject({ result: 'conflict_in_card', files: ['shared.txt'] });
    expect(await mergeInProgress(path)).toBe(true);
    expect(readFileSync(join(path, 'shared.txt'), 'utf8')).toContain('<<<<<<<');
    // nobody can resolve it (a builder holds the shift): the merge is aborted and the tree is clean again
    await abortMerge(path);
    expect(await mergeInProgress(path)).toBe(false);
    expect(sh(path, 'git', ['status', '--porcelain'])).toBe('');
  });
});

describe('gate-fixes-4 T4: merge-main refuses a card branch carrying commits only on the local base branch', () => {
  for (const where of ['work', 'main'] as const)
    it(`a hand commit on the local ${where} in the card: error naming it, the branch unmoved`, async () => {
      const t = setup();
      t.push('main', 'main-only.txt', 'from main\n', 'main moves');
      const { path } = await t.cardWorktree();
      // a hand commit on the clone's local <where> (never pushed), which the card branch took in
      sh(t.repo.clone, 'git', ['checkout', '-q', where]);
      writeFileSync(join(t.repo.clone, 'HAND.md'), 'hand\n');
      sh(t.repo.clone, 'git', ['add', '-A']);
      sh(t.repo.clone, 'git', ['commit', '-qm', `hand commit on ${where}`]);
      sh(t.repo.clone, 'git', ['checkout', '-q', 'main']);
      sh(path, 'git', [
        'merge',
        '-q',
        '--no-edit',
        where === 'work' ? 'work' : sh(t.repo.clone, 'git', ['rev-parse', 'main']),
      ]);
      const before = sh(path, 'git', ['rev-parse', 'HEAD']);
      const r = await mergeMainIntoCard(path, { mainBranch: 'main', baseBranch: 'work', ref: 'TOY-1' });
      expect(r).toMatchObject({
        error: expect.stringMatching(new RegExp(`hand commit on ${where}.*only on this clone's local`)),
      });
      expect(sh(path, 'git', ['rev-parse', 'HEAD'])).toBe(before);
      expect(existsSync(join(path, 'main-only.txt'))).toBe(false);
    });
});

describe('repo lock', () => {
  it('runs calls for one clone one after the other, in order', async () => {
    const order: string[] = [];
    const slow = withRepoLock('/tmp/some-clone', async () => {
      order.push('a:start');
      await new Promise((r) => setTimeout(r, 50));
      order.push('a:end');
    });
    const fast = withRepoLock('/tmp/some-clone', async () => {
      order.push('b');
    });
    const other = withRepoLock('/tmp/another-clone', async () => {
      order.push('c');
    });
    await Promise.all([slow, fast, other]);
    expect(order.indexOf('a:end')).toBeLessThan(order.indexOf('b'));
    expect(order.indexOf('c')).toBeLessThan(order.indexOf('a:end')); // another clone does not wait
  });

  it('a failing call does not block the next one', async () => {
    await expect(withRepoLock('/tmp/x', async () => Promise.reject(new Error('boom')))).rejects.toThrow(
      'boom',
    );
    await expect(withRepoLock('/tmp/x', async () => 'fine')).resolves.toBe('fine');
  });
});

describe('integration worktree hygiene', () => {
  it('leaves no temporary branch behind', async () => {
    const t = setup();
    t.push('main', 'm.txt', 'm\n', 'main moves');
    await syncMainIntoWorking(t.input());
    const branches = (
      await git(t.repo.clone, ['branch', '--list', 'aom-integration/*', 'guildwise/integration/*'])
    ).stdout.trim();
    expect(branches).toBe('');
    expect(existsSync(join(t.input().integrationDir, 'TOY-1-sync'))).toBe(false);
  });
});

describe('path-limited edit: a merge of main that conflicts outside the write scope is undone', () => {
  /** card branch and main both change `src/a.ts`, `docs/x.md` and the link `link` (each side differently) */
  async function conflicted(o: { src?: boolean; link?: boolean } = {}) {
    const t = setup();
    const both = (branch: string, side: string) => {
      if (o.src !== false) t.push(branch, 'src/a.ts', `${side}\n`, `${branch} edits a.ts`);
      t.push(branch, 'docs/x.md', `${side}\n`, `${branch} edits x.md`);
    };
    // the shared ancestor has the files, so both sides change them
    t.push('main', 'docs/x.md', 'base\n', 'base');
    if (o.src !== false) t.push('main', 'src/a.ts', 'base\n', 'base');
    sh(t.repo.clone, 'git', ['fetch', 'origin']);
    sh(t.repo.clone, 'git', ['push', 'origin', 'refs/remotes/origin/main:refs/heads/work']);
    if (o.link) {
      sh(t.other, 'git', ['fetch', 'origin']);
      sh(t.other, 'git', ['checkout', 'main']);
      sh(t.other, 'git', ['reset', '--hard', 'origin/main']);
      sh(t.other, 'ln', ['-s', 'base-target', 'link']);
      sh(t.other, 'git', ['add', 'link']);
      sh(t.other, 'git', ['commit', '-m', 'link']);
      sh(t.other, 'git', ['push', 'origin', 'main', 'main:work', '--force']);
    }
    both('work', 'card side');
    if (o.link) {
      sh(t.other, 'git', ['checkout', 'work']);
      sh(t.other, 'ln', ['-sfn', 'work-target', 'link']);
      sh(t.other, 'git', ['commit', '-am', 'work link']);
      sh(t.other, 'git', ['push', 'origin', 'work']);
    }
    both('main', 'main side');
    if (o.link) {
      sh(t.other, 'git', ['checkout', 'main']);
      sh(t.other, 'ln', ['-sfn', 'main-target', 'link']);
      sh(t.other, 'git', ['commit', '-am', 'main link']);
      sh(t.other, 'git', ['push', 'origin', 'main']);
    }
    const { path } = await t.cardWorktree();
    return { t, path, head: sh(path, 'git', ['rev-parse', 'HEAD']) };
  }

  const expectUndone = async (path: string, head: string) => {
    expect(sh(path, 'git', ['rev-parse', 'HEAD'])).toBe(head);
    expect(await mergeInProgress(path)).toBe(false);
    expect(sh(path, 'git', ['diff', '--name-only', '--diff-filter=U'])).toBe('');
    expect(sh(path, 'git', ['status', '--porcelain'])).toBe('');
    expect(readFileSync(join(path, 'src/a.ts'), 'utf8')).toBe('card side\n');
    expect((await git(path, ['grep', '-n', '<<<<<<<'])).stdout).toBe('');
  };

  it('mid-shift: a conflict outside the running scope is undone, the worktree checked, the paths reported', async () => {
    const { path, head } = await conflicted();
    const scope = { dirs: [join(path, 'docs')], files: [] };
    const r = await mergeMainIntoCard(path, {
      mainBranch: 'main',
      ref: 'TOY-1',
      scopeCheck: (files) => outsideScope(path, scope, files),
    });
    expect(r).toMatchObject({
      result: 'aborted_out_of_scope',
      files: ['docs/x.md', 'src/a.ts'],
      outOfScope: ['src/a.ts'],
    });
    await expectUndone(path, head);
  });

  it('mid-shift: `aom git merge-main` refuses with the paths and records no main commit', async () => {
    const { path, head } = await conflicted();
    const recorded: string[] = [];
    const scope = { dirs: [join(path, 'docs')], files: [] };
    const r = await architectMergeMain({
      worktree: path,
      branchName: 'aom/toy-1-x',
      mainBranch: 'main',
      ref: 'TOY-1',
      recordMainSha: (sha) => recorded.push(sha),
      scopeCheck: (files) => outsideScope(path, scope, files),
    });
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toMatch(/cannot write \(src\/a\.ts\); it was undone/);
    expect(recorded).toEqual([]);
    await expectUndone(path, head);
  });

  it('a conflict only inside the scope, or with no scope, is left in place as before', async () => {
    const inside = await conflicted({ src: false });
    const scope = { dirs: [join(inside.path, 'docs')], files: [] };
    const r = await mergeMainIntoCard(inside.path, {
      mainBranch: 'main',
      ref: 'TOY-1',
      scopeCheck: (files) => outsideScope(inside.path, scope, files),
    });
    expect(r).toMatchObject({ result: 'conflict_in_card', files: ['docs/x.md'] });
    expect(await mergeInProgress(inside.path)).toBe(true);

    const none = await conflicted();
    const n = await mergeMainIntoCard(none.path, { mainBranch: 'main', ref: 'TOY-1' });
    expect(n).toMatchObject({ result: 'conflict_in_card', files: ['docs/x.md', 'src/a.ts'] });
    expect(await mergeInProgress(none.path)).toBe(true);
  });

  it('shift start: a conflicted regular code file joins the scope (the architect resolves it), as today', async () => {
    const { path } = await conflicted();
    const r = await mergeMainIntoCard(path, {
      mainBranch: 'main',
      ref: 'TOY-1',
      scopeCheck: (files) => {
        const sc = writeScopeFor(path, ['docs/**', '*.md'], { conflicted: files });
        return sc.ok ? outsideScope(path, sc.scope, files) : files;
      },
    });
    expect(r).toMatchObject({ result: 'conflict_in_card', files: ['docs/x.md', 'src/a.ts'] });
    expect(await mergeInProgress(path)).toBe(true);
  });

  it('shift start: a conflicted path that cannot be bound (a symlink) is undone', async () => {
    const { path, head } = await conflicted({ link: true });
    const r = await mergeMainIntoCard(path, {
      mainBranch: 'main',
      ref: 'TOY-1',
      scopeCheck: (files) => {
        const sc = writeScopeFor(path, ['docs/**', '*.md'], { conflicted: files });
        return sc.ok ? outsideScope(path, sc.scope, files) : files;
      },
    });
    expect(r).toMatchObject({ result: 'aborted_out_of_scope', outOfScope: ['link'] });
    await expectUndone(path, head);
  });
});

describe('path-limited edit: the report of a merge of main that was undone', () => {
  it('names the paths the session cannot write and says the merge was undone', () => {
    const note = mainSyncNote({ result: 'skipped_conflict', files: ['src/a.ts', 'link'] }, [
      'link',
      'docs/x.md',
    ]);
    expect(note).toContain('files you cannot write (link, docs/x.md)');
    expect(note).toContain('the merge was undone and the card branch is as before');
    // the in-scope conflicted file is not named as one it cannot write
    expect(note).not.toContain('src/a.ts');
  });

  it('without out-of-scope paths (or an empty list) the note is the one from before', () => {
    const before =
      '## Main branch\nThe latest main branch conflicts with the working branch; it was not merged.';
    expect(mainSyncNote({ result: 'skipped_conflict', files: ['a'] })).toBe(before);
    expect(mainSyncNote({ result: 'skipped_conflict', files: ['a'] }, [])).toBe(before);
  });
});
