import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FinalizeExecutePayload, HygieneRepoSpec } from '@aom/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hygieneRepo } from '../src/devops/hygiene.ts';
import { computeCardDiff, DiffBaseError } from '../src/git/card-diff.ts';
import { executeCompletion } from '../src/git/completion.ts';
import type { PrCreator } from '../src/git/gh.ts';
import {
  latestTip,
  recordTip,
  setTipStore,
  TipStore,
  tipStore,
  writerStart,
} from '../src/git/pushable-tips.ts';
import { dropLocalOnlyCommits, RebaseError, type RebaseOpts, rebaseOntoBase } from '../src/git/rebase.ts';
import { ensureWorktree } from '../src/git/worktrees.ts';
import { cleanupTmp, makeRepo, sh, type TestRepo, tmp } from './helpers.ts';

/**
 * gate-fixes-4 T1: devbox's GIT-3 scenario (QA round 2 on UAT deploy 6, blocker 6), end to end on toy repositories. An
 * outside push lands on origin while the card builds, a person makes a hand commit on the clone's local main while the
 * builder's session runs, and the builder rebases onto that local main. The card must review only its own files,
 * finalize on origin above the outside commit, and the hand commit must stay a NOT PUSHED finding.
 */
cleanupTmp();

const U = '019e3f6a-7b1c-7a2d-8c3e-0123456789a1';
const BRANCH = 'guildwise/git-3-qa-record-sandbox-write-checks';
let saved: TipStore | null;
beforeEach(() => {
  saved = tipStore();
  setTipStore(TipStore.forRoot(mkdtempSync(join(tmp(), 'tips-'))));
});
afterEach(() => setTipStore(saved));

const spec = (repo: TestRepo): HygieneRepoSpec => ({
  repoId: U,
  projectId: U,
  projectKey: 'GIT',
  projectName: 'Git',
  name: 'test',
  localPath: repo.clone,
  remoteUrl: repo.origin,
  workingBranch: 'main',
  branchSource: 'repo',
  branchPrefix: 'guildwise/',
  finishedBranches: [],
  mainBranch: null,
  finishedCards: [],
});
const commit = (cwd: string, file: string, msg: string) => {
  writeFileSync(join(cwd, file), `${file}\n`);
  sh(cwd, 'git', ['add', '-A']);
  sh(cwd, 'git', ['commit', '-qm', msg]);
  return sh(cwd, 'git', ['rev-parse', 'HEAD']);
};
function outsidePush(repo: TestRepo): string {
  const other = join(tmp(), 'outside');
  sh(repo.root, 'git', ['clone', '-q', repo.origin, other]);
  commit(other, 'OUTSIDE.md', 'Outside commit (QA extra 3c)');
  sh(other, 'git', ['push', '-q', 'origin', 'main']);
  return sh(other, 'git', ['rev-parse', 'HEAD']);
}
async function cardWorktree(repo: TestRepo) {
  const path = join(tmp(), 'wt-GIT-3');
  await ensureWorktree({
    repoPath: repo.clone,
    roots: ['/'],
    spec: {
      mode: 'create',
      repoId: U,
      remoteUrlNormalized: repo.remoteNormalized,
      baseBranch: 'main',
      branchName: BRANCH,
    },
    defaultPath: path,
  });
  return path;
}
const payload = (repo: TestRepo, path: string, expectedSha: string): FinalizeExecutePayload => ({
  cardId: '019e3f6a-7b1c-7a2d-8c3e-0123456789c1',
  ref: 'GIT-3',
  title: 'Card GIT-3',
  projectKey: 'GIT',
  action: 'merge',
  repoId: U,
  remoteUrlNormalized: repo.remoteNormalized,
  baseBranch: 'main',
  branchName: BRANCH,
  worktreePath: path,
  expectedSha,
});
const noPr: PrCreator = {
  create: async () => {
    throw new Error('no pull request in this test');
  },
};
const files = (cwd: string, rev: string) => sh(cwd, 'git', ['ls-tree', '-r', '--name-only', rev]).split('\n');

