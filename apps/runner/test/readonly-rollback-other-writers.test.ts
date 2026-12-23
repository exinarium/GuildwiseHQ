import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readOnlyRepoViolations, repoCompareOpts } from '../src/shifts/guard.ts';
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

  it("restores the shift's own changes and reports only them as violations; other writers' refs are warned", async () => {
    const t = await setup();
    const other = sh(t.repo.clone, 'git', ['commit-tree', '-m', 'x', `${t.mainSha}^{tree}`]);
    // own: main moved (protected) and a tag (not a branch)
    sh(t.repo.clone, 'git', ['update-ref', 'refs/heads/main', other]);
    sh(t.repo.clone, 'git', ['tag', 'v-x', t.mainSha]);
    // another writer: another card's branch
    sh(t.repo.clone, 'git', ['branch', 'guildwise/gwp-3-new', 'main']);
    const warns: string[] = [];
    const input = {
      repoAtStart: t.snap,
      branchName: BRANCH,
      cardRef: 'GWP-1',
      projectKey: 'GWP',
      protectedBranches: ['main'],
      onWarn: (m: string) => warns.push(m),
    };
    const violations = await readOnlyRepoViolations(input);
    expect(violations.map((v) => v.rule)).toEqual(['readonly_ref_changed']);
    expect(violations[0]?.paths?.sort()).toEqual(['refs/heads/main', 'refs/tags/v-x']);
    expect(warns.join('\n')).toContain('refs/heads/guildwise/gwp-3-new created');
    expect(warns.join('\n')).toContain("another card's branch");

    const r = await restoreRepo(t.snap, BRANCH, repoCompareOpts(input));
    expect(r.undone.map((c) => c.name).sort()).toEqual(['refs/heads/main', 'refs/tags/v-x']);
    expect(t.rev('main')).toBe(t.mainSha);
    expect(t.has('refs/tags/v-x')).toBe(false);
    expect(t.has('refs/heads/guildwise/gwp-3-new')).toBe(true);
  });

  it('a non-card branch is left while another writer is live, restored otherwise; own commits are restored always', async () => {
    const t = await setup();
    sh(t.repo.clone, 'git', ['branch', 'tmp', 'main']);
    // own evidence: a commit in the read-only checkout on a new branch
    sh(t.wt, 'git', ['switch', '-q', '-c', 'scratch']);
    sh(t.wt, 'git', ['commit', '--allow-empty', '-qm', 'own']);
    const live = await compareRepo(t.snap, await readRepoState(t.pin, BRANCH, t.snap.hookDirs), {
      otherWriterLive: () => true,
    });
    expect(live.find((c) => c.name === 'refs/heads/tmp')?.by).toBe('other');
    expect(live.find((c) => c.name === 'refs/heads/scratch')?.by).toBe('shift');
    const r = await restoreRepo(t.snap, BRANCH, { otherWriterLive: () => false });
    expect(r.undone.map((c) => c.name).sort()).toEqual(['refs/heads/scratch', 'refs/heads/tmp']);
    expect(t.has('refs/heads/tmp')).toBe(false);
  });

  it('a deleted other-card branch is not re-created; a runner move journaled with the exact value is kept', async () => {
    const t = await setup();
    sh(t.repo.clone, 'git', ['branch', '-D', 'guildwise/gwp-5-gone']);
    const other = sh(t.repo.clone, 'git', ['commit-tree', '-m', 'x', `${t.mainSha}^{tree}`]);
    sh(t.repo.clone, 'git', ['update-ref', 'refs/heads/main', other]);
    const journal = [{ ref: 'refs/heads/main', old: t.mainSha, new: other, at: Date.now() }];
    const r = await restoreRepo(t.snap, BRANCH, { journal, otherCardBranch });
    expect(t.has('refs/heads/guildwise/gwp-5-gone')).toBe(false);
    expect(t.rev('main')).toBe(other);
    expect(r.undone).toEqual([]);
    expect(r.left.map((c) => c.name)).toEqual(['refs/heads/guildwise/gwp-5-gone']);
  });

  it('an own ref another writer moves between the plan and the transaction is left, not quarantined', async () => {
    const t = await setup();
    sh(t.repo.clone, 'git', ['branch', 'tmp', 'main']);
    const third = sh(t.repo.clone, 'git', ['commit-tree', '-m', 'third', `${t.mainSha}^{tree}`]);
    let calls = 0;
    const r = await restoreRepo(t.snap, BRANCH, {
      // called while the first plan is made: another writer moves tmp right after it
      otherWriterLive: () => {
        if (calls++ === 0) sh(t.repo.clone, 'git', ['update-ref', 'refs/heads/tmp', third]);
        return false;
      },
    });
    expect(t.rev('tmp')).toBe(third);
    expect(r.left.map((c) => `${c.name}:${c.why}`)).toEqual(['refs/heads/tmp:moved during the rollback']);
  });

  it('the packed path is compare-and-swap: a packed own ref moved by another writer is not overwritten', async () => {
    const t = await setup();
    sh(t.repo.clone, 'git', ['branch', 'packed-only', 'main']);
    const snap = await snapshotRepo(t.pin, BRANCH);
    sh(t.repo.clone, 'git', ['pack-refs', '--all']);
    const third = sh(t.repo.clone, 'git', ['commit-tree', '-m', 'third', `${t.mainSha}^{tree}`]);
    const packed = join(t.pin.commonDir, 'packed-refs');
    // the packed value changes behind git's back (a loose ref shadows nothing here)
    writeFileSync(
      packed,
      readFileSync(packed, 'utf8').replace(
        `${t.mainSha} refs/heads/packed-only`,
        `${third} refs/heads/packed-only`,
      ),
    );
    // another writer moves it again before the restore writes it (loose value wins)
    const fourth = sh(t.repo.clone, 'git', ['commit-tree', '-m', 'fourth', `${t.mainSha}^{tree}`]);
    let calls = 0;
    await restoreRepo(snap, BRANCH, {
      otherWriterLive: () => {
        if (calls++ === 0) sh(t.repo.clone, 'git', ['update-ref', 'refs/heads/packed-only', fourth]);
        return false;
      },
    }).catch(() => undefined);
    expect(t.rev('packed-only')).toBe(fourth);
  });

  it('an empty loose ref planted under refs/heads does not break the snapshot or the restore', async () => {
    const t = await setup();
    const plant = join(t.pin.commonDir, 'refs', 'heads', 'planted');
    writeFileSync(plant, '');
    const snap = await snapshotRepo(t.pin, BRANCH);
    expect(existsSync(plant)).toBe(false);
    writeFileSync(plant, '');
    const r = await restoreRepo(snap, BRANCH);
    expect(r.undone).toEqual([]);
    expect(existsSync(plant)).toBe(false);
  });
});
