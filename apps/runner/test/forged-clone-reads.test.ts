import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { beforeEach, describe, expect, it } from 'vitest';
import { computeCardDiff, DiffBaseError } from '../src/git/card-diff.ts';
import { checkBranchMerged } from '../src/git/merged.ts';
import { resetOriginSeen } from '../src/git/origin-seen.ts';
import { RebaseError, rebaseOntoBase } from '../src/git/rebase.ts';
import { cleanupTmp, makeRepo, sh, type TestRepo, tmp } from './helpers.ts';

/**
 * The card diff, the rebase onto the base and the merged check read origin and the runner's private repository: a
 * forged `refs/remotes/origin/<b>` (with a fetch-like reflog) or a forged loose object in the shared clone changes none
 * of their answers, and an origin that cannot be read stops each of them with a message naming the repository and branch.
 */
cleanupTmp();
beforeEach(() => resetOriginSeen());

const U = '019e3f6a-7b1c-7a2d-8c3e-0123456789a1';
const CARD = 'guildwise/toy-1-x';

function commit(dir: string, file: string, text = file): string {
  writeFileSync(join(dir, file), text);
  sh(dir, 'git', ['add', '-A']);
  sh(dir, 'git', ['commit', '-q', '-m', file]);
  return sh(dir, 'git', ['rev-parse', 'HEAD']);
}

/** A card worktree off main with one commit; origin's main then moves on (somebody else's commit). */
function setup(): { repo: TestRepo; wt: string; base: string; fresh: string; mine: string } {
  const repo = makeRepo();
  const base = sh(repo.clone, 'git', ['rev-parse', 'main']);
  const wt = join(tmp(), 'wt');
  sh(repo.clone, 'git', ['worktree', 'add', '-q', '-b', CARD, wt, 'main']);
  const mine = commit(wt, 'card.txt', 'card work\n');
  const other = join(tmp(), 'other');
  sh(repo.root, 'git', ['clone', '-q', repo.origin, other]);
  const fresh = commit(other, 'theirs.txt', 'theirs\n');
  sh(other, 'git', ['push', '-q', 'origin', 'main']);
  sh(repo.clone, 'git', ['fetch', '-q', 'origin']);
  return { repo, wt, base, fresh, mine };
}

/** refs/remotes/origin/main in the shared clone points at `sha`, written with a fetch-like reflog line. */
function forgeOriginMain(repo: TestRepo, sha: string): void {
  sh(repo.clone, 'git', ['update-ref', '-m', 'fetch: forced-update', 'refs/remotes/origin/main', sha]);
}

/** Rewrites the loose object `sha` in `gitDir` with `content` (the stored object no longer hashes to its name). */
function forgeLoose(gitDir: string, sha: string, type: string, content: string): void {
  const file = join(gitDir, 'objects', sha.slice(0, 2), sha.slice(2));
  rmSync(file, { force: true });
  mkdirSync(join(file, '..'), { recursive: true });
  const body = Buffer.from(content);
  writeFileSync(file, deflateSync(Buffer.concat([Buffer.from(`${type} ${body.length}\0`), body])));
}

const brokenOrigin = (repo: TestRepo) =>
  sh(repo.clone, 'git', ['remote', 'set-url', 'origin', join(repo.root, 'gone.git')]);

const view = (d: Awaited<ReturnType<typeof computeCardDiff>>) => ({
  head: d.headSha,
  paths: d.changedPaths,
  text: d.diff.text,
  base: d.diff.baseSha,
});

describe('card diff: forged clone refs and objects change nothing', () => {
  it('a forged refs/remotes/origin/main (and its reflog) gives the same diff, measured against origin', async () => {
    const t = setup();
    const before = view(await computeCardDiff(t.wt, 'main'));
    forgeOriginMain(t.repo, t.mine);
    const after = view(await computeCardDiff(t.wt, 'main'));
    expect(before.base).toBe(t.fresh);
    expect(before.paths).toEqual(['card.txt']);
    expect(after).toEqual(before);
  });

  it("a forged loose copy of origin's tip in the clone gives the same diff", async () => {
    const t = setup();
    const before = view(await computeCardDiff(t.wt, 'main'));
    // the clone's copy of origin's tip now claims the card commit as its parent (the card would look already merged)
    const tree = sh(t.repo.clone, 'git', ['rev-parse', `${t.fresh}^{tree}`]);
    forgeLoose(
      join(t.repo.clone, '.git'),
      t.fresh,
      'commit',
      `tree ${tree}\nparent ${t.mine}\nauthor a <a@x> 1 +0000\ncommitter a <a@x> 1 +0000\n\nforged\n`,
    );
    expect(sh(t.repo.clone, 'git', ['rev-list', t.mine, '--not', t.fresh])).toBe('');
    const after = view(await computeCardDiff(t.wt, 'main'));
    expect(after).toEqual(before);
  });

  it('origin cannot be read: the diff stops with a message naming the repository and the branch', async () => {
    const t = setup();
    forgeOriginMain(t.repo, t.mine);
    brokenOrigin(t.repo);
    const err = await computeCardDiff(t.wt, 'main').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DiffBaseError);
    expect(String((err as Error).message)).toContain('origin of toy could not be asked for main');
  });
});

