import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { clonePathOf, ledgerRepoKey } from '../src/git/branch-ledger.ts';
import { trustedLocalBase } from '../src/git/local-only.ts';
import {
  knowClone,
  latestTip,
  recordTip,
  rekeyWorktreeRecords,
  setTipStore,
  TipStore,
  tipStore,
} from '../src/git/pushable-tips.ts';
import { cleanupTmp, makeRepo, sh, tmp } from './helpers.ts';

cleanupTmp();

let store: TipStore;
let saved: TipStore | null;
let storeRoot: string;
beforeEach(() => {
  saved = tipStore();
  storeRoot = tmp('tips-');
  store = TipStore.forRoot(storeRoot);
  setTipStore(store);
});
afterEach(() => setTipStore(saved));

const head = (dir: string, ref = 'HEAD') => sh(dir, 'git', ['rev-parse', ref]);

/** A clone without an origin, a branch `work`, and linked worktrees outside and inside the clone. */
function noOrigin() {
  const repo = makeRepo();
  const clone = repo.clone;
  sh(clone, 'git', ['remote', 'remove', 'origin']);
  sh(clone, 'git', ['branch', 'work']);
  const outside = join(repo.root, 'wt-outside');
  sh(clone, 'git', ['worktree', 'add', '-q', '-b', 'aom/C-1', outside, 'work']);
  const inside = join(clone, '.wt', 'inside');
  sh(clone, 'git', ['worktree', 'add', '-q', '-b', 'aom/C-2', inside, 'work']);
  return { repo, clone, outside, inside };
}

describe('the repository key of a clone without an origin', () => {
  it('is the same from the clone, its .git, a subfolder and linked worktrees inside and outside it', async () => {
    const { clone, outside, inside } = noOrigin();
    const want = realpathSync(clone);
    expect(await ledgerRepoKey(clone)).toBe(want);
    expect(await ledgerRepoKey(outside)).toBe(want);
    expect(await ledgerRepoKey(inside)).toBe(want);
    expect(await ledgerRepoKey(join(clone, '.git'))).toBe(want);
    expect(await ledgerRepoKey(join(clone, 'test'))).toBe(want);
    expect(await clonePathOf(outside)).toBe(want);
  });

  it('is the real path through a symlinked clone path (the key it had before)', async () => {
    const { repo, clone, outside } = noOrigin();
    const link = join(repo.root, 'link');
    symlinkSync(clone, link);
    expect(await ledgerRepoKey(link)).toBe(realpathSync(clone));
    expect(await ledgerRepoKey(outside)).toBe(realpathSync(clone));
  });

  it('a bare clone and its worktree give the bare clone', async () => {
    const root = tmp();
    const bare = join(root, 'bare.git');
    const seed = makeRepo();
    sh(root, 'git', ['clone', '-q', '--bare', seed.clone, bare]);
    sh(bare, 'git', ['remote', 'remove', 'origin']);
    const wt = join(root, 'bare-wt');
    sh(bare, 'git', ['worktree', 'add', '-q', '-b', 'aom/C-3', wt, 'main']);
    expect(await ledgerRepoKey(bare)).toBe(realpathSync(bare));
    expect(await ledgerRepoKey(wt)).toBe(realpathSync(bare));
  });

  it('a folder that is no repository keeps its real path', async () => {
    const dir = tmp();
    expect(await clonePathOf(dir)).toBeNull();
    expect(await ledgerRepoKey(dir)).toBe(realpathSync(dir));
  });
});

describe('the repository key of a clone with an origin (unchanged)', () => {
  it('is the normalized origin from the clone and from a worktree', async () => {
    const repo = makeRepo();
    const wt = join(repo.root, 'wt');
    sh(repo.clone, 'git', ['worktree', 'add', '-q', '-b', 'aom/C-1', wt, 'main']);
    expect(await ledgerRepoKey(repo.clone)).toBe(repo.remoteNormalized);
    expect(await ledgerRepoKey(wt)).toBe(repo.remoteNormalized);
  });
});

