import { type CommitAs, isSafeGitRef, unfinishedMergeSteps } from '@aom/shared';
import {
  type PlaceholderAside,
  placeholdersInTheWay,
  putPlaceholdersBack,
  SANDBOX_STUB_NAMES,
  setPlaceholdersAside,
  withWorktreeHeld,
} from '../adapters/sandbox-placeholders.ts';
import { mergeTreesOverPlaceholders } from './committed-placeholders.ts';
import { type GitResult, git, hasRemote, moveBranchAt, originAuth } from './git.ts';
import {
  AppIdentityError,
  type BoundPostAs,
  commitEnv,
  identityErrorWire,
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
  originRefsIn,
  withMergeRepo,
} from './merge-repo.ts';
import { knowClone, latestTip, recordTip } from './pushable-tips.ts';
import { abortInProgress, dirtyTreeText, rebaseInProgress } from './rebase.ts';
import {
  mergeInProgress,
  mergeMainIntoCard,
  mergeWriteFailure,
  notBackText,
  placeholderBlockedReason,
  placeholderStuckReason,
  undoMerge,
} from './sync-main.ts';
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
  | {
      result: 'failed';
      /** One line, never git's own text. */
      reason: string;
      from?: string;
      tip?: string;
      /** Protected names that collided (their placeholders taken aside and put back, or something else in the way). */
      protectedNames?: string[];
      /** Raw git text for the runner log only; never shown to an agent. */
      detail?: string;
      /** With `protectedNames`: `blocked` (no placeholder was touched) or `aside` (placeholders were set aside). */
      placeholders?: 'blocked' | 'aside';
      /** Placeholders that could not be put back (still missing from the work copy). */
      notBack?: string[];
      /** The worktree was not left as before (what is left, for the log and the stop line). */
      notAsBefore?: string;
    };

export interface BranchUpdateOpts {
  /** The project's working branch (origin's tip of it is merged). */
  workingBranch: string;
  commitAs?: CommitAs | null;
  postAs?: BoundPostAs | null;
  auth?: GitAuth;
  /** "Sign off commits (DCO)" is on for the repository: the merge commit carries the identity's `Signed-off-by`. */
  signOff?: boolean;
  /** Ends the reflog line of the move; default `(before the build shift)`. */
  reflogReason?: string;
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
  // the sandbox placeholders mergeInPrivate took out of git's way: put back on every exit where their name is absent
  const holder: { aside: PlaceholderAside[] } = { aside: [] };
  try {
    outcome = await mergeInPrivate(clone, worktree, branch, head, working, a, opts, holder);
  } catch (err) {
    if (err instanceof AppIdentityError || err instanceof NoCommitIdentityError)
      outcome = { result: 'failed', reason: err.message.slice(0, 400), from: head };
    else
      outcome = {
        result: 'failed',
        reason: `the update stopped on an unexpected error ${SEE_LOG}`,
        from: head,
        detail: (err instanceof Error ? err.message : String(err)).slice(0, 600),
      };
  }
  if (outcome.result === 'merged') {
    putPlaceholdersBack(worktree, holder.aside); // the names exist now: nothing is put back
    return outcome;
  }
  // Postcondition on every other exit: the branch and the worktree are exactly as before. The placeholders go back
  // after the clean-up (git clean may leave an empty folder at a name, which counts as absent).
  const left = await restoreAsBefore(worktree, branch, head, untrackedBefore);
  const missing = [
    ...(outcome.result === 'failed' ? (outcome.notBack ?? []) : []),
    ...putPlaceholdersBack(worktree, holder.aside),
  ];
  const notBack = notBackText(missing);
  if ((left || notBack) && outcome.result !== 'failed')
    return {
      result: 'failed',
      reason: oneLine(`the worktree was not left as before: ${left ?? ''}${notBack}`),
      from: head,
      ...(missing.length ? { notBack: missing } : {}),
      ...(left ? { notAsBefore: left } : {}),
    };
  if (outcome.result === 'failed')
    return {
      ...outcome,
      reason: oneLine(`${outcome.reason}${left ? `; ${left}` : ''}${notBack}`).slice(0, 480),
      ...(missing.length ? { notBack: missing } : {}),
      ...(left ? { notAsBefore: left } : {}),
    };
  return outcome;
}

