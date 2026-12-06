import { basename } from 'node:path';
import { isSafeGitRef, type RepoOpenPrPayload, type RepoOpenPrResult } from '@aom/shared';
import type { PrCreator } from './gh.ts';
import { git, hasRemote, OriginReadError, type OriginRefs, originRefs, revParse } from './git.ts';
import {
  fetchOrigin,
  gitIn,
  hasCommitIn,
  ingest,
  type MergeRepo,
  originRefsIn,
  originTipInOrWhy,
  originTipStrictIn,
  pushFrom,
  withMergeRepo,
} from './merge-repo.ts';
import { ruleA } from './pushable-tips.ts';
import type { GitAuth } from './worktrees.ts';

export interface ReleasePrInput {
  payload: RepoOpenPrPayload;
  /** Local clone of the repository. */
  repoPath: string;
  pr: PrCreator;
  auth?: GitAuth;
}

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export interface ResolvedReleaseBase {
  ok: true;
  base: string;
  /** Git auth arguments and environment for the forge of origin. */
  a: { args: string[]; env: Record<string, string> };
  /** origin's tip of the base (ls-remote); null when not read (base given, nothing else asked) or origin lacks it */
  baseTip: string | null;
  /** origin's tips of the branches asked (empty when no read was made) */
  tips: Map<string, string | null>;
}

/**
 * The main branch of a repository, resolved as the release PR does: the configured one, else origin's default branch
 * read from origin itself (`ls-remote --symref`). Never from the shared clone's `origin/HEAD` and never writes a ref of
 * the clone. Shared by the release PR, the release facts read and the publish.
 *
 * With `p.base` set and nothing in `also`, no network call is made and `tips` is empty. Otherwise ONE `ls-remote
 * --symref origin HEAD refs/heads/<base?> refs/heads/<also...>` (in `opts.mr` when given) also answers origin's tip of
 * the base (`baseTip`) and of each `also` branch (`tips`). When origin cannot be asked it fails, with no fallback.
 */
export async function resolveReleaseBase(
  repoPath: string,
  p: { base?: string | undefined; forge?: RepoOpenPrPayload['forge'] },
  auth: GitAuth | undefined,
  what: string,
  opts: { mr?: MergeRepo; also?: string[] } = {},
): Promise<ResolvedReleaseBase | { ok: false; error: string }> {
  const remote = await hasRemote(repoPath);
  if (!remote) return { ok: false, error: `${what}: the repository has no origin remote` };
  const url = (await git(repoPath, ['remote', 'get-url', 'origin'])).stdout.trim();
  const a = auth && url ? await auth(url, p.forge) : { args: [], env: {} };
  const also = opts.also ?? [];
  if (p.base && also.length === 0) return { ok: true, base: p.base, a, baseTip: null, tips: new Map() };
  const repo = basename(repoPath);
  const asked = [...(p.base ? [p.base] : []), ...also.filter((b) => b !== p.base)];
  let refs: OriginRefs;
  try {
    refs = opts.mr ? await originRefsIn(opts.mr, asked, a) : await originRefs(repoPath, asked, a);
  } catch (err) {
    const reason = err instanceof OriginReadError ? err.reason : errMsg(err).slice(0, 300);
    return {
      ok: false,
      error: p.base
        ? `${what}: origin of ${repo} could not be asked for ${asked.map((b) => `refs/heads/${b}`).join(', ')} (${reason})`
        : `${what}: origin of ${repo} could not be asked for its default branch (${reason}). Set the main branch in the project settings.`,
    };
  }
  const base = p.base ?? refs.head?.branch;
  if (!base)
    return {
      ok: false,
      error: `${what}: origin of ${repo} names no default branch. Set the main branch in the project settings.`,
    };
  const baseTip = p.base ? (refs.tips.get(p.base) ?? null) : (refs.head?.sha ?? null);
  return { ok: true, base, a, baseTip, tips: refs.tips };
}

/**
 * `repo.open_pr`: a pull request from the repository's working branch (the head) to its main branch (the base; absent:
 * the repository's default branch). Pushes the working branch first when origin does not have it. Answers
 * `nothingToDo` when the working branch is the main branch or has nothing the main branch lacks; a pull request that
 * already exists is reported with its address rather than as a failure. Never throws for expected failures.
 */
