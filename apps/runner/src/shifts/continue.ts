import { revParse } from '../git/git.ts';

export const CONTINUE_NOTHING_COMMITTED =
  'Nothing was committed in this shift. Commit your work first; if something blocks you, ask with `aom question`.';

/**
 * Why an `aom continue` report must not leave the runner, or null when it may: an unfinished build shift goes on next
 * shift only when it made progress, so the card branch needs a commit since the shift started.
 */
export async function continueRefusal(
  worktree: string | undefined,
  startSha: string | undefined,
): Promise<string | null> {
  if (!worktree || !startSha) return '`aom continue` needs the card worktree of a build shift.';
  const head = await revParse(worktree, 'HEAD');
  return head === null || head === startSha ? CONTINUE_NOTHING_COMMITTED : null;
}
