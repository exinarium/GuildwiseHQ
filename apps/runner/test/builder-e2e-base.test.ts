import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { BUILTIN_ROLES } from '@aom/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { knowClone, recordTip, setTipStore, TipStore, tipStore } from '../src/git/pushable-tips.ts';
import { ensureWorktree } from '../src/git/worktrees.ts';
import { runGuard, snapshotBranches } from '../src/shifts/guard.ts';
import { cleanupTmp, makeRepo, sh, tmp } from './helpers.ts';

cleanupTmp();
const builder = BUILTIN_ROLES.find((r) => r.key === 'builder')!;
const E2E = ['e2e/**'];

/** main has e2e/a.spec.ts; the card branch's earlier work (tester) changed it and the builder shift starts from there. */
async function setup() {
  const repo = makeRepo();
  mkdirSync(join(repo.clone, 'e2e'), { recursive: true });
  writeFileSync(join(repo.clone, 'e2e', 'a.spec.ts'), 'base\n');
  sh(repo.clone, 'git', ['add', '-A']);
  sh(repo.clone, 'git', ['commit', '-m', 'add e2e']);
  sh(repo.clone, 'git', ['push', 'origin', 'main']);
  const path = join(tmp(), 'wt');
  await ensureWorktree({
    repoPath: repo.clone,
    roots: ['/'],
    spec: {
      mode: 'create',
      repoId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a1',
      remoteUrlNormalized: 'x',
      baseBranch: 'main',
      branchName: 'aom/toy-1-x',
    },
    defaultPath: path,
  });
  const write = (rel: string, content: string, commit = false) => {
    mkdirSync(join(path, rel, '..'), { recursive: true });
    writeFileSync(join(path, rel), content);
    if (commit) {
      sh(path, 'git', ['add', '-A']);
      sh(path, 'git', ['commit', '-m', `edit ${rel}`]);
    }
  };
  write('e2e/a.spec.ts', 'tester change\n', true);
  const startSha = String(sh(path, 'git', ['rev-parse', 'HEAD'])).trim();
  const branchesAtStart = await snapshotBranches(path);
  // origin's tip of the base as the runner reads it at the shift start (the trusted base of the comparison)
  const baseSha = sh(repo.origin, 'git', ['rev-parse', 'main']);
  const guard = (baseBranch: string | undefined = 'main') =>
    runGuard({
      worktree: path,
      roleKey: 'builder',
      permissions: builder.permissions,
      branchName: 'aom/toy-1-x',
      startSha,
      branchesAtStart,
      e2eGlobs: E2E,
      ...(baseBranch ? { baseBranch, baseSha, baseFromOrigin: true } : {}),
    });
  return { path, write, guard, startSha, branchesAtStart };
}

describe('builder_edited_e2e is judged against the branch base', () => {
  it('reverting an e2e file the branch had already changed to its base content passes (uncommitted or committed)', async () => {
    const t = await setup();
    t.write('e2e/a.spec.ts', 'base\n');
    expect(await t.guard()).toEqual([]);
    t.write('e2e/a.spec.ts', 'base\n', true);
    expect(await t.guard()).toEqual([]);
  });

  it('a net change relative to base is still flagged', async () => {
    const t = await setup();
    t.write('e2e/a.spec.ts', 'builder edit\n');
    expect((await t.guard()).map((v) => v.rule)).toEqual(['builder_edited_e2e']);
    t.write('e2e/new.spec.ts', 'new\n');
    expect((await t.guard())[0]?.detail).toContain('e2e/new.spec.ts');
  });

  it('without a base branch every changed e2e path counts (previous behaviour)', async () => {
    const t = await setup();
    t.write('e2e/a.spec.ts', 'base\n');
    expect((await t.guard('')).map((v) => v.rule)).toEqual(['builder_edited_e2e']);
  });

  it('deleting an e2e file that exists on base is flagged', async () => {
    const t = await setup();
    sh(t.path, 'git', ['rm', '-q', 'e2e/a.spec.ts']);
    expect((await t.guard()).map((v) => v.rule)).toEqual(['builder_edited_e2e']);
  });
});

