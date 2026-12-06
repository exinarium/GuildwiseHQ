import { join } from 'node:path';
import {
  changelogSection,
  decideTag,
  type ForgeKind,
  forgeHasReleasePages,
  isLatestRelease,
  isSafeGitRef,
  noReleasePageText,
  RELEASE_TAG_RE,
  type ReleasePublishPayload,
  type ReleasePublishResult,
  type ReleasePublishStep,
  repoTagUrl,
  signOffFor,
} from '@aom/shared';
import { errText, ForgeUnavailableError } from '../forge/http.ts';
import { forgeForUrl } from '../forge/index.ts';
import type { ChangeState, ForgeEnv } from '../forge/types.ts';
import { detectSignOff } from './dco.ts';
import { appOfPlan, isProtectedBranchRejection, type PrCreator, withPushReport } from './gh.ts';
import { git, hasRemote, revParse } from './git.ts';
import {
  type AppTokenProbe,
  boundPostAsFor,
  commitEnv,
  identityErrorWire,
  NO_IDENTITY_WIRE,
  NoCommitIdentityError,
  requireCommitIdentity,
} from './identity.ts';
import { integrationBranchName, sweepIntegrationLeftovers } from './integration.ts';
import {
  bringBack,
  casCreateRef,
  casLocalRef,
  commitIn,
  commitMerge,
  fetchOrigin,
  gitIn,
  gitReader,
  hasCommitIn,
  ingest,
  isAncestorIn,
  type MergeRepo,
  MergeRepoError,
  mergeTrees,
  originTipIn,
  pushFastForwardFrom,
  pushFrom,
  revParseIn,
  signingArgs,
  withMergeRepo,
} from './merge-repo.ts';
import { latestTip, recordTip } from './pushable-tips.ts';
import { resolveReleaseBase } from './release-pr.ts';
import { withRepoLock } from './repo-lock.ts';
import { signOffDecision } from './sign-off.ts';
import type { GitAuth } from './worktrees.ts';

export interface ReleasePublishInput {
  /** This runner's app token probe: a selected app is checked against this runner's own key store (none: fails closed). */
  appProbe?: AppTokenProbe | null;
  payload: ReleasePublishPayload;
  repoPath: string;
  integrationDir: string;
  forgeEnv: ForgeEnv;
  auth?: GitAuth;
  /** Drops the app token the host refused for a push to `url` (one retry per push). */
  renew?: (url: string, rejected: string) => Promise<void>;
  /** Opens the release PR when main is protected and Guildwise had to merge itself. */
  pr?: PrCreator;
}

const trim = (s: string): string => s.trim().slice(0, 3500);

function failed(
  step: ReleasePublishStep,
  error: string,
  extra: Partial<ReleasePublishResult> = {},
): ReleasePublishResult {
  return { ok: false, stage: 'failed', failedStep: step, error: trim(error), ...extra };
}

/**
 * `release.publish`: land (the release commit is on main), tag, forge release. Every step is worked out again from git
 * and the forge on each run, so a rerun or a Retry continues where it stopped and creates nothing twice. A tag is never
 * moved, nothing is forced, an existing release is never edited. Never throws for expected failures.
 */
export async function publishRelease(input: ReleasePublishInput): Promise<ReleasePublishResult> {
  try {
    return await withRepoLock(input.repoPath, () =>
      withMergeRepo(input.repoPath, (mr) => publishLocked(input, mr)),
    );
  } catch (err) {
    return failed('land', errText(err));
  }
}

