import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { BUILTIN_ROLES } from '@aom/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { originTipsSeen, resetOriginSeen } from '../src/git/origin-seen.ts';
import { knowClone, recordTip, setTipStore, TipStore, tipStore } from '../src/git/pushable-tips.ts';
import { syncWorkingBranch } from '../src/git/sync-branch.ts';
import { withTrustedHistory } from '../src/git/trusted-history.ts';
import { resolveRunCommit } from '../src/runs/manager.ts';
import {
  discardOutOfScope,
  type GuardInput,
  mergeExemptions,
  restoreOwnPaths,
  runGuard,
  snapshotBranches,
} from '../src/shifts/guard.ts';
import { cleanupTmp, makeRepo, sh, tmp } from './helpers.ts';

cleanupTmp();

const role = (key: string) => {
  const r = BUILTIN_ROLES.find((x) => x.key === key);
  if (!r) throw new Error(`${key} role missing`);
  return r;
};
const BRANCH = 'guildwise/gwp-1-x';

const commitFile = (dir: string, file: string, text = file) => {
  mkdirSync(join(dir, file, '..'), { recursive: true });
  writeFileSync(join(dir, file), text);
  sh(dir, 'git', ['add', '-A']);
  sh(dir, 'git', ['commit', '-q', '-m', file]);
  return sh(dir, 'git', ['rev-parse', 'HEAD']);
};

/** Rewrites the loose object `sha` in `gitDir` with `content` (the stored object no longer hashes to its name). */
function forgeLoose(gitDir: string, sha: string, type: string, content: string): void {
  const file = join(gitDir, 'objects', sha.slice(0, 2), sha.slice(2));
  rmSync(file, { force: true });
  mkdirSync(join(file, '..'), { recursive: true });
  const body = Buffer.from(content);
  writeFileSync(file, deflateSync(Buffer.concat([Buffer.from(`${type} ${body.length}\0`), body])));
}

const forgedCommit = (tree: string, parents: string[]) =>
  `tree ${tree}\n${parents.map((p) => `parent ${p}\n`).join('')}author a <a@x> 1 +0000\ncommitter a <a@x> 1 +0000\n\nforged\n`;

/** A card worktree off main; `prep` runs in the clone before the worktree is made. */
async function card(roleKey = 'builder', prep?: (clone: string) => void, remote = true) {
  const repo = makeRepo();
  prep?.(repo.clone);
  if (!remote) sh(repo.clone, 'git', ['remote', 'remove', 'origin']);
  const main = sh(repo.clone, 'git', ['rev-parse', 'main']);
  const wt = join(tmp(), 'wt');
  sh(repo.clone, 'git', ['worktree', 'add', '-q', '-b', BRANCH, wt, 'main']);
  return { repo, wt, main, start: await begin(wt, roleKey, main, remote) };
}

/** Starts a shift in `wt` now: the guard input as the supervisor would build it. */
async function begin(wt: string, roleKey: string, main: string, remote = true) {
  const startSha = sh(wt, 'git', ['rev-parse', 'HEAD']);
  const branchesAtStart = await snapshotBranches(wt);
  const startedAtMs = Date.now() - 2000;
  const input = (over: Partial<GuardInput> = {}): GuardInput => ({
    worktree: wt,
    roleKey,
    permissions: role(roleKey).permissions,
    branchName: BRANCH,
    startSha,
    branchesAtStart,
    e2eGlobs: ['e2e/**'],
    cardRef: 'GWP-1',
    projectKey: 'GWP',
    protectedBranches: ['main'],
    baseBranch: 'main',
    startedAtMs,
    ...(remote ? { baseSha: main, baseFromOrigin: true, originTips: [main] } : {}),
    ...over,
  });
  return { startSha, input };
}

/** A commit made in `wt` on a detached HEAD (the card branch does not move). */
const detachedCommit = (wt: string, file: string): string => {
  sh(wt, 'git', ['checkout', '-q', '--detach']);
  const c = commitFile(wt, file);
  sh(wt, 'git', ['checkout', '-q', BRANCH]);
  return c;
};

const rules = async (input: GuardInput) => (await runGuard(input)).map((v) => v.rule);
const otherBranch = async (input: GuardInput) =>
  (await runGuard(input)).filter((v) => v.rule === 'commits_on_other_branch');

beforeEach(() => resetOriginSeen());