describe('builder_edited_e2e counts only real test content (BLOCKERS.md section 2)', () => {
  it('editing e2e/README.md, e2e/package.json or e2e/video/screens.json passes; editing a spec fails as before', async () => {
    const t = await setup();
    t.write('e2e/README.md', '# how to run\n', true);
    t.write('e2e/package.json', '{"name":"e2e"}\n', true);
    t.write('e2e/video/screens.json', '{"screens":[]}\n');
    expect(await t.guard()).toEqual([]);
    t.write('e2e/a.spec.ts', 'builder edit\n');
    const v = await t.guard();
    expect(v.map((x) => x.rule)).toEqual(['builder_edited_e2e']);
    expect(v[0]?.detail).toContain('e2e/a.spec.ts');
    expect(v[0]?.detail).not.toContain('README');
  });

  it('a base merge that brings E2E changes, then the guard, passes', async () => {
    const t = await setup();
    // main moves on: another card's tester added and changed specs
    const repo = String(
      sh(t.path, 'git', ['rev-parse', '--path-format=absolute', '--git-common-dir']),
    ).trim();
    const clone = join(repo, '..');
    mkdirSync(join(clone, 'e2e'), { recursive: true });
    writeFileSync(join(clone, 'e2e', 'b.spec.ts'), 'from main\n');
    sh(clone, 'git', ['add', '-A']);
    sh(clone, 'git', ['commit', '-m', 'another card: e2e b']);
    sh(clone, 'git', ['push', 'origin', 'main']);
    const tip = String(sh(t.path, 'git', ['rev-parse', 'origin/main'])).trim();
    sh(t.path, 'git', ['merge', '--no-edit', 'origin/main']);
    t.write('src/feature.ts', 'export const x = 1;\n', true);
    const guard = await runGuard({
      worktree: t.path,
      roleKey: 'builder',
      permissions: builder.permissions,
      branchName: 'aom/toy-1-x',
      startSha: t.startSha,
      branchesAtStart: t.branchesAtStart,
      e2eGlobs: E2E,
      baseBranch: 'main',
      baseTipShas: [tip],
    });
    expect(guard).toEqual([]);
  });
});