describe('rebase onto the base: forged clone refs and objects change nothing', () => {
  it("a forged refs/remotes/origin/main: rebased onto origin's real tip", async () => {
    const t = setup();
    forgeOriginMain(t.repo, t.base);
    const report: { base?: string } = {};
    expect(await rebaseOntoBase(t.wt, 'main', null, null, undefined, { report })).toBe('rebased');
    expect(report.base).toBe(t.fresh);
    expect(sh(t.wt, 'git', ['rev-parse', 'HEAD~1'])).toBe(t.fresh);
  });

  it("a forged loose copy of origin's tip does not make the card look already on the base", async () => {
    const t = setup();
    const tree = sh(t.repo.clone, 'git', ['rev-parse', `${t.fresh}^{tree}`]);
    forgeLoose(
      join(t.repo.clone, '.git'),
      t.fresh,
      'commit',
      `tree ${tree}\nparent ${t.mine}\nauthor a <a@x> 1 +0000\ncommitter a <a@x> 1 +0000\n\nforged\n`,
    );
    const report: { base?: string } = {};
    const r = await rebaseOntoBase(t.wt, 'main', null, null, undefined, { report }).catch((e: unknown) => e);
    // either rebased onto origin's real tip, or stopped (the forged object refused); never "up to date"
    if (r instanceof RebaseError) expect(r.message).toBeTruthy();
    else {
      expect(r).toBe('rebased');
      expect(report.base).toBe(t.fresh);
      expect(sh(t.wt, 'git', ['log', '--format=%s', '-1', 'HEAD'])).toBe('card.txt');
    }
  });

  it('origin cannot be read: the rebase stops naming the repository and the branch, the card branch is unchanged', async () => {
    const t = setup();
    forgeOriginMain(t.repo, t.base);
    brokenOrigin(t.repo);
    const err = await rebaseOntoBase(t.wt, 'main').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RebaseError);
    const text = `${(err as RebaseError).message} ${JSON.stringify((err as RebaseError).info)}`;
    expect(text).toContain('origin/main');
    expect(text).toContain('origin of toy could not be asked');
    expect(sh(t.wt, 'git', ['rev-parse', 'HEAD'])).toBe(t.mine);
  });
});

describe('merged check: origin, never the clone refs', () => {
  const payload = (repo: TestRepo) => ({
    cardId: U,
    ref: 'TOY-1',
    repoId: U,
    remoteUrlNormalized: repo.remoteNormalized,
    branchName: CARD,
    workingBranch: 'main',
    action: 'push_branch' as const,
  });

  it('a forged refs/remotes/origin/main containing the card does not make it merged', async () => {
    const t = setup();
    sh(t.repo.clone, 'git', ['push', '-q', 'origin', CARD]);
    // a merge of the card made only in the clone, written under origin's main
    const side = join(tmp(), 'side');
    sh(t.repo.clone, 'git', ['worktree', 'add', '-q', '--detach', side, t.fresh]);
    sh(side, 'git', ['merge', '-q', '--no-ff', '-m', 'forged merge', t.mine]);
    forgeOriginMain(t.repo, sh(side, 'git', ['rev-parse', 'HEAD']));
    const r = await checkBranchMerged({ repoPath: t.repo.clone, payload: payload(t.repo) });
    expect(r.merged).toBe(false);
    expect(sh(t.repo.clone, 'git', ['branch', '--list', CARD])).toContain(CARD);
  });

  it('origin cannot be read: not merged, nothing deleted, the reason names the repository and the branch', async () => {
    const t = setup();
    brokenOrigin(t.repo);
    forgeOriginMain(t.repo, t.mine);
    const r = await checkBranchMerged({ repoPath: t.repo.clone, payload: payload(t.repo) });
    expect(r).toMatchObject({ merged: false, branchDeleted: false, remoteBranchDeleted: false });
    expect(r.reason).toContain('origin of toy could not be asked');
    expect(r.reason).toContain('main');
    expect(sh(t.repo.clone, 'git', ['branch', '--list', CARD])).toContain(CARD);
  });
});
