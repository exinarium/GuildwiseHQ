import { type CommitAs, isSafeGitRef } from '@aom/shared';
import { withWorktreeHeld } from '../adapters/sandbox-placeholders.ts';
import { git, hasRemote, moveBranchAt, originAuth } from './git.ts';
import {
  AppIdentityError,
  type BoundPostAs,
  commitEnv,
  NoCommitIdentityError,
  requireCommitIdentity,
} from './identity.ts';
import { localOnlyCommits, localOnlyRefusal } from './local-only.ts';
import {
  bringBack,
  cloneRootOf,
  commitMerge,
  fetchOrigin,
  gitIn,
  hasCommitIn,
  ingest,
  isAncestorIn,
  mergeTrees,
  originRefsIn,
  withMergeRepo,
} from './merge-repo.ts';
import { knowClone, latestTip, recordTip } from './pushable-tips.ts';
import { dirtyTreeText, rebaseInProgress } from './rebase.ts';
import { mergeInProgress } from './sync-main.ts';
import type { GitAuth } from './worktrees.ts';

/**
 * Bring the card branch up to date with origin's working branch before a build shift (`prepare.updateBranch`). The
 * runner merges origin's tip into the card branch in its private merge repository, outside the agent's box, so folders
 * that are read-only there do not matter. A branch that already contains the tip is left alone. A conflict touches
 * nothing in the card worktree: the files are returned and the branch stays where it was. A clean merge moves the branch
 * by compare-and-swap. Nothing here is done by an agent, and nothing here rejects the shift.
 */

export type BranchUpdateOutcome =
  | { result: 'up_to_date'; tip: string; originHead: string | null }
  | { result: 'merged'; from: string; to: string; tip: string; originHead: string | null }
  | { result: 'conflict'; from: string; tip: string; files: string[] }
  | { result: 'failed'; reason: string; from?: string; tip?: string };

export interface BranchUpdateOpts {
  /** The project's working branch (origin's tip of it is merged). */
  workingBranch: string;
  commitAs?: CommitAs | null;
  postAs?: BoundPostAs | null;
  auth?: GitAuth;
  /** "Sign off commits (DCO)" is on for the repository: the merge commit carries the identity's `Signed-off-by`. */
  signOff?: boolean;
}

/** Test seam: runs right before the card branch is moved to the merge (a writer's move of the branch, in a test). */
export const updateBranchSeams: { beforeMove: null | (() => Promise<void>) } = { beforeMove: null };

/** {@link mergeWorkingIntoCardUnheld}, with the worktree registered as the runner's own work. */
export function mergeWorkingIntoCard(worktree: string, opts: BranchUpdateOpts): Promise<BranchUpdateOutcome> {
  return withWorktreeHeld(worktree, 'update', () => mergeWorkingIntoCardUnheld(worktree, opts));
}

const untrackedSet = async (worktree: string): Promise<string[] | null> => {
  const r = await git(worktree, ['ls-files', '--others', '--exclude-standard', '-z']);
  return r.exitCode === 0 ? r.stdout.split('\0').filter(Boolean).sort() : null;
};

const short = (sha: string): string => sha.slice(0, 7);

