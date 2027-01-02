import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { BUILTIN_ROLES } from '@aom/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cardChangedPaths } from '../src/git/card-diff.ts';
import { knowClone, recordTip, setTipStore, TipStore, tipStore } from '../src/git/pushable-tips.ts';
import { ensureWorktree } from '../src/git/worktrees.ts';
import { runGuard, snapshotBranches } from '../src/shifts/guard.ts';
import { otherBranchChanges, restoreOtherBranches } from '../src/shifts/other-branches.ts';
import { cleanupTmp, makeRepo, sh, tmp } from './helpers.ts';

// Build ahead: card TOY-2 is built on card TOY-1's branch at TOY-1's reviewed commit. TOY-1's commits sit in TOY-2's
// branch; the shift guards must not count them as TOY-2's changes, and must still catch a real change to another card's
// branch, TOY-1's own included.
cleanupTmp();

let saved: TipStore | null;
beforeEach(() => {
  saved = tipStore();
  setTipStore(TipStore.forRoot(mkdtempSync(join(tmp(), 'tips-'))));
});
afterEach(() => setTipStore(saved));

const A_BRANCH = 'aom/toy-1-base';
const B_BRANCH = 'aom/toy-2-builds-on';

const builder = (() => {
  const r = BUILTIN_ROLES.find((x) => x.key === 'builder');
  if (!r) throw new Error('builder');
  return r;
})();

const commit = (cwd: string, files: string[], msg = files.join(' ')) => {
  for (const f of files) {
    mkdirSync(dirname(join(cwd, f)), { recursive: true });
    writeFileSync(join(cwd, f), f);
  }
  sh(cwd, 'git', ['add', '-A']);
  sh(cwd, 'git', ['commit', '-qm', msg]);
  return sh(cwd, 'git', ['rev-parse', 'HEAD']);
};

/** TOY-1's branch with its own source and an end-to-end spec (its tester's), recorded; TOY-2 cut from it; TOY-3 exists. */
async function setup() {
  const repo = makeRepo();
  await knowClone(repo.clone);
  const aPath = join(tmp(), 'wt', 'TOY-1');
  sh(repo.clone, 'git', ['worktree', 'add', '-q', '-b', A_BRANCH, aPath, 'main']);
  const reviewed = commit(aPath, ['src/a.ts', 'e2e/a.spec.ts']);
  await recordTip(repo.clone, `refs/heads/${A_BRANCH}`, reviewed, 'shift-end');
  sh(repo.clone, 'git', ['branch', 'aom/toy-3-other', 'main']);
  const stack = { baseCardRef: 'TOY-1', baseBranch: A_BRANCH, baseSha: reviewed };
  const path = join(tmp(), 'wt', 'TOY-2');
  const w = await ensureWorktree({
    repoPath: repo.clone,
    roots: ['/'],
    spec: {
      mode: 'create',
      repoId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a1',
      remoteUrlNormalized: 'x',
      baseBranch: 'main',
      branchName: B_BRANCH,
      stack,
    },
    defaultPath: path,
  });
  expect(w.headSha).toBe(reviewed);
  const branchesAtStart = await snapshotBranches(path);
  const startedAtMs = Date.now() - 1000;
  // as the supervisor passes it for a stacked shift: the start and the base are TOY-1's reviewed commit
  const guardInput = {
    worktree: path,
    roleKey: 'builder',
    permissions: builder.permissions,
    branchName: B_BRANCH,
    startSha: reviewed,
    baseSha: reviewed,
    baseBranch: 'main',
    branchesAtStart,
    startedAtMs,
    e2eGlobs: ['e2e/**'],
    protectedBranches: ['main'],
    cardRef: 'TOY-2',
    projectKey: 'TOY',
  };
  const otherInput = {
    worktree: path,
    branchName: B_BRANCH,
    branchesAtStart,
    startedAtMs,
    cardRef: 'TOY-2',
    projectKey: 'TOY',
    protectedBranches: ['main'],
    baseBranch: 'main',
    syncOnly: async () => false,
  };
  const rev = (r: string) => sh(repo.clone, 'git', ['rev-parse', r]);
  return { repo, path, aPath, reviewed, stack, guardInput, otherInput, rev };
}

describe("build ahead: the shift guard on a card built on another card's branch", () => {
  it("does not flag or undo the base card's commits in the card branch", async () => {
    const t = await setup();
    commit(t.path, ['src/b.ts']);
    const rules = (await runGuard(t.guardInput)).map((v) => v.rule);
    expect(rules).not.toContain('commits_on_other_branch');
    // TOY-1's tester's spec is in the branch, but not TOY-2's builder's change
    expect(rules).not.toContain('builder_edited_e2e');
    expect(rules).toEqual([]);
    // the end-of-shift undo (undoOtherBranches) finds nothing to put back: TOY-1's branch did not move
    expect(await otherBranchChanges(t.otherInput)).toEqual([]);
    expect(t.rev(A_BRANCH)).toBe(t.reviewed);
  });

  it("still catches the shift moving the base card's branch, and puts it back", async () => {
    const t = await setup();
    const mine = commit(t.path, ['src/b.ts']);
    // (TOY-1's branch is checked out in its own worktree: the session writes the ref directly)
    sh(t.path, 'git', ['update-ref', `refs/heads/${A_BRANCH}`, mine]);
    const v = await runGuard(t.guardInput);
    expect(v.find((x) => x.rule === 'commits_on_other_branch')?.detail).toContain(A_BRANCH);
    const changes = await otherBranchChanges(t.otherInput);
    expect(changes).toEqual([{ branch: A_BRANCH, from: t.reviewed, to: mine, own: true }]);
    const r = await restoreOtherBranches(t.path, changes);
    expect(r.raced).toEqual([]);
    expect(t.rev(A_BRANCH)).toBe(t.reviewed);
    expect(t.rev(B_BRANCH)).toBe(mine);
  });

  it("still catches a new commit on a third card's branch", async () => {
    const t = await setup();
    commit(t.path, ['src/b.ts']);
    sh(t.path, 'git', ['checkout', '-q', 'aom/toy-3-other']);
    commit(t.path, ['src/c.ts']);
    const own = sh(t.path, 'git', ['rev-parse', 'HEAD']);
    sh(t.path, 'git', ['checkout', '-q', B_BRANCH]);
    const v = await runGuard(t.guardInput);
    expect(v.find((x) => x.rule === 'commits_on_other_branch')?.detail).toContain('aom/toy-3-other');
    const changes = await otherBranchChanges(t.otherInput);
    expect(changes.map((c) => `${c.branch}:${c.to === own}:${c.own}`)).toEqual(['aom/toy-3-other:true:true']);
  });
});

describe('build ahead: the scope of the handoff checks', () => {
  it("counts only the card's own paths against the base card's commit; after the base card landed, against main", async () => {
    const t = await setup();
    commit(t.path, ['src/b.ts']);
    expect(await cardChangedPaths(t.path, 'main', t.stack)).toEqual(['src/b.ts']);
    // landed: the base is the working branch again (here TOY-1's commits are not on main, so they count)
    expect((await cardChangedPaths(t.path, 'main', { ...t.stack, landed: true })).sort()).toEqual([
      'e2e/a.spec.ts',
      'src/a.ts',
      'src/b.ts',
    ]);
  });
});
