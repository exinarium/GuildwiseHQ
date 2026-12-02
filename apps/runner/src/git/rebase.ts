import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { CommitAs, RebaseErrorInfo } from '@aom/shared';
import { isSafeGitRef, REBASE_ERROR_STDERR_MAX } from '@aom/shared';
import { restoreTrackedSandboxStubs, withWorktreeHeld } from '../adapters/sandbox-placeholders.ts';
import { redactSecrets } from '../secrets/redact.ts';
import { recordCardConflict } from './conflict-record.ts';
import {
  GitError,
  type GitResult,
  git,
  hasCommit,
  hasRemote,
  moveBranchAt,
  originAuth,
  originTip,
  type RemoteAuth,
  revParse,
} from './git.ts';
import { type BoundPostAs, committerEnv, requireCommitIdentity } from './identity.ts';
import {
  baseMissingOnOrigin,
  type LocalOnlyCommit,
  localOnlyCommits,
  localOnlyRefusal,
  trustedLocalBase,
} from './local-only.ts';
import { knowClone, latestTip, recordTip } from './pushable-tips.ts';
import { signOffRange } from './sign-off.ts';

/**
 * Rebasing rewrites commits, which needs a committer; the author of each commit is kept. The committer is the resolved
 * commit identity (project setting, repository, workstation; see identity.ts); with none set this throws
 * `NoCommitIdentityError`, there is no fallback to a product name.
 */
export async function rebaseEnv(
  worktree: string,
  commitAs?: CommitAs | null,
  postAs?: BoundPostAs | null,
): Promise<Record<string, string>> {
  return committerEnv(await requireCommitIdentity(worktree, commitAs, postAs));
}

/** A merge commit needs an author too: the same identity as the committer of a rebase. */
const authorEnv = (env: Record<string, string>) => ({
  GIT_AUTHOR_NAME: env.GIT_COMMITTER_NAME as string,
  GIT_AUTHOR_EMAIL: env.GIT_COMMITTER_EMAIL as string,
});

/** The rebase stopped on conflicting paths; always carries at least one file (an empty list is not a conflict). */
export class RebaseConflictError extends Error {
  constructor(readonly conflictedFiles: string[]) {
    if (conflictedFiles.length === 0)
      throw new Error('a rebase conflict needs at least one conflicting file');
    super(`rebase conflict in ${conflictedFiles.join(', ')}`);
  }
}

/**
 * The rebase (or the merge that replaces it) failed without conflicting paths: a held `index.lock`, a read-only git dir,
 * an untracked file in the way, a missing base ref, a broken repository. Carries what the owner needs to fix it.
 */
export class RebaseError extends Error {
  constructor(readonly info: RebaseErrorInfo) {
    super(
      `rebase onto ${info.baseRef} failed: ${info.command} exited ${info.exitCode}: ${info.stderr || '(no output)'}`,
    );
  }
}

/** Git's message for a report: stderr (stdout when empty), secrets redacted, cut to the protocol's length. */
export function gitMessage(r: Pick<GitResult, 'stderr' | 'stdout'>): string {
  const text = redactSecrets((r.stderr || r.stdout).trim());
  return text.length > REBASE_ERROR_STDERR_MAX ? `${text.slice(0, REBASE_ERROR_STDERR_MAX - 3)}...` : text;
}

function rebaseError(baseRef: string, args: string[], r: GitResult, extra = ''): RebaseError {
  const message = gitMessage(r);
  const stderr = extra ? `${message}${message ? '; ' : ''}${extra}` : message;
  return new RebaseError({
    baseRef,
    command: `git ${args.join(' ')}`.slice(0, 500),
    exitCode: r.exitCode,
    stderr: stderr.length > REBASE_ERROR_STDERR_MAX ? stderr.slice(-REBASE_ERROR_STDERR_MAX) : stderr,
  });
}

const gitPathExists = async (worktree: string, name: string): Promise<boolean> => {
  const r = await git(worktree, ['rev-parse', '--git-path', name]);
  if (r.exitCode !== 0 || !r.stdout.trim()) return false;
  return existsSync(resolve(worktree, r.stdout.trim()));
};

