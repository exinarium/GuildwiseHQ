import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { recordTip, setTipStore, TipStore, tipStore } from '../src/git/pushable-tips.ts';
import {
  VerdictHeadMovedError,
  VerdictHeadUnknownError,
  verdictHead,
  verdictMovedText,
} from '../src/git/verdict-head.ts';
import { cleanupTmp, makeRepo, sh, type TestRepo, tmp } from './helpers.ts';

/**
 * A verdict is bound to the runner's record of the card branch tip (the branch is only in the runner's clone while the
 * card runs), never to the worktree HEAD. "Push A" of a remote-tracking design maps to "the runner records A".
 */
cleanupTmp();

const BRANCH = 'aom/toy-1-verdict';
const REF = `refs/heads/${BRANCH}`;

const commit = (cwd: string, files: Record<string, string>, msg: string): string => {
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(cwd, rel, '..'), { recursive: true });
    writeFileSync(join(cwd, rel), text);
  }
  sh(cwd, 'git', ['add', '-A']);
  sh(cwd, 'git', ['commit', '-qm', msg]);
  return sh(cwd, 'git', ['rev-parse', 'HEAD']);
};

/** A card worktree of the clone on `BRANCH`, with commit A on it. */
function card(): { repo: TestRepo; wt: string; a: string } {
  const repo = makeRepo();
  const wt = join(tmp(), 'wt');
  sh(repo.clone, 'git', ['worktree', 'add', '-q', '-b', BRANCH, wt, 'main']);
  const a = commit(wt, { 'src/a.ts': 'a\n' }, 'A');
  return { repo, wt, a };
}

const caught = async (p: Promise<unknown>): Promise<unknown> =>
  p.then(
    () => null,
    (e: unknown) => e,
  );

describe('verdictHead: the recorded card branch tip', () => {
  const saved = tipStore();
  afterEach(() => setTipStore(saved));

  it('T1: the verdict head is the recorded tip A', async () => {
    const { wt, a } = card();
    await recordTip(wt, REF, a, 'shift-end');
    expect(await verdictHead({ repoPath: wt, branch: BRANCH, verdictSha: a })).toBe(a);
  });

  it('T2: a local commit in the worktree that the runner did not record never becomes the head', async () => {
    const { wt, a } = card();
    await recordTip(wt, REF, a, 'shift-end');
    const c = commit(wt, { 'src/local.ts': 'local\n' }, 'unrecorded');
    expect(sh(wt, 'git', ['rev-parse', 'HEAD'])).toBe(c);
    expect(sh(wt, 'git', ['rev-parse', REF])).toBe(c);
    expect(await verdictHead({ repoPath: wt, branch: BRANCH, verdictSha: a })).toBe(a);
    // nor is a verdict on the worktree's commit accepted: the record is still A
    const err = await caught(verdictHead({ repoPath: wt, branch: BRANCH, verdictSha: c }));
    expect(err).toBeInstanceOf(VerdictHeadMovedError);
    expect((err as VerdictHeadMovedError).tipSha).toBe(a);
  });

  it('T3: the branch moved from A to B after the verdict on A: VerdictHeadMovedError, never bound to B', async () => {
    const { wt, a } = card();
    await recordTip(wt, REF, a, 'shift-end');
    const b = commit(wt, { 'src/b.ts': 'b\n' }, 'B');
    await recordTip(wt, REF, b, 'rebased');
    // the worktree is back at A (the agent's view): the record still says B
    sh(wt, 'git', ['checkout', '-q', '--detach', a]);
    const err = await caught(verdictHead({ repoPath: wt, branch: BRANCH, verdictSha: a }));
    expect(err).toBeInstanceOf(VerdictHeadMovedError);
    const moved = err as VerdictHeadMovedError;
    expect(moved.verdictSha).toBe(a);
    expect(moved.tipSha).toBe(b);
    expect(moved.message).toContain(a.slice(0, 10));
    expect(moved.message).toContain(b.slice(0, 10));
    const text = verdictMovedText(moved, 'reviewer');
    expect(text).toContain('no verdict was sent');
    expect(text).toContain('src/b.ts');
  });

  it('T4: no record, no store, or a recorded commit the clone lacks: VerdictHeadUnknownError (no guess)', async () => {
    const { wt, a } = card();
    // no record of this branch at all
    expect(await caught(verdictHead({ repoPath: wt, branch: BRANCH, verdictSha: a }))).toBeInstanceOf(
      VerdictHeadUnknownError,
    );
    // no store
    await recordTip(wt, REF, a, 'shift-end');
    setTipStore(null);
    expect(await caught(verdictHead({ repoPath: wt, branch: BRANCH, verdictSha: a }))).toBeInstanceOf(
      VerdictHeadUnknownError,
    );
    setTipStore(saved);
    // an unreadable store (the marker says it existed, the file is damaged)
    const root = tmp('tips-broken-');
    const broken = TipStore.forRoot(root);
    broken.markSeeded();
    writeFileSync(broken.file, 'not json');
    setTipStore(broken);
    expect(await caught(verdictHead({ repoPath: wt, branch: BRANCH, verdictSha: a }))).toBeInstanceOf(
      VerdictHeadUnknownError,
    );
    setTipStore(saved);
    // a record of a commit that is not in this clone
    const ghost = 'f'.repeat(40);
    await recordTip(wt, REF, ghost, 'shift-end');
    const err = await caught(verdictHead({ repoPath: wt, branch: BRANCH, verdictSha: ghost }));
    expect(err).toBeInstanceOf(VerdictHeadUnknownError);
    expect((err as Error).message).toContain('not in this clone');
  });

  it('T5: the moved error lists exactly the paths changed between the verdict commit and the tip', async () => {
    const { wt, a } = card();
    await recordTip(wt, REF, a, 'shift-end');
    commit(wt, { 'src/a.ts': 'a changed\n' }, 'B1');
    const b = commit(wt, { 'e2e/x.spec.ts': 'spec\n' }, 'B2');
    await recordTip(wt, REF, b, 'conflict-ff');
    sh(wt, 'git', ['checkout', '-q', '--detach', a]);
    const err = await caught(verdictHead({ repoPath: wt, branch: BRANCH, verdictSha: a }));
    expect(err).toBeInstanceOf(VerdictHeadMovedError);
    expect([...(err as VerdictHeadMovedError).paths].sort()).toEqual(['e2e/x.spec.ts', 'src/a.ts']);
    expect((err as VerdictHeadMovedError).diffError).toBeUndefined();
  });

  it('a "verdict" record is kept like any other runner record', async () => {
    const { wt, a } = card();
    await recordTip(wt, REF, a, 'verdict');
    expect(await verdictHead({ repoPath: wt, branch: BRANCH, verdictSha: a })).toBe(a);
  });
});
