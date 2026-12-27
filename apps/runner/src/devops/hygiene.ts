import { existsSync, realpathSync } from 'node:fs';
import { basename, sep } from 'node:path';
import {
  type HousekeepingSkip,
  HYGIENE_PROBLEM_LABEL,
  type HygieneProblemKind,
  type HygieneRepoResult,
  type HygieneReport,
  type HygieneRepoSpec,
  type HygieneSpec,
  isSafeGitRef,
  normalizeRemoteUrl,
} from '@aom/shared';
import { devopsWrittenFolderOf } from '../box/grant-record.ts';
import { type BranchLedger, ledgerRepoKey } from '../git/branch-ledger.ts';
import { recordWorkingConflict } from '../git/conflict-record.ts';
import {
  casUpdateRef,
  currentBranch,
  git,
  hasCommit,
  hasRemote,
  moveBranchAt,
  type OriginRefs,
  originRefs,
  revParse,
} from '../git/git.ts';
import { AppIdentityError, type BoundPostAs, committerEnv, inContext } from '../git/identity.ts';
import {
  bringBack,
  fetchOrigin,
  ingest,
  isAncestorIn,
  pushFrom,
  signingArgs,
  withMergeRepo,
  withPrivateWorktree,
} from '../git/merge-repo.ts';
import { noteOriginTips, originTipsSeen } from '../git/origin-seen.ts';
import { latestTip, markTipPushed, recordTip, ruleA } from '../git/pushable-tips.ts';
import { changedFiles } from '../git/sweep.ts';
import { withTrustedHistory } from '../git/trusted-history.ts';
import { type ChangeStateLookup, cleanFinishedCards } from './branch-cleanup.ts';
import {
  migrateSavedWorkBranches,
  type SavedWorkIdentity,
  saveCommitsStash,
  saveUncommittedWork,
} from './saved-work.ts';
import { mayDeleteLocal } from './tidy-up-rules.ts';

/**
 * Repository hygiene of one workstation (docs/design/phases.md, "DevOps repository hygiene and the working branch").
 * Deterministic git, run by the runner's fixed tidy-up routine (quiet-approvals [B4]; no AI session):
 *
 * - the working branch must be confirmed: while the repository has none, nothing is committed, pulled or pushed, and
 *   the uncommitted changes are only reported (the server turns that into a question on the desk);
 * - uncommitted edits in the user's checkout are stored in a stash entry, never pushed (files that
 *   look like secrets are skipped); the checkout itself and the working branch are never touched by that;
 * - a working branch the remote REWROTE (force-push dropped commits that the local branch still has) is realigned to
 *   the remote, never merged and never pushed; local commits that were never on the remote go to a stash entry (no branch, never pushed);
 * - on the working branch: pull (fast-forward, else rebase when the tree is clean), push what is unpushed;
 * - on any other branch: leave the working tree alone, only move the working branch ref and push it;
 * - merged branches of finished cards are deleted locally, never an unmerged one;
 * - branches of done or cancelled cards are removed from origin, the clone and their worktree once their work is in the
 *   working branch, migrated (rebased) or their pull request is closed (branch-cleanup.ts; the project can turn it off);
 * - whatever cannot be resolved (conflict, auth failure, missing clone) is reported as the repository's problem.
 */

const MAX_FILES = 50;
const AUTH_RE =
  /authentication failed|permission denied|could not read (username|password)|publickey|access denied|terminal prompts disabled|invalid credentials|requested url returned error: 40[13]|repository not found/i;

export interface HygieneRun {
  report: HygieneReport;
  /** The git commands that changed something (fetch, commit, pull, push, branch deletion), for `aom devops-done`. */
  commands: string[];
  summary: string;
}

/**
 * How one repository reaches its remote when its project posts as an app: extra `-c` pairs and the environment of the
 * git process (may hold a token; never logged), plus the app's identity for commits a pull rewrites.
 */
export interface HygieneNetAuth {
  args: string[];
  env: Record<string, string>;
  identity?: { name: string; email: string };
}

class Repo {
  readonly commands: string[] = [];
  /** Null = plain git with the user's own credentials, exactly as without an app. */
  net: HygieneNetAuth | null = null;
  /** The "Sign off commits (DCO)" setting in effect for this repository. */
  signOff = false;
  /** Whose name the saved-work stashes carry; undefined = an older server sent none (git config only, as before). */
  saved?: SavedWorkIdentity;
  /** The project this repository belongs to (context of an app identity failure). */
  projectKey = '';
  constructor(
    readonly path: string,
    /** The DevOps shift's own identity: the committer of commits a pull rewrites in a repository not on an app. */
    readonly plainIdentity?: { name: string; email: string },
  ) {}

  /** Runs git; `log` records the command for the audit trail. */
  async git(args: string[], log = false, config: string[] = []) {
    const full = [...config.flatMap((c) => ['-c', c]), ...args];
    if (log) this.commands.push(`git -C ${this.path} ${args.join(' ')}`);
    return git(this.path, full);
  }

  /** A local command that rewrites commits (a rebase): the committer is the app's or the shift's identity. */
  async rewrite(args: string[]) {
    this.commands.push(`git -C ${this.path} ${args.join(' ')}`);
    const who = this.net ? this.net.identity : this.plainIdentity;
    return git(this.path, args, who ? { env: committerEnv(who) } : {});
  }

