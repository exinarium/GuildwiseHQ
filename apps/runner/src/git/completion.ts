import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import {
  clientChangeTitle,
  type FinalizeExecutePayload,
  type FinalizeResult,
  guardsInternalRef,
  isSafeGitRef,
  maskSecrets,
  postAsFor,
  signOffFor,
} from '@aom/shared';
import { statusLinesWithoutStubs } from '../adapters/sandbox-placeholders.ts';
import type { BranchRules } from '../forge/types.ts';
import { maskHomeIn } from '../home-path.ts';
import { type BranchLedger, ledgerRepoKey } from './branch-ledger.ts';
import { recordCardConflict } from './conflict-record.ts';
import { describePushRejection, isProtectedBranchRejection, type PrCreator } from './gh.ts';
import { git, hasCommit, hasRemote, originAuth, originTip, revParse } from './git.ts';
import {
  AppIdentityError,
  type AppTokenProbe,
  appIdentityWire,
  boundPostAsFor,
  commitEnv,
  NoCommitIdentityError,
  requireCommitIdentity,
} from './identity.ts';
import { integrationBranchName, sweepIntegrationLeftovers } from './integration.ts';
import { commitsWithInternalRef, describeCommits, type InternalRefCommit } from './internal-ref.ts';
import { branchNowhereMessage, ensureLocalBranch } from './local-branch.ts';
import {
  baseMissingOnOrigin,
  type LocalOnlyCommit,
  localOnlyCommits,
  localOnlyRefusal,
} from './local-only.ts';
import {
  bringBack,
  casLocalRef,
  commitMerge,
  fetchOrigin,
  gitIn,
  ingest,
  isAncestorIn,
  type MergeRepo,
  MergeRepoError,
  mergeTrees,
  originTipInOrWhy,
  type PushCredentials,
  pushFrom,
  withMergeRepo,
} from './merge-repo.ts';
import { isAncestor } from './merged.ts';
import { knowClone, latestTip, recordTip } from './pushable-tips.ts';
import { RebaseConflictError, RebaseError, rebaseOntoBase } from './rebase.ts';
import { withRepoLock } from './repo-lock.ts';
import { sealBranch } from './sign-off.ts';
import { ensureWorktree } from './worktrees.ts';

export interface CompletionInput {
  /** This runner's app token probe: a selected app is checked against this runner's own key store (none: fails closed). */
  appProbe?: AppTokenProbe | null;
  payload: FinalizeExecutePayload;
  /** Local clone of the card's repository. */
  repoPath: string;
  /** Where the card worktree lives (or is recreated) on this workstation. */
  worktreePath: string;
  /** The runner's `worktrees/` directory: card worktrees are confined to it. */
  worktreesDir: string;
  /** Directory for the throwaway integration worktree of a merge. */
  integrationDir: string;
  pr: PrCreator;
  /** Credentials for git against the repository's host (clone, push). Absent in tests: the user's own git setup is used. */
  auth?: (
    url: string,
    forge?: FinalizeExecutePayload['forge'],
  ) => Promise<{ args: string[]; env: Record<string, string> }>;
  /** Drops the app token the host refused for a push to `url`, so the next `auth` mints a new one (one retry per push). */
  renew?: (url: string, rejected: string) => Promise<void>;
  /**
   * Branch protection of the working branch, read through the repository's forge adapter (GitHub, GitLab, Azure
   * DevOps, Bitbucket). Null: unknown (not connected, no permission, plain git); the merge is then tried and a
   * rejected push still falls back to a pull request.
   */
  /** The runner's card branch ledger (T1): a branch it pushed is recorded there. */
  ledger?: BranchLedger;
  rules?: (
    cwd: string,
    branch: string,
    forge?: FinalizeExecutePayload['forge'],
  ) => Promise<BranchRules | null>;
}

/**
 * What clients see of a card in a commit or a pull request: the tracker ticket key when the card came from a ticket
 * (`DCPL-4276`), else just the title. Never the card ref (`P4-12`): internal references are not shown outside. The work
 * reference (`workRef`, sent with `isClientRef`) wins; older servers only send `ticket`.
 */
const outsideTicket = (p: FinalizeExecutePayload): string | null => {
  if (p.isClientRef && p.workRef)
    return guardsInternalRef({ ref: p.workRef, isClientRef: true }, p.ref) ? p.workRef : null;
  return p.ticket && p.ticket !== p.ref ? p.ticket : null;
};
const changeTitle = (p: FinalizeExecutePayload): string => {
  const t = outsideTicket(p);
  return t ? clientChangeTitle({ ref: t, isClientRef: true }, p.ref, p.title) : p.title;
};
const mergeMessage = (p: FinalizeExecutePayload): string => `Merge ${changeTitle(p)}`;

const fail = (action: FinalizeResult['action'], error: string): FinalizeResult => ({
  ok: false,
  action,
  error,
});

/** The app the card's repository posts as (for refusal reports), if any. */
const appOfCard = (p: FinalizeExecutePayload) => {
  const e = postAsFor(p.postAs, p.remoteUrlNormalized);
  return e?.source === 'app' ? (e.app ?? null) : null;
};

/** A refused push with what the owner must change, when the app lacks a bypass or a permission. */
const pushFailure = (p: FinalizeExecutePayload, what: string, why: string): string => {
  const report = describePushRejection(why, appOfCard(p));
  return `${what}: ${why}${report ? `\n${report}` : ''}`;
};

/**
 * Fetches `base` from origin with the host's credentials. When those cannot be had (a selected app that cannot mint)
 * nothing is fetched: the local view is used, and the push that follows fails closed with the reason. Without a plan
 * this is today's plain fetch (no credential arguments), like the rebase.
 */
