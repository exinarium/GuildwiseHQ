import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  foreignPaths,
  halfDoneNote,
  operationInProgress,
  settleDidSomething,
  settleHalfDone,
} from '../src/git/half-done.ts';
import { autoCommit } from '../src/shifts/autocommit.ts';
import { cleanupTmp, sh, tmp } from './helpers.ts';

cleanupTmp();

const env = {
  GIT_AUTHOR_NAME: 'a',
  GIT_AUTHOR_EMAIL: 'a@x.test',
  GIT_COMMITTER_NAME: 'a',
  GIT_COMMITTER_EMAIL: 'a@x.test',
};

const write = (dir: string, path: string, body: string) => {
  mkdirSync(join(dir, path, '..'), { recursive: true });
  writeFileSync(join(dir, path), body);
};
const read = (dir: string, path: string) => readFileSync(join(dir, path), 'utf8');
const commitAll = (dir: string, msg: string) => {
  sh(dir, 'git', ['add', '-A']);
  sh(dir, 'git', ['commit', '-qm', msg]);
  return sh(dir, 'git', ['rev-parse', 'HEAD']);
};
/** git that may fail (a conflict): the exit is not thrown. */
const tryGit = (dir: string, args: string[]) => {
  try {
    execFileSync('git', args, { cwd: dir, stdio: 'ignore', env: { ...process.env, ...env } });
    return true;
  } catch {
    return false;
  }
};
const head = (dir: string) => sh(dir, 'git', ['rev-parse', 'HEAD']);
const filesOf = (dir: string, rev: string) =>
  sh(dir, 'git', ['show', '--name-only', '--format=', rev]).split('\n');

/**
 * main: a.txt, b.txt, scripts/run.sh. card (checked out): adds card.txt and changes a.txt. Then main moves on: changes
 * b.txt and adds scripts/new.sh (and a.txt too when `conflict`).
 */
function repo(o: { conflict?: boolean } = {}): { dir: string; cardTip: string; mainTip: string } {
  const dir = join(tmp(), 'r');
  mkdirSync(dir, { recursive: true });
  sh(dir, 'git', ['init', '-q', '-b', 'main']);
  sh(dir, 'git', ['config', 'user.name', 'a']);
  sh(dir, 'git', ['config', 'user.email', 'a@x.test']);
  write(dir, 'a.txt', 'a base\n');
  write(dir, 'b.txt', 'b base\n');
  write(dir, 'scripts/run.sh', 'run\n');
  commitAll(dir, 'initial');
  sh(dir, 'git', ['checkout', '-qb', 'card']);
  write(dir, 'card.txt', 'card\n');
  write(dir, 'a.txt', 'a card\n');
  const cardTip = commitAll(dir, 'card work');
  sh(dir, 'git', ['checkout', '-q', 'main']);
  write(dir, 'b.txt', 'b main\n');
  write(dir, 'scripts/new.sh', 'new\n');
  if (o.conflict) write(dir, 'a.txt', 'a main\n');
  const mainTip = commitAll(dir, 'main moves on');
  sh(dir, 'git', ['checkout', '-q', 'card']);
  return { dir, cardTip, mainTip };
}

const settle = (dir: string, keepMerge = false) =>
  settleHalfDone(dir, { branch: 'card', sources: [{ sha: 'main' }], keepMerge, shiftId: 'abcdef1234567890' });

describe('operationInProgress', () => {
  it('is null on a clean branch and names a rebase stopped on a conflict, with its new base', async () => {
    const { dir, mainTip } = repo({ conflict: true });
    expect(await operationInProgress(dir)).toBeNull();
    expect(tryGit(dir, ['rebase', 'main'])).toBe(false);
    expect(await operationInProgress(dir)).toEqual({ op: 'rebase', target: mainTip });
  });

  it('names a merge, a cherry-pick and a revert in progress', async () => {
    const m = repo({ conflict: true });
    expect(tryGit(m.dir, ['merge', 'main'])).toBe(false);
    expect(await operationInProgress(m.dir)).toEqual({ op: 'merge', target: m.mainTip });
    const c = repo({ conflict: true });
    expect(tryGit(c.dir, ['cherry-pick', 'main'])).toBe(false);
    expect((await operationInProgress(c.dir))?.op).toBe('cherry-pick');
    const r = repo();
    const first = r.cardTip;
    write(r.dir, 'a.txt', 'a card again\n');
    commitAll(r.dir, 'more card work');
    expect(tryGit(r.dir, ['revert', '--no-edit', first])).toBe(false);
    expect(await operationInProgress(r.dir)).toEqual({ op: 'revert', target: first });
  });
});

