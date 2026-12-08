import { basename } from 'node:path';
import { isSafeGitRef } from '@aom/shared';
import { hasRemote, redactOriginReason } from './git.ts';
import { baseMissingOnOrigin, trustedLocalBase } from './local-only.ts';
import {
  cloneRootOf,
  fetchOrigin,
  hasCommitIn,
  type MergeRepo,
  originBaseAndHeadIn,
  withMergeRepo,
} from './merge-repo.ts';

/** gate-fixes-2 S9 (R3-S3): the review diff base could not be read from origin; the handoff is refused (fail closed). */
export class DiffBaseError extends Error {}

type Auth = { args: string[]; env: Record<string, string> };

/**
 * The refs a review diff and its stats are measured against, decided in one place so the card diff and the risk tier
 * agree. Every sha is a commit in the runner's private repository (fetched from origin), except a `recorded` base, which
 * the consumer ingests by sha. Never read from the shared clone's `refs/remotes/origin/*` or `origin/HEAD`: agent
 * sessions can write those.
 */
export interface ReviewRefs {
  baseBranch: string;
  baseSha: string;
  /** `origin/<base>` (from origin) or `<base>` (a runner-recorded local tip). Goes to `diff.base`. */
  label: string;
  /** 'origin': read with ls-remote and fetched; 'recorded': `trustedLocalBase` (origin lacks the base, or no remote). */
  baseFrom: 'origin' | 'recorded';
  /** Origin's default branch and its tip from the same ls-remote, fetched. Absent: origin names none, or no remote. */
  main?: { branch: string; sha: string };
}

/**
 * Resolves the review refs inside an open private repository: one `ls-remote --symref` and one fetch of the base and
 * origin's default branch. Throws `DiffBaseError` when origin cannot be asked or the base cannot be trusted; there is no
 * fallback to the shared clone's refs. Writes no ref (the fetch moves only the private repository's tracking refs).
 */
export async function resolveReviewRefsIn(
  mr: MergeRepo,
  worktree: string,
  baseBranch: string,
  auth?: Auth,
): Promise<ReviewRefs> {
  if (!isSafeGitRef(baseBranch))
    throw new DiffBaseError(`the diff base ${baseBranch} is not a valid branch name`);
  if (!(await hasRemote(worktree))) {
    // no origin: the local base only when its tip is one this runner made or recorded
    const local = await trustedLocalBase(worktree, baseBranch);
    if (!local)
      throw new DiffBaseError(
        `the diff base ${baseBranch} was not found, or its tip is not one this runner made or recorded`,
      );
    return { baseBranch, baseSha: local, label: baseBranch, baseFrom: 'recorded' };
  }
  let o: Awaited<ReturnType<typeof originBaseAndHeadIn>>;
  try {
    o = await originBaseAndHeadIn(mr, baseBranch, auth);
  } catch (err) {
    throw new DiffBaseError(
      `origin of ${basename(mr.clone)} could not be asked for ${baseBranch}: ${redactOriginReason(err instanceof Error ? err.message : String(err))}`,
    );
  }
  const branches = [...new Set([...(o.tip ? [baseBranch] : []), ...(o.head ? [o.head.branch] : [])])];
  // one fetch: what is in the private repository came from origin, hashed on arrival
  if (branches.length) await fetchOrigin(mr, branches, auth);
  // main's tip not here: no main exclusion (the scope gets wider, never narrower)
  const main = o.head && (await hasCommitIn(mr, o.head.sha)) ? o.head : undefined;
  if (o.tip) {
    if (!(await hasCommitIn(mr, o.tip)))
      throw new DiffBaseError(`origin's ${baseBranch} (${o.tip.slice(0, 10)}) could not be fetched`);
    return {
      baseBranch,
      baseSha: o.tip,
      label: `origin/${baseBranch}`,
      baseFrom: 'origin',
      ...(main ? { main } : {}),
    };
  }
  // gate-fixes-4 Rework 1: origin has no such branch; the local one only when its tip is trusted (fail closed)
  const local = await trustedLocalBase(worktree, baseBranch);
  if (!local) throw new DiffBaseError(baseMissingOnOrigin(baseBranch));
  return { baseBranch, baseSha: local, label: baseBranch, baseFrom: 'recorded', ...(main ? { main } : {}) };
}

/** `resolveReviewRefsIn`, opening the private repository of the worktree's clone (one resolution per handoff). */
export async function reviewRefs(worktree: string, baseBranch: string, auth?: Auth): Promise<ReviewRefs> {
  const clone = await cloneRootOf(worktree);
  if (!clone) throw new DiffBaseError(`${worktree} is not in a git clone`);
  return withMergeRepo(clone, (mr) => resolveReviewRefsIn(mr, worktree, baseBranch, auth));
}