export async function fetchBase(input: CompletionInput, cwd: string, base: string): Promise<void> {
  let a: { args: string[]; env: Record<string, string> } = { args: [], env: {} };
  if (input.auth && input.payload.postAs) {
    const url = (await git(cwd, ['remote', 'get-url', 'origin'])).stdout.trim();
    try {
      if (url) a = await input.auth(url, input.payload.forge);
    } catch {
      return;
    }
  }
  await git(cwd, [...a.args, 'fetch', '--', 'origin', base], { env: a.env });
}

/**
 * The completion action of a card (docs/ARCHITECTURE.md sections 13.5, 13.6, 24.13): deterministic runner code, no
 * agent. Rebases the card branch onto the working branch first (a conflict is reported, never resolved), then
 * `merge` (integration worktree on the working branch, `git merge --no-ff`, push the working branch) or `pr` (push the
 * card branch under `<prefix>/<ticket>` + `gh pr create`; without `gh` the branch is pushed and a notice is returned).
 * A card branch is pushed ONLY for `pr` (backlog #61); `push_branch` is retired and refused. Idempotent: a branch
 * already merged reports its merge commit again.
 */
export async function executeCompletion(input: CompletionInput): Promise<FinalizeResult> {
  const prepared = await prepareCard(input, 'finalize');
  if ('done' in prepared) return prepared.done;
  const { wt, sha } = prepared;
  const { payload: p } = input;
  const action = p.action;
  if (action === 'merge')
    return merge(input, wt, sha).catch((err) => {
      if (err instanceof NoCommitIdentityError) return fail(action, err.message);
      if (err instanceof AppIdentityError) return fail(action, appIdentityWire(err));
      throw err;
    });
  const remote = await hasRemote(wt);
  if (!remote) return fail(action, 'cannot open a PR: the repository has no origin remote');
  return openChangePath(input, wt, sha).catch((err) => {
    if (err instanceof AppIdentityError) return fail(action, appIdentityWire(err));
    throw err;
  });
}

/** A prepared card: its worktree and the checked (rebased, sealed) head; or the answer when it stops here. */
export type PreparedCard = { done: FinalizeResult } | { wt: string; sha: string };

/**
 * Every check of a landing before the merge: refs, worktree, reviewed head, recorded tip, local-only commits, already
 * landed, intake ref, then the rebase and the sign-off seal. In mode `'queue'` (a merge-check landing) nothing is
 * rebased: the service tested the card's commits as they are, and the seal only rewrites messages, so every tree stays
 * as tested.
 */
