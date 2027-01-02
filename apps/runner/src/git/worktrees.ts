import { existsSync, realpathSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { ForgeKind, WorktreeSpec } from '@aom/shared';
import { isSafeGitRef } from '@aom/shared';
import {
  statusLinesWithoutStubs,
  withWorktreeHeld,
  worktreeHolders,
} from '../adapters/sandbox-placeholders.ts';
import { confineAny } from '../fs-safe.ts';
import type { BranchLedger } from './branch-ledger.ts';
import {
  ambiguousMainMessage,
  branchNames,
  currentBranch,
  git,
  gitOk,
  hasCommit,
  hasRemote,
  originTip,
  resolveDefaultBranch,
  revParse,
} from './git.ts';
import { operationInProgress } from './half-done.ts';
import { branchNowhereMessage, ensureLocalBranch } from './local-branch.ts';
import { ingest, pushFrom, withMergeRepo } from './merge-repo.ts';
import { isAncestor } from './merged.ts';
import { latestTip, recordTip } from './pushable-tips.ts';
import { withRepoLock } from './repo-lock.ts';
import { type FindRepo, fillSubmodules, type SubmoduleFill } from './submodule-fill.ts';
import { type WorktreeGuardOptions, type WorktreeRefusal, worktreeRemovalRefusal } from './worktree-guard.ts';

export class WorktreeError extends Error {}

/**
 * The working branch the server named does not exist in the clone. Carries what the manager needs to fix it: the
 * repository's default branch (when the clone knows it) and the branches there are.
 */
export class BaseBranchMissingError extends WorktreeError {
  constructor(
    readonly base: string,
    readonly defaultBranch: string | null,
    readonly branches: string[],
    /** Why the runner could not create the branch from the default branch (set when it tried). */
    readonly createFailed?: string,
  ) {
    super(
      `${branchNowhereMessage(base)}${defaultBranch ? `; its default branch is '${defaultBranch}'` : ''}${createFailed ? `; creating it failed: ${createFailed}` : ''}`,
    );
  }
}

export interface WorktreeResult {
  path: string;
  branchName: string;
  baseBranch: string;
  created: boolean;
  headSha: string;
  /** Set when the working branch did not exist and was created (and pushed) from the repository's default branch. */
  createdBranch?: { base: string; from: string; pushed: boolean; mainBranchSet: boolean };
  /** Set when a `reuse` found the card branch gone locally and on origin and cut it afresh from the working branch. */
  branchRecreated?: boolean;
  /** Set when the worktree was left on a `conflict/<ref>-aN` branch (a DevOps conflict attempt) and was switched back. */
  recoveredFrom?: string;
  /** True when this call ran `git worktree add` (a fresh checkout the runner may prepare); absent when it was reused. */
  added?: boolean;
  /** Build ahead: the card branch was cut from (or verified to contain) its base card's commit `spec.stack.baseSha`. */
  stackedOn?: { baseCardRef: string; baseSha: string };
}

export interface EnsureWorktreeInput {
  repoPath: string;
  spec: WorktreeSpec;
  /** Default location `<dataDir>/worktrees/<KEY>-<project>/<REF>`; `spec.path` wins for `reuse`. */
  defaultPath: string;
  /**
   * Directories a worktree may live in (the runner's `worktrees/`; `integration/` for merges). Every path is
   * confined to them, whatever the server sent; nothing outside is created or deleted.
   */
  roots: string[];
  /** Credentials for pushing a working branch this creates (absent: the user's own git setup is used). */
  auth?: GitAuth;
  /**
   * Called (best effort, errors ignored) right after origin/<base> was fetched for a new card branch, under the
   * clone's lock: the runner uses it to bring the local working branch up to date too.
   */
  onFetched?: (base: string) => Promise<void>;
  /** The runner's card branch ledger (T1): a card branch created here is recorded. A failed write never fails this. */
  ledger?: BranchLedger;
  /**
   * Called for an existing worktree with a rebase, merge, cherry-pick or revert in progress, before it is checked to be
   * on its branch: the runner aborts the operation (and keeps what was there). Errors are ignored.
   */
  settle?: (path: string, branch: string) => Promise<unknown>;
}

/** Credentials for git against the repository's host (clone, push). */
export type GitAuth = (
  url: string,
  forge?: ForgeKind,
) => Promise<{ args: string[]; env: Record<string, string> }>;

/**
 * Whether the local branch ref exists. Asks for the ref itself (not for a commit it resolves to): a ref whose commit
 * cannot be read still makes `git worktree add -b` refuse with "a branch named ... already exists".
 */
async function branchExists(repo: string, branch: string): Promise<boolean> {
  return (await git(repo, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`])).exitCode === 0;
}

/**
 * `worktree add -b <branch> <path> <start>`, except that a branch which turns out to exist (created by another process
 * of this clone between our check and now: the fetches in between take seconds, and a second runner or the owner's own
 * git can share the clone) is reused as it is: `worktree add <path> <branch>`. Never fails with "already exists".
 * Returns whether the branch was created here.
 */
async function addWorktreeOnBranch(
  repo: string,
  branch: string,
  path: string,
  start: string,
  fail: (m: string) => never,
): Promise<boolean> {
  const exists = () => branchExists(repo, branch);
  if (!(await exists())) {
    const r = await git(repo, ['worktree', 'add', '--no-track', '-b', branch, '--', path, start]);
    if (r.exitCode === 0) return true;
    // lost a race for the branch name: fall through and use the branch that is there now
    if (!/already exists/i.test(r.stderr) && !(await exists()))
      return fail(`git worktree add -b ${branch} failed: ${r.stderr.trim()}`);
  }
  await git(repo, ['worktree', 'prune']);
  const r = await git(repo, ['worktree', 'add', '--', path, branch]);
  if (r.exitCode !== 0) fail(`git worktree add ${branch} failed: ${r.stderr.trim()}`);
  return false;
}

/**
 * Switches a card worktree that sits on `conflict/...` back to the card branch. Only when the worktree is clean and the
 * conflict branch holds no commit the card branch lacks (a resolution DevOps made must never be lost): otherwise it
 * throws a `WorktreeError` that names what is there.
 */
export async function switchBackFromConflictBranch(
  path: string,
  branch: string,
  onBranch: string,
  fail: (m: string) => never = (m) => {
    throw new WorktreeError(m);
  },
): Promise<void> {
  // the sandbox's placeholders are not a resolution in progress (uat-runner-fixes-3 finding 3)
  const dirty = (await statusLinesWithoutStubs(path)).lines.join('\n').trim();
  if (dirty)
    fail(
      `The worktree is on ${onBranch}, not ${branch}, and has uncommitted changes (${dirty.split('\n').length} file(s)): a conflict resolution may be in progress, so it was left as it is. A DevOps conflict attempt or a person must finish or discard it.`,
    );
  if (!(await branchExists(path, branch)))
    fail(
      `The worktree is on ${onBranch} and the card branch ${branch} does not exist in this clone to switch back to.`,
    );
  const ahead = Number((await git(path, ['rev-list', '--count', `${branch}..HEAD`])).stdout.trim() || '0');
  if (ahead > 0)
    fail(
      `The worktree is on ${onBranch}, which has ${ahead} commit(s) that ${branch} does not: a conflict resolution that was not merged back. It was left as it is for DevOps or a person.`,
    );
  const r = await git(path, ['checkout', branch]);
  if (r.exitCode !== 0)
    fail(
      `Switching the worktree from ${onBranch} back to ${branch} failed: ${r.stderr.trim().slice(0, 300)}`,
    );
}

async function isWorktreeOn(path: string, branch: string): Promise<boolean> {
  if (!existsSync(path)) return false;
  return (await currentBranch(path)) === branch;
}

/**
 * First claim (`create`): fetch origin/<base> (if there is an origin), then `worktree add -b <branch> <path> origin/<base>`.
 * Later stages (`reuse`): verify the path is on the branch, recreate from the branch if the directory vanished.
 * Both modes are idempotent so a rejected or crashed first shift can be retried. Throws `WorktreeError` otherwise.
 */
export async function ensureWorktree(input: EnsureWorktreeInput): Promise<WorktreeResult> {
  // Worktree add, branch create and the config writes behind them are serialized per clone (two shifts starting at once
  // collided on .git/config.lock).
  // the runner's own work on the card worktree, never the DevOps engineer's (REVIEW B1)
  const at = input.spec.mode === 'reuse' && input.spec.path ? input.spec.path : input.defaultPath;
  return withWorktreeHeld(at, 'ensure', () =>
    withRepoLock(input.repoPath, async () => withStackCheck(input, await ensureWorktreeLocked(input))),
  );
}

/**
 * Build ahead: a stacked card's branch must contain its base card's commit (or, once the base card landed, the
 * working branch's tip the branch was moved onto), on every shift. Otherwise the shift is refused: the agent would work
 * on a base nobody reviewed.
 */
async function withStackCheck(input: EnsureWorktreeInput, r: WorktreeResult): Promise<WorktreeResult> {
  const stack = input.spec.stack;
  if (!stack || stack.landed) return r;
  if (!(await hasCommit(input.repoPath, stack.baseSha)) || !(await isAncestor(r.path, stack.baseSha, 'HEAD')))
    throw new WorktreeError(
      `the card branch ${r.branchName} does not contain its base ${stack.baseCardRef} ${stack.baseSha.slice(0, 12)}`,
    );
  return { ...r, stackedOn: { baseCardRef: stack.baseCardRef, baseSha: stack.baseSha } };
}

/**
 * Build ahead: the commit a stacked card branch is cut from. It must be a commit this runner recorded for the base
 * card's branch (its latest record, or an ancestor of it): a card never starts on a commit nobody reviewed here.
 */
export async function trustedStackStart(
  repoPath: string,
  stack: NonNullable<WorktreeSpec['stack']>,
): Promise<string> {
  if (!isSafeGitRef(stack.baseBranch))
    throw new WorktreeError(`refusing unsafe base branch ${JSON.stringify(stack.baseBranch)}`);
  if (!(await hasCommit(repoPath, stack.baseSha)))
    throw new WorktreeError(
      `the commit ${stack.baseSha.slice(0, 12)} of ${stack.baseCardRef} is not in this clone`,
    );
  const tip = await latestTip(repoPath, `refs/heads/${stack.baseBranch}`);
  if (!tip || !(await isAncestor(repoPath, stack.baseSha, tip.sha)))
    throw new WorktreeError(
      `the branch of ${stack.baseCardRef} is not at a commit this runner recorded that contains ${stack.baseSha.slice(0, 12)}`,
    );
  return stack.baseSha;
}

async function ensureWorktreeLocked(input: EnsureWorktreeInput): Promise<WorktreeResult> {
  const { repoPath, spec } = input;
  const branch = spec.branchName;
  const base = spec.baseBranch;

  const fail = (m: string): never => {
    throw new WorktreeError(m);
  };
  // Refs come from the server (owner-controlled): never let one parse as an option or escape ref syntax.
  if (!isSafeGitRef(branch)) fail(`refusing unsafe branch name ${JSON.stringify(branch)}`);
  if (!isSafeGitRef(base)) fail(`refusing unsafe base branch ${JSON.stringify(base)}`);
  let path: string;
  try {
    path = confineAny(input.roots, spec.mode === 'reuse' && spec.path ? spec.path : input.defaultPath);
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  }

  await git(repoPath, ['worktree', 'prune']);

  const result = async (created: boolean): Promise<WorktreeResult> => ({
    path,
    branchName: branch,
    baseBranch: base,
    created,
    headSha: await gitOk(path, ['rev-parse', 'HEAD']),
  });

  // A worktree left with a rebase (detached HEAD), merge, cherry-pick or revert in progress is settled first, so it is
  // back on its branch and reused (else every later shift fails here).
  if (input.settle && existsSync(join(path, '.git')) && (await operationInProgress(path)))
    await input.settle(path, branch).catch(() => undefined);

  if (await isWorktreeOn(path, branch)) return result(false);

  if (existsSync(path)) {
    // Directory exists but is not a worktree on the branch: only clean up if it is not a registered worktree.
    const onOther = await currentBranch(path);
    // A DevOps conflict attempt that died left the card worktree on its own `conflict/<ref>-aN` branch (P5-27): when
    // nothing of value is there, switch back to the card branch; otherwise refuse and say why (never discard a resolution).
    if (onOther?.startsWith('conflict/')) {
      await switchBackFromConflictBranch(path, branch, onOther, fail);
      return { ...(await result(false)), recoveredFrom: onOther };
    }
    if (onOther !== null || existsSync(`${path}/.git`)) {
      fail(`Path ${path} exists but is on branch ${onOther ?? '(detached)'}, expected ${branch}`);
    }
    await rm(path, { recursive: true, force: true });
  }
  await mkdir(dirname(path), { recursive: true });

  if (await branchExists(repoPath, branch)) {
    const r = await git(repoPath, ['worktree', 'add', '--', path, branch]);
    if (r.exitCode !== 0) fail(`git worktree add ${branch} failed: ${r.stderr.trim()}`);
    return { ...(await result(false)), added: true };
  }

  // The card branch is gone locally (worktree removed, clone pruned, hygiene removed a finished card's branch) but may
  // still be on origin: a reopened card continues from that copy, in both modes. Fetched with the repo's git auth.
  if (await hasRemote(repoPath)) {
    const url = (await git(repoPath, ['remote', 'get-url', 'origin'])).stdout.trim();
    const a = input.auth && url ? await input.auth(url) : { args: [], env: {} };
    await git(repoPath, [...a.args, 'fetch', '--', 'origin', branch], { env: a.env });
    // gate-fixes-2 Rule B: origin's copy by its ls-remote sha (never refs/remotes), recorded as the runner's start
    const onOrigin = await originTip(repoPath, branch, a).catch(() => null);
    if (onOrigin && (await hasCommit(repoPath, onOrigin))) {
      if (await addWorktreeOnBranch(repoPath, branch, path, onOrigin, fail))
        await recordTip(repoPath, `refs/heads/${branch}`, onOrigin, 'created');
      return { ...(await result(false)), added: true };
    }
  }

  // Build ahead: a new card branch is cut from the base card's reviewed commit, never from the working branch (no fetch,
  // no sync of main). The base card's branch is only read.
  if (spec.stack && spec.mode === 'create' && !spec.stack.landed) {
    const startSha = await trustedStackStart(repoPath, spec.stack);
    const madeHere = await addWorktreeOnBranch(repoPath, branch, path, startSha, fail);
    if (madeHere) await recordTip(repoPath, `refs/heads/${branch}`, startSha, 'created');
    if (madeHere && input.ledger) await input.ledger.recordFor(repoPath, branch, 'created');
    return { ...(await result(madeHere)), added: true };
  }

  // Reuse mode with the branch gone everywhere (hygiene removed it, the clone lost it): the branch starts afresh from
  // the working branch below, and the shift says so on the card. Create mode starts from the working branch anyway.
  const recreated = spec.mode === 'reuse';

  // A base that only origin has gets a local branch first (never moves an existing one). 'missing' falls through to
  // the create-from-main fallback below.
  const lb = await ensureLocalBranch(repoPath, base, input.auth ? { auth: input.auth } : {});
  // An origin that cannot be asked falls through: the base then fails below with the reason in its message.
  if (lb.status === 'error' && (lb.reason === 'unsafe-name' || lb.reason === 'create-failed'))
    throw new WorktreeError(lb.message);

  let startPoint = base;
  if (await hasRemote(repoPath)) {
    // With the repo's git auth, like the card-branch fetch above: a private repo that needs a token would otherwise
    // fall back to a stale origin/<base> and the card would start from old code (#57).
    const url = (await git(repoPath, ['remote', 'get-url', 'origin'])).stdout.trim();
    const a = input.auth && url ? await input.auth(url) : { args: [], env: {} };
    const f = await git(repoPath, [...a.args, 'fetch', '--', 'origin', base], { env: a.env });
    // gate-fixes-2 Rule B: the card starts at origin's tip of the base read with ls-remote (a sha)
    const baseTip = await originTip(repoPath, base, a).catch(() => null);
    if (baseTip && (await hasCommit(repoPath, baseTip))) startPoint = baseTip;
    if (f.exitCode === 0 && input.onFetched) await input.onFetched(base).catch(() => undefined);
  }
  let createdBranch: WorktreeResult['createdBranch'];
  if (!(await revParse(repoPath, startPoint))) {
    // The working branch exists neither locally nor on origin: create it from the default branch and push it.
    const made = await createWorkingBranch(repoPath, base, { mainBranch: spec.mainBranch, auth: input.auth });
    if (!made.ok && made.refusal) throw new WorktreeError(made.refusal);
    if (!made.ok) throw new BaseBranchMissingError(base, made.defaultBranch, made.branches, made.error);
    createdBranch = made.created;
    startPoint = base;
  }
  const startSha = await revParse(repoPath, startPoint);
  const madeHere = await addWorktreeOnBranch(repoPath, branch, path, startSha ?? startPoint, fail);
  // the runner made the card branch here: its start is the first record (Rule D)
  if (madeHere && startSha) await recordTip(repoPath, `refs/heads/${branch}`, startSha, 'created');
  // T1: a branch this runner cut itself (never one it found, here or on origin) goes into its ledger.
  if (madeHere && input.ledger) await input.ledger.recordFor(repoPath, branch, 'created');
  return {
    ...(await result(madeHere)),
    added: true,
    ...(createdBranch ? { createdBranch } : {}),
    ...(recreated && madeHere ? { branchRecreated: true } : {}),
  };
}

/**
 * Creates the missing working branch `base` from the project's main branch (`opts.mainBranch`; absent: the repository's
 * default branch: `origin/HEAD`, else the only branch, else main/master) and, when there is an origin, pushes it with
 * upstream. When the main branch cannot be told, does not exist, or the push is refused it returns `ok: false` with a
 * message that says which and leaves nothing behind; the caller then asks the manager.
 */
export async function createWorkingBranch(
  repoPath: string,
  base: string,
  opts: { mainBranch?: string; auth?: GitAuth } = {},
): Promise<
  | { ok: true; created: NonNullable<WorktreeResult['createdBranch']> }
  | { ok: false; defaultBranch: string | null; branches: string[]; error?: string; refusal?: string }
> {
  return withRepoLock(repoPath, () => createWorkingBranchLocked(repoPath, base, opts));
}

async function createWorkingBranchLocked(
  repoPath: string,
  base: string,
  opts: { mainBranch?: string; auth?: GitAuth },
): ReturnType<typeof createWorkingBranch> {
  const branches = await branchNames(repoPath);
  let def = opts.mainBranch;
  if (!def) {
    // Unset: ask the remote what its default is (the clone's origin/HEAD goes stale); never guess between candidates.
    const found = await resolveDefaultBranch(repoPath, {
      branches,
      ...(opts.auth ? { auth: (url: string) => (opts.auth as GitAuth)(url) } : {}),
    });
    if (!found.branch && found.ambiguous.length > 1)
      return {
        ok: false,
        defaultBranch: null,
        branches,
        refusal: ambiguousMainMessage(basename(repoPath), found.ambiguous),
      };
    def = found.branch ?? undefined;
  }
  if (!def || !isSafeGitRef(def)) return { ok: false, defaultBranch: null, branches };
  const failed = (error: string) => ({ ok: false as const, defaultBranch: def, branches, error });
  const remote = await hasRemote(repoPath);
  // gate-fixes-2 S10: the new working branch starts at origin's tip of the default branch read with ls-remote (a sha),
  // never `origin/<def>` or the local `<def>` an agent session could have moved; without a remote, the local branch
  let from: string = def;
  if (remote) {
    const url = (await git(repoPath, ['remote', 'get-url', 'origin'])).stdout.trim();
    const a = opts.auth && url ? await opts.auth(url) : { args: [], env: {} };
    await git(repoPath, [...a.args, 'fetch', '--', 'origin', def], { env: a.env });
    const sha = await originTip(repoPath, def, a).catch(() => null);
    if (sha && (await hasCommit(repoPath, sha))) from = sha;
    else if (sha !== null)
      return failed(`origin's '${def}' could not be read, so '${base}' cannot be created from it yet`);
  }
  if (!(await revParse(repoPath, from)))
    return failed(
      opts.mainBranch
        ? `the main branch '${def}' does not exist in this repository, so '${base}' cannot be created from it`
        : `the default branch '${def}' has no commits`,
    );
  const start = (await revParse(repoPath, from)) as string;
  const b = await git(repoPath, ['branch', '--no-track', '--', base, start]);
  if (b.exitCode !== 0) return failed(`git branch failed: ${b.stderr.trim()}`);
  await recordTip(repoPath, `refs/heads/${base}`, start, 'created');
  if (remote) {
    const url = (await git(repoPath, ['remote', 'get-url', 'origin'])).stdout.trim();
    const a = opts.auth && url ? await opts.auth(url) : { args: [], env: {} };
    // by the recorded sha, never the branch name
    // D1: the push leaves from the runner's private repository (the commit comes in by upload-pack, re-hashed)
    const push = await withMergeRepo(repoPath, async (mr) => {
      const got = await ingest(mr, start, { what: `the start of '${base}'` });
      if (!got.ok) return { stdout: '', stderr: got.reason, exitCode: 1 };
      return pushFrom(mr, start, `refs/heads/${base}`, { auth: async () => a });
    });
    if (push.exitCode === 0) await git(repoPath, ['update-ref', `refs/remotes/origin/${base}`, start]);
    if (push.exitCode !== 0) {
      await git(repoPath, ['branch', '-D', '--', base]);
      return failed(
        `could not push the new branch '${base}' to origin (${(push.stderr || push.stdout).trim().slice(0, 300)}). Check that this workstation may push to the repository, or create '${base}' by hand and try again`,
      );
    }
  }
  return {
    ok: true,
    created: { base, from: def, pushed: remote, mainBranchSet: opts.mainBranch !== undefined },
  };
}

/** `worktree.remove` command: idempotent. Deletes the branch only when asked. */
export async function removeWorktree(input: {
  path: string;
  branchName?: string;
  deleteBranch?: boolean;
  /** See `EnsureWorktreeInput.roots`; a path outside them is refused, never deleted. */
  roots: string[];
  /**
   * The removal guard (git/worktree-guard.ts), checked under the same hold and lock as the delete: a refused worktree is
   * left exactly as it is. Absent: no guard (the runner's own throwaway worktrees).
   */
  guard?: WorktreeGuardOptions;
}): Promise<{ removed: boolean; branchDeleted: boolean; refused?: WorktreeRefusal }> {
  const path = confineAny(input.roots, input.path);
  const repoOf = async (): Promise<string | null> => {
    if (!existsSync(path)) return null;
    const r = await git(path, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    if (r.exitCode !== 0) return null;
    const common = r.stdout.trim();
    return /[\\/]\.git$/.test(common) ? common.slice(0, -5) : common;
  };
  // Held from before the lock wait to the end: the DevOps card fence takes a removal by the runner for the runner's own
  // work, never for a worktree the DevOps engineer deleted.
  return withWorktreeHeld(path, 'remove', async () => {
    const clone = await repoOf();
    // Serialized with the other changes to that clone (worktree add, branch create).
    const locked = async (): Promise<{
      removed: boolean;
      branchDeleted: boolean;
      refused?: WorktreeRefusal;
    }> => {
      if (input.guard) {
        const refused = await worktreeRemovalRefusal({ ...input.guard, path, roots: input.roots });
        if (refused) return { removed: false, branchDeleted: false, refused };
      }
      return removeWorktreeLocked(input, path);
    };
    return clone ? withRepoLock(clone, locked) : locked();
  });
}

async function removeWorktreeLocked(
  input: { branchName?: string; deleteBranch?: boolean },
  path: string,
): Promise<{ removed: boolean; branchDeleted: boolean }> {
  if (input.branchName !== undefined && !isSafeGitRef(input.branchName))
    throw new WorktreeError(`refusing unsafe branch name ${JSON.stringify(input.branchName)}`);
  let repo: string | null = null;
  if (existsSync(path)) {
    const r = await git(path, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    if (r.exitCode === 0) {
      const common = r.stdout.trim();
      repo = /[\\/]\.git$/.test(common) ? common.slice(0, -5) : common;
    }
  }
  let removed = false;
  if (existsSync(path)) {
    if (repo) await git(repo, ['worktree', 'remove', '--force', '--', path]);
    if (existsSync(path)) await rm(path, { recursive: true, force: true });
    removed = true;
  }
  let branchDeleted = false;
  if (repo) {
    await git(repo, ['worktree', 'prune']);
    if (input.deleteBranch && input.branchName) {
      branchDeleted = (await git(repo, ['branch', '-D', '--', input.branchName])).exitCode === 0;
    }
  }
  return { removed, branchDeleted };
}

export { RebaseConflictError, RebaseError, rebaseOntoBase } from './rebase.ts';

/** A card worktree's submodule fill may take this long (a remote clone of a large submodule). */
export const WORKTREE_SUBMODULE_TIMEOUT_MS = 10 * 60_000;

/**
 * Fills the submodules of a card worktree (fresh or reopened) at the commits it pins, without writing the superproject's
 * config (one-shot `-c` options, see `git/submodule-fill.ts`). Only submodules that are still uninitialised are filled:
 * an existing submodule repository or a non-empty submodule folder is left as it is (no re-clone, and no git runs
 * inside a repository the runner did not just create). Without `.gitmodules` no git runs at all. Never throws.
 * Called by the supervisor after the shift was accepted, not by `ensureWorktree` (that runs before the accept, under the
 * clone's lock).
 */
export async function initWorktreeSubmodules(
  path: string,
  deps: { findRepo: FindRepo; auth?: GitAuth; httpsRetry?: (url: string) => Promise<string | undefined> },
): Promise<SubmoduleFill[]> {
  if (!existsSync(join(path, '.gitmodules'))) return [];
  return fillSubmodules(path, deps, {
    onlyUninitialised: true,
    skipLfsSmudge: true,
    timeoutMs: WORKTREE_SUBMODULE_TIMEOUT_MS,
  });
}

export interface ReadOnlyCheckout {
  path: string;
  /** The commit of `origin/<base>` (or the local base branch) the checkout is at. */
  headSha: string;
  /** The ref it was cut from. */
  ref: string;
}

/**
 * The architect's design before the card's dependencies landed (backlog #80): a DETACHED checkout of the working branch at
 * `origin/<base>`, no branch created, nothing to push. The agent reads it (it is opened as a read-only folder); the
 * runner removes it after the shift (`removeReadOnlyCheckout`). Idempotent: a leftover of a crashed shift is replaced.
 */
export async function ensureReadOnlyCheckout(input: {
  repoPath: string;
  baseBranch: string;
  path: string;
  roots: string[];
  auth?: GitAuth;
}): Promise<ReadOnlyCheckout> {
  return withWorktreeHeld(input.path, 'readonly-checkout', () => readOnlyCheckoutHeld(input));
}

async function readOnlyCheckoutHeld(input: {
  repoPath: string;
  baseBranch: string;
  path: string;
  roots: string[];
  auth?: GitAuth;
}): Promise<ReadOnlyCheckout> {
  return withRepoLock(input.repoPath, async () => {
    const { repoPath, baseBranch: base } = input;
    if (!isSafeGitRef(base)) throw new WorktreeError(`refusing unsafe base branch ${JSON.stringify(base)}`);
    let path: string;
    try {
      path = confineAny(input.roots, input.path);
    } catch (err) {
      throw new WorktreeError(err instanceof Error ? err.message : String(err));
    }
    await git(repoPath, ['worktree', 'prune']);
    if (existsSync(path)) {
      await git(repoPath, ['worktree', 'remove', '--force', '--', path]);
      await rm(path, { recursive: true, force: true });
    }
    const lb = await ensureLocalBranch(repoPath, base, input.auth ? { auth: input.auth } : {});
    if (lb.status === 'missing') throw new BaseBranchMissingError(base, null, await branchNames(repoPath));
    if (lb.status === 'error' && (lb.reason === 'unsafe-name' || lb.reason === 'create-failed'))
      throw new WorktreeError(lb.message);
    let ref = base;
    if (await hasRemote(repoPath)) {
      const url = (await git(repoPath, ['remote', 'get-url', 'origin'])).stdout.trim();
      const a = input.auth && url ? await input.auth(url) : { args: [], env: {} };
      await git(repoPath, [...a.args, 'fetch', '--', 'origin', base], { env: a.env });
      if (await revParse(repoPath, `refs/remotes/origin/${base}`)) ref = `origin/${base}`;
    }
    if (!(await revParse(repoPath, ref)))
      throw new BaseBranchMissingError(base, null, await branchNames(repoPath));
    await mkdir(dirname(path), { recursive: true });
    const r = await git(repoPath, ['worktree', 'add', '--detach', '--', path, ref]);
    if (r.exitCode !== 0)
      throw new WorktreeError(`git worktree add --detach ${ref} failed: ${r.stderr.trim()}`);
    return { path, ref, headSha: await gitOk(path, ['rev-parse', 'HEAD']) };
  });
}

/**
 * Removes a read-only checkout (its registration in the clone and the directory). Never throws. The path is held while
 * it goes, so the DevOps card fence never takes this clean-up for a change by the DevOps engineer.
 */
export async function removeReadOnlyCheckout(repoPath: string, path: string): Promise<void> {
  await withWorktreeHeld(path, 'remove-readonly', () =>
    withRepoLock(repoPath, async () => {
      await git(repoPath, ['worktree', 'remove', '--force', '--', path]).catch(() => undefined);
      await rm(path, { recursive: true, force: true }).catch(() => undefined);
      await git(repoPath, ['worktree', 'prune']).catch(() => undefined);
    }),
  );
}

const realOr = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};

/**
 * Old and new read-only checkout names (GWP-725): `<proj>/<REF>-design[-<shift tag>]` and, at the top level,
 * `consult-<id8>[-<shift tag>]`. Only inside `worktreesRoot`.
 */
export function isReadOnlyCheckoutPath(worktreesRoot: string, path: string): boolean {
  const rel = relative(realOr(worktreesRoot), realOr(path));
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return false;
  const parts = rel.split(sep);
  if (parts.length === 1) return /^consult-[0-9a-z]{8}(-[0-9a-z]{8,64})?$/.test(parts[0] ?? '');
  return parts.length === 2 && /-design(-[0-9a-z]{8,64})?$/.test(parts[1] ?? '');
}

/**
 * GWP-725: removes read-only checkouts of this clone that no running or resuming shift uses (a crashed shift's leftover,
 * old `<REF>-design` names included). Only detached worktrees with a read-only checkout name inside the worktrees root are
 * candidates. `busy` is read again right before each removal; when it is null (unknown), nothing is removed. A path the
 * runner holds right now (being made or removed) is skipped. Never throws; returns the removed paths.
 */
export async function removeLeftoverReadOnlyCheckouts(input: {
  repoPath: string;
  worktreesRoot: string;
  busy: () => readonly string[] | null;
}): Promise<string[]> {
  const removed: string[] = [];
  let candidates: string[] = [];
  try {
    candidates = await withRepoLock(input.repoPath, async () => {
      const r = await git(input.repoPath, ['worktree', 'list', '--porcelain']);
      if (r.exitCode !== 0) return [];
      return r.stdout
        .split(/\n\n+/)
        .filter((b) => /^detached$/m.test(b))
        .map((b) => /^worktree (.+)$/m.exec(b)?.[1] ?? '')
        .filter((p) => p && isReadOnlyCheckoutPath(input.worktreesRoot, p));
    });
  } catch {
    return removed;
  }
  for (const path of candidates) {
    const busy = input.busy();
    if (!busy) return removed;
    const p = realOr(path);
    const held = busy.some((b) => {
      const rb = realOr(b);
      return p === rb || p.startsWith(rb.endsWith(sep) ? rb : `${rb}${sep}`);
    });
    if (held || worktreeHolders(path).length > 0 || worktreeHolders(p).length > 0) continue;
    // outside the listing lock: removeReadOnlyCheckout takes the lock itself (it is not re-entrant)
    await removeReadOnlyCheckout(input.repoPath, path);
    removed.push(path);
  }
  return removed;
}