async function publishLocked(input: ReleasePublishInput, mr: MergeRepo): Promise<ReleasePublishResult> {
  const { payload: p, repoPath } = input;
  for (const ref of [p.workingBranch, p.tag, ...(p.mainBranch ? [p.mainBranch] : [])])
    if (!isSafeGitRef(ref)) return failed('land', `refusing unsafe name ${JSON.stringify(ref)}`);
  if (!RELEASE_TAG_RE.test(p.tag) || p.tag !== `v${p.version}`)
    return failed('land', `${p.tag} is not the release tag of ${p.version}`);
  if (!(await hasRemote(repoPath))) return failed('land', 'the repository has no origin remote');
  const url = (await git(repoPath, ['remote', 'get-url', 'origin'])).stdout.trim();
  const a = input.auth && url ? await input.auth(url, p.forge) : { args: [], env: {} };
  const authEnv = { env: a.env };

  const resolved = await resolveReleaseBase(
    repoPath,
    { base: p.mainBranch, forge: p.forge },
    input.auth,
    'cannot publish',
    { mr },
  );
  if (!resolved.ok) return failed('land', resolved.error);
  const base = resolved.base;
  const fetchBase = () => git(repoPath, [...a.args, 'fetch', '--', 'origin', base], authEnv);
  const f1 = await fetchBase();
  if (f1.exitCode !== 0) return failed('land', `could not fetch ${base}: ${(f1.stderr || f1.stdout).trim()}`);
  await git(repoPath, [...a.args, 'fetch', '--', 'origin', p.workingBranch], authEnv);
  // D1: origin's tip of the main branch (Rule B, a sha) is read in the runner's private repository, where it was fetched
  await fetchOrigin(mr, [base, p.workingBranch], a);
  const baseRef = await originTipIn(mr, base, a);
  if (!baseRef) return failed('land', `the main branch '${base}' could not be read from origin`);
  const freshBase = async () => {
    await fetchBase();
    await fetchOrigin(mr, [base], a);
    return originTipIn(mr, base, a);
  };

  // 1. land
  const R = p.releaseCommitSha;
  // the release commit comes from the shared clone by sha (upload-pack hashes it), unless it is on origin (fetched above)
  if (
    (await git(repoPath, ['cat-file', '-e', `${R}^{commit}`])).exitCode !== 0 ||
    !(await ingest(mr, R, { what: 'the release commit' })).ok
  )
    return failed(
      'land',
      'the release commit is not in this clone (was the working branch rewritten?). Ship the release again.',
    );

  let landed: NonNullable<ReleasePublishResult['land']> | null = null;
  let target: string | null = null;
  if (await isAncestorIn(mr, R, baseRef)) {
    target = await firstParentTarget(mr, R, baseRef);
    landed = {
      mode: p.land.mode,
      mergeSha: target,
      by: 'found',
      ...(p.land.mode === 'pr' && p.land.prUrl ? { prUrl: p.land.prUrl } : {}),
    };
  } else if (p.land.mode === 'pr') {
    const out = await landByPr(input, mr, base, freshBase);
    if ('result' in out) return out.result;
    target = out.sha;
    landed = { mode: 'pr', mergeSha: out.sha, by: 'forge', ...(p.land.prUrl ? { prUrl: p.land.prUrl } : {}) };
  } else {
    const out = await landByMerge(input, mr, a, base, baseRef);
    if ('result' in out) return out.result;
    target = out.sha;
    landed = { mode: 'merge', mergeSha: out.sha, by: 'guildwise', signedOff: out.signedOff };
  }
  const carry: Partial<ReleasePublishResult> = { land: landed };

  // 2. tag
  const remoteTag = await git(
    repoPath,
    [...a.args, 'ls-remote', '--tags', 'origin', `refs/tags/${p.tag}`, `refs/tags/${p.tag}^{}`],
    authEnv,
  );
  if (remoteTag.exitCode !== 0)
    return failed(
      'tag',
      `could not list the tags of origin: ${(remoteTag.stderr || remoteTag.stdout).trim()}`,
      carry,
    );
  const remoteSha = peeledTag(remoteTag.stdout, p.tag);
  // D1: the local tag is the one this runner made in its private repository and recorded before pushing it (an attempt
  // whose push failed: Retry pushes it). An unrecorded tag there (an attempt that stopped before that, or a tag fetched
  // from origin and gone since) is stale and made again. The shared clone's tags, which sessions can write, are never read.
  const mine = (await gitIn(mr, ['rev-parse', '-q', '--verify', `refs/tags/${p.tag}`])).stdout.trim();
  const recorded = mine ? (await latestTip(repoPath, `refs/tags/${p.tag}`))?.sha : undefined;
  const localSha = mine && recorded === mine ? await revParseIn(mr, `refs/tags/${p.tag}`) : null;
  const decision = decideTag({ tag: p.tag, target, remote: remoteSha, local: localSha });
  if (decision.action === 'refuse') return failed('tag', decision.message, carry);

  // the notes come from CHANGELOG.md at the tag target (read in the private repository): it must hold the version
  let notes: string;
  if (p.notesSource === 'commits') {
    notes = p.notes?.trim() || `Release ${p.version}.`;
  } else {
    const shown = await gitIn(mr, ['show', `${target}:CHANGELOG.md`]);
    const section = shown.exitCode === 0 ? changelogSection(shown.stdout, p.version) : null;
    if (section === null)
      return failed(
        'tag',
        `CHANGELOG.md on ${base} at ${target.slice(0, 10)} has no section for ${p.version}`,
        carry,
      );
    notes = section || `Release ${p.version}.`;
  }

  let tagSha = '';
  if (decision.action === 'create') {
    let identity: Awaited<ReturnType<typeof requireCommitIdentity>>;
    try {
      identity = await requireCommitIdentity(
        repoPath,
        p.commitAs,
        boundPostAsFor(p.postAs, p.remoteUrlNormalized, input.appProbe),
      );
    } catch (err) {
      return failed(
        'tag',
        err instanceof NoCommitIdentityError ? NO_IDENTITY_WIRE : (identityErrorWire(err) ?? errText(err)),
        carry,
      );
    }
    // D1: the tag object is made in the private repository (the target is a commit of origin there) and brought back
    const sig = await signingArgs(repoPath);
    const tagSign =
      (await git(repoPath, ['config', '--local', '--get', 'tag.gpgsign'])).stdout.trim() === 'true';
    // neither origin nor this runner has the tag (decideTag): a stale copy in the private repository goes first
    await gitIn(mr, ['update-ref', '-d', `refs/tags/${p.tag}`]);
    const made = await gitIn(
      mr,
      [
        ...sig.conf,
        ...(tagSign ? ['-c', 'tag.gpgsign=true'] : []),
        'tag',
        '-a',
        p.tag,
        '-m',
        p.title,
        target,
      ],
      { env: commitEnv(identity) },
    );
    if (made.exitCode !== 0)
      return failed('tag', `git tag failed: ${(made.stderr || made.stdout).trim()}`, carry);
    tagSha = (await gitIn(mr, ['rev-parse', '-q', '--verify', `refs/tags/${p.tag}`])).stdout.trim();
    // the clone gets a copy for the user (best effort: a tag of that name already in the clone is left alone, and the
    // push below is from the private repository either way)
    const back = await bringBack(mr, tagSha);
    if (back.exitCode === 0) await casCreateRef(repoPath, `refs/tags/${p.tag}`, tagSha, 'release tag');
  } else if (decision.action === 'push') {
    // the tag this runner made and recorded in an earlier attempt: pushed by that sha
    tagSha = mine;
  }
  if (decision.action === 'create' || decision.action === 'push') {
    // gate-fixes-2 B4: the tag object is read once and must point at the target; it is sent by that sha and recorded
    const peeled = tagSha
      ? (await gitIn(mr, ['rev-parse', '-q', '--verify', `${tagSha}^{commit}`])).stdout.trim()
      : '';
    if (!tagSha || peeled !== target)
      return failed(
        'tag',
        `the local tag ${p.tag} does not point at ${target.slice(0, 10)}: delete it and Retry`,
        carry,
      );
    await recordTip(repoPath, `refs/tags/${p.tag}`, tagSha, 'tag');
    const push = await pushFrom(mr, tagSha, `refs/tags/${p.tag}`, { auth: async () => a });
    if (push.exitCode !== 0)
      return failed(
        'tag',
        withPushReport(
          `pushing ${p.tag} failed: ${(push.stderr || push.stdout).trim()}`,
          push.stderr || push.stdout,
          appOfPlan(p.postAs, p.remoteUrlNormalized),
        ),
        carry,
      );
  }
  const tagUrl = repoTagUrl(url, p.tag, p.forge);
  carry.tag = {
    name: p.tag,
    target,
    state: decision.action === 'report' ? 'existed' : 'created',
    url: tagUrl,
  };

  // 2b. main back into the working branch, so the working branch holds the tag: never fatal, reported in the result
  if (p.workingBranch !== base) carry.mergeBack = await mergeBack(input, mr, a, base, target);

  // 3. the forge release
  const hit = forgeForUrl(input.forgeEnv, url, p.forge);
  const kind: ForgeKind = hit?.forge.kind ?? p.forge ?? 'git';
  if (
    !hit ||
    !hit.forge.caps.releases ||
    !hit.forge.createRelease ||
    !hit.forge.findRelease ||
    !forgeHasReleasePages(kind)
  ) {
    return {
      ok: true,
      stage: 'done',
      ...carry,
      release: { state: 'none', url: null, message: noReleasePageText(kind, p.tag) },
    };
  }
  try {
    const found = await hit.forge.findRelease(hit.repo, p.tag);
    if (found) {
      return {
        ok: true,
        stage: 'done',
        ...carry,
        release: {
          state: 'existed',
          url: found.url,
          ...(found.draft
            ? { message: 'A draft release exists for this tag: publish it on the forge.' }
            : {}),
        },
      };
    }
    const tags = await git(repoPath, [...a.args, 'ls-remote', '--tags', 'origin', 'refs/tags/v*'], authEnv);
    const remoteTags = tags.stdout
      .split('\n')
      .map((l) => /refs\/tags\/(\S+?)(\^\{\})?$/.exec(l.trim())?.[1])
      .filter((t): t is string => !!t);
    const latest = isLatestRelease(p.version, remoteTags);
    const made = await hit.forge.createRelease(hit.repo, {
      tag: p.tag,
      title: p.title,
      notes,
      latest,
      prerelease: p.version.includes('-'),
    });
    return {
      ok: true,
      stage: 'done',
      ...carry,
      release: { state: 'created', url: made.url, latest },
    };
  } catch (err) {
    const msg = err instanceof ForgeUnavailableError ? `${errText(err)}` : errText(err);
    return failed('publish', msg, carry);
  }
}