async function mergeWorkingIntoCardUnheld(
  worktree: string,
  opts: BranchUpdateOpts,
): Promise<BranchUpdateOutcome> {
  const working = opts.workingBranch;
  if (!isSafeGitRef(working))
    return { result: 'failed', reason: `the working branch name ${JSON.stringify(working)} is not safe` };
  if (!(await hasRemote(worktree))) return { result: 'failed', reason: 'the repository has no remote' };
  const branch = (await git(worktree, ['symbolic-ref', '--quiet', '--short', 'HEAD'])).stdout.trim();
  if (!branch || !isSafeGitRef(branch))
    return { result: 'failed', reason: 'the card worktree is not on a branch' };
  const head = (await git(worktree, ['rev-parse', '--verify', '-q', 'HEAD'])).stdout.trim();
  if (!head) return { result: 'failed', reason: 'the card branch has no commit' };
  // Preconditions: nothing half done and no change to a tracked file, so the move below can never mix with other work.
  if (await rebaseInProgress(worktree))
    return { result: 'failed', reason: 'a rebase is in progress in the card worktree', from: head };
  if (await mergeInProgress(worktree))
    return { result: 'failed', reason: 'a merge is in progress in the card worktree', from: head };
  const dirty = await dirtyTreeText(worktree);
  if (dirty)
    return {
      result: 'failed',
      reason: 'the card worktree has uncommitted changes to tracked files',
      from: head,
    };
  const untrackedBefore = await untrackedSet(worktree);
  const clone = await cloneRootOf(worktree);
  if (!clone) return { result: 'failed', reason: 'the card worktree is not in a git clone', from: head };

  const a = await originAuth(worktree, opts.auth);
  // the clone's own `origin/<working>` stays current (agents look at it); what is merged comes from ls-remote below
  if (a) await git(worktree, [...a.args, 'fetch', '--', 'origin', working], { env: a.env });

  let outcome: BranchUpdateOutcome;
  try {
    outcome = await mergeInPrivate(clone, worktree, branch, head, working, a, opts);
  } catch (err) {
    if (err instanceof AppIdentityError || err instanceof NoCommitIdentityError)
      outcome = { result: 'failed', reason: err.message.slice(0, 400), from: head };
    else
      outcome = {
        result: 'failed',
        reason: (err instanceof Error ? err.message : String(err)).slice(0, 400),
        from: head,
      };
  }
  if (outcome.result === 'merged') return outcome;
  // Postcondition on every other exit: the branch and the worktree are exactly as before.
  const left = await restoreAsBefore(worktree, branch, head, untrackedBefore);
  if (left && outcome.result !== 'failed')
    return { result: 'failed', reason: `the worktree was not left as before: ${left}`, from: head };
  if (left && outcome.result === 'failed')
    return { ...outcome, reason: `${outcome.reason}; ${left}`.slice(0, 480) };
  return outcome;
}

async function mergeInPrivate(
  clone: string,
  worktree: string,
  branch: string,
  head: string,
  working: string,
  a: { args: string[]; env: Record<string, string> } | null,
  opts: BranchUpdateOpts,
): Promise<BranchUpdateOutcome> {
  return withMergeRepo(clone, async (mr): Promise<BranchUpdateOutcome> => {
    if (a) {
      const fetched = await fetchOrigin(mr, [working], a);
      if (fetched.exitCode !== 0)
        return {
          result: 'failed',
          reason: `origin's ${working} could not be fetched: ${(fetched.stderr || fetched.stdout).trim().slice(0, 300)}`,
          from: head,
        };
    }
    // gate-fixes-2 Rule B: origin's tip from ls-remote, as a sha (never refs/remotes, which an agent session can change);
    // the same ls-remote answers origin's default branch
    const refs = await originRefsIn(mr, [working], a ?? undefined);
    const tip = refs.tips.get(working) ?? null;
    if (!tip) return { result: 'failed', reason: `origin has no branch ${working}`, from: head };
    if (!(await hasCommitIn(mr, tip)))
      return {
        result: 'failed',
        reason: `origin's ${working} (${short(tip)}) is not here after the fetch`,
        from: head,
      };
    const originHead = refs.head?.branch ?? null;
    const got = await ingest(mr, head, { what: 'the card branch' });
    if (!got.ok)
      return {
        result: 'failed',
        reason: `the card branch could not be read: ${got.reason}`,
        from: head,
        tip,
      };
    if (await isAncestorIn(mr, tip, head)) return { result: 'up_to_date', tip, originHead };
    // gate-fixes-4 S4: commits of the card only on the clone's local working branch are never merged in as card content
    const localTips: Record<string, string> = {};
    const lb = (await git(worktree, ['rev-parse', '--verify', '-q', `refs/heads/${working}`])).stdout.trim();
    if (lb && (await ingest(mr, lb, { what: `the local ${working} branch` })).ok) localTips[working] = lb;
    const local = await localOnlyCommits(worktree, head, tip, [working], {
      localTips,
      run: (args) => gitIn(mr, args),
    });
    if (local.length)
      return { result: 'failed', reason: localOnlyRefusal(working, local).slice(0, 480), from: head, tip };
    const tm = await mergeTrees(mr, head, tip);
    // A conflict: nothing is brought into the card worktree (no merge there, no markers, no new files).
    if (tm.kind === 'conflict') return { result: 'conflict', from: head, tip, files: tm.files };
    if (tm.kind === 'error')
      return {
        result: 'failed',
        reason: `the merge could not be made: ${tm.message.slice(0, 300)}`,
        from: head,
        tip,
      };
    // Resolved before git runs: a selected app that cannot mint throws AppIdentityError and nothing is merged.
    const env = commitEnv(await requireCommitIdentity(worktree, opts.commitAs, opts.postAs));
    await knowClone(worktree);
    const trustedBefore = (await latestTip(worktree, `refs/heads/${branch}`))?.sha === head;
    const result = await commitMerge(mr, {
      tree: tm.tree,
      parents: [head, tip],
      message: `Merge ${working} into the card branch`,
      ...(opts.signOff ? { signOff: true } : {}),
      env,
    });
    const back = await bringBack(mr, result);
    if (back.exitCode !== 0)
      return {
        result: 'failed',
        reason: `the merge could not be brought back: ${(back.stderr || back.stdout).trim().slice(0, 300)}`,
        from: head,
        tip,
      };
    if (updateBranchSeams.beforeMove) await updateBranchSeams.beforeMove();
    const moved = await moveBranchAt(
      worktree,
      branch,
      head,
      `merge origin's ${working} ${short(tip)} into the card branch (before the build shift)`,
      () => git(worktree, ['merge', '--ff-only', result]),
    );
    if (!moved.ok)
      return { result: 'failed', reason: `the card branch was not moved: ${moved.reason}`, from: head, tip };
    if (trustedBefore) await recordTip(worktree, `refs/heads/${branch}`, moved.sha, 'merged');
    return { result: 'merged', from: head, to: moved.sha, tip, originHead };
  });
}