  /** A command that talks to origin (fetch, pull, push): with the app's auth on an app repository. */
  async remote(args: string[], log = true, rewrites = false) {
    if (!this.net) {
      if (!rewrites || !this.plainIdentity) return this.git(args, log);
      if (log) this.commands.push(`git -C ${this.path} ${args.join(' ')}`);
      return git(this.path, args, { env: committerEnv(this.plainIdentity) });
    }
    if (log) this.commands.push(`git -C ${this.path} ${args.join(' ')}`);
    const env = {
      ...this.net.env,
      ...(rewrites && this.net.identity ? committerEnv(this.net.identity) : {}),
    };
    return git(this.path, [...this.net.args, ...args], { env });
  }
}

const first = (s: string) => s.trim().split('\n')[0]?.trim() ?? '';
const failText = (r: { stderr: string; stdout: string }) =>
  first(r.stderr) || first(r.stdout) || 'git failed';

/** Short names of the branches of the clone (local and origin), without the agent branches. */
async function listBranches(repo: Repo, prefix: string): Promise<string[]> {
  const r = await repo.git(['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes/origin']);
  const names = new Set<string>();
  for (const ref of r.stdout.split('\n')) {
    const m = /^refs\/(?:heads|remotes\/origin)\/(.+)$/.exec(ref.trim());
    if (m?.[1] && m[1] !== 'HEAD') names.add(m[1]);
  }
  return [...names].filter((b) => !(prefix && b.startsWith(prefix))).sort();
}

/** Branches checked out in some worktree of the clone (they cannot be deleted or moved). */
async function checkedOut(repo: Repo): Promise<Set<string>> {
  const r = await repo.git(['worktree', 'list', '--porcelain']);
  const out = new Set<string>();
  for (const l of r.stdout.split('\n')) {
    const m = /^branch refs\/heads\/(.+)$/.exec(l.trim());
    if (m?.[1]) out.add(m[1]);
  }
  return out;
}

/**
 * GWP-108: is `a` an ancestor of (or the same commit as) `b`? Read in the runner's private repository (both commits
 * re-hashed on the way in), never in the shared clone's object store. When it cannot be answered there the hygiene run
 * is marked as an error and the answer is no (fail closed: nothing is moved forward or pushed on it).
 */
async function isAncestor(repo: Repo, res: HygieneRepoResult, a: string, b: string): Promise<boolean> {
  try {
    return await withTrustedHistory(repo.path, (h) => h.isAncestor(a, b));
  } catch (err) {
    mark(res, 'error', err instanceof Error ? err.message : String(err));
    return false;
  }
}

/** The key of the runner's private record of origin's tip of `wb` as hygiene last read it (not a ref of any clone). */
export const originReadRef = (wb: string): string => `refs/guildwise/origin-read/heads/${wb}`;

/**
 * Did origin force-update `<wb>`? Yes when an earlier tip of origin's branch, as the runner itself learned it (its own
 * ls-remote reads and pushes, and the tips it recorded as pushed or fast-forwarded to origin), was dropped from the
 * branch (not reachable from origin's tip `originSha`) and the local branch `tip` is that value, behind it or on top of
 * it, while the local branch is not simply contained in origin's. `unique` are the local commits that were never on
 * origin (oldest first), the only work a realignment could lose. Never reads the clone's `refs/remotes/origin/<wb>` or
 * its reflog; every ancestry question is read in the runner's private repository (an old tip that cannot be read there
 * is skipped). A tip the runner cannot read there: no answer (null) and an error is marked.
 */
async function rewrittenRemote(
  repo: Repo,
  res: HygieneRepoResult,
  wb: string,
  tip: string,
  originSha: string,
  priorOriginRead: string | null = null,
): Promise<{ unique: string[] } | null> {
  const olds = new Set(await originTipsSeen(repo.path, { branches: [wb] }));
  if (priorOriginRead) olds.add(priorOriginRead);
  const rec = await latestTip(repo.path, `refs/heads/${wb}`).catch(() => null);
  if (rec && (rec.pushed || rec.how === 'merged')) olds.add(rec.sha);
  olds.delete(originSha);
  try {
    return await withTrustedHistory(repo.path, async (h) => {
      if (await h.isAncestor(tip, originSha)) return null;
      const readable: string[] = [];
      let dropped = false;
      for (const o of olds) {
        try {
          if (!dropped) {
            if (await h.isAncestor(o, originSha)) {
              readable.push(o);
              continue;
            }
            if ((await h.isAncestor(tip, o)) || (await h.isAncestor(o, tip))) dropped = true;
          }
          readable.push(o);
        } catch {
          // an old tip that cannot be read in the private repository is skipped
        }
      }
      if (!dropped) return null;
      return { unique: (await h.only(tip, [originSha, ...readable])).reverse() };
    });
  } catch (err) {
    mark(res, 'error', err instanceof Error ? err.message : String(err));
    return null;
  }
}

/**
 * Realigns the local working branch to the rewritten remote. Local commits that were never on the remote are kept on a
 * saved-work branch first and named in the result. Nothing is pushed to the working branch.
 */
