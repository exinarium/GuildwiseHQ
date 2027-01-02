import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, readlink, unlink } from 'node:fs/promises';
import { basename, join } from 'node:path';
import {
  type AgentPermissions,
  CARD_BRANCH_PREFIXES,
  e2eTestPathMatcher,
  GUARD_VIOLATION_PATHS_MAX,
  type GuardViolation,
  guardsInternalRef,
  isRunnerOwnedBranch,
  mentionsInternalRef,
  type UnfinishedMergeCommands,
  unfinishedMergeSteps,
  workRefBranchPart,
} from '@aom/shared';
import picomatch from 'picomatch';
import {
  placeholderPathsBetween,
  sandboxStubNoise,
  statusLinesWithoutStubs,
  withoutSandboxStubs,
} from '../adapters/sandbox-placeholders.ts';
import { type RunnerMove, runnerChain } from '../git/branch-moves.ts';
import { currentBranch, git, hasRemote } from '../git/git.ts';
import { commitsWithInternalRef, describeCommits } from '../git/internal-ref.ts';
import { trustedLocalBase } from '../git/local-only.ts';
import { cloneRootOf } from '../git/merge-repo.ts';
import type { JournalEntry } from '../git/ref-journal.ts';
import { managedGitDir, modulesRoot, submoduleCommitOffPin } from '../git/submodule-drift.ts';
import { type TrustedHistory, TrustedHistoryError, withTrustedHistory } from '../git/trusted-history.ts';
import {
  type CompareOpts,
  compareRepo,
  pointerProblem,
  type RepoChange,
  type RepoSnapshot,
  readRepoState,
} from './repo-snapshot.ts';

export interface BranchSnapshot {
  [branch: string]: string;
}

export async function snapshotBranches(cwd: string): Promise<BranchSnapshot> {
  const r = await git(cwd, ['for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads']);
  const snap: BranchSnapshot = {};
  for (const line of r.stdout.split('\n')) {
    const [name, sha] = line.trim().split(' ');
    if (name && sha) snap[name] = sha;
  }
  return snap;
}

/**
 * Branches checked out in linked worktrees other than `worktree` (the main clone is not a linked worktree).
 * Concurrent shifts of the same repo share one ref store, so commits those shifts make move these branches
 * legitimately during this shift; they belong to other cards and are not this agent's doing.
 */
export async function siblingWorktreeBranches(worktree: string): Promise<Set<string>> {
  const r = await git(worktree, ['worktree', 'list', '--porcelain']);
  const out = new Set<string>();
  const blocks = r.stdout.split(/\n\n+/).filter(Boolean);
  const self = (await git(worktree, ['rev-parse', '--show-toplevel'])).stdout.trim();
  for (const block of blocks.slice(1)) {
    const path = /^worktree (.+)$/m.exec(block)?.[1];
    const branch = /^branch refs\/heads\/(.+)$/m.exec(block)?.[1];
    if (branch && path && path !== self) out.add(branch);
  }
  return out;
}

/**
 * A branch whose new tip adds no commit beyond what origin had (as the runner itself learned it: `originTips`) or what
 * the branch had at the start (a reset backwards) is a sync, not agent work. Read in the runner's private repository;
 * the clone's `refs/remotes/*` and object store are never trusted (sessions can write them). A tip that cannot be read
 * there is not a sync.
 */
export async function isSyncOnly(
  h: TrustedHistory,
  tip: string,
  before: string | undefined,
  originTips: readonly string[],
): Promise<boolean> {
  try {
    return (await h.only(tip, [...originTips, ...(before ? [before] : [])], 1)).length === 0;
  } catch {
    return false;
  }
}

/** An origin read that failed: the repository, the branch asked and git's first line. */
export interface OriginReadFailure {
  repo: string;
  branch: string;
  reason: string;
}

/** `origin of <repo> could not be read for <branch>: <reason>` (one wording for every fail-closed message). */
export const originReadFailed = (f: OriginReadFailure): string =>
  `origin of ${f.repo} could not be read for ${f.branch}: ${f.reason}`;

export interface GuardInput {
  worktree: string;
  roleKey: string;
  permissions: Pick<AgentPermissions, 'mayCommit'> & {
    writableGlobs?: string[] | null;
    allowedTools?: string[];
  };
  branchName: string;
  startSha: string;
  branchesAtStart: BranchSnapshot;
  e2eGlobs: string[];
  /**
   * Extra paths the role may write besides its `writableGlobs` (the architect: the project's investigation folder and the
   * card's report path, resolved by the server and sent in the brief).
   */
  extraWritableGlobs?: string[];
  /**
   * SHAs of `origin/<main>` the runner merged into this card branch during the shift (the "merge latest main first"
   * step, `aom git merge-main`). What a merge commit with such a second parent changed is main's work, not the agent's.
   */
  mainMergeShas?: string[];
  /**
   * Tips of the card's base and working branch (local and origin/), recorded by the runner at the shift start and after
   * each runner fetch. A merge parent that is, or is an ancestor of, one of these is base-branch content.
   */
  baseTipShas?: string[];
  /** When the shift started (ms since epoch, taken with startSha): HEAD reflog entries since then are this shift's. */
  startedAtMs?: number;
  /**
   * The card's base (target) branch. Lets the builder e2e check compare against the merge-base with it instead of the
   * shift start: a revert of an e2e file to its base content is not an edit. Absent: every changed e2e path counts.
   */
  baseBranch?: string;
  /** The card's ref (`GWP-85`) and the project key (`GWP`): name a branch's card. Absent: no name-based attribution. */
  cardRef?: string;
  projectKey?: string;
  /**
   * A role that may not commit: called when HEAD moved since `startSha` only through the runner's own recorded moves of
   * this card's branch (a sign-off, a conflict merge), which the guard then accepts.
   */
  onRunnerMoveAccepted?: (m: { from: string; to: string; links: RunnerMove[] }) => void;
  /** Main, the project working branch and the base branch: strict unless checked out in a sibling worktree. */
  protectedBranches?: string[];
  /** The branch part of this card's client ticket (`ABC-1`, `web-12`): its ticket-named branches are the card's own. */
  ownTicketBranchPart?: string;
  /** The project's card branch prefix (brief.project.branchPrefix): branches under it are card branches. */
  cardBranchPrefix?: string;
  /**
   * The card's client ticket (`ABC-1`, brief.card.workRef with isClientRef) when it differs from the card ref. Set: the
   * shift's commits and branches must not name the card's internal ref (`cardRef`).
   */
  clientRef?: string;
  /**
   * Fingerprints of the paths that were already dirty when the shift started (`snapshotDirty`). For a role that may not
   * commit, a path whose fingerprint is unchanged at the end is not this shift's change (a submodule left off its pin, a
   * file the sandbox or a person left behind) and is not counted (BLOCKERS.md section 3). Roles that commit are judged
   * on every path: their leftovers commit would commit it.
   */
  /** gate-fixes-4 Rework 3: origin's tip of the card's base when the shift started (the card's own work is measured from it). */
  baseSha?: string;
  /** GWP-80: `baseSha` was read from origin (ls-remote), not from the clone's `origin/<base>`. */
  baseFromOrigin?: boolean;
  /**
   * The conflict build of a stacked card: the base card's head recorded by the server that the builder merges. Used
   * only as the trusted base of the builder end-to-end rule, and only when `baseFromOrigin` is not set; never a base
   * tip, an origin tip or a merge exemption.
   */
  stackTargetSha?: string;
  /**
   * GWP-108: shas origin had, as the runner itself learned them (the start-of-shift ls-remote, later ls-remote answers
   * and pushes of the runner, the recorded base tips and main shas). Never read from the clone's refs or reflogs.
   */
  originTips?: string[];
  /** GWP-108: the start-of-shift origin read failed; a refusal names it so the owner sees why a sync was not confirmed. */
  originReadError?: OriginReadFailure;
  /** gate-fixes-4 Rework 2: where the guard's warnings go (the supervisor's log); absent: dropped. */
  onWarn?: (message: string) => void;
  dirtyAtStart?: DirtySnapshot;
  /**
   * What this shift offers for a merge in progress (`aom git update-branch --abort`, `aom git verify-merge`): the builder
   * text of `merge_unresolved` names only these. Absent: neither is named.
   */
  unfinishedMergeCommands?: UnfinishedMergeCommands;
  /**
   * GWP-358: the repository snapshot of a read-only role's shift (refs, config, hooks, info, the worktree pointer). Set:
   * the guard compares the shared repository with it, through the repository pinned at the start, never the worktree's
   * `.git`; the otherwise warn-only handling of other branches does not apply.
   */
  repoAtStart?: RepoSnapshot;
  /** GWP-358: the runner's own ref changes since the shift started (the reference-transaction journal). */
  refJournal?: () => JournalEntry[];
  /** GWP-358: branches checked out in a sibling worktree where a committing shift ran during this shift. */
  committingBranches?: () => ReadonlySet<string>;
  /** GWP-358: a fresh read of origin's heads and tags; null when it could not be read. */
  originNow?: () => Promise<Map<string, string> | null>;
  /** GWP-358: the config keys the runner's own git wrote since the shift started. */
  runnerConfigKeys?: () => ReadonlySet<string>;
  /**
   * GWP-538: another session with a git write scope ran on this clone during the shift, or that cannot be known (the
   * runner restarted since the shift began). A read-only shift then leaves an unexplained branch change as it is.
   */
  otherWriterLive?: () => boolean;
}