/**
 * After an update that did not move the branch: checks that HEAD is `head` on `branch`, nothing is in progress, no
 * tracked file changed and the untracked files are the ones of before. Files a failed checkout left (untracked now, not
 * before) are removed and tracked files restored (the tree was clean before, so nothing of the agent's is lost). Null
 * when all holds, else what does not.
 */
async function restoreAsBefore(
  worktree: string,
  branch: string,
  head: string,
  untrackedBefore: string[] | null,
): Promise<string | null> {
  const on = (await git(worktree, ['symbolic-ref', '--quiet', '--short', 'HEAD'])).stdout.trim();
  const at = (await git(worktree, ['rev-parse', '--verify', '-q', 'HEAD'])).stdout.trim();
  if (at !== head) return `HEAD is ${at.slice(0, 12) || 'gone'}, not ${head.slice(0, 12)}`;
  if (on !== branch) {
    const r = await git(worktree, ['symbolic-ref', 'HEAD', `refs/heads/${branch}`]);
    if (r.exitCode !== 0) return `the worktree is not on ${branch}`;
  }
  if (await mergeInProgress(worktree)) await git(worktree, ['merge', '--abort']);
  if (await mergeInProgress(worktree)) return 'a merge is still in progress';
  if (await rebaseInProgress(worktree)) return 'a rebase is in progress';
  if ((await git(worktree, ['status', '--porcelain', '--untracked-files=no'])).stdout.trim())
    await git(worktree, ['checkout', '--', '.']);
  const status = (await git(worktree, ['status', '--porcelain', '--untracked-files=no'])).stdout.trim();
  if (status) return `the worktree is not clean: ${status.split('\n').slice(0, 5).join(', ')}`;
  if (untrackedBefore) {
    const before = new Set(untrackedBefore);
    const extra = ((await untrackedSet(worktree)) ?? []).filter((p) => !before.has(p));
    if (extra.length) {
      await git(worktree, ['clean', '-f', '-q', '--', ...extra]);
      const still = ((await untrackedSet(worktree)) ?? []).filter((p) => !before.has(p));
      if (still.length) return `files were left behind: ${still.slice(0, 5).join(', ')}`;
    }
  }
  return null;
}