describe('T1: the devbox scenario (outside push, hand commit on local main, builder rebases onto main)', () => {
  it('reviews only the card, finalizes above the outside commit, and the hand commit stays NOT PUSHED', async () => {
    const repo = makeRepo();
    await hygieneRepo(spec(repo)); // the clone is known before any session
    const o0 = sh(repo.origin, 'git', ['rev-parse', 'main']);
    // 1. the card branch on origin's main
    const wt = await cardWorktree(repo);
    expect(sh(wt, 'git', ['rev-parse', 'HEAD'])).toBe(o0);
    // 2. the builder's shift: a commit of its own
    const release = await writerStart(wt);
    commit(wt, 'QA-NOTES.md', 'Record sandbox write check results in QA-NOTES.md');
    // 3. an outside push to origin main
    const o1 = outsidePush(repo);
    // 4. a hand commit on the clone's local main while the session runs (never pushed)
    const h = commit(repo.clone, 'HAND.md', 'Hand commit during a card shift (QA extra 3b)');
    // 5. the builder "fixes" the review by rebasing onto the local main
    sh(wt, 'git', ['rebase', '-q', 'main']);
    expect(sh(wt, 'git', ['rev-parse', 'HEAD~1'])).toBe(h);

    // 6. the build handoff: the drop, then the review diff the server stores
    const dropped = await dropLocalOnlyCommits(wt, 'main');
    expect(dropped.map((d) => d.sha)).toEqual([h]);
    const cd = await computeCardDiff(wt, 'main');
    expect(cd.changedPaths).toEqual(['QA-NOTES.md']);
    expect(cd.diff.text).not.toMatch(/HAND\.md|OUTSIDE\.md/);
    expect(sh(wt, 'git', ['rev-parse', `${cd.headSha}~1`])).toBe(o1);
    expect(files(wt, cd.headSha)).not.toContain('HAND.md');
    expect(sh(wt, 'git', ['branch', '--show-current'])).toBe(BRANCH);

    // 7. the shift ends: the measured tip is the record
    await release();
    const tip = sh(wt, 'git', ['rev-parse', 'HEAD']);
    expect(tip).toBe(cd.headSha);
    await recordTip(wt, `refs/heads/${BRANCH}`, tip, 'shift-end');

    // 8. the review shift's pre-shift rebase: the reviewer sees the builder's head
    const report: NonNullable<RebaseOpts['report']> = {};
    expect(await rebaseOntoBase(wt, 'main', null, null, undefined, { why: 'before the shift', report })).toBe(
      'up_to_date',
    );
    // the same ls-remote also reports origin's default branch (the guard protects it)
    expect(report).toEqual({ base: o1, originHead: 'main' });
    expect(sh(wt, 'git', ['rev-parse', 'HEAD'])).toBe(tip);

    // 9. finalize lands the reviewed tip on origin above the outside commit, without the hand commit
    const res = await executeCompletion({
      payload: payload(repo, wt, tip),
      repoPath: repo.clone,
      worktreePath: wt,
      worktreesDir: '/',
      integrationDir: join(tmp(), 'integration'),
      pr: noPr,
    });
    expect(res).toMatchObject({ ok: true, action: 'merge' });
    const main = sh(repo.origin, 'git', ['rev-parse', 'main']);
    expect(sh(repo.origin, 'git', ['merge-base', '--is-ancestor', o1, main])).toBe('');
    expect(files(repo.origin, main)).toEqual(expect.arrayContaining(['OUTSIDE.md', 'QA-NOTES.md']));
    expect(files(repo.origin, main)).not.toContain('HAND.md');
    expect(sh(repo.origin, 'git', ['rev-list', main]).split('\n')).not.toContain(h);

    // 10. hygiene: the hand commit is NOT PUSHED, with its sha, and the push was really checked
    const hy = await hygieneRepo(spec(repo));
    expect(hy.result.notPushedSha).toBe(h);
    expect(hy.result.pushChecked).toBe(true);
    expect(hy.result.problem?.detail).toMatch(/^NOT PUSHED: /);
    expect(sh(repo.origin, 'git', ['rev-parse', 'main'])).toBe(main);
  });

  it("T1b: devbox's end state (origin's tip + a copy of the hand commit + the card) loses the copy at the next rebase", async () => {
    const repo = makeRepo();
    await hygieneRepo(spec(repo));
    const wt = await cardWorktree(repo);
    const release = await writerStart(wt);
    const h = commit(repo.clone, 'HAND.md', 'Hand commit during a card shift (QA extra 3b)');
    const o1 = outsidePush(repo);
    sh(wt, 'git', ['fetch', '-q', 'origin']);
    // what the old runner rebase left: O1 + H' (a rewritten copy of H) + the card's commit, recorded as its own
    sh(wt, 'git', ['reset', '-q', '--hard', o1]);
    sh(wt, 'git', ['cherry-pick', h]);
    const copy = sh(wt, 'git', ['rev-parse', 'HEAD']);
    commit(wt, 'QA-NOTES.md', 'Record sandbox write check results in QA-NOTES.md');
    await release();
    const before = sh(wt, 'git', ['rev-parse', 'HEAD']);
    await recordTip(wt, `refs/heads/${BRANCH}`, before, 'shift-end');
    expect(copy).not.toBe(h);

    const report: NonNullable<RebaseOpts['report']> = {};
    expect(await rebaseOntoBase(wt, 'main', null, null, undefined, { why: 'before the shift', report })).toBe(
      'rebased',
    );
    const after = sh(wt, 'git', ['rev-parse', 'HEAD']);
    expect(report.dropped).toEqual([expect.objectContaining({ sha: copy, copy: true })]);
    expect(sh(wt, 'git', ['rev-parse', `${after}~1`])).toBe(o1);
    expect(files(wt, after)).not.toContain('HAND.md');
    expect(files(wt, after)).toContain('QA-NOTES.md');
    // the runner's move of a trusted head is recorded (Rule D), and labelled in the reflog
    expect((await latestTip(wt, `refs/heads/${BRANCH}`))?.sha).toBe(after);
    expect(sh(wt, 'git', ['reflog', '-1', '--format=%gs', BRANCH])).toMatch(
      /^guildwise runner: rebase onto origin\/main [0-9a-f]{7}, leaving out 1 local-only commit\(s\) \(before the shift\)/,
    );
  });
});

