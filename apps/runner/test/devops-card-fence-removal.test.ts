import { readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { usedSince } from '../src/adapters/sandbox-placeholders.ts';
import {
  enforceCardFence,
  fenceViolation,
  snapshotCardWorktrees,
  WORKTREE_GONE,
} from '../src/devops/card-fence.ts';
import {
  ensureReadOnlyCheckout,
  ensureWorktree,
  removeReadOnlyCheckout,
  removeWorktree,
} from '../src/git/worktrees.ts';
import { cleanupTmp, makeRepo, sh, tmp } from './helpers.ts';

cleanupTmp();

/**
 * The card fence and worktrees the runner removes itself while a DevOps shift runs (the design checkout clean-up, a
 * teardown, a sweep): no finding, no revert. A worktree that goes without the runner removing it is reported in plain
 * words, never as a HEAD moved "to undefined" with a "(status failed)" file.
 */

const ID = { name: 'Toy Dev', email: 'dev@toy.test' };
const PROJECT = 'TOY-0123abcd';

async function setup() {
  const repo = makeRepo();
  const root = join(tmp(), 'worktrees');
  const card = async (ref: string) => {
    const path = join(root, PROJECT, ref);
    await ensureWorktree({
      repoPath: repo.clone,
      roots: [root],
      spec: {
        mode: 'create',
        repoId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a1',
        remoteUrlNormalized: repo.remoteNormalized,
        baseBranch: 'main',
        branchName: `guildwise/${ref.toLowerCase()}-x`,
      },
      defaultPath: path,
    });
    return path;
  };
  const design = async (ref: string) => {
    const path = join(root, PROJECT, `${ref}-design`);
    await ensureReadOnlyCheckout({ repoPath: repo.clone, baseBranch: 'main', path, roots: [root] });
    return path;
  };
  return { repo, root, card, design };
}

const fence = (root: string, before: Awaited<ReturnType<typeof snapshotCardWorktrees>>, since: number) =>
  enforceCardFence({ root, before, shiftId: 'eeeeeeee-1', usedByOthers: (p) => usedSince(p, since) });

const commitIn = (path: string, file: string) => {
  writeFileSync(join(path, file), 'DevOps was here\n');
  sh(path, 'git', ['add', '-A']);
  sh(path, 'git', ['-c', `user.name=${ID.name}`, '-c', `user.email=${ID.email}`, 'commit', '-m', 'DevOps']);
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The fence opens a few ms after the setup's own (held) worktree work, as a real shift start does. */
const opened = async () => {
  await sleep(10);
  return Date.now();
};

describe('a worktree the runner removes during the fence is the runner own work', () => {
  it('the design clean-up (removeReadOnlyCheckout) raises no finding and nothing is reverted', async () => {
    const { repo, root, card, design } = await setup();
    const wt = await card('TOY-1');
    const d = await design('TOY-1');
    const startedAt = await opened();
    const before = await snapshotCardWorktrees(root);
    expect(before.has(d)).toBe(true);
    const head = sh(wt, 'git', ['rev-parse', 'HEAD']).trim();
    await removeReadOnlyCheckout(repo.clone, d);
    expect(readdirSync(join(root, PROJECT))).toEqual(['TOY-1']);
    expect(await fence(root, before, startedAt)).toEqual([]);
    expect(sh(wt, 'git', ['rev-parse', 'HEAD']).trim()).toBe(head);
  });

  it('a card worktree removed through removeWorktree (teardown, sweep) raises no finding', async () => {
    const { root, card } = await setup();
    const wt = await card('TOY-1');
    const startedAt = await opened();
    const before = await snapshotCardWorktrees(root);
    expect((await removeWorktree({ path: wt, roots: [root] })).removed).toBe(true);
    expect(await fence(root, before, startedAt)).toEqual([]);
  });

  it('the end check that runs while the design clean-up is still running raises no finding', async () => {
    const { repo, root, card, design } = await setup();
    await card('TOY-1');
    const d = await design('TOY-1');
    const startedAt = await opened();
    const before = await snapshotCardWorktrees(root);
    const removal = removeReadOnlyCheckout(repo.clone, d);
    const [f] = await Promise.all([fence(root, before, startedAt), removal]);
    expect(f).toEqual([]);
  });

  it('a removal the runner starts while the start snapshot is taken is still the runner own work', async () => {
    const { repo, root, card, design } = await setup();
    await card('TOY-1');
    const d = await design('TOY-1');
    const startedAt = await opened(); // stamped before the snapshot, as the supervisor and the chat do
    const [before] = await Promise.all([snapshotCardWorktrees(root), removeReadOnlyCheckout(repo.clone, d)]);
    expect(await fence(root, before, startedAt)).toEqual([]);
  });
});

describe('a worktree that goes without the runner removing it is still reported', () => {
  it('deleted outright: one finding in plain words, not reverted, and the violation says so', async () => {
    const { root, card } = await setup();
    await card('TOY-1');
    const wt = await card('TOY-2');
    const startedAt = await opened();
    const before = await snapshotCardWorktrees(root);
    rmSync(wt, { recursive: true, force: true });
    const f = await fence(root, before, startedAt);
    expect(f).toEqual([{ path: wt, changed: WORKTREE_GONE, reverted: false, keptAt: [] }]);
    const v = fenceViolation(f);
    expect(v.rule).toBe('devops_card_worktree');
    expect(v.detail).toContain('NOT fully reverted');
    expect(v.detail).toContain(wt);
    expect(v.detail).not.toMatch(/undefined/);
    expect(v.detail).not.toMatch(/\(status failed\)/);
  });

  it('removed with git worktree remove outside the runner: one finding', async () => {
    const { repo, root, design } = await setup();
    const d = await design('TOY-1');
    const startedAt = await opened();
    const before = await snapshotCardWorktrees(root);
    sh(repo.clone, 'git', ['worktree', 'remove', '--force', d]);
    expect(await fence(root, before, startedAt)).toEqual([
      { path: d, changed: WORKTREE_GONE, reverted: false, keptAt: [] },
    ]);
  });

  it('left unreadable (its .git file dangles): plain words, no "to undefined", no "(status failed)", no revert', async () => {
    const { repo, root, card } = await setup();
    const wt = await card('TOY-1');
    const startedAt = await opened();
    const before = await snapshotCardWorktrees(root);
    expect(before.get(wt)?.readable).toBe(true);
    rmSync(join(repo.clone, '.git', 'worktrees', 'TOY-1'), { recursive: true, force: true });
    const f = await fence(root, before, startedAt);
    expect(f).toEqual([{ path: wt, changed: WORKTREE_GONE, reverted: false, keptAt: [] }]);
    const detail = fenceViolation(f).detail;
    expect(detail).not.toMatch(/to undefined/);
    expect(detail).not.toMatch(/\(status failed\)/);
  });

  it('a runner removal in an earlier fence does not exempt a removal of the same path in a later one', async () => {
    const { repo, root, card, design } = await setup();
    await card('TOY-1');
    let d = await design('TOY-1');
    const first = await opened();
    const before1 = await snapshotCardWorktrees(root);
    await removeReadOnlyCheckout(repo.clone, d);
    expect(await fence(root, before1, first)).toEqual([]);
    d = await design('TOY-1');
    const second = await opened(); // the second window opens after the runner last touched the path
    const before2 = await snapshotCardWorktrees(root);
    rmSync(d, { recursive: true, force: true });
    expect(await fence(root, before2, second)).toEqual([
      { path: d, changed: WORKTREE_GONE, reverted: false, keptAt: [] },
    ]);
  });
});

describe('one shift, two worktrees', () => {
  it('the runner removes one design checkout and DevOps commits in another worktree: exactly one finding', async () => {
    const { repo, root, card, design } = await setup();
    const a = await card('TOY-1');
    const b = await card('TOY-2');
    const d = await design('TOY-1');
    const startedAt = await opened();
    const before = await snapshotCardWorktrees(root);
    const headB = before.get(b)?.head as string;
    await removeReadOnlyCheckout(repo.clone, d);
    commitIn(b, 'pkg.txt');
    const f = await fence(root, before, startedAt);
    expect(f).toHaveLength(1);
    expect(f[0]?.path).toBe(b);
    expect(f[0]?.reverted).toBe(true);
    expect(f[0]?.changed).toMatch(/^HEAD moved from [0-9a-f]{7} to [0-9a-f]{7}/);
    expect(sh(b, 'git', ['rev-parse', 'HEAD']).trim()).toBe(headB);
    expect(before.has(a)).toBe(true);
  });
});
