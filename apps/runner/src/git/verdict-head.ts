import { approvalDiff } from './approval-diff.ts';
import { hasCommit } from './git.ts';
import { latestTip } from './pushable-tips.ts';

/**
 * Card branches live only in the runner's clone until the card completes, so "the card branch tip" a verdict is bound to
 * is the runner's own latest record of that branch (the TipStore, Rule D): the same commit a finalize lands. Agents can
 * write the clone's refs and the worktree HEAD, so neither is ever read here.
 */

/** The card branch moved between the commit the verdict is for and the report. */
export class VerdictHeadMovedError extends Error {
  constructor(
    readonly verdictSha: string,
    readonly tipSha: string,
    /** The paths changed between `verdictSha` and `tipSha` (`approvalDiff`, `--no-renames`). */
    readonly paths: string[],
    readonly diffError?: string,
  ) {
    super(`the card branch moved from ${verdictSha.slice(0, 10)} to ${tipSha.slice(0, 10)}`);
    this.name = 'VerdictHeadMovedError';
  }
}

/** The card branch tip could not be confirmed: no verdict head is guessed. */
export class VerdictHeadUnknownError extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = 'VerdictHeadUnknownError';
  }
}

const SHA = /^[0-9a-f]{40,64}$/;

/**
 * The commit a verdict is bound to: the runner's latest record of the card branch, never the worktree. It must be
 * `verdictSha` (the commit the verdict was given on); otherwise `VerdictHeadMovedError` carries the paths changed between
 * the two. No record (or an unreadable store, or a recorded commit this clone lacks): `VerdictHeadUnknownError`.
 */
export async function verdictHead(i: {
  repoPath: string;
  branch: string;
  verdictSha: string;
}): Promise<string> {
  const rec = await latestTip(i.repoPath, `refs/heads/${i.branch}`);
  if (!rec || !SHA.test(rec.sha))
    throw new VerdictHeadUnknownError('the runner has no record of the card branch tip');
  if (!(await hasCommit(i.repoPath, rec.sha)))
    throw new VerdictHeadUnknownError(`the recorded tip ${rec.sha.slice(0, 10)} is not in this clone`);
  if (rec.sha !== i.verdictSha) {
    const d = await approvalDiff(i.repoPath, i.verdictSha, rec.sha);
    throw new VerdictHeadMovedError(i.verdictSha, rec.sha, d.paths, d.error);
  }
  return rec.sha;
}

/** The refusal text of a moved card branch (names A, B and up to 20 changed paths). */
export function verdictMovedText(err: VerdictHeadMovedError, role: string): string {
  const shown = err.paths.slice(0, 20);
  const more = err.paths.length > shown.length ? ` and ${err.paths.length - shown.length} more` : '';
  const paths = shown.length ? `: ${shown.join(', ')}${more}` : err.diffError ? ` (${err.diffError})` : '';
  const what = role === 'tester' ? 'the test' : 'the review';
  return `the card branch moved during ${what} (you started at ${err.verdictSha.slice(0, 10)}, it is at ${err.tipSha.slice(0, 10)}${paths}): no verdict was sent. Finish the shift without a verdict; the card is ${role === 'tester' ? 'tested' : 'reviewed'} again`;
}