export async function prepareCard(input: CompletionInput, mode: 'finalize' | 'queue'): Promise<PreparedCard> {
  const done = (r: FinalizeResult): PreparedCard => ({ done: r });
  const { payload: p } = input;
  const action = p.action;
  if (action !== 'merge' && action !== 'pr')
    return done(
      fail(
        action,
        `the completion action ${JSON.stringify(action)} is retired: a card branch is only pushed for a pull request. Choose merge or pr`,
      ),
    );
  // Built ahead on another card's branch and not yet moved onto the working branch: it would land that card's commits.
  if (p.stack)
    return done(
      fail(
        action,
        `${p.ref} is built on ${p.stack.baseCardRef}'s branch (${p.stack.baseSha.slice(0, 12)}): it lands only after ${p.stack.baseCardRef} has landed and ${p.ref} was moved onto the working branch and checked again`,
      ),
    );
  // Owner-controlled refs: refuse anything git could parse as an option or an odd refspec.
  for (const ref of [
    p.branchName,
    p.baseBranch,
    integrationBranchName(p.ref.toLowerCase()),
    ...(p.remoteBranch ? [p.remoteBranch] : []),
    ...(p.prBranchPrefix && p.ticket ? [`${p.prBranchPrefix}/${p.ticket}`] : []),
  ])
    if (!isSafeGitRef(ref)) return done(fail(action, `refusing unsafe branch name ${JSON.stringify(ref)}`));
  let wt: string;
  try {
    const w = await ensureWorktree({
      repoPath: input.repoPath,
      spec: {
        mode: 'reuse',
        repoId: p.repoId,
        remoteUrlNormalized: p.remoteUrlNormalized,
        baseBranch: p.baseBranch,
        branchName: p.branchName,
        path: p.worktreePath ?? input.worktreePath,
      },
      defaultPath: input.worktreePath,
      roots: [input.worktreesDir],
    });
    wt = w.path;
  } catch (err) {
    return done(fail(action, `the card worktree is not available: ${errMsg(err)}`));
  }

  const dirty = (await statusLinesWithoutStubs(wt)).lines.join('\n').trim();
  if (dirty) return done(fail(action, `the card worktree has uncommitted changes:\n${dirty.slice(0, 500)}`));

  // lean team: the review and the owner's approval were for one commit; another one is not landed.
  // gate-fixes-2 Rule D (P1b): the head is read once; it must also be the runner's latest record of this branch (the
  // card's own shift end or a runner move), else another session moved it: back to Build, nothing merged or sent.
  const head = (await git(wt, ['rev-parse', 'HEAD'])).stdout.trim();
  if (p.expectedSha && head && head !== p.expectedSha)
    return done({
      ok: false,
      action,
      headMoved: true,
      headSha: head,
      error: `the card branch is at ${head.slice(0, 10)} but ${p.expectedSha.slice(0, 10)} was reviewed`,
    });
  // A cancelled card's commit the branch was built on never lands through it.
  for (const x of p.excludedCommits ?? [])
    if (head && (await isAncestor(wt, x.sha, head)))
      return done(
        fail(
          action,
          `${p.ref}'s branch carries commit ${x.sha.slice(0, 12)} of cancelled ${x.ref}: it is rebuilt without that commit before it lands. Nothing was landed`,
        ),
      );
  {
    await knowClone(wt);
    const rec = await latestTip(wt, `refs/heads/${p.branchName}`);
    if (!rec || rec.sha !== head)
      return done({
        ok: false,
        action,
        headMoved: true,
        headSha: head,
        error: !rec
          ? 'this runner has no record of the card branch (its last shift ran elsewhere); send the card back to Build so a shift here records it'
          : `the card branch is at ${head.slice(0, 10)}, but this runner last recorded ${rec.sha.slice(0, 10)}: it was changed outside this card's shifts`,
      });
  }
  // origin's tip of the base as the check below read it (one fetch, one ls-remote); the internal-ref check reuses it
  let baseRead: BaseRead;
  // gate-fixes-4 F1 (Rule D): the reviewed head may not carry a commit that exists only on this clone's local base
  // branch (not on origin); finalize never drops one, the card goes back to Build (the `headMoved` route) instead
  {
    const atFinalize = await localOnlyAtFinalize(input, wt, head);
    baseRead = atFinalize.base;
    const local = atFinalize.local;
    if (local.length)
      return done({
        ok: false,
        action,
        headMoved: true,
        headSha: head,
        error: `the card branch carries ${localOnlyRefusal(p.baseBranch, local)}. Nothing was landed`,
      });
  }

  // Already on the working branch (merged by hand, or an earlier finalize whose answer was lost): nothing to rebase or
  // merge, the card is done. Checked before the rebase so a landed branch is never sent back as a "conflict".
  if (action === 'merge') {
    const landed = await withRepoLock(input.repoPath, () => alreadyLanded(input, wt));
    if (landed) return done({ ok: true, action, mergeCommit: landed });
  }

  // An intake card's commits must name its client ticket, never its internal ref. Checked before the rebase, so nothing
  // has changed, been pushed, merged or opened when the card goes back to the builder.
  const refused = await internalRefPreflight(input, wt, baseRead);
  if (refused) return done(refused);

  if (mode === 'finalize')
    try {
      await rebaseOntoBase(
        wt,
        p.baseBranch,
        p.commitAs,
        boundPostAsFor(p.postAs, p.remoteUrlNormalized, input.appProbe),
        p.postAs ? input.auth : undefined,
        { why: 'finalize', dropLocalOnly: false, signOff: signOffFor(p.postAs, p.remoteUrlNormalized) },
      );
    } catch (err) {
      if (err instanceof RebaseConflictError)
        return done({
          ok: false,
          action,
          conflict: true,
          conflictedFiles: err.conflictedFiles,
          error: err.message,
        });
      // Not a conflict: a workstation problem with git's own message; never `conflict`.
      if (err instanceof RebaseError)
        return done({ ok: false, action, error: err.message, rebaseError: err.info });
      if (err instanceof NoCommitIdentityError) return done(fail(action, err.message));
      if (err instanceof AppIdentityError) return done(fail(action, appIdentityWire(err)));
      return done(fail(action, `rebase failed: ${errMsg(err)}`));
    }

  // "Sign off commits (DCO)", the safety net: a commit that reached the card branch unsigned (outside a shift, or by an
  // older runner) is signed before anything lands or is pushed, with the identity of this landing; normally nothing to do
  if (signOffFor(p.postAs, p.remoteUrlNormalized)) {
    try {
      const ref = `refs/heads/${p.branchName}`;
      const before = (await git(wt, ['rev-parse', 'HEAD'])).stdout.trim();
      const trusted = (await latestTip(wt, ref))?.sha === before;
      const id = await requireCommitIdentity(
        input.repoPath,
        p.commitAs,
        boundPostAsFor(p.postAs, p.remoteUrlNormalized, input.appProbe),
      );
      const sealed = await sealBranch(wt, {
        branch: p.branchName,
        base: p.baseBranch,
        id,
        cardRef: p.ref,
      });
      if (sealed.rewritten > 0 && trusted)
        await recordTip(wt, ref, (await git(wt, ['rev-parse', 'HEAD'])).stdout.trim(), 'rebased');
    } catch (err) {
      if (err instanceof NoCommitIdentityError) return done(fail(action, err.message));
      if (err instanceof AppIdentityError) return done(fail(action, appIdentityWire(err)));
      return done(fail(action, `could not sign off the commits: ${errMsg(err)}`));
    }
  }

  const sha = (await git(wt, ['rev-parse', 'HEAD'])).stdout.trim();
  if ((await latestTip(wt, `refs/heads/${p.branchName}`))?.sha !== sha)
    return done(
      fail(
        action,
        `the card branch moved during the runner's rebase (now ${sha.slice(0, 10)}): nothing was landed`,
      ),
    );
  return { wt, sha };
}

/**
 * origin's tip of the base as finalize read it (ls-remote, Rule B), or the local base branch when the clone has no
 * remote; `why` when it could not be read. Never the clone's `refs/remotes/origin/<base>`.
 */
type BaseRead = { sha: string } | { why: string };

/**
 * gate-fixes-4 F1: the commits of `head` only on this clone's local base branch, against origin's tip (Rule B, fetched
 * first). Origin that cannot be asked gives none here: the rebase that follows asks again and fails closed. The tip it
 * read is returned too (GWP-108: the internal-ref check reuses it instead of asking origin again).
 */