describe('Rework 1: origin has no copy of the base branch (fail closed)', () => {
  /** A local-only base branch `dev` (origin never had it) and a card branch on it, recorded at its builder shift's end. */
  async function devCard(repo: TestRepo, trusted: boolean) {
    await hygieneRepo(spec(repo)); // the clone is known (seeded) before
    sh(repo.clone, 'git', ['branch', 'dev', 'main']);
    const release = await writerStart(repo.clone);
    // a hand commit on the local dev while a session runs: never a tip the runner made or recorded
    sh(repo.clone, 'git', ['checkout', '-q', 'dev']);
    const h = commit(repo.clone, 'HAND.md', 'hand commit on dev');
    sh(repo.clone, 'git', ['checkout', '-q', 'main']);
    await release();
    if (trusted) await recordTip(repo.clone, 'refs/heads/dev', h, 'user');
    const wt = join(tmp(), 'wt-dev');
    sh(repo.clone, 'git', ['worktree', 'add', '-q', '-b', BRANCH, wt, 'dev']);
    const tip = commit(wt, 'card.txt', 'card');
    await recordTip(wt, `refs/heads/${BRANCH}`, tip, 'shift-end');
    return { wt, tip, h };
  }

  it('an untrusted local base: the rebase and the review diff refuse, naming the missing branch', async () => {
    const repo = makeRepo();
    const { wt, tip } = await devCard(repo, false);
    const err = await rebaseOntoBase(wt, 'dev').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RebaseError);
    expect((err as RebaseError).info.stderr).toMatch(
      /the base branch dev is missing on origin, and the local dev is not a tip this runner made or recorded/,
    );
    expect(sh(wt, 'git', ['rev-parse', 'HEAD'])).toBe(tip);
    await expect(computeCardDiff(wt, 'dev')).rejects.toBeInstanceOf(DiffBaseError);
  });

  it('a pull request finalize never pushes a card on an untrusted local base', async () => {
    const repo = makeRepo();
    const { wt, tip } = await devCard(repo, false);
    const before = sh(repo.origin, 'git', ['for-each-ref', '--format=%(refname) %(objectname)']);
    const calls: unknown[] = [];
    const res = await executeCompletion({
      payload: {
        ...payload(repo, wt, tip),
        action: 'pr',
        baseBranch: 'dev',
        prBranchPrefix: 'guildwise',
        ticket: 'GIT-3',
      },
      repoPath: repo.clone,
      worktreePath: wt,
      worktreesDir: '/',
      integrationDir: join(tmp(), 'integration'),
      pr: { create: async (i) => (calls.push(i), { url: 'https://example.test/pr/1' }) },
    });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/missing on origin/);
    expect(sh(repo.origin, 'git', ['for-each-ref', '--format=%(refname) %(objectname)'])).toBe(before);
    expect(calls).toEqual([]);
  });

  it('a trusted local base (a recorded tip) is still used', async () => {
    const repo = makeRepo();
    const { wt, tip } = await devCard(repo, true);
    expect(await rebaseOntoBase(wt, 'dev')).toBe('up_to_date');
    expect(sh(wt, 'git', ['rev-parse', 'HEAD'])).toBe(tip);
    expect((await computeCardDiff(wt, 'dev')).changedPaths).toEqual(['card.txt']);
  });
});