/** The GuardInput fields the read-only comparison reads. */
type RepoCompareInput = Pick<
  GuardInput,
  | 'repoAtStart'
  | 'refJournal'
  | 'committingBranches'
  | 'originNow'
  | 'runnerConfigKeys'
  | 'cardRef'
  | 'projectKey'
  | 'ownTicketBranchPart'
  | 'cardBranchPrefix'
  | 'protectedBranches'
  | 'baseBranch'
  | 'otherWriterLive'
>;

/**
 * The builder guard's E2E rule: a changed path inside the project's E2E globs that is real test content (a spec or its
 * support code; not docs, package.json, lock files or JSON configuration). One shared rule (`e2eTestPathMatcher`), here
 * with the guard's picomatch semantics.
 */
export const builderE2eMatcher = (globs: readonly string[]): ((path: string) => boolean) =>
  e2eTestPathMatcher(globs, (g) => picomatch([...g], { dot: true }));

/** `{ path: fingerprint }` of the paths that were dirty at the shift start. */
export type DirtySnapshot = Record<string, string>;

/** At most this many dirty paths are fingerprinted at the shift start (the rest are judged as before). */
export const DIRTY_SNAPSHOT_MAX = 500;

/**
 * What a dirty path looks like now: `gone` (missing), `link:<target>`, `sub:<commit>` for a checked-out submodule
 * (`empty` when it is not initialised), or the file's blob id. Null when it cannot be read: such a
 * path never counts as untouched.
 */
async function dirtyFingerprint(
  worktree: string,
  path: string,
  modules: string | null,
): Promise<string | null> {
  const abs = join(worktree, path);
  let st: Awaited<ReturnType<typeof lstat>>;
  try {
    st = await lstat(abs);
  } catch {
    return 'gone';
  }
  if (st.isSymbolicLink()) {
    try {
      return `link:${await readlink(abs)}`;
    } catch {
      return null;
    }
  }
  if (st.isDirectory()) {
    // without its own .git, git would answer for the superproject
    if (!existsSync(join(abs, '.git'))) return 'empty';
    // A submodule this runner manages (its gitdir under the modules folder) is fingerprinted by the commit it is at,
    // asked of the superproject: no git runs inside it (its configuration is agent-writable). Anything else is
    // agent-owned: no fingerprint, so the path is never "untouched" and is judged as before.
    if (!modules || !managedGitDir(abs, modules)) return null;
    const at = await submoduleCommitOffPin(worktree, path);
    return at ? `sub:${at}` : null;
  }
  const h = await git(worktree, ['hash-object', '--', path]);
  return h.exitCode === 0 && h.stdout.trim() ? `file:${h.stdout.trim()}` : null;
}

/** Fingerprints of the paths that are dirty now (at the shift start), at most `DIRTY_SNAPSHOT_MAX` of them. */
export async function snapshotDirty(worktree: string): Promise<DirtySnapshot> {
  const snap: DirtySnapshot = {};
  const modules = await modulesRoot(worktree);
  for (const p of (await dirtyPaths(worktree)).slice(0, DIRTY_SNAPSHOT_MAX)) {
    const f = await dirtyFingerprint(worktree, p, modules);
    if (f !== null) snap[p] = f;
  }
  return snap;
}

/** Of `paths`, those that were dirty at the shift start and look exactly the same now. */
export async function untouchedSinceStart(
  worktree: string,
  snap: DirtySnapshot | undefined,
  paths: readonly string[],
): Promise<Set<string>> {
  const out = new Set<string>();
  if (!snap) return out;
  const modules = await modulesRoot(worktree);
  for (const p of paths) {
    const before = snap[p];
    if (before === undefined) continue;
    if ((await dirtyFingerprint(worktree, p, modules)) === before) out.add(p);
  }
  return out;
}

/**
 * Of the changed paths, those whose content in the worktree still differs from the merge-base with the card's trusted
 * base (origin's tip read at the shift start). A path restored to its base content (or absent in both) is not a net
 * change. The merge-base and the base blobs are read in the runner's private repository. Falls back to all paths
 * (fail closed) when there is no trusted base or it cannot be read there; `onWarn` then says why.
 */
export async function netChangedFromBase(
  worktree: string,
  base: { sha?: string | undefined; branch?: string | undefined; local?: boolean },
  paths: string[],
  onWarn?: (message: string) => void,
): Promise<string[]> {
  if (paths.length === 0 || !base.branch) return paths;
  if (!base.sha) {
    onWarn?.(
      base.local
        ? `every changed end-to-end path counts: the local ${base.branch} is not a tip this runner made or recorded`
        : `every changed end-to-end path counts: origin's tip of ${base.branch} was not read at the shift start`,
    );
    return paths;
  }
  const trustedBase = base.sha;
  let read: { mb: string; blobs: Map<string, string | null> } | null;
  try {
    read = await withTrustedHistory(worktree, async (h) => {
      const head = (await git(worktree, ['rev-parse', 'HEAD'])).stdout.trim();
      const mb = await h.mergeBase(trustedBase, head);
      if (!mb) return null;
      const blobs = new Map<string, string | null>();
      for (const p of paths) blobs.set(p, await h.blobAt(mb, p));
      return { mb, blobs };
    });
  } catch (err) {
    onWarn?.(
      `every changed end-to-end path counts: the base ${base.branch} could not be compared (${err instanceof Error ? err.message : String(err)})`,
    );
    return paths;
  }
  if (!read) return paths;
  const net: string[] = [];
  for (const p of paths) {
    const baseBlob = read.blobs.get(p) ?? null;
    const exists =
      (
        await git(worktree, ['ls-files', '--others', '--cached', '--exclude-standard', '--', p])
      ).stdout.trim() !== '';
    let nowBlob: string | null = null;
    if (exists) {
      const h = await git(worktree, ['hash-object', '--', p]);
      nowBlob = h.exitCode === 0 ? h.stdout.trim() : null;
    }
    if (baseBlob !== nowBlob) net.push(p);
  }
  return net;
}

/**
 * Output directories test runners (Playwright, mostly) write into the worktree. They are build artifacts, not
 * changes: they never count as a violation or an out-of-scope edit, and untracked ones are removed before the
 * shift-end autocommit so they are never committed.
 */
export const TEST_ARTIFACT_DIRS = ['test-results', 'playwright-report', 'blob-report'];
const ARTIFACT_RE = new RegExp(`(^|/)(${TEST_ARTIFACT_DIRS.join('|')})(/|$)`);
export const isTestArtifact = (path: string): boolean => ARTIFACT_RE.test(path);

/** Removes untracked test output directories (quietly: this is not a finding). Returns true when something was removed. */
export async function discardTestArtifacts(worktree: string): Promise<boolean> {
  const status = await git(worktree, ['status', '--porcelain', '--untracked-files=all']);
  const dirs = new Set<string>();
  for (const l of status.stdout.split('\n')) {
    if (!l.startsWith('?? ')) continue;
    const path = l.slice(3).replace(/^"|"$/g, '');
    const parts = path.split('/');
    const i = parts.findIndex((seg) => TEST_ARTIFACT_DIRS.includes(seg));
    if (i >= 0) dirs.add(parts.slice(0, i + 1).join('/'));
  }
  for (const d of dirs) await git(worktree, ['clean', '-fdxq', '--', d]);
  return dirs.size > 0;
}

export interface MergeExemptOpts {
  mainShas?: readonly string[];
  baseTips?: readonly string[];
}

