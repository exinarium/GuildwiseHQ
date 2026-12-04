import { mkdirSync, rmSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import {
  componentRuleApplies,
  isReleaseCommit,
  isSafeGitRef,
  type ReleaseDocsPrepPayload,
  type ReleaseDocsPrepResult,
  type ReleaseDocsPrepSummary,
  releasePrepCommitSubject,
  signOffFor,
} from '@aom/shared';
import { detectSignOff } from './dco.ts';
import { appOfPlan } from './gh.ts';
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
import { integrationBranchName } from './integration.ts';
import {
  bringBack,
  casLocalRef,
  commitIn,
  fetchOrigin,
  gitIn,
  ingest,
  isAncestorIn,
  type MergeRepo,
  mergeTrees,
  originTipIn,
  originTipInOrWhy,
  pushFastForwardFrom,
  signingArgs,
  withMergeRepo,
  withPrivateWorktree,
} from './merge-repo.ts';
import { dropTip, latestTip, recordTip } from './pushable-tips.ts';
import {
  type DocsPrepExec,
  type DocsPrepExecFactory,
  type DocsPrepExecScope,
  DocsPrepSandboxError,
  type DocsPrepStepOutcome,
  type DocsPrepStepSpec,
  stepSpecOf,
} from './release-docs-prep-steps.ts';
import { lastReleaseTagAt } from './release-facts.ts';
import { withRepoLock } from './repo-lock.ts';
import { addSignOff, signOffDecision } from './sign-off.ts';
import type { GitAuth } from './worktrees.ts';

export interface ReleaseDocsPrepInput {
  /** This runner's app token probe: a selected app is checked against this runner's own key store (none: fails closed). */
  appProbe?: AppTokenProbe | null;
  payload: ReleaseDocsPrepPayload;
  /** Local clone of the repository. */
  repoPath: string;
  /** Folder of the throwaway integration worktrees. */
  integrationDir: string;
  auth?: GitAuth;
  /**
   * Makes the exec a step runs project commands with (the PDF guide, the assistant pack, the videos), bound to the step's
   * worktree and scratch folder; the runner's factory runs every command in its sandbox. Absent: such a command fails
   * with the reason.
   */
  execFor?: DocsPrepExecFactory;
  /** The runner's data folder (the videos render cache). */
  dataDir?: string;
}

const noExec: DocsPrepExec = async () => ({
  exitCode: 127,
  stdout: '',
  stderr: 'this runner cannot run build scripts for release prep',
  timedOut: false,
});

const COMMITS_KEPT = 300;
const MERGES_KEPT = 300;
const CARDS_KEPT = 500;
const AREAS_KEPT = 100;
const PATHS_PER_AREA = 50;
const KEPT = 'refs/guildwise/docs-prep';

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const cut = (s: string, n = 3500): string => s.trim().slice(0, n);
const failed = (error: string, extra: Partial<ReleaseDocsPrepResult> = {}): ReleaseDocsPrepResult => ({
  ok: false,
  state: 'failed',
  error: cut(error),
  files: [],
  notices: [],
  ...extra,
});
const passed = (extra: Partial<ReleaseDocsPrepResult> = {}): ReleaseDocsPrepResult => ({
  ok: true,
  state: 'passed',
  files: [],
  notices: [],
  ...extra,
});

/**
 * `release.docs_prep`: one step of Release prep (docs and videos) in one repository. Always under the repository lock;
 * never throws for expected failures. Commits go to the release branch only, never to the main branch and never a tag.
 *
 * - `analyse` reads the release branch since the last release tag (or since the main branch) and writes nothing.
 * - a content step runs its handler in a throwaway worktree and keeps the result as a local commit on
 *   `refs/guildwise/docs-prep/<run>/work`.
 * - `commit` / `prepare` squashes the kept work into one commit on the release branch tip (local, kept under
 *   `.../commit`); `commit` / `push` pushes it without force, only once every repository prepared.
 */
export async function runReleaseDocsPrep(input: ReleaseDocsPrepInput): Promise<ReleaseDocsPrepResult> {
  const p = input.payload;
  // Single flight: a command handed out again after a reconnect joins the one already running (a render can take an
  // hour) instead of starting it a second time.
  const key = `${p.runId}:${p.repoId}:${p.step}:${p.phase ?? ''}`;
  const running = inFlight.get(key);
  if (running) return running;
  const job = (async () => {
    try {
      const spec = stepSpecOf(p.step);
      if (spec?.unlocked?.includes(p.phase ?? '')) return await runUnlocked(input, spec);
      return await withRepoLock(input.repoPath, () =>
        withMergeRepo(input.repoPath, (mr) => runLocked(input, mr)),
      );
    } catch (err) {
      return failed(errMsg(err));
    }
  })();
  inFlight.set(key, job);
  try {
    return await job;
  } finally {
    inFlight.delete(key);
  }
}

const inFlight = new Map<string, Promise<ReleaseDocsPrepResult>>();

type Auth = { args: string[]; env: Record<string, string> };

/** Branch checks, fetch and the release branch tip: either the answer (refused or skipped) or the tip to work on. */
async function prelude(
  input: ReleaseDocsPrepInput,
  mr: MergeRepo,
): Promise<{ result: ReleaseDocsPrepResult } | { tip: string; a: Auth }> {
  const { payload: p, repoPath } = input;
  const b = p.releaseBranch;
  const stop = (result: ReleaseDocsPrepResult) => ({ result });
  if (!isSafeGitRef(b)) return stop(failed(`refusing unsafe branch name ${JSON.stringify(b)}`));
  if (p.mainBranch !== undefined && !isSafeGitRef(p.mainBranch))
    return stop(failed(`refusing unsafe branch name ${JSON.stringify(p.mainBranch)}`));
  if (p.mainBranch && p.mainBranch === b)
    return stop(failed(`the release branch is the main branch (${b}): there is nothing to prepare`));
  if (!(await hasRemote(repoPath))) return stop(failed('the repository has no origin remote'));
  const url = (await git(repoPath, ['remote', 'get-url', 'origin'])).stdout.trim();
  const a = input.auth && url ? await input.auth(url, p.forge) : { args: [], env: {} };
  const missing = (): ReleaseDocsPrepResult => ({
    ok: true,
    state: 'skipped',
    error: `the release branch '${b}' does not exist on origin`,
    files: [],
    notices: [],
  });
  const fetched = await git(repoPath, [...a.args, 'fetch', '--', 'origin', b], { env: a.env });
  if (fetched.exitCode !== 0) {
    const why = (fetched.stderr || fetched.stdout).trim();
    if (/couldn't find remote ref|no such remote ref/i.test(why)) return stop(missing());
    return stop(failed(`could not fetch ${b}: ${why}`));
  }
  // gate-fixes-2 Rule B: origin's tip from ls-remote, never refs/remotes/origin/<branch>
  // D1: the tip is read in the runner's private repository, where the branch was fetched
  await fetchOrigin(mr, [b], a);
  const tip = await originTipIn(mr, b, a);
  if (!tip) return stop(missing());
  return { tip, a };
}

async function runLocked(input: ReleaseDocsPrepInput, mr: MergeRepo): Promise<ReleaseDocsPrepResult> {
  const p = input.payload;
  const pre = await prelude(input, mr);
  if ('result' in pre) return pre.result;
  const { tip, a } = pre;
  if (p.step === 'analyse') return analyse(input, mr, a, tip);
  if (p.step === 'commit')
    return p.phase === 'push' ? commitPush(input, mr, a) : commitPrepare(input, mr, tip);
  return contentStep(input, mr, tip);
}

// -------------------------------------------------------------------------------------------------------- analyse

const GENERIC_KEY = /\b[A-Z][A-Z0-9]+-\d+\b/g;

function cardKeys(text: string, projectKey: string): string[] {
  const found = new Set(text.match(GENERIC_KEY) ?? []);
  if (projectKey) for (const k of text.match(new RegExp(`\\b${projectKey}-\\d+\\b`, 'g')) ?? []) found.add(k);
  return [...found];
}

export function areaOf(path: string, rules: ReleaseDocsPrepPayload['components']): string {
  for (const r of rules) if (componentRuleApplies(r, [path]).applies) return r.name;
  const seg = path.split('/');
  if (seg.length === 1) return '(root)';
  return seg.length === 2 ? (seg[0] as string) : `${seg[0]}/${seg[1]}`;
}

async function analyse(
  input: ReleaseDocsPrepInput,
  mr: MergeRepo,
  a: { args: string[]; env: Record<string, string> },
  tip: string,
): Promise<ReleaseDocsPrepResult> {
  const { payload: p, repoPath } = input;
  const main = p.mainBranch;
  // D1: origin's main branch and tags come into the runner's private repository and every read below runs there; the
  // shared clone's refs, tags and objects are never read for the summary (not even as a fallback)
  const fetchedMain = main ? await fetchOrigin(mr, [main], a) : undefined;
  // forced: the private repository's tags follow origin (a tag origin moved is moved here too)
  const tags = await fetchOrigin(mr, ['+refs/tags/*:refs/tags/*'], a);
  if (tags.exitCode !== 0)
    return failed(`could not fetch the tags of origin: ${(tags.stderr || tags.stdout).trim().slice(0, 300)}`);
  // Kept refs of an earlier run (a failed one) are of no use to this one (they live in the clone, see `keep`).
  const refs = (await git(repoPath, ['for-each-ref', '--format=%(refname)', `${KEPT}/`])).stdout
    .split('\n')
    .filter((r) => r && !r.startsWith(`${KEPT}/${p.runId}/`));
  for (const r of refs) await git(repoPath, ['update-ref', '-d', r]);

  let mainSha: string | null = null;
  if (main) {
    // gate-fixes-2 Rule B: origin's tip from ls-remote; missing on origin: as if no main branch were set
    const t = await originTipInOrWhy(mr, main, a, fetchedMain);
    if ('error' in t) return failed(`cannot find where '${p.releaseBranch}' starts: ${t.error}`);
    mainSha = 'sha' in t ? t.sha : null;
  }
  // the range starts where the last release ended on this branch, also when main was not merged back
  const last = await lastReleaseTagAt(mr, tip, mainSha);
  let base: ReleaseDocsPrepSummary['base'];
  if (last) base = { kind: 'tag', tag: last.name, sha: last.from };
  else {
    const mb = mainSha ? (await gitIn(mr, ['merge-base', mainSha, tip])).stdout.trim() : '';
    if (!mb)
      return failed(
        `cannot find where '${p.releaseBranch}' starts: set the main branch in the project settings`,
      );
    base = { kind: 'main', branch: main as string, sha: mb };
  }
  const range = `${base.sha}..${tip}`;

  const count = Number(
    (await gitIn(mr, ['rev-list', '--no-merges', '--count', range])).stdout.trim() || '0',
  );
  const log = await gitIn(mr, ['log', '--no-merges', '--format=%H%x1f%an%x1f%aI%x1f%s%x1f%b%x1e', range]);
  const commitRows = split(log.stdout);
  const merges = split(
    (
      await gitIn(mr, [
        'log',
        '--merges',
        '--first-parent',
        '--format=%H%x1f%an%x1f%aI%x1f%s%x1f%b%x1e',
        range,
      ])
    ).stdout,
  );
  const keys = new Set<string>();
  const mergeOut = merges.slice(0, MERGES_KEPT).map((r) => {
    const [sha = '', , , subject = '', body = ''] = r;
    const ks = cardKeys(`${subject}\n${body}`, p.projectKey);
    for (const k of ks) keys.add(k);
    const pr = /Merge pull request #(\d+)/.exec(subject) ?? /\(#(\d+)\)\s*$/.exec(subject);
    return {
      sha: sha.slice(0, 40),
      subject: subject.slice(0, 300),
      cardKeys: ks.slice(0, 20),
      prNumber: pr ? Number(pr[1]) : null,
    };
  });
  for (const r of commitRows)
    for (const k of cardKeys(`${r[3] ?? ''}\n${r[4] ?? ''}`, p.projectKey)) keys.add(k);

  const diff = await gitIn(mr, ['diff', '--name-status', '-z', '--no-renames', base.sha, tip]);
  const byArea = new Map<
    string,
    { added: number; modified: number; deleted: number; paths: string[]; files: number }
  >();
  const toks = diff.stdout.split('\0').filter((t) => t !== '');
  for (let i = 0; i + 1 < toks.length; i += 2) {
    const status = (toks[i] as string)[0];
    const path = toks[i + 1] as string;
    const area = areaOf(path, p.components);
    const e = byArea.get(area) ?? { added: 0, modified: 0, deleted: 0, paths: [], files: 0 };
    e.files += 1;
    if (status === 'A') e.added += 1;
    else if (status === 'D') e.deleted += 1;
    else e.modified += 1;
    if (e.paths.length < PATHS_PER_AREA) e.paths.push(path.slice(0, 300));
    byArea.set(area, e);
  }
  const areas = [...byArea.entries()]
    .sort((x, y) => y[1].files - x[1].files || x[0].localeCompare(y[0]))
    .slice(0, AREAS_KEPT)
    .map(([area, e]) => ({ area: area.slice(0, 200), ...e }));

  const summary: ReleaseDocsPrepSummary = {
    repoName: basename(repoPath),
    branch: p.releaseBranch,
    headSha: tip,
    base,
    commitCount: count,
    commits: commitRows.slice(0, COMMITS_KEPT).map((r) => ({
      sha: (r[0] ?? '').slice(0, 40),
      author: (r[1] ?? '').slice(0, 200),
      date: (r[2] ?? '').slice(0, 40),
      subject: (r[3] ?? '').slice(0, 300),
    })),
    commitsTruncated: commitRows.length > COMMITS_KEPT,
    merges: mergeOut,
    cards: [...keys]
      .sort()
      .slice(0, CARDS_KEPT)
      .map((key) => ({ key, title: null })),
    areas,
  };
  return passed({
    summary,
    baseTag: base.kind === 'tag' ? base.tag : null,
    baseSha: base.sha,
    headSha: tip,
  });
}

function split(out: string): string[][] {
  return out
    .split('\x1e')
    .map((r) => r.replace(/^\n/, ''))
    .filter((r) => r.trim() !== '')
    .map((r) => r.split('\x1f'));
}

// --------------------------------------------------------------------------------------------------- content steps

const workRef = (runId: string): string => `${KEPT}/${runId}/work`;
const commitRef = (runId: string): string => `${KEPT}/${runId}/commit`;
/** Where the work chain was started: the base of the squash commit when there is no analysis to name it. */
const startRef = (runId: string): string => `${KEPT}/${runId}/start`;

type Identity = Awaited<ReturnType<typeof requireCommitIdentity>>;

/** The commit identity and the commit the step's worktree starts from (recording where the work chain starts). */
async function workStart(
  input: ReleaseDocsPrepInput,
  mr: MergeRepo,
  tip: string,
): Promise<{ result: ReleaseDocsPrepResult } | { identity: Identity; start: string }> {
  const { payload: p, repoPath } = input;
  let identity: Identity;
  try {
    identity = await requireCommitIdentity(
      repoPath,
      p.commitAs,
      boundPostAsFor(p.postAs, p.remoteUrlNormalized, input.appProbe),
    );
  } catch (err) {
    return {
      result: failed(
        err instanceof NoCommitIdentityError ? NO_IDENTITY_WIRE : (identityErrorWire(err) ?? errMsg(err)),
      ),
    };
  }
  const kept = await keptRef(repoPath, workRef(p.runId));
  const start = kept ?? p.summary?.headSha ?? tip;
  // D1: the worktree is made from the private repository: the start commit comes in by upload-pack (re-hashed)
  const got = await ingest(mr, start, { what: 'the prepared work' });
  if (!got.ok) return { result: failed(got.reason) };
  if (!kept && !(await keptRef(repoPath, startRef(p.runId)))) await keep(mr, startRef(p.runId), start);
  return { identity, start };
}

/** Runs a step's handler in `wt` with a scratch folder that is removed afterwards. */
async function runSpec(
  input: ReleaseDocsPrepInput,
  spec: DocsPrepStepSpec,
  wt: string,
  start: string,
): Promise<DocsPrepStepOutcome> {
  const p = input.payload;
  const outDir = await mkdtemp(join(tmpdir(), `docs-prep-${p.step}-`));
  const scope: DocsPrepExecScope = {
    step: p.step,
    phase: p.phase ?? '',
    worktree: wt,
    outDir,
    runId: p.runId,
    repoId: p.repoId,
  };
  try {
    return await spec.run({
      worktree: wt,
      payload: p,
      summary: p.summary,
      outDir,
      exec: input.execFor?.(scope) ?? noExec,
      phase: p.phase ?? '',
      input: p.input,
      repoPath: input.repoPath,
      dataDir: input.dataDir,
      start,
    });
  } catch (err) {
    // The sandbox could not be set up: the step fails with the reason; the command was never run unsandboxed.
    if (err instanceof DocsPrepSandboxError) return { ok: false, error: err.message };
    throw err;
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
}

/** Turns a handler's outcome into the answer, keeping its files as a local commit on the work ref. */
async function keepWork(
  input: ReleaseDocsPrepInput,
  wt: string,
  out: DocsPrepStepOutcome,
  identity: Identity,
  mr: MergeRepo,
): Promise<ReleaseDocsPrepResult> {
  const { payload: p } = input;
  const report = {
    ...(out.report ? { report: out.report } : {}),
    ...(out.output !== undefined ? { output: out.output } : {}),
  };
  if (!out.ok) return failed(out.error, report);
  if (out.state === 'skipped')
    return {
      ok: true,
      state: 'skipped',
      error: out.note ?? `${p.step} skipped`,
      files: [],
      notices: [],
      ...report,
    };
  if (out.files.length > 0) {
    const add = await git(wt, ['add', '--', ...out.files]);
    if (add.exitCode !== 0) return failed(`git add failed: ${(add.stderr || add.stdout).trim()}`, report);
  }
  const status = (await git(wt, ['status', '--porcelain'])).stdout
    .split('\n')
    .map((l) => l.slice(3).trim())
    .filter(Boolean);
  const extra = status.filter((f) => !out.files.includes(f));
  if (extra.length > 0) return failed(`unexpected changes in the worktree: ${extra.join(', ')}`, report);
  if (status.length === 0) return passed({ notices: ['no changes'], ...report });
  // The writer phases of changelog and guide keep the commit label of the step (`apply` is the one that writes files).
  const label = p.phase && p.phase !== 'apply' ? `${p.step} ${p.phase}` : p.step;
  const workMessage = `docs(release): ${label}`;
  // the private repository has no signing settings of its own: the clone's apply
  const sig = await signingArgs(input.repoPath);
  const commit = await git(
    wt,
    [
      ...sig.conf,
      ...(sig.sign ? ['-c', 'commit.gpgsign=true'] : []),
      'commit',
      '-m',
      signOffFor(p.postAs, p.remoteUrlNormalized) ? addSignOff(workMessage, identity) : workMessage,
    ],
    { env: commitEnv(identity) },
  );
  if (commit.exitCode !== 0)
    return failed(`git commit failed: ${(commit.stderr || commit.stdout).trim()}`, report);
  const sha = (await git(wt, ['rev-parse', 'HEAD'])).stdout.trim();
  await keep(mr, workRef(p.runId), sha);
  return passed({ files: status, ...report });
}

async function contentStep(
  input: ReleaseDocsPrepInput,
  mr: MergeRepo,
  tip: string,
): Promise<ReleaseDocsPrepResult> {
  const { payload: p } = input;
  const spec = stepSpecOf(p.step);
  if (!spec) return failed(`this runner has no handler for the step '${p.step}': update the runner`);
  const ws = await workStart(input, mr, tip);
  if ('result' in ws) return ws.result;
  try {
    return await withPrivateWorktree(
      mr,
      ws.start,
      async (wt): Promise<ReleaseDocsPrepResult> =>
        keepWork(input, wt, await runSpec(input, spec, wt, ws.start), ws.identity, mr),
      {
        dir: join(input.integrationDir, `docs-prep-${p.repoId}`),
        sweep: {
          root: input.integrationDir,
          tempBranch: integrationBranchName(`docs-prep-${p.runId.slice(0, 8)}-${p.step}`),
        },
      },
    );
  } catch (err) {
    return failed(
      errMsg(err).replace(/^could not make a private worktree/, 'could not create the integration worktree'),
    );
  }
}

/**
 * A long phase (videos render): the lock is held only to fetch and add a detached worktree, and again to keep the work
 * and remove the worktree, so card shifts on the clone are not stalled for the length of the render.
 */
async function runUnlocked(
  input: ReleaseDocsPrepInput,
  spec: DocsPrepStepSpec,
): Promise<ReleaseDocsPrepResult> {
  const { payload: p, repoPath } = input;
  const dir = join(input.integrationDir, `docs-prep-${p.repoId}-${p.step}-${p.phase ?? ''}`);
  const ready = await withMergeRepo(repoPath, async (mr) => {
    const pre = await prelude(input, mr);
    if ('result' in pre) return pre;
    const ws = await workStart(input, mr, pre.tip);
    if ('result' in ws) return ws;
    // the worktree is one of the private repository (an older runner's one in the clone is removed first)
    await git(repoPath, ['worktree', 'remove', '--force', dir]);
    await gitIn(mr, ['worktree', 'remove', '--force', dir]);
    rmSync(dir, { recursive: true, force: true });
    await gitIn(mr, ['worktree', 'prune']);
    mkdirSync(dirname(dir), { recursive: true });
    const add = await gitIn(mr, ['worktree', 'add', '--detach', '--quiet', dir, ws.start], {
      env: { GIT_LFS_SKIP_SMUDGE: '1' },
    });
    if (add.exitCode !== 0)
      return { result: failed(`could not add a worktree: ${(add.stderr || add.stdout).trim()}`) };
    return ws;
  });
  if ('result' in ready) return ready.result;
  let out: DocsPrepStepOutcome;
  try {
    out = await runSpec(input, spec, dir, ready.start);
  } catch (err) {
    out = { ok: false, error: errMsg(err) };
  }
  return withMergeRepo(repoPath, async (mr) => {
    try {
      return await keepWork(input, dir, out, ready.identity, mr);
    } finally {
      await gitIn(mr, ['worktree', 'remove', '--force', dir]);
      rmSync(dir, { recursive: true, force: true });
      await gitIn(mr, ['worktree', 'prune']);
    }
  });
}

// ----------------------------------------------------------------------------------------------------- commit

const treeOf = async (mr: MergeRepo, ref: string): Promise<string | null> => {
  const r = await gitIn(mr, ['rev-parse', '--verify', '--quiet', `${ref}^{tree}`]);
  return r.exitCode === 0 ? r.stdout.trim() : null;
};

/** Whether a release commit (`chore(release): X.Y.Z`) landed in `from..tip`. */
export async function releasedSince(
  repoPath: string,
  from: string,
  tip: string,
  /** Read in the runner's private repository instead of the clone. */
  mr?: MergeRepo,
): Promise<boolean> {
  if (!from || from === tip) return false;
  const args = ['log', '--format=%s', `${from}..${tip}`];
  const r = mr ? await gitIn(mr, args) : await git(repoPath, args);
  return r.exitCode === 0 && r.stdout.split('\n').some((s) => s.trim() !== '' && isReleaseCommit(s));
}

const releasedWhilePreparing = (branch: string): string =>
  `${branch} got a release commit while prep was running: nothing was committed. Run prep again for the next release.`;

async function commitPrepare(
  input: ReleaseDocsPrepInput,
  mr: MergeRepo,
  tip: string,
): Promise<ReleaseDocsPrepResult> {
  const { payload: p, repoPath } = input;
  // The commit the work chain was built on. The release branch may have moved since; the newer commits are carried
  // over below, never reverted.
  const analysed = p.summary?.headSha ?? (await keptRef(repoPath, startRef(p.runId))) ?? tip;
  const work = await keptRef(repoPath, workRef(p.runId));
  // Nothing produced a change: no commit (the repository is left as it is).
  if (!work) return passed({ notices: ['no changes'] });
  // D1: both commits come into the private repository by upload-pack; everything below is read and made there
  for (const [what, sha] of [
    ['the analysed commit', analysed],
    ['the prepared work', work],
  ] as const) {
    const got = await ingest(mr, sha, { what });
    if (!got.ok) return failed(got.reason);
  }
  if ((await treeOf(mr, work)) === (await treeOf(mr, analysed))) return passed({ notices: ['no changes'] });
  // A release shipped since the analysis: the prepared docs belong to it, never carry them over onto the release.
  if (await releasedSince(repoPath, analysed, tip, mr))
    return failed(releasedWhilePreparing(p.releaseBranch));
  let identity: Awaited<ReturnType<typeof requireCommitIdentity>>;
  try {
    identity = await requireCommitIdentity(
      repoPath,
      p.commitAs,
      boundPostAsFor(p.postAs, p.remoteUrlNormalized, input.appProbe),
    );
  } catch (err) {
    return failed(
      err instanceof NoCommitIdentityError ? NO_IDENTITY_WIRE : (identityErrorWire(err) ?? errMsg(err)),
    );
  }
  const kept = await keptRef(repoPath, commitRef(p.runId));
  if (kept && (await ingest(mr, kept, { what: 'the prepared commit' })).ok) {
    const parent = (await gitIn(mr, ['rev-parse', '--verify', '--quiet', `${kept}^`])).stdout.trim();
    if (parent === tip) return passed({ commit: kept, files: await changedFiles(mr, parent, kept) });
  }
  // one rule (sign-off.ts): the setting wins when on; off keeps the request, else the detection of the repository
  const sign = await signOffDecision(signOffFor(p.postAs, p.remoteUrlNormalized), async () =>
    p.signOff === undefined ? detectSignOff(repoPath) : { required: p.signOff, reason: 'requested' },
  );
  const subject = p.message ?? releasePrepCommitSubject(p.releaseBranch);
  // the replay below (cherry-pick) keeps this message, so the sign-off survives a moved release branch
  const message = sign.required ? addSignOff(subject, identity) : `${subject}\n`;
  let sha: string;
  try {
    sha = await commitIn(mr, {
      tree: `${work}^{tree}`,
      parents: [analysed],
      messages: [message],
      env: commitEnv(identity),
      // as before: the squash is a plain commit-tree (unsigned); only the carry-over below signs, as a cherry-pick did
      unsigned: true,
    });
  } catch (err) {
    return failed(`git commit-tree failed: ${errMsg(err)}`);
  }
  if (analysed !== tip) {
    // The release branch moved since the analysis: carry the squash commit over onto the new tip, as a cherry-pick
    // does: a three-way merge of the squash and the tip with the analysed commit as the base.
    const picked = await mergeTrees(mr, tip, sha, { mergeBase: analysed });
    if (picked.kind === 'conflict')
      return failed('the release branch moved and the prepared files conflict: run prep again');
    if (picked.kind === 'error') return failed(picked.message);
    // nothing left to change: the changes are on the tip already
    if (picked.tree === (await treeOf(mr, tip))) return passed({ notices: ['no changes'] });
    const date = (await gitIn(mr, ['log', '-1', '--format=%aI', sha])).stdout.trim();
    try {
      sha = await commitIn(mr, {
        tree: picked.tree,
        parents: [tip],
        messages: [message],
        env: commitEnv(identity),
        ...(date ? { authorDate: date } : {}),
      });
    } catch (err) {
      return failed(errMsg(err));
    }
  }
  await keep(mr, commitRef(p.runId), sha);
  return passed({ commit: sha, files: await changedFiles(mr, `${sha}^`, sha) });
}

async function changedFiles(mr: MergeRepo, from: string, to: string): Promise<string[]> {
  return (await gitIn(mr, ['diff', '--name-only', from, to])).stdout
    .split('\n')
    .filter(Boolean)
    .slice(0, 500);
}

async function commitPush(
  input: ReleaseDocsPrepInput,
  mr: MergeRepo,
  a: { args: string[]; env: Record<string, string> },
): Promise<ReleaseDocsPrepResult> {
  const { payload: p, repoPath } = input;
  const sha = await keptRef(repoPath, commitRef(p.runId));
  if (!sha) return passed({ notices: ['no changes'] });
  // D1: the prepared commit comes into the private repository by upload-pack and is pushed from there
  const got = await ingest(mr, sha, { what: 'the prepared commit' });
  if (!got.ok) return failed(got.reason, { commit: sha });
  // Redelivered, or pushed by an earlier attempt: it is on origin already.
  await fetchOrigin(mr, [p.releaseBranch], a);
  const originSha = await originTipIn(mr, p.releaseBranch, a);
  const onOrigin = originSha ? await isAncestorIn(mr, sha, originSha) : false;
  if (onOrigin) {
    await cleanup(repoPath, p.runId);
    return passed({ commit: sha, pushed: true, alreadyPushed: true });
  }
  const parent = (await gitIn(mr, ['rev-parse', '--verify', '--quiet', `${sha}^`])).stdout.trim();
  const tip = originSha;
  // Never push prepared docs over a release commit that landed after the analysed head.
  if (
    tip &&
    (await releasedSince(repoPath, parent === tip ? (p.summary?.headSha ?? parent) : parent, tip, mr))
  )
    return failed(releasedWhilePreparing(p.releaseBranch), { commit: sha });
  if (parent !== tip)
    return failed(`${p.releaseBranch} moved since the prepared commit was made: run prep again`, {
      commit: sha,
    });
  // the local branch follows only by compare-and-swap (best effort)
  const expectedOld = await revParse(repoPath, `refs/heads/${p.releaseBranch}`);
  const pushed = await pushFastForwardFrom(
    mr,
    sha,
    p.releaseBranch,
    a,
    appOfPlan(p.postAs, p.remoteUrlNormalized),
  );
  if (!pushed.ok)
    return failed(pushed.report ? `${pushed.error}\n${pushed.report}` : pushed.error, { commit: sha });
  await cleanup(repoPath, p.runId);
  if (expectedOld && (await bringBack(mr, sha)).exitCode === 0)
    await casLocalRef(mr, p.releaseBranch, sha, expectedOld, 'release prep');
  return passed({ commit: sha, pushed: true });
}

async function cleanup(repoPath: string, runId: string): Promise<void> {
  for (const r of [workRef(runId), commitRef(runId), startRef(runId)]) {
    await git(repoPath, ['update-ref', '-d', r]);
    await dropTip(repoPath, r);
  }
}

/** gate-fixes-2 Rule C: a kept ref is written and recorded together. */
async function keep(mr: MergeRepo, ref: string, sha: string): Promise<void> {
  const repoPath = mr.clone;
  // the commit may have been made in the private repository: bring the objects over before the ref names it
  const back = await bringBack(mr, sha);
  if (back.exitCode !== 0) throw new Error(`could not keep ${ref}: ${(back.stderr || back.stdout).trim()}`);
  const u = await git(repoPath, ['update-ref', ref, sha]);
  if (u.exitCode !== 0) throw new Error(`could not keep ${ref}: ${(u.stderr || u.stdout).trim()}`);
  await recordTip(repoPath, ref, sha, 'docs-prep');
}

/**
 * gate-fixes-2 Rule C: a kept ref read back must equal what this runner recorded for it (an agent session can write
 * `refs/guildwise`); otherwise the run stops ("run prep again"). Null when it does not exist.
 */
async function keptRef(repoPath: string, ref: string): Promise<string | null> {
  const sha = await revParse(repoPath, ref);
  if (!sha) return null;
  if ((await latestTip(repoPath, ref))?.sha !== sha)
    throw new Error(`${ref} was changed outside the runner since the last prep step: run prep again`);
  return sha;
}