describe('tip records of a clone without an origin', () => {
  it('recorded through the clone, found through a worktree outside it: the base is trusted', async () => {
    const { clone, outside } = noOrigin();
    const sha = head(clone, 'refs/heads/work');
    await recordTip(clone, 'refs/heads/work', sha, 'created');
    expect((await latestTip(outside, 'refs/heads/work'))?.sha).toBe(sha);
    expect(await trustedLocalBase(outside, 'work')).toBe(sha);
  });

  it('recorded through a worktree, found through the clone and another worktree', async () => {
    const { clone, outside, inside } = noOrigin();
    const sha = head(outside);
    await recordTip(outside, 'refs/heads/aom/C-1', sha, 'shift-end');
    expect((await latestTip(clone, 'refs/heads/aom/C-1'))?.sha).toBe(sha);
    expect((await latestTip(inside, 'refs/heads/aom/C-1'))?.sha).toBe(sha);
  });

  it('a base the runner did not record is still refused through the worktree', async () => {
    const { clone, outside } = noOrigin();
    await knowClone(clone); // the start-up seeding: the clone is known, its tips recorded
    expect(await trustedLocalBase(outside, 'work')).toBe(head(clone, 'refs/heads/work'));
    // a hand commit on the local base, made in a worktree that has it checked out
    const hand = join(clone, '..', 'hand-wt');
    sh(clone, 'git', ['worktree', 'add', '-q', hand, 'work']);
    writeFileSync(join(hand, 'hand.txt'), 'hand\n');
    sh(hand, 'git', ['add', '-A']);
    sh(hand, 'git', ['commit', '-q', '-m', 'hand']);
    expect(await trustedLocalBase(outside, 'work')).toBeNull();
    expect(await trustedLocalBase(clone, 'work')).toBeNull();
  });

  it('a store written before the change under the clone path is still read through a worktree', async () => {
    const { clone, outside } = noOrigin();
    const sha = head(clone, 'refs/heads/work');
    mkdirSync(storeRoot, { recursive: true });
    writeFileSync(
      store.file,
      `${JSON.stringify({
        records: [
          {
            repo: realpathSync(clone),
            ref: 'refs/heads/work',
            sha,
            how: 'seed',
            pushed: false,
            at: '2026-12-01T00:00:00.000Z',
          },
        ],
        clones: {},
      })}\n`,
    );
    expect((await latestTip(outside, 'refs/heads/work'))?.sha).toBe(sha);
    expect(await trustedLocalBase(outside, 'work')).toBe(sha);
  });
});

describe('rekeyWorktreeRecords', () => {
  it('moves records kept under a worktree path to the clone, newer record per ref wins', async () => {
    const { clone, outside } = noOrigin();
    const ck = realpathSync(clone);
    const wk = realpathSync(outside);
    const card = head(outside);
    const work = head(clone, 'refs/heads/work');
    const main = head(clone, 'refs/heads/main');
    store.update((d) => {
      d.records.push(
        {
          repo: wk,
          ref: 'refs/heads/aom/C-1',
          sha: card,
          how: 'shift-end',
          pushed: false,
          at: '2026-12-02T00:00:00.000Z',
        },
        {
          repo: ck,
          ref: 'refs/heads/work',
          sha: main,
          how: 'seed',
          pushed: false,
          at: '2026-12-01T00:00:00.000Z',
        },
        {
          repo: wk,
          ref: 'refs/heads/work',
          sha: work,
          how: 'rebased',
          pushed: false,
          at: '2026-12-03T00:00:00.000Z',
        },
        {
          repo: ck,
          ref: 'refs/heads/main',
          sha: main,
          how: 'seed',
          pushed: false,
          at: '2026-12-04T00:00:00.000Z',
        },
        {
          repo: wk,
          ref: 'refs/heads/main',
          sha: work,
          how: 'rebased',
          pushed: false,
          at: '2026-12-01T00:00:00.000Z',
        },
      );
    });
    const logs: string[] = [];
    await rekeyWorktreeRecords(store, (m) => logs.push(m));
    expect(store.load().records.every((r) => r.repo === ck)).toBe(true);
    expect(store.load().records).toHaveLength(3);
    expect((await latestTip(outside, 'refs/heads/aom/C-1'))?.sha).toBe(card);
    expect((await latestTip(clone, 'refs/heads/aom/C-1'))?.sha).toBe(card);
    expect((await latestTip(clone, 'refs/heads/work'))?.sha).toBe(work);
    expect((await latestTip(clone, 'refs/heads/main'))?.sha).toBe(main);
    expect(logs.join('\n')).toMatch(/moved the records of 1 worktree/);
    // idempotent
    await rekeyWorktreeRecords(store);
    expect(store.load().records).toHaveLength(3);
  });

  it('leaves origin keys, local origin paths, clone keys, gone paths and worktrees with an origin alone', async () => {
    const { clone } = noOrigin();
    const withOrigin = makeRepo();
    const owt = join(withOrigin.root, 'owt');
    sh(withOrigin.clone, 'git', ['worktree', 'add', '-q', '-b', 'aom/C-9', owt, 'main']);
    const sha = head(clone);
    const keys = [
      'github.com/acme/app',
      withOrigin.remoteNormalized,
      withOrigin.origin,
      realpathSync(clone),
      join(tmp(), 'gone'),
      realpathSync(owt),
    ];
    store.update((d) => {
      for (const repo of keys)
        d.records.push({
          repo,
          ref: 'refs/heads/main',
          sha,
          how: 'seed',
          pushed: false,
          at: '2026-12-01T00:00:00.000Z',
        });
    });
    await rekeyWorktreeRecords(store);
    expect(store.load().records.map((r) => r.repo)).toEqual(keys);
  });

  it('never throws on a damaged store', async () => {
    mkdirSync(storeRoot, { recursive: true });
    writeFileSync(store.file, 'not json');
    const logs: string[] = [];
    await expect(rekeyWorktreeRecords(store, (m) => logs.push(m))).resolves.toBeUndefined();
    expect(logs.join('\n')).toMatch(/not moved/);
  });
});