/** The commit of `base` to tag: the first-parent commit that brought `R` in, or `R` itself when it was fast-forwarded. */
async function firstParentTarget(mr: MergeRepo, R: string, baseRef: string): Promise<string> {
  const list = await gitIn(mr, ['rev-list', '--first-parent', '--ancestry-path', `${R}..${baseRef}`]);
  const shas = list.stdout
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const oldest = shas[shas.length - 1];
  if (!oldest) return R;
  const parent = (await gitIn(mr, ['rev-parse', '--verify', '--quiet', `${oldest}^1`])).stdout.trim();
  return parent === R ? R : oldest;
}

/** The commit a remote tag peels to (annotated: the `^{}` line; lightweight: the ref line). */
function peeledTag(out: string, tag: string): string | null {
  let direct: string | null = null;
  for (const line of out.split('\n')) {
    const m = /^([0-9a-f]{40})\s+(\S+)$/.exec(line.trim());
    if (!m) continue;
    if (m[2] === `refs/tags/${tag}^{}`) return m[1] as string;
    if (m[2] === `refs/tags/${tag}`) direct = m[1] as string;
  }
  return direct;
}

type Landing = { sha: string } | { result: ReleasePublishResult };

/** A merge of the release commit `R` reaches `sha`: R is an ancestor (merge, rebase), or (squash) every file R changed reads the same at `sha`. */
async function carriesRelease(mr: MergeRepo, R: string, sha: string): Promise<boolean> {
  if (await isAncestorIn(mr, R, sha)) return true;
  const files = (await gitIn(mr, ['diff-tree', '--no-commit-id', '--name-only', '-r', R])).stdout
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  if (files.length === 0) return false;
  return (await gitIn(mr, ['diff', '--quiet', R, sha, '--', ...files])).exitCode === 0;
}