describe('R2: a forged loose object in the shared clone changes no guard decision', () => {
  it('a base tip forged to list a tester commit as its parent does not exempt that commit', async () => {
    const t = await card('tester');
    // a newer base tip, loose in the shared clone
    const tip = commitFile(t.repo.clone, 'base.txt');
    sh(t.repo.clone, 'git', ['push', '-q', 'origin', 'main']);
    // the tester commits an out-of-scope edit on the side and merges it into the card branch
    const x = detachedCommit(t.wt, 'src/x.ts');
    sh(t.wt, 'git', ['merge', '-q', '--no-ff', '-m', 'merge x', x]);
    const opts = { baseTips: [tip] };
    const clean = await mergeExemptions(t.wt, t.start.startSha, opts);
    expect(clean.exempt.has('src/x.ts')).toBe(false);

    const tree = sh(t.repo.clone, 'git', ['rev-parse', `${tip}^{tree}`]);
    forgeLoose(join(t.repo.clone, '.git'), tip, 'commit', forgedCommit(tree, [x, t.main]));

    const forged = await mergeExemptions(t.wt, t.start.startSha, opts);
    expect([...forged.exempt]).toEqual([...clean.exempt]);
    const v = await runGuard(t.start.input({ baseTipShas: [tip] }));
    const bad = v.find((x) => x.rule === 'tester_edited_non_e2e');
    expect(bad?.detail).toContain('src/x.ts');
  });

  it('a HEAD commit that cannot be read in the private repository is refused as history_unreadable', async () => {
    const t = await card('builder');
    const head = commitFile(t.wt, 'src/a.ts');
    const tree = sh(t.wt, 'git', ['rev-parse', `${t.main}^{tree}`]);
    forgeLoose(join(t.repo.clone, '.git'), head, 'commit', forgedCommit(tree, [t.main]));
    const v = await runGuard(t.start.input());
    expect(v.map((x) => x.rule)).toEqual(['history_unreadable']);
    expect(v[0]?.detail).toContain("could not be read into the runner's private repository");
  });

  it('HEAD reset to a commit forged to descend from the start: nothing is restored or discarded', async () => {
    const t = await card('tester');
    // an unrelated commit (not a descendant of the start) that the shared clone is made to believe descends from it
    sh(t.wt, 'git', ['checkout', '-q', '--orphan', 'tmp-orphan']);
    const y = commitFile(t.wt, 'src/y.ts');
    sh(t.wt, 'git', ['checkout', '-q', BRANCH]);
    sh(t.wt, 'git', ['branch', '-q', '-D', 'tmp-orphan']);
    sh(t.wt, 'git', ['reset', '-q', '--hard', y]);
    writeFileSync(join(t.wt, 'src', 'y.ts'), 'edited\n');
    const tree = sh(t.wt, 'git', ['rev-parse', `${y}^{tree}`]);
    forgeLoose(join(t.repo.clone, '.git'), y, 'commit', forgedCommit(tree, [t.start.startSha]));

    expect(await restoreOwnPaths(t.start.input(), ['src/y.ts'])).toBeNull();
    const d = await discardOutOfScope(t.start.input());
    expect(d.discarded).toEqual([]);
    expect(d.skipped?.reason).toBe('history_unreadable');
    expect(sh(t.wt, 'git', ['status', '--porcelain'])).toContain('src/y.ts');
  });

  it('a genuine own out-of-scope commit is still discarded', async () => {
    const t = await card('tester');
    commitFile(t.wt, 'src/own.ts');
    const d = await discardOutOfScope(t.start.input());
    expect(d.skipped).toBeUndefined();
    expect(d.discarded).toEqual(['src/own.ts']);
  });
});

