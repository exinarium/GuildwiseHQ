import { basename, join } from 'node:path';
import { type CommitAs, isSafeGitRef } from '@aom/shared';
import {
  type PlaceholderAside,
  placeholdersInTheWay,
  putPlaceholdersBack,
  setPlaceholdersAside,
} from '../adapters/sandbox-placeholders.ts';
import { mergeTreesOverPlaceholders } from './committed-placeholders.ts';
import { describePushRejection, isProtectedBranchRejection } from './gh.ts';
import {
  ambiguousMainMessage,
  git,
  gitOk,
  hasCommit,
  hasRemote,
  moveBranchAt,
  originAuth,
  originTip,
  resolveDefaultBranch,
  revParse,
  ruleBTip,
} from './git.ts';
import { type BoundPostAs, commitEnv, NoCommitIdentityError, requireCommitIdentity } from './identity.ts';
import { integrationBranchName, sweepIntegrationLeftovers } from './integration.ts';
import { type LocalOnlyCommit, localOnlyCommits, localOnlyRefusal } from './local-only.ts';
import {
  bringBack,
  cloneRootOf,
  commitMerge,
  fetchOrigin,
  gitIn,
  ingest,
  isAncestorIn,
  type MergeRepo,
  MergeRepoError,
  mergeTrees,
  originTipIn,
  type PushCredentials,
  pushFrom,
  revParseIn,
  withMergeRepo,
} from './merge-repo.ts';
import { knowClone, latestTip, recordTip } from './pushable-tips.ts';
import { withRepoLock } from './repo-lock.ts';
import { addSignOff } from './sign-off.ts';
import type { GitAuth } from './worktrees.ts';

/**
 * Merge the latest main branch first (docs/design/architect-and-workflows.md 2.5). Before the card's worktree is
 * created the runner merges `origin/<main>` into the working branch and pushes it, so every card branch is cut from a
 * working branch that already holds main. When that is not possible (a conflict, a protected or raced working branch)
 * the card branch takes the merge instead, inside the card's worktree: a conflict is left in place for the architect to
 * resolve, or aborted when nobody can resolve it. Nothing here is done by an agent.
 */

export interface SyncMainInput {
  repoPath: string;
  /** The repository's main branch; absent: the clone's default branch (`origin/HEAD`). */
  mainBranch?: string;
  workingBranch: string;
  /** The card ref: names the integration worktree and the merge commit. */
  ref: string;
  /** The runner's integration directory (a throwaway worktree is made below it). */
  integrationDir: string;
  auth?: GitAuth;
  /** Drops the app token the host refused for a push to `url` (one retry per push). */
  renew?: (url: string, rejected: string) => Promise<void>;
  /** The project's "Commit as" setting; absent: the repository's or the workstation's git identity. */
  commitAs?: CommitAs | null;
  /** This repository's entry of the project's post-as plan: with an app it is the app or nothing (fail closed). */
  postAs?: BoundPostAs | null;
  /** "Sign off commits (DCO)" is on for the repository: the merge commit carries the identity's `Signed-off-by`. */
  signOff?: boolean;
}

export type SyncMainOutcome =
  /** Nothing to do: no remote, no main or working branch to compare, or main is already in the working branch. */
  | { kind: 'nothing' }
  /** Main was merged into the working branch and pushed; the card branch is cut from it. */
  | { kind: 'merged_into_working'; commit: string; main: string }
  /** The working branch could not take it: merge main into the card branch once its worktree exists. */
  | {
      kind: 'needs_card_merge';
      reason: 'conflict' | 'protected' | 'push_failed';
      files: string[];
      main: string;
      /** With an app: what the host refused and the bypass or permission the app needs (absent otherwise). */
      report?: string;
    };

