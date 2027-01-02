import { CHANGED_PATHS_MAX, capDiff, type DiffUpload } from '@aom/shared';
import {
  cardPlaceholders,
  type DiffWhere,
  diffRunIn,
  ingestForDiff,
  ownChangedPaths,
  scoped,
} from './diffstat.ts';
import { gitOk } from './git.ts';
import { cloneRootOf, hasCommitIn, revParseIn, withMergeRepo } from './merge-repo.ts';
import { DiffBaseError, type ReviewRefs, resolveReviewRefsIn, stackReviewRefs } from './review-refs.ts';

export { DiffBaseError } from './review-refs.ts';

export interface CardDiff {
  headSha: string;
  /** Paths of the card diff (`<base>...HEAD`), for the server's high-risk flag and the area E2E mapping. */
  changedPaths: string[];
  diff: DiffUpload;
  /** The refs the diff was measured against (the stats use the same ones); not sent to the server. */
  refs?: ReviewRefs;
}

/**
 * What the server keeps from a build handoff (lean team): the commit the branch is at (the build evidence is bound to it),
 * the paths the card changes and the unified diff `<base>...HEAD`, capped at 2 MB with a note (`capDiff`). Taken after the
 * shift's autocommit, so what is measured is what the reviewers read.
 *
 * D1: the diff is read in the runner's private repository. Origin's base and default branch come from origin
 * (`ReviewRefs`), the card's commit from the shared clone through upload-pack (every object hashed on arrival), so the
 * reviewers see the content that would be merged and a forged object or ref in the shared clone cannot hide a change. A
 * git failure is an error, never an empty diff.
 */
export async function computeCardDiff(
  worktree: string,
  baseBranch: string,
  /** The host's credentials for origin (the project's app when it posts as one); absent: git's own. */
  auth?: { args: string[]; env: Record<string, string> },
  /** The refs resolved once for this handoff (shared with the stats; no network call then). Absent: resolved here. */
  given?: ReviewRefs,
): Promise<CardDiff> {
  const clone = await cloneRootOf(worktree);
  if (!clone) throw new DiffBaseError(`${worktree} is not in a git clone`);
  return withMergeRepo(clone, async (mr) => {
    // gate-fixes-2 S9 / GWP-67: the base and main are origin's tips read with ls-remote (shas), so a ref an agent session
    // forged in the shared clone cannot change what the reviewers read; it fails closed (R3-S3)
    const refs = given ?? (await resolveReviewRefsIn(mr, worktree, baseBranch, auth));
    const base = refs.baseSha;
    const label = refs.label;
    const headSha = await gitOk(worktree, ['rev-parse', 'HEAD']);
    const bad = await ingestForDiff(mr, [
      { sha: headSha, what: `the card's commit ${headSha.slice(0, 10)}` },
      { sha: refs.baseFrom === 'recorded' ? base : null, what: `the diff base ${label}` },
    ]);
    if (bad)
      throw new DiffBaseError(
        `the card's commit ${headSha.slice(0, 10)} could not be read into the runner's private repository: ${bad}`,
      );
    if (!(await hasCommitIn(mr, base)))
      throw new DiffBaseError(`the diff base ${label} is not in the runner's private repository`);
    const mainSha = refs.main && (await hasCommitIn(mr, refs.main.sha)) ? refs.main.sha : undefined;
    const run = diffRunIn(mr, headSha);
    const where: DiffWhere = { head: headSha, run };
    // A branch that merged `main` (or the working branch) in: only what the card itself changed, not what the merge brought.
    // sandbox placeholders a commit put on the branch are not the card's change: not shown to the reviewers
    const hide = await cardPlaceholders(worktree, base, where);
    const own = (await ownChangedPaths(worktree, base, mainSha, where))?.filter((p) => !hide.has(p)) ?? null;
    const none = { exitCode: 0, stdout: '', stderr: '' };
    const names =
      own?.length === 0
        ? none
        : await run(scoped(['diff', '--name-only', '-z', `${base}...${headSha}`], own, hide));
    if (names.exitCode !== 0)
      throw new DiffBaseError(
        `the review diff could not be read: ${(names.stderr || names.stdout).trim().slice(0, 300)}`,
      );
    const changedPaths = names.stdout.split('\0').filter(Boolean).slice(0, CHANGED_PATHS_MAX);
    const d =
      own?.length === 0
        ? none
        : await run(scoped(['diff', '--no-color', '--no-ext-diff', '-M', `${base}...${headSha}`], own, hide));
    if (d.exitCode !== 0)
      throw new DiffBaseError(
        `the review diff could not be read: ${(d.stderr || d.stdout).trim().slice(0, 300)}`,
      );
    const capped = capDiff(d.stdout);
    const baseSha = await revParseIn(mr, base);
    return {
      headSha,
      changedPaths,
      diff: {
        text: capped.text,
        bytes: capped.bytes,
        truncated: capped.truncated,
        base: label,
        ...(baseSha ? { baseSha } : {}),
      },
      refs,
    };
  });
}

/**
 * Build ahead: the paths the card itself changes, the scope of its handoff checks. A card built on another card's branch
 * that has not landed is measured from that card's commit (`stack.baseSha`), so the base card's files are not in it.
 */
export async function cardChangedPaths(
  worktree: string,
  baseBranch: string,
  stack?: { baseCardRef: string; baseBranch: string; baseSha: string; landed?: boolean },
  auth?: { args: string[]; env: Record<string, string> },
): Promise<string[]> {
  const refs = stack && !stack.landed ? await stackReviewRefs(worktree, stack, baseBranch, auth) : undefined;
  return (await computeCardDiff(worktree, baseBranch, auth, refs)).changedPaths;
}