async function localOnlyAtFinalize(
  input: CompletionInput,
  wt: string,
  head: string,
): Promise<{ local: LocalOnlyCommit[]; base: BaseRead }> {
  const { payload: p } = input;
  if (!(await hasRemote(wt))) {
    const sha = await revParse(wt, `refs/heads/${p.baseBranch}`);
    return { local: [], base: sha ? { sha } : { why: `base branch ${p.baseBranch} not found` } };
  }
  const a = await originAuth(wt, p.postAs ? input.auth : undefined);
  if (a) await git(wt, [...a.args, 'fetch', '--', 'origin', p.baseBranch], { env: a.env });
  let sha: string | null;
  try {
    sha = await originTip(wt, p.baseBranch, a ?? undefined);
  } catch (err) {
    return { local: [], base: { why: firstLine(errMsg(err)) } };
  }
  if (!sha) return { local: [], base: { why: baseMissingOnOrigin(p.baseBranch) } };
  if (!(await hasCommit(wt, sha)))
    return {
      local: [],
      base: { why: `origin's tip ${sha.slice(0, 10)} of ${p.baseBranch} was not fetched` },
    };
  return { local: await localOnlyCommits(wt, head, sha, [p.baseBranch]), base: { sha } };
}

function firstLine(s: string): string {
  return maskHomeIn(maskSecrets(s.split('\n').find((l) => l.trim()) ?? s), homedir()).trim();
}

/** Pushes the card branch and opens its pull request (an app that cannot mint throws AppIdentityError). */
async function openChangePath(input: CompletionInput, wt: string, sha: string): Promise<FinalizeResult> {
  const { payload: p } = input;
  const action = p.action;
  // A pull request goes out under <prefix>/<ticket>.
  const target = await remoteBranchFor(input, wt);
  const head = target.name;
  const push = await pushBranch(input, wt, sha, head);
  if (push.exitCode !== 0)
    return fail(action, pushFailure(p, 'git push failed', (push.stderr || push.stdout).trim()));
  await recordPush(input, target, sha);

  try {
    const r = await input.pr.create({
      cwd: wt,
      base: p.baseBranch,
      branch: head,
      title: p.prTitle ?? changeTitle(p),
      body: p.prBody ?? p.title,
      forge: p.forge ?? null,
    });
    if ('unavailable' in r)
      return {
        ok: true,
        action,
        pushedBranch: head,
        notice: `${r.unavailable}: the branch ${head} was pushed, open the pull request by hand`,
      };
    return { ok: true, action, pushedBranch: head, ...(r.url ? { prUrl: r.url } : {}) };
  } catch (err) {
    if (err instanceof AppIdentityError) return fail(action, appIdentityWire(err));
    const msg = errMsg(err);
    const report = describePushRejection(msg, appOfCard(p));
    return fail(action, report ? `${msg}\n${report}` : msg);
  }
}

/**
 * For an intake card (`isClientRef`, a work ref other than the card ref): the card's commits not yet on the working
 * branch whose message names the internal ref. Any found: a refusal listing them; none (or a non-intake card): null.
 */
async function internalRefPreflight(
  input: CompletionInput,
  wt: string,
  base: BaseRead,
): Promise<FinalizeResult | null> {
  const p = input.payload;
  if (!p.isClientRef || !p.workRef || !guardsInternalRef({ ref: p.workRef, isClientRef: true }, p.ref))
    return null;
  // GWP-108: the range starts at origin's tip of the base as finalize already read it (no second network read), never
  // the clone's `origin/<base>`; the messages are read in the private repository from re-hashed commits
  const head = (await git(wt, ['rev-parse', 'HEAD'])).stdout.trim();
  const read: { why: string } | { commits: InternalRefCommit[] } =
    'why' in base
      ? base
      : await withMergeRepo(input.repoPath, async (mr) => {
          const b = await ingest(mr, base.sha, { what: `origin's ${p.baseBranch}` });
          if (!b.ok) return { why: b.reason };
          const got = await ingest(mr, head, { what: 'the card branch' });
          if (!got.ok) return { why: got.reason };
          return {
            commits: await commitsWithInternalRef(wt, `${base.sha}..${head}`, p.ref, (args) =>
              gitIn(mr, args),
            ),
          };
        });
  if ('why' in read)
    return {
      ok: false,
      action: p.action,
      error: `origin of ${basename(input.repoPath)} could not be read for ${p.baseBranch}, so the commit messages could not be checked: ${read.why}. Nothing was landed`,
    };
  const commits = read.commits;
  if (!commits.length) return null;
  return {
    ok: false,
    action: p.action,
    internalRef: { ref: p.ref, workRef: p.workRef, commits },
    error: `${commits.length} commit(s) on the card branch name ${p.ref}; use ${p.workRef}: ${describeCommits(commits)}`,
  };
}

/**
 * The name a pull request branch has on origin. A name used before (`remoteBranch`: rework updates the same branch and
 * pull request) wins; else `<prefix>/<ticket>`, with `-2`, `-3` ... when origin already has a branch of that name. Old
 * servers send neither: the card branch name, as before.
 */