async function pushWorking(
  mr: MergeRepo,
  head: string,
  working: string,
  creds: PushCredentials,
): Promise<{ ok: true } | { ok: false; why: string; protectedBranch: boolean }> {
  // gate-fixes-2: by the sha the runner just made in the private merge repository
  const push = await pushFrom(mr, head, `refs/heads/${working}`, creds);
  if (push.exitCode === 0) return { ok: true };
  const why = (push.stderr || push.stdout).trim();
  return { ok: false, why, protectedBranch: isProtectedBranchRejection(why) };
}

/** Step 1 to 4 of the design: merge origin/main into origin/working and push (one retry when the branch moved). */
export async function syncMainIntoWorking(input: SyncMainInput): Promise<SyncMainOutcome> {
  const { repoPath, workingBranch: working } = input;
  if (!isSafeGitRef(working)) return { kind: 'nothing' };
  if (input.mainBranch !== undefined && !isSafeGitRef(input.mainBranch)) return { kind: 'nothing' };
  if (!(await hasRemote(repoPath))) return { kind: 'nothing' };
  return withRepoLock(repoPath, async (): Promise<SyncMainOutcome> => {
    // Unset: the remote's own default (never a guess between main and master; with two candidates nothing is merged).
    const main = input.mainBranch ?? (await resolveDefaultBranch(repoPath, { auth: input.auth })).branch;
    if (!main || main === working || !isSafeGitRef(main)) return { kind: 'nothing' };
    const env = commitEnv(await requireCommitIdentity(repoPath, input.commitAs, input.postAs));
    const message = `Merge ${main} into ${working}`;

    const attempt = async (): Promise<SyncMainOutcome | 'retry'> => {
      const fa = await originAuth(repoPath, input.auth);
      // the shared clone keeps its own view of origin current too (the card branch is cut from it right after)
      if (fa) await git(repoPath, [...fa.args, 'fetch', '--', 'origin', main, working], { env: fa.env });
      // D1: both sides come from origin into the runner's private merge repository, which makes the merge and pushes it
      return withMergeRepo(repoPath, async (mr): Promise<SyncMainOutcome | 'retry'> => {
        const fetched = fa
          ? await fetchOrigin(mr, [main, working], fa)
          : { stdout: '', stderr: 'no credentials for origin', exitCode: 1 };
        // A branch that is not on origin (yet) has nothing to sync; a failed fetch (offline) is not a reason to stop the shift.
        if (fetched.exitCode !== 0) return { kind: 'nothing' };
        // gate-fixes-2 Rule B: both tips from ls-remote (never refs/remotes, which an agent session can change), as shas
        const mainSha = await originTipIn(mr, main, fa ?? undefined);
        const workSha = await originTipIn(mr, working, fa ?? undefined);
        if (!mainSha || !workSha) return { kind: 'nothing' };
        if (await isAncestorIn(mr, mainSha, workSha)) return { kind: 'nothing' };

        // leftovers of an older runner's integration worktree
        await sweepIntegrationLeftovers({
          repoPath,
          dir: join(input.integrationDir, `${input.ref}-sync`),
          root: input.integrationDir,
          tempBranch: integrationBranchName(`${input.ref.toLowerCase()}-sync`),
        });
        const merged = await mergeTrees(mr, workSha, mainSha);
        if (merged.kind !== 'clean')
          return {
            kind: 'needs_card_merge',
            reason: 'conflict',
            files: merged.kind === 'conflict' ? merged.files : [],
            main: mainSha,
          };
        const commit = await commitMerge(mr, {
          tree: merged.tree,
          parents: [workSha, mainSha],
          message,
          ...(input.signOff ? { signOff: true } : {}),
          env,
        });
        const pushed = await pushWorking(mr, commit, working, {
          ...(input.auth ? { auth: input.auth } : {}),
          ...(input.renew ? { renew: input.renew } : {}),
          plan: input.postAs ? { repos: [input.postAs] } : null,
        });
        if (pushed.ok) {
          // a push from the clone moved its `origin/<working>`; the push here is made elsewhere, so fetch it
          if (fa) await git(repoPath, [...fa.args, 'fetch', '--', 'origin', working], { env: fa.env });
          return { kind: 'merged_into_working', commit, main: mainSha };
        }
        const app = input.postAs?.source === 'app' ? (input.postAs.app ?? null) : null;
        const report = app ? describePushRejection(pushed.why, app) : null;
        const extra = report ? { report } : {};
        if (pushed.protectedBranch)
          return { kind: 'needs_card_merge', reason: 'protected', files: [], main: mainSha, ...extra };
        // The working branch moved while we merged: fetch again and retry once; any other failure falls back.
        if (/non-fast-forward|fetch first|rejected|stale info/i.test(pushed.why)) return 'retry';
        return { kind: 'needs_card_merge', reason: 'push_failed', files: [], main: mainSha, ...extra };
      }).catch((err): SyncMainOutcome => {
        if (err instanceof MergeRepoError)
          return { kind: 'needs_card_merge', reason: 'push_failed', files: [], main: '' };
        throw err;
      });
    };

    try {
      const first = await attempt();
      if (first !== 'retry') return first;
      const second = await attempt();
      if (second !== 'retry') return second;
      const mainSha = await withMergeRepo(repoPath, (mr) => revParseIn(mr, `refs/remotes/origin/${main}`));
      return { kind: 'needs_card_merge', reason: 'push_failed', files: [], main: mainSha ?? '' };
    } catch (err) {
      if (err instanceof NoCommitIdentityError) throw err;
      return { kind: 'nothing' };
    }
  });
}

