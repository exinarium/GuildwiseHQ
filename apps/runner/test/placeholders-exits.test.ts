import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mergeMainIntoCard } from '../src/git/sync-main.ts';
import {
  mergeWorkingIntoCard,
  protectedNamesStopLine,
  updateBranchInShift,
} from '../src/git/update-branch.ts';
import { ensureWorktree } from '../src/git/worktrees.ts';
import { cleanupTmp, makeRepo, sh, tmp } from './helpers.ts';

/**
 * Part 2 of the leftovers/placeholder card: placeholders back on every exit of mergeMainIntoCard, stop lines that say
 * only what is true, a committed empty placeholder against a folder, and clean reasons for the remaining failures.
 */
const sw = vi.hoisted(() => ({
  moveBranchAt: null as null | 'throw' | 'fail',
  mergeThrows: false,
  fakeAuth: false,
  fetchFails: false,
  mergeTreesError: false,
  bringBackFails: false,
  putBackLeaves: null as null | string[],
}));

vi.mock('../src/git/git.ts', async (orig) => {
  const real = await orig<typeof import('../src/git/git.ts')>();
  return {
    ...real,
    moveBranchAt: (...a: Parameters<typeof real.moveBranchAt>) => {
      if (sw.moveBranchAt === 'throw') throw new Error('the move exploded');
      if (sw.moveBranchAt === 'fail')
        return Promise.resolve({ ok: false as const, reason: 'the card branch moved meanwhile' });
      return real.moveBranchAt(...a);
    },
    git: (cwd: string, args: string[], opts?: Parameters<typeof real.git>[2]) => {
      if (sw.mergeThrows && args[0] === 'merge' && args.includes('--no-ff'))
        throw new Error('the merge exploded');
      return real.git(cwd, args, opts);
    },
    originAuth: (...a: Parameters<typeof real.originAuth>) =>
      sw.fakeAuth ? Promise.resolve({ args: [], env: {} }) : real.originAuth(...a),
  };
});

vi.mock('../src/git/merge-repo.ts', async (orig) => {
  const real = await orig<typeof import('../src/git/merge-repo.ts')>();
  const failed = (stderr: string) => ({ exitCode: 1, stdout: '', stderr });
  return {
    ...real,
    fetchOrigin: (...a: Parameters<typeof real.fetchOrigin>) =>
      sw.fetchFails
        ? Promise.resolve({ ...failed('fatal: could not read from remote'), exitCode: 128 })
        : real.fetchOrigin(...a),
    mergeTrees: (...a: Parameters<typeof real.mergeTrees>) =>
      sw.mergeTreesError
        ? Promise.resolve({ kind: 'error' as const, message: 'error: bad tree\nhint: do something' })
        : real.mergeTrees(...a),
    bringBack: (...a: Parameters<typeof real.bringBack>) =>
      sw.bringBackFails
        ? Promise.resolve(failed('error: could not update\nhint: try again'))
        : real.bringBack(...a),
  };
});

vi.mock('../src/adapters/sandbox-placeholders.ts', async (orig) => {
  const real = await orig<typeof import('../src/adapters/sandbox-placeholders.ts')>();
  return {
    ...real,
    putPlaceholdersBack: (...a: Parameters<typeof real.putPlaceholdersBack>) => {
      const r = real.putPlaceholdersBack(...a);
      return sw.putBackLeaves ?? r;
    },
  };
});

cleanupTmp();
beforeEach(() => {
  sw.moveBranchAt = null;
  sw.mergeThrows = false;
  sw.fakeAuth = false;
  sw.fetchFails = false;
  sw.mergeTreesError = false;
  sw.bringBackFails = false;
  sw.putBackLeaves = null;
});

const REPO_ID = '019e3f6a-7b1c-7a2d-8c3e-0123456789a1';

