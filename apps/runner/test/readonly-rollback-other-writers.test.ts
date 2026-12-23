import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readOnlyRepoViolations } from '../src/shifts/guard.ts';
import {
  type CompareOpts,
  compareRepo,
  pinRepo,
  readRepoState,
  restoreRepo,
  snapshotRepo,
} from '../src/shifts/repo-snapshot.ts';
import { cleanupTmp, makeRepo, sh, tmp } from './helpers.ts';

afterEach(() => cleanupTmp());

/** The read-only shift reviews GWP-1; its checkout is a linked worktree on its own branch. */
const BRANCH = 'guildwise/gwp-1-review';

/** Another card's branch: names a GWP card that is not GWP-1. */
const otherCardBranch = (b: string): boolean => {
  const m = /(?:^|\/)gwp-(\d+)(?=$|[-/_.])/i.exec(b);
  return !!m && m[1] !== '1';
};

/**
 * A main clone with `main`, a read-only linked worktree (the pin) and a sibling linked worktree on another card's branch
 * `guildwise/gwp-2-x` (a Build shift of GWP-2), then the read-only snapshot.
 */
async function setup() {
  const repo = makeRepo();
  const wt = join(tmp('wt-'), 'ro');
  sh(repo.clone, 'git', ['worktree', 'add', '-b', BRANCH, wt, 'main']);
  const sib = join(tmp('wt-'), 'build');
  sh(repo.clone, 'git', ['worktree', 'add', '-b', 'guildwise/gwp-2-x', sib, 'main']);
  sh(repo.clone, 'git', ['branch', 'guildwise/gwp-5-gone', 'main']);
  const pin = await pinRepo(wt, repo.clone);
  const snap = await snapshotRepo(pin, BRANCH);
  const rev = (r: string) => sh(repo.clone, 'git', ['rev-parse', r]);
  const has = (r: string) => {
    try {
      sh(repo.clone, 'git', ['rev-parse', '--verify', '-q', r]);
      return true;
    } catch {
      return false;
    }
  };
  return { repo, wt, sib, pin, snap, rev, has, mainSha: rev('main') };
}

describe('read-only rollback and other writers (GWP-444)', () => {
  it("leaves another session's created branch, a sibling worktree's commit and a runner-touched branch as they are", async () => {
    const t = await setup();
    // 1. another card's branch created in the main clone (not journaled, no committing window)
    sh(t.repo.clone, 'git', ['branch', 'guildwise/gwp-3-new', 'main']);
    // 2. a commit in the sibling worktree moves its card branch
    sh(t.sib, 'git', ['commit', '--allow-empty', '-qm', 'build work']);
    const sibTip = t.rev('guildwise/gwp-2-x');
    // 3. the runner creates a card branch (journaled), then that card's session commits on it
    sh(t.repo.clone, 'git', ['branch', 'guildwise/gwp-4-y', 'main']);
    const journal = [
      { ref: 'refs/heads/guildwise/gwp-4-y', old: '0'.repeat(40), new: t.mainSha, at: Date.now() },
    ];
    const tmpWt = join(tmp('wt-'), 'y');
    sh(t.repo.clone, 'git', ['worktree', 'add', tmpWt, 'guildwise/gwp-4-y']);
    sh(tmpWt, 'git', ['commit', '--allow-empty', '-qm', 'y work']);
    const yTip = t.rev('guildwise/gwp-4-y');
    sh(t.repo.clone, 'git', ['worktree', 'remove', '--force', tmpWt]);

    const opts: CompareOpts = { journal, otherCardBranch, otherWriterLive: () => false };
    const undone = await restoreRepo(t.snap, BRANCH, opts);

    expect(t.has('refs/heads/guildwise/gwp-3-new')).toBe(true);
    expect(t.rev('guildwise/gwp-3-new')).toBe(t.mainSha);
    expect(t.rev('guildwise/gwp-2-x')).toBe(sibTip);
    expect(t.rev('guildwise/gwp-4-y')).toBe(yTip);
    expect(undone.undone.map((c) => c.name)).toEqual([]);
    expect(undone.left.map((c) => c.name).sort()).toEqual([
      'refs/heads/guildwise/gwp-2-x',
      'refs/heads/guildwise/gwp-3-new',
      'refs/heads/guildwise/gwp-4-y',
    ]);
  });
});