describe('settleHalfDone: an operation in progress (AC1, AC2)', () => {
  it('aborts a rebase stopped on a conflict: branch on its old commit, the agent file kept, nothing of main', async () => {
    const { dir, cardTip } = repo({ conflict: true });
    expect(tryGit(dir, ['rebase', 'main'])).toBe(false);
    write(dir, 'mine.txt', 'my own work\n');
    const r = await settle(dir);
    expect(r.problems).toEqual([]);
    expect(r.operation).toBe('rebase');
    expect(r.aborted).toBe(true);
    expect(await operationInProgress(dir)).toBeNull();
    expect(sh(dir, 'git', ['symbolic-ref', 'HEAD'])).toBe('refs/heads/card');
    expect(head(dir)).toBe(cardTip);
    expect(existsSync(join(dir, 'scripts/new.sh'))).toBe(false);
    expect(read(dir, 'mine.txt')).toBe('my own work\n');
    // the worktree as it was is kept, with the agent's file
    expect(r.keptAt).toMatch(/^refs\/guildwise\/set-aside\/abcdef12\/card-[0-9a-f]{10}$/);
    expect(sh(dir, 'git', ['show', `${r.keptAt}:mine.txt`])).toBe('my own work');
    // the leftovers commit then holds only the agent's file
    const ac = await autoCommit({ worktree: dir, env, foreignSources: [{ sha: 'main' }] });
    expect(ac.committed).toBe(true);
    expect(filesOf(dir, 'HEAD')).toEqual(['mine.txt']);
    expect(sh(dir, 'git', ['log', '--format=%s', '-1'])).toBe('Work in progress');
  });

  it('aborts a conflicted merge and keeps the agent edit of another file (test plan 3)', async () => {
    const { dir, cardTip } = repo({ conflict: true });
    write(dir, 'card.txt', 'card edited by the agent\n');
    expect(tryGit(dir, ['merge', 'main'])).toBe(false);
    const r = await settle(dir);
    expect(r).toMatchObject({ operation: 'merge', aborted: true, problems: [] });
    expect(await operationInProgress(dir)).toBeNull();
    expect(head(dir)).toBe(cardTip);
    expect(read(dir, 'card.txt')).toBe('card edited by the agent\n');
    expect(read(dir, 'b.txt')).toBe('b base\n');
    const ac = await autoCommit({ worktree: dir, env, foreignSources: [{ sha: 'main' }] });
    expect(ac.committed).toBe(true);
    expect(filesOf(dir, 'HEAD')).toEqual(['card.txt']);
  });

  it('aborts a cherry-pick and a revert in progress', async () => {
    const c = repo({ conflict: true });
    expect(tryGit(c.dir, ['cherry-pick', 'main'])).toBe(false);
    expect(await settle(c.dir)).toMatchObject({ operation: 'cherry-pick', aborted: true, problems: [] });
    expect(await operationInProgress(c.dir)).toBeNull();
    expect(head(c.dir)).toBe(c.cardTip);
    expect(existsSync(join(c.dir, 'scripts/new.sh'))).toBe(false);
    const r = repo();
    write(r.dir, 'a.txt', 'a card again\n');
    const tip = commitAll(r.dir, 'more card work');
    expect(tryGit(r.dir, ['revert', '--no-edit', r.cardTip])).toBe(false);
    expect(await settle(r.dir)).toMatchObject({ operation: 'revert', aborted: true, problems: [] });
    expect(head(r.dir)).toBe(tip);
    expect(read(r.dir, 'a.txt')).toBe('a card again\n');
  });

  it('keeps the architect merge of the main branch when keepMerge is set', async () => {
    const { dir } = repo({ conflict: true });
    expect(tryGit(dir, ['merge', 'main'])).toBe(false);
    const r = await settle(dir, true);
    expect(settleDidSomething(r)).toBe(false);
    expect(r.keptAt).toBeUndefined();
    expect((await operationInProgress(dir))?.op).toBe('merge');
  });
});