/** origin with `main` and `work`, a second clone to push from, and a card worktree cut from `work` (branch `card`). */
async function setup() {
  const repo = makeRepo();
  sh(repo.clone, 'git', ['config', 'user.name', 'Dev']);
  sh(repo.clone, 'git', ['config', 'user.email', 'dev@example.com']);
  sh(repo.clone, 'git', ['checkout', '-b', 'work']);
  sh(repo.clone, 'git', ['push', '-u', 'origin', 'work']);
  sh(repo.clone, 'git', ['checkout', 'main']);
  const other = join(tmp(), 'other');
  sh(repo.root, 'git', ['clone', repo.origin, other]);
  sh(other, 'git', ['config', 'user.name', 'Dev']);
  sh(other, 'git', ['config', 'user.email', 'dev@example.com']);
  const push = (branch: string, files: Record<string, string>) => {
    sh(other, 'git', ['fetch', 'origin']);
    sh(other, 'git', ['checkout', '-q', '-B', branch, `origin/${branch}`]);
    for (const [f, text] of Object.entries(files)) {
      mkdirSync(join(other, f, '..'), { recursive: true });
      writeFileSync(join(other, f), text);
    }
    sh(other, 'git', ['add', '-A']);
    sh(other, 'git', ['commit', '-qm', `push ${Object.keys(files).join(',')}`]);
    sh(other, 'git', ['push', 'origin', branch]);
  };
  const path = join(tmp(), 'wt');
  await ensureWorktree({
    repoPath: repo.clone,
    roots: ['/'],
    spec: {
      mode: 'create',
      repoId: REPO_ID,
      remoteUrlNormalized: repo.remoteNormalized,
      baseBranch: 'work',
      branchName: 'card',
    },
    defaultPath: path,
  });
  sh(path, 'git', ['config', 'user.name', 'Dev']);
  sh(path, 'git', ['config', 'user.email', 'dev@example.com']);
  const commit = (file: string, text: string) => {
    mkdirSync(join(path, file, '..'), { recursive: true });
    writeFileSync(join(path, file), text);
    sh(path, 'git', ['add', '-A']);
    sh(path, 'git', ['commit', '-qm', `card ${file}`]);
  };
  return { repo, path, push, commit };
}

/** What the sandbox leaves for a missing protected name: an empty read-only file. */
function placeholder(wt: string, name: string): void {
  writeFileSync(join(wt, name), '');
  chmodSync(join(wt, name), 0o444);
}
const state = (wt: string, name: string) => {
  try {
    const st = lstatSync(join(wt, name));
    return { file: st.isFile(), size: st.size, mode: st.mode & 0o777 };
  } catch {
    return null;
  }
};
const PLACEHOLDER = { file: true, size: 0, mode: 0o444 };
const RAW_GIT = /fatal:|error:|hint:/;
const ctx = (worktree: string) => ({ worktree, workingBranch: 'work', ref: 'TOY-1' });

describe('mergeMainIntoCard puts the placeholders back on every exit', () => {
  it('moveBranchAt throws after the placeholder was set aside', async () => {
    const t = await setup();
    t.push('main', { 'scripts/x.sh': 'echo\n' });
    placeholder(t.path, 'scripts');
    sw.moveBranchAt = 'throw';
    await expect(mergeMainIntoCard(t.path, { mainBranch: 'main', ref: 'TOY-1' })).rejects.toThrow(
      'the move exploded',
    );
    expect(state(t.path, 'scripts')).toEqual(PLACEHOLDER);
  }, 60_000);

  it('git merge throws on the conflict path after the placeholder was set aside', async () => {
    const t = await setup();
    t.commit('clash.txt', 'card side\n');
    t.push('main', { 'clash.txt': 'main side\n', 'scripts/x.sh': 'echo\n' });
    placeholder(t.path, 'scripts');
    sw.mergeThrows = true;
    await expect(mergeMainIntoCard(t.path, { mainBranch: 'main', ref: 'TOY-1' })).rejects.toThrow(
      'the merge exploded',
    );
    expect(state(t.path, 'scripts')).toEqual(PLACEHOLDER);
  }, 60_000);
});