async function realignRewritten(
  repo: Repo,
  res: HygieneRepoResult,
  wb: string,
  unique: string[],
  checkedOutHere: boolean,
  /** Rule B: origin's tip from ls-remote, never `refs/remotes/origin/<wb>`. */
  originSha: string,
): Promise<void> {
  const info: NonNullable<HygieneRepoResult['rewritten']> = {
    branch: wb,
    realigned: false,
    commits: [],
    pushed: false,
  };
  if (unique.length) {
    const subjects = await repo.git(['log', '--no-walk=unsorted', '--format=%h %s', ...unique.slice(0, 20)]);
    info.commits = subjects.stdout.split('\n').filter(Boolean);
    const tip = (await repo.git(['rev-parse', `refs/heads/${wb}`])).stdout.trim();
    let kept: { stash: string; error?: string };
    try {
      kept = await saveCommitsStash(repo.path, tip, {
        count: unique.length,
        branch: wb,
        signOff: repo.signOff,
        log: (c) => repo.commands.push(c),
        ...(repo.saved ? { identity: repo.saved } : {}),
      });
    } catch (err) {
      // The app cannot be used: no safe copy, so the branch stays as it is.
      markAppFailure(repo, res, err);
      res.rewritten = info;
      return;
    }
    if (!kept.stash) {
      // Without a safe copy the branch stays as it is.
      mark(
        res,
        'error',
        `${wb} was rewritten on origin but its own commits could not be saved: ${kept.error}`,
      );
      res.rewritten = info;
      return;
    }
    info.savedStash = kept.stash;
  }
  const moved = checkedOutHere
    ? await repo.git(['reset', '--keep', originSha], true)
    : await repo.git(['branch', '-f', wb, originSha], true);
  if (moved.exitCode === 0) {
    info.realigned = true;
    res.actions.push(
      `origin/${wb} was rewritten (commits were removed there): ${wb} now matches it${info.savedBranch ? `; ${unique.length} local commit(s) that were never on origin are kept on ${info.savedBranch}` : ''}; nothing was pushed to ${wb}`,
    );
  } else {
    res.actions.push(
      `origin/${wb} was rewritten but ${wb} not realigned yet: ${checkedOutHere ? 'your own unsaved edits are in the way' : failText(moved)}`,
    );
  }
  res.rewritten = info;
}

/** The user's own uncommitted edits go to a stash entry (local, never pushed), never onto the working branch. */
async function saveWork(repo: Repo, res: HygieneRepoResult, remote: boolean): Promise<void> {
  let outcome: Awaited<ReturnType<typeof saveUncommittedWork>>;
  try {
    outcome = await saveUncommittedWork(repo.path, {
      signOff: repo.signOff,
      log: (c) => repo.commands.push(c),
      ...(repo.saved ? { identity: repo.saved } : {}),
    });
  } catch (err) {
    markAppFailure(repo, res, err);
    return;
  }
  const { saved, error } = outcome;
  if (saved?.stash) {
    res.savedWork = saved;
    res.actions.push(
      `stored ${saved.files.length} unsaved file(s) in a stash (git stash list: '${saved.stash}'); your checkout was not changed`,
    );
  } else if (saved?.skipped.length) {
    res.savedWork = saved;
  }
  if (saved?.skipped.length)
    res.actions.push(
      `left ${saved.skipped.length} file(s) that look like secrets alone: ${saved.skipped.slice(0, 5).join(', ')}`,
    );
  if (error) mark(res, /authentication|permission|denied/i.test(error) ? 'auth_failed' : 'error', error);
}

const mark = (res: HygieneRepoResult, kind: HygieneProblemKind, detail: string) => {
  // The first problem wins, except that an unconfirmed branch is always the one to ask about.
  if (!res.problem || kind === 'needs_branch') res.problem = { kind, detail };
};

/** An app that cannot be used marks the repository; any other error is not ours to swallow. */
function markAppFailure(repo: Repo, res: HygieneRepoResult, err: unknown): void {
  if (!(err instanceof AppIdentityError)) throw err;
  mark(
    res,
    'app_identity_failed',
    inContext(err, { projectKey: repo.projectKey, operation: 'hygiene' }).message,
  );
}

/** Worktrees of the clone (other than the clone itself) that have a running shift. */
async function busyShiftWorktrees(repo: Repo, busy: string[]): Promise<string[]> {
  if (busy.length === 0) return [];
  const r = await repo.git(['worktree', 'list', '--porcelain']);
  const mine = r.stdout
    .split(/\n\n+/)
    .slice(1)
    .map((b) => /^worktree (.+)$/m.exec(b)?.[1])
    .filter((p): p is string => !!p);
  const real = (p: string) => {
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  };
  const busyReal = new Set(busy.map(real));
  return mine.filter((p) => busyReal.has(real(p)));
}

export interface HygieneDeps {
  /** State of a card's pull request on its git host (answered by the runner, which holds the logins). */
  changeState?: ChangeStateLookup;
  /**
   * The app auth of one origin URL: null for a repository not on an app (plain git, exactly as today, never the
   * runner's own credentials). Throws `AppIdentityError` when the app is selected but cannot be used.
   */
  appAuth?: (url: string) => Promise<HygieneNetAuth | null>;
  /**
   * The DevOps shift's resolved commit identity. Hygiene used to run in the engineer's process, whose environment set
   * it as committer; a repository not on an app keeps that committer for the commits a pull rewrites.
   */
  identity?: { name: string; email: string };
  /** Whether "Sign off commits (DCO)" is in effect for the repository with this normalized remote URL. */
  signOff?: (remoteUrlNormalized: string) => boolean;
  /** The repository's post-as entry bound to this runner's probe: the stash commits of an app repository carry the bot. */
  postAs?: (remoteUrlNormalized: string) => BoundPostAs | null;
  /** The card branches this runner created or pushed (T1): absent, nothing is deleted on origin. */
  ledger?: BranchLedger;
  /**
   * quiet-approvals [B4]: this computer's code folders (`repoRoots`). When given, a clone whose real path is not inside
   * one of them is reported `missing` and left alone, whatever path the server named.
   */
  repoRoots?: readonly string[];
  /** The runner's worktree folders: a finished card's worktree is removed only inside them (the removal guard). */
  worktreeRoots?: readonly string[];
}

