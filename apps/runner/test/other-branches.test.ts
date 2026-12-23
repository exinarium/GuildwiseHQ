import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { snapshotBranches } from '../src/shifts/guard.ts';
import {
  describeOtherBranch,
  type OtherBranchInput,
  otherBranchChanges,
  restoreOtherBranches,
} from '../src/shifts/other-branches.ts';
import { cleanupTmp, makeRepo, sh, tmp } from './helpers.ts';

afterEach(() => cleanupTmp());

const OWN = 'guildwise/gwp-1-a';

/** A card worktree on GWP-1's branch; GWP-2's and GWP-3's branches exist at the start. */
async function setup() {
  const repo = makeRepo();
  sh(repo.clone, 'git', ['branch', 'guildwise/gwp-2-b', 'main']);
  sh(repo.clone, 'git', ['branch', 'guildwise/gwp-3-c', 'main']);
  const wt = join(tmp('wt-'), 'card');
  sh(repo.clone, 'git', ['worktree', 'add', '-q', '-b', OWN, wt, 'main']);
  const branchesAtStart = await snapshotBranches(wt);
  const startedAtMs = Date.now() - 1000;
  const rev = (r: string) => sh(repo.clone, 'git', ['rev-parse', r]);
  const has = (r: string) => {
    try {
      sh(repo.clone, 'git', ['rev-parse', '--verify', '-q', r]);
      return true;
    } catch {
      return false;
    }
  };
  const input = (over: Partial<OtherBranchInput> = {}): OtherBranchInput => ({
    worktree: wt,
    branchName: OWN,
    branchesAtStart,
    startedAtMs,
    cardRef: 'GWP-1',
    projectKey: 'GWP',
    protectedBranches: ['main'],
    syncOnly: async () => false,
    ...over,
  });
  return { repo, wt, rev, has, input, mainSha: rev('main') };
}

describe('other cards branches without the shield (GWP-538 R2)', () => {
  it('puts back a moved, a deleted and a created other-card branch; the moved one is the shift own work', async () => {
    const t = await setup();
    // the session commits in its own worktree and points another card's branch at it, deletes one and creates one
    sh(t.wt, 'git', ['commit', '--allow-empty', '-qm', 'mine']);
    const mine = t.rev(OWN);
    sh(t.wt, 'git', ['branch', '-f', 'guildwise/gwp-2-b', mine]);
    sh(t.wt, 'git', ['branch', '-D', 'guildwise/gwp-3-c']);
    const elsewhere = sh(t.repo.clone, 'git', ['commit-tree', '-m', 'x', `${t.mainSha}^{tree}`]);
    sh(t.wt, 'git', ['branch', 'guildwise/gwp-4-d', elsewhere]);
    // the own card branch moved too, and a non-card branch: neither is a candidate
    sh(t.wt, 'git', ['branch', 'scratch', 'main']);
    const changes = await otherBranchChanges(t.input());
    expect(changes.map((c) => `${c.branch}:${c.own}`)).toEqual([
      'guildwise/gwp-2-b:true',
      'guildwise/gwp-3-c:false',
      'guildwise/gwp-4-d:false',
    ]);
    expect(changes.map(describeOtherBranch).join('; ')).toMatch(/gwp-3-c \(deleted, was [0-9a-f]{10}\)/);
    const r = await restoreOtherBranches(t.wt, changes);
    expect(r.raced).toEqual([]);
    expect(t.rev('guildwise/gwp-2-b')).toBe(t.mainSha);
    expect(t.rev('guildwise/gwp-3-c')).toBe(t.mainSha);
    expect(t.has('refs/heads/guildwise/gwp-4-d')).toBe(false);
    // the own card branch keeps its commit
    expect(t.rev(OWN)).toBe(mine);
    expect(t.has('refs/heads/scratch')).toBe(true);
  });

  it('leaves what the runner journaled, a live card session and a sync-only move', async () => {
    const t = await setup();
    const other = sh(t.repo.clone, 'git', ['commit-tree', '-m', 'x', `${t.mainSha}^{tree}`]);
    sh(t.repo.clone, 'git', ['update-ref', 'refs/heads/guildwise/gwp-2-b', other]);
    sh(t.repo.clone, 'git', ['update-ref', 'refs/heads/guildwise/gwp-3-c', other]);
    sh(t.repo.clone, 'git', ['branch', 'guildwise/gwp-4-d', 'main']);
    const changes = await otherBranchChanges(
      t.input({
        refJournal: () => [
          { ref: 'refs/heads/guildwise/gwp-2-b', old: t.mainSha, new: other, at: Date.now() },
        ],
        committingBranches: () => new Set(['guildwise/gwp-3-c']),
        syncOnly: async (tip) => tip === t.mainSha,
      }),
    );
    expect(changes).toEqual([]);
  });

  it('the own card branch can be created and moved: no finding', async () => {
    const t = await setup();
    sh(t.wt, 'git', ['commit', '--allow-empty', '-qm', 'one']);
    sh(t.wt, 'git', ['commit', '--allow-empty', '-qm', 'two']);
    expect(await otherBranchChanges(t.input())).toEqual([]);
  });

  it('a branch that moved again since it was read is left (compare-and-swap)', async () => {
    const t = await setup();
    const other = sh(t.repo.clone, 'git', ['commit-tree', '-m', 'x', `${t.mainSha}^{tree}`]);
    sh(t.repo.clone, 'git', ['update-ref', 'refs/heads/guildwise/gwp-2-b', other]);
    sh(t.repo.clone, 'git', ['branch', 'guildwise/gwp-4-d', 'main']);
    const changes = await otherBranchChanges(t.input());
    const third = sh(t.repo.clone, 'git', ['commit-tree', '-m', 'y', `${t.mainSha}^{tree}`]);
    sh(t.repo.clone, 'git', ['update-ref', 'refs/heads/guildwise/gwp-2-b', third]);
    const r = await restoreOtherBranches(t.wt, changes);
    expect(r.raced.map((c) => c.branch)).toEqual(['guildwise/gwp-2-b']);
    expect(r.restored.map((c) => c.branch)).toEqual(['guildwise/gwp-4-d']);
    expect(t.rev('guildwise/gwp-2-b')).toBe(third);
  });
});