export type CardMergeOutcome =
  | { result: 'merged_into_card'; commit: string; main: string; notBack?: string[] }
  /** The merge is left in progress in the worktree. */
  | { result: 'conflict_in_card'; files: string[]; main: string; notBack?: string[] }
  /**
   * Path-limited edit: the merge conflicted in files the session cannot write (`outOfScope`), so it was undone; the worktree is
   * back at its pre-merge commit, clean, with no merge in progress.
   */
  | { result: 'aborted_out_of_scope'; files: string[]; outOfScope: string[]; main: string }
  | { result: 'up_to_date'; main: string };

/**
 * `git merge --no-ff origin/<main>` inside the card's worktree (step 5, and `aom git merge-main`). A conflict is left in
 * place (the files are listed); the caller aborts it when nobody can resolve it. The worktree must be clean.
 */
export async function mergeMainIntoCard(
  worktree: string,
  opts: {
    mainBranch?: string;
    /** gate-fixes-4 S4: the card's base branch; commits of the card only on its local copy (or main's) refuse the merge. */
    baseBranch?: string;
    ref: string;
    commitAs?: CommitAs | null;
    postAs?: BoundPostAs | null;
    auth?: GitAuth;
    /** "Sign off commits (DCO)" is on for the repository. */
    signOff?: boolean;
    /**
     * Path-limited edit: of the conflicted files (worktree-relative), the ones the session cannot write. Any: the merge is
     * undone (`aborted_out_of_scope`). Absent: a conflict is left in place as always.
     */
    scopeCheck?: (conflicted: string[]) => string[];
  },
): Promise<CardMergeOutcome | { error: string; detail?: string }> {
  let main = opts.mainBranch;
  if (!main) {
    const found = await resolveDefaultBranch(worktree, opts.auth ? { auth: opts.auth } : {});
    if (!found.branch && found.ambiguous.length > 1)
      return { error: ambiguousMainMessage(basename(worktree), found.ambiguous) };
    main = found.branch ?? undefined;
  }
  if (!main || !isSafeGitRef(main)) return { error: 'the main branch of this repository is not known' };
  // gate-fixes-2 Rule B: origin's tip of main from ls-remote, as a sha (never refs/remotes/origin/<main>)
  let target = main;
  if (await hasRemote(worktree)) {
    const a = await originAuth(worktree, opts.auth);
    if (a) await git(worktree, [...a.args, 'fetch', '--', 'origin', main], { env: a.env });
    const sha = await originTip(worktree, main, a ?? undefined).catch(() => null);
    if (sha && (await hasCommit(worktree, sha))) target = sha;
    // gate-fixes-4 S4: a card branch carrying commits only on the clone's local base branch (or local main) is not
    // merged: the merge would make them card content
    const head = (await git(worktree, ['rev-parse', '--verify', '-q', 'HEAD'])).stdout.trim();
    const local: LocalOnlyCommit[] = [];
    if (head && target !== main) local.push(...(await localOnlyCommits(worktree, head, target, [main])));
    const base = opts.baseBranch;
    if (head && base && base !== main && isSafeGitRef(base)) {
      if (a) await git(worktree, [...a.args, 'fetch', '--', 'origin', base], { env: a.env });
      const baseSha = await ruleBTip(worktree, base, a ?? undefined);
      if (baseSha)
        for (const c of await localOnlyCommits(worktree, head, baseSha, [base]))
          if (!local.some((x) => x.sha === c.sha)) local.push(c);
    }
    if (local.length)
      return { error: `the latest main was not merged: ${localOnlyRefusal(base ?? main, local)}` };
  }
  const clone = await cloneRootOf(worktree);
  if (!clone) return { error: 'the card worktree is not in a git clone' };
  // D1: the merge is made in the runner's private merge repository. Origin's tip comes from origin, the card head from
  // the shared clone through upload-pack; the card branch then moves to the result by compare-and-swap.
  return withMergeRepo(clone, async (mr): Promise<CardMergeOutcome | { error: string; detail?: string }> => {
    let mainSha: string | null = null;
    if (await hasRemote(worktree)) {
      const a = await originAuth(worktree, opts.auth);
      if (a) await fetchOrigin(mr, [main], a);
      mainSha = await originTipIn(mr, main, a ?? undefined);
    }
    if (!mainSha) {
      const local = await revParse(worktree, target);
      if (local && (await ingest(mr, local, { what: `the ${main} branch` })).ok) mainSha = local;
    }
    if (!mainSha) return { error: `the main branch '${main}' does not exist in this repository` };
    return mergeSourceIn(worktree, mr, mainSha, {
      ...opts,
      message: `Merge ${main} into the card branch`,
      what: `origin's ${main}`,
      moveWhy: `merge ${main} ${mainSha.slice(0, 7)} into the card branch`,
      notBrought: 'the latest main could not be brought in',
      notUndone: 'the merge of main could not be undone cleanly',
    });
  });
}