export interface MergeExemptions {
  /** Paths whose change since the shift start is main or base-branch content. */
  exempt: Set<string>;
  /** Where to restore a path from instead of the shift start (the latest exempt merge), so a discard never undoes a merge. */
  restoreFrom: Map<string, string>;
  /** Paths changed by hand inside a base merge commit: not exempt, judged normally. */
  handEdits: Set<string>;
}

export const exemptOpts = (input: GuardInput): MergeExemptOpts => ({
  ...(input.mainMergeShas ? { mainShas: input.mainMergeShas } : {}),
  ...(input.baseTipShas ? { baseTips: input.baseTipShas } : {}),
});

const lines = (out: string): string[] =>
  out
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

const headOf = async (worktree: string): Promise<string> =>
  (await git(worktree, ['rev-parse', 'HEAD'])).stdout.trim();

const noExemptions = (): MergeExemptions => ({
  exempt: new Set(),
  restoreFrom: new Map(),
  handEdits: new Set(),
});

/**
 * What merges of the recorded main branch or of the card's base/working branch brought in, and nothing changed
 * afterwards: that work is not the agent's, so it is exempt from the role's write scope.
 *
 * - Main merge (a parent is a recorded main sha): everything the merge brought in, a conflict resolution included.
 * - Base merge (a parent is, or is an ancestor of, a recorded base tip): the paths taken from the base side or changed
 *   on both sides (conflict resolution). A path changed by hand inside the merge commit stays judged.
 * - A fast-forward onto base content (no merge commit): the commits that are base history are exempt as well.
 * A path edited again after the merge, or edited without committing, is not exempt.
 *
 * Every object is read in the runner's private repository (the shared clone's object store is session-writable). When
 * the shift's history cannot be read there, nothing is exempt (fail closed).
 */
export async function mergeExemptions(
  worktree: string,
  startSha: string,
  opts: MergeExemptOpts = {},
): Promise<MergeExemptions> {
  if (!hasExemptShas(opts)) return noExemptions();
  const head = await headOf(worktree);
  if (!head || head === startSha) return noExemptions();
  try {
    return await withTrustedHistory(worktree, (h) => mergeExemptionsIn(h, startSha, head, opts));
  } catch (err) {
    if (err instanceof TrustedHistoryError) return noExemptions();
    throw err;
  }
}

const hasExemptShas = (opts: MergeExemptOpts): boolean =>
  (opts.mainShas?.length ?? 0) > 0 || (opts.baseTips?.length ?? 0) > 0;

/** `mergeExemptions` over an open trusted history, for the commits `startSha..head`. Throws `TrustedHistoryError`. */
async function mergeExemptionsIn(
  h: TrustedHistory,
  startSha: string,
  head: string,
  opts: MergeExemptOpts,
): Promise<MergeExemptions> {
  const res = noExemptions();
  const mainShas = opts.mainShas ?? [];
  const baseTips = [...new Set(opts.baseTips ?? [])];
  if (!hasExemptShas(opts) || head === startSha) return res;

  const baseCache = new Map<string, boolean>();
  const isBase = async (sha: string): Promise<boolean> => {
    const hit = baseCache.get(sha);
    if (hit !== undefined) return hit;
    let ok = false;
    for (const t of baseTips) {
      // a tip (or merge parent) that cannot be read in the private repository is not base content
      const anc = t === sha || (await h.isAncestor(sha, t).catch(() => false));
      if (anc) {
        ok = true;
        break;
      }
    }
    baseCache.set(sha, ok);
    return ok;
  };

  for (const { sha, parents } of await h.merges(head, [startSha, ...baseTips], [startSha])) {
    const [first, ...others] = parents;
    if (!sha || !first || others.length === 0) continue;
    const brought = await h.diffNames(first, sha);
    const after = await h.diffNames(sha, head);
    let candidates: Set<string>;
    if (others.some((p) => mainShas.includes(p))) {
      candidates = brought;
    } else {
      let baseParent: string | undefined;
      for (const p of others) {
        if (await isBase(p)) {
          baseParent = p;
          break;
        }
      }
      if (!baseParent) continue;
      const mergeBase = await h.mergeBase(first, baseParent);
      const baseChanged = mergeBase ? await h.diffNames(mergeBase, baseParent) : new Set<string>();
      const cardChanged = mergeBase ? await h.diffNames(mergeBase, first) : new Set<string>();
      const fromBase = await h.diffNames(baseParent, sha);
      candidates = new Set();
      for (const p of brought) {
        const hand = fromBase.has(p) && !(baseChanged.has(p) && cardChanged.has(p));
        if (hand) {
          res.handEdits.add(p);
          if (!res.restoreFrom.has(p)) res.restoreFrom.set(p, baseChanged.has(p) ? baseParent : first);
        } else candidates.add(p);
      }
    }
    for (const p of candidates) {
      if (!after.has(p)) res.exempt.add(p);
      else if (!res.restoreFrom.has(p)) res.restoreFrom.set(p, sha); // newest merge first
    }
  }

  // A fast-forward onto base content leaves no merge commit: the commits startSha..X are base history.
  if (baseTips.length) {
    let best: string | undefined;
    for (const t of baseTips) {
      // a tip that cannot be read in the private repository brings nothing (not exempt)
      try {
        const x = await h.mergeBase(head, t);
        if (!x || x === startSha) continue;
        if (!(await h.isAncestor(startSha, x))) continue;
        if (!best || (await h.isAncestor(best, x))) best = x;
      } catch (err) {
        if (!(err instanceof TrustedHistoryError)) throw err;
      }
    }
    if (best) {
      const brought = await h.diffNames(startSha, best);
      const after = await h.diffNames(best, head);
      for (const p of brought) {
        if (!after.has(p)) res.exempt.add(p);
        else if (!res.restoreFrom.has(p)) res.restoreFrom.set(p, best);
      }
    }
  }
  for (const p of res.handEdits) res.exempt.delete(p);
  return res;
}

/** Uncommitted paths (tracked and untracked), minus the sandbox stubs and test output dirs. */
async function dirtyPaths(worktree: string): Promise<string[]> {
  // unquoted non-ASCII names, so the fingerprint finds them on disk
  const dirty = await git(worktree, [
    '-c',
    'core.quotePath=false',
    'status',
    '--porcelain',
    '--untracked-files=all',
  ]);
  const out = new Set<string>();
  // the sandbox's empty mount stubs (.gitmodules, .bashrc, .idea, ...) are not changes (hotfix #77), nor is a committed
  // placeholder that went away again (uat-runner-fixes-3 finding 3)
  const dirtyLines = withoutSandboxStubs(dirty.stdout.split('\n'), await sandboxStubNoise(worktree));
  for (const l of dirtyLines) {
    if (l.length > 3) out.add(l.slice(3).replace(/^"|"$/g, '').split(' -> ').pop() as string);
  }
  return [...out].filter((p) => !isTestArtifact(p));
}

/**
 * Changed paths: committed since the shift start plus uncommitted (tracked and untracked), minus test output dirs. The
 * committed part is read in the runner's private repository; when it cannot be read there this throws
 * `TrustedHistoryError` (never a fallback to the shared clone's object store).
 */
export async function changedPaths(
  worktree: string,
  startSha: string,
  opts: MergeExemptOpts = {},
): Promise<string[]> {
  const head = await headOf(worktree);
  const committed =
    head && head !== startSha
      ? await withTrustedHistory(worktree, (h) => committedPathsIn(h, worktree, startSha, head, opts))
      : [];
  return withDirty(worktree, committed);
}

async function withDirty(worktree: string, committed: readonly string[]): Promise<string[]> {
  const out = new Set(committed);
  for (const p of await dirtyPaths(worktree)) out.add(p);
  return [...out].filter((p) => !isTestArtifact(p));
}

/** The committed part of `changedPaths` (`startSha..head`, minus exemptions and placeholders) over an open history. */
async function committedPathsIn(
  h: TrustedHistory,
  worktree: string,
  startSha: string,
  head: string,
  opts: MergeExemptOpts,
): Promise<string[]> {
  if (head === startSha) return [];
  const names = [...(await h.diffNames(startSha, head))];
  const { exempt } = await mergeExemptionsIn(h, startSha, head, opts);
  // a placeholder the shift (or its `git add -A`) committed, or a committed one it dropped, is not a change
  const stubs = await placeholderPathsBetween(worktree, startSha, head, names, (a) => h.read(a));
  return names.filter((l) => l && !exempt.has(l) && !stubs.has(l));
}