describe('R3: a protected branch moved from this worktree is not excused', () => {
  it('a builder with its own commits that also commits on main from its worktree is refused', async () => {
    const t = await card('builder');
    commitFile(t.wt, 'src/own.ts');
    // a commit on main made in this worktree (not on the card branch)
    sh(t.wt, 'git', ['checkout', '-q', '--detach', t.main]);
    const onMain = commitFile(t.wt, 'src/main-only.ts');
    sh(t.wt, 'git', ['checkout', '-q', BRANCH]);
    sh(t.wt, 'git', ['update-ref', 'refs/heads/main', onMain]);
    const warns: string[] = [];
    const v = await otherBranch(t.start.input({ onWarn: (m) => warns.push(m) }));
    expect(v[0]?.detail).toContain('main (commits made in this worktree)');
    expect(warns.filter((w) => w.includes('gained commits'))).toEqual([]);
  });

  it("a hand commit on main in the owner's checkout is still excused", async () => {
    const t = await card('builder');
    commitFile(t.wt, 'src/own.ts');
    commitFile(t.repo.clone, 'HAND.md');
    const warns: string[] = [];
    expect(await otherBranch(t.start.input({ onWarn: (m) => warns.push(m) }))).toEqual([]);
    expect(warns.some((w) => w.includes('main gained commits during the shift'))).toBe(true);
  });

  it('without a HEAD reflog the move of main is refused (provenance unknown)', async () => {
    const t = await card('builder');
    commitFile(t.wt, 'src/own.ts');
    sh(t.wt, 'git', ['config', 'core.logAllRefUpdates', 'false']);
    commitFile(t.repo.clone, 'HAND.md');
    const v = await otherBranch(t.start.input());
    expect(v[0]?.detail).toContain('main (provenance unknown');
  });
});

describe('R5: a moved tip that cannot be ingested means no own work', () => {
  it('main moved to a forged object: refused, never the warn-only excuse', async () => {
    const t = await card('builder');
    commitFile(t.wt, 'src/own.ts');
    const hand = commitFile(t.repo.clone, 'HAND.md');
    const tree = sh(t.repo.clone, 'git', ['rev-parse', `${hand}^{tree}`]);
    forgeLoose(join(t.repo.clone, '.git'), hand, 'commit', forgedCommit(tree, [t.main, t.main]));
    const warns: string[] = [];
    const v = await otherBranch(t.start.input({ onWarn: (m) => warns.push(m) }));
    expect(v[0]?.detail).toContain('main');
    expect(warns.filter((w) => w.includes('gained commits'))).toEqual([]);
  });
});

describe('R6: netChangedFromBase without a remote uses the recorded local base', () => {
  let saved: ReturnType<typeof tipStore>;
  beforeEach(() => {
    saved = tipStore();
    setTipStore(TipStore.forRoot(mkdtempSync(join(tmp(), 'tips-'))));
  });
  afterEach(() => setTipStore(saved));

  /** A card whose earlier round changed e2e/a.spec.ts; this shift restores it to the base content. */
  async function restored() {
    const t = await card(
      'builder',
      (clone) => {
        commitFile(clone, 'e2e/a.spec.ts', 'base\n');
      },
      false,
    );
    // the runner knows the clone (seeded) and its main
    await knowClone(t.repo.clone);
    await recordTip(t.repo.clone, 'refs/heads/main', t.main, 'seed');
    // the earlier round's change is part of the start
    commitFile(t.wt, 'e2e/a.spec.ts', 'changed\n');
    const s = await begin(t.wt, 'builder', t.main, false);
    commitFile(t.wt, 'e2e/a.spec.ts', 'base\n');
    return { ...t, start: s };
  }

  it('a restored e2e path no longer counts', async () => {
    const t = await restored();
    const warns: string[] = [];
    const r = await rules(t.start.input({ onWarn: (m) => warns.push(m) }));
    expect(warns).toEqual([]);
    expect(r).not.toContain('builder_edited_e2e');
  });

  it('a local base moved by hand is not trusted: the path counts, with a warning', async () => {
    const t = await restored();
    commitFile(t.repo.clone, 'HAND.md');
    const warns: string[] = [];
    const v = await runGuard(t.start.input({ onWarn: (m) => warns.push(m) }));
    expect(v.map((x) => x.rule)).toContain('builder_edited_e2e');
    expect(warns.some((w) => w.includes('the local main is not a tip this runner made or recorded'))).toBe(
      true,
    );
  });
});