interface MergeSourceOpts {
  commitAs?: CommitAs | null;
  postAs?: BoundPostAs | null;
  signOff?: boolean;
  scopeCheck?: (conflicted: string[]) => string[];
  /** The merge commit's message. */
  message: string;
  /** What is merged, in messages ("origin's main"). */
  what: string;
  /** Why the branch moves (the ref log). */
  moveWhy: string;
  notBrought: string;
  notUndone: string;
}

/**
 * The merge of `mainSha` (already in the private merge repository) into the card branch checked out in `worktree`: a
 * clean merge is made in the private repository and the branch moves by compare-and-swap; a conflict is replayed in
 * the worktree with `git merge --no-ff` and left there; a conflict outside the write scope is undone.
 */
async function mergeSourceIn(
  worktree: string,
  mr: MergeRepo,
  mainSha: string,
  opts: MergeSourceOpts,
): Promise<CardMergeOutcome | { error: string; detail?: string }> {
  const head = (await git(worktree, ['rev-parse', '--verify', '-q', 'HEAD'])).stdout.trim();
  // no `recorded` pin: nothing is pushed here, and an architect may merge on commits of its own shift that are not
  // recorded yet (the sha is still pinned: fetched by sha). The record rule applies again at completion.
  if (head) {
    const got = await ingest(mr, head, { what: 'the card branch' });
    if (!got.ok) return { error: `the card branch was not merged: ${got.reason}` };
    if (await isAncestorIn(mr, mainSha, head)) return { result: 'up_to_date', main: mainSha };
  }
  // Resolved before git runs: a selected app that cannot mint throws AppIdentityError and nothing is merged.
  const env = commitEnv(await requireCommitIdentity(worktree, opts.commitAs, opts.postAs));
  const message = opts.message;
  // gate-fixes-2 Rework 1 (B3): the branch moves by compare-and-swap from the head read here; the result is recorded
  // only when that head was the branch's latest record
  const branch = (await git(worktree, ['symbolic-ref', '--quiet', '--short', 'HEAD'])).stdout.trim();
  if (!branch || !isSafeGitRef(branch) || !head) return { error: 'the card worktree is not on a branch' };
  await knowClone(worktree);
  const trustedBefore = (await latestTip(worktree, `refs/heads/${branch}`))?.sha === head;
  const tm = await mergeTreesOverPlaceholders(mr, head, mainSha);
  if (tm.kind === 'error') return { error: `git merge ${mainSha} failed: ${tm.message.slice(0, 300)}` };
  if (tm.kind === 'clean') {
    const result = await commitMerge(mr, {
      tree: tm.tree,
      parents: [head, mainSha],
      message,
      ...(opts.signOff ? { signOff: true } : {}),
      env,
    });
    const back = await bringBack(mr, result);
    if (back.exitCode !== 0)
      return {
        error: `the card branch was not moved: ${(back.stderr || back.stdout).trim().slice(0, 300)}`,
      };
    // the sandbox's empty placeholders at protected names the merge adds are taken out of git's way (only those)
    const way = await placeholdersInTheWay(worktree, head, result, (args) => gitIn(mr, args));
    if (way.blocked.length) return { error: placeholderBlockedReason(opts.what, way.blocked) };
    const set = setPlaceholdersAside(worktree, way.aside);
    if (set.failed.length)
      return {
        error: `${placeholderStuckReason(opts.what, set.failed)}${notBackText(set.notBack ?? [])}`,
      };
    return withPlaceholdersBack(worktree, set.aside, async (putBack) => {
      const moved = await moveBranchAt(
        worktree,
        branch,
        head,
        opts.moveWhy,
        () => git(worktree, ['merge', '--ff-only', result]),
      );
      const notBack = putBack();
      if (!moved.ok) {
        const raw = moved.opFailed ? (moved.opFailed.stderr || moved.opFailed.stdout).trim() : '';
        return {
          error: `the card branch was not moved: ${raw ? mergeWriteFailure(raw) : moved.reason}${notBackText(notBack)}`,
          ...(raw ? { detail: raw } : {}),
        };
      }
      if (trustedBefore) await recordTip(worktree, `refs/heads/${branch}`, moved.sha, 'merged');
      return {
        result: 'merged_into_card',
        commit: moved.sha,
        main: mainSha,
        ...(notBack.length ? { notBack } : {}),
      };
    });
  }
  // A conflict is left in the worktree for the agent to resolve (on its branch): the merge stops before it moves
  // anything, and the commit that resolves it is the session's own (recorded at its shift end, Rule D).
  const back = await bringBack(mr, mainSha);
  if (back.exitCode !== 0)
    return {
      error: `${opts.notBrought}: ${(back.stderr || back.stdout).trim().slice(0, 300)}`,
    };
  // a conflict-free retry here makes a merge commit in the worktree: signed with the author of `env` when asked
  const signed =
    opts.signOff && env.GIT_AUTHOR_NAME && env.GIT_AUTHOR_EMAIL
      ? addSignOff(message, { name: env.GIT_AUTHOR_NAME, email: env.GIT_AUTHOR_EMAIL })
      : message;
  // names absent at head and present at the tip: their empty placeholders are taken out of the merge's way
  const way = await placeholdersInTheWay(worktree, head, mainSha, (args) => gitIn(mr, args));
  if (way.blocked.length) return { error: placeholderBlockedReason(opts.what, way.blocked) };
  const set = setPlaceholdersAside(worktree, way.aside);
  if (set.failed.length)
    return {
      error: `${placeholderStuckReason(opts.what, set.failed)}${notBackText(set.notBack ?? [])}`,
    };
  return withPlaceholdersBack(worktree, set.aside, async (putBack) => {
    const again = await git(worktree, ['merge', '--no-ff', '-m', signed, mainSha], { env });
    if (again.exitCode === 0) {
      const notBack = putBack();
      return {
        result: 'merged_into_card',
        commit: await gitOk(worktree, ['rev-parse', 'HEAD']),
        main: mainSha,
        ...(notBack.length ? { notBack } : {}),
      };
    }
    const files = (await git(worktree, ['diff', '--name-only', '--diff-filter=U'])).stdout
      .split('\n')
      .filter(Boolean);
    if (files.length === 0) {
      // Not a content conflict: nothing is left half done.
      await git(worktree, ['merge', '--abort']);
      const notBack = putBack();
      const raw = (again.stderr || again.stdout).trim();
      return {
        error: `${opts.what} (${mainSha.slice(0, 7)}) was not merged: ${mergeWriteFailure(raw)}${notBackText(notBack)}`,
        detail: raw,
      };
    }
    // path-limited edit: a conflict in a file the session cannot write is never handed to it; the merge is undone and the
    // worktree checked to be exactly as before
    const outOfScope = opts.scopeCheck ? opts.scopeCheck(files) : [];
    if (outOfScope.length) {
      const undone = await undoMerge(worktree, head);
      const notBack = putBack();
      if (undone)
        return { error: `${opts.notUndone}: ${undone}${notBackText(notBack)}` };
      return { result: 'aborted_out_of_scope', files, outOfScope, main: mainSha };
    }
    const notBack = putBack();
    return { result: 'conflict_in_card', files, main: mainSha, ...(notBack.length ? { notBack } : {}) };
  });
}

