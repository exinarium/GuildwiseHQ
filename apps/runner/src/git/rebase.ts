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
  hasRemote,
  moveBranchAt,
  originAuth,
  type RemoteAuth,
  revParse,
} from './git.ts';
import { type BoundPostAs, committerEnv, requireCommitIdentity } from './identity.ts';
import {
  baseMissingOnOrigin,
  type LocalOnlyCommit,
  localOnlyCommits,
  localOnlyRefusal,
  type Run,
  trustedLocalBase,
} from './local-only.ts';
import {
  bringBack,
  cloneRootOf,
  fetchOrigin,
  gitIn,
  hasCommitIn,
  ingest,
  type MergeRepo,
  originRefsIn,
  originTipStrictIn,
  signingArgs,
  withMergeRepo,
  withPrivateWorktree,
} from './merge-repo.ts';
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

export const rebaseInProgress = async (worktree: string): Promise<boolean> =>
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
  /** `originHead`: origin's default branch from the same ls-remote (null: origin names none). */
  report?: { base?: string; dropped?: LocalOnlyCommit[]; originHead?: string | null };
  /**
   * "Sign off commits (DCO)" is on for the repository: the commits the rebase or merge leaves on the branch (rewritten
   * ones, a merge commit) all carry the committer's `Signed-off-by`, added before the branch moves (one rule, sign-off.ts).
   */
  signOff?: boolean;
  /**
   * Build ahead (`card.restack`): only the commits after `from` (the base commit the card branch was built on) are
   * replayed. `ontoSha`: onto that commit (the base card's new head, checked by the caller and read from the shared
   * clone; no fetch, `baseBranch` names the base card's branch); absent: onto origin's tip of `baseBranch` (the working
   * branch). Commits only on the local base branch are not looked for (the card's commits are exactly `from..HEAD`).
   * `noMerge` (`card.rebuild`): the branch must end without `from`, so a branch with merges is rebased with its merges,
   * never merged (a merge keeps `from`).
   */
  restack?: { from: string; ontoSha?: string; noMerge?: boolean };
}

/** Test seam: runs between the private rebase and its bring-back (a writer's move of the card branch, in a test). */
export const rebaseSeams: { beforeBringBack: null | (() => Promise<void>) } = { beforeBringBack: null };

/**
 * `git rebase` refuses a tree with changes to tracked files; the checkout that brings the result back would carry them
 * over instead. So the rebase path asks first, and answers with git's own text. Null: clean. A held `index.lock` makes
 * the refresh fail quietly; it surfaces at the move as before.
 */
export async function dirtyTreeText(worktree: string): Promise<string | null> {
  await git(worktree, ['update-index', '-q', '--refresh']);
  const unstaged = (await git(worktree, ['diff-files', '--quiet', '--ignore-submodules'])).exitCode !== 0;
  const staged =
    (await git(worktree, ['diff-index', '--cached', '--quiet', '--ignore-submodules', 'HEAD'])).exitCode !==
    0;
  if (unstaged && staged)
    return 'error: cannot rebase: You have unstaged changes.\nerror: additionally, your index contains uncommitted changes.\nerror: Please commit or stash them.';
  if (unstaged)
    return 'error: cannot rebase: You have unstaged changes.\nerror: Please commit or stash them.';
  if (staged)
    return 'error: cannot rebase: Your index contains uncommitted changes.\nerror: Please commit or stash them.';
  return null;
}

/** A sha of the shared clone, read into the private repository (upload-pack); a refusal is a `RebaseError`. */
async function ingestOrThrow(mr: MergeRepo, sha: string, what: string, baseRef: string): Promise<void> {
  const got = await ingest(mr, sha, { what });
  if (!got.ok)
    throw new RebaseError({
      baseRef,
      command: `git fetch ${mr.clone} ${sha} (into the runner's private repository)`.slice(0, 500),
      exitCode: 128,
      stderr: got.reason.slice(0, REBASE_ERROR_STDERR_MAX),
    });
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
  // the clone's own `origin/<base>` stays current (agents and tests look at it); what the rebase uses comes from below
  // build ahead onto another card's commit: nothing on origin is read (that card's branch is not there)
  const remote = opts.restack?.ontoSha ? false : await hasRemote(worktree);
  const a = remote ? await originAuth(worktree, auth) : null;
  if (remote && a) await git(worktree, [...a.args, 'fetch', '--', 'origin', baseBranch], { env: a.env });
  const clone = await cloneRootOf(worktree);
  if (!clone)
    throw new RebaseError({
      baseRef: baseBranch,
      command: 'git rev-parse --git-common-dir',
      exitCode: 128,
      stderr: `${worktree} is not in a git clone`,
    });
  // D1: everything is computed in the runner's private repository. Objects get there from origin, or from the shared
  // clone by sha through upload-pack (hashed on arrival); the result comes back as a compare-and-swap of the card branch.
  return withMergeRepo(clone, (mr) =>
    rebaseInPrivate(mr, worktree, baseBranch, a, remote, commitAs, postAs, opts),
  );
}