async function remoteBranchFor(input: CompletionInput, wt: string): Promise<{ name: string; free: boolean }> {
  const { payload: p } = input;
  if (p.remoteBranch) return { name: p.remoteBranch, free: false };
  if (!p.prBranchPrefix || !p.ticket) return { name: p.branchName, free: false };
  const base = `${p.prBranchPrefix}/${p.ticket}`;
  const url = (await git(wt, ['remote', 'get-url', 'origin'])).stdout.trim();
  const a = input.auth && url ? await input.auth(url, p.forge) : { args: [], env: {} };
  for (let n = 1; n <= 50; n++) {
    const name = n === 1 ? base : `${base}-${n}`;
    const r = await git(
      wt,
      [...a.args, 'ls-remote', '--exit-code', '--heads', 'origin', `refs/heads/${name}`],
      {
        env: a.env,
        timeoutMs: 60_000,
      },
    );
    // 2: no such ref (free). Any other failure (offline, auth): keep the first name, the push reports the problem.
    if (r.exitCode === 2) return { name, free: true };
    if (r.exitCode !== 0) return { name: base, free: false };
  }
  return { name: base, free: false };
}

/**
 * T1 (S-C): after a successful push the runner records the branch as its own, with the sha it pushed, only when the
 * name was free on origin before the push or is already in its ledger. A name a person uses (or reused after the forge
 * deleted the runner's copy) never becomes deletable through a server-chosen push.
 */
async function recordPush(input: CompletionInput, target: { name: string; free: boolean }, sha: string) {
  const ledger = input.ledger;
  if (!ledger) return;
  try {
    const repo = await ledgerRepoKey(input.repoPath);
    if (!target.free && !ledger.has(repo, target.name)) return;
    // gate-fixes-2: the sha the runner sent, never the branch re-read
    if (/^[0-9a-f]{40,64}$/.test(sha)) ledger.record(repo, target.name, 'pushed', sha);
  } catch {
    // a failed ledger write never fails finalize: the branch is only kept by the tidy-up
  }
}

/** Where a push gets its credential: asked for inside the repo lock, right before the push, and renewed once if refused. */
const pushCreds = (input: CompletionInput): PushCredentials => ({
  ...(input.auth ? { auth: (u: string) => input.auth!(u, input.payload.forge) } : {}),
  ...(input.renew ? { renew: input.renew } : {}),
  plan: input.payload.postAs ?? null,
});

/**
 * `git push origin <sha>:refs/heads/<remote>` (never -u: it writes .git/config, which the sandbox locks) with the host's
 * credentials when the runner has any. gate-fixes-2 Rule D: by the sha the runner checked, never the branch name.
 */
async function pushBranch(input: CompletionInput, wt: string, sha: string, remoteName?: string) {
  const { payload: p } = input;
  // D1: pushed from the runner's private merge repository; the sha comes in through upload-pack and must be the recorded one
  return withMergeRepo(input.repoPath, async (mr) => {
    const rec = (await latestTip(wt, `refs/heads/${p.branchName}`))?.sha ?? null;
    const got = await ingest(mr, sha, { recorded: rec, what: 'the card branch' });
    if (!got.ok) return { stdout: '', stderr: got.reason, exitCode: 1 };
    return pushFrom(mr, sha, `refs/heads/${remoteName ?? p.branchName}`, pushCreds(input));
  });
}

/**
 * gate-fixes-2 Rule B: the base to merge into, as a sha in the private merge repository: origin's tip from ls-remote
 * (fetched first, and here), or the local base branch without a remote (ingested through upload-pack). Null when it
 * cannot be read.
 */
async function baseSha(
  input: CompletionInput,
  mr: MergeRepo,
  base: string,
): Promise<{ sha: string } | { why: string }> {
  const repo = input.repoPath;
  if (!(await hasRemote(repo))) {
    const local = await revParse(repo, `refs/heads/${base}`);
    return local && (await ingest(mr, local, { what: `the local ${base} branch` })).ok
      ? { sha: local }
      : { why: `base branch ${base} not found` };
  }
  await fetchBase(input, repo, base);
  const url = (await git(repo, ['remote', 'get-url', 'origin'])).stdout.trim();
  const a = input.auth && url ? await input.auth(url, input.payload.forge) : undefined;
  // the clone gets a local base branch when it only has origin's (never moves an existing one); an error here is not
  // fatal, the merge repository does its own lookup below
  const lb = await ensureLocalBranch(
    repo,
    base,
    input.auth ? { auth: (u) => input.auth!(u, input.payload.forge) } : {},
  );
  if (lb.status === 'missing') return { why: lb.message };
  const f = await fetchOrigin(mr, [base], a);
  const t = await originTipInOrWhy(mr, base, a, f);
  if ('sha' in t) return t;
  if ('error' in t) return { why: maskHomeIn(maskSecrets(t.error), homedir()) };
  return { why: lb.status === 'exists' ? baseMissingOnOrigin(base) : branchNowhereMessage(base) };
}

/**
 * The tip of `origin/<base>` (or `<base>` without a remote) when the card branch's head is already part of it, else null.
 * Fetches the base first; a failed fetch just means the local view is used. Decided in the private merge repository.
 */
async function alreadyLanded(input: CompletionInput, wt: string): Promise<string | null> {
  const head = (await git(wt, ['rev-parse', 'HEAD'])).stdout.trim();
  if (!head) return null;
  return withMergeRepo(input.repoPath, async (mr) => {
    const baseTip = await baseSha(input, mr, input.payload.baseBranch);
    if (!('sha' in baseTip)) return null;
    const tip = baseTip.sha;
    const rec = (await latestTip(wt, `refs/heads/${input.payload.branchName}`))?.sha ?? null;
    if (!(await ingest(mr, head, { recorded: rec, what: 'the card branch' })).ok) return null;
    return (await isAncestorIn(mr, head, tip)) ? tip : null;
  });
}

async function merge(input: CompletionInput, wt: string, sha: string): Promise<FinalizeResult> {
  // One integration into the working branch at a time per clone (the "merge latest main first" step shares the lock).
  return withRepoLock(input.repoPath, () => mergeLocked(input, wt, sha));
}