const rebaseInProgress = async (worktree: string): Promise<boolean> =>
  (await gitPathExists(worktree, 'rebase-merge')) || (await gitPathExists(worktree, 'rebase-apply'));

const mergeInProgress = async (worktree: string): Promise<boolean> =>
  (await git(worktree, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).exitCode === 0;

/**
 * Aborts a rebase or merge only when one is in progress (git may have refused before starting, e.g. on `index.lock`),
 * and checks that it is gone. Returns what went wrong, or '' when the worktree is back on its original head. Never
 * resets, cleans, stashes or checks out: untracked files in the worktree stay exactly as they are.
 */
export async function abortInProgress(worktree: string): Promise<string> {
  const problems: string[] = [];
  if (await rebaseInProgress(worktree)) {
    const a = await git(worktree, ['rebase', '--abort']);
    if (a.exitCode !== 0) problems.push(`git rebase --abort failed: ${gitMessage(a)}`);
    if (await rebaseInProgress(worktree)) problems.push('a rebase is still in progress in the card worktree');
  }
  if (await mergeInProgress(worktree)) {
    const a = await git(worktree, ['merge', '--abort']);
    if (a.exitCode !== 0) problems.push(`git merge --abort failed: ${gitMessage(a)}`);
    if (await mergeInProgress(worktree)) problems.push('a merge is still in progress in the card worktree');
  }
  return problems.join('; ');
}

const unmergedPaths = async (worktree: string): Promise<string[]> => {
  const r = await git(worktree, ['diff', '--name-only', '--diff-filter=U']);
  return r.exitCode === 0 ? r.stdout.split('\n').filter(Boolean) : [];
};

/**
 * After a failed rebase or merge: the conflicting files (if git stopped on any), then abort what is in progress. A
 * conflict throws `RebaseConflictError` with the files; anything else throws `RebaseError` with git's message.
 */
async function failRebase(worktree: string, target: string, args: string[], r: GitResult): Promise<never> {
  const files = await unmergedPaths(worktree);
  const abortProblem = await abortInProgress(worktree);
  if (files.length && !abortProblem) throw new RebaseConflictError(files);
  throw rebaseError(
    target,
    args,
    r,
    [files.length ? `conflicting files: ${files.join(', ')}` : '', abortProblem].filter(Boolean).join('; '),
  );
}

/** `origin/<base>` when the remote branch exists in this repo, else `<base>`. */
export async function baseTarget(worktree: string, baseBranch: string): Promise<string> {
  return (await revParse(worktree, `refs/remotes/origin/${baseBranch}`))
    ? `origin/${baseBranch}`
    : baseBranch;
}

/**
 * Runner-side rebase before test and finalize (docs/ARCHITECTURE.md section 13.6): `git fetch origin <base>`, then
 * `git rebase origin/<base>`. A branch that already contains the base is left alone (no rebase, head unchanged). On a
 * conflict the conflicted files are collected, the rebase is aborted (never leaves a half-done rebase behind) and
 * `RebaseConflictError` is thrown: the card becomes Rework. Any other git failure throws `RebaseError` (base ref,
 * command, exit code, git's message), also after aborting what was in progress: that is a workstation problem, not a
 * conflict. Untracked files in the worktree are never touched.
 */
/** {@link rebaseOntoBaseUnheld}, with the worktree registered as the runner's own work (REVIEW B1). */
export function rebaseOntoBase(
  worktree: string,
  ...rest: Parameters<typeof rebaseOntoBaseUnheld> extends [string, ...infer R] ? R : never
): Promise<'up_to_date' | 'rebased' | 'merged'> {
  return withWorktreeHeld(worktree, 'rebase', () => rebaseOntoBaseUnheld(worktree, ...rest));
}

/** gate-fixes-4: what a caller of `rebaseOntoBase` may ask for and learn. */
export interface RebaseOpts {
  /** Why the runner moves the branch (the reflog message and the INFO log line). */
  why?: string;
  /**
   * Commits of the card branch that exist only on this clone's local base branch (not on origin) are left out
   * (`rebase --onto`); default true. False (finalize): such commits refuse the rebase, nothing is dropped.
   */
  dropLocalOnly?: boolean;
  /** Filled in: `base` = the Rule B sha used (only when it is origin's tip), `dropped` after a successful move. */
  report?: { base?: string; dropped?: LocalOnlyCommit[] };
  /**
   * "Sign off commits (DCO)" is on for the repository: the commits the rebase or merge leaves on the branch (rewritten
   * ones, a merge commit) all carry the committer's `Signed-off-by`, added before the branch moves (one rule, sign-off.ts).
   */
  signOff?: boolean;
}

async function rebaseOntoBaseUnheld(
  worktree: string,
  baseBranch: string,
  commitAs?: CommitAs | null,
  postAs?: BoundPostAs | null,
  /** The host's credentials for origin (the project's app when it posts as one); absent: git's own. */
  auth?: RemoteAuth,
  opts: RebaseOpts = {},
): Promise<'up_to_date' | 'rebased' | 'merged'> {
  if (!isSafeGitRef(baseBranch)) throw new Error(`refusing unsafe base branch ${JSON.stringify(baseBranch)}`);
  // a committed placeholder the sandbox took away is an unstaged deletion git rebase refuses on (REVIEW S2)
  await restoreTrackedSandboxStubs(worktree).catch(() => []);
  // gate-fixes-2 Rule B: the base is origin's tip from ls-remote (fetched, then checked to be here), used as a sha; never
  // `origin/<base>` or `FETCH_HEAD`, which an agent session can change. Without a remote: the local base branch.
  let target = baseBranch;
  let ruleBSha: string | null = null;
  if (await hasRemote(worktree)) {
    const a = await originAuth(worktree, auth);
    if (a) await git(worktree, [...a.args, 'fetch', '--', 'origin', baseBranch], { env: a.env });
    const ruleB = await originTip(worktree, baseBranch, a ?? undefined).catch((err: unknown) => {
      throw new RebaseError({
        baseRef: `origin/${baseBranch}`,
        command: `git ls-remote origin refs/heads/${baseBranch}`,
        exitCode: err instanceof GitError ? err.result.exitCode : 128,
        stderr: err instanceof Error ? err.message.slice(0, REBASE_ERROR_STDERR_MAX) : String(err),
      });
    });
    if (ruleB && !(await hasCommit(worktree, ruleB)))
      throw new RebaseError({
        baseRef: `origin/${baseBranch}`,
        command: `git cat-file -e ${ruleB}`,
        exitCode: 128,
        stderr: `origin's ${baseBranch} (${ruleB}) is not in this clone after the fetch`,
      });
    if (ruleB) target = ruleBSha = ruleB;
    else {
      // gate-fixes-4 Rework 1: origin has no such branch; the local one only when its tip is trusted (fail closed)
      // (no local branch either: the "base ref not found" error, as before; never another ref of that name, a tag)
      const local = await trustedLocalBase(worktree, baseBranch);
      if (local) target = local;
      else if (!(await revParse(worktree, `refs/heads/${baseBranch}`)))
        throw new RebaseError({
          baseRef: baseBranch,
          command: `git rev-parse --verify ${baseBranch}`,
          exitCode: 128,
          stderr: `base ref ${baseBranch} not found`,
        });
      else
        throw new RebaseError({
          baseRef: baseBranch,
          command: `git ls-remote origin refs/heads/${baseBranch}`,
          exitCode: 2,
          stderr: baseMissingOnOrigin(baseBranch),
        });
    }
  }
  // gate-fixes-4 S1b: the base agents are told is the Rule B sha, never a branch name
  if (ruleBSha && opts.report) opts.report.base = ruleBSha;
  // what messages show: `origin/<base>` (its tip from ls-remote is what git ran with)
  const label = ruleBSha ? `origin/${baseBranch}` : baseBranch;
  const shown = (args: string[]) => args.map((a) => (a === target ? label : a));
  if (!(await revParse(worktree, target)))
    throw new RebaseError({
      baseRef: target,
      command: `git rev-parse --verify ${target}`,
      exitCode: 128,
      stderr: `base ref ${target} not found`,
    });
  // gate-fixes-4 F1: the head is read before the ancestor test, and commits only on the clone's local base branch are
  // found before the `up_to_date` return (a branch already on origin's tip can still carry a copy of a hand commit)
  const headBefore = (await git(worktree, ['rev-parse', 'HEAD'])).stdout.trim();
  const dropLocal = opts.dropLocalOnly !== false;
  const localOnly = ruleBSha ? await localOnlyCommits(worktree, headBefore, ruleBSha, [baseBranch]) : [];
  const refuse = (detail: string, extra = ''): RebaseError =>
    new RebaseError({
      baseRef: label,
      command: `git rebase --onto ${label} (leave out commits only on the local ${baseBranch})`,
      exitCode: 1,
      stderr: `${detail}${extra}`.slice(0, REBASE_ERROR_STDERR_MAX),
    });
  let dropAfter: string | null = null;
  if (localOnly.length) {
    // finalize never drops: the reviewed head must not carry such a commit (Rule D refuses before this)
    if (!dropLocal) throw refuse(localOnlyRefusal(baseBranch, localOnly));
    const merges = (
      await git(worktree, ['rev-list', '--merges', '--count', `${target}..${headBefore}`])
    ).stdout.trim();
    if (merges !== '0')
      throw refuse(localOnlyRefusal(baseBranch, localOnly, ', and the card branch has merge commits'));
    const chain = (await git(worktree, ['rev-list', '--reverse', headBefore, '--not', target])).stdout
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    const drop = new Set(localOnly.map((c) => c.sha));
    let k = -1;
    chain.forEach((c, i) => {
      if (drop.has(c)) k = i;
    });
    if (k < 0) throw refuse(localOnlyRefusal(baseBranch, localOnly, ', and they are not on the card branch'));
    if (chain.slice(0, k).some((c) => !drop.has(c)))
      throw refuse(
        localOnlyRefusal(baseBranch, localOnly, ", and the card's own commits come before or between them"),
      );
    if (k === chain.length - 1)
      throw refuse(
        localOnlyRefusal(baseBranch, localOnly, ', and the card branch has no commit of its own after them'),
      );
    dropAfter = chain[k] as string;
  }
  // Already contains the base (for example the builder merged it and resolved a conflict there): nothing to do. Exit 1
  // is "not an ancestor"; anything else is git failing (bad object, broken repository), which is not a reason to rebase.
  const ancestorArgs = ['merge-base', '--is-ancestor', target, 'HEAD'];
  if (!dropAfter) {
    const anc = await git(worktree, ancestorArgs);
    if (anc.exitCode === 0) return 'up_to_date';
    if (anc.exitCode !== 1) throw rebaseError(label, shown(ancestorArgs), anc);
  }
  const renv = await rebaseEnv(worktree, commitAs, postAs);
  // gate-fixes-2 B3: the move is detached at the head read here and compare-and-swap; the result is recorded only when
  // that head was the branch's latest record (a runner move never makes an untrusted tip trusted)
  const branch = (await git(worktree, ['symbolic-ref', '--quiet', '--short', 'HEAD'])).stdout.trim();
  if (!branch || !isSafeGitRef(branch))
    throw rebaseError(label, ['symbolic-ref', 'HEAD'], {
      stdout: '',
      stderr: 'the card worktree is not on a branch',
      exitCode: 128,
    });
  await knowClone(worktree);
  const trustedBefore = (await latestTip(worktree, `refs/heads/${branch}`))?.sha === headBefore;
  const moved = async (args: string[], how: 'rebased' | 'merged', env: Record<string, string>) => {
    let failure: unknown;
    const why = `${how === 'merged' ? 'merge' : 'rebase'} onto ${label} ${target.slice(0, 7)}${dropAfter ? `, leaving out ${localOnly.length} local-only commit(s)` : ''}${opts.why ? ` (${opts.why})` : ''}`;
    const m = await moveBranchAt(
      worktree,
      branch,
      headBefore,
      why,
      async () => {
        const res = await git(worktree, args, { env });
        if (res.exitCode !== 0 || !opts.signOff) return res;
        // detached at the result: sign what the operation left, still before the compare-and-swap move of the branch
        const id = { name: env.GIT_COMMITTER_NAME as string, email: env.GIT_COMMITTER_EMAIL as string };
        const head = (await git(worktree, ['rev-parse', 'HEAD'])).stdout.trim();
        try {
          const s = await signOffRange(worktree, { tip: head, exclude: [target, '--remotes=origin'], id });
          if (s.tip === head) return res;
          return await git(worktree, ['update-ref', '--no-deref', 'HEAD', s.tip, head]).then((u) =>
            u.exitCode === 0 ? res : u,
          );
        } catch (err) {
          return { stdout: '', stderr: `could not sign off the commits: ${String(err)}`, exitCode: 1 };
        }
      },
      // the conflicted files are read, then the rebase or merge is aborted (failRebase), then the branch re-attached
      async (r) => {
        failure = await failAndRecord(args, r).catch((e: unknown) => e);
      },
    );
    if (m.ok) {
      if (trustedBefore) await recordTip(worktree, `refs/heads/${branch}`, m.sha, how);
      if (dropAfter && opts.report) opts.report.dropped = localOnly;
      return how;
    }
    if (failure) throw failure;
    throw rebaseError(label, shown(args), { stdout: '', stderr: m.reason, exitCode: 128 });
  };
  const failAndRecord = async (args: string[], res: Awaited<ReturnType<typeof git>>): Promise<never> => {
    try {
      return await failRebase(worktree, label, shown(args), res);
    } catch (err) {
      if (err instanceof RebaseConflictError) await recordCardConflict(worktree, headBefore, branch);
      throw err;
    }
  };
  // gate-fixes-4 F1: only the card's own commits are replayed onto origin's tip
  if (dropAfter) return moved(['rebase', '--onto', target, dropAfter], 'rebased', renv);
  // A card branch with merge commits of its own is brought up to date with a merge: a plain rebase would drop those
  // merges and replay the card's commits, hitting the conflicts their resolution already settled.
  const mergeBase = (await git(worktree, ['merge-base', target, 'HEAD'])).stdout.trim();
  const merges = mergeBase
    ? (await git(worktree, ['rev-list', '--merges', '--count', `${mergeBase}..HEAD`])).stdout.trim()
    : '0';
  if (merges !== '' && merges !== '0')
    return moved(['merge', '--no-edit', '--', target], 'merged', { ...renv, ...authorEnv(renv) });
  return moved(['rebase', target], 'rebased', renv);
}

/**
 * gate-fixes-4 B1: at the build handoff, before the diff is measured. When the card branch carries commits that exist
 * only on this clone's local base branch (not on origin), the runner rebases it onto origin's tip without them and
 * returns what it left out; otherwise it changes nothing (an empty list). Offline or without a remote: nothing (the
 * review diff then fails closed on its own). Throws `RebaseError` / `RebaseConflictError` like `rebaseOntoBase`.
 */
export async function dropLocalOnlyCommits(
  worktree: string,
  baseBranch: string,
  commitAs?: CommitAs | null,
  postAs?: BoundPostAs | null,
  auth?: RemoteAuth,
  why = 'build handoff',
): Promise<LocalOnlyCommit[]> {
  if (!isSafeGitRef(baseBranch) || !(await hasRemote(worktree))) return [];
  const a = await originAuth(worktree, auth);
  if (a) await git(worktree, [...a.args, 'fetch', '--', 'origin', baseBranch], { env: a.env });
  const sha = await originTip(worktree, baseBranch, a ?? undefined).catch(() => null);
  if (!sha || !(await hasCommit(worktree, sha))) return [];
  const head = (await git(worktree, ['rev-parse', 'HEAD'])).stdout.trim();
  if ((await localOnlyCommits(worktree, head, sha, [baseBranch])).length === 0) return [];
  const report: NonNullable<RebaseOpts['report']> = {};
  await rebaseOntoBase(worktree, baseBranch, commitAs, postAs, auth, { why, report });
  return report.dropped ?? [];
}