async function rebaseInPrivate(
  mr: MergeRepo,
  worktree: string,
  baseBranch: string,
  a: { args: string[]; env: Record<string, string> } | null,
  remote: boolean,
  commitAs: CommitAs | null | undefined,
  postAs: BoundPostAs | null | undefined,
  opts: RebaseOpts,
): Promise<'up_to_date' | 'rebased' | 'merged'> {
  const run: Run = (args) => gitIn(mr, args);
  // gate-fixes-2 Rule B: the base is origin's tip from ls-remote (fetched, then checked to be here), used as a sha; never
  // `origin/<base>` or `FETCH_HEAD`, which an agent session can change. Without a remote: the local base branch.
  let target = baseBranch;
  let ruleBSha: string | null = null;
  if (remote) {
    if (a) await fetchOrigin(mr, [baseBranch], a);
    // one ls-remote also answers origin's default branch (GWP-80: the guard protects it, never the clone's origin/HEAD)
    const fromOrigin = await originRefsIn(mr, [baseBranch], a ?? undefined).catch((err: unknown) => {
      throw new RebaseError({
        baseRef: `origin/${baseBranch}`,
        command: `git ls-remote --symref origin HEAD refs/heads/${baseBranch}`,
        exitCode: err instanceof GitError ? err.result.exitCode : 128,
        stderr: err instanceof Error ? err.message.slice(0, REBASE_ERROR_STDERR_MAX) : String(err),
      });
    });
    if (opts.report) opts.report.originHead = fromOrigin.head?.branch ?? null;
    const ruleB = fromOrigin.tips.get(baseBranch) ?? null;
    if (ruleB && !(await hasCommitIn(mr, ruleB)))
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
      if (local) {
        await ingestOrThrow(mr, local, `the local ${baseBranch} branch`, baseBranch);
        target = local;
      } else if (!(await revParse(worktree, `refs/heads/${baseBranch}`)))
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
  } else if (opts.restack?.ontoSha) {
    await ingestOrThrow(mr, opts.restack.ontoSha, `the commit of ${baseBranch}`, baseBranch);
    target = opts.restack.ontoSha;
  } else {
    const local = await revParse(worktree, baseBranch);
    if (!local)
      throw new RebaseError({
        baseRef: baseBranch,
        command: `git rev-parse --verify ${baseBranch}`,
        exitCode: 128,
        stderr: `base ref ${baseBranch} not found`,
      });
    await ingestOrThrow(mr, local, `the ${baseBranch} branch`, baseBranch);
    target = local;
  }
  // what the reflog shows of the target: the sha, or the branch name when there is no remote
  const targetName = remote ? target.slice(0, 7) : baseBranch.slice(0, 7);
  // gate-fixes-4 S1b: the base agents are told is the Rule B sha, never a branch name
  if (ruleBSha && opts.report) opts.report.base = ruleBSha;
  // what messages show: `origin/<base>` (its tip from ls-remote is what git ran with)
  const label = ruleBSha ? `origin/${baseBranch}` : baseBranch;
  const shown = (args: string[]) => args.map((x) => (x === target ? label : x));
  // gate-fixes-4 F1: the head is read before the ancestor test, and commits only on the clone's local base branch are
  // found before the `up_to_date` return (a branch already on origin's tip can still carry a copy of a hand commit)
  const headBefore = (await git(worktree, ['rev-parse', 'HEAD'])).stdout.trim();
  await ingestOrThrow(mr, headBefore, 'the card branch', label);
  const dropLocal = opts.dropLocalOnly !== false;
  const localTips: Record<string, string> = {};
  if (ruleBSha) {
    const lb = await revParse(worktree, `refs/heads/${baseBranch}`);
    if (lb) {
      await ingestOrThrow(mr, lb, `the local ${baseBranch} branch`, label);
      localTips[baseBranch] = lb;
    }
  }
  const localOnly =
    ruleBSha && !opts.restack
      ? await localOnlyCommits(worktree, headBefore, ruleBSha, [baseBranch], { localTips, run })
      : [];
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
    const merges = (await run(['rev-list', '--merges', '--count', `${target}..${headBefore}`])).stdout.trim();
    if (merges !== '0')
      throw refuse(localOnlyRefusal(baseBranch, localOnly, ', and the card branch has merge commits'));
    const chain = (await run(['rev-list', '--reverse', headBefore, '--not', target])).stdout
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
  if (!dropAfter) {
    const anc = await run(['merge-base', '--is-ancestor', target, headBefore]);
    if (anc.exitCode === 0) return 'up_to_date';
    if (anc.exitCode !== 1)
      throw rebaseError(label, shown(['merge-base', '--is-ancestor', target, 'HEAD']), anc);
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
  const failAndRecord = async (pw: string, args: string[], res: GitResult): Promise<never> => {
    try {
      return await failRebase(pw, label, shown(args), res);
    } catch (err) {
      if (err instanceof RebaseConflictError) await recordCardConflict(worktree, headBefore, branch);
      throw err;
    }
  };
  /**
   * The rebase or merge runs in a throwaway worktree of the private repository (a failure never touches the card
   * worktree), then the result is fetched back and the card branch moves to it by compare-and-swap.
   */
  const moved = async (args: string[], how: 'rebased' | 'merged', env: Record<string, string>) => {
    let failure: unknown;
    const why = `${how === 'merged' ? 'merge' : 'rebase'} onto ${label} ${targetName}${dropAfter ? `, leaving out ${localOnly.length} local-only commit(s)` : ''}${opts.why ? ` (${opts.why})` : ''}`;
    // without a remote the base is a sha here: name the branch in the merge commit, as `git merge <branch>` does
    const runArgs =
      how === 'merged' && !remote
        ? ['merge', '--no-edit', '-m', `Merge branch '${baseBranch}'`, '--', target]
        : args;
    // the clone's own signing settings keep applying (the private repository has none); no LFS download for the trees
    const sig = await signingArgs(mr.clone);
    const signed = [...sig.conf, ...(sig.sign ? ['-c', 'commit.gpgsign=true'] : []), ...runArgs];
    const newSha = await withPrivateWorktree(mr, headBefore, async (pw) => {
      const r = await git(pw, signed, { env: { ...env, GIT_LFS_SKIP_SMUDGE: '1' } });
      if (r.exitCode !== 0) await failAndRecord(pw, args, r);
      const head = (await git(pw, ['rev-parse', 'HEAD'])).stdout.trim();
      if (!opts.signOff) return head;
      // detached at the result: sign off what the operation left, before it is brought back and the branch moves
      const id = { name: env.GIT_COMMITTER_NAME as string, email: env.GIT_COMMITTER_EMAIL as string };
      try {
        const s = await signOffRange(pw, { tip: head, exclude: [target, '--remotes=origin'], id });
        if (s.tip === head) return head;
        const u = await git(pw, ['update-ref', '--no-deref', 'HEAD', s.tip, head]);
        if (u.exitCode !== 0) await failAndRecord(pw, args, u);
        return s.tip;
      } catch (err) {
        if (err instanceof RebaseError) throw err;
        return await failAndRecord(pw, args, {
          stdout: '',
          stderr: `could not sign off the commits: ${String(err)}`,
          exitCode: 1,
        });
      }
    });
    if (!/^[0-9a-f]{40,64}$/.test(newSha))
      throw rebaseError(label, shown(args), {
        stdout: '',
        stderr: 'the result could not be read',
        exitCode: 128,
      });
    await rebaseSeams.beforeBringBack?.();
    const back = await bringBack(mr, newSha);
    if (back.exitCode !== 0) throw rebaseError(label, shown(args), back);
    const m = await moveBranchAt(
      worktree,
      branch,
      headBefore,
      why,
      () => git(worktree, ['checkout', '--detach', newSha]),
      async (r) => {
        failure = rebaseError(label, shown(args), r);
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
  const refuseDirty = async (args: string[]): Promise<void> => {
    const dirty = await dirtyTreeText(worktree);
    if (dirty) throw rebaseError(label, shown(args), { stdout: '', stderr: dirty, exitCode: 1 });
  };
  // Build ahead: only the card's own commits (after the base it was built on) are replayed; the base card's old commits
  // are left behind, also when that card was rewritten by its own update or its landing. A branch with merge commits of
  // its own (an earlier conflict resolution) is merged onto the base card's commit or onto origin's tip of the working
  // branch, so the resolution is kept and the same conflict does not come back; a rebuild (`noMerge`) rebases it with
  // its merges instead.
  if (opts.restack) {
    const from = opts.restack.from;
    const own = await run(['rev-list', '--merges', '--count', `${from}..${headBefore}`]);
    if (own.exitCode !== 0)
      throw rebaseError(label, shown(['rev-list', '--merges', '--count', `${from}..HEAD`]), own);
    const withMerges = own.stdout.trim() !== '0';
    if (withMerges && (opts.restack.ontoSha || !opts.restack.noMerge)) {
      await refuseDirty(['merge', '--no-edit', '--', target]);
      return moved(['merge', '--no-edit', '--', target], 'merged', { ...renv, ...authorEnv(renv) });
    }
    const args = withMerges
      ? ['rebase', '--rebase-merges', '--onto', target, from]
      : ['rebase', '--onto', target, from];
    await refuseDirty(args);
    return moved(args, 'rebased', renv);
  }
  // gate-fixes-4 F1: only the card's own commits are replayed onto origin's tip
  if (dropAfter) {
    await refuseDirty(['rebase', '--onto', target, dropAfter]);
    return moved(['rebase', '--onto', target, dropAfter], 'rebased', renv);
  }
  // A card branch with merge commits of its own is brought up to date with a merge: a plain rebase would drop those
  // merges and replay the card's commits, hitting the conflicts their resolution already settled.
  const mergeBase = (await run(['merge-base', target, headBefore])).stdout.trim();
  const merges = mergeBase
    ? (await run(['rev-list', '--merges', '--count', `${mergeBase}..${headBefore}`])).stdout.trim()
    : '0';
  if (merges !== '' && merges !== '0')
    return moved(['merge', '--no-edit', '--', target], 'merged', { ...renv, ...authorEnv(renv) });
  await refuseDirty(['rebase', target]);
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
  /**
   * GWP-67: origin's tip of the base already read (ls-remote) and fetched into the private repository for this handoff
   * (`ReviewRefs`); null: origin has no such branch. Skips this function's own private fetch and ls-remote.
   */
  known?: { originSha: string | null },
): Promise<LocalOnlyCommit[]> {
  if (!isSafeGitRef(baseBranch) || !(await hasRemote(worktree))) return [];
  const a = await originAuth(worktree, auth);
  if (a) await git(worktree, [...a.args, 'fetch', '--', 'origin', baseBranch], { env: a.env });
  const clone = await cloneRootOf(worktree);
  if (!clone) return [];
  // the check reads the private repository; the rebase below takes the same (re-entrant) lock
  return withMergeRepo(clone, async (mr) => {
    let sha: string | null;
    if (known) sha = known.originSha;
    else {
      if (a) await fetchOrigin(mr, [baseBranch], a);
      sha = await originTipStrictIn(mr, baseBranch, a ?? undefined).catch(() => null);
    }
    if (!sha || !(await hasCommitIn(mr, sha))) return [];
    const head = (await git(worktree, ['rev-parse', 'HEAD'])).stdout.trim();
    await ingestOrThrow(mr, head, 'the card branch', `origin/${baseBranch}`);
    const localTips: Record<string, string> = {};
    const lb = await revParse(worktree, `refs/heads/${baseBranch}`);
    if (lb) {
      await ingestOrThrow(mr, lb, `the local ${baseBranch} branch`, `origin/${baseBranch}`);
      localTips[baseBranch] = lb;
    }
    const found = await localOnlyCommits(worktree, head, sha, [baseBranch], {
      localTips,
      run: (args) => gitIn(mr, args),
    });
    if (found.length === 0) return [];
    const report: NonNullable<RebaseOpts['report']> = {};
    await rebaseOntoBase(worktree, baseBranch, commitAs, postAs, auth, { why, report });
    return report.dropped ?? [];
  });
}