async function mergeLocked(input: CompletionInput, wt: string, sha: string): Promise<FinalizeResult> {
  const { payload: p, repoPath } = input;
  const base = p.baseBranch;
  const remote = await hasRemote(repoPath);
  // A protected working branch refuses direct pushes: open a change instead of failing on the push (C9).
  if (remote && input.rules) {
    const rules = await input.rules(repoPath, base, p.forge).catch(() => null);
    if (rules && !rules.directPushAllowed) return viaChange(input, wt, base, sha);
  }
  // D1: the merge is made and pushed in the runner's private repository; leftovers of an older runner's integration
  // worktree are still removed
  await sweepIntegrationLeftovers({
    repoPath,
    dir: join(input.integrationDir, p.ref),
    root: input.integrationDir,
    tempBranch: integrationBranchName(p.ref.toLowerCase()),
  });
  return withMergeRepo(repoPath, async (mr): Promise<FinalizeResult> => {
    // gate-fixes-2 Rule B: the base as a sha read from origin; the card side is the checked sha (Rule D)
    const baseRes = await baseSha(input, mr, base);
    if (!('sha' in baseRes)) return fail('merge', baseRes.why);
    const startPoint = baseRes.sha;
    // the card tip comes in through upload-pack and must be the one this runner recorded
    const rec = (await latestTip(wt, `refs/heads/${p.branchName}`))?.sha ?? null;
    const got = await ingest(mr, sha, { recorded: rec, what: 'the card branch' });
    if (!got.ok) return fail('merge', got.reason);

    // Already merged (a redelivered command): report the existing result.
    if (await isAncestorIn(mr, sha, startPoint))
      return { ok: true, action: 'merge', mergeCommit: startPoint };

    const env = commitEnv(
      await requireCommitIdentity(
        repoPath,
        p.commitAs,
        boundPostAsFor(p.postAs, p.remoteUrlNormalized, input.appProbe),
      ),
    );
    const expectedOld = await revParse(repoPath, `refs/heads/${base}`);
    const merged = await mergeTrees(mr, startPoint, sha);
    if (merged.kind === 'conflict' && merged.files.length > 0) {
      // T7: the runner saw this conflict itself (the card branch at its head)
      await recordCardConflict(wt, (await git(wt, ['rev-parse', 'HEAD'])).stdout.trim());
      return {
        ok: false,
        action: 'merge',
        conflict: true,
        conflictedFiles: merged.files,
        error: `merge conflict in ${merged.files.join(', ')}`,
      };
    }
    // No conflicted file: git failed for another reason. That is not a conflict for the builder to fix: report git's
    // own words so the owner sees what happened.
    if (merged.kind !== 'clean')
      return fail(
        'merge',
        `git merge ${p.branchName} failed: ${(merged.kind === 'error' ? merged.message : '') || 'merge failed'}`,
      );
    let mergeCommit: string;
    try {
      mergeCommit = await commitMerge(mr, {
        tree: merged.tree,
        parents: [startPoint, sha],
        message: mergeMessage(p),
        signOff: signOffFor(p.postAs, p.remoteUrlNormalized),
        env,
      });
    } catch (err) {
      if (err instanceof MergeRepoError) return fail('merge', err.message);
      throw err;
    }
    if (remote) {
      const push = await pushFrom(mr, mergeCommit, `refs/heads/${base}`, pushCreds(input));
      if (push.exitCode !== 0) {
        const why = (push.stderr || push.stdout).trim();
        // The host refused (branch policy we could not read beforehand): fall back to a change.
        if (isProtectedBranchRejection(why)) return viaChange(input, wt, base, sha, why);
        return fail('merge', pushFailure(p, `pushing ${base} failed`, why));
      }
    }
    // the clone's `origin/<base>` follows what was pushed (a push from the clone used to move it)
    if (remote) await fetchBase(input, repoPath, base);
    // Back into the shared clone: the objects, then the local base branch by compare-and-swap. A refused move is not
    // pushed again (it landed on origin already); the local branch is left as it is, like a non-fast-forward one.
    // the old fast-forward skipped silently; the move is still never retried, but the owner is told it did not happen
    const back = await bringBack(mr, mergeCommit);
    let skipped: string | null = null;
    if (back.exitCode !== 0)
      skipped = `could not be brought into the local clone: ${(back.stderr || back.stdout).trim()}`;
    else if (expectedOld) {
      const moved = await casLocalRef(
        mr,
        base,
        mergeCommit,
        expectedOld,
        `merge ${p.branchName} into ${base}`,
      );
      if (!moved.ok) skipped = moved.reason;
    }
    return {
      ok: true,
      action: 'merge',
      mergeCommit,
      ...(skipped
        ? {
            notice: `landed ${mergeCommit.slice(0, 10)} on ${base}, but the local ${base} branch was left as it is: ${skipped}`,
          }
        : {}),
    };
  });
}

/**
 * The working branch is protected (or refused the push): push the card branch and open a pull/merge request through
 * the repository's forge instead. Reported as `action: 'pr'` with `protectedBranch: true`: the server records the card
 * as a pull request, switches the project's default completion to PR and posts a card message. Nothing changed on
 * the working branch.
 */
