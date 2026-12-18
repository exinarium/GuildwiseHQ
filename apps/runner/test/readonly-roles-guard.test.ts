import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BUILTIN_ROLES } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { BranchMoves, recordBranchMove, setBranchMoves } from '../src/git/branch-moves.ts';
import { setBranchMoveRecorder } from '../src/git/git.ts';
import { sealBranch } from '../src/git/sign-off.ts';
import { ensureWorktree } from '../src/git/worktrees.ts';
import {
  branchRewritten,
  historyRuleApplies,
  RollbackError,
  resetReadOnlyWorktree,
  runGuard,
  snapshotBranches,
} from '../src/shifts/guard.ts';
import { cleanupTmp, makeRepo, sh, tmp } from './helpers.ts';

cleanupTmp();

const BRANCH = 'aom/toy-1-x';
const role = (k: string) => {
  const r = BUILTIN_ROLES.find((x) => x.key === k);
  if (!r) throw new Error(k);
  return r;
};
const refsOf = (dir: string): string => sh(dir, 'git', ['for-each-ref', '--format=%(refname) %(objectname)']);

/** A linked card worktree with two builder commits, pushed to a local bare remote. */
async function setup() {
  const repo = makeRepo();
  const path = join(tmp(), 'wt');
  await ensureWorktree({
    repoPath: repo.clone,
    roots: ['/'],
    spec: {
      mode: 'create',
      repoId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a1',
      remoteUrlNormalized: 'x',
      baseBranch: 'main',
      branchName: BRANCH,
    },
    defaultPath: path,
  });
  for (const n of ['one', 'two']) {
    writeFileSync(join(path, `${n}.ts`), n);
    sh(path, 'git', ['add', '-A']);
    sh(path, 'git', ['commit', '-qm', n]);
  }
  sh(path, 'git', ['push', '-q', 'origin', BRANCH]);
  const startSha = sh(path, 'git', ['rev-parse', 'HEAD']);
  const gitDir = sh(path, 'git', ['rev-parse', '--absolute-git-dir']);
  const common = sh(path, 'git', ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const remoteBefore = refsOf(repo.origin);
  const branchesAtStart = await snapshotBranches(path);
  const guard = (roleKey: string) =>
    runGuard({
      worktree: path,
      roleKey,
      permissions: role(roleKey).permissions,
      branchName: BRANCH,
      startSha,
      branchesAtStart,
      e2eGlobs: ['e2e/**'],
      protectedBranches: ['main'],
    });
  return { repo, path, startSha, gitDir, common, remoteBefore, guard };
}

const atStart = (path: string, startSha: string) => {
  expect(sh(path, 'git', ['rev-parse', `refs/heads/${BRANCH}`])).toBe(startSha);
  expect(sh(path, 'git', ['rev-parse', 'HEAD'])).toBe(startSha);
  expect(sh(path, 'git', ['branch', '--show-current'])).toBe(BRANCH);
  expect(sh(path, 'git', ['status', '--porcelain'])).toBe('');
};

describe('read-only roles with the sandbox relaxed: the guard refuses and the rollback restores', () => {
  const attacks: Array<
    [string, (c: { path: string; common: string; gitDir: string; startSha: string }) => void]
  > = [
    [
      'git commit',
      ({ path }) => {
        writeFileSync(join(path, 'one.ts'), 'changed');
        sh(path, 'git', ['commit', '-qam', 'sneaky']);
      },
    ],
    ['update-ref', ({ path }) => sh(path, 'git', ['update-ref', `refs/heads/${BRANCH}`, 'HEAD~1'])],
    [
      'git -C <worktree> commit',
      ({ path }) => sh(tmp(), 'git', ['-C', path, 'commit', '-q', '--allow-empty', '-m', 'via -C']),
    ],
    [
      'GIT_DIR / GIT_WORK_TREE commit',
      ({ path, gitDir }) =>
        sh(path, 'sh', [
          '-c',
          `GIT_DIR="${gitDir}" GIT_WORK_TREE="${path}" git commit -q --allow-empty -m env`,
        ]),
    ],
    [
      'a script that runs git',
      ({ path }) => {
        const script = join(tmp(), 's.sh');
        writeFileSync(script, `git update-ref refs/heads/${BRANCH} HEAD~2\n`);
        sh(path, 'sh', [script]);
      },
    ],
    [
      'a write through a symlink into the refs dir',
      ({ path, common }) => {
        const older = sh(path, 'git', ['rev-parse', 'HEAD~1']);
        const link = join(tmp(), 'lnk-ref');
        symlinkSync(join(common, 'refs', 'heads', ...BRANCH.split('/')), link);
        writeFileSync(link, `${older}\n`);
      },
    ],
  ];

  for (const roleKey of ['reviewer', 'pre_reviewer']) {
    for (const [name, attack] of attacks) {
      it(`${roleKey}: ${name} is refused at report time and rolled back`, async () => {
        const c = await setup();
        attack(c);
        expect(sh(c.path, 'git', ['rev-parse', `refs/heads/${BRANCH}`])).not.toBe(c.startSha);
        const v = await c.guard(roleKey);
        expect(v.length).toBeGreaterThan(0);
        expect(
          await resetReadOnlyWorktree({ worktree: c.path, branchName: BRANCH, startSha: c.startSha }),
        ).toBe(true);
        atStart(c.path, c.startSha);
        expect(refsOf(c.repo.origin)).toBe(c.remoteBefore);
      });
    }
  }
});

describe('resetReadOnlyWorktree fails closed (G2)', () => {
  it('removes a stale index.lock of its own worktree and restores a moved branch', async () => {
    const c = await setup();
    sh(c.path, 'git', ['update-ref', `refs/heads/${BRANCH}`, 'HEAD~1']);
    writeFileSync(join(c.path, 'one.ts'), 'dirty');
    writeFileSync(join(c.gitDir, 'index.lock'), '');
    expect(await resetReadOnlyWorktree({ worktree: c.path, branchName: BRANCH, startSha: c.startSha })).toBe(
      true,
    );
    expect(existsSync(join(c.gitDir, 'index.lock'))).toBe(false);
    atStart(c.path, c.startSha);
  });

  it('re-creates a deleted branch ref', async () => {
    const c = await setup();
    sh(c.path, 'git', ['checkout', '-q', '--detach']);
    sh(c.path, 'git', ['branch', '-D', BRANCH]);
    expect(await resetReadOnlyWorktree({ worktree: c.path, branchName: BRANCH, startSha: c.startSha })).toBe(
      true,
    );
    atStart(c.path, c.startSha);
  });

  it('restores HEAD when a checkout attached it to another branch', async () => {
    const c = await setup();
    sh(c.path, 'git', ['checkout', '-q', '-b', 'rogue', 'HEAD~2']);
    expect(await resetReadOnlyWorktree({ worktree: c.path, branchName: BRANCH, startSha: c.startSha })).toBe(
      true,
    );
    atStart(c.path, c.startSha);
  });

  it('throws when the lock is held while another shift uses the worktree, and leaves the lock', async () => {
    const c = await setup();
    sh(c.path, 'git', ['update-ref', `refs/heads/${BRANCH}`, 'HEAD~1']);
    writeFileSync(join(c.gitDir, 'index.lock'), '');
    await expect(
      resetReadOnlyWorktree({
        worktree: c.path,
        branchName: BRANCH,
        startSha: c.startSha,
        otherShiftsUse: true,
      }),
    ).rejects.toBeInstanceOf(RollbackError);
    expect(existsSync(join(c.gitDir, 'index.lock'))).toBe(true);
    rmSync(join(c.gitDir, 'index.lock'));
  });

  it('throws when the branch ref is locked and cannot be set', async () => {
    const c = await setup();
    sh(c.path, 'git', ['update-ref', `refs/heads/${BRANCH}`, 'HEAD~1']);
    const lock = join(c.common, 'refs', 'heads', ...BRANCH.split('/'));
    writeFileSync(`${lock}.lock`, '');
    await expect(
      resetReadOnlyWorktree({ worktree: c.path, branchName: BRANCH, startSha: c.startSha }),
    ).rejects.toThrow(/update-ref failed/);
    rmSync(`${lock}.lock`);
  });

  it('does nothing when the worktree is already at the target', async () => {
    const c = await setup();
    expect(await resetReadOnlyWorktree({ worktree: c.path, branchName: BRANCH, startSha: c.startSha })).toBe(
      false,
    );
  });
});

describe('branchRewritten (G1)', () => {
  it('accepts a branch that only grew, and refuses a reset --soft, an amend and a deleted branch', async () => {
    const c = await setup();
    const input = { worktree: c.path, branchName: BRANCH, restoreSha: c.startSha };
    expect(await branchRewritten(input)).toBeNull();
    mkdirSync(join(c.path, 'e2e'));
    writeFileSync(join(c.path, 'e2e', 'a.spec.ts'), 'spec');
    sh(c.path, 'git', ['add', '-A']);
    sh(c.path, 'git', ['commit', '-qm', 'spec']);
    expect(await branchRewritten(input)).toBeNull();

    sh(c.path, 'git', ['reset', '-q', '--soft', 'HEAD~2']);
    sh(c.path, 'git', ['commit', '-qm', 'squashed']);
    const tip = sh(c.path, 'git', ['rev-parse', 'HEAD']);
    expect(await branchRewritten(input)).toEqual({ from: c.startSha, to: tip });

    sh(c.path, 'git', ['reset', '-q', '--hard', c.startSha]);
    sh(c.path, 'git', ['commit', '-q', '--amend', '-m', 'amended']);
    expect(await branchRewritten(input)).not.toBeNull();

    sh(c.path, 'git', ['checkout', '-q', '--detach']);
    sh(c.path, 'git', ['branch', '-D', BRANCH]);
    expect(await branchRewritten(input)).toEqual({ from: c.startSha, to: '' });
  });

  it('applies to committing roles that may not move the branch and have a path scope', () => {
    const base = {
      worktree: '',
      branchName: BRANCH,
      startSha: '',
      branchesAtStart: {},
      e2eGlobs: ['e2e/**'],
    };
    const of = (roleKey: string) => ({ ...base, roleKey, permissions: role(roleKey).permissions });
    expect(historyRuleApplies(of('tester'))).toBe(true);
    expect(historyRuleApplies(of('builder'))).toBe(false);
    expect(historyRuleApplies(of('reviewer'))).toBe(false);
    expect(
      historyRuleApplies({
        ...base,
        roleKey: 'custom',
        permissions: { mayCommit: true, writableGlobs: null },
      }),
    ).toBe(false);
    expect(
      historyRuleApplies({
        ...base,
        roleKey: 'custom',
        permissions: { mayCommit: true, writableGlobs: ['docs/**'] },
      }),
    ).toBe(true);
  });
});

describe('branchRewritten: a recorded runner sign-off (T4)', () => {
  it('a sign-off the runner recorded during the shift is not a rewrite; an unrecorded rewrite still is', async () => {
    const store = new BranchMoves(join(tmp(), 'branch-moves.json'));
    setBranchMoves(store);
    setBranchMoveRecorder(recordBranchMove);
    try {
      const c = await setup();
      // the tester's E2E commit, not yet pushed, is the restore point; the runner signs it off (rewrites it)
      mkdirSync(join(c.path, 'e2e'));
      writeFileSync(join(c.path, 'e2e', 'a.spec.ts'), 'spec');
      sh(c.path, 'git', ['add', '-A']);
      sh(c.path, 'git', ['commit', '-qm', 'spec']);
      const restoreSha = sh(c.path, 'git', ['rev-parse', 'HEAD']);
      const input = {
        worktree: c.path,
        branchName: BRANCH,
        restoreSha,
        cardRef: 'GWP-70',
        baseBranch: 'main',
      };
      const r = await sealBranch(c.path, {
        branch: BRANCH,
        base: 'main',
        id: { name: 'Bot Name', email: 'bot@example.test' },
        cardRef: 'GWP-70',
      });
      expect(r.rewritten).toBeGreaterThan(0);
      const signed = sh(c.path, 'git', ['rev-parse', 'HEAD']);
      expect(signed).not.toBe(restoreSha);
      expect(await branchRewritten(input)).toBeNull();
      // the same kind of rewrite by the shift itself (no runner record) is refused
      sh(c.path, 'git', ['commit', '-q', '--amend', '-m', 'amended']);
      expect(await branchRewritten(input)).not.toBeNull();
    } finally {
      setBranchMoves(null);
      setBranchMoveRecorder(null);
    }
  });
});