/**
 * The globs a role may change, or null for the whole worktree. Testers use the project's E2E globs (resolved by the
 * runner); every other role, built-in or custom, uses its definition's `writableGlobs` (an empty list means nothing).
 */
export function effectiveWritableGlobs(
  input: Pick<GuardInput, 'roleKey' | 'e2eGlobs' | 'permissions' | 'extraWritableGlobs'>,
): string[] | null {
  if (input.roleKey === 'tester') return input.e2eGlobs.length ? input.e2eGlobs : ['!**'];
  const g = input.permissions.writableGlobs;
  if (g === undefined || g === null) return null;
  const all = [...g, ...(input.extraWritableGlobs ?? [])];
  return all.length ? all : ['!**'];
}

/**
 * May this role edit `path` (the guard's own scope rules, so the handoff checks and the guard never disagree)? Its write
 * scope (`effectiveWritableGlobs`), and for a builder not E2E test content (`builderE2eMatcher`). A role that may not
 * commit edits nothing.
 */
export function mayEdit(input: GuardInput, path: string): boolean {
  if (!input.permissions.mayCommit) return false;
  const globs = effectiveWritableGlobs(input);
  if (globs && !picomatch(globs, { dot: true })(path)) return false;
  if (input.roleKey === 'builder' && input.e2eGlobs.length > 0 && builderE2eMatcher(input.e2eGlobs)(path))
    return false;
  return true;
}

/** The role that can fix a finding in `path` another role may not edit: the tester for E2E test content, else a builder. */
export function ownerOf(e2eGlobs: readonly string[], path: string): 'tester' | 'builder' {
  return e2eGlobs.length > 0 && builderE2eMatcher(e2eGlobs)(path) ? 'tester' : 'builder';
}

/**
 * Paths a path-scoped role changed outside its scope (tester: E2E globs; any role with `writableGlobs`, such as the
 * writer or a custom role); empty for unscoped roles. The guard rejects these, and the runner discards them instead
 * of auto-committing them.
 */
export function outOfScope(input: GuardInput, changed: string[]): string[] {
  const globs = effectiveWritableGlobs(input);
  if (!globs) return [];
  const inScope = picomatch(globs, { dot: true });
  return changed.filter((p) => !inScope(p));
}

/** A rollback of the worktree that did not complete or could not be verified: the branch may still be moved. */
export class RollbackError extends Error {
  override name = 'RollbackError';
}

/**
 * A role that may not commit leaves nothing behind: whatever it changed (committed, staged, edited, untracked, its
 * branch ref) is rolled back to the start of the shift (`startSha`, or the runner's accepted tip). The branch ref is set
 * first (`update-ref`, which needs no index and re-creates a deleted branch), then HEAD is attached to it, so a stray
 * checkout cannot make the reset hit another branch. Every step is checked and the result verified: anything short of
 * the branch at the target, HEAD on the branch and a clean tree throws a `RollbackError` (fail closed). A stale
 * `index.lock` in the worktree's own git admin dir is removed first, only when no other shift uses the worktree
 * (`otherShiftsUse`). Returns true when something had to be undone.
 */
export async function resetReadOnlyWorktree(input: {
  worktree: string;
  branchName: string;
  startSha: string;
  otherShiftsUse?: boolean;
}): Promise<boolean> {
  const { worktree: wt, branchName, startSha: target } = input;
  const ref = `refs/heads/${branchName}`;
  const state = async () => {
    const status = await statusLinesWithoutStubs(wt);
    return {
      head: (await git(wt, ['rev-parse', '--verify', '-q', 'HEAD'])).stdout.trim(),
      tip: (await git(wt, ['rev-parse', '--verify', '-q', ref])).stdout.trim(),
      clean: status.ok && status.lines.length === 0,
      branch: await currentBranch(wt),
    };
  };
  const done = (s: Awaited<ReturnType<typeof state>>) =>
    s.head === target && s.tip === target && s.clean && s.branch === branchName;
  if (done(await state())) return false;
  if (!input.otherShiftsUse) await removeStaleIndexLock(wt);
  const step = async (what: string, args: string[]) => {
    const r = await git(wt, args);
    if (r.exitCode !== 0)
      throw new RollbackError(`${what} failed: ${(r.stderr || r.stdout).trim().split('\n')[0] ?? ''}`);
  };
  await step('update-ref', ['update-ref', '-m', 'read-only rollback', ref, target]);
  await step('symbolic-ref', ['symbolic-ref', 'HEAD', ref]);
  await step('reset', ['reset', '--hard', '-q', target]);
  await step('clean', ['clean', '-fdq']);
  const after = await state();
  if (!done(after))
    throw new RollbackError(
      `the worktree is not back at ${target.slice(0, 8)} on ${branchName} (HEAD ${after.head.slice(0, 8) || 'none'}, ` +
        `${branchName} ${after.tip.slice(0, 8) || 'missing'}, ${after.branch ? `on ${after.branch}` : 'detached'}, ` +
        `${after.clean ? 'clean' : 'not clean'})`,
    );
  return true;
}

/** Removes `index.lock` from the worktree's own git admin dir, only when it is a regular file. */
async function removeStaleIndexLock(worktree: string): Promise<void> {
  const r = await git(worktree, ['rev-parse', '--absolute-git-dir']);
  const admin = r.exitCode === 0 ? r.stdout.trim() : '';
  if (!admin) return;
  const lock = join(admin, 'index.lock');
  try {
    if ((await lstat(lock)).isFile()) await unlink(lock);
  } catch {
    // absent or not removable: the reset below fails and says so
  }
}

/**
 * A committing role that may not move branches (tester, writer, architect, a custom path-scoped role) must leave its
 * branch descending from `restoreSha` (the shift's start, or the tip after its last accepted report). Returns the move
 * (`from` restoreSha, `to` the tip) when the tip no longer descends from it, or null. Read in the runner's private
 * repository; the runner's own recorded moves (a sign-off) are accepted. A history that cannot be read counts as a
 * rewrite (fail closed); a missing branch too.
 */
export async function branchRewritten(input: {
  worktree: string;
  branchName: string;
  restoreSha: string;
  cardRef?: string;
  baseBranch?: string;
}): Promise<{ from: string; to: string } | null> {
  const tip = (
    await git(input.worktree, ['rev-parse', '--verify', '-q', `refs/heads/${input.branchName}`])
  ).stdout.trim();
  const move = { from: input.restoreSha, to: tip };
  if (tip === input.restoreSha) return null;
  if (!tip) return move;
  try {
    if (await withTrustedHistory(input.worktree, (h) => h.isAncestor(input.restoreSha, tip))) return null;
  } catch (err) {
    if (!(err instanceof TrustedHistoryError)) throw err;
  }
  const chain = await runnerChain(
    {
      worktree: input.worktree,
      branchName: input.branchName,
      ...(input.cardRef ? { cardRef: input.cardRef } : {}),
      ...(input.baseBranch ? { baseBranch: input.baseBranch } : {}),
      startSha: input.restoreSha,
    },
    tip,
  ).catch(() => null);
  return chain ? null : move;
}

/** Roles that move their branch themselves (rebase, reset): the history rule of `branchRewritten` is not theirs. */
const MOVES_BRANCH_ROLES = new Set(['builder', 'devops-box']);

/** Does `branchRewritten` apply to this shift: a committing, path-scoped role that may not move its branch? */
export function historyRuleApplies(input: GuardInput): boolean {
  return (
    input.permissions.mayCommit &&
    !MOVES_BRANCH_ROLES.has(input.roleKey) &&
    effectiveWritableGlobs(input) !== null
  );
}

export interface DiscardResult {
  discarded: string[];
  /** Out of scope but left alone: not part of the shift's own changes (another process brought it onto the branch). */
  kept: string[];
  /**
   * Set when nothing was discarded: HEAD left the shift's history (`head_moved`), or the shift's commits could not be
   * read in the runner's private repository (`history_unreadable`, `why` says what failed).
   */
  skipped?: { reason: 'head_moved' | 'history_unreadable'; from: string; to: string; why?: string };
}

interface HeadReflogEntry {
  sha: string;
  ts: number;
  subject: string;
}

/**
 * This worktree's HEAD reflog entries since the shift started (`startedAtMs`, one second of slack); every entry when
 * `startedAtMs` is absent. Null when the reflog cannot be read.
 */