describe('the stop line of an update that collided with protected names', () => {
  const failed = (over: object) =>
    ({
      result: 'failed',
      reason: 'the reason',
      from: 'a'.repeat(40),
      tip: 'b'.repeat(40),
      ...over,
    }) as Parameters<typeof protectedNamesStopLine>[0];

  it('(a) blocked: nothing was touched, no placeholder is mentioned', () => {
    const line = protectedNamesStopLine(
      failed({ protectedNames: ['scripts'], placeholders: 'blocked' }),
      'work',
    );
    expect(line).toContain('Nothing was changed');
    expect(line).not.toMatch(/placeholder|in place/);
  });

  it('(b) set aside and put back: nothing changed, the placeholder is in place', () => {
    const line = protectedNamesStopLine(
      failed({ protectedNames: ['scripts'], placeholders: 'aside' }),
      'work',
    );
    expect(line).toContain('Nothing was changed');
    expect(line).toContain('the placeholder for `scripts` in place');
  });

  it('(c) a placeholder that could not be put back: no claim that nothing changed, names it', () => {
    const line = protectedNamesStopLine(
      failed({ protectedNames: ['scripts'], placeholders: 'aside', notBack: ['scripts'] }),
      'work',
    );
    expect(line).not.toContain('Nothing was changed');
    expect(line).not.toContain('in place');
    expect(line).toContain('`scripts`');
    expect(line).toContain('missing');
    expect(line).toContain('aom devops');
  });

  it('(a) end to end: a file of the agent at the name', async () => {
    const t = await setup();
    t.push('work', { 'scripts/x.sh': 'echo\n' });
    writeFileSync(join(t.path, 'scripts'), 'notes of mine\n');
    const r = await updateBranchInShift(ctx(t.path), 'update');
    expect(r.reply.ok).toBe(false);
    const error = r.reply.ok ? '' : r.reply.error;
    expect(error).toContain('`scripts`');
    expect(error).toContain('Nothing was changed');
    expect(error).not.toMatch(/placeholder|in place/);
    expect(readFileSync(join(t.path, 'scripts'), 'utf8')).toBe('notes of mine\n');
  }, 60_000);

  it('(b) end to end: the placeholder was set aside, the move failed, it is back', async () => {
    const t = await setup();
    t.push('work', { 'scripts/x.sh': 'echo\n' });
    placeholder(t.path, 'scripts');
    sw.moveBranchAt = 'fail';
    const r = await updateBranchInShift(ctx(t.path), 'update');
    const error = r.reply.ok ? '' : r.reply.error;
    expect(error).toContain('Nothing was changed');
    expect(error).toContain('the placeholder for `scripts` in place');
    expect(state(t.path, 'scripts')).toEqual(PLACEHOLDER);
  }, 60_000);

  it('(c) end to end: putting back reported a leftover', async () => {
    const t = await setup();
    t.push('work', { 'scripts/x.sh': 'echo\n' });
    placeholder(t.path, 'scripts');
    sw.moveBranchAt = 'fail';
    sw.putBackLeaves = ['scripts'];
    const r = await updateBranchInShift(ctx(t.path), 'update');
    const error = r.reply.ok ? '' : r.reply.error;
    expect(error).not.toContain('Nothing was changed');
    expect(error).not.toContain('in place');
    expect(error).toContain('`scripts`');
  }, 60_000);
});