describe('R1d/R4: the owner sync during a shift and a forged origin ref', () => {
  /** Moves origin's main ahead from another clone; returns the new tip. */
  const moveOrigin = (repo: ReturnType<typeof makeRepo>, file: string): string => {
    const other = join(tmp(), `other-${file}`);
    sh(repo.root, 'git', ['clone', '-q', repo.origin, other]);
    const c = commitFile(other, file);
    sh(other, 'git', ['push', '-q', 'origin', 'main']);
    return c;
  };

  it('a sync of main (not checked out) during a shift passes the guard', async () => {
    const t = await card('builder');
    sh(t.repo.clone, 'git', ['checkout', '-q', '--detach']);
    const theirs = moveOrigin(t.repo, 'theirs.txt');
    const r = await syncWorkingBranch({ repoPath: t.repo.clone, workingBranch: 'main' });
    expect(r.state).toBe('updated');
    expect(sh(t.repo.clone, 'git', ['rev-parse', 'main'])).toBe(theirs);
    const tips = await originTipsSeen(t.wt);
    expect(tips).toContain(theirs);
    expect(await otherBranch(t.start.input({ originTips: [t.main, ...tips] }))).toEqual([]);
  });

  it('a sync that creates main during a shift passes the guard', async () => {
    const t = await card('builder');
    sh(t.repo.clone, 'git', ['checkout', '-q', '--detach']);
    sh(t.repo.clone, 'git', ['branch', '-q', '-D', 'main']);
    const theirs = moveOrigin(t.repo, 'theirs.txt');
    const r = await syncWorkingBranch({ repoPath: t.repo.clone, workingBranch: 'main' });
    expect(r.created).toBe(true);
    expect(sh(t.repo.clone, 'git', ['rev-parse', 'main'])).toBe(theirs);
    const tips = await originTipsSeen(t.wt);
    expect(await otherBranch(t.start.input({ originTips: [t.main, ...tips] }))).toEqual([]);
  });

  it('a forged refs/remotes/origin/main is not followed by the sync, and a hand move to it is refused', async () => {
    const t = await card('builder');
    sh(t.repo.clone, 'git', ['checkout', '-q', '--detach']);
    const theirs = moveOrigin(t.repo, 'theirs.txt');
    const mine = detachedCommit(t.wt, 'mine.txt');
    sh(t.wt, 'git', ['update-ref', '-m', 'fetch: fast-forward', 'refs/remotes/origin/main', mine]);
    const r = await syncWorkingBranch({ repoPath: t.repo.clone, workingBranch: 'main', fetch: false });
    expect(r.state).toBe('updated');
    expect(sh(t.repo.clone, 'git', ['rev-parse', 'main'])).toBe(theirs);

    sh(t.wt, 'git', ['update-ref', '-m', 'fetch: fast-forward', 'refs/remotes/origin/main', mine]);
    sh(t.wt, 'git', ['update-ref', 'refs/heads/main', mine]);
    const tips = await originTipsSeen(t.wt);
    const v = await otherBranch(t.start.input({ originTips: [t.main, ...tips] }));
    expect(v[0]?.detail).toContain('main');
  });

  it("a run's source commit is origin's tip, not a forged refs/remotes/origin/<branch>", async () => {
    const t = await card('builder');
    const other = join(tmp(), 'feat-clone');
    sh(t.repo.root, 'git', ['clone', '-q', t.repo.origin, other]);
    sh(other, 'git', ['checkout', '-q', '-b', 'feat']);
    const feat = commitFile(other, 'feat.txt');
    sh(other, 'git', ['push', '-q', 'origin', 'feat']);
    const mine = detachedCommit(t.wt, 'mine.txt');
    sh(t.wt, 'git', ['update-ref', '-m', 'fetch: forced-update', 'refs/remotes/origin/feat', mine]);
    sh(t.wt, 'git', ['update-ref', 'refs/remotes/origin/ghost', mine]);
    expect(await resolveRunCommit(t.repo.clone, 'feat')).toBe(feat);
    expect(await resolveRunCommit(t.repo.clone, 'ghost')).toBeNull();
    expect(await resolveRunCommit(t.repo.clone, 'main')).toBe(t.main);
  });
});

describe('TrustedHistory additions', () => {
  it('strictNot throws on an unreadable exclusion; the default drops it', async () => {
    const t = await card('builder');
    const own = commitFile(t.wt, 'src/own.ts');
    const ghost = 'f'.repeat(40);
    await withTrustedHistory(t.wt, async (h) => {
      expect(await h.only(own, [t.main, ghost])).toEqual([own]);
      await expect(h.only(own, [t.main, ghost], 1, { strictNot: true })).rejects.toThrow();
      expect(await h.has(ghost)).toBe(false);
      expect(await h.has(own)).toBe(true);
      expect(await h.parents(own)).toEqual([t.main]);
      expect([...(await h.diffNames(t.main, own))]).toEqual(['src/own.ts']);
      expect(await h.merges(own, [t.main])).toEqual([]);
    });
  });
});