async function viaChange(
  input: CompletionInput,
  wt: string,
  base: string,
  sha: string,
  reason?: string,
): Promise<FinalizeResult> {
  const { payload: p } = input;
  const target = await remoteBranchFor(input, wt);
  const head = target.name;
  const push = await pushBranch(input, wt, sha, head);
  if (push.exitCode !== 0)
    return fail('pr', pushFailure(p, 'git push failed', (push.stderr || push.stdout).trim()));
  await recordPush(input, target, sha);
  const why = reason ? `${base} refused a direct push` : `${base} is protected on the git host`;
  try {
    const r = await input.pr.create({
      cwd: wt,
      base,
      branch: head,
      title: p.prTitle ?? changeTitle(p),
      body: p.prBody ?? p.title,
      forge: p.forge ?? null,
    });
    if ('unavailable' in r)
      return {
        ok: true,
        action: 'pr',
        protectedBranch: true,
        pushedBranch: head,
        notice: `${why}, and a pull request could not be opened (${r.unavailable}): the branch ${head} was pushed, open the pull request by hand`,
      };
    return {
      ok: true,
      action: 'pr',
      protectedBranch: true,
      pushedBranch: head,
      ...(r.url ? { prUrl: r.url } : {}),
      notice: `${why}: opened a pull request instead of merging directly${r.url ? ` (${r.url})` : ''}`,
    };
  } catch (err) {
    return fail('pr', errMsg(err));
  }
}

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** One card of a merge-check landing: its completion input and the tested card commit. */
export interface ChainCard {
  input: CompletionInput;
  sha: string;
}

export interface ChainLanding {
  /** origin's tip of the working branch the chain was tested on. */
  baseSha: string;
  /** The tested final tree: what is pushed must have exactly this tree. */
  tree: string;
  cards: ChainCard[];
  /** Holds a card's worktree while it is prepared (the runner's own work on it); absent in tests. */
  hold?: <T>(card: ChainCard, fn: () => Promise<T>) => Promise<T>;
}

export interface ChainResult {
  /** origin's base is not the tested one (or the push was not a fast-forward): nothing landed. */
  baseMoved?: boolean;
  baseNow?: string;
  /** The composed tree differed from the tested one: nothing was pushed. */
  treeMismatch?: boolean;
  /** Per card, in order, starting at card `firstIndex`; a card that failed its preparation ends the list. */
  cards: FinalizeResult[];
  /**
   * The index of the card `cards[0]` belongs to (default 0). A card that stops in its preparation is the only result:
   * the cards before it were prepared but nothing was pushed, so they have no result and are tested again.
   */
  firstIndex?: number;
}

/**
 * Lands a merge-check tested chain (GWP-592 section 4.7): origin's base must still be `baseSha` before any card is
 * touched; each card is prepared without a rebase (sealed only), merged with `--no-ff` onto the tip in order in the
 * private merge repository, and the last merge commit is pushed once, fast-forward only, and only when its tree is the
 * tested tree. A chain already on origin (a redelivered command) reports its merge commits again and pushes nothing.
 */
export async function landChain(chain: ChainLanding): Promise<ChainResult> {
  const first = chain.cards[0];
  if (!first) return { cards: [] };
  const repoPath = first.input.repoPath;
  const base = first.input.payload.baseBranch;
  const hold = chain.hold ?? (<T>(_c: ChainCard, fn: () => Promise<T>) => fn());
  const moved = (baseNow?: string): ChainResult => ({
    baseMoved: true,
    ...(baseNow ? { baseNow } : {}),
    cards: chain.cards.map((c) =>
      fail('merge', `the working branch ${base} moved since the merge check: nothing was landed`),
    ),
  });
  for (const c of chain.cards)
    if (
      c.input.payload.action !== 'merge' ||
      c.input.payload.baseBranch !== base ||
      c.input.repoPath !== repoPath
    )
      return {
        cards: [fail(c.input.payload.action, 'a merge-check landing takes merges into one working branch')],
      };

  // 1. origin's base, before any card is touched
  const now = await originBaseNow(first.input);
  if ('why' in now) return { cards: [fail('merge', now.why)] };
  if (now.sha !== chain.baseSha) {
    const landed = await chainOnOrigin(chain, now.sha, hold);
    return landed ?? moved(now.sha);
  }

  // 2. every card prepared in order (no rebase); one that stops ends the chain and nothing is pushed
  const prepared: { card: ChainCard; wt: string; sha: string }[] = [];
  for (const [i, card] of chain.cards.entries()) {
    const r = await hold(card, () =>
      prepareCard({ ...card.input, payload: { ...card.input.payload } }, 'queue'),
    );
    // nothing was pushed: only the card that stopped has a result, the ones before it did not land
    if ('done' in r) return { cards: [r.done], firstIndex: i };
    prepared.push({ card, ...r });
  }

  // 3. the merges and the single push
  return withRepoLock(repoPath, () => mergeChainLocked(chain, prepared)).catch((err) => {
    const why =
      err instanceof NoCommitIdentityError
        ? err.message
        : err instanceof AppIdentityError
          ? appIdentityWire(err)
          : `landing failed: ${errMsg(err)}`;
    return { cards: [fail('merge', why)] };
  });
}

/** origin's tip of the working branch (the local branch without a remote). */
async function originBaseNow(input: CompletionInput): Promise<{ sha: string } | { why: string }> {
  const { payload: p, repoPath } = input;
  if (!(await hasRemote(repoPath))) {
    const sha = await revParse(repoPath, `refs/heads/${p.baseBranch}`);
    return sha ? { sha } : { why: `base branch ${p.baseBranch} not found` };
  }
  try {
    const a = await originAuth(repoPath, p.postAs ? input.auth : undefined);
    const sha = await originTip(repoPath, p.baseBranch, a ?? undefined);
    return sha ? { sha } : { why: baseMissingOnOrigin(p.baseBranch) };
  } catch (err) {
    return { why: firstLine(errMsg(err)) };
  }
}

