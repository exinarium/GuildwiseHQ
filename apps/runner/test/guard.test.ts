import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BUILTIN_ROLES } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { ensureWorktree } from '../src/git/worktrees.ts';
import { autoCommit } from '../src/shifts/autocommit.ts';
import {
  cardRefOfBranch,
  discardOutOfScope,
  discardTestArtifacts,
  resetReadOnlyWorktree,
  runGuard,
  snapshotBranches,
  workRefGuardInput,
} from '../src/shifts/guard.ts';
import { cleanupTmp, makeRepo, sh, tmp } from './helpers.ts';

cleanupTmp();
const role = (k: string) => {
  const r = BUILTIN_ROLES.find((x) => x.key === k);
  if (!r) throw new Error(k);
  return r;
};

/**
 * Origin's branch tips as the runner learns them (its start-of-shift ls-remote and hygiene's periodic read): the guard's
 * trusted origin tips. Read from origin itself, never from the clone's remote-tracking refs.
 */
const originTips = (origin: string): string[] =>
  sh(origin, 'git', ['for-each-ref', '--format=%(objectname)', 'refs/heads'])
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

async function setup(roleKey: string) {
  const repo = makeRepo();
  const path = join(tmp(), 'wt');
  const w = await ensureWorktree({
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
  const startSha = w.headSha;
  const branchesAtStart = await snapshotBranches(path);
  const guard = () =>
    runGuard({
      worktree: path,
      roleKey,
      permissions: role(roleKey).permissions,
      branchName: 'aom/toy-1-x',
      startSha,
      branchesAtStart,
      e2eGlobs: ['e2e/**'],
      // as the supervisor passes it (card 9: an unprotected `main` would be judged by provenance like any other branch)
      protectedBranches: ['main'],
      originTips: originTips(repo.origin),
    });
  return { repo, path, guard };
}

describe('guard', () => {
  it('a clean builder worktree passes, committed or not', async () => {
    const { path, guard } = await setup('builder');
    expect(await guard()).toEqual([]);
    writeFileSync(join(path, 'a.ts'), 'a');
    sh(path, 'git', ['add', '-A']);
    sh(path, 'git', ['commit', '-m', 'a']);
    writeFileSync(join(path, 'b.ts'), 'b');
    expect(await guard()).toEqual([]);
  });

  it('reviewer: uncommitted file, edited file or new commit is reviewer_modified_code', async () => {
    const a = await setup('reviewer');
    expect(await a.guard()).toEqual([]);
    writeFileSync(join(a.path, 'x.txt'), 'x');
    expect((await a.guard()).map((v) => v.rule)).toEqual(['reviewer_modified_code']);

    const b = await setup('reviewer');
    writeFileSync(join(b.path, 'README.md'), 'edited');
    expect((await b.guard())[0]?.rule).toBe('reviewer_modified_code');

    const c = await setup('reviewer');
    writeFileSync(join(c.path, 'x.txt'), 'x');
    sh(c.path, 'git', ['add', '-A']);
    sh(c.path, 'git', ['commit', '-m', 'sneaky']);
    expect((await c.guard())[0]?.rule).toBe('reviewer_modified_code');
  });

  it('tester: only e2e paths may change', async () => {
    const { path, guard } = await setup('tester');
    mkdirSync(join(path, 'e2e'), { recursive: true });
    writeFileSync(join(path, 'e2e', 'a.spec.ts'), 'ok');
    expect(await guard()).toEqual([]);
    writeFileSync(join(path, 'src.ts'), 'not e2e');
    const v = await guard();
    expect(v.map((x) => x.rule)).toEqual(['tester_edited_non_e2e']);
    expect(v[0]?.detail).toContain('src.ts');
  });

  it('any role: switching branches or committing on another branch is flagged', async () => {
    const { repo, path, guard } = await setup('builder');
    sh(path, 'git', ['checkout', '-b', 'rogue']);
    expect((await guard()).map((v) => v.rule)).toContain('wrong_branch');
    writeFileSync(join(path, 'r.txt'), 'r');
    sh(path, 'git', ['add', '-A']);
    sh(path, 'git', ['commit', '-m', 'rogue work']);
    sh(path, 'git', ['checkout', 'aom/toy-1-x']);
    expect((await guard()).map((v) => v.rule)).toEqual(['commits_on_other_branch']); // the new branch itself
    sh(path, 'git', ['branch', '-D', 'rogue']);
    expect(await guard()).toEqual([]);
    // commit on main in the main clone while the shift runs
    writeFileSync(join(repo.clone, 'm.txt'), 'm');
    sh(repo.clone, 'git', ['add', '-A']);
    sh(repo.clone, 'git', ['commit', '-m', 'on main']);
    expect((await guard()).map((v) => v.rule)).toContain('commits_on_other_branch');
  });

  it("card 9: a person's commit on a non-card branch in the main clone passes with a WARN", async () => {
    const repo = makeRepo();
    const path = join(tmp(), 'wt');
    sh(repo.clone, 'git', ['branch', 'feature/x', 'main']);
    const w = await ensureWorktree({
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
    const branchesAtStart = await snapshotBranches(path);
    const startedAtMs = Date.now();
    const warns: string[] = [];
    const guard = () =>
      runGuard({
        worktree: path,
        roleKey: 'builder',
        permissions: role('builder').permissions,
        branchName: 'aom/toy-1-x',
        startSha: w.headSha,
        branchesAtStart,
        e2eGlobs: ['e2e/**'],
        cardRef: 'TOY-1',
        projectKey: 'TOY',
        startedAtMs,
        onWarn: (m) => warns.push(m),
      });
    // the person checks out feature/x in their own clone and commits there while the shift runs
    sh(repo.clone, 'git', ['checkout', 'feature/x']);
    writeFileSync(join(repo.clone, 'hand.txt'), 'h');
    sh(repo.clone, 'git', ['add', '-A']);
    sh(repo.clone, 'git', ['commit', '-m', 'hand commit']);
    expect(await guard()).toEqual([]);
    expect(warns).toEqual(['feature/x gained commits during the shift outside this worktree; not counted']);
    // the shift itself moving that branch to its own commits is still refused
    writeFileSync(join(path, 'a.txt'), 'a');
    sh(path, 'git', ['add', '-A']);
    sh(path, 'git', ['commit', '-m', 'shift work']);
    sh(path, 'git', ['branch', '-f', 'scratch', 'HEAD']);
    const v = await guard();
    expect(v.map((x) => x.rule)).toEqual(['commits_on_other_branch']);
    expect(v[0]?.detail).toContain('scratch (commits made in this worktree)');
  });

  it('card 9: without a HEAD reflog a non-card branch move is still refused as provenance unknown', async () => {
    const { repo, guard } = await setup('builder');
    sh(repo.clone, 'git', ['config', 'core.logAllRefUpdates', 'false']);
    sh(repo.clone, 'git', ['checkout', '-b', 'scratch']);
    writeFileSync(join(repo.clone, 'hand.txt'), 'h');
    sh(repo.clone, 'git', ['add', '-A']);
    sh(repo.clone, 'git', ['commit', '-m', 'hand commit']);
    const v = (await guard()).filter((x) => x.rule === 'commits_on_other_branch');
    expect(v[0]?.detail).toContain('scratch (provenance unknown');
  });
});

describe('guard: runner housekeeping in the shared .git is not the agent', () => {
  it('a saved-work branch and a pull of the working branch during the shift pass; a real commit on another branch is still flagged', async () => {
    const { repo, guard } = await setup('builder');
    // repository hygiene in the owner's checkout: saved-work branch ...
    writeFileSync(join(repo.clone, 'wip.txt'), 'w');
    sh(repo.clone, 'git', ['checkout', '-b', 'guildwise/saved-work/2026-10-13']);
    sh(repo.clone, 'git', ['add', '-A']);
    sh(repo.clone, 'git', ['commit', '-m', 'chore: saved work (Guildwise HQ hygiene)']);
    sh(repo.clone, 'git', ['checkout', 'main']);
    // ... and a fast-forward of main from origin
    const other = join(tmp(), 'other');
    sh(repo.root, 'git', ['clone', repo.origin, other]);
    writeFileSync(join(other, 'theirs.txt'), 't');
    sh(other, 'git', ['add', '-A']);
    sh(other, 'git', ['commit', '-m', 'remote work']);
    sh(other, 'git', ['push', 'origin', 'main']);
    sh(repo.clone, 'git', ['pull', '--ff-only', 'origin', 'main']);
    expect(await guard()).toEqual([]);
    // the agent really commits on main
    writeFileSync(join(repo.clone, 'm.txt'), 'm');
    sh(repo.clone, 'git', ['add', '-A']);
    sh(repo.clone, 'git', ['commit', '-m', 'agent work on main']);
    expect((await guard()).map((v) => v.rule)).toEqual(['commits_on_other_branch']);
  });
});

describe('guard with concurrent shifts', () => {
  it("commits on another card's linked worktree branch are not a violation", async () => {
    const { repo, guard } = await setup('builder');
    const otherPath = join(tmp(), 'wt-other');
    await ensureWorktree({
      repoPath: repo.clone,
      roots: ['/'],
      spec: {
        mode: 'create',
        repoId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a1',
        remoteUrlNormalized: 'x',
        baseBranch: 'main',
        branchName: 'aom/toy-2-y',
      },
      defaultPath: otherPath,
    });
    writeFileSync(join(otherPath, 'o.txt'), 'o');
    sh(otherPath, 'git', ['add', '-A']);
    sh(otherPath, 'git', ['commit', '-m', 'other card']);
    expect(await guard()).toEqual([]);
  });
});

describe('autocommit', () => {
  it('commits leftovers as the owner with a plain message; no-op when clean', async () => {
    const { path } = await setup('builder');
    const env = {
      GIT_AUTHOR_NAME: 'Pieter Jordaan',
      GIT_AUTHOR_EMAIL: 'pieter@example.test',
      GIT_COMMITTER_NAME: 'Pieter Jordaan',
      GIT_COMMITTER_EMAIL: 'pieter@example.test',
    };
    const input = {
      worktree: path,
      ticket: 'DCPL-4276',
      env,
    };
    expect((await autoCommit(input)).committed).toBe(false);
    writeFileSync(join(path, 'left.txt'), 'l');
    expect((await autoCommit(input)).committed).toBe(true);
    expect(sh(path, 'git', ['log', '-1', '--format=%s|%an|%cn'])).toBe(
      'DCPL-4276: Work in progress|Pieter Jordaan|Pieter Jordaan',
    );
    expect(sh(path, 'git', ['status', '--porcelain'])).toBe('');
  });
});

describe('writable globs are enforced for every role (review M3)', () => {
  it('a custom role with writableGlobs may only change matching paths', async () => {
    const { path, repo } = await setup('builder');
    const startSha = sh(path, 'git', ['rev-parse', 'HEAD']);
    const input = (globs: string[] | null) => ({
      worktree: path,
      roleKey: 'release-notes',
      permissions: { mayCommit: true, writableGlobs: globs },
      branchName: 'aom/toy-1-x',
      startSha,
      branchesAtStart: {},
      e2eGlobs: [],
    });
    mkdirSync(join(path, 'notes'), { recursive: true });
    writeFileSync(join(path, 'notes', 'a.md'), 'ok');
    expect((await runGuard(input(['notes/**']))).map((v) => v.rule)).not.toContain(
      'edited_outside_writable_globs',
    );
    writeFileSync(join(path, 'src.ts'), 'nope');
    const v = await runGuard(input(['notes/**']));
    expect(v.map((x) => x.rule)).toContain('edited_outside_writable_globs');
    expect(v.find((x) => x.rule === 'edited_outside_writable_globs')?.detail).toContain('src.ts');
    // null means the whole worktree; an empty list means nothing
    expect((await runGuard(input(null))).map((x) => x.rule)).not.toContain('edited_outside_writable_globs');
    expect((await runGuard(input([]))).map((x) => x.rule)).toContain('edited_outside_writable_globs');
    // and the runner throws the out-of-scope edit away instead of committing it
    const dropped = await discardOutOfScope(input(['notes/**']));
    expect(dropped.discarded).toEqual(['src.ts']);
    expect(repo.clone).toBeTruthy();
  });
});

describe('read-only roles are rolled back (review M4)', () => {
  it('reset --hard to the start sha and clean, also after a commit or a stray branch', async () => {
    const { path } = await setup('reviewer');
    const startSha = sh(path, 'git', ['rev-parse', 'HEAD']);
    const input = { worktree: path, branchName: 'aom/toy-1-x', startSha };
    expect(await resetReadOnlyWorktree(input)).toBe(false);

    writeFileSync(join(path, 'x.txt'), 'untracked');
    writeFileSync(join(path, 'README.md'), 'edited');
    mkdirSync(join(path, 'newdir'));
    writeFileSync(join(path, 'newdir', 'n.txt'), 'n');
    sh(path, 'git', ['checkout', '-b', 'rogue']);
    writeFileSync(join(path, 'c.txt'), 'c');
    sh(path, 'git', ['add', '-A']);
    sh(path, 'git', ['commit', '-m', 'sneaky']);
    writeFileSync(join(path, 'again.txt'), 'dirty');

    expect(await resetReadOnlyWorktree(input)).toBe(true);
    expect(sh(path, 'git', ['rev-parse', 'HEAD'])).toBe(startSha);
    expect(sh(path, 'git', ['branch', '--show-current'])).toBe('aom/toy-1-x');
    expect(sh(path, 'git', ['status', '--porcelain'])).toBe('');
    expect(existsSync(join(path, 'newdir'))).toBe(false);
    expect(existsSync(join(path, 'x.txt'))).toBe(false);
  });
});

describe('test output directories are artifacts, not changes', () => {
  it('are no violation for a tester, are not out of scope, and are removed before the autocommit', async () => {
    const { path, guard } = await setup('tester');
    for (const d of ['test-results', 'playwright-report', 'blob-report', 'apps/web/test-results']) {
      mkdirSync(join(path, d), { recursive: true });
      writeFileSync(join(path, d, 'out.txt'), 'x');
    }
    expect(await guard()).toEqual([]);
    const startSha = sh(path, 'git', ['rev-parse', 'HEAD']);
    const input = {
      worktree: path,
      roleKey: 'tester',
      permissions: role('tester').permissions,
      branchName: 'aom/toy-1-x',
      startSha,
      branchesAtStart: {},
      e2eGlobs: ['e2e/**'],
    };
    expect((await discardOutOfScope(input)).discarded).toEqual([]);
    expect(await discardTestArtifacts(path)).toBe(true);
    expect(existsSync(join(path, 'test-results'))).toBe(false);
    expect(existsSync(join(path, 'apps/web/test-results'))).toBe(false);
    expect((await autoCommit({ worktree: path, env: {} })).committed).toBe(false);
    expect(await discardTestArtifacts(path)).toBe(false);
  });
});

describe('guard: commits_on_other_branch attribution by card', () => {
  const key = 'TOY';
  async function twoCards(extra: { startedAtMs?: number | null; protectedBranches?: string[] } = {}) {
    const a = await setup('builder');
    const bPath = join(tmp(), 'wt-b');
    await ensureWorktree({
      repoPath: a.repo.clone,
      roots: ['/'],
      spec: {
        mode: 'create',
        repoId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a1',
        remoteUrlNormalized: 'x',
        baseBranch: 'main',
        branchName: 'aom/toy-2-y',
      },
      defaultPath: bPath,
    });
    const startSha = sh(a.path, 'git', ['rev-parse', 'HEAD']).trim();
    const branchesAtStart = await snapshotBranches(a.path);
    const startedAtMs = extra.startedAtMs === null ? undefined : (extra.startedAtMs ?? Date.now());
    const guard = async () =>
      (
        await runGuard({
          worktree: a.path,
          roleKey: 'builder',
          permissions: role('builder').permissions,
          branchName: 'aom/toy-1-x',
          startSha,
          branchesAtStart,
          e2eGlobs: ['e2e/**'],
          cardRef: 'TOY-1',
          projectKey: key,
          originTips: originTips(a.repo.origin),
          ...(extra.protectedBranches ? { protectedBranches: extra.protectedBranches } : {}),
          ...(startedAtMs !== undefined ? { startedAtMs } : {}),
        })
      ).filter((v) => v.rule === 'commits_on_other_branch');
    const commit = (wt: string, f: string) => {
      writeFileSync(join(wt, f), f);
      sh(wt, 'git', ['add', '-A']);
      sh(wt, 'git', ['commit', '-m', f]);
    };
    return { ...a, bPath, guard, commit };
  }

  it('card B moving its backup or card branches does not refuse card A', async () => {
    const t = await twoCards();
    t.commit(t.bPath, 'b1.txt');
    sh(t.bPath, 'git', ['branch', 'backup/toy-2-partial', 'HEAD']);
    sh(t.bPath, 'git', ['branch', 'guildwise/toy-2-z', 'HEAD']);
    expect(await t.guard()).toEqual([]);
  });

  it('card B merging card A branch does not refuse card A', async () => {
    const t = await twoCards();
    t.commit(t.path, 'a1.txt');
    sh(t.bPath, 'git', ['merge', '--no-ff', '-m', 'merge a', 'aom/toy-1-x']);
    expect(await t.guard()).toEqual([]);
  });

  it("card A committing on card B's backup branch is refused", async () => {
    const t = await twoCards();
    sh(t.repo.clone, 'git', ['branch', 'backup/toy-2-partial', 'main']);
    sh(t.path, 'git', ['checkout', 'backup/toy-2-partial']);
    t.commit(t.path, 'x.txt');
    sh(t.path, 'git', ['checkout', 'aom/toy-1-x']);
    const v = await t.guard();
    expect(v).toHaveLength(1);
    expect(v[0]?.detail).toContain('backup/toy-2-partial (commits made in this worktree)');
  });

  it("card A pointing card B's branch at its own commit is refused, also for a sibling branch", async () => {
    const t = await twoCards();
    sh(t.repo.clone, 'git', ['branch', 'aom/toy-2-old', 'main']);
    t.commit(t.path, 'a1.txt');
    sh(t.path, 'git', ['branch', '-f', 'aom/toy-2-old', 'HEAD']);
    expect((await t.guard())[0]?.detail).toContain('aom/toy-2-old');
    const t2 = await twoCards();
    t2.commit(t2.path, 'a1.txt');
    sh(t2.path, 'git', ['update-ref', 'refs/heads/aom/toy-2-y', 'HEAD']);
    expect((await t2.guard())[0]?.detail).toContain('aom/toy-2-y');
  });

  it('main and the base branch stay strict', async () => {
    const t = await twoCards({ protectedBranches: ['main', 'release/x'] });
    sh(t.repo.clone, 'git', ['branch', 'release/x', 'main']);
    expect(await t.guard()).toEqual([]);
    t.commit(t.repo.clone, 'm.txt');
    expect((await t.guard())[0]?.detail).toContain('main');
    const u = await twoCards({ protectedBranches: ['main', 'release/y'] });
    sh(u.repo.clone, 'git', ['branch', 'release/y', 'main']);
    sh(u.repo.clone, 'git', ['checkout', 'release/y']);
    u.commit(u.repo.clone, 'r.txt');
    expect((await u.guard())[0]?.detail).toContain('release/y');
  });

  it("card A's own branch and own-family backups are judged as before", async () => {
    const t = await twoCards();
    t.commit(t.path, 'a1.txt');
    expect(await t.guard()).toEqual([]);
    sh(t.path, 'git', ['branch', 'backup/toy-1-save', 'HEAD']);
    expect((await t.guard())[0]?.detail).toContain('backup/toy-1-save');
    const u = await twoCards();
    sh(u.path, 'git', ['checkout', '-b', 'rogue']);
    u.commit(u.path, 'r.txt');
    sh(u.path, 'git', ['checkout', 'aom/toy-1-x']);
    expect((await u.guard())[0]?.detail).toContain('rogue');
  });

  it('a commit made before the shift start does not count; without a start time it does', async () => {
    const t = await twoCards({ startedAtMs: Date.now() + 60_000 });
    sh(t.repo.clone, 'git', ['branch', 'aom/toy-2-old', 'main']);
    t.commit(t.path, 'a1.txt');
    sh(t.path, 'git', ['branch', '-f', 'aom/toy-2-old', 'HEAD']);
    expect(await t.guard()).toEqual([]);
    const u = await twoCards({ startedAtMs: null });
    sh(u.repo.clone, 'git', ['branch', 'aom/toy-2-old', 'main']);
    u.commit(u.path, 'a1.txt');
    sh(u.path, 'git', ['branch', '-f', 'aom/toy-2-old', 'HEAD']);
    expect(await u.guard()).toHaveLength(1);
  });

  it('without a HEAD reflog a foreign branch move is refused as provenance unknown', async () => {
    const t = await twoCards();
    sh(t.repo.clone, 'git', ['config', 'core.logAllRefUpdates', 'false']);
    t.commit(t.bPath, 'b1.txt');
    sh(t.bPath, 'git', ['branch', 'backup/toy-2-partial', 'HEAD']);
    const v = await t.guard();
    expect(v[0]?.detail).toContain('provenance unknown');
  });

  it('cardRefOfBranch uses the project key and a boundary', () => {
    expect(cardRefOfBranch('backup/gwp-63-partial-rebase-0c0bf3f8', 'GWP')).toBe('GWP-63');
    expect(cardRefOfBranch('aom/gwp-63-finalize', 'GWP')).toBe('GWP-63');
    expect(cardRefOfBranch('conflict/GWP-27-a1', 'GWP')).toBe('GWP-27');
    expect(cardRefOfBranch('aom/gwp-630-x', 'GWP')).toBe('GWP-630');
    expect(cardRefOfBranch('feat/video-1.3', 'GWP')).toBeNull();
    expect(cardRefOfBranch('release/1.5.0', 'GWP')).toBeNull();
    expect(cardRefOfBranch('aom/gwp-63-x', undefined)).toBeNull();
  });
});

describe('guard: intake cards with ticket-named branches', () => {
  const repoId = '019e3f6a-7b1c-7a2d-8c3e-0123456789a1';
  /** Card TOY-1 came from ticket ABC-1 and works on `feature/ABC-1-x`; card TOY-2 (ticket ABC-2) on `feature/ABC-2-y`. */
  async function intakeCards(extra: { cardBranchPrefix?: string | null } = {}) {
    const repo = makeRepo();
    const path = join(tmp(), 'wt-a');
    const bPath = join(tmp(), 'wt-b');
    const own = 'feature/ABC-1-x';
    const w = await ensureWorktree({
      repoPath: repo.clone,
      roots: ['/'],
      spec: { mode: 'create', repoId, remoteUrlNormalized: 'x', baseBranch: 'main', branchName: own },
      defaultPath: path,
    });
    await ensureWorktree({
      repoPath: repo.clone,
      roots: ['/'],
      spec: {
        mode: 'create',
        repoId,
        remoteUrlNormalized: 'x',
        baseBranch: 'main',
        branchName: 'feature/ABC-2-y',
      },
      defaultPath: bPath,
    });
    const branchesAtStart = await snapshotBranches(path);
    const startedAtMs = Date.now();
    const fromBrief = workRefGuardInput(
      { workRef: 'ABC-1', isClientRef: true },
      extra.cardBranchPrefix === null ? {} : { branchPrefix: extra.cardBranchPrefix ?? 'feature/' },
    );
    const guard = async () =>
      (
        await runGuard({
          worktree: path,
          roleKey: 'builder',
          permissions: role('builder').permissions,
          branchName: own,
          startSha: w.headSha,
          branchesAtStart,
          e2eGlobs: ['e2e/**'],
          cardRef: 'TOY-1',
          projectKey: 'TOY',
          startedAtMs,
          ...fromBrief,
        })
      ).filter((v) => v.rule === 'commits_on_other_branch');
    const commit = (wt: string, f: string) => {
      writeFileSync(join(wt, f), f);
      sh(wt, 'git', ['add', '-A']);
      sh(wt, 'git', ['commit', '-m', f]);
    };
    return { repo, path, bPath, guard, commit };
  }

  it('workRefGuardInput takes the ticket part only for a client reference', () => {
    expect(workRefGuardInput({ workRef: 'ABC-1', isClientRef: true }, { branchPrefix: 'aom/' })).toEqual({
      ownTicketBranchPart: 'ABC-1',
      cardBranchPrefix: 'aom/',
    });
    expect(workRefGuardInput({ workRef: 'acme/web#12', isClientRef: true }, {})).toEqual({
      ownTicketBranchPart: 'web-12',
    });
    expect(workRefGuardInput({ workRef: 'TOY-1', isClientRef: false }, {})).toEqual({});
    expect(workRefGuardInput({}, { branchPrefix: '' })).toEqual({});
  });

  it("(a) committing on the card's own ticket branch passes", async () => {
    const t = await intakeCards();
    t.commit(t.path, 'a1.txt');
    t.commit(t.path, 'a2.txt');
    expect(await t.guard()).toEqual([]);
  });

  it("(b) committing on another card's ticket-named or key-named branch is refused", async () => {
    const t = await intakeCards();
    sh(t.repo.clone, 'git', ['branch', 'feature/ABC-2-old', 'main']);
    t.commit(t.path, 'a1.txt');
    sh(t.path, 'git', ['branch', '-f', 'feature/ABC-2-old', 'HEAD']);
    expect((await t.guard())[0]?.detail).toContain('feature/ABC-2-old (commits made in this worktree)');

    const u = await intakeCards();
    sh(u.repo.clone, 'git', ['branch', 'aom/toy-7-z', 'main']);
    sh(u.path, 'git', ['checkout', 'aom/toy-7-z']);
    u.commit(u.path, 'x.txt');
    sh(u.path, 'git', ['checkout', 'feature/ABC-1-x']);
    expect((await u.guard())[0]?.detail).toContain('aom/toy-7-z (commits made in this worktree)');

    const v = await intakeCards();
    v.commit(v.path, 'a1.txt');
    sh(v.path, 'git', ['update-ref', 'refs/heads/feature/ABC-2-y', 'HEAD']);
    expect((await v.guard())[0]?.detail).toContain('feature/ABC-2-y');
  });

  it('another card moving its own ticket branch under the project prefix does not refuse this card', async () => {
    const t = await intakeCards();
    t.commit(t.bPath, 'b1.txt');
    sh(t.bPath, 'git', ['branch', 'feature/ABC-2-backup', 'HEAD']);
    expect(await t.guard()).toEqual([]);
    // Without the prefix (an older server) the same branch is a non-card branch: card 9, judged by provenance like
    // another card's branch (its commits are not in this worktree's HEAD reflog), so it passes too.
    const u = await intakeCards({ cardBranchPrefix: null });
    u.commit(u.bPath, 'b1.txt');
    sh(u.bPath, 'git', ['branch', 'feature/ABC-2-backup', 'HEAD']);
    expect(await u.guard()).toEqual([]);
  });

  it("the card's own leftover ticket branch stays strict, like its own key-named backups", async () => {
    const t = await intakeCards();
    t.commit(t.path, 'a1.txt');
    sh(t.path, 'git', ['branch', 'backup/ABC-1-save', 'HEAD']);
    expect((await t.guard())[0]?.detail).toContain('backup/ABC-1-save');
    expect((await t.guard())[0]?.detail).not.toContain('commits made in this worktree');
  });

  it('cardRefOfBranch maps the own ticket branches to the own ref, with a boundary', () => {
    const own = { cardRef: 'toy-1', ticketPart: 'ABC-1' };
    expect(cardRefOfBranch('aom/ABC-1-fix-login', 'TOY', own)).toBe('TOY-1');
    expect(cardRefOfBranch('backup/abc-1-x', 'TOY', own)).toBe('TOY-1');
    expect(cardRefOfBranch('ABC-1', 'TOY', own)).toBe('TOY-1');
    expect(cardRefOfBranch('aom/ABC-10-x', 'TOY', own)).toBeNull();
    expect(cardRefOfBranch('aom/XABC-1-x', 'TOY', own)).toBeNull();
    expect(cardRefOfBranch('aom/ABC-2-x', 'TOY', own)).toBeNull();
    // A key-named branch of another card is still that card's.
    expect(cardRefOfBranch('aom/toy-7-x', 'TOY', own)).toBe('TOY-7');
    // (c) A card without a ticket: unchanged.
    expect(cardRefOfBranch('aom/toy-5-x', 'TOY')).toBe('TOY-5');
    expect(cardRefOfBranch('aom/ABC-1-x', 'TOY')).toBeNull();
    expect(
      cardRefOfBranch('aom/web-12-dark-mode', undefined, { cardRef: 'TOY-3', ticketPart: 'web-12' }),
    ).toBe('TOY-3');
  });
});

describe('gate-fixes-4 Rework 2: a hand commit on main while the shift runs', () => {
  const commitIn = (cwd: string, file: string, msg: string) => {
    writeFileSync(join(cwd, file), file);
    sh(cwd, 'git', ['add', '-A']);
    sh(cwd, 'git', ['commit', '-qm', msg]);
  };
  async function withWarn() {
    const t = await setup('builder');
    const warns: string[] = [];
    const startSha = sh(t.path, 'git', ['rev-parse', 'HEAD']);
    const branchesAtStart = await snapshotBranches(t.path);
    const guard = () =>
      runGuard({
        worktree: t.path,
        roleKey: 'builder',
        permissions: role('builder').permissions,
        branchName: 'aom/toy-1-x',
        startSha,
        branchesAtStart,
        e2eGlobs: ['e2e/**'],
        baseBranch: 'main',
        protectedBranches: ['main'],
        onWarn: (m) => void warns.push(m),
      });
    return { ...t, guard, warns };
  }

  it('the card branch has work of its own: not a violation, a warning names main', async () => {
    const t = await withWarn();
    commitIn(t.path, 'card.txt', 'card work');
    commitIn(t.repo.clone, 'HAND.md', 'hand commit on main');
    expect(await t.guard()).toEqual([]);
    expect(t.warns.join('\n')).toMatch(
      /^main gained commits during the shift .*aom\/toy-1-x has commits of its own/,
    );
  });

  it('the builder rebased its work onto that local main: still its own work, not a violation', async () => {
    const t = await withWarn();
    commitIn(t.path, 'card.txt', 'card work');
    commitIn(t.repo.clone, 'HAND.md', 'hand commit on main');
    sh(t.path, 'git', ['rebase', '-q', 'main']);
    expect(await t.guard()).toEqual([]);
  });

  it('kept: no commit of its own on the card branch (likely committed on main by mistake): commits_on_other_branch', async () => {
    const t = await withWarn();
    commitIn(t.repo.clone, 'HAND.md', 'commit on main');
    const v = await t.guard();
    expect(v.map((x) => x.rule)).toEqual(['commits_on_other_branch']);
    expect(v[0]?.detail).toContain('main');
    // a card branch that only fast-forwarded onto main has nothing of its own either
    sh(t.path, 'git', ['merge', '-q', '--ff-only', 'main']);
    expect((await t.guard()).map((x) => x.rule)).toEqual(['commits_on_other_branch']);
    expect(t.warns).toEqual([]);
  });
});

describe('gate-fixes-4 Rework 3: read-only roles and a rework shift with no new commit', () => {
  const commitIn = (cwd: string, file: string, msg: string) => {
    writeFileSync(join(cwd, file), file);
    sh(cwd, 'git', ['add', '-A']);
    sh(cwd, 'git', ['commit', '-qm', msg]);
  };
  async function at(roleKey: string, opts: { earlierCommit?: boolean } = {}) {
    const t = await setup(roleKey);
    const baseSha = sh(t.path, 'git', ['rev-parse', 'HEAD']); // origin's main when the card started
    if (opts.earlierCommit) commitIn(t.path, 'card.txt', 'card work of an earlier round');
    const warns: string[] = [];
    const startSha = sh(t.path, 'git', ['rev-parse', 'HEAD']);
    const branchesAtStart = await snapshotBranches(t.path);
    const guard = () =>
      runGuard({
        worktree: t.path,
        roleKey,
        permissions: role(roleKey).permissions,
        branchName: 'aom/toy-1-x',
        startSha,
        branchesAtStart,
        e2eGlobs: ['e2e/**'],
        baseBranch: 'main',
        protectedBranches: ['main'],
        baseSha,
        onWarn: (m) => void warns.push(m),
      });
    return { ...t, guard, warns };
  }

  for (const roleKey of ['reviewer', 'pre_reviewer'])
    it(`${roleKey}: a hand commit on main during the shift is not a violation (the role cannot edit or commit)`, async () => {
      const t = await at(roleKey);
      commitIn(t.repo.clone, 'HAND.md', 'hand commit on main');
      expect(await t.guard()).toEqual([]);
      expect(t.warns.join('\n')).toMatch(/its role cannot edit or commit/);
    });

  it('a builder rework shift that adds no commit, on a card with earlier work: not a violation, a warning', async () => {
    const t = await at('builder', { earlierCommit: true });
    commitIn(t.repo.clone, 'HAND.md', 'hand commit on main');
    expect(await t.guard()).toEqual([]);
    expect(t.warns.join('\n')).toMatch(/aom\/toy-1-x has commits of its own/);
  });

  it('kept: a builder whose card has no commit at all (against the base) is refused', async () => {
    const t = await at('builder');
    commitIn(t.repo.clone, 'HAND.md', 'commit on main');
    expect((await t.guard()).map((v) => v.rule)).toEqual(['commits_on_other_branch']);
    expect(t.warns).toEqual([]);
  });
});

describe("the guard never reads the clone's origin/HEAD", () => {
  const commitIn = (cwd: string, file: string, msg: string) => {
    writeFileSync(join(cwd, file), file);
    sh(cwd, 'git', ['add', '-A']);
    sh(cwd, 'git', ['commit', '-qm', msg]);
  };
  async function shiftOn(protectedBranches: string[]) {
    const t = await setup('builder');
    const startSha = sh(t.path, 'git', ['rev-parse', 'HEAD']);
    const branchesAtStart = await snapshotBranches(t.path);
    const guard = async () =>
      (
        await runGuard({
          worktree: t.path,
          roleKey: 'builder',
          permissions: role('builder').permissions,
          branchName: 'aom/toy-1-x',
          startSha,
          branchesAtStart,
          e2eGlobs: ['e2e/**'],
          baseBranch: 'main',
          protectedBranches,
          startedAtMs: Date.now() - 1000,
        })
      ).filter((v) => v.rule === 'commits_on_other_branch');
    return { ...t, guard };
  }

  it('a forged origin/HEAD at a branch this shift committed on does not turn the refusal into a warning', async () => {
    const t = await shiftOn(['main']);
    commitIn(t.path, 'card.txt', 'card work');
    // the shift commits on a non-card branch of its own making
    sh(t.path, 'git', ['checkout', '-qb', 'scratch']);
    commitIn(t.path, 'scratch.txt', 'scratch work');
    sh(t.path, 'git', ['checkout', '-q', 'aom/toy-1-x']);
    const genuine = await t.guard();
    expect(genuine.map((v) => v.rule)).toEqual(['commits_on_other_branch']);
    sh(t.repo.clone, 'git', ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/scratch']);
    expect(await t.guard()).toEqual(genuine);
  });

  it('a forged origin/HEAD at a card branch keeps main and the working branch protected', async () => {
    const t = await shiftOn(['main', 'develop']);
    sh(t.repo.clone, 'git', ['branch', 'develop', 'main']);
    sh(t.repo.clone, 'git', ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/aom/toy-1-x']);
    commitIn(t.repo.clone, 'MAIN.md', 'commit on main');
    const onMain = await t.guard();
    expect(onMain.map((v) => v.rule)).toEqual(['commits_on_other_branch']);
    expect(onMain[0]?.detail).toContain('main');
  });
});