/**
 * Merges one commit of the clone (kept at a ref there, such as the upload commit of a later game upload) into the card
 * branch checked out in `worktree`, the same way as `mergeMainIntoCard` merges main: clean, left for the agent
 * (`conflict_in_card`), already contained (`up_to_date`) or undone (`aborted_out_of_scope`).
 */
export async function mergeCommitIntoCard(
  worktree: string,
  opts: {
    sourceSha: string;
    /** What is merged, in messages. */
    label: string;
    message: string;
    commitAs?: CommitAs | null;
    postAs?: BoundPostAs | null;
    signOff?: boolean;
    scopeCheck?: (conflicted: string[]) => string[];
  },
): Promise<CardMergeOutcome | { error: string; detail?: string }> {
  const clone = await cloneRootOf(worktree);
  if (!clone) return { error: 'the card worktree is not in a git clone' };
  return withMergeRepo(clone, async (mr): Promise<CardMergeOutcome | { error: string; detail?: string }> => {
    const got = await ingest(mr, opts.sourceSha, { what: opts.label });
    if (!got.ok) return { error: `${opts.label} could not be read: ${got.reason}` };
    const { sourceSha, label, ...rest } = opts;
    return mergeSourceIn(worktree, mr, sourceSha, {
      ...rest,
      what: label,
      moveWhy: `merge ${label} ${sourceSha.slice(0, 7)} into the card branch`,
      notBrought: `${label} could not be brought in`,
      notUndone: `the merge of ${label} could not be undone cleanly`,
    });
  });
}

