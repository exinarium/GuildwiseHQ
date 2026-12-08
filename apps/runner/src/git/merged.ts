import { basename } from 'node:path';
import { type BranchCheckMergedPayload, type BranchCheckMergedResult, isSafeGitRef } from '@aom/shared';
import { git, hasRemote, originAuth, type RemoteAuth, revParse } from './git.ts';
import {
  fetchOrigin,
  hasCommitIn,
  ingest,
  isAncestorIn,
  originRefsIn,
  pushDeleteFrom,
  withMergeRepo,
} from './merge-repo.ts';

/** Is `a` an ancestor of (or the same commit as) `b`? Pure git; deletes nothing. */
export async function isAncestor(repoPath: string, a: string, b: string): Promise<boolean> {
  return (await git(repoPath, ['merge-base', '--is-ancestor', a, b])).exitCode === 0;
}

/**
 * `branch.check_merged` (docs/design/phases.md A2 and the worktree/branch cleanup addendum): is the card branch's head
 * an ancestor of the working branch? Pure git, no GitHub. A branch that is merged is deleted, locally and (for
 * `push_branch`, which pushed it) on the remote; an unmerged one is left alone. Idempotent.
 */
export async function checkBranchMerged(input: {
  repoPath: string;
  payload: BranchCheckMergedPayload;
  /** The host's credentials for origin (the project's app when it posts as one); absent: git's own. */
  auth?: RemoteAuth;
}): Promise<BranchCheckMergedResult> {
  const { repoPath, payload: p } = input;
  const result = (
    merged: boolean,
    extra: Partial<BranchCheckMergedResult> = {},
  ): BranchCheckMergedResult => ({
    merged,
    branchDeleted: false,
    remoteBranchDeleted: false,
    ...extra,
  });
  for (const ref of [p.branchName, p.workingBranch])
    if (!isSafeGitRef(ref))
      return result(false, { reason: `refusing unsafe branch name ${JSON.stringify(ref)}` });
  const remote = await hasRemote(repoPath);
  // null: the credentials could not be had (an app that cannot mint); nothing goes to the remote then.
  const a = remote ? await originAuth(repoPath, input.auth) : null;
  if (a) {
    // Best effort: the working branch is the one that matters; the card branch may only exist locally or be gone.
    await git(repoPath, [...a.args, 'fetch', '--prune', '--', 'origin', p.workingBranch], { env: a.env });
    await git(repoPath, [...a.args, 'fetch', '--', 'origin', p.branchName], { env: a.env });
  }
  if (remote && !a)
    return result(false, {
      reason: `the working branch ${p.workingBranch} could not be confirmed: origin of ${basename(repoPath)} cannot be read without credentials`,
    });
  const hasLocal = !!(await revParse(repoPath, `refs/heads/${p.branchName}`));
  const localHead = hasLocal ? await revParse(repoPath, `refs/heads/${p.branchName}`) : null;
  const localTarget = remote ? null : await revParse(repoPath, `refs/heads/${p.workingBranch}`);
  if (!remote && !localTarget)
    return result(false, { reason: `the working branch ${p.workingBranch} was not found` });

  // D1: the decision reads the runner's private repository, never objects of the shared clone it did not hash: both
  // commits come in by upload-pack (a forged one fails the transfer), origin's working branch is fetched into it.
  // GWP-108: origin's tips come from one ls-remote (both branches), never from the clone's `refs/remotes/origin/*`.
  return withMergeRepo(repoPath, async (mr) => {
    let targetSha = localTarget as string;
    let originHead: string | null = null;
    if (a) {
      await fetchOrigin(mr, [p.workingBranch], a);
      let refs: Awaited<ReturnType<typeof originRefsIn>>;
      try {
        refs = await originRefsIn(mr, [p.workingBranch, p.branchName], a);
      } catch (err) {
        return result(false, { reason: err instanceof Error ? err.message : String(err) });
      }
      const tip = refs.tips.get(p.workingBranch) ?? null;
      if (!tip || !(await hasCommitIn(mr, tip)))
        return result(false, { reason: `the working branch ${p.workingBranch} was not found` });
      targetSha = tip;
      originHead = refs.tips.get(p.branchName) ?? null;
    }
    const headSha = localHead ?? originHead;
    if (!headSha)
      return result(false, { reason: `the branch ${p.branchName} was not found, locally or on the remote` });
    const hasRemoteRef = originHead !== null;
    for (const [what, sha] of [
      [p.workingBranch, targetSha],
      [p.branchName, headSha],
    ] as const) {
      const got = await ingest(mr, sha, { what });
      if (!got.ok) return result(false, { reason: `${what} could not be checked: ${got.reason}` });
    }
    if (!(await isAncestorIn(mr, headSha, targetSha)))
      return result(false, { reason: `${p.branchName} is not merged into ${p.workingBranch} yet` });

    let branchDeleted = false;
    let remoteBranchDeleted = false;
    if (hasLocal) {
      // Never delete the branch the main checkout is on.
      const current = (await git(repoPath, ['symbolic-ref', '--quiet', '--short', 'HEAD'])).stdout.trim();
      if (current !== p.branchName)
        branchDeleted = (await git(repoPath, ['branch', '-D', '--', p.branchName])).exitCode === 0;
    }
    if (a && hasRemoteRef && p.action === 'push_branch') {
      remoteBranchDeleted = (await pushDeleteFrom(mr, p.branchName, a)).exitCode === 0;
      // the push left from the private repository: the clone's remote-tracking ref goes the way a push from it would
      if (remoteBranchDeleted) {
        const tracking = `refs/remotes/origin/${p.branchName}`;
        const was = await revParse(repoPath, tracking);
        if (was) await git(repoPath, ['update-ref', '-d', tracking, was]);
      }
    }
    return result(true, { branchDeleted, remoteBranchDeleted });
  });
}
