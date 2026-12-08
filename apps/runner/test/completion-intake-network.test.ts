import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FinalizeExecutePayload } from '@aom/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { executeCompletion } from '../src/git/completion.ts';
import type { PrCreator } from '../src/git/gh.ts';
import { setGitAfterHook } from '../src/git/git.ts';
import { ensureWorktree } from '../src/git/worktrees.ts';
import { cleanupTmp, makeRepo, sh, type TestRepo, tmp } from './helpers.ts';

/**
 * The internal-ref check of an intake card starts at origin's tip of the base as finalize already read it: no fetch or
 * ls-remote of its own, and an origin that cannot be read refuses (nothing landed) instead of using the clone's refs.
 */
cleanupTmp();
afterEach(() => setGitAfterHook(null));

const BRANCH = 'aom/ABC-1-add-thing';

async function card(message: string): Promise<{ repo: TestRepo; path: string }> {
  const repo = makeRepo();
  const path = join(tmp(), 'wt');
  await ensureWorktree({
    repoPath: repo.clone,
    roots: ['/'],
    spec: {
      mode: 'create',
      repoId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a1',
      remoteUrlNormalized: repo.remoteNormalized,
      baseBranch: 'main',
      branchName: BRANCH,
    },
    defaultPath: path,
  });
  writeFileSync(join(path, 'thing.txt'), 'thing\n');
  sh(path, 'git', ['add', '-A']);
  sh(path, 'git', ['commit', '-m', message]);
  return { repo, path };
}

const payload = (repo: TestRepo, path: string, intake: boolean): FinalizeExecutePayload => ({
  cardId: '019e3f6a-7b1c-7a2d-8c3e-0123456789c1',
  ref: 'TOY-1',
  title: 'Add thing',
  projectKey: 'TOY',
  action: 'pr',
  repoId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a1',
  remoteUrlNormalized: repo.remoteNormalized,
  baseBranch: 'main',
  branchName: BRANCH,
  worktreePath: path,
  prBranchPrefix: 'feature',
  // both carry the ticket (its PR branch name is checked on origin either way); only the intake card is checked for refs
  ticket: 'ABC-1',
  ...(intake ? { workRef: 'ABC-1', isClientRef: true } : {}),
});

const pr: PrCreator = {
  async create() {
    return { url: 'u' };
  },
};

/** Origin network commands (fetch, ls-remote) run during `executeCompletion`. Local fetches into the private repo are not. */
async function finalize(repo: TestRepo, path: string, intake: boolean) {
  const net: string[] = [];
  setGitAfterHook((args) => {
    const cmd = args.find((a) => a === 'fetch' || a === 'ls-remote');
    if (!cmd) return;
    if (args.includes('origin') || args.includes(repo.origin)) net.push(cmd);
  });
  const res = await executeCompletion({
    payload: payload(repo, path, intake),
    repoPath: repo.clone,
    worktreePath: path,
    worktreesDir: '/',
    integrationDir: join(tmp(), 'integration'),
    pr,
  });
  setGitAfterHook(null);
  return { res, net };
}

describe('intake card internal-ref check: no network read of its own', () => {
  it('an intake card makes the same origin fetches and ls-remotes as a non-intake card', async () => {
    const a = await card('ABC-1: add thing');
    const b = await card('ABC-1: add thing');
    const plain = await finalize(a.repo, a.path, false);
    const intake = await finalize(b.repo, b.path, true);
    expect(plain.res.ok).toBe(true);
    expect(intake.res.ok).toBe(true);
    expect(intake.net.filter((c) => c === 'ls-remote').length).toBe(
      plain.net.filter((c) => c === 'ls-remote').length,
    );
    expect(intake.net.filter((c) => c === 'fetch').length).toBe(
      plain.net.filter((c) => c === 'fetch').length,
    );
  });

  it('a commit naming the internal ref is still refused, counted from origin despite a forged origin/main', async () => {
    const t = await card('TOY-1: add thing');
    // a forged origin/main at the card's own head would make the range empty
    sh(t.repo.clone, 'git', ['config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/elsewhere/*']);
    sh(t.repo.clone, 'git', [
      'update-ref',
      '-m',
      'fetch: fast-forward',
      'refs/remotes/origin/main',
      sh(t.path, 'git', ['rev-parse', 'HEAD']),
    ]);
    const { res } = await finalize(t.repo, t.path, true);
    expect(res.ok).toBe(false);
    expect(res.internalRef?.commits).toHaveLength(1);
    expect(res.error).toContain('name TOY-1; use ABC-1');
  });

  it('origin cannot be read: refused naming the repository and the base, nothing landed', async () => {
    const t = await card('ABC-1: add thing');
    sh(t.repo.clone, 'git', ['remote', 'set-url', 'origin', join(t.repo.root, 'gone.git')]);
    const { res } = await finalize(t.repo, t.path, true);
    expect(res.ok).toBe(false);
    expect(res.error).toContain('origin of toy could not be read for main');
    expect(res.error).toContain('Nothing was landed');
  });
});