async function landByPr(
  input: ReleasePublishInput,
  mr: MergeRepo,
  base: string,
  /** Fetches and reads origin's tip of the base again (Rule B). */
  refetch: () => Promise<string | null>,
): Promise<Landing> {
  const { payload: p, repoPath } = input;
  const waiting = (reason: string, prState: ChangeState | null): Landing => ({
    result: { ok: true, stage: 'waiting', waiting: { reason, prState } },
  });
  const prUrl = p.land.mode === 'pr' ? p.land.prUrl : undefined;
  if (!prUrl) return waiting('the release pull request is not merged yet', null);
  const url = (await git(repoPath, ['remote', 'get-url', 'origin'])).stdout.trim();
  const hit = forgeForUrl(input.forgeEnv, url, p.forge);
  const id = /\/(?:pull|pull-requests|merge_requests)\/(\d+)/.exec(prUrl)?.[1];
  if (!hit?.forge.changeState || !id) return waiting('the release pull request is not merged yet', null);
  let state: ChangeState;
  try {
    state = await hit.forge.changeState(hit.repo, id);
  } catch {
    return waiting('the release pull request is not merged yet', null);
  }
  if (state === 'closed')
    return { result: failed('land', `The release pull request ${prUrl} was closed without merging.`) };
  if (state === 'open') return waiting('the release pull request is not merged yet', 'open');
  const sha = hit.forge.changeMergeCommit
    ? await hit.forge.changeMergeCommit(hit.repo, id).catch(() => null)
    : null;
  if (!sha)
    return waiting(`the release pull request is merged; waiting for its merge commit on ${base}`, 'merged');
  const baseRef = await refetch();
  if (!baseRef || !(await isAncestorIn(mr, sha, baseRef)))
    return waiting(`the release pull request is merged; waiting for ${base} to show it`, 'merged');
  if (!(await carriesRelease(mr, p.releaseCommitSha, sha)))
    return {
      result: failed(
        'land',
        `The pull request ${prUrl} is merged but does not contain the release commit ${p.releaseCommitSha.slice(0, 7)}. Open the release pull request for ${p.workingBranch} and Retry.`,
      ),
    };
  return { sha };
}