/** The tail of a clean reason whose git text goes to the runner log. */
const SEE_LOG = '(the details are in the runner log)';

const oneLine = (text: string): string => text.replace(/\s*\n\s*/g, ' ');

/** Why the move of the card branch failed, in one clean line; git's own text goes to `detail` (the runner log). */
function moveFailureReason(moved: { reason: string; opFailed?: GitResult }): {
  reason: string;
  detail?: string;
} {
  if (moved.opFailed) {
    const raw = (moved.opFailed.stderr || moved.opFailed.stdout).trim();
    return { reason: mergeWriteFailure(raw), detail: raw };
  }
  if (/^could not detach/.test(moved.reason))
    return {
      reason: 'git could not move the branch (the details are in the runner log)',
      detail: moved.reason,
    };
  return { reason: moved.reason };
}

async function mergeInPrivate(
  clone: string,
  worktree: string,
  branch: string,
  head: string,
  working: string,
  a: { args: string[]; env: Record<string, string> } | null,
  opts: BranchUpdateOpts,
  holder: { aside: PlaceholderAside[] },
): Promise<BranchUpdateOutcome> {
  return withMergeRepo(clone, async (mr): Promise<BranchUpdateOutcome> => {
    if (a) {
      const fetched = await fetchOrigin(mr, [working], a);
      if (fetched.exitCode !== 0)
        return {
          result: 'failed',
          reason: `origin's ${working} could not be fetched ${SEE_LOG}`,
          from: head,
          detail: (fetched.stderr || fetched.stdout).trim().slice(0, 600),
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
        reason: `the card branch could not be read ${SEE_LOG}`,
        from: head,
        tip,
        detail: got.reason,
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
    const tm = await mergeTreesOverPlaceholders(mr, head, tip);
    // A conflict: nothing is brought into the card worktree (no merge there, no markers, no new files).
    if (tm.kind === 'conflict') return { result: 'conflict', from: head, tip, files: tm.files };
    if (tm.kind === 'error')
      return {
        result: 'failed',
        reason: /good GPG signature/.test(tm.message)
          ? `origin's ${working} (${short(tip)}) does not have a good signature`
          : `the merge could not be made ${SEE_LOG}`,
        from: head,
        tip,
        detail: tm.message.slice(0, 600),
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
        reason: `the merge could not be brought back into the clone ${SEE_LOG}`,
        from: head,
        tip,
        detail: (back.stderr || back.stdout).trim().slice(0, 600),
      };
    // the sandbox's empty placeholders at protected names the merge adds are taken out of git's way (only those)
    const way = await placeholdersInTheWay(worktree, head, result, (args) => gitIn(mr, args));
    if (way.blocked.length)
      return {
        result: 'failed',
        reason: placeholderBlockedReason(`origin's ${working}`, way.blocked),
        from: head,
        tip,
        protectedNames: way.blocked,
        placeholders: 'blocked',
      };
    const set = setPlaceholdersAside(worktree, way.aside);
    if (set.failed.length)
      return {
        result: 'failed',
        reason: placeholderStuckReason(`origin's ${working}`, set.failed),
        from: head,
        tip,
        protectedNames: set.failed,
        placeholders: 'aside',
        ...(set.notBack?.length ? { notBack: set.notBack } : {}),
      };
    holder.aside = set.aside;
    if (updateBranchSeams.beforeMove) await updateBranchSeams.beforeMove();
    const moved = await moveBranchAt(
      worktree,
      branch,
      head,
      `merge origin's ${working} ${short(tip)} into the card branch ${opts.reflogReason ?? '(before the build shift)'}`,
      () => git(worktree, ['merge', '--ff-only', result]),
    );
    if (!moved.ok) {
      const why = moveFailureReason(moved);
      return {
        result: 'failed',
        reason: `the card branch was not moved: ${why.reason}`,
        from: head,
        tip,
        ...(set.aside.length
          ? { protectedNames: set.aside.map((x) => x.name), placeholders: 'aside' as const }
          : {}),
        ...(why.detail ? { detail: why.detail } : {}),
      };
    }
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

/**
 * `aom git update-branch [--resolve | --abort]`: the builder's in-shift update of the card branch with origin's working
 * branch (`prepare.updateBranchCommand`). Every git step runs in the runner process, outside the agent's box, so folders
 * that are read-only there (`scripts/`, `package.json`, ...) do not matter.
 * - `update`: {@link mergeWorkingIntoCard}, the build-start update; a conflict touches nothing and lists the files.
 * - `resolve`: `mergeMainIntoCard` with the working branch as main; the runner writes every file that merges cleanly and
 *   leaves only the conflicted ones (each one the box can write, else the merge is undone).
 * - `abort`: undoes a merge or rebase in progress, and checks nothing of it is left. Untracked files are never removed.
 */
export type UpdateBranchMode = 'update' | 'resolve' | 'abort';

export interface UpdateBranchCommandContext {
  worktree: string;
  /** Origin's branch the card branch is brought up to date with (`prepare.updateBranchCommand.workingBranch`). */
  workingBranch: string;
  ref: string;
  commitAs?: CommitAs | null;
  postAs?: BoundPostAs | null;
  auth?: GitAuth;
  signOff?: boolean;
  /** A path-limited session: of the files given, the ones outside the write scope its box started with. */
  scopeCheck?: (files: string[]) => string[];
  /** The merge in progress is the runner's `--resolve` merge, so `aom git verify-merge` finishes it. */
  merging?: boolean;
}

export interface UpdateBranchCommandResult {
  reply: { ok: true; message: string } | { ok: false; error: string };
  /** The branch moved (`from` → `to`, containing origin's `tip`). */
  moved?: { from: string; to: string; tip: string };
  /** `--resolve` left the merge of `tip` in progress for the builder. */
  merging?: { from: string; tip: string };
  /** `--abort` undid a merge or rebase. */
  aborted?: boolean;
  /** Raw git text of a failure, for the runner log only (never in the reply). */
  logDetail?: string;
}

export const UPDATE_BRANCH_REFLOG = '(aom git update-branch)';

/** Of `files`, the ones the agent's box cannot write: under a protected name at the root, or outside the write scope. */
export function boxCannotWrite(files: string[], scopeCheck?: (files: string[]) => string[]): string[] {
  const outside = new Set(scopeCheck ? scopeCheck(files) : []);
  return files.filter((f) => SANDBOX_STUB_NAMES.includes(f.split('/')[0] ?? '') || outside.has(f));
}

const listed = (files: string[]): string => {
  const shown = files.slice(0, 30).join(', ');
  return files.length > 30 ? `${shown} and ${files.length - 30} more` : shown;
};

const notWritableText = (files: string[]): string =>
  `You cannot edit ${listed(files)} in this box, so this conflict cannot be resolved in this shift. Carry on on the branch as it is and say so in your handoff note.`;

const ABORT_UNDOES_IT = ' `aom git update-branch --abort` undoes it.';

/** The steps for a merge in progress: the command is offered here (else it was refused before), verify-merge when ours. */
const mergeInProgressHint = (merging?: boolean): string => {
  const steps = unfinishedMergeSteps({ abort: true, verify: !!merging });
  return ` ${steps.charAt(0).toUpperCase()}${steps.slice(1)}.`;
};

/**
 * The stop line of an update that collided with protected names, worded for what happened: (a) nothing was touched,
 * (b) placeholders were set aside and are back, (c) something was left (a placeholder not put back, or a work copy that
 * is not as before).
 */
export function protectedNamesStopLine(
  r: Extract<BranchUpdateOutcome, { result: 'failed' }>,
  workingBranch: string,
): string {
  const head = `The card branch was not updated with origin's ${workingBranch}${r.tip ? ` (${short(r.tip)})` : ''}: ${r.reason}.`;
  const from = short(r.from ?? '');
  const quoted = (names: string[]): string => names.map((n) => `\`${n}\``).join(', ');
  if (r.placeholders === 'blocked')
    return `${head} Nothing was changed: the branch is still on ${from} and the work copy is as it was.`;
  const missing = r.notBack ?? [];
  if (missing.length || r.notAsBefore) {
    const parts = [head];
    if (r.notAsBefore) parts.push('The work copy was not left as before: check `git status` first.');
    else parts.push(`The branch is still on ${from}.`);
    if (missing.length)
      parts.push(
        `The placeholder for ${quoted(missing)} is missing from the work copy: if a later command fails because it is missing, ask DevOps (\`aom devops\`) to put an empty file back at that name.`,
      );
    return parts.join(' ');
  }
  return `${head} Nothing was changed: the branch is still on ${from} and the work copy is as it was, with the placeholder for ${quoted(r.protectedNames ?? [])} in place.`;
}

export async function updateBranchInShift(
  ctx: UpdateBranchCommandContext,
  mode: UpdateBranchMode,
): Promise<UpdateBranchCommandResult> {
  if (mode === 'abort') return abortUpdate(ctx.worktree);
  if (mode === 'resolve') return resolveUpdate(ctx);
  const w = ctx.workingBranch;
  const r = await mergeWorkingIntoCard(ctx.worktree, {
    workingBranch: w,
    ...(ctx.commitAs ? { commitAs: ctx.commitAs } : {}),
    ...(ctx.postAs ? { postAs: ctx.postAs } : {}),
    ...(ctx.auth ? { auth: ctx.auth } : {}),
    ...(ctx.signOff ? { signOff: true } : {}),
    reflogReason: UPDATE_BRANCH_REFLOG,
  });
  if (r.result === 'up_to_date')
    return {
      reply: {
        ok: true,
        message: `The card branch already contains origin's ${w} (${short(r.tip)}): nothing to do.`,
      },
    };
  if (r.result === 'merged')
    return {
      reply: {
        ok: true,
        message: `Brought the card branch up to date with origin's ${w} (${short(r.tip)}): moved from ${short(r.from)} to ${short(r.to)}.`,
      },
      moved: { from: r.from, to: r.to, tip: r.tip },
    };
  if (r.result === 'conflict') {
    const blocked = boxCannotWrite(r.files, ctx.scopeCheck);
    return {
      reply: {
        ok: true,
        message:
          `Merging origin's ${w} (${short(r.tip)}) conflicts in: ${listed(r.files)}. Nothing was changed: the branch is still on ${short(r.from)} and the work copy is as it was. ` +
          (blocked.length
            ? notWritableText(blocked)
            : 'To resolve it run `aom git update-branch --resolve`.'),
      },
    };
  }
  const detail = r.detail ? { logDetail: r.detail } : {};
  if (r.protectedNames?.length)
    return { reply: { ok: false, error: protectedNamesStopLine(r, w) }, ...detail };
  let error = `The card branch was not brought up to date with origin's ${w}: ${r.reason}.`;
  if (/merge is in progress/.test(r.reason)) error += mergeInProgressHint(ctx.merging);
  else if (/rebase is in progress/.test(r.reason)) error += ABORT_UNDOES_IT;
  else if (/uncommitted changes/.test(r.reason)) error += ' Commit your work first.';
  return { reply: { ok: false, error }, ...detail };
}

/** A note for a placeholder that could not be put back after a merge (none: empty). */
const missingPlaceholderText = (names?: string[]): string =>
  names?.length
    ? ` The placeholder for ${names.map((n) => `\`${n}\``).join(', ')} could not be put back: if a later command fails because it is missing, ask DevOps (\`aom devops\`).`
    : '';

async function resolveUpdate(ctx: UpdateBranchCommandContext): Promise<UpdateBranchCommandResult> {
  const wt = ctx.worktree;
  const w = ctx.workingBranch;
  const fail = (error: string): UpdateBranchCommandResult => ({ reply: { ok: false, error } });
  if (!isSafeGitRef(w)) return fail(`the working branch name ${JSON.stringify(w)} is not safe`);
  if (await rebaseInProgress(wt))
    return fail(`A rebase is in progress in the card worktree.${ABORT_UNDOES_IT}`);
  if (await mergeInProgress(wt))
    return fail(`A merge is in progress in the card worktree.${mergeInProgressHint(ctx.merging)}`);
  if (await dirtyTreeText(wt))
    return fail('The card worktree has uncommitted changes to tracked files: commit your work first.');
  const head = (await git(wt, ['rev-parse', '--verify', '-q', 'HEAD'])).stdout.trim();
  if (!head) return fail('the card branch has no commit');
  let r: Awaited<ReturnType<typeof mergeMainIntoCard>>;
  try {
    r = await withWorktreeHeld(wt, 'update', () =>
      mergeMainIntoCard(wt, {
        mainBranch: w,
        baseBranch: w,
        ref: ctx.ref,
        ...(ctx.commitAs ? { commitAs: ctx.commitAs } : {}),
        ...(ctx.postAs ? { postAs: ctx.postAs } : {}),
        ...(ctx.auth ? { auth: ctx.auth } : {}),
        ...(ctx.signOff ? { signOff: true } : {}),
        scopeCheck: (files) => boxCannotWrite(files, ctx.scopeCheck),
      }),
    );
  } catch (err) {
    const wire = identityErrorWire(err);
    if (wire) return fail(wire);
    throw err;
  }
  if ('error' in r) return { ...fail(r.error), ...(r.detail ? { logDetail: r.detail } : {}) };
  if (r.result === 'up_to_date')
    return {
      reply: {
        ok: true,
        message: `The card branch already contains origin's ${w} (${short(r.main)}): nothing to do.`,
      },
    };
  if (r.result === 'merged_into_card')
    return {
      reply: {
        ok: true,
        message: `Brought the card branch up to date with origin's ${w} (${short(r.main)}): moved from ${short(head)} to ${short(r.commit)}.${missingPlaceholderText(r.notBack)}`,
      },
      moved: { from: head, to: r.commit, tip: r.main },
    };
  if (r.result === 'aborted_out_of_scope')
    return fail(
      `Merging origin's ${w} (${short(r.main)}) conflicts in: ${listed(r.files)}. The merge was undone: the branch is still on ${short(head)}. ${notWritableText(r.outOfScope)}`,
    );
  return {
    reply: {
      ok: true,
      message: `The merge of origin's ${w} (${short(r.main)}) is started and conflicts in: ${listed(r.files)}. Every other file is merged. Fix them (keep both sides' intent), \`git add\` them, \`git commit --no-edit\`, then \`aom git verify-merge\`.${ABORT_UNDOES_IT}${missingPlaceholderText(r.notBack)}`,
    },
    merging: { from: head, tip: r.main },
  };
}

async function abortUpdate(wt: string): Promise<UpdateBranchCommandResult> {
  const fail = (error: string): UpdateBranchCommandResult => ({ reply: { ok: false, error } });
  if (await mergeInProgress(wt)) {
    const head = (await git(wt, ['rev-parse', '--verify', '-q', 'HEAD'])).stdout.trim();
    const left = await withWorktreeHeld(wt, 'update', () => undoMerge(wt, head));
    if (left) return fail(`The merge could not be undone cleanly: ${left}`);
    return {
      reply: {
        ok: true,
        message: `The merge was undone: the branch is on ${short(head)} again, with nothing in progress.`,
      },
      aborted: true,
    };
  }
  if (await rebaseInProgress(wt)) {
    const problems = await withWorktreeHeld(wt, 'update', () => abortInProgress(wt));
    if (problems) return fail(`The rebase could not be undone: ${problems}`);
    const on = (await git(wt, ['symbolic-ref', '--quiet', '--short', 'HEAD'])).stdout.trim();
    if (!on) return fail('The rebase was aborted, but the worktree is not on a branch');
    const status = (await git(wt, ['status', '--porcelain', '--untracked-files=no'])).stdout.trim();
    if (status)
      return fail(
        `The rebase was aborted, but tracked files are changed: ${status.split('\n').slice(0, 5).join(', ')}`,
      );
    const head = (await git(wt, ['rev-parse', '--verify', '-q', 'HEAD'])).stdout.trim();
    return {
      reply: {
        ok: true,
        message: `The rebase was undone: ${on} is on ${short(head)} again, with nothing in progress.`,
      },
      aborted: true,
    };
  }
  return { reply: { ok: true, message: 'No merge or rebase is in progress: nothing to undo.' } };
}
