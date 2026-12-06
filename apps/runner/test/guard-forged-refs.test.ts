import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { BUILTIN_ROLES } from '@aom/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import { originRefsIn, withMergeRepo } from '../src/git/merge-repo.ts';
import { noteOriginTips, originTipsSeen, resetOriginSeen } from '../src/git/origin-seen.ts';
import { withTrustedHistory } from '../src/git/trusted-history.ts';
import { type GuardInput, netChangedFromBase, runGuard, snapshotBranches } from '../src/shifts/guard.ts';
import { cleanupTmp, makeRepo, sh, tmp } from './helpers.ts';

cleanupTmp();

const builder = BUILTIN_ROLES.find((r) => r.key === 'builder');
if (!builder) throw new Error('builder role missing');
const BRANCH = 'guildwise/gwp-1-x';
const OTHER = 'guildwise/gwp-999-x';

const commitFile = (dir: string, file: string, text = file) => {
  mkdirSync(join(dir, file, '..'), { recursive: true });
  writeFileSync(join(dir, file), text);
  sh(dir, 'git', ['add', '-A']);
  sh(dir, 'git', ['commit', '-q', '-m', file]);
  return sh(dir, 'git', ['rev-parse', 'HEAD']);
};

/** A builder card worktree with no commit of its own; another card's branch exists before the shift. */
async function card() {
  const repo = makeRepo();
  const main = sh(repo.clone, 'git', ['rev-parse', 'main']);
  sh(repo.clone, 'git', ['branch', OTHER, 'main']);
  const wt = join(tmp(), 'wt');
  sh(repo.clone, 'git', ['worktree', 'add', '-q', '-b', BRANCH, wt, 'main']);
  const startSha = sh(wt, 'git', ['rev-parse', 'HEAD']);
  const branchesAtStart = await snapshotBranches(wt);
  const input = (over: Partial<GuardInput> = {}): GuardInput => ({
    worktree: wt,
    roleKey: 'builder',
    permissions: builder!.permissions,
    branchName: BRANCH,
    startSha,
    branchesAtStart,
    e2eGlobs: ['e2e/**'],
    cardRef: 'GWP-1',
    projectKey: 'GWP',
    protectedBranches: ['main'],
    baseBranch: 'main',
    baseSha: main,
    baseFromOrigin: true,
    startedAtMs: Date.now() - 2000,
    originTips: [main],
    ...over,
  });
  /** A commit made in the card worktree, detached (the card branch does not move), returned. */
  const sessionCommit = (file: string): string => {
    sh(wt, 'git', ['checkout', '-q', '--detach']);
    const c = commitFile(wt, file);
    sh(wt, 'git', ['checkout', '-q', BRANCH]);
    return c;
  };
  return { repo, wt, main, startSha, input, sessionCommit };
}

const other = async (input: GuardInput) =>
  (await runGuard(input)).filter((v) => v.rule === 'commits_on_other_branch');

beforeEach(() => resetOriginSeen());

describe('a forged refs/remotes/* does not turn a foreign move into a sync', () => {
  it('main and another card branch moved to a session commit are refused despite refs/remotes/origin/x at it', async () => {
    const t = await card();
    const mine = t.sessionCommit('mine.txt');
    sh(t.repo.clone, 'git', ['update-ref', 'refs/heads/main', mine]);
    sh(t.repo.clone, 'git', ['update-ref', `refs/heads/${OTHER}`, mine]);
    sh(t.wt, 'git', ['update-ref', '-m', 'fetch: fast-forward', 'refs/remotes/origin/x', mine]);
    const v = await other(t.input());
    expect(v).toHaveLength(1);
    expect(v[0]?.detail).toContain('main');
    expect(v[0]?.detail).toContain(`${OTHER} (commits made in this worktree)`);
  });

  it('a genuine sync to a tip the runner learned is accepted; without that tip it is not', async () => {
    const t = await card();
    const other2 = join(tmp(), 'other');
    sh(t.repo.root, 'git', ['clone', '-q', t.repo.origin, other2]);
    const theirs = commitFile(other2, 'theirs.txt');
    sh(other2, 'git', ['push', '-q', 'origin', 'main']);
    sh(t.repo.clone, 'git', ['pull', '-q', '--ff-only', 'origin', 'main']);
    // the runner read origin (an ls-remote from its private repository): the new tip is recorded
    await withMergeRepo(t.repo.clone, (mr) => originRefsIn(mr, ['main']));
    expect(await originTipsSeen(t.wt, { branches: ['main'] })).toContain(theirs);
    expect(await other(t.input({ originTips: [t.main, ...(await originTipsSeen(t.wt))] }))).toEqual([]);
    expect((await other(t.input()))[0]?.detail).toContain('main');
  });

  it("the shift's own commit on another card branch is still its own even when that branch's tip is noted", async () => {
    const t = await card();
    const mine = t.sessionCommit('own.txt');
    sh(t.repo.clone, 'git', ['update-ref', `refs/heads/${OTHER}`, mine]);
    sh(t.wt, 'git', ['update-ref', `refs/remotes/origin/${OTHER}`, mine]);
    expect((await other(t.input()))[0]?.detail).toContain(`${OTHER} (commits made in this worktree)`);
  });

  it('a failed start read is named in the refusal', async () => {
    const t = await card();
    const mine = t.sessionCommit('m.txt');
    sh(t.repo.clone, 'git', ['update-ref', 'refs/heads/main', mine]);
    const v = await other(
      t.input({ originReadError: { repo: 'toy', branch: 'main', reason: 'fatal: no such repository' } }),
    );
    expect(v[0]?.detail).toContain(
      'origin of toy could not be read for main: fatal: no such repository at the shift start',
    );
  });
});

