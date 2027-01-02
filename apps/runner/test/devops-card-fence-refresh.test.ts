import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { holdWorktree, usedSince } from '../src/adapters/sandbox-placeholders.ts';
import {
  type CardWorktreeSnapshot,
  enforceCardFence,
  restartCardFence,
  snapshotCardWorktrees,
} from '../src/devops/card-fence.ts';
import { runRepair } from '../src/devops/repair/service.ts';
import type { RepairDeps } from '../src/devops/repair/types.ts';
import { BranchLedger } from '../src/git/branch-ledger.ts';
import { TipStore } from '../src/git/pushable-tips.ts';
import { cleanupTmp, makeRepo, sh, tmp } from './helpers.ts';

cleanupTmp();

/**
 * GWP-921: after a repair released its worktree hold, the runner restarts the DevOps card fence. The start time must be
 * read before the refresh snapshot (a shift that holds and releases another worktree while the snapshot runs is "used
 * since"), and the repair's own hold, released just before, must not hide a later DevOps change (the 1 ms).
 * The clock is a manual `Date.now` (no timers, no real waits).
 */

const BRANCH_1 = 'guildwise/gwp-1-card';
const BRANCH_2 = 'guildwise/gwp-2-card';

function fixture() {
  const repo = makeRepo();
  const root = tmp();
  const wtRoot = join(root, 'worktrees');
  const wt1 = join(wtRoot, 'GWP-abc', 'GWP-1');
  const wt2 = join(wtRoot, 'GWP-abc', 'GWP-2');
  mkdirSync(dirname(wt1), { recursive: true });
  sh(repo.clone, 'git', ['worktree', 'add', '-q', '-b', BRANCH_1, wt1, 'main']);
  sh(repo.clone, 'git', ['worktree', 'add', '-q', '-b', BRANCH_2, wt2, 'main']);
  const dataDir = join(root, 'data');
  mkdirSync(dataDir, { recursive: true });
  const ledger = BranchLedger.forRoot(dataDir);
  ledger.record(repo.remoteNormalized, BRANCH_1, 'created');
  ledger.record(repo.remoteNormalized, BRANCH_2, 'created');
  const tips = TipStore.forRoot(dataDir);
  const deps: RepairDeps = {
    dataDir,
    worktreesRoot: wtRoot,
    card: {
      ref: 'GWP-1',
      projectKey: 'GWP',
      branch: BRANCH_1,
      worktreePath: wt1,
      remoteUrlNormalized: repo.remoteNormalized,
      workingBranch: 'development',
    },
    by: { shiftId: 'shift-devops-1', agentId: 'agent-1' },
    orgId: 'org-1',
    isDevops: true,
    guard: { home: join(root, 'home') },
    privateRoots: [join(root, 'private')],
    protectedBranches: [],
    ledger,
    tips,
  };
  const commitIn = (wt: string, name: string): string => {
    writeFileSync(join(wt, name), `${name}\n`);
    sh(wt, 'git', ['add', '-A']);
    sh(wt, 'git', ['commit', '-q', '-m', name]);
    return sh(wt, 'git', ['rev-parse', 'HEAD']).trim();
  };
  return { repo, wtRoot, wt1, wt2, deps, commitIn };
}

type Fence = { before: CardWorktreeSnapshot; startedAtMs: number };

/** The DevOps shift's check, built like the supervisor builds it (usedByOthers from the fence start). */
const checkWith = (wtRoot: string, fence: Fence) =>
  enforceCardFence({
    root: wtRoot,
    before: fence.before,
    shiftId: 'shift-devops-1',
    usedByOthers: (p) => usedSince(p, fence.startedAtMs),
  });