async function landByMerge(
  input: ReleasePublishInput,
  mr: MergeRepo,
  a: { args: string[]; env: Record<string, string> },
  base: string,
  baseRef: string,
): Promise<{ sha: string; signedOff: boolean } | { result: ReleasePublishResult }> {
  const { payload: p, repoPath } = input;
  const R = p.releaseCommitSha;
  let identity: Awaited<ReturnType<typeof requireCommitIdentity>>;
  try {
    identity = await requireCommitIdentity(
      repoPath,
      p.commitAs,
      boundPostAsFor(p.postAs, p.remoteUrlNormalized, input.appProbe),
    );
  } catch (err) {
    return {
      result: failed(
        'land',
        err instanceof NoCommitIdentityError ? NO_IDENTITY_WIRE : (identityErrorWire(err) ?? errText(err)),
      ),
    };
  }
  // D1: made and pushed in the runner's private merge repository; origin's tip and the release commit come in by fetch
  return (async (): Promise<{ sha: string; signedOff: boolean } | { result: ReleasePublishResult }> => {
    await fetchOrigin(mr, [base], a);
    await fetchOrigin(mr, [p.workingBranch], a);
    const tip = (await originTipIn(mr, base, a)) ?? (await revParseIn(mr, baseRef));
    if (!tip) return { result: failed('land', `the main branch '${base}' does not exist on origin`) };
    // R is on origin's working branch (ship pushed it): fetched above. Else it comes from the shared clone by sha.
    if (!(await hasCommitIn(mr, R)) && !(await ingest(mr, R, { what: 'the release commit' })).ok)
      return {
        result: failed(
          'land',
          'the release commit is not in this clone (was the working branch rewritten?). Ship the release again.',
        ),
      };
    // one rule (sign-off.ts): the setting wins when on; off keeps the request, else the detection of the repository
    const signedOff = (
      await signOffDecision(signOffFor(p.postAs, p.remoteUrlNormalized), async () =>
        p.land.mode === 'merge' && p.land.signoff !== undefined
          ? { required: p.land.signoff, reason: 'requested' }
          : detectSignOff(gitReader(mr, tip)),
      )
    ).required;
    const message = `Merge ${p.workingBranch} into ${base} for release ${p.version}`;
    const merged = await mergeTrees(mr, tip, R);
    if (merged.kind !== 'clean') {
      const files = merged.kind === 'conflict' ? merged.files : [];
      return {
        result: failed(
          'land',
          files.length > 0
            ? `Merging the release into ${base} conflicts in ${files.join(', ')}. Merge ${base} into ${p.workingBranch} first, then Retry.`
            : `merging the release into ${base} failed: ${merged.kind === 'error' ? merged.message : 'merge failed'}`,
        ),
      };
    }
    let sha: string;
    try {
      sha = await commitMerge(mr, {
        tree: merged.tree,
        parents: [tip, R],
        message,
        signOff: signedOff,
        env: commitEnv(identity),
      });
    } catch (err) {
      if (err instanceof MergeRepoError) return { result: failed('land', err.message) };
      throw err;
    }
    const push = await pushFrom(mr, sha, `refs/heads/${base}`, {
      ...(input.auth ? { auth: (u: string) => input.auth!(u, p.forge) } : {}),
      ...(input.renew ? { renew: input.renew } : {}),
      plan: p.postAs ?? null,
    });
    if (push.exitCode !== 0) {
      const why = (push.stderr || push.stdout).trim();
      if (isProtectedBranchRejection(why) && input.pr) {
        const r = await input.pr.create({
          cwd: repoPath,
          base,
          branch: p.workingBranch,
          title: p.title,
          body: `Release ${p.version}`,
          ...(p.forge ? { forge: p.forge } : {}),
        });
        if ('url' in r && r.url)
          return {
            result: {
              ok: true,
              stage: 'waiting',
              waiting: {
                reason: `${base} is protected: the release pull request ${r.url} must be merged`,
                prState: 'open',
              },
              land: { mode: 'pr', mergeSha: '', by: 'forge', prUrl: r.url },
            },
          };
      }
      return {
        result: failed(
          'land',
          withPushReport(`pushing ${base} failed: ${why}`, why, appOfPlan(p.postAs, p.remoteUrlNormalized)),
        ),
      };
    }
    // the clone's `origin/<base>` follows what was pushed (a push from the clone used to move it)
    await git(repoPath, [...a.args, 'fetch', '--', 'origin', base], { env: a.env });
    // The tag step and the merge-back read the result in the shared clone: bring the objects over (no ref moves).
    const back = await bringBack(mr, sha);
    if (back.exitCode !== 0)
      return {
        result: failed(
          'land',
          `landed ${sha.slice(0, 10)} on ${base}, but it could not be brought into the local clone: ${(back.stderr || back.stdout).trim()}`,
        ),
      };
    return { sha, signedOff };
  })();
}

