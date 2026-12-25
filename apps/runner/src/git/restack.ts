import type { CardRestackPayload, CardRestackResult, CommitAs } from '@aom/shared';
import { isSafeGitRef } from '@aom/shared';
import { git, type RemoteAuth, revParse } from './git.ts';
import type { BoundPostAs } from './identity.ts';
import { isAncestor } from './merged.ts';
import { latestTip } from './pushable-tips.ts';
import { RebaseConflictError, RebaseError, type RebaseOpts, rebaseOntoBase } from './rebase.ts';

export interface RestackInput {
  /** The card's worktree (on the card branch). */
  worktree: string;
  /** The shared clone the worktree belongs to (where the runner records branch tips). */
  repoPath: string;
  payload: Pick<CardRestackPayload, 'ref' | 'branchName' | 'workingBranch' | 'from' | 'onto' | 'signOff'>;
  commitAs?: CommitAs | null;
  postAs?: BoundPostAs | null;
  auth?: RemoteAuth;
  /** `card.rebuild`: the branch must end without `from`; a branch with merges is rebased with them, never merged. */
  noMerge?: boolean;
}

const treeOf = async (worktree: string, sha: string): Promise<string | null> => {
  const r = await git(worktree, ['rev-parse', '--verify', '--quiet', `${sha}^{tree}`]);
  return r.exitCode === 0 ? r.stdout.trim() : null;
};

/**
 * Build ahead (`card.restack`): brings a card built on another card's branch up to date. Onto the base card's new head
 * (still built on it), trusted only when it is a commit this runner recorded for that card's branch (its latest record
 * or an ancestor of it); or onto origin's tip of the working branch once the base card landed. Only the card's own
 * commits (after `from`, the base it was built on) are replayed, through the runner's private repository; the card
 * branch moves by compare-and-swap. The base card's branch is only read, never written. A conflict leaves the card
 * branch where it was and is answered `conflict` with the files.
 */
export async function restackCard(input: RestackInput): Promise<CardRestackResult> {
  const { worktree, repoPath, payload: p } = input;
  const error = (message: string): CardRestackResult => ({ ok: false, error: message });
  const head = await revParse(worktree, 'HEAD');
  if (!head) return error(`the worktree of ${p.ref} has no commit`);
  const branch = (await git(worktree, ['symbolic-ref', '--quiet', '--short', 'HEAD'])).stdout.trim();
  if (branch !== p.branchName)
    return error(`the worktree of ${p.ref} is on ${branch || 'a detached HEAD'}, not on ${p.branchName}`);
  if (!(await isAncestor(worktree, p.from, head)))
    return error(
      `the card branch ${p.branchName} does not contain its base ${p.from.slice(0, 12)}: it is not updated`,
    );
  let ontoSha: string | undefined;
  let baseBranch = p.workingBranch;
  if (p.onto.kind === 'card') {
    if (!isSafeGitRef(p.onto.branch)) return error(`refusing unsafe branch ${JSON.stringify(p.onto.branch)}`);
    const tip = await latestTip(repoPath, `refs/heads/${p.onto.branch}`);
    if (!tip || !(await isAncestor(repoPath, p.onto.sha, tip.sha)))
      return error(
        `the branch of ${p.onto.ref} is not at a commit this runner recorded that contains ${p.onto.sha.slice(0, 12)}`,
      );
    ontoSha = p.onto.sha;
    baseBranch = p.onto.branch;
  } else if (!isSafeGitRef(p.workingBranch)) {
    return error(`refusing unsafe branch ${JSON.stringify(p.workingBranch)}`);
  }
  const report: NonNullable<RebaseOpts['report']> = {};
  const why =
    p.onto.kind === 'card'
      ? `update onto ${p.onto.ref} ${p.onto.sha.slice(0, 12)}`
      : `move onto ${p.workingBranch} after the base card landed`;
  let outcome: 'up_to_date' | 'rebased' | 'merged';
  try {
    outcome = await rebaseOntoBase(worktree, baseBranch, input.commitAs, input.postAs, input.auth, {
      why,
      report,
      signOff: p.signOff,
      restack: { from: p.from, ...(ontoSha ? { ontoSha } : {}), ...(input.noMerge ? { noMerge: true } : {}) },
    });
  } catch (err) {
    if (err instanceof RebaseConflictError)
      return { ok: false, conflict: true, conflictedFiles: err.conflictedFiles };
    if (err instanceof RebaseError) return { ok: false, error: err.message, rebaseError: err.info };
    return error(err instanceof Error ? err.message : String(err));
  }
  const headTo = (await revParse(worktree, 'HEAD')) ?? head;
  const onto = ontoSha ?? report.base ?? (await revParse(worktree, p.workingBranch)) ?? '';
  const [before, after] = await Promise.all([treeOf(worktree, head), treeOf(worktree, headTo)]);
  return {
    ok: true,
    outcome,
    headFrom: head,
    headTo,
    onto,
    treeSame: before !== null && before === after,
  };
}