describe('a committed empty placeholder against a folder of the working branch', () => {
  it('the update completes: the folder is there, the placeholder is gone, parents are head and tip', async () => {
    const t = await setup();
    t.commit('.github', '');
    t.push('work', { '.github/workflows/ci.yml': 'on: push\n' });
    const before = sh(t.path, 'git', ['rev-parse', 'HEAD']);
    const r = await mergeWorkingIntoCard(t.path, { workingBranch: 'work' });
    expect(r.result).toBe('merged');
    expect(readFileSync(join(t.path, '.github/workflows/ci.yml'), 'utf8')).toBe('on: push\n');
    expect(sh(t.path, 'git', ['cat-file', '-t', 'HEAD:.github'])).toBe('tree');
    const parents = sh(t.path, 'git', ['rev-list', '--parents', '-n', '1', 'HEAD']).split(' ');
    expect(parents[1]).toBe(before);
    expect(parents).toHaveLength(3);
    expect(sh(t.path, 'git', ['status', '--porcelain'])).toBe('');
  }, 60_000);

  it('mergeMainIntoCard does the same for main', async () => {
    const t = await setup();
    t.commit('.github', '');
    t.push('main', { '.github/workflows/ci.yml': 'on: push\n' });
    const r = await mergeMainIntoCard(t.path, { mainBranch: 'main', ref: 'TOY-1' });
    expect(r).toMatchObject({ result: 'merged_into_card' });
    expect(existsSync(join(t.path, '.github/workflows/ci.yml'))).toBe(true);
    expect(sh(t.path, 'git', ['cat-file', '-t', 'HEAD:.github'])).toBe('tree');
  }, 60_000);

  it('a file with content at that path stays a conflict', async () => {
    const t = await setup();
    t.commit('.github', 'mine\n');
    t.push('work', { '.github/workflows/ci.yml': 'on: push\n' });
    const before = sh(t.path, 'git', ['rev-parse', 'HEAD']);
    const r = await mergeWorkingIntoCard(t.path, { workingBranch: 'work' });
    expect(r.result).toBe('conflict');
    expect(sh(t.path, 'git', ['rev-parse', 'HEAD'])).toBe(before);
  }, 60_000);

  it('an empty file that is not a placeholder name stays a conflict', async () => {
    const t = await setup();
    t.commit('docs', '');
    t.push('work', { 'docs/a.md': 'a\n' });
    const r = await mergeWorkingIntoCard(t.path, { workingBranch: 'work' });
    expect(r.result).toBe('conflict');
  }, 60_000);
});

describe('mergeWorkingIntoCard: clean reasons, git text only in the detail', () => {
  const failedOf = async (path: string) => {
    const r = await mergeWorkingIntoCard(path, { workingBranch: 'work' });
    if (r.result !== 'failed') throw new Error(`expected a failure, got ${r.result}`);
    return r;
  };

  it('a fetch that fails', async () => {
    const t = await setup();
    t.push('work', { 'a.txt': 'a\n' });
    sw.fakeAuth = true;
    sw.fetchFails = true;
    const r = await failedOf(t.path);
    expect(r.reason).toContain('could not be fetched');
    expect(r.reason).not.toMatch(RAW_GIT);
    expect(r.detail).toContain('fatal: could not read from remote');
  }, 60_000);

  it('a merge that cannot be made', async () => {
    const t = await setup();
    t.push('work', { 'a.txt': 'a\n' });
    sw.mergeTreesError = true;
    const r = await failedOf(t.path);
    expect(r.reason).toContain('the merge could not be made');
    expect(r.reason).not.toMatch(RAW_GIT);
    expect(r.detail).toContain('error: bad tree');
  }, 60_000);

  it('a merge that cannot be brought back into the clone', async () => {
    const t = await setup();
    t.push('work', { 'a.txt': 'a\n' });
    sw.bringBackFails = true;
    const r = await failedOf(t.path);
    expect(r.reason).toContain('could not be brought back');
    expect(r.reason).not.toMatch(RAW_GIT);
    expect(r.detail).toContain('error: could not update');
  }, 60_000);

  it('an unexpected error', async () => {
    const t = await setup();
    t.push('work', { 'a.txt': 'a\n' });
    sw.moveBranchAt = 'throw';
    const r = await failedOf(t.path);
    expect(r.reason).not.toContain('exploded');
    expect(r.detail).toContain('the move exploded');
  }, 60_000);
});