export async function openReleasePr(input: ReleasePrInput): Promise<RepoOpenPrResult> {
  const { payload: p, repoPath } = input;
  const head = p.head;
  if (!isSafeGitRef(head)) return { ok: false, error: `refusing unsafe branch name ${JSON.stringify(head)}` };
  if (p.base !== undefined && !isSafeGitRef(p.base))
    return { ok: false, error: `refusing unsafe branch name ${JSON.stringify(p.base)}` };
  const resolved = await resolveReleaseBase(repoPath, p, input.auth, 'cannot open a pull request');
  if (!resolved.ok) return { ok: false, error: resolved.error };
  const { base, a } = resolved;
  if (base === head)
    return {
      ok: true,
      base,
      nothingToDo: true,
      notice: `The working branch and the main branch are both ${base}: there is nothing to open a pull request between.`,
    };

  type Decided = { result: RepoOpenPrResult } | { ahead: string };
  const stop = (error: string): Decided => ({ result: { ok: false, base, error } });
  // D1: the ahead-count runs in the runner's private repository, on origin's tips (ls-remote) fetched into it; the
  // shared clone's refs and objects are never read for it (only its local head, gated by Rule A, below)
  const decide = (): Promise<Decided> =>
    withMergeRepo(repoPath, async (mr): Promise<Decided> => {
      // gate-fixes-2 Rule B: origin's tip of the head branch from ls-remote, never `refs/remotes/origin/<head>`
      let remoteHead: string | null;
      try {
        remoteHead = await originTipStrictIn(mr, head, a);
      } catch (err) {
        return stop(`origin could not be asked about '${head}': ${errMsg(err).slice(0, 300)}`);
      }
      // the head is fetched only when origin has it (a missing one would fail the whole fetch)
      const fetched = await fetchOrigin(mr, remoteHead ? [base, head] : [base], a);
      const b = await originTipInOrWhy(mr, base, a, fetched);
      if ('missing' in b) return stop(`the main branch '${base}' does not exist in this repository`);
      if ('error' in b) return stop(b.error);
      if (remoteHead && !(await hasCommitIn(mr, remoteHead)))
        return stop(`origin's '${head}' could not be fetched into the runner's merge repository`);
      const localHead = remoteHead ? null : await revParse(repoPath, `refs/heads/${head}`);
      if (!remoteHead && !localHead)
        return stop(
          `the working branch '${head}' does not exist yet. It is created from '${base}' when the first card starts.`,
        );
      if (!remoteHead && localHead) {
        // Rule A: only a tip the runner made or recorded (or the user's own idle commit) goes out, by sha
        const decision = await ruleA(repoPath, head, localHead, null);
        if (!decision.push)
          return stop(
            `NOT PUSHED: ${'notPushed' in decision ? decision.notPushed : head}. If that commit is yours, push it yourself`,
          );
        // the head goes out from the runner's private repository: it comes in by upload-pack (re-hashed) first
        const got = await ingest(mr, localHead, { what: head });
        const push = got.ok
          ? await pushFrom(mr, localHead, `refs/heads/${head}`, { auth: async () => a })
          : {
              stdout: '',
              stderr: `${head} could not be read into the runner's private repository: ${got.reason}`,
              exitCode: 1,
            };
        if (push.exitCode !== 0)
          return stop(
            `could not push '${head}' to origin: ${(push.stderr || push.stdout).trim().slice(0, 300)}`,
          );
      }
      // a commit in the private repository: fetched from origin, or ingested by sha above
      const headSha = (remoteHead ?? localHead) as string;
      const r = await gitIn(mr, ['rev-list', '--count', `${b.sha}..${headSha}`]);
      if (r.exitCode !== 0)
        return stop(
          `could not compare '${head}' with '${base}': ${(r.stderr || r.stdout).trim().slice(0, 300)}`,
        );
      return { ahead: r.stdout.trim() };
    });
  let decided: Decided;
  try {
    decided = await decide();
  } catch (err) {
    // the private repository could not be opened (MergeRepoError): fail closed, never read the shared clone instead
    return { ok: false, base, error: errMsg(err).slice(0, 300) };
  }
  if ('result' in decided) return decided.result;
  const { ahead } = decided;
  if (ahead === '0')
    return {
      ok: true,
      base,
      nothingToDo: true,
      notice: `The working branch ${head} has nothing the main branch ${base} does not have yet.`,
    };

  try {
    const r = await input.pr.create({
      cwd: repoPath,
      base,
      branch: head,
      title: p.title,
      body: p.body,
      forge: p.forge ?? null,
    });
    if ('unavailable' in r)
      return {
        ok: true,
        base,
        notice: `${r.unavailable}: ${head} is pushed, open the pull request from ${head} to ${base} by hand`,
      };
    return { ok: true, base, ...(r.url ? { url: r.url } : {}) };
  } catch (err) {
    const msg = errMsg(err);
    const existing = /already exists/i.test(msg) ? /https?:\/\/\S+/.exec(msg)?.[0] : undefined;
    if (existing) return { ok: true, base, url: existing, notice: 'A pull request for this already exists' };
    return { ok: false, base, error: msg };
  }
}