/** [B4] Is `path` (by its real path) inside one of `roots` (each by its real path), separator-aware? */
export function insideRepoRoots(path: string, roots: readonly string[]): boolean {
  const real = (p: string): string | null => {
    try {
      return realpathSync(p);
    } catch {
      return null;
    }
  };
  const target = real(path);
  if (!target) return false;
  return roots.some((r) => {
    const root = real(r);
    return !!root && (target === root || target.startsWith(root.endsWith(sep) ? root : root + sep));
  });
}

export async function hygieneRepo(
  spec: HygieneRepoSpec,
  busyWorktrees: string[] = [],
  deps: HygieneDeps = {},
): Promise<{
  result: HygieneRepoResult;
  commands: string[];
  conflict?: { head: string; originHead: string };
}> {
  const res: HygieneRepoResult = {
    repoId: spec.repoId,
    actions: [],
    problem: null,
    branches: [],
    uncommitted: [],
    pushed: false,
    removedBranches: [],
    cleaned: [],
    skipped: [],
  };
  const repo = new Repo(spec.localPath, deps.identity);
  /** B2: the shas a working-branch conflict was seen at (outside the wire result), for conflict-record.ts. */
  let conflict: { head: string; originHead: string } | undefined;
  const done = (c = conflict) => ({ result: res, commands: repo.commands, ...(c ? { conflict: c } : {}) });

  if (deps.repoRoots && !insideRepoRoots(spec.localPath, deps.repoRoots)) {
    mark(res, 'missing', `${spec.localPath} is not inside this computer's code folders`);
    return done();
  }
  // review 22-3 B1: a clone in a folder a DevOps box could write is never touched by the runner's git
  const written = devopsWrittenFolderOf(spec.localPath);
  if (written) {
    mark(
      res,
      'missing',
      `${spec.localPath} is in a folder DevOps could write (${written}): the runner does not run git there`,
    );
    return done();
  }
  if (!existsSync(spec.localPath) || (await repo.git(['rev-parse', '--git-dir'])).exitCode !== 0) {
    mark(res, 'missing', `no git clone at ${spec.localPath}`);
    return done();
  }
  // gate-fixes-2 F6a: branches, stashes and saved-work refs live in the .git a running shift shares, so while a card
  // shift works here the local moves wait for the next run (`deferred`). Fetch, the rewritten and conflict checks and the
  // push still run: a resolution moved onto the working branch reaches origin without waiting for idle shifts.
  const running = await busyShiftWorktrees(repo, busyWorktrees);
  const shiftBusy = running.length > 0;
  const deferred: string[] = [];
  const defer = (step: string) => {
    if (!deferred.includes(step)) deferred.push(step);
  };
  const stashOrDefer = async () => (shiftBusy ? defer('stash unsaved edits') : saveWork(repo, res, remote));
  const remote = await hasRemote(spec.localPath);
  let reachable = remote;
  repo.projectKey = spec.projectKey;
  const originUrl = remote ? (await repo.git(['remote', 'get-url', 'origin'])).stdout.trim() : '';
  // "Sign off commits (DCO)": the saved-work commits of a repository that signs off carry the identity's sign-off
  if (remote && deps.signOff) repo.signOff = !!originUrl && deps.signOff(normalizeRemoteUrl(originUrl));
  // The project's "Commit as" (null = none); absent = an older server, which leaves the git config as the only source.
  if (spec.commitAs !== undefined) {
    const entry = originUrl && deps.postAs ? deps.postAs(normalizeRemoteUrl(originUrl)) : null;
    repo.saved = { commitAs: spec.commitAs, postAs: entry };
  }
  if (remote && deps.appAuth) {
    const url = originUrl;
    try {
      repo.net = url ? await deps.appAuth(url) : null;
    } catch (err) {
      if (!(err instanceof AppIdentityError)) throw err;
      // Fail closed: nothing reaches origin under another identity; local steps (stashes) still run.
      const e = inContext(err, { projectKey: spec.projectKey, operation: 'hygiene' });
      mark(res, 'app_identity_failed', e.message);
      reachable = false;
    }
  }
  // Every later remote step needs a fetch of this run, so a failed app leaves origin untouched.
  let fetched = false;
  if (reachable) {
    const f = await repo.remote(['fetch', '--prune', 'origin']);
    if (f.exitCode === 0) {
      fetched = true;
      res.actions.push('fetched origin');
    } else {
      const why = failText(f);
      mark(res, AUTH_RE.test(f.stderr) ? 'auth_failed' : 'error', `git fetch failed: ${why}`);
    }
  }
  // Saved work of older runners sat on `guildwise/saved-work/*` branches (some on origin): move them into stashes.
  if (shiftBusy) {
    const old = await repo.git([
      'for-each-ref',
      '--count=1',
      '--format=%(refname)',
      'refs/heads/guildwise/saved-work/',
      'refs/remotes/origin/guildwise/saved-work/',
    ]);
    if (old.stdout.trim()) defer('migrate saved-work branches');
  } else {
    try {
      const mig = await migrateSavedWorkBranches(spec.localPath, {
        remote: remote && fetched,
        log: (c) => repo.commands.push(c),
        ...(repo.net ? { auth: repo.net } : {}),
        ...(repo.saved ? { identity: repo.saved } : {}),
      });
      res.actions.push(...mig.actions);
      for (const e of mig.errors) mark(res, AUTH_RE.test(e) ? 'auth_failed' : 'error', e);
    } catch (err) {
      markAppFailure(repo, res, err);
    }
  }
  res.branches = await listBranches(repo, spec.branchPrefix);
  const cur = await currentBranch(spec.localPath);
  const dirty = await changedFiles(spec.localPath);
  const wb = spec.workingBranch;

  // The working branch must be confirmed, never guessed.
  if (!wb) {
    res.uncommitted = dirty;
    res.actions.push(
      dirty.length
        ? `working branch not confirmed: ${dirty.length} uncommitted file(s) reported, nothing committed or pushed`
        : 'working branch not confirmed: nothing committed or pushed',
    );
    mark(res, 'needs_branch', 'the working branch of this repository has not been confirmed');
    return done();
  }
  if (!isSafeGitRef(wb)) {
    mark(res, 'error', `refusing unsafe branch name ${JSON.stringify(wb)}`);
    return done();
  }
  const hasLocal = !!(await revParse(spec.localPath, `refs/heads/${wb}`));

  // gate-fixes-2 Rule B: origin's tip from the network (`ls-remote`), read once and used as a sha everywhere below, never
  // `refs/remotes/origin/<wb>` (an agent session can change it). The local tip is read once too (B2, B3).
  // ONE `ls-remote --symref` gives origin's working branch, its default branch and every card branch's tip (GWP-80);
  // the finished-branch cleanup below takes all of them from this read, never from the clone's remote-tracking refs.
  let originSha: string | null = null;
  let online = false;
  let fromOrigin: OriginRefs | null = null;
  let unreadWhy = 'origin could not be fetched';
  /** origin's tip of `wb` at the runner's previous hygiene read (kept in its private store, so it outlives a restart). */
  let priorOriginRead: string | null = null;
  if (remote && fetched) {
    try {
      fromOrigin = await originRefs(spec.localPath, 'all', repo.net ?? undefined);
      // GWP-108: the runner's own record of origin's tips (a later run tells a force-update from it)
      await noteOriginTips(spec.localPath, fromOrigin.tips, 'ls-remote');
      originSha = fromOrigin.tips.get(wb) ?? null;
      priorOriginRead = (await latestTip(spec.localPath, originReadRef(wb)))?.sha ?? null;
      if (originSha) await recordTip(spec.localPath, originReadRef(wb), originSha, 'origin-read');
      if (originSha && !(await hasCommit(spec.localPath, originSha))) {
        unreadWhy = `origin's ${wb} (${originSha.slice(0, 10)}) is not in this clone after the fetch`;
        mark(res, 'error', unreadWhy);
      } else online = true;
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      unreadWhy = first(why);
      mark(res, AUTH_RE.test(why) ? 'auth_failed' : 'error', `git ls-remote failed: ${first(why)}`);
    }
  } else if (remote && !reachable) unreadWhy = 'origin could not be reached with the app identity';
  // GWP-108: whether origin has the working branch comes from origin's answer, never the clone's `refs/remotes/origin`
  if (!hasLocal) {
    const originHas = !remote ? false : online && fromOrigin ? fromOrigin.tips.get(wb) != null : null;
    if (originHas === false) {
      res.uncommitted = dirty;
      mark(res, 'branch_missing', `the working branch ${wb} exists neither locally nor on origin`);
      return done();
    }
    if (originHas === null) {
      res.uncommitted = dirty;
      mark(res, 'error', `origin of ${basename(spec.localPath)} could not be read for ${wb}: ${unreadWhy}`);
      return done();
    }
  }
  const ref = `refs/heads/${wb}`;
  const tip = hasLocal ? await revParse(spec.localPath, ref) : null;
  const notPushed = (why: string, sha?: string) => {
    res.notPushed = why;
    if (sha) res.notPushedSha = sha;
    res.actions.push(`did not push ${wb}: ${why}`);
    mark(res, 'error', `NOT PUSHED: ${why}. If that commit is yours, push it yourself`);
  };
  /**
   * Rule A: sends `t` by sha only when the runner made or recorded it (or the user did while no session ran). D1: the
   * commit is read into the runner's private repository by upload-pack (re-hashed) and the push leaves from there.
   */
  let pushedTip: string | null = null;
  const pushTip = async (t: string) => {
    const sent = await withMergeRepo(spec.localPath, async (mr) => {
      const a = await (async () => {
        await fetchOrigin(mr, [wb], repo.net ?? undefined);
        return ruleA(spec.localPath, wb, t, originSha, (x, y) => isAncestorIn(mr, x, y));
      })();
      res.pushChecked = true;
      if (!a.push) return a;
      const got = await ingest(mr, t, { what: wb });
      if (!got.ok)
        return {
          push: false as const,
          notPushed: `${wb} (${t.slice(0, 10)}) could not be read into the runner's private repository: ${got.reason}`,
        };
      repo.commands.push(
        `git -C ${spec.localPath} push origin ${t}:${ref} (sent from the runner's private repository)`,
      );
      return pushFrom(mr, t, ref, {
        auth: async () => ({ args: repo.net?.args ?? [], env: repo.net?.env ?? {} }),
      });
    });
    if ('push' in sent) {
      if ('notPushed' in sent) notPushed(sent.notPushed, t);
      return;
    }
    if (sent.exitCode === 0) {
      res.pushed = true;
      res.actions.push(`pushed ${wb}`);
      // origin accepted it (no force): its working branch is now this sha (the cleanup below compares with it)
      pushedTip = t;
      // a push from the clone moved its remote-tracking ref: the push left from the private repository, so it follows
      await git(spec.localPath, ['update-ref', `refs/remotes/origin/${wb}`, t]);
      await markTipPushed(spec.localPath, ref, t);
    } else
      mark(
        res,
        AUTH_RE.test(sent.stderr)
          ? 'auth_failed'
          : /rejected|non-fast-forward/i.test(sent.stderr)
            ? 'conflict'
            : 'error',
        `git push failed: ${failText(sent)}`,
      );
  };
  /**
   * B3, D1: the rebase of the trusted local commits onto the Rule B sha runs in a throwaway worktree of the runner's
   * private repository (both sides come in by fetch and upload-pack, so every object is re-hashed); the result is
   * brought back and the working branch moves to it by compare-and-swap (detached, pinned at the tip checked).
   */
  const rebaseInPrivate = async (
    head: string,
    onto: string,
  ): Promise<
    { ok: true; sha: string } | { ok: false; reason: string; opFailed?: { stderr: string; stdout: string } }
  > => {
    const who = repo.net ? repo.net.identity : deps.identity;
    const made = await withMergeRepo(spec.localPath, async (mr) => {
      await fetchOrigin(mr, [wb], repo.net ?? undefined);
      for (const [what, sha] of [
        [wb, head],
        [`origin's ${wb}`, onto],
      ] as const) {
        const got = await ingest(mr, sha, { what });
        if (!got.ok) return { ok: false as const, reason: got.reason };
      }
      const sig = await signingArgs(spec.localPath);
      const out = await withPrivateWorktree(mr, head, async (pw) => {
        repo.commands.push(`git -C ${spec.localPath} rebase ${onto}`);
        const r = await git(
          pw,
          [...sig.conf, ...(sig.sign ? ['-c', 'commit.gpgsign=true'] : []), 'rebase', onto],
          { env: { ...(who ? committerEnv(who) : {}), GIT_LFS_SKIP_SMUDGE: '1' } },
        );
        if (r.exitCode !== 0) {
          await git(pw, ['rebase', '--abort']);
          return {
            ok: false as const,
            reason: (r.stderr || r.stdout).trim().split('\n')[0] ?? 'failed',
            opFailed: r,
          };
        }
        return { ok: true as const, sha: (await git(pw, ['rev-parse', 'HEAD'])).stdout.trim() };
      });
      if (!out.ok) return out;
      const back = await bringBack(mr, out.sha);
      if (back.exitCode !== 0)
        return { ok: false as const, reason: (back.stderr || back.stdout).trim().split('\n')[0] ?? 'failed' };
      return out;
    });
    if (!made.ok) return made;
    return moveBranchAt(spec.localPath, wb, head, 'hygiene: rebase onto origin', () =>
      git(spec.localPath, ['checkout', '--detach', made.sha]),
    );
  };
  /** B2: a diverged working branch is a conflict only on a tip the runner trusts; an untrusted one is NOT PUSHED. */
  const divergedTrusted = async (t: string): Promise<boolean> => {
    const a = await ruleA(spec.localPath, wb, t, originSha);
    res.pushChecked = true;
    if (!a.push && 'notPushed' in a) {
      notPushed(a.notPushed, t);
      return false;
    }
    return true;
  };

  // A remote that was force-updated is followed, never merged back (and the dropped commits are never sent again).
  let rewritten = false;
  if (online && originSha && tip) {
    const rw = await rewrittenRemote(repo, res, wb, tip, originSha, priorOriginRead);
    if (rw) {
      rewritten = true;
      if (dirty.length > 0) await stashOrDefer();
      const here = cur === wb;
      if (shiftBusy) defer(`realign rewritten ${wb}`);
      else if (!here && (await checkedOut(repo)).has(wb)) {
        res.actions.push(
          `origin/${wb} was rewritten, but ${wb} is checked out in another worktree: left alone`,
        );
        res.rewritten = { branch: wb, realigned: false, commits: [], pushed: false };
      } else await realignRewritten(repo, res, wb, rw.unique, here, originSha);
    }
  }

  if (rewritten) {
    // handled above: nothing to pull, send or combine
  } else if (cur === wb) {
    if (dirty.length > 0) await stashOrDefer();
    if (online && tip) {
      if (!originSha) await pushTip(tip);
      else if (tip === originSha) {
        // in order
        res.pushChecked = true;
      } else if (await isAncestor(repo, res, tip, originSha)) {
        // behind: fast-forward onto the Rule B sha (B3: detached, compare-and-swap), recorded as the runner's move
        res.pushChecked = true; // nothing of the local tip is unpushed
        if (shiftBusy) defer(`update ${wb} from origin`);
        else {
          const target = originSha;
          const m = await moveBranchAt(spec.localPath, wb, tip, 'hygiene: fast-forward to origin', () =>
            repo.git(['merge', '--ff-only', target], true),
          );
          if (m.ok) {
            await recordTip(spec.localPath, ref, m.sha, 'merged');
            res.actions.push(`pulled ${wb}`);
          } else if (dirty.length > 0)
            res.actions.push(`${wb} not updated yet: your own unsaved edits are in the way`);
          else mark(res, 'error', `${wb} could not be moved forward to origin/${wb}: ${m.reason}`);
        }
      } else if (await isAncestor(repo, res, originSha, tip)) await pushTip(tip);
      else if (shiftBusy) {
        // F6a: diverged while a card shift runs: the update waits, never a conflict here
        defer(`update ${wb} from origin`);
      } else if (dirty.length > 0) {
        // Unsaved edits stay in the checkout: do not rebase over them, update again once they are committed.
        res.actions.push(`${wb} not updated yet: your own unsaved edits are in the way`);
      } else if (await divergedTrusted(tip)) {
        // B3: rebase the trusted local commits onto the Rule B sha, detached and compare-and-swap; then Rule A sends it
        const target = originSha;
        const m = await rebaseInPrivate(tip, target);
        if (m.ok) {
          await recordTip(spec.localPath, ref, m.sha, 'rebased');
          res.actions.push(`rebased ${wb} onto origin/${wb}`);
          await pushTip(m.sha);
        } else if (!m.opFailed) {
          // the branch moved under the runner (compare-and-swap failed): not a content conflict, nothing recorded
          mark(res, 'error', `${wb} was not updated: ${m.reason}`);
        } else {
          mark(
            res,
            AUTH_RE.test(m.opFailed.stderr) ? 'auth_failed' : 'conflict',
            `${wb} and origin/${wb} could not be combined: ${m.reason}`,
          );
          return done({ head: tip, originHead: target });
        }
      }
    }
  } else {
    // The checkout is on another branch: its working tree is not ours to touch.
    if (dirty.length > 0) await stashOrDefer();
    if (online && tip) {
      if (!originSha) await pushTip(tip);
      else if (tip === originSha) {
        // in order
        res.pushChecked = true;
      } else if (await isAncestor(repo, res, originSha, tip)) await pushTip(tip);
      else if (await isAncestor(repo, res, tip, originSha)) {
        res.pushChecked = true; // behind: nothing of the local tip is unpushed
        if (shiftBusy) defer(`update ${wb} from origin`);
        else if (!(await checkedOut(repo)).has(wb)) {
          // compare-and-swap onto the Rule B sha, recorded as the runner's move
          repo.commands.push(`git -C ${spec.localPath} update-ref ${ref} ${originSha} ${tip}`);
          const moved = await casUpdateRef(
            spec.localPath,
            ref,
            originSha,
            tip,
            'hygiene: fast-forward to origin',
          );
          if (moved.exitCode === 0) {
            await recordTip(spec.localPath, ref, originSha, 'merged');
            res.actions.push(`moved ${wb} forward to origin/${wb}`);
          }
        }
      } else if (await divergedTrusted(tip)) {
        mark(res, 'conflict', `${wb} and origin/${wb} have diverged; combine them by hand`);
        conflict = { head: tip, originHead: originSha };
      }
    }
  }
  // Branches of finished cards that are merged into the working branch. With a remote, everything they are compared
  // with comes from this run's read of origin (shas); when origin could not be read nothing is deleted (fail closed).
  let cleanup: { target: string; main: string | null; originHead: string | null } | null = null;
  let leftWhy: string | null = null;
  if (!remote) {
    const localMain =
      spec.mainBranch &&
      isSafeGitRef(spec.mainBranch) &&
      (await revParse(spec.localPath, `refs/heads/${spec.mainBranch}`))
        ? `refs/heads/${spec.mainBranch}`
        : null;
    cleanup = { target: `refs/heads/${wb}`, main: localMain, originHead: null };
  } else if (!fetched) {
    leftWhy = 'finished card branches left for the next run: origin could not be fetched';
  } else if (!online || !fromOrigin) {
    leftWhy = `finished card branches of ${spec.name} left for the next run: origin's ${wb} could not be read (${unreadWhy})`;
  } else if (!(pushedTip ?? originSha)) {
    leftWhy = `finished card branches of ${spec.name} left for the next run: origin has no ${wb}`;
  } else {
    // origin's working branch after this run's own push, if any (a push without force: origin's tip is then that sha)
    const target = (pushedTip ?? originSha) as string;
    const mainName = spec.mainBranch ?? fromOrigin.head?.branch ?? null;
    const mainSha =
      mainName === wb
        ? target
        : spec.mainBranch
          ? (fromOrigin.tips.get(spec.mainBranch) ?? null)
          : (fromOrigin.head?.sha ?? null);
    cleanup = {
      target,
      main: mainSha && (await hasCommit(spec.localPath, mainSha)) ? mainSha : null,
      originHead: fromOrigin.head?.branch ?? null,
    };
  }
  if (!cleanup) {
    if (leftWhy && (spec.finishedBranches.length || spec.finishedCards.length)) res.actions.push(leftWhy);
  } else {
    const { target } = cleanup;
    const busy = await checkedOut(repo);
    const handled = new Set(spec.finishedCards.map((c) => c.branch));
    // The runner's own rules decide (T1): a server prefix such as "mai" never makes `main` deletable.
    const tidyCtx = {
      wb,
      mainBranch: spec.mainBranch,
      current: cur,
      originHead: cleanup.originHead,
    };
    const repoKey = spec.finishedBranches.length ? await ledgerRepoKey(spec.localPath) : '';
    for (const b of spec.finishedBranches) {
      if (handled.has(b)) continue;
      if (!isSafeGitRef(b) || busy.has(b) || !mayDeleteLocal(deps.ledger, repoKey, b, tidyCtx)) continue;
      const bSha = await revParse(spec.localPath, `refs/heads/${b}`);
      if (!bSha) continue;
      if (!(await isAncestor(repo, res, bSha, target))) continue;
      if ((await repo.git(['branch', '-D', '--', b], true)).exitCode === 0) res.removedBranches.push(b);
    }
    if (res.removedBranches.length)
      res.actions.push(`deleted merged branch(es) ${res.removedBranches.join(', ')}`);
    if (spec.finishedCards.length) {
      const swept = await cleanFinishedCards({
        repoPath: spec.localPath,
        spec,
        target,
        main: cleanup.main,
        originHead: cleanup.originHead,
        originTips: fromOrigin?.tips ?? new Map(),
        wb,
        remote,
        fetched,
        busy: busyWorktrees,
        ...(deps.ledger ? { ledger: deps.ledger } : {}),
        ...(deps.changeState ? { changeState: deps.changeState } : {}),
        ...(repo.net ? { auth: repo.net } : {}),
        ...(deps.worktreeRoots ? { worktreeRoots: deps.worktreeRoots } : {}),
        log: (c) => repo.commands.push(c),
      });
      res.cleaned = swept.cleaned;
      res.skipped = [...(res.skipped ?? []), ...swept.skipped];
      for (const c of swept.cleaned) res.removedBranches.push(c.branch);
      if (swept.cleaned.length)
        res.actions.push(
          `removed ${swept.cleaned.length} finished card branch(es): ${swept.cleaned.map((c) => `${c.branch} (${c.reason})`).join('; ')}`,
        );
      res.actions.push(...swept.notes);
    }
  }
  if (shiftBusy) defer('worktree prune');
  else await repo.git(['worktree', 'prune'], true);
  if (deferred.length) {
    res.deferred = deferred;
    res.actions.push(
      `deferred while ${running.length} card shift(s) run in this repository: ${deferred.join(', ')}; the next run does them`,
    );
  }
  if (res.actions.filter((a) => a !== 'fetched origin').length === 0) res.actions.push(`${wb} is in order`);
  return done();
}

