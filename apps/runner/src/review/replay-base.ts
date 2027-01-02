import { isSafeGitRef } from '@aom/shared';
import { git } from '../git/git.ts';
import {
  fetchOrigin,
  gitIn,
  hasCommitIn,
  isAncestorIn,
  revParseIn,
  withMergeRepo,
} from '../git/merge-repo.ts';
import type { GitAuth } from '../git/worktrees.ts';

/**
 * The diff base of an already merged pull request (20-PR replay): the merge base of the base branch tip at merge time
 * (the first parent of the merge commit) and the pull request head. That holds for merge, squash and rebase merges.
 * D1: read in the runner's private merge repository, whose objects come from origin only (hashed on arrival), so a
 * forged object in the shared clone cannot move the base. Uses the clone's own login; never writes a ref in the clone.
 */
export async function resolveReplayBase(input: {
  repoPath: string;
  baseRef: string;
  prNumber: number;
  headSha: string;
  mergeCommitSha: string;
  auth?: GitAuth;
}): Promise<{ headSha: string; baseSha: string }> {
  const { repoPath } = input;
  return withMergeRepo(repoPath, async (mr) => {
    const url = (await git(repoPath, ['remote', 'get-url', 'origin'])).stdout.trim();
    const a = url && input.auth ? await input.auth(url) : { args: [], env: {} };
    if (url) {
      await fetchOrigin(mr, [input.baseRef], a);
      await fetchOrigin(mr, [`refs/pull/${input.prNumber}/head`], a);
    }
    if (!(await hasCommitIn(mr, input.mergeCommitSha)))
      throw new Error('the merge commit of the pull request is not in this clone');
    const parent = await revParseIn(mr, `${input.mergeCommitSha}^1`);
    if (!parent) throw new Error('the merge commit has no parent');
    const mb = await gitIn(mr, ['merge-base', parent, input.headSha]);
    if (mb.exitCode !== 0) throw new Error(`git merge-base failed: ${(mb.stderr || mb.stdout).trim()}`);
    const base = mb.stdout.trim();
    if (!/^[0-9a-f]{40}$/.test(base)) throw new Error('no common base for the pull request');
    return { headSha: input.headSha, baseSha: base };
  });
}

/** The head of a commit range is no longer on its branch (a force push): nothing to review. */
export class RangeHeadGoneError extends Error {}

/**
 * The commits of a commit range on a branch (a merge, or a range a step or schedule asked for): the branch is fetched
 * from origin into the private merge repository, the head must be reachable from its tip, and a null base is the
 * head's first parent. Uses the clone's own login; never writes a ref in the clone.
 */
export async function resolveRangeHeads(input: {
  repoPath: string;
  branch: string;
  baseSha: string | null;
  headSha: string;
  auth?: GitAuth;
}): Promise<{ headSha: string; baseSha: string }> {
  const { repoPath } = input;
  if (!isSafeGitRef(input.branch)) throw new Error(`refusing unsafe branch ${input.branch}`);
  return withMergeRepo(repoPath, async (mr) => {
    const url = (await git(repoPath, ['remote', 'get-url', 'origin'])).stdout.trim();
    const a = url && input.auth ? await input.auth(url) : { args: [], env: {} };
    if (url) {
      const f = await fetchOrigin(mr, [`refs/heads/${input.branch}`], a);
      if (f.exitCode !== 0)
        throw new Error(`fetching ${input.branch} failed: ${f.stderr.trim().slice(0, 300)}`);
    }
    const tip = url ? await revParseIn(mr, 'FETCH_HEAD') : await revParseIn(mr, input.branch);
    if (!(await hasCommitIn(mr, input.headSha)) || !tip || !(await isAncestorIn(mr, input.headSha, tip)))
      throw new RangeHeadGoneError('the head of the range is no longer on the branch');
    const base = input.baseSha ?? (await revParseIn(mr, `${input.headSha}^1`));
    if (!base) throw new Error('the head of the range has no parent');
    if (!(await hasCommitIn(mr, base))) throw new Error('the base of the range is not in this clone');
    return { headSha: input.headSha, baseSha: base };
  });
}