/**
 * Runs `fn` with `aside` already set aside and puts the placeholders back on every exit (a return or a throw), once.
 * `putBack()` may be called earlier by `fn` (the result is kept). A name that cannot be put back after a throw is added
 * to the error's message.
 */
export async function withPlaceholdersBack<T>(
  cwd: string,
  aside: PlaceholderAside[],
  fn: (putBack: () => string[]) => Promise<T>,
): Promise<T> {
  let notBack: string[] | null = null;
  const putBack = (): string[] => {
    notBack ??= putPlaceholdersBack(cwd, aside);
    return notBack;
  };
  try {
    return await fn(putBack);
  } catch (err) {
    const left = putBack();
    if (left.length)
      throw new Error(`${err instanceof Error ? err.message : String(err)}${notBackText(left)}`, {
        cause: err,
      });
    throw err;
  } finally {
    putBack();
  }
}

/**
 * `git merge --abort` in the worktree, then checks that nothing of the merge is left: HEAD is `head` again, no MERGE_HEAD, no
 * unmerged file, no change to a tracked file. Null when all holds, else what does not.
 */
export async function undoMerge(worktree: string, head: string): Promise<string | null> {
  const r = await git(worktree, ['merge', '--abort']);
  if (r.exitCode !== 0) return `git merge --abort failed: ${(r.stderr || r.stdout).trim().slice(0, 300)}`;
  const now = (await git(worktree, ['rev-parse', '--verify', '-q', 'HEAD'])).stdout.trim();
  if (now !== head) return `HEAD is ${now.slice(0, 12) || 'gone'}, not ${head.slice(0, 12)}`;
  if (await mergeInProgress(worktree)) return 'a merge is still in progress';
  const unmerged = (await git(worktree, ['diff', '--name-only', '--diff-filter=U'])).stdout.trim();
  if (unmerged) return `files are still unmerged: ${unmerged.split('\n').slice(0, 5).join(', ')}`;
  const status = (await git(worktree, ['status', '--porcelain', '--untracked-files=no'])).stdout.trim();
  if (status) return `the worktree is not clean: ${status.split('\n').slice(0, 5).join(', ')}`;
  return null;
}