describe('DevOps card fence: restart after a repair (GWP-921)', () => {
  let clock = 0;
  beforeEach(() => {
    clock = 1_000;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('a slow refresh snapshot: another shift holds, moves its branch and releases during it; the check reports and moves nothing', async () => {
    const f = fixture();
    // the repair's worktree starts detached, with one commit of its own to reattach to the card branch
    sh(f.wt1, 'git', ['checkout', '-q', '--detach']);
    f.commitIn(f.wt1, 'one.txt');
    const fence: Fence = { before: await snapshotCardWorktrees(f.wtRoot), startedAtMs: clock };

    // the refresh snapshot: the real one reads GWP-2 at its old tip, then another shift moves GWP-2 while it still runs
    const slowSnapshot = async (): Promise<CardWorktreeSnapshot> => {
      const snap = await snapshotCardWorktrees(f.wtRoot);
      clock += 5;
      const release = holdWorktree(f.wt2, 'shift-other-card');
      const moved = f.commitIn(f.wt2, 'other-card.txt');
      release();
      clock += 5;
      expect(moved).not.toBe(snap.get(f.wt2)?.head);
      return snap;
    };

    f.deps.fenceCheck = async () => null;
    f.deps.fenceRefresh = () => restartCardFence(fence, slowSnapshot);
    const r = await runRepair(f.deps, { action: 'worktree-reattach', params: {} });
    expect(r.decision, r.report).toBe('done');

    const movedTip = sh(f.wt2, 'git', ['rev-parse', 'HEAD']).trim();
    const findings = await checkWith(f.wtRoot, fence);
    expect(findings).toEqual([]);
    // GWP-2 keeps the commit of the other shift: not reverted, not moved back
    expect(sh(f.wt2, 'git', ['rev-parse', 'HEAD']).trim()).toBe(movedTip);
    expect(sh(f.wt2, 'git', ['status', '--porcelain'])).toBe('');
  });

  it('a real DevOps change after the refresh is refused and put back, in the repaired worktree and in the other one', async () => {
    const f = fixture();
    sh(f.wt1, 'git', ['checkout', '-q', '--detach']);
    f.commitIn(f.wt1, 'one.txt');
    const fence: Fence = { before: await snapshotCardWorktrees(f.wtRoot), startedAtMs: clock };

    f.deps.fenceCheck = async () => null;
    // the clock stays frozen through the repair and the refresh: the repair's release and the refresh's start time are
    // the same millisecond, the worst case for the repair's own hold (the 1 ms keeps it from counting as "used since")
    f.deps.fenceRefresh = () => restartCardFence(fence, () => snapshotCardWorktrees(f.wtRoot));
    const r = await runRepair(f.deps, { action: 'worktree-reattach', params: {} });
    expect(r.decision, r.report).toBe('done');

    const repairedTip = sh(f.wt1, 'git', ['rev-parse', 'HEAD']).trim();
    const otherTip = sh(f.wt2, 'git', ['rev-parse', 'HEAD']).trim();

    // the DevOps shift changes both worktrees after the refresh, with nobody holding them
    clock += 5;
    f.commitIn(f.wt1, 'devops-edit-1.txt');
    f.commitIn(f.wt2, 'devops-edit-2.txt');

    const findings = await checkWith(f.wtRoot, fence);
    expect(findings.map((x) => x.path).sort()).toEqual([f.wt1, f.wt2].sort());
    expect(findings.every((x) => x.reverted)).toBe(true);
    expect(sh(f.wt1, 'git', ['rev-parse', 'HEAD']).trim()).toBe(repairedTip);
    expect(sh(f.wt2, 'git', ['rev-parse', 'HEAD']).trim()).toBe(otherTip);
    expect(sh(f.wt1, 'git', ['status', '--porcelain'])).toBe('');
    expect(sh(f.wt2, 'git', ['status', '--porcelain'])).toBe('');
  });

  it('the start time is read before the snapshot and set together with the snapshot, once it has resolved', async () => {
    const f = fixture();
    const fence: Fence = { before: await snapshotCardWorktrees(f.wtRoot), startedAtMs: 1 };
    const oldBefore = fence.before;
    let seenDuring: { startedAtMs: number; before: CardWorktreeSnapshot } | null = null;
    await restartCardFence(fence, async () => {
      clock += 7;
      // a check that runs while the refresh snapshot is still taken keeps the old, consistent pair
      seenDuring = { startedAtMs: fence.startedAtMs, before: fence.before };
      return snapshotCardWorktrees(f.wtRoot);
    });
    expect(seenDuring).toEqual({ startedAtMs: 1, before: oldBefore });
    // read at the call (1000), before the snapshot moved the clock to 1007: the refresh does not stamp its own end
    expect(fence.startedAtMs).toBe(1_001);
    expect(fence.before).not.toBe(oldBefore);
  });

  it('a snapshot that throws changes neither the start time nor the baseline', async () => {
    const f = fixture();
    const fence: Fence = { before: await snapshotCardWorktrees(f.wtRoot), startedAtMs: 5 };
    const oldBefore = fence.before;
    await expect(
      restartCardFence(fence, async () => {
        throw new Error('disk gone');
      }),
    ).rejects.toThrow('disk gone');
    expect(fence.startedAtMs).toBe(5);
    expect(fence.before).toBe(oldBefore);
  });
});
