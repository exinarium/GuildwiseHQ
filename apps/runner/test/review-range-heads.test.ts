import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { setMergeRepoRoot } from '../src/git/merge-repo.ts';
import { RangeHeadGoneError, resolveRangeHeads } from '../src/review/replay-base.ts';
import { cleanupTmp, makeRepo, sh, tmp } from './helpers.ts';

/** A commit range review: the branch is fetched, the head must be on it, a null base is the head's first parent. */

cleanupTmp();

function commitFile(dir: string, file: string, text: string, msg: string): string {
  writeFileSync(join(dir, file), text);
  sh(dir, 'git', ['add', '-A']);
  sh(dir, 'git', ['commit', '-m', msg]);
  return sh(dir, 'git', ['rev-parse', 'HEAD']).trim();
}

describe('resolveRangeHeads', () => {
  it('a head on the branch with a null base is reviewed against its first parent; a given base is kept', async () => {
    setMergeRepoRoot(mkdtempSync(join(tmp(), 'mroot-')));
    const repo = makeRepo();
    const first = sh(repo.clone, 'git', ['rev-parse', 'HEAD']).trim();
    const second = commitFile(repo.clone, 'a.txt', 'a\n', 'second');
    const third = commitFile(repo.clone, 'b.txt', 'b\n', 'third');
    sh(repo.clone, 'git', ['push', 'origin', 'main']);

    expect(
      await resolveRangeHeads({ repoPath: repo.clone, branch: 'main', baseSha: null, headSha: third }),
    ).toEqual({ headSha: third, baseSha: second });
    expect(
      await resolveRangeHeads({ repoPath: repo.clone, branch: 'main', baseSha: first, headSha: second }),
    ).toEqual({ headSha: second, baseSha: first });
  });

  it('a head that is no longer on the branch (a force push) is refused', async () => {
    setMergeRepoRoot(mkdtempSync(join(tmp(), 'mroot-')));
    const repo = makeRepo();
    const gone = commitFile(repo.clone, 'a.txt', 'a\n', 'pushed then replaced');
    sh(repo.clone, 'git', ['push', 'origin', 'main']);
    sh(repo.clone, 'git', ['reset', '--hard', 'HEAD^']);
    commitFile(repo.clone, 'c.txt', 'c\n', 'replacement');
    sh(repo.clone, 'git', ['push', '--force', 'origin', 'main']);

    await expect(
      resolveRangeHeads({ repoPath: repo.clone, branch: 'main', baseSha: null, headSha: gone }),
    ).rejects.toBeInstanceOf(RangeHeadGoneError);
  });

  it('an unsafe branch name is refused before any git call', async () => {
    const repo = makeRepo();
    await expect(
      resolveRangeHeads({
        repoPath: repo.clone,
        branch: '--upload-pack=x',
        baseSha: null,
        headSha: 'a'.repeat(40),
      }),
    ).rejects.toThrow(/unsafe branch/);
  });
});