/** The working-branch problems and deferred steps of one repository as structured skips (the routine run's audit). */
function problemSkips(spec: HygieneRepoSpec, r: HygieneRepoResult): HousekeepingSkip[] {
  const out: HousekeepingSkip[] = [];
  const branch = spec.workingBranch ?? undefined;
  if (r.problem?.kind === 'conflict')
    out.push({
      kind: 'sync',
      ...(branch ? { branch } : {}),
      rule: 'sync_conflict',
      detail: r.problem.detail.slice(0, 400),
      needsPerson: true,
    });
  if (r.deferred?.length)
    out.push({
      kind: 'sync',
      ...(branch ? { branch } : {}),
      rule: 'deferred_shift_running',
      detail: `waits for a card shift: ${r.deferred.join(', ')}`.slice(0, 400),
      needsPerson: false,
    });
  return out;
}

/** One line per repository for the request thread and `aom devops-done`. */
export function summarizeHygiene(spec: HygieneSpec, report: HygieneReport): string {
  const lines = report.repos.map((r) => {
    const s = spec.repos.find((x) => x.repoId === r.repoId);
    const head = s ? `${s.projectKey} ${s.name}` : r.repoId;
    const problem = r.problem
      ? ` PROBLEM ${HYGIENE_PROBLEM_LABEL[r.problem.kind]}: ${r.problem.detail}.`
      : '';
    const deferred = r.deferred?.length ? ` DEFERRED (card shift running): ${r.deferred.join(', ')}.` : '';
    return `- ${head}: ${r.actions.join('; ') || 'nothing to do'}.${problem}${deferred}`;
  });
  const bad = report.repos.filter((r) => r.problem).length;
  return [
    `Repository hygiene: ${report.repos.length} repositor${report.repos.length === 1 ? 'y' : 'ies'} checked, ${bad === 0 ? 'all in order' : `${bad} need attention`}.`,
    ...lines,
  ].join('\n');
}

export async function runHygiene(
  spec: HygieneSpec,
  busyWorktrees: string[] = [],
  deps: HygieneDeps = {},
): Promise<HygieneRun> {
  const repos: HygieneRepoResult[] = [];
  const commands: string[] = [];
  for (const r of spec.repos) {
    const { result, commands: cmds, conflict } = await hygieneRepo(r, busyWorktrees, deps);
    // T7: the runner saw this conflict itself; a DevOps resolution may later be moved onto the working branch by it.
    // B2: recorded at the shas hygiene used (its trusted local tip and the Rule B origin tip), never re-read from refs.
    if (result.problem?.kind === 'conflict' && conflict && r.workingBranch && isSafeGitRef(r.workingBranch))
      await recordWorkingConflict(r.localPath, r.workingBranch, conflict);
    result.uncommitted = result.uncommitted.slice(0, MAX_FILES);
    result.skipped = [...(result.skipped ?? []), ...problemSkips(r, result)].slice(0, 200);
    repos.push(result);
    commands.push(...cmds);
  }
  const report: HygieneReport = { repos };
  return { report, commands: commands.slice(0, 400), summary: summarizeHygiene(spec, report) };
}