describe('settleHalfDone: files a failed rebase left without any state (the read-only folder case)', () => {
  /** What a checkout onto main that stopped part way leaves: main's files in the tree, HEAD and the index on card. */
  const failedCheckout = (dir: string) => {
    sh(dir, 'git', ['checkout', 'main', '--', 'b.txt', 'scripts/new.sh', 'a.txt']);
    sh(dir, 'git', ['reset', '-q']);
  };

  it('finds the foreign paths (main changed them; the card change undone counts once main has one)', async () => {
    const { dir } = repo();
    failedCheckout(dir);
    write(dir, 'card.txt', 'card edited by the agent\n');
    const f = await foreignPaths(dir, [{ sha: 'main' }], []);
    expect(f.map((x) => [x.path, x.kind, x.strong])).toEqual([
      ['a.txt', 'modified', false],
      ['b.txt', 'modified', true],
      ['scripts/new.sh', 'added', true],
    ]);
  });

  it('autoCommit refuses them as foreign_content and changes nothing', async () => {
    const { dir, cardTip } = repo();
    failedCheckout(dir);
    const ac = await autoCommit({ worktree: dir, env, foreignSources: [{ sha: 'main' }] });
    expect(ac.refused?.reason).toBe('foreign_content');
    expect(ac.refused?.paths).toEqual(['a.txt', 'b.txt', 'scripts/new.sh']);
    expect(head(dir)).toBe(cardTip);
    expect(read(dir, 'b.txt')).toBe('b main\n');
  });

  it('settles them: restored and removed, the agent work kept and then committed alone', async () => {
    const { dir, cardTip } = repo();
    failedCheckout(dir);
    write(dir, 'card.txt', 'card edited by the agent\n');
    write(dir, 'mine.txt', 'mine\n');
    const r = await settle(dir);
    expect(r.problems).toEqual([]);
    expect(r.operation).toBeUndefined();
    expect(r.setAside.map((x) => x.path)).toEqual(['a.txt', 'b.txt', 'scripts/new.sh']);
    expect(r.keptAt).toBeTruthy();
    expect(sh(dir, 'git', ['show', `${r.keptAt}:scripts/new.sh`])).toBe('new');
    expect(read(dir, 'a.txt')).toBe('a card\n');
    expect(read(dir, 'b.txt')).toBe('b base\n');
    expect(existsSync(join(dir, 'scripts/new.sh'))).toBe(false);
    expect(existsSync(join(dir, 'scripts/run.sh'))).toBe(true);
    expect(head(dir)).toBe(cardTip);
    const ac = await autoCommit({ worktree: dir, env, foreignSources: [{ sha: 'main' }] });
    expect(ac.committed).toBe(true);
    expect(filesOf(dir, 'HEAD').sort()).toEqual(['card.txt', 'mine.txt']);
    const note = halfDoneNote(r, { branch: 'card', where: 'shift_end', shiftId: 'abcdef1234567890' });
    expect(note).toContain('At the end of shift abcdef12');
    expect(note).toContain('`scripts/new.sh` (added)');
    expect(note).toContain(r.keptAt as string);
  });
});

describe('a clean worktree with ordinary changes (AC3)', () => {
  it('settle does nothing and keeps nothing; the Work in progress commit is made as today', async () => {
    const { dir } = repo();
    write(dir, 'card.txt', 'more card\n');
    write(dir, 'new.txt', 'n\n');
    const r = await settle(dir);
    expect(settleDidSomething(r)).toBe(false);
    expect(r.keptAt).toBeUndefined();
    expect(sh(dir, 'git', ['for-each-ref', 'refs/guildwise'])).toBe('');
    const ac = await autoCommit({ worktree: dir, env, foreignSources: [{ sha: 'main' }] });
    expect(ac.committed).toBe(true);
    expect(filesOf(dir, 'HEAD').sort()).toEqual(['card.txt', 'new.txt']);
  });

  it('an agent setting its own change back to the base version is not foreign', async () => {
    const { dir } = repo();
    write(dir, 'a.txt', 'a base\n');
    expect(await foreignPaths(dir, [{ sha: 'main' }], [])).toEqual([]);
    const ac = await autoCommit({ worktree: dir, env, foreignSources: [{ sha: 'main' }] });
    expect(ac.committed).toBe(true);
  });

  it('a source already in the branch is skipped', async () => {
    const { dir } = repo();
    sh(dir, 'git', ['merge', '-q', '--no-edit', 'main']);
    write(dir, 'b.txt', 'b main\n');
    expect(await foreignPaths(dir, [{ sha: 'main' }], [])).toEqual([]);
  });
});

describe('autoCommit and an operation in progress', () => {
  it('refuses during a rebase and changes nothing', async () => {
    const { dir } = repo({ conflict: true });
    expect(tryGit(dir, ['rebase', 'main'])).toBe(false);
    const before = head(dir);
    const ac = await autoCommit({ worktree: dir, env });
    expect(ac.refused).toMatchObject({ reason: 'operation_in_progress', operation: 'rebase' });
    expect(head(dir)).toBe(before);
    expect((await operationInProgress(dir))?.op).toBe('rebase');
  });

  it('a merge waits by default (merge_pending) and is refused with mergeWaits false', async () => {
    const { dir } = repo({ conflict: true });
    expect(tryGit(dir, ['merge', 'main'])).toBe(false);
    expect(await autoCommit({ worktree: dir, env })).toEqual({ committed: false, skipped: 'merge_pending' });
    const ac = await autoCommit({ worktree: dir, env, mergeWaits: false });
    expect(ac.refused).toMatchObject({ reason: 'operation_in_progress', operation: 'merge' });
    expect((await operationInProgress(dir))?.op).toBe('merge');
  });
});