/**
 * One clean clause for git's failure to write a merge into the work copy (never git's own text, which goes to the runner
 * log): the untracked files in the way are named, anything else points at the log.
 */
export function mergeWriteFailure(gitText: string): string {
  if (/untracked working tree files would be (overwritten|removed)/.test(gitText)) {
    const paths = gitText
      .split('\n')
      .filter((l) => /^\t/.test(l))
      .map((l) => l.trim())
      .filter(Boolean);
    const named =
      paths.length > 10 ? `${paths.slice(0, 10).join(', ')} and ${paths.length - 10} more` : paths.join(', ');
    return `it adds ${named || 'files'}, which ${paths.length === 1 ? 'is an untracked file' : 'are untracked files'} in your work copy: move or commit ${paths.length === 1 ? 'it' : 'them'}, then run the command again`;
  }
  return 'git could not write the merge into the work copy (the details are in the runner log)';
}

/** The clause appended when placeholders could not be put back (none: empty). */
export const notBackText = (names: string[]): string =>
  names.length
    ? `; the placeholder for ${names.map((n) => `\`${n}\``).join(', ')} could not be put back`
    : '';

/** One line naming the protected names, for a reason. */
export const protectedNamesText = (names: string[]): string =>
  `the protected name${names.length > 1 ? 's' : ''} ${names.map((n) => `\`${n}\``).join(', ')}`;

/** The reason when something other than the sandbox's empty placeholder stands at a protected name the merge adds. */
export const placeholderBlockedReason = (what: string, names: string[]): string =>
  `${what} adds files under ${protectedNamesText(names)}, where your work copy already has a file or folder of its own; move it away and run the command again`;

/** The reason when the sandbox's empty placeholder at a protected name the merge adds could not be taken away. */
export const placeholderStuckReason = (what: string, names: string[]): string =>
  `${what} adds files under ${protectedNamesText(names)}, and the sandbox's empty placeholder there could not be moved out of the way`;

/** Is a merge in progress in the worktree (conflicted or waiting for `git commit`)? */
export async function mergeInProgress(worktree: string): Promise<boolean> {
  return (await git(worktree, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).exitCode === 0;
}

export const abortMerge = async (worktree: string): Promise<void> => {
  await git(worktree, ['merge', '--abort']);
};
