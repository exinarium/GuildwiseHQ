import { homedir } from 'node:os';
import { isSafeGitRef, maskSecrets } from '@aom/shared';
import { maskHomeIn } from '../home-path.ts';
import { git, hasCommit, hasRemote, originAuth, type RemoteAuth, revParse } from './git.ts';
import { originTipStrictIn, withMergeRepo } from './merge-repo.ts';
import { recordTip } from './pushable-tips.ts';
import { withRepoLock } from './repo-lock.ts';

/**
 * The runner's single way to get a branch of origin into a clone as a LOCAL branch when the clone lacks it (a clone made
 * by hand or by DevOps only has the branch git checked out). It only ever creates a missing branch: an existing local
 * branch (in step, behind or diverged) is never moved, reset, forced or recreated, and no network call is made for it.
 */
export type LocalBranchResult =
  | { status: 'exists'; sha: string }
  | { status: 'created'; sha: string; upstream: boolean; note?: string }
  | { status: 'missing'; reason: 'not-on-origin' | 'no-remote'; message: string }
  | {
      status: 'error';
      reason: 'unsafe-name' | 'origin-unreachable' | 'fetch-failed' | 'create-failed';
      message: string;
    };

export interface EnsureLocalBranchOpts {
  /** Credentials for origin; absent: git's own setup. */
  auth?: RemoteAuth;
  /** The home folder masked as `~` in messages (default: the user's home). */
  home?: string;
}

/** The plain message every caller shows when the branch exists neither locally nor on origin. */
export const branchNowhereMessage = (b: string): string =>
  `the working branch ${b} exists neither locally nor on origin. Set the working branch in Project settings > Repositories (Change), or change the card's base branch to one that exists`;

const first = (s: string) => s.trim().split('\n')[0]?.trim() ?? '';

/** Takes the clone's repo lock (re-entrant: a caller that holds it already just runs). */
export function ensureLocalBranch(
  repoPath: string,
  branch: string,
  opts: EnsureLocalBranchOpts = {},
): Promise<LocalBranchResult> {
  return withRepoLock(repoPath, () => ensureLocalBranchLocked(repoPath, branch, opts));
}

async function ensureLocalBranchLocked(
  repoPath: string,
  branch: string,
  opts: EnsureLocalBranchOpts,
): Promise<LocalBranchResult> {
  const home = opts.home ?? homedir();
  const safe = (s: string) => maskHomeIn(maskSecrets(s), home);
  if (!isSafeGitRef(branch))
    return {
      status: 'error',
      reason: 'unsafe-name',
      message: safe(`the branch name ${JSON.stringify(branch)} is not a safe git branch name`),
    };
  const ref = `refs/heads/${branch}`;
  const have = await git(repoPath, ['show-ref', '--verify', '--quiet', ref]);
  if (have.exitCode === 0) return { status: 'exists', sha: (await revParse(repoPath, ref)) ?? '' };

  if (!(await hasRemote(repoPath)))
    return {
      status: 'missing',
      reason: 'no-remote',
      message: `there is no local branch ${branch} and the clone has no origin to create it from`,
    };
  const a = await originAuth(repoPath, opts.auth);
  if (!a)
    return {
      status: 'error',
      reason: 'origin-unreachable',
      message: `the branch ${branch} is not in this clone and the credentials for origin were refused`,
    };
  // gate-fixes-2 Rule B: the start is origin's tip read with ls-remote, never a ref a writer could have changed
  let sha: string | null;
  try {
    // asked from the private repository, so the answer is noted in origin-seen (a guard then sees the new branch's tip
    // as origin's, not as a session's commit)
    sha = await withMergeRepo(repoPath, (mr) => originTipStrictIn(mr, branch, a));
  } catch (err) {
    const why =
      first(String((err as { result?: { stderr?: string } }).result?.stderr ?? '')) || first(String(err));
    return {
      status: 'error',
      reason: 'origin-unreachable',
      message: safe(
        `the working branch ${branch} is not in this clone and origin could not be asked: ${why}`,
      ),
    };
  }
  if (!sha) return { status: 'missing', reason: 'not-on-origin', message: branchNowhereMessage(branch) };

  const f = await git(repoPath, [...a.args, 'fetch', '--no-tags', '--', 'origin', branch], {
    env: a.env,
    timeoutMs: 300_000,
  });
  if (!(await hasCommit(repoPath, sha)))
    return {
      status: 'error',
      reason: 'fetch-failed',
      message: safe(
        `could not fetch ${branch} from origin: ${first(f.stderr) || first(f.stdout) || 'the commit did not arrive'}`,
      ),
    };

  // Never moves anything: creating a branch that appeared meanwhile fails, and that branch is left alone.
  const c = await git(repoPath, ['branch', '--no-track', '--', branch, sha]);
  if (c.exitCode !== 0) {
    if ((await git(repoPath, ['show-ref', '--verify', '--quiet', ref])).exitCode === 0)
      return { status: 'exists', sha: (await revParse(repoPath, ref)) ?? '' };
    return {
      status: 'error',
      reason: 'create-failed',
      message: safe(`could not create the local branch ${branch}: ${first(c.stderr) || 'git failed'}`),
    };
  }
  // The same end state as `git branch --track <b> origin/<b>`; --track refuses a sha start point.
  const r1 = await git(repoPath, ['config', `branch.${branch}.remote`, 'origin']);
  const r2 = await git(repoPath, ['config', `branch.${branch}.merge`, ref]);
  const upstream = r1.exitCode === 0 && r2.exitCode === 0;
  await recordTip(repoPath, ref, sha, 'created');
  return {
    status: 'created',
    sha,
    upstream,
    ...(upstream
      ? {}
      : {
          note: safe(`the upstream of ${branch} could not be set: ${first(r1.stderr) || first(r2.stderr)}`),
        }),
  };
}