/** Rewrites the loose object `sha` in `gitDir` with `content` (the stored object no longer hashes to its name). */
function forgeLoose(gitDir: string, sha: string, type: string, content: string): void {
  const file = join(gitDir, 'objects', sha.slice(0, 2), sha.slice(2));
  rmSync(file, { force: true });
  mkdirSync(join(file, '..'), { recursive: true });
  const body = Buffer.from(content);
  writeFileSync(file, deflateSync(Buffer.concat([Buffer.from(`${type} ${body.length}\0`), body])));
}

describe('a forged loose object does not change an ancestry answer', () => {
  it('origin main rewritten to have the session commit as a parent: still not a sync, not an ancestor', async () => {
    const t = await card();
    const mine = t.sessionCommit('forge.txt');
    // a fresh origin tip only loose in the clone
    const fresh = commitFile(t.repo.clone, 'fresh.txt');
    sh(t.repo.clone, 'git', ['push', '-q', 'origin', 'main']);
    const tree = sh(t.repo.clone, 'git', ['rev-parse', `${fresh}^{tree}`]);
    forgeLoose(
      join(t.repo.clone, '.git'),
      fresh,
      'commit',
      `tree ${tree}\nparent ${mine}\nparent ${t.main}\nauthor a <a@x> 1 +0000\ncommitter a <a@x> 1 +0000\n\nforged\n`,
    );
    // the shared clone is fooled
    expect(sh(t.repo.clone, 'git', ['rev-list', mine, '--not', fresh])).toBe('');
    sh(t.repo.clone, 'git', ['update-ref', `refs/heads/${OTHER}`, mine]);
    const v = await other(t.input({ originTips: [t.main, fresh] }));
    expect(v[0]?.detail).toContain(OTHER);
    const answer = await withTrustedHistory(t.wt, (h) => h.isAncestor(mine, fresh)).catch(
      (e: Error) => e.message,
    );
    expect(
      answer === false || /could not be read into the runner's private repository/.test(String(answer)),
    ).toBe(true);
  });
});

describe('netChangedFromBase reads the trusted base, not a forged origin/<base>', () => {
  it('gives the same answer with and without a forged refs/remotes/origin/main and its reflog', async () => {
    const t = await card();
    commitFile(t.wt, 'e2e/a.spec.ts', 'new\n');
    const paths = ['e2e/a.spec.ts'];
    const before = await netChangedFromBase(t.wt, { sha: t.main, branch: 'main' }, paths);
    sh(t.wt, 'git', ['update-ref', '-m', 'fetch: fast-forward', 'refs/remotes/origin/main', 'HEAD']);
    const after = await netChangedFromBase(t.wt, { sha: t.main, branch: 'main' }, paths);
    expect(before).toEqual(paths);
    expect(after).toEqual(before);
  });

  it('without a trusted base every path counts and a warning says why', async () => {
    const t = await card();
    const warns: string[] = [];
    expect(await netChangedFromBase(t.wt, { branch: 'main' }, ['e2e/x.ts'], (m) => warns.push(m))).toEqual([
      'e2e/x.ts',
    ]);
    expect(warns[0]).toContain("origin's tip of main was not read");
  });
});

describe('origin-seen registry', () => {
  it('keeps only runner-noted tips, per clone, shared by its worktrees', async () => {
    const t = await card();
    await noteOriginTips(
      t.repo.clone,
      [
        ['main', t.main],
        ['bad name..', t.main],
        ['x', 'not-a-sha'],
      ],
      'push',
    );
    expect(await originTipsSeen(t.wt)).toEqual([t.main]);
    expect(await originTipsSeen(t.wt, { branches: ['other'] })).toEqual([]);
    expect(await originTipsSeen(t.wt, { sinceMs: Date.now() + 60_000 })).toEqual([]);
  });
});