type MergeBack = NonNullable<ReleasePublishResult['mergeBack']>;

/**
 * Merges the tagged commit `target` of main back into the working branch and pushes it: nothing when the branch already
 * holds it, a fast-forward when the branch did not move, otherwise a merge commit made with the configured identity and
 * the sign-off rule of the landing merge. Never forces, never touches a tag and never throws: a conflict, a refused push
 * or a missing identity comes back as `failed` with the reason (it is not retried; the release stays shipped).
 */
async function mergeBack(
  input: ReleasePublishInput,
  mr: MergeRepo,
  a: { args: string[]; env: Record<string, string> },
  base: string,
  target: string,
): Promise<MergeBack> {
  const { payload: p, repoPath } = input;
  const wb = p.workingBranch;
  const failedWith = (reason: string): MergeBack => ({
    branch: wb,
    state: 'failed',
    reason: reason.slice(0, 2000),
  });
  const app = appOfPlan(p.postAs, p.remoteUrlNormalized);
  // the local branch follows what was pushed only by compare-and-swap (best effort), once the commit was fetched back
  const expectedOld = await revParse(repoPath, `refs/heads/${wb}`);
  const follow = async (sha: string): Promise<void> => {
    // the clone's `origin/<wb>` follows what was pushed (a push from the clone used to move it)
    await git(repoPath, [...a.args, 'fetch', '--', 'origin', wb], { env: a.env });
    if (!expectedOld) return;
    if ((await bringBack(mr, sha)).exitCode === 0)
      await casLocalRef(mr, wb, sha, expectedOld, 'release merge-back');
  };
  try {
    const fetched = await fetchOrigin(mr, [wb], a);
    const tip = await originTipIn(mr, wb, a);
    if (!tip)
      return failedWith(
        fetched.exitCode !== 0
          ? `could not fetch ${wb}: ${(fetched.stderr || fetched.stdout).trim()}`
          : `the working branch '${wb}' does not exist on origin`,
      );
    if (await isAncestorIn(mr, target, tip)) return { branch: wb, state: 'already', sha: tip };
    if (await isAncestorIn(mr, tip, target)) {
      const pushed = await pushFastForwardFrom(mr, target, wb, a, app);
      if (!pushed.ok) return failedWith(pushed.report ? `${pushed.error}\n${pushed.report}` : pushed.error);
      await follow(target);
      return { branch: wb, state: 'fast-forward', sha: target };
    }

    let identity: Awaited<ReturnType<typeof requireCommitIdentity>>;
    try {
      identity = await requireCommitIdentity(
        repoPath,
        p.commitAs,
        boundPostAsFor(p.postAs, p.remoteUrlNormalized, input.appProbe),
      );
    } catch (err) {
      return failedWith(
        err instanceof NoCommitIdentityError ? NO_IDENTITY_WIRE : (identityErrorWire(err) ?? errText(err)),
      );
    }
    // D1: merged as objects in the private repository (ours is the working branch, as the old integration checkout)
    const signedOff = (
      await signOffDecision(signOffFor(p.postAs, p.remoteUrlNormalized), async () =>
        p.land.mode === 'merge' && p.land.signoff !== undefined
          ? { required: p.land.signoff, reason: 'requested' }
          : detectSignOff(gitReader(mr, tip)),
      )
    ).required;
    const merged = await mergeTrees(mr, tip, target);
    if (merged.kind !== 'clean')
      return failedWith(
        merged.kind === 'conflict' && merged.files.length > 0
          ? `merging ${base} back into ${wb} conflicts in ${merged.files.join(', ')}: merge ${base} into ${wb} by hand`
          : `merging ${base} back into ${wb} failed: ${merged.kind === 'error' ? merged.message : 'merge failed'}`,
      );
    const sha = await commitIn(mr, {
      tree: merged.tree,
      parents: [tip, target],
      messages: [`Merge ${base} into ${wb} after release ${p.version}`],
      clean: true,
      signOff: signedOff,
      env: commitEnv(identity),
    });
    const pushed = await pushFastForwardFrom(mr, sha, wb, a, app);
    if (!pushed.ok) return failedWith(pushed.report ? `${pushed.error}\n${pushed.report}` : pushed.error);
    await follow(sha);
    // older runners left a merge-back worktree and branch in the clone: tidy them (best effort)
    await sweepIntegrationLeftovers({
      repoPath,
      dir: join(input.integrationDir, `merge-back-${p.repoId}`),
      root: input.integrationDir,
      tempBranch: integrationBranchName(`merge-back-${p.version}`),
    });
    return { branch: wb, state: 'merged', sha, signedOff };
  } catch (err) {
    return failedWith(errText(err));
  }
}
