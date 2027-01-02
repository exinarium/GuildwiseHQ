import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { holdWorktree, worktreeHolders } from '../src/adapters/sandbox-placeholders.ts';
import { recordDevopsAudit } from '../src/devops/audit.ts';
import { repairAuditFile } from '../src/devops/repair/audit.ts';
import { pruneBackups } from '../src/devops/repair/backup.ts';
import { markWorktree, statusPath, unquoteGitPath } from '../src/devops/repair/marks.ts';
import { repairCardOf, repairDepsFor, runnerInstallRoots } from '../src/devops/repair/rpc.ts';
import { runRepair } from '../src/devops/repair/service.ts';
import type { RepairDeps } from '../src/devops/repair/types.ts';
import { BranchLedger } from '../src/git/branch-ledger.ts';
import { BranchMoves, runnerChain, runnerMoveNote, setBranchMoves } from '../src/git/branch-moves.ts';
import { ruleA, setTipStore, TipStore } from '../src/git/pushable-tips.ts';
import { cleanupTmp, makeConfig, makeRepo, sh, tmp } from './helpers.ts';

cleanupTmp();

const BRANCH = 'guildwise/gwp-1-card';

function fixture() {
  const repo = makeRepo();
  const root = tmp();
  const wtRoot = join(root, 'worktrees');
  const wt = join(wtRoot, 'GWP-abc', 'GWP-1');
  mkdirSync(dirname(wt), { recursive: true });
  sh(repo.clone, 'git', ['worktree', 'add', '-q', '-b', BRANCH, wt, 'main']);
  const dataDir = join(root, 'data');
  mkdirSync(dataDir, { recursive: true });
  const ledger = BranchLedger.forRoot(dataDir);
  ledger.record(repo.remoteNormalized, BRANCH, 'created');
  const tips = TipStore.forRoot(dataDir);
  const deps: RepairDeps = {
    dataDir,
    worktreesRoot: wtRoot,
    card: {
      ref: 'GWP-1',
      projectKey: 'GWP',
      branch: BRANCH,
      worktreePath: wt,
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
  const commit = (name: string): string => {
    writeFileSync(join(wt, name), `${name}\n`);
    sh(wt, 'git', ['add', '-A']);
    sh(wt, 'git', ['commit', '-q', '-m', name]);
    return sh(wt, 'git', ['rev-parse', 'HEAD']);
  };
  const snapshot = () => ({
    head: spawnSync('git', ['symbolic-ref', '-q', 'HEAD'], { cwd: wt, encoding: 'utf8' }).stdout.trim(),
    sha: sh(wt, 'git', ['rev-parse', 'HEAD']),
    refs: sh(repo.clone, 'git', ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads']),
    status: sh(wt, 'git', ['status', '--porcelain', '--untracked-files=all']),
  });
  const audit = () =>
    existsSync(repairAuditFile(dataDir))
      ? readFileSync(repairAuditFile(dataDir), 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l))
      : [];
  return { repo, root, wtRoot, wt, dataDir, deps, tips, commit, snapshot, audit };
}

describe('repair: request by name', () => {
  it('refuses an unknown action and bad params, changes nothing and audits the refusal', async () => {
    const f = fixture();
    const before = f.snapshot();
    const a = await runRepair(f.deps, { action: 'frobnicate', params: {} });
    expect(a.decision).toBe('refused');
    expect(a.refusal?.rule).toBe('unknown_action');
    const b = await runRepair(f.deps, { action: 'branch-restore', params: { to: '../x' } });
    expect(b.refusal?.rule).toBe('bad_params');
    const c = await runRepair(f.deps, { action: 'worktree-reattach', params: { command: 'rm -rf /' } });
    expect(c.refusal?.rule).toBe('bad_params');
    expect(f.snapshot()).toEqual(before);
    expect(f.audit().map((l) => l.refusal?.rule)).toEqual(['unknown_action', 'bad_params', 'bad_params']);
  });

  it('lists the catalogue', async () => {
    const f = fixture();
    const r = await runRepair(f.deps, { action: 'list', params: {} });
    for (const n of [
      'branch-restore',
      'worktree-reattach',
      'clean-stray-files',
      'remove-stale-lock',
      'remove-empty-ref',
      'undo',
    ])
      expect(r.report).toContain(n);
  });
});

describe('repair: worktree-reattach (GWP-492, GWP-560)', () => {
  it('puts a detached HEAD three commits ahead back on the branch, keeps every commit, audits, and undo restores it', async () => {
    const f = fixture();
    const b = f.commit('base.txt');
    f.tips.record(f.repo.remoteNormalized, `refs/heads/${BRANCH}`, b, 'shift-end');
    sh(f.wt, 'git', ['checkout', '-q', '--detach']);
    f.commit('one.txt');
    f.commit('two.txt');
    const h = f.commit('three.txt');
    writeFileSync(join(f.wt, 'wip.txt'), 'uncommitted\n');
    const before = f.snapshot();
    const r = await runRepair(f.deps, { action: 'worktree-reattach', params: {} });
    expect(r.decision, r.report).toBe('done');
    expect(sh(f.wt, 'git', ['symbolic-ref', 'HEAD'])).toBe(`refs/heads/${BRANCH}`);
    expect(sh(f.wt, 'git', ['rev-parse', BRANCH])).toBe(h);
    expect(sh(f.wt, 'git', ['rev-list', '--count', `${b}..${BRANCH}`])).toBe('3');
    expect(readFileSync(join(f.wt, 'wip.txt'), 'utf8')).toBe('uncommitted\n');
    expect(r.report).toContain('3 commits kept');
    expect(f.tips.latest(f.repo.remoteNormalized, `refs/heads/${BRANCH}`)?.how).toBe('repair');
    const line = f.audit().at(-1);
    expect(line).toMatchObject({
      id: r.id,
      by: { shiftId: 'shift-devops-1' },
      card: { ref: 'GWP-1', projectKey: 'GWP', branch: BRANCH },
      action: 'worktree-reattach',
      params: {},
      decision: 'done',
      backup: { id: r.id },
    });
    expect(line.before.head).toMatch(/^detached@/);
    expect(line.after.head).toMatch(/^refs\/heads\//);
    expect(existsSync(join(f.dataDir, 'repairs', r.id, 'manifest.json'))).toBe(true);
    // again: nothing to do (idempotent)
    expect((await runRepair(f.deps, { action: 'worktree-reattach', params: {} })).decision).toBe(
      'nothing_to_do',
    );
    const u = await runRepair(f.deps, { action: 'undo', params: { id: r.id } });
    expect(u.decision, u.report).toBe('done');
    expect(f.snapshot()).toEqual(before);
    expect((await runRepair(f.deps, { action: 'undo', params: { id: r.id } })).refusal?.rule).toBe(
      'already_undone',
    );
    // undo of the undo
    expect((await runRepair(f.deps, { action: 'undo', params: { id: u.id } })).decision).toBe('done');
    expect(sh(f.wt, 'git', ['symbolic-ref', 'HEAD'])).toBe(`refs/heads/${BRANCH}`);
  });

  it('refuses a diverged HEAD and changes nothing', async () => {
    const f = fixture();
    const base = f.commit('base.txt');
    sh(f.wt, 'git', ['checkout', '-q', '--detach']);
    f.commit('mine.txt');
    const theirs = sh(f.repo.clone, 'git', ['commit-tree', 'main^{tree}', '-p', base, '-m', 'theirs']);
    sh(f.repo.clone, 'git', ['branch', '-f', BRANCH, theirs]);
    const before = f.snapshot();
    const r = await runRepair(f.deps, { action: 'worktree-reattach', params: {} });
    expect(r.refusal?.rule).toBe('diverged');
    expect(r.report).toContain('branch-restore --to');
    expect(f.snapshot()).toEqual(before);
  });

  it('recreates a deleted card branch at a detached HEAD that descends from a recorded tip (GWP-444)', async () => {
    const f = fixture();
    const b = f.commit('base.txt');
    f.tips.record(f.repo.remoteNormalized, `refs/heads/${BRANCH}`, b, 'shift-end');
    sh(f.wt, 'git', ['checkout', '-q', '--detach']);
    const h = f.commit('after.txt');
    sh(f.repo.clone, 'git', ['update-ref', '-d', `refs/heads/${BRANCH}`]);
    const r = await runRepair(f.deps, { action: 'worktree-reattach', params: {} });
    expect(r.decision, r.report).toBe('done');
    expect(sh(f.wt, 'git', ['rev-parse', BRANCH])).toBe(h);
  });
});

describe('repair: branch-restore (GWP-560)', () => {
  it('moves the branch to a later card commit, refuses a base commit, and undo restores it', async () => {
    const f = fixture();
    const c1 = f.commit('design.txt');
    const c2 = f.commit('work.txt');
    f.tips.record(f.repo.remoteNormalized, `refs/heads/${BRANCH}`, c2, 'shift-end');
    // the branch points at the older copy, checked out clean
    sh(f.wt, 'git', ['reset', '-q', '--hard', c1]);
    const mainSha = sh(f.repo.clone, 'git', ['rev-parse', 'main']);
    const bad = await runRepair(f.deps, { action: 'branch-restore', params: { to: mainSha } });
    expect(bad.refusal?.rule).toBe('not_card_commit');
    sh(f.repo.clone, 'git', ['checkout', '-q', '-b', 'guildwise/gwp-2-other', 'main']);
    writeFileSync(join(f.repo.clone, 'other.txt'), 'x\n');
    sh(f.repo.clone, 'git', ['add', '-A']);
    sh(f.repo.clone, 'git', ['commit', '-q', '-m', 'other card']);
    const other = sh(f.repo.clone, 'git', ['rev-parse', 'HEAD']);
    const before = f.snapshot();
    expect((await runRepair(f.deps, { action: 'branch-restore', params: { to: other } })).refusal?.rule).toBe(
      'not_card_commit',
    );
    expect(f.snapshot()).toEqual(before);
    const r = await runRepair(f.deps, { action: 'branch-restore', params: { to: c2.slice(0, 12) } });
    expect(r.decision, r.report).toBe('done');
    expect(sh(f.wt, 'git', ['rev-parse', BRANCH])).toBe(c2);
    expect(existsSync(join(f.wt, 'work.txt'))).toBe(true);
    expect(f.tips.latest(f.repo.remoteNormalized, `refs/heads/${BRANCH}`)).toMatchObject({
      sha: c2,
      how: 'repair',
    });
    const u = await runRepair(f.deps, { action: 'undo', params: { id: r.id } });
    expect(u.decision, u.report).toBe('done');
    expect(f.snapshot()).toEqual(before);
  });

  it('refuses an undo when the repository changed after the repair', async () => {
    const f = fixture();
    const c1 = f.commit('a.txt');
    const c2 = f.commit('b.txt');
    f.tips.record(f.repo.remoteNormalized, `refs/heads/${BRANCH}`, c2, 'shift-end');
    sh(f.wt, 'git', ['reset', '-q', '--hard', c1]);
    const r = await runRepair(f.deps, { action: 'branch-restore', params: {} });
    expect(r.decision, r.report).toBe('done');
    f.commit('later.txt');
    const u = await runRepair(f.deps, { action: 'undo', params: { id: r.id } });
    expect(u.refusal?.rule).toBe('changed_since');
  });
});

describe('repair: remove-empty-ref (22-23 December)', () => {
  it('removes a 0-byte ref that breaks git fetch; fetch works after; undo puts back the 0444 file', async () => {
    const f = fixture();
    const path = join(f.repo.clone, '.git', 'refs', 'heads', 'guildwise', 'x');
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '');
    chmodSync(path, 0o444);
    const fetch = () =>
      spawnSync('git', ['fetch', '-q', 'origin'], { cwd: f.repo.clone, encoding: 'utf8' }).status;
    expect(fetch()).not.toBe(0);
    const r = await runRepair(f.deps, { action: 'remove-empty-ref', params: {} });
    expect(r.decision, r.report).toBe('done');
    expect(existsSync(path)).toBe(false);
    expect(fetch()).toBe(0);
    const u = await runRepair(f.deps, { action: 'undo', params: { id: r.id } });
    expect(u.decision, u.report).toBe('done');
    const st = lstatSync(path);
    expect(st.size).toBe(0);
    expect(st.mode & 0o777).toBe(0o444);
  });

  it('refuses an empty ref of a protected branch', async () => {
    const f = fixture();
    const path = join(f.repo.clone, '.git', 'refs', 'heads', 'development');
    writeFileSync(path, '');
    const r = await runRepair(f.deps, {
      action: 'remove-empty-ref',
      params: { ref: 'refs/heads/development' },
    });
    expect(r.refusal?.rule).toBe('protected_branch');
    expect(existsSync(path)).toBe(true);
  });
});

describe('repair: remove-stale-lock', () => {
  it('keeps a fresh lock and removes an old one; undo puts it back', async () => {
    const f = fixture();
    const admin = sh(f.wt, 'git', ['rev-parse', '--absolute-git-dir']);
    const lock = join(admin, 'index.lock');
    writeFileSync(lock, 'x');
    expect(
      (await runRepair(f.deps, { action: 'remove-stale-lock', params: { lock: 'index' } })).decision,
    ).toBe('nothing_to_do');
    const old = (Date.now() - 600_000) / 1000;
    utimesSync(lock, old, old);
    const r = await runRepair(f.deps, { action: 'remove-stale-lock', params: { lock: 'index' } });
    expect(r.decision, r.report).toBe('done');
    expect(existsSync(lock)).toBe(false);
    const u = await runRepair(f.deps, { action: 'undo', params: { id: r.id } });
    expect(u.decision, u.report).toBe('done');
    expect(readFileSync(lock, 'utf8')).toBe('x');
  });
});

describe('repair: clean-stray-files', () => {
  it('removes nothing without a session mark, then keeps agent-made files and removes stray ones', async () => {
    const f = fixture();
    writeFileSync(join(f.wt, 'agent.txt'), 'agent\n');
    expect((await runRepair(f.deps, { action: 'clean-stray-files', params: {} })).report).toContain(
      'no session record',
    );
    await markWorktree(f.dataDir, f.wt, 'shift-builder', 'GWP-1');
    writeFileSync(join(f.wt, 'stray.txt'), 'stray\n');
    writeFileSync(join(f.wt, 'README.md'), 'changed by hand\n');
    const r = await runRepair(f.deps, { action: 'clean-stray-files', params: {} });
    expect(r.decision, r.report).toBe('done');
    expect(existsSync(join(f.wt, 'stray.txt'))).toBe(false);
    expect(readFileSync(join(f.wt, 'README.md'), 'utf8')).toBe('# toy\n');
    expect(readFileSync(join(f.wt, 'agent.txt'), 'utf8')).toBe('agent\n');
    const u = await runRepair(f.deps, { action: 'undo', params: { id: r.id } });
    expect(u.decision, u.report).toBe('done');
    expect(readFileSync(join(f.wt, 'stray.txt'), 'utf8')).toBe('stray\n');
    expect(readFileSync(join(f.wt, 'README.md'), 'utf8')).toBe('changed by hand\n');
  });

  it('refuses a named path that an agent left', async () => {
    const f = fixture();
    writeFileSync(join(f.wt, 'agent.txt'), 'agent\n');
    await markWorktree(f.dataDir, f.wt, 'shift-builder', 'GWP-1');
    const r = await runRepair(f.deps, { action: 'clean-stray-files', params: { paths: ['agent.txt'] } });
    expect(r.refusal?.rule).toBe('not_stray');
    expect(existsSync(join(f.wt, 'agent.txt'))).toBe(true);
  });

  it('handles file names git quotes (non-ASCII, spaces, quotes): marks, keeps and removes them by their real name', async () => {
    const f = fixture();
    writeFileSync(join(f.wt, 'café agent.txt'), 'agent\n');
    await markWorktree(f.dataDir, f.wt, 'shift-builder', 'GWP-1');
    writeFileSync(join(f.wt, 'naïve "stray".txt'), 'stray\n');
    const r = await runRepair(f.deps, { action: 'clean-stray-files', params: {} });
    expect(r.decision, r.report).toBe('done');
    expect(existsSync(join(f.wt, 'naïve "stray".txt'))).toBe(false);
    expect(readFileSync(join(f.wt, 'café agent.txt'), 'utf8')).toBe('agent\n');
  });
});

describe('repair: git status paths', () => {
  it('decodes C-quoted names (octal UTF-8 bytes and escapes) and leaves plain names alone', () => {
    expect(statusPath('?? "caf\\303\\251.txt"')).toBe('café.txt');
    expect(statusPath('?? "a\\"b\\\\c\\td.txt"')).toBe('a"b\\c\td.txt');
    expect(statusPath('R  old.txt -> "n\\303\\244w.txt"')).toBe('näw.txt');
    expect(statusPath('?? plain name.txt')).toBe('plain name.txt');
    expect(unquoteGitPath('"\\360\\237\\230\\200"')).toBe('😀');
  });
});

describe('repair: refusals', () => {
  const detached = (f: ReturnType<typeof fixture>) => {
    f.commit('base.txt');
    sh(f.wt, 'git', ['checkout', '-q', '--detach']);
    f.commit('ahead.txt');
    return f.snapshot();
  };

  it('refuses while a shift holds the worktree', async () => {
    const f = fixture();
    const before = detached(f);
    const release = holdWorktree(f.wt, 'shift-builder-9');
    try {
      const r = await runRepair(f.deps, { action: 'worktree-reattach', params: {} });
      expect(r.refusal?.rule).toBe('shift_holds_worktree');
    } finally {
      release();
    }
    expect(f.snapshot()).toEqual(before);
  });

  it("refuses another project's repository", async () => {
    const f = fixture();
    const before = detached(f);
    const card = { ...f.deps.card!, remoteUrlNormalized: 'github.com/other/repo' };
    const r = await runRepair({ ...f.deps, card }, { action: 'worktree-reattach', params: {} });
    expect(r.refusal?.rule).toBe('other_project');
    const r2 = await runRepair(
      { ...f.deps, card: { ...f.deps.card!, projectKey: 'OTH' } },
      { action: 'worktree-reattach', params: {} },
    );
    expect(r2.refusal?.rule).toBe('other_project');
    expect(f.snapshot()).toEqual(before);
  });

  it('refuses a secret path and a sign-in path', async () => {
    const f = fixture();
    const before = detached(f);
    const s = await runRepair(
      { ...f.deps, guard: { home: f.deps.guard.home, secretRoots: [f.wtRoot] } },
      {
        action: 'worktree-reattach',
        params: {},
      },
    );
    expect(s.refusal?.rule).toBe('secret_path');
    // the card's clone sits in the runner's private data
    const p = await runRepair(
      { ...f.deps, privateRoots: [f.repo.root] },
      {
        action: 'worktree-reattach',
        params: {},
      },
    );
    expect(p.refusal?.rule).toBe('sign_in');
    expect(f.snapshot()).toEqual(before);
  });

  it('refuses a protected branch and an unsafe branch name', async () => {
    const f = fixture();
    const before = detached(f);
    for (const branch of ['development', 'main']) {
      const r = await runRepair(
        { ...f.deps, card: { ...f.deps.card!, branch } },
        { action: 'worktree-reattach', params: {} },
      );
      expect(r.refusal?.rule).toBe('protected_branch');
    }
    const u = await runRepair(
      { ...f.deps, card: { ...f.deps.card!, branch: 'a..b' } },
      { action: 'worktree-reattach', params: {} },
    );
    expect(u.refusal?.rule).toBe('unsafe_ref');
    expect(f.snapshot()).toEqual(before);
  });

  it('refuses a caller that is not a DevOps shift, and a change in a read-only scan', async () => {
    const f = fixture();
    const before = detached(f);
    expect(
      (await runRepair({ ...f.deps, isDevops: false }, { action: 'worktree-reattach', params: {} })).refusal
        ?.rule,
    ).toBe('not_devops');
    expect(
      (await runRepair({ ...f.deps, readOnlyScan: true }, { action: 'worktree-reattach', params: {} }))
        .refusal?.rule,
    ).toBe('not_devops');
    const dry = await runRepair(
      { ...f.deps, readOnlyScan: true },
      { action: 'worktree-reattach', params: {}, dryRun: true },
    );
    expect(dry.report).toContain('Dry run');
    expect(f.snapshot()).toEqual(before);
  });

  it('does not run the action when the backup cannot be written', async () => {
    const f = fixture();
    const before = detached(f);
    writeFileSync(join(f.dataDir, 'repairs'), 'not a folder');
    const r = await runRepair(f.deps, { action: 'worktree-reattach', params: {} });
    expect(r.refusal?.rule).toBe('backup_failed');
    expect(f.snapshot()).toEqual(before);
  });
});

describe('repair: card fence', () => {
  it('runs the fence before holding the worktree and refuses the repair when the fence reverted a hand edit', async () => {
    const f = fixture();
    f.commit('base.txt');
    sh(f.wt, 'git', ['checkout', '-q', '--detach']);
    f.commit('one.txt');
    const before = f.snapshot();
    let heldDuringFence: string[] = ['unset'];
    f.deps.fenceCheck = async () => {
      heldDuringFence = worktreeHolders(f.wt);
      return 'DevOps changed the GWP-1 worktree by hand; reverted';
    };
    let refreshed = false;
    f.deps.fenceRefresh = async () => {
      refreshed = true;
    };
    const r = await runRepair(f.deps, { action: 'worktree-reattach', params: {} });
    expect(r.refusal?.rule).toBe('fence');
    expect(heldDuringFence).toEqual([]);
    expect(refreshed).toBe(false);
    expect(f.snapshot()).toEqual(before);
  });

  it('restarts the fence after a done repair, once the hold is released', async () => {
    const f = fixture();
    f.commit('base.txt');
    sh(f.wt, 'git', ['checkout', '-q', '--detach']);
    f.commit('one.txt');
    f.deps.fenceCheck = async () => null;
    let heldAtRefresh: string[] | null = null;
    f.deps.fenceRefresh = async () => {
      heldAtRefresh = worktreeHolders(f.wt);
    };
    const r = await runRepair(f.deps, { action: 'worktree-reattach', params: {} });
    expect(r.decision, r.report).toBe('done');
    expect(heldAtRefresh).toEqual([]);
  });

  it('restarts the fence after every run that held the worktree: dry run, nothing to do and a refusal inside the hold', async () => {
    const f = fixture();
    f.commit('base.txt');
    sh(f.wt, 'git', ['checkout', '-q', '--detach']);
    f.commit('one.txt');
    f.deps.fenceCheck = async () => null;
    const refreshes: string[][] = [];
    f.deps.fenceRefresh = async () => {
      refreshes.push(worktreeHolders(f.wt));
    };
    const dry = await runRepair(f.deps, { action: 'worktree-reattach', params: {}, dryRun: true });
    expect(dry.decision, dry.report).toBe('nothing_to_do');
    expect(dry.report).toContain('Dry run');
    expect(refreshes).toEqual([[]]);
    const done = await runRepair(f.deps, { action: 'worktree-reattach', params: {} });
    expect(done.decision, done.report).toBe('done');
    const again = await runRepair(f.deps, { action: 'worktree-reattach', params: {} });
    expect(again.decision, again.report).toBe('nothing_to_do');
    expect(refreshes).toEqual([[], [], []]);
    // a plan with nothing to remove, still inside the hold
    const planRefused = await runRepair(f.deps, { action: 'remove-stale-lock', params: { lock: 'index' } });
    expect(planRefused.decision, planRefused.report).not.toBe('done');
    expect(refreshes.length).toBe(4);
  });

  it('restarts the fence when the run inside the hold throws', async () => {
    const f = fixture();
    f.deps.fenceCheck = async () => null;
    let refreshed = 0;
    f.deps.fenceRefresh = async () => {
      refreshed++;
    };
    // the first call is the target check before the hold, the second the re-check inside it
    let calls = 0;
    f.deps.cardShiftActive = () => {
      if (++calls > 1) throw new Error('boom');
      return false;
    };
    await expect(runRepair(f.deps, { action: 'worktree-reattach', params: {} })).rejects.toThrow('boom');
    expect(refreshed).toBe(1);
  });

  it('does not restart the fence for a refusal before the hold', async () => {
    const f = fixture();
    let refreshed = 0;
    f.deps.fenceRefresh = async () => {
      refreshed++;
    };
    const release = holdWorktree(f.wt, 'shift-x');
    const r = await runRepair(f.deps, { action: 'worktree-reattach', params: {} });
    release();
    expect(r.refusal?.rule).toBe('shift_holds_worktree');
    expect(refreshed).toBe(0);
  });
});

describe('repair: records for finalize and read-only shifts', () => {
  it('Rule A accepts the repaired tip, and the move is a valid runner chain link', async () => {
    const f = fixture();
    const b = f.commit('base.txt');
    f.tips.record(f.repo.remoteNormalized, `refs/heads/${BRANCH}`, b, 'shift-end');
    sh(f.wt, 'git', ['checkout', '-q', '--detach']);
    f.commit('one.txt');
    const h = f.commit('two.txt');
    const moves = BranchMoves.forRoot(f.dataDir);
    f.deps.moves = moves;
    const r = await runRepair(f.deps, { action: 'worktree-reattach', params: {} });
    expect(r.decision, r.report).toBe('done');
    setTipStore(f.tips);
    setBranchMoves(moves);
    try {
      expect(await ruleA(f.wt, BRANCH, h, null)).toEqual({ push: true, how: 'repair' });
      const chain = await runnerChain(
        { worktree: f.wt, branchName: BRANCH, cardRef: 'GWP-1', startSha: b },
        h,
      );
      expect(chain?.map((m) => m.kind)).toEqual(['repair']);
      expect(runnerMoveNote(b, h, chain ?? [])).toContain('(repair)');
    } finally {
      setTipStore(null);
      setBranchMoves(null);
    }
  });

  it('a recorded repair move whose old tip no backup anchors is not a valid link', async () => {
    const f = fixture();
    const b = f.commit('base.txt');
    const h = f.commit('next.txt');
    const moves = BranchMoves.forRoot(f.dataDir);
    moves.record({
      repo: f.repo.remoteNormalized,
      branch: BRANCH,
      cardRef: 'GWP-1',
      from: b,
      to: h,
      kind: 'repair',
      why: 'forged',
    });
    setBranchMoves(moves);
    try {
      expect(
        await runnerChain({ worktree: f.wt, branchName: BRANCH, cardRef: 'GWP-1', startSha: b }, h),
      ).toBeNull();
    } finally {
      setBranchMoves(null);
    }
  });
});

describe('repair: backup retention', () => {
  it('prunes backups older than 30 days with their anchor refs; their undo is then refused as expired', async () => {
    const f = fixture();
    f.commit('base.txt');
    sh(f.wt, 'git', ['checkout', '-q', '--detach']);
    f.commit('one.txt');
    const r = await runRepair(f.deps, { action: 'worktree-reattach', params: {} });
    expect(r.decision, r.report).toBe('done');
    const anchors = () =>
      sh(f.repo.clone, 'git', ['for-each-ref', '--format=%(refname)', 'refs/guildwise/repair/']);
    expect(anchors()).toContain(r.id);
    expect(await pruneBackups(f.dataDir, Date.now())).toEqual([]);
    expect(await pruneBackups(f.dataDir, Date.now() + 31 * 24 * 3600 * 1000)).toEqual([r.id]);
    expect(existsSync(join(f.dataDir, 'repairs', r.id))).toBe(false);
    expect(anchors()).not.toContain(r.id);
    expect((await runRepair(f.deps, { action: 'undo', params: { id: r.id } })).refusal?.rule).toBe('expired');
  });

  it('prunes the oldest first when the total is over the size limit', async () => {
    const f = fixture();
    f.commit('base.txt');
    sh(f.wt, 'git', ['checkout', '-q', '--detach']);
    f.commit('one.txt');
    const a = await runRepair(f.deps, { action: 'worktree-reattach', params: {} });
    const u = await runRepair(f.deps, { action: 'undo', params: { id: a.id } });
    expect(u.decision, u.report).toBe('done');
    const removed = await pruneBackups(f.dataDir, Date.now(), { maxBytes: 1 });
    expect(removed[0]).toBe(a.id);
  });

  it('the runner prunes them at start too, not only before the next repair writes a backup', async () => {
    const f = fixture();
    f.commit('base.txt');
    sh(f.wt, 'git', ['checkout', '-q', '--detach']);
    f.commit('one.txt');
    const r = await runRepair(f.deps, { action: 'worktree-reattach', params: {} });
    expect(r.decision, r.report).toBe('done');
    const { Runner } = await import('../src/runner.ts');
    const runner = new Runner({ config: makeConfig('ws://127.0.0.1:9'), dataDir: f.dataDir });
    expect(await runner.pruneRepairBackups()).toEqual([]);
    expect(await runner.pruneRepairBackups(Date.now() + 31 * 24 * 3600 * 1000)).toEqual([r.id]);
    expect(existsSync(join(f.dataDir, 'repairs', r.id))).toBe(false);
  });
});

describe('repair: the rpc of a DevOps shift', () => {
  const msg = (over: Record<string, unknown> = {}) =>
    ({
      kind: 'devops',
      shiftId: 'shift-1',
      orgId: 'org-1',
      agent: { agentId: 'agent-1', isDevops: true },
      brief: { project: { workingBranch: 'development' } },
      devops: {
        requestId: 'req-1',
        card: {
          ref: 'GWP-1',
          title: 't',
          project: { key: 'GWP', name: 'P' },
          branch: BRANCH,
          worktreePath: '/w/GWP-1',
          remoteUrlNormalized: 'example.com/o/r',
          workingBranch: 'development',
        },
      },
      ...over,
    }) as never;

  it("takes the target only from the request's own card", () => {
    expect(repairCardOf(msg())).toEqual({
      ref: 'GWP-1',
      projectKey: 'GWP',
      branch: BRANCH,
      worktreePath: '/w/GWP-1',
      remoteUrlNormalized: 'example.com/o/r',
      workingBranch: 'development',
    });
    expect(repairCardOf(msg({ devops: { requestId: 'req-1' } }))).toBeNull();
    expect(repairCardOf(msg({ kind: 'card' }))).toBeNull();
  });

  it('marks the caller as DevOps only for a DevOps engineer, and protects the working branch', () => {
    const host = {
      dataDir: '/data',
      worktreesRoot: '/data/worktrees',
      policyRoot: '/policy',
      ledger: BranchLedger.forRoot(tmp()),
      readOnlyScan: false,
      cardShiftActive: () => false,
    };
    const d = repairDepsFor({ ...host, msg: msg() });
    expect(d.isDevops).toBe(true);
    expect(d.by).toEqual({ shiftId: 'shift-1', agentId: 'agent-1', requestId: 'req-1' });
    expect(d.protectedBranches).toContain('development');
    expect(d.privateRoots).toEqual(['/data', '/policy', ...runnerInstallRoots()]);
    expect(d.guard.secretRoots).toContain('/data/secrets');
    expect(repairDepsFor({ ...host, msg: msg({ agent: { agentId: 'a', isDevops: false } }) }).isDevops).toBe(
      false,
    );
  });

  it("puts the runner's own installation folder on the sign_in refusal list", () => {
    const host = {
      dataDir: '/data',
      worktreesRoot: '/data/worktrees',
      policyRoot: '/policy',
      ledger: BranchLedger.forRoot(tmp()),
      readOnlyScan: false,
      cardShiftActive: () => false,
    };
    expect(repairDepsFor({ ...host, msg: msg(), installRoots: ['/opt/runner'] }).privateRoots).toEqual([
      '/data',
      '/policy',
      '/opt/runner',
    ]);
    // an installed layout: <root>/<version>/aom-runner/dist/aom-runner.mjs with <root>/current pointing at it
    const root = tmp('aom-install-');
    const pkg = join(root, '1.2.3', 'aom-runner');
    mkdirSync(join(pkg, 'dist'), { recursive: true });
    writeFileSync(join(pkg, 'dist', 'aom-runner.mjs'), '');
    symlinkSync(pkg, join(root, 'current'));
    expect(runnerInstallRoots(join(pkg, 'dist', 'aom-runner.mjs'))).toEqual([realpathSync(root)]);
    // any other entry: the package folder it runs from
    const other = tmp('aom-checkout-');
    mkdirSync(join(other, 'runner', 'dist'), { recursive: true });
    writeFileSync(join(other, 'runner', 'dist', 'cli.mjs'), '');
    expect(runnerInstallRoots(join(other, 'runner', 'dist', 'cli.mjs'))).toEqual([
      join(realpathSync(other), 'runner'),
    ]);
    expect(runnerInstallRoots(join(other, 'missing.mjs'))).toEqual([]);
  });

  it('drops repair entries the guard hook sends (only the runner writes them)', () => {
    const sent: unknown[] = [];
    const r = recordDevopsAudit(
      {
        entries: [
          {
            at: new Date().toISOString(),
            sessionRef: 's',
            kind: 'repair',
            orgId: '00000000-0000-4000-8000-000000000001',
            decision: 'allowed',
            rule: 'repair.undo',
            command: 'forged',
            repair: {
              id: 'rp-20261224-0123abcd',
              action: 'undo',
              params: {},
              decision: 'done',
              card: { ref: 'GWP-1', projectKey: 'GWP' },
            },
          },
        ],
      },
      { isDevops: true, logFile: join(tmp(), 'a.jsonl'), send: (e) => sent.push(...e), redact: (c) => c },
    );
    expect(r).toEqual({ ok: true, result: { recorded: 0 } });
    expect(sent).toEqual([]);
  });
});