// Build ahead: the conflict build of card TOY-2 (built on TOY-1's branch) merges TOY-1's new head, which the server
// recorded as the stack target. TOY-1's tester wrote specs there; they are not TOY-2's builder's work.
describe('builder_edited_e2e in the conflict build of a stacked card', () => {
  let saved: TipStore | null;
  beforeEach(() => {
    saved = tipStore();
    setTipStore(TipStore.forRoot(mkdtempSync(join(tmp(), 'tips-'))));
  });
  afterEach(() => setTipStore(saved));

  const A_BRANCH = 'aom/toy-1-base';
  const B_BRANCH = 'aom/toy-2-builds-on';
  const commit = (cwd: string, files: Record<string, string>, msg = Object.keys(files).join(' ')) => {
    for (const [f, text] of Object.entries(files)) {
      mkdirSync(dirname(join(cwd, f)), { recursive: true });
      writeFileSync(join(cwd, f), text);
    }
    sh(cwd, 'git', ['add', '-A']);
    sh(cwd, 'git', ['commit', '-qm', msg]);
    return sh(cwd, 'git', ['rev-parse', 'HEAD']);
  };

  /** TOY-1 reviewed with a spec; TOY-2 cut from it with its own commit; TOY-1's tester then adds a spec (`next`). */
  async function stackedConflictBuild() {
    const repo = makeRepo();
    await knowClone(repo.clone);
    const aPath = join(tmp(), 'wt', 'TOY-1');
    sh(repo.clone, 'git', ['worktree', 'add', '-q', '-b', A_BRANCH, aPath, 'main']);
    const reviewed = commit(aPath, { 'src/a.ts': 'a\n', 'e2e/a.spec.ts': 'a spec\n' });
    await recordTip(repo.clone, `refs/heads/${A_BRANCH}`, reviewed, 'shift-end');
    const path = join(tmp(), 'wt', 'TOY-2');
    await ensureWorktree({
      repoPath: repo.clone,
      roots: ['/'],
      spec: {
        mode: 'create',
        repoId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a1',
        remoteUrlNormalized: 'x',
        baseBranch: 'main',
        branchName: B_BRANCH,
        stack: { baseCardRef: 'TOY-1', baseBranch: A_BRANCH, baseSha: reviewed },
      },
      defaultPath: path,
    });
    const startSha = commit(path, { 'src/b.ts': 'b\n' });
    const next = commit(aPath, { 'e2e/a2.spec.ts': 'tester spec\n', 'src/a.ts': 'a2\n' });
    await recordTip(repo.clone, `refs/heads/${A_BRANCH}`, next, 'shift-end');
    const branchesAtStart = await snapshotBranches(path);
    // the conflict build merges the recorded target
    const merge = (sha: string) => sh(path, 'git', ['merge', '-q', '--no-edit', sha]);
    // as the supervisor passes it for a stacked shift (baseFromOrigin not set)
    const guard = (stackTargetSha?: string) =>
      runGuard({
        worktree: path,
        roleKey: 'builder',
        permissions: builder.permissions,
        branchName: B_BRANCH,
        startSha,
        baseSha: reviewed,
        baseBranch: 'main',
        branchesAtStart,
        e2eGlobs: E2E,
        cardRef: 'TOY-2',
        projectKey: 'TOY',
        ...(stackTargetSha ? { stackTargetSha } : {}),
      });
    return { repo, path, aPath, next, merge, guard };
  }
  const e2eViolation = (v: Awaited<ReturnType<typeof runGuard>>) =>
    v.find((x) => x.rule === 'builder_edited_e2e');

  it("merging the base card's recorded head with its tester's specs passes", async () => {
    const t = await stackedConflictBuild();
    t.merge(t.next);
    expect(e2eViolation(await t.guard(t.next))).toBeUndefined();
  });

  it('a spec the builder edits or adds on top of the merged target is still flagged', async () => {
    const t = await stackedConflictBuild();
    t.merge(t.next);
    commit(t.path, { 'e2e/a2.spec.ts': 'builder edit\n' });
    expect(e2eViolation(await t.guard(t.next))?.paths).toEqual(['e2e/a2.spec.ts']);

    const u = await stackedConflictBuild();
    u.merge(u.next);
    commit(u.path, { 'e2e/b.spec.ts': 'builder spec\n' });
    expect(e2eViolation(await u.guard(u.next))?.paths).toEqual(['e2e/b.spec.ts']);
  });

  it('a newer head of the base card than the recorded target is not trusted', async () => {
    const t = await stackedConflictBuild();
    const newer = commit(t.aPath, { 'e2e/a3.spec.ts': 'unreviewed\n' });
    t.merge(newer);
    expect(e2eViolation(await t.guard(t.next))?.paths).toEqual(['e2e/a3.spec.ts']);
  });

  it('without a stack target the guard behaves as before: the merged specs count', async () => {
    const t = await stackedConflictBuild();
    t.merge(t.next);
    expect(e2eViolation(await t.guard())?.paths).toEqual(['e2e/a2.spec.ts']);
  });

  it('the stack target is ignored when the base was read from origin', async () => {
    const t = await stackedConflictBuild();
    t.merge(t.next);
    const v = await runGuard({
      worktree: t.path,
      roleKey: 'builder',
      permissions: builder.permissions,
      branchName: B_BRANCH,
      startSha: sh(t.path, 'git', ['rev-parse', 'HEAD~1']),
      baseSha: sh(t.repo.origin, 'git', ['rev-parse', 'main']),
      baseFromOrigin: true,
      baseBranch: 'main',
      branchesAtStart: await snapshotBranches(t.path),
      e2eGlobs: E2E,
      stackTargetSha: t.next,
    });
    expect(e2eViolation(v)?.paths).toEqual(['e2e/a2.spec.ts']);
  });
});