/** The chain is already on origin (a redelivered landing): each card's merge commit again, else null. */
async function chainOnOrigin(
  chain: ChainLanding,
  tip: string,
  hold: NonNullable<ChainLanding['hold']>,
): Promise<ChainResult | null> {
  const cards: FinalizeResult[] = [];
  for (const card of chain.cards) {
    const wt = card.input.payload.worktreePath ?? card.input.worktreePath;
    const landed = await hold(card, () =>
      withRepoLock(card.input.repoPath, () => alreadyLanded(card.input, wt)).catch(() => null),
    );
    if (landed !== tip) return null;
    cards.push({ ok: true, action: 'merge', mergeCommit: tip });
  }
  return { cards };
}

async function mergeChainLocked(
  chain: ChainLanding,
  prepared: { card: ChainCard; wt: string; sha: string }[],
): Promise<ChainResult> {
  const first = prepared[0]!.card.input;
  const { repoPath } = first;
  const base = first.payload.baseBranch;
  const remote = await hasRemote(repoPath);
  if (remote && first.rules) {
    const rules = await first.rules(repoPath, base, first.payload.forge).catch(() => null);
    if (rules && !rules.directPushAllowed) return { cards: await viaChanges(prepared, base) };
  }
  return withMergeRepo(repoPath, async (mr): Promise<ChainResult> => {
    const baseRes = await baseSha(first, mr, base);
    if (!('sha' in baseRes)) return { cards: [fail('merge', baseRes.why)] };
    if (baseRes.sha !== chain.baseSha)
      return {
        baseMoved: true,
        baseNow: baseRes.sha,
        cards: prepared.map(() => fail('merge', `the working branch ${base} moved since the merge check`)),
      };
    const expectedOld = await revParse(repoPath, `refs/heads/${base}`);
    let tip = baseRes.sha;
    const commits: string[] = [];
    for (const { card, wt, sha } of prepared) {
      const p = card.input.payload;
      const rec = (await latestTip(wt, `refs/heads/${p.branchName}`))?.sha ?? null;
      const got = await ingest(mr, sha, { recorded: rec, what: 'the card branch' });
      if (!got.ok) return { cards: [fail('merge', got.reason)] };
      const merged = await mergeTrees(mr, tip, sha);
      // the service merged this chain cleanly: anything else here is a difference in composition, never pushed
      if (merged.kind !== 'clean')
        return {
          treeMismatch: true,
          cards: prepared.map(() => fail('merge', `the tested chain did not merge again at ${p.ref}`)),
        };
      const env = commitEnv(
        await requireCommitIdentity(
          repoPath,
          p.commitAs,
          boundPostAsFor(p.postAs, p.remoteUrlNormalized, card.input.appProbe),
        ),
      );
      try {
        tip = await commitMerge(mr, {
          tree: merged.tree,
          parents: [tip, sha],
          message: mergeMessage(p),
          signOff: signOffFor(p.postAs, p.remoteUrlNormalized),
          env,
        });
      } catch (err) {
        if (err instanceof MergeRepoError) return { cards: [fail('merge', err.message)] };
        throw err;
      }
      commits.push(tip);
    }
    const tree = (await gitIn(mr, ['rev-parse', `${tip}^{tree}`])).stdout.trim();
    if (tree !== chain.tree)
      return {
        treeMismatch: true,
        cards: prepared.map(() =>
          fail(
            'merge',
            `the composed tree ${tree.slice(0, 10)} is not the tested ${chain.tree.slice(0, 10)}`,
          ),
        ),
      };
    if (remote) {
      const push = await pushFrom(mr, tip, `refs/heads/${base}`, pushCreds(first));
      if (push.exitCode !== 0) {
        const why = (push.stderr || push.stdout).trim();
        if (isProtectedBranchRejection(why)) return { cards: await viaChanges(prepared, base, why) };
        if (/non-fast-forward|fetch first|rejected/i.test(why)) {
          const now = await originBaseNow(first);
          return {
            baseMoved: true,
            ...('sha' in now ? { baseNow: now.sha } : {}),
            cards: prepared.map(() => fail('merge', `the working branch ${base} moved during the landing`)),
          };
        }
        return { cards: [fail('merge', pushFailure(first.payload, `pushing ${base} failed`, why))] };
      }
      await fetchBase(first, repoPath, base);
    }
    const back = await bringBack(mr, tip);
    let skipped: string | null = null;
    if (back.exitCode !== 0)
      skipped = `could not be brought into the local clone: ${(back.stderr || back.stdout).trim()}`;
    else if (expectedOld) {
      const casMoved = await casLocalRef(mr, base, tip, expectedOld, `merge-check landing into ${base}`);
      if (!casMoved.ok) skipped = casMoved.reason;
    }
    return {
      cards: commits.map((mergeCommit, i) => ({
        ok: true,
        action: 'merge' as const,
        mergeCommit,
        ...(skipped && i === commits.length - 1
          ? {
              notice: `landed ${tip.slice(0, 10)} on ${base}, but the local ${base} branch was left as it is: ${skipped}`,
            }
          : {}),
      })),
    };
  });
}

/** A protected working branch: each card opens its pull request, as a single finalize would. */
async function viaChanges(
  prepared: { card: ChainCard; wt: string; sha: string }[],
  base: string,
  reason?: string,
): Promise<FinalizeResult[]> {
  const out: FinalizeResult[] = [];
  for (const { card, wt, sha } of prepared) out.push(await viaChange(card.input, wt, base, sha, reason));
  return out;
}