async function headReflogSince(
  worktree: string,
  startedAtMs: number | undefined,
): Promise<HeadReflogEntry[] | null> {
  const rl = await git(worktree, ['reflog', 'show', '--date=unix', '--format=%H%x09%gd%x09%gs', 'HEAD']);
  if (rl.exitCode !== 0) return null;
  const since = startedAtMs === undefined ? undefined : Math.floor(startedAtMs / 1000) - 1;
  const out: HeadReflogEntry[] = [];
  for (const line of lines(rl.stdout)) {
    const [sha, sel, subject = ''] = line.split('\t');
    const ts = Number(/@\{(\d+)\}/.exec(sel ?? '')?.[1]);
    if (!sha || !Number.isFinite(ts) || (since !== undefined && ts < since)) continue;
    out.push({ sha, ts, subject });
  }
  return out;
}

/**
 * Paths of the commits this worktree created since the shift started (HEAD reflog), or of its non-merge commits. Read in
 * the runner's private repository: a commit that cannot be read there is not own (its paths are kept, not restored).
 */
async function ownCommitPathsIn(h: TrustedHistory, input: GuardInput, head: string): Promise<Set<string>> {
  const out = new Set<string>();
  const addCommit = async (c: string): Promise<void> => {
    const [first] = await h.parents(c);
    if (!first) return;
    for (const p of await h.diffNames(first, c)) out.add(p);
  };
  if (input.startedAtMs !== undefined) {
    const entries = await headReflogSince(input.worktree, input.startedAtMs);
    if (entries) {
      for (const { sha, subject } of entries) {
        const own =
          /^(commit|cherry-pick|revert)\b/.test(subject) || /^merge .*: Merge made by/.test(subject);
        if (!own) continue;
        try {
          if (!(await h.isAncestor(sha, head))) continue;
          await addCommit(sha);
        } catch (err) {
          if (!(err instanceof TrustedHistoryError)) throw err;
        }
      }
      return out;
    }
  }
  if (head === input.startSha) return out;
  try {
    for (const c of await h.only(head, [input.startSha], undefined, {
      strictNot: true,
      noMerges: true,
    }))
      await addCommit(c);
  } catch (err) {
    if (!(err instanceof TrustedHistoryError)) throw err;
    return new Set();
  }
  return out;
}

/** Out-of-scope paths that are uncommitted (the ones a skipped discard leaves behind). */
export async function uncommittedOutOfScope(input: GuardInput): Promise<string[]> {
  return outOfScope(input, await dirtyPaths(input.worktree));
}

/**
 * Throws away the shift's own out-of-scope changes (uncommitted edits, untracked files and out-of-scope edits it
 * committed since `startSha`) so that the shift-end autocommit never commits them. Never reverts content that arrived
 * through a main or base-branch merge or that another process put on the branch, and does nothing when HEAD left the
 * shift's history (a reset, rebase or rewrite).
 */
export async function discardOutOfScope(input: GuardInput): Promise<DiscardResult> {
  const result: DiscardResult = { discarded: [], kept: [] };
  if (!effectiveWritableGlobs(input)) return result;
  const head = await headOf(input.worktree);
  // nothing committed and nothing out of scope left uncommitted: nothing to read
  if (head === input.startSha && outOfScope(input, await dirtyPaths(input.worktree)).length === 0)
    return result;
  try {
    return await withTrustedHistory(input.worktree, async (h) => {
      if (await headLeftShiftHistory(h, input.startSha, head)) {
        result.skipped = { reason: 'head_moved', from: input.startSha, to: head };
        return result;
      }
      const opts = exemptOpts(input);
      const ex = await mergeExemptionsIn(h, input.startSha, head, opts);
      const committed = await committedPathsIn(h, input.worktree, input.startSha, head, opts);
      const bad = outOfScope(input, await withDirty(input.worktree, committed));
      if (bad.length === 0) return result;
      const done = await restorePathsIn(h, input, head, bad, ex);
      result.discarded = done.restored;
      result.kept = done.kept;
      return result;
    });
  } catch (err) {
    if (!(err instanceof TrustedHistoryError)) throw err;
    return {
      discarded: [],
      kept: [],
      skipped: { reason: 'history_unreadable', from: input.startSha, to: head, why: err.message },
    };
  }
}

/**
 * The per-path restore of `discardOutOfScope`: only the shift's own changes, each to its pre-shift content. What is own
 * and what existed before is decided in the private repository; a path whose pre-shift content cannot be read there is
 * kept. The checkout itself writes in the worktree.
 */
async function restorePathsIn(
  h: TrustedHistory,
  input: GuardInput,
  head: string,
  paths: readonly string[],
  ex: MergeExemptions,
): Promise<{ restored: string[]; kept: string[] }> {
  const out = { restored: [] as string[], kept: [] as string[] };
  const own = new Set([...(await dirtyPaths(input.worktree)), ...(await ownCommitPathsIn(h, input, head))]);
  for (const p of paths) {
    if (!own.has(p)) {
      out.kept.push(p);
      continue;
    }
    const from = ex.restoreFrom.get(p) ?? input.startSha;
    let there: boolean;
    try {
      there = (await h.blobAt(from, p)) !== null;
    } catch (err) {
      if (!(err instanceof TrustedHistoryError)) throw err;
      out.kept.push(p);
      continue;
    }
    if (there) {
      await git(input.worktree, ['checkout', from, '--', p]);
    } else {
      await git(input.worktree, ['rm', '-rf', '--cached', '--ignore-unmatch', '--', p]);
      await git(input.worktree, ['clean', '-fdq', '--', p]);
    }
    out.restored.push(p);
  }
  return out;
}

/**
 * True when HEAD left the shift's history (a reset, rebase or rewrite), read in the private repository: the predicate of
 * `discardOutOfScope` and `restoreOwnPaths`. Throws `TrustedHistoryError` when it cannot be read there.
 */
async function headLeftShiftHistory(h: TrustedHistory, startSha: string, head: string): Promise<boolean> {
  return head !== startSha && !(await h.isAncestor(startSha, head));
}

/**
 * Restores the shift's own changes to `paths` to their content before the shift (the `restoreFrom` of a main or
 * base-branch merge, else `startSha`), staged in the index. Paths this shift did not change are returned in `kept`.
 * Null when HEAD left the shift's history, or it could not be read in the runner's private repository, so nothing was
 * touched.
 */
export async function restoreOwnPaths(
  input: GuardInput,
  paths: readonly string[],
): Promise<{ restored: string[]; kept: string[] } | null> {
  const head = await headOf(input.worktree);
  try {
    return await withTrustedHistory(input.worktree, async (h) => {
      if (await headLeftShiftHistory(h, input.startSha, head)) return null;
      const ex = await mergeExemptionsIn(h, input.startSha, head, exemptOpts(input));
      return restorePathsIn(h, input, head, paths, ex);
    });
  } catch (err) {
    if (err instanceof TrustedHistoryError) return null;
    throw err;
  }
}

/**
 * True when `path` existed before the shift (at the `restoreFrom` of a main or base-branch merge, else `startSha`), read
 * in the runner's private repository. False when it cannot be read there (the path is then treated as new).
 */
export async function existedAtStart(input: GuardInput, path: string): Promise<boolean> {
  const head = await headOf(input.worktree);
  try {
    return await withTrustedHistory(input.worktree, async (h) => {
      const ex = head ? await mergeExemptionsIn(h, input.startSha, head, exemptOpts(input)) : noExemptions();
      const from = ex.restoreFrom.get(path) ?? input.startSha;
      return (await h.blobAt(from, path)) !== null;
    });
  } catch (err) {
    if (err instanceof TrustedHistoryError) return false;
    throw err;
  }
}

/** Post-shift guard (docs/ARCHITECTURE.md section 13.7). Returns the violations; empty means the report may go ahead. */
export async function runGuard(input: GuardInput): Promise<GuardViolation[]> {
  const violations: GuardViolation[] = [];
  const repoWatched = !!input.repoAtStart && readOnlyRole(input);
  if (repoWatched && input.repoAtStart) {
    // GWP-358 gap 4: the pointer first. A repointed `.git` shows every worktree check the answer of a repository of the
    // agent's making, so those checks are not run; the pinned checks below still read the real one.
    const problem = pointerProblem(input.repoAtStart.pin);
    if (problem)
      return [
        { rule: 'readonly_git_pointer_changed', detail: problem },
        ...(await readOnlyRepoViolations(input)).filter((v) => v.rule !== 'readonly_git_pointer_changed'),
      ];
  }
  // A main-branch merge the architect left half done (conflict markers, no merge commit) must not be handed on. While it
  // is in progress the files it brought in sit in the index, so no other path check is meaningful: this is the finding.
  // The builder's merge of the working branch (`aom git update-branch --resolve`) is held the same way.
  if (
    (input.roleKey === 'architect' || input.roleKey === 'builder') &&
    (await git(input.worktree, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).exitCode === 0
  ) {
    return [
      {
        rule: 'merge_unresolved',
        detail:
          input.roleKey === 'architect'
            ? 'A merge of the main branch is still in progress in the worktree: resolve the conflicts, `git add` them, run `git commit --no-edit` and then `aom git verify-merge`'
            : `A merge is still in progress in the worktree: ${unfinishedMergeSteps(input.unfinishedMergeCommands ?? { abort: false, verify: false })}`,
      },
    ];
  }
  const head = (await git(input.worktree, ['rev-parse', 'HEAD'])).stdout.trim();
  // A role that may not commit is not blamed for the runner's own recorded moves of the card branch (a sign-off, a
  // conflict merge): it is judged from the accepted tip. Without a valid chain it is judged from startSha as before.
  let since = input.startSha;
  if (!input.permissions.mayCommit && head !== input.startSha) {
    const links = await runnerChain(input, head).catch(() => null);
    if (links) {
      since = head;
      input.onRunnerMoveAccepted?.({ from: input.startSha, to: head, links });
    }
  }
  let all: string[];
  try {
    all = await changedPaths(input.worktree, since, exemptOpts(input));
  } catch (err) {
    if (!(err instanceof TrustedHistoryError)) throw err;
    // fail closed: the shift's commits are judged only in the private repository, never in the shared clone
    return [
      {
        rule: 'history_unreadable',
        detail: `The shift's commits could not be read into the runner's private repository for ${basename(input.worktree)}: ${err.message}; the guard cannot judge them`,
      },
      ...(input.permissions.mayCommit
        ? []
        : [
            {
              rule: input.roleKey === 'reviewer' ? 'reviewer_modified_code' : 'readonly_role_modified_code',
              detail: 'This role must not change code but the worktree changed: HEAD moved',
            },
          ]),
    ];
  }
  // A read-only role is judged on its own shift only: paths already dirty at the start and unchanged are not its doing
  // (BLOCKERS.md section 3). A role that commits is judged on every path, since its leftovers commit would commit them.
  const untouched = input.permissions.mayCommit
    ? new Set<string>()
    : await untouchedSinceStart(input.worktree, input.dirtyAtStart, all);
  const changed = all.filter((p) => !untouched.has(p));

  if (!input.permissions.mayCommit && (head !== since || changed.length > 0)) {
    violations.push({
      rule: input.roleKey === 'reviewer' ? 'reviewer_modified_code' : 'readonly_role_modified_code',
      detail: `This role must not change code but the worktree changed: ${changed.slice(0, 10).join(', ') || 'HEAD moved'}`,
    });
  }

  if (input.roleKey === 'tester') {
    const bad = outOfScope(input, changed);
    if (bad.length > 0) {
      violations.push({
        rule: 'tester_edited_non_e2e',
        detail: `Testers may only change end-to-end tests (${input.e2eGlobs.join(', ') || 'none configured'}); changed: ${bad.slice(0, 10).join(', ')}`,
      });
    }
  }

  // Any other role with a write scope (writers: documentation; custom roles: their definition's writable globs).
  if (input.roleKey !== 'tester' && effectiveWritableGlobs(input)) {
    const bad = outOfScope(input, changed);
    if (bad.length > 0) {
      violations.push({
        rule:
          input.roleKey === 'writer'
            ? 'writer_edited_non_docs'
            : input.roleKey === 'architect'
              ? 'architect_edited_non_docs'
              : 'edited_outside_writable_globs',
        detail: `${input.roleKey === 'writer' ? 'Writers may only change documentation' : input.roleKey === 'architect' ? 'The architect may only change documentation and its report (never product code or tests, except merge conflicts of the main or base branch)' : 'This role may only change paths matching'} (${effectiveWritableGlobs(input)?.join(', ') || 'nothing'}); changed: ${bad.slice(0, 10).join(', ')}`,
      });
    }
  }

  // Builders never do E2E testing: the tester owns the E2E paths (spec "Testing strategy").
  // Only real test content counts (docs, package.json, lock files and JSON configuration in the E2E folders do not).
  if (input.roleKey === 'builder' && input.e2eGlobs.length > 0) {
    const isE2e = builderE2eMatcher(input.e2eGlobs);
    const e2e = changed.filter((p) => isE2e(p));
    // the conflict build of a stacked card: the base card's recorded head it merges is the trusted base (its tester's
    // specs are not the builder's); only content that equals that commit's is trusted
    const stackTarget = input.baseFromOrigin ? undefined : input.stackTargetSha;
    // GWP-174: without a remote the trusted base is the local base branch, when it is a tip this runner made or recorded
    const local =
      e2e.length > 0 &&
      !input.baseFromOrigin &&
      !stackTarget &&
      !!input.baseBranch &&
      !(await hasRemote(input.worktree));
    // (records of a clone without a remote are keyed by the clone's own path, not the worktree's)
    const clone = local ? await cloneRootOf(input.worktree) : null;
    const sha = input.baseFromOrigin
      ? input.baseSha
      : (stackTarget ??
        (clone && input.baseBranch
          ? ((await trustedLocalBase(clone, input.baseBranch)) ?? undefined)
          : undefined));
    const touched = await netChangedFromBase(
      input.worktree,
      { sha, branch: input.baseBranch, local },
      e2e,
      input.onWarn,
    );
    if (touched.length > 0) {
      violations.push({
        rule: 'builder_edited_e2e',
        detail: `Builders must not write or change end-to-end tests (${input.e2eGlobs.join(', ')}); changed: ${touched.slice(0, 10).join(', ')}`,
        paths: touched.slice(0, GUARD_VIOLATION_PATHS_MAX),
      });
    }
  }

  const branch = await currentBranch(input.worktree);
  if (branch !== input.branchName) {
    violations.push({
      rule: 'wrong_branch',
      detail: `The worktree must stay on ${input.branchName} but is on ${branch ?? 'a detached HEAD'}`,
    });
  }
  if (repoWatched) {
    violations.push(...(await readOnlyRepoViolations(input)));
    const pinnedTip = await pinnedBranchTip(input);
    if (pinnedTip !== undefined && pinnedTip !== head)
      violations.push({
        rule: 'readonly_ref_changed',
        detail: `refs/heads/${input.branchName} is at ${pinnedTip.slice(0, 8) || 'nothing'}, the worktree shows ${head.slice(0, 8)}`,
      });
  } else {
    const other = await otherBranchViolation(input);
    if (other) violations.push(other);
  }
  if (input.clientRef && input.cardRef && input.permissions.mayCommit)
    violations.push(...(await internalRefViolations(input)));
  return violations;
}

/**
 * An intake card's commits and branches use its client ticket, never its internal ref. internal_ref_in_commits: the
 * commits this shift added that are not on the base branch name the card's own ref. internal_ref_in_branch: the current
 * branch (when it is not the assigned one) or a branch this shift created or moved names it. The assigned card branch
 * is the runner's choice (an in-flight card's legacy name, or the fallback for an unusable ticket) and is never flagged.
 */
export async function internalRefViolations(input: GuardInput): Promise<GuardViolation[]> {
  const cardRef = input.cardRef;
  const clientRef = input.clientRef;
  if (!cardRef || !clientRef || !guardsInternalRef({ ref: clientRef, isClientRef: true }, cardRef)) return [];
  const out: GuardViolation[] = [];
  // GWP-80: with a remote the boundary is trusted shas only (the start, origin's base read at the start, the recorded
  // base tips), never the clone's `origin/<base>`, which a session can point at HEAD to hide its commits
  // GWP-108: without a remote the boundary is the recorded tips too (the clone's `origin/<base>` can only be forged)
  const remote = await hasRemote(input.worktree);
  const trustedBase = input.baseFromOrigin && input.baseSha ? input.baseSha : null;
  const base = trustedBase;
  const boundary = [
    ...new Set([input.startSha, ...(trustedBase ? [trustedBase] : []), ...(input.baseTipShas ?? [])]),
  ];
  const commits = await commitsWithInternalRef(input.worktree, ['HEAD', '--not', ...boundary], cardRef);
  if (commits.length > 0) {
    // the hint only (the boundary above decides): origin's base sha when known, else the base by name
    const hintBase = base ?? (remote && input.baseBranch ? `origin/${input.baseBranch}` : null);
    const mergeBase = hintBase ? `$(git merge-base HEAD ${hintBase})` : '<the commit before your first one>';
    out.push({
      rule: 'internal_ref_in_commits',
      detail: `Commit messages on this card must use ${clientRef}, not ${cardRef}: ${describeCommits(commits)}. Reword them (the branch is not pushed): the last one with git commit --amend -m "${clientRef}: ..."; older ones with git reset --soft ${mergeBase} and one new commit`,
    });
  }
  const names = new Set<string>();
  const current = await currentBranch(input.worktree);
  if (current && current !== input.branchName) names.add(current);
  const now = await snapshotBranches(input.worktree);
  const movedNow = Object.keys(now).filter((b) => {
    const tip = now[b] as string;
    return !(b === input.branchName || input.branchesAtStart[b] === tip || isRunnerOwnedBranch(b));
  });
  if (movedNow.length > 0) {
    const check = async (h: TrustedHistory | null): Promise<void> => {
      for (const b of movedNow) {
        const tip = now[b] as string;
        if (h && (await isSyncOnly(h, tip, input.branchesAtStart[b], input.originTips ?? []))) continue;
        names.add(b);
      }
    };
    // the private repository cannot be opened: no move is confirmed as a sync (fail closed)
    await withTrustedHistory(input.worktree, (h) => check(h)).catch(() => check(null));
  }
  names.delete(input.branchName);
  const bad = [...names].filter((b) => mentionsInternalRef(b, cardRef)).sort();
  if (bad.length > 0)
    out.push({
      rule: 'internal_ref_in_branch',
      detail: `Branches of this card must use ${clientRef}, not ${cardRef}: ${bad.slice(0, 10).join(', ')}. Work on ${input.branchName} and delete ${bad.length === 1 ? 'that branch' : 'those branches'}`,
    });
  return out;
}

/**
 * What the brief adds to the other-branch guard: the branch part of the card's client ticket (its ticket-named branches
 * are its own) and the project's card branch prefix (branches under it are card branches). Older servers send neither.
 * With the card ref: the client ticket that turns on the internal-ref checks (only when it differs from the card ref).
 */
export function workRefGuardInput(
  card: { ref?: string; workRef?: string; isClientRef?: boolean },
  project: { branchPrefix?: string },
): Pick<GuardInput, 'ownTicketBranchPart' | 'cardBranchPrefix' | 'clientRef'> {
  const part = card.isClientRef && card.workRef ? workRefBranchPart(card.workRef) : null;
  const client =
    card.isClientRef &&
    card.workRef &&
    card.ref &&
    guardsInternalRef({ ref: card.workRef, isClientRef: true }, card.ref)
      ? card.workRef
      : null;
  return {
    ...(part ? { ownTicketBranchPart: part } : {}),
    ...(project.branchPrefix ? { cardBranchPrefix: project.branchPrefix } : {}),
    ...(client ? { clientRef: client } : {}),
  };
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The card ref a branch name carries (`backup/gwp-63-x` -> `GWP-63`), for the project's key; null when none. `own`: the
 * card's own client ticket part (`ABC-1`) maps the card's ticket-named branches (`aom/ABC-1-x`) to its own ref.
 */
export function cardRefOfBranch(
  name: string,
  projectKey: string | undefined,
  own?: { cardRef: string; ticketPart: string },
): string | null {
  if (projectKey) {
    const m = new RegExp(`(?:^|/)(${escapeRe(projectKey)}-\\d+)(?=$|[-/_.])`, 'i').exec(name);
    if (m?.[1]) return m[1].toUpperCase();
  }
  if (own?.ticketPart && own.cardRef) {
    if (new RegExp(`(?:^|/)${escapeRe(own.ticketPart)}(?=$|[-/_.])`, 'i').test(name))
      return own.cardRef.toUpperCase();
  }
  return null;
}

/**
 * GWP-538: the branch belongs to another card: it carries a card ref that is not this card's, or it sits under a card
 * branch prefix without carrying this card's ref.
 */
export function isOtherCardBranch(
  b: string,
  input: Pick<GuardInput, 'cardRef' | 'projectKey' | 'ownTicketBranchPart' | 'cardBranchPrefix'>,
): boolean {
  const ownTicket =
    input.cardRef && input.ownTicketBranchPart
      ? { cardRef: input.cardRef, ticketPart: input.ownTicketBranchPart }
      : undefined;
  const ref = cardRefOfBranch(b, input.projectKey, ownTicket);
  if (ref) return ref !== input.cardRef?.toUpperCase();
  return (
    CARD_BRANCH_PREFIXES.some((p) => b.startsWith(p)) ||
    (!!input.cardBranchPrefix && b.startsWith(input.cardBranchPrefix))
  );
}

/** Heads this worktree's HEAD pointed at through a commit-creating action since the shift began; null: unknown. */
export async function shiftHeadShas(input: GuardInput): Promise<Set<string> | null> {
  const cfg = await git(input.worktree, ['config', '--get', 'core.logAllRefUpdates']);
  if (cfg.stdout.trim() === 'false') return null;
  const entries = await headReflogSince(input.worktree, input.startedAtMs);
  if (!entries) return null;
  // checkouts, resets and a rebase's own start/finish only point HEAD at commits that exist already
  return new Set(
    entries
      .filter((e) => !/^(checkout|reset):|^rebase( -i)? \((start|finish)\):/.test(e.subject))
      .map((e) => e.sha),
  );
}

/**
 * The moved branch's tip, or one of its new commits that is not on the card branch nor on origin (as the runner learned
 * it), was created by this shift. Read in the private repository; when that fails the move counts as this shift's
 * (fail closed) and `why` says so.
 */
async function madeByThisShift(
  h: TrustedHistory | null,
  input: GuardInput,
  now: BranchSnapshot,
  tip: string,
  before: string | undefined,
  shas: Set<string>,
): Promise<{ made: boolean; why?: string }> {
  if (shas.has(tip)) return { made: true };
  if (!h) return { made: true, why: "the runner's private repository could not be opened" };
  const card = now[input.branchName];
  try {
    const own = await h.only(tip, [
      ...(input.originTips ?? []),
      ...(card ? [card] : []),
      ...(before ? [before] : []),
    ]);
    return { made: own.some((c) => shas.has(c)) };
  } catch (err) {
    return { made: true, why: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * gate-fixes-4 Rework 2/3: the card branch has commits of its own that are not on the moved branch `tip`, counted from
 * origin's base tip when it is known (earlier rounds' commits count: a rework shift may add none), else from the shift's
 * start. With none, the shift likely committed on that branch by mistake.
 */
/** gate-fixes-4 Rework 3: a role that can neither edit nor commit (no git write scope): it cannot have moved a branch. */
const readOnlyRole = (input: GuardInput): boolean =>
  !input.permissions.mayCommit &&
  !!input.permissions.allowedTools &&
  !input.permissions.allowedTools.includes('edit');

async function cardHasOwnWork(
  h: TrustedHistory | null,
  input: GuardInput,
  now: BranchSnapshot,
  tip: string,
): Promise<boolean> {
  const card = now[input.branchName];
  const from = input.baseSha ?? input.startSha;
  if (!card || !from || !h) return false;
  try {
    // GWP-174: an exclusion that cannot be read (a forged or unreadable moved tip) means no own work, never a dropped one
    return (await h.only(card, [from, tip], 1, { strictNot: true })).length > 0;
  } catch {
    return false;
  }
}

/**
 * commits_on_other_branch. Main, the working and base branch, and the card's own other branches are refused whenever
 * they gain local commits. Any other branch (another card's: its ref in the name, a card branch prefix, or checked out in
 * a sibling worktree; and, card 9, a non-card branch such as `scratch`) is refused only when this shift made the move
 * (its commits are in this worktree's HEAD reflog since the shift started); without a HEAD reflog it is refused too. A
 * non-card branch that passes is told as a WARN (`onWarn`: the runner log and the card's activity).
 */
export async function otherBranchViolation(input: GuardInput): Promise<GuardViolation | null> {
  const now = await snapshotBranches(input.worktree);
  const siblings = await siblingWorktreeBranches(input.worktree);
  const protectedSet = new Set(input.protectedBranches ?? []);
  // GWP-80: origin's default branch comes in `protectedBranches` (read from origin at the shift start); the clone's
  // origin/HEAD is never read here (sessions can write it)
  if (input.baseBranch) protectedSet.add(input.baseBranch);
  const ownRef = input.cardRef?.toUpperCase();
  const ownTicket =
    input.cardRef && input.ownTicketBranchPart
      ? { cardRef: input.cardRef, ticketPart: input.ownTicketBranchPart }
      : undefined;
  const candidates = Object.keys(now).filter(
    (b) => b !== input.branchName && input.branchesAtStart[b] !== now[b] && !isRunnerOwnedBranch(b),
  );
  // the common case (no other branch moved) opens nothing
  if (candidates.length === 0) return null;
  // GWP-108: ancestry is read in the runner's private repository; when it cannot be opened nothing is a sync
  const moved = await withTrustedHistory(input.worktree, (h) =>
    judgeMoves(h, input, now, candidates, siblings, protectedSet, ownRef, ownTicket),
  ).catch(() => judgeMoves(null, input, now, candidates, siblings, protectedSet, ownRef, ownTicket));
  if (moved.length === 0) return null;
  const unread = input.originReadError
    ? `; ${originReadFailed(input.originReadError)} at the shift start, so a move to origin's tip could not be confirmed`
    : '';
  return {
    rule: 'commits_on_other_branch',
    detail: `Branches other than ${input.branchName} changed: ${moved.join(', ')}${unread}`,
  };
}

async function judgeMoves(
  h: TrustedHistory | null,
  input: GuardInput,
  now: BranchSnapshot,
  candidates: readonly string[],
  siblings: Set<string>,
  protectedSet: Set<string>,
  ownRef: string | undefined,
  ownTicket: { cardRef: string; ticketPart: string } | undefined,
): Promise<string[]> {
  let shas: Set<string> | null | undefined;
  const moved: string[] = [];
  for (const b of candidates) {
    const tip = now[b] as string;
    const before = input.branchesAtStart[b];
    if (h && (await isSyncOnly(h, tip, before, input.originTips ?? []))) continue;
    let provenance: boolean;
    if (
      protectedSet.has(b) &&
      !siblings.has(b) &&
      (readOnlyRole(input) || (await cardHasOwnWork(h, input, now, tip)))
    ) {
      // GWP-174: the excuse is for a move made elsewhere; one made in this worktree (or of unknown provenance) is refused
      if (shas === undefined) shas = await shiftHeadShas(input);
      if (shas === null) {
        moved.push(`${b} (provenance unknown: this worktree keeps no HEAD reflog)`);
        continue;
      }
      const made = await madeByThisShift(h, input, now, tip, before, shas);
      if (made.why) {
        moved.push(`${b} (could not be checked in the runner's private repository: ${made.why})`);
        continue;
      }
      if (made.made) {
        moved.push(`${b} (commits made in this worktree)`);
        continue;
      }
      // gate-fixes-4 Rework 2: main (or the working or base branch) gained commits in the owner's checkout while the
      // card branch holds work of its own: a person's hand commit, not the shift's. It never reaches the card (the
      // runner leaves commits only on the local base out of it) nor origin (NOT PUSHED), so it does not block the card.
      input.onWarn?.(
        `${b} gained commits during the shift (now ${tip.slice(0, 10)}) outside this card branch; not counted against the shift because ${readOnlyRole(input) ? 'its role cannot edit or commit' : `${input.branchName} has commits of its own`}. They are not pushed and not part of the card`,
      );
      continue;
    }
    // card 9: a branch that is not protected, not a card's and not in a sibling worktree (`scratch`, `feature/x` in the
    // owner's checkout) is judged by provenance too: a person's hand commit there passes, with a WARN
    let nonCard = false;
    if (protectedSet.has(b)) provenance = siblings.has(b);
    else if (siblings.has(b)) provenance = true;
    else {
      const ref = cardRefOfBranch(b, input.projectKey, ownTicket);
      // the card's own other branches stay strict
      if (ref && ref === ownRef) provenance = false;
      else {
        provenance = true;
        nonCard =
          ref === null &&
          !CARD_BRANCH_PREFIXES.some((p) => b.startsWith(p)) &&
          !(!!input.cardBranchPrefix && b.startsWith(input.cardBranchPrefix));
      }
    }
    if (!provenance) {
      moved.push(b);
      continue;
    }
    if (shas === undefined) shas = await shiftHeadShas(input);
    if (shas === null) {
      moved.push(`${b} (provenance unknown: this worktree keeps no HEAD reflog)`);
      continue;
    }
    const made = await madeByThisShift(h, input, now, tip, before, shas);
    if (made.why) moved.push(`${b} (could not be checked in the runner's private repository: ${made.why})`);
    else if (made.made) moved.push(`${b} (commits made in this worktree)`);
    else if (nonCard)
      input.onWarn?.(`${b} gained commits during the shift outside this worktree; not counted`);
  }
  return moved;
}

/** The card branch's value read from the pinned repository (never through the worktree's `.git`); undefined when unreadable. */
export async function pinnedBranchTip(input: GuardInput): Promise<string | undefined> {
  const snap = input.repoAtStart;
  if (!snap || !input.branchName) return undefined;
  const r = await git(snap.pin.commonDir, ['rev-parse', '--verify', '-q', `refs/heads/${input.branchName}`], {
    env: { GIT_DIR: snap.pin.commonDir },
  });
  return r.exitCode === 0 ? r.stdout.trim() : '';
}

const RULE_SUMMARY_MAX = 10;

/** The changes to the shared repository a read-only shift may not make, as guard violations (one per rule). */
export function violationsOf(changes: readonly RepoChange[]): GuardViolation[] {
  const byRule = new Map<string, RepoChange[]>();
  for (const c of changes) byRule.set(c.rule, [...(byRule.get(c.rule) ?? []), c]);
  return [...byRule].map(([rule, list]) => ({
    rule,
    detail: `${list
      .slice(0, RULE_SUMMARY_MAX)
      .map((c) => c.detail)
      .join('; ')}${list.length > RULE_SUMMARY_MAX ? `; and ${list.length - RULE_SUMMARY_MAX} more` : ''}`,
    paths: list.map((c) => c.name).slice(0, GUARD_VIOLATION_PATHS_MAX),
  }));
}

/**
 * GWP-358: what a read-only shift changed in refs, config, hooks, info and the worktree pointer, judged by value.
 * GWP-538: a ref change put on another writer is no violation of this shift; it is told through `onWarn`.
 */
export async function readOnlyRepoViolations(
  input: RepoCompareInput & Pick<GuardInput, 'branchName' | 'onWarn'>,
): Promise<GuardViolation[]> {
  const snap = input.repoAtStart;
  if (!snap) return [];
  try {
    const now = await readRepoState(snap.pin, input.branchName, snap.hookDirs);
    const changes = await compareRepo(snap, now, repoCompareOpts(input));
    for (const c of changes)
      if (c.by === 'other')
        input.onWarn?.(`${c.detail} during this shift: left as is (${c.why ?? 'another writer'})`);
    return violationsOf(changes.filter((c) => c.by === 'shift'));
  } catch (err) {
    return [
      {
        rule: 'readonly_repo_unverifiable',
        detail: `the repository could not be compared with its snapshot: ${err instanceof Error ? err.message : String(err)}`,
      },
    ];
  }
}

/**
 * The journal, sibling and origin knowledge the comparison excuses runner and owner writes with, and (GWP-538) what it
 * tells another writer's branch change by: the protected branches, another card's branch name and a live writer.
 */
export function repoCompareOpts(input: RepoCompareInput): CompareOpts {
  const pin = input.repoAtStart?.pin;
  const protectedBranches = [
    ...(input.protectedBranches ?? []),
    ...(input.baseBranch ? [input.baseBranch] : []),
  ];
  return {
    journal: input.refJournal?.() ?? [],
    protectedBranches,
    otherCardBranch: (b) => isOtherCardBranch(b, input),
    ...(input.otherWriterLive ? { otherWriterLive: input.otherWriterLive } : {}),
    ...(input.runnerConfigKeys ? { runnerConfigKeys: input.runnerConfigKeys() } : {}),
    ...(input.committingBranches ? { committingBranches: input.committingBranches() } : {}),
    ...(input.originNow ? { originNow: input.originNow } : {}),
    ...(pin
      ? {
          isAncestor: async (a: string, b: string) =>
            (
              await git(pin.commonDir, ['merge-base', '--is-ancestor', a, b], {
                env: { GIT_DIR: pin.commonDir },
              })
            ).exitCode === 0,
        }
      : {}),
  };
}
