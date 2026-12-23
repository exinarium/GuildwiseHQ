import { readdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import type {
  PostAsPlan,
  PrReviewCancelPayload,
  PrReviewCancelResult,
  PrReviewNoticePayload,
  PrReviewNoticeResult,
  PrReviewPostPayload,
  PrReviewPostResult,
  PrReviewRunPayload,
  PrReviewRunResult,
} from '@aom/shared';
import type { SandboxState } from '../adapters/claude-policy.ts';
import type { RuntimeAdapter } from '../adapters/types.ts';
import { ForgeUnavailableError } from '../forge/http.ts';
import { forgeForUrl } from '../forge/index.ts';
import type { AppActor, ForgeEnv } from '../forge/types.ts';
import { AppIdentityError, inContext } from '../git/identity.ts';
import type { GitAuth } from '../git/worktrees.ts';
import type { RunnerPaths } from '../paths.ts';
import { wipeAgent } from '../sandbox/sandbox.ts';
import { type BenchmarkKeep, liveBenchmarkLeases } from './benchmark-lease.ts';
import { postPrNotice } from './notice.ts';
import { postPrReview } from './post.ts';
import { resolveRangeHeads, resolveReplayBase } from './replay-base.ts';
import { GitHubReviewPoster } from './review-poster.ts';
import { disposeReviewerRun, prepareReviewerRun } from './reviewer-sandbox.ts';
import type { ReviewerTokenStore } from './reviewer-tokens.ts';
import { type FetchedIntent, type ReviewerRenderers, runPrReview } from './run.ts';

export interface PrReviewCommandsEnv {
  paths: RunnerPaths;
  adapters: Map<string, RuntimeAdapter>;
  tokens: ReviewerTokenStore;
  /**
   * The git host credentials. null: this run has no git host (the review benchmark): heads come from replay commits and
   * the description from the payload; nothing is read from a host.
   */
  forgeEnv: ForgeEnv | null;
  /** The owner's clone of a repository by normalized remote url. */
  findRepo: (remoteUrlNormalized: string) => Promise<{ localPath: string; remoteUrl: string } | undefined>;
  /** The clone's own git login (never given to the reviewer). */
  gitAuth: GitAuth;
  /** The OS-sandbox state of the adapter that runs the model. */
  sandboxState: (adapter: RuntimeAdapter) => SandboxState;
  fetch: typeof fetch;
  log: (line: string) => void;
  /** Measurement only: a pinned earlier reviewer prompt. Production leaves it unset. */
  renderers?: ReviewerRenderers;
  /**
   * The credentials of one payload's "post as" plan: without a plan (or for a repository not on an app) exactly
   * `forgeEnv`/`gitAuth`; a repository on an app fetches, reads heads and posts reviews with its installation token.
   */
  scope?: (plan: PostAsPlan | undefined) => {
    forgeEnv: ForgeEnv;
    auth: GitAuth;
    actorFor(url: string): AppActor | null;
  };
}

/** The pull request description and closing issue, read from the git host with the run's forge env. */
export function forgeIntent(
  forgeEnv: ForgeEnv,
  findRepo: PrReviewCommandsEnv['findRepo'],
): (p: PrReviewRunPayload) => Promise<FetchedIntent> {
  return async (p) => {
    const repo = await findRepo(p.remoteUrlNormalized);
    const hit = repo ? forgeForUrl(forgeEnv, repo.remoteUrl) : undefined;
    if (!hit?.forge.changeIntent) return { prBody: { state: 'unavailable' }, issue: null };
    const got = await hit.forge.changeIntent(hit.repo, String(p.prNumber));
    return {
      prBody: got.body.trim() ? { state: 'present', text: got.body } : { state: 'empty' },
      issue: got.issue,
    };
  };
}

/** How long a cancel for a run that has not arrived yet is remembered. */
const CANCEL_MEMORY_MS = 15 * 60_000;

/**
 * `pr_review.run` and `pr_review.post` on this workstation. Each is answered once per run id while it is live: a command
 * the server sent again after a reconnect awaits the same promise (so one run never starts two model sessions and one
 * run never posts twice).
 */
export class PrReviewCommands {
  private readonly runs = new Map<string, Promise<PrReviewRunResult>>();
  private readonly posts = new Map<string, Promise<PrReviewPostResult>>();
  private readonly aborts = new Map<string, AbortController>();
  /** Run ids cancelled before their run command arrived (run id -> when), kept for CANCEL_MEMORY_MS. */
  private readonly cancelled = new Map<string, number>();
  private readonly notices = new Map<string, Promise<PrReviewNoticeResult>>();

  constructor(private readonly env: PrReviewCommandsEnv) {}

  /** Run ids with a live `pr_review.run`: the startup sweep keeps their folders. */
  liveRunIds(): string[] {
    return [...this.runs.keys()];
  }

  run(payload: PrReviewRunPayload): Promise<PrReviewRunResult> {
    const live = this.runs.get(payload.runId);
    if (live) return live;
    if (this.wasCancelled(payload.runId))
      return Promise.resolve({
        outcome: 'failed',
        durationMs: 0,
        code: 'cancelled',
        error: 'the review was stopped before it started',
        retryable: false,
      });
    const abort = new AbortController();
    this.aborts.set(payload.runId, abort);
    const p = this.start(payload, abort.signal).finally(() => {
      this.runs.delete(payload.runId);
      this.aborts.delete(payload.runId);
    });
    this.runs.set(payload.runId, p);
    return p;
  }

  /**
   * `pr_review.cancel`: stops a live run (it answers `failed`/`cancelled`). A run that is not here yet is remembered, so
   * its command, arriving later, answers `cancelled` at once without a checkout or a session.
   */
  cancel(payload: PrReviewCancelPayload): PrReviewCancelResult {
    const abort = this.aborts.get(payload.runId);
    if (abort) {
      abort.abort();
      return { found: true };
    }
    const now = Date.now();
    for (const [id, at] of this.cancelled) if (now - at > CANCEL_MEMORY_MS) this.cancelled.delete(id);
    this.cancelled.set(payload.runId, now);
    return { found: false };
  }

  private wasCancelled(runId: string): boolean {
    const at = this.cancelled.get(runId);
    if (at === undefined) return false;
    if (Date.now() - at > CANCEL_MEMORY_MS) {
      this.cancelled.delete(runId);
      return false;
    }
    return true;
  }

  post(payload: PrReviewPostPayload): Promise<PrReviewPostResult> {
    const live = this.posts.get(payload.runId);
    if (live) return live;
    const actor = this.env.scope?.(payload.postAs).actorFor(payload.spec.remoteUrlNormalized) ?? null;
    const p = postPrReview(
      { poster: new GitHubReviewPoster({ fetch: this.env.fetch, tokens: this.env.tokens, actor }) },
      payload,
    ).finally(() => this.posts.delete(payload.runId));
    this.posts.set(payload.runId, p);
    return p;
  }

  /** `pr_review.notice`: one answer per notice id while it is live (a resent command never posts twice). */
  notice(payload: PrReviewNoticePayload): Promise<PrReviewNoticeResult> {
    const live = this.notices.get(payload.noticeId);
    if (live) return live;
    // With an app selected the notice is posted with its token only (a failing app never falls back to the reviewer token).
    const actor = withOperation(
      this.env.scope?.(payload.postAs).actorFor(payload.remoteUrlNormalized) ?? null,
      'PR comment',
    );
    const p = postPrNotice(
      { poster: new GitHubReviewPoster({ fetch: this.env.fetch, tokens: this.env.tokens, actor }) },
      payload,
    ).finally(() => this.notices.delete(payload.noticeId));
    this.notices.set(payload.noticeId, p);
    return p;
  }

  private async start(payload: PrReviewRunPayload, signal: AbortSignal): Promise<PrReviewRunResult> {
    const scope = this.env.scope?.(payload.postAs);
    const e = scope ? { ...this.env, forgeEnv: scope.forgeEnv, gitAuth: scope.auth } : this.env;
    // A repository on an app posts with the installation token, so no saved reviewer token is needed.
    const onApp = !!scope?.actorFor(payload.remoteUrlNormalized);
    const adapter = e.adapters.get(payload.runtime);
    if (!adapter)
      return {
        outcome: 'failed',
        durationMs: 0,
        code: 'runtime_unavailable',
        error: `${payload.runtime} is not set up on this workstation`,
        retryable: true,
      };
    return runPrReview(
      {
        ...(e.renderers ? { renderers: e.renderers } : {}),
        adapter,
        paths: e.paths,
        log: e.log,
        signal,
        heads: async (p) => {
          const repo = await e.findRepo(p.remoteUrlNormalized);
          if (!repo) throw new Error('this workstation has no clone of the repository');
          this.clones.set(p.remoteUrlNormalized, repo.localPath);
          if (p.replay) {
            // an already merged pull request: the head is pinned and the base comes from the merge commit
            return resolveReplayBase({
              repoPath: repo.localPath,
              baseRef: p.baseRef,
              prNumber: p.prNumber,
              headSha: p.replay.headSha,
              mergeCommitSha: p.replay.mergeCommitSha,
              auth: e.gitAuth,
            });
          }
          if (p.range) {
            // a merged or requested commit range on a branch: read from git, not from a pull request
            return resolveRangeHeads({
              repoPath: repo.localPath,
              branch: p.range.branch,
              baseSha: p.range.baseSha,
              headSha: p.range.headSha,
              auth: e.gitAuth,
            });
          }
          if (!e.forgeEnv) throw new Error('this run has no git host: only a replay can be reviewed');
          const hit = forgeForUrl(e.forgeEnv, repo.remoteUrl);
          if (!hit?.forge.changeHeads) throw new Error('this git host cannot be reviewed yet');
          try {
            return await hit.forge.changeHeads(hit.repo, String(p.prNumber));
          } catch (err) {
            if (err instanceof ForgeUnavailableError)
              throw new Error(`not signed in to the git host: ${err.message}`);
            throw err;
          }
        },
        // same scope and credentials as `heads`; a run with no git host reads the description from the payload only
        ...(e.forgeEnv ? { intent: forgeIntent(e.forgeEnv, e.findRepo) } : {}),
        prepare: (spec, ctx) =>
          prepareReviewerRun(
            {
              paths: e.paths,
              tokens: e.tokens,
              findRepo: (n) => this.cloneOf(n),
              sandboxState: e.sandboxState(adapter),
              configDir: ctx.configDir,
              agentId: ctx.agentId,
              auth: e.gitAuth,
            },
            spec,
            { requireToken: !payload.offline && !onApp },
          ),
        dispose: disposeReviewerRun,
        // a follow-up reads the replies on its earlier findings (with the same identity that posted them)
        ...(payload.previous && !payload.offline
          ? {
              thread: async (p: PrReviewRunPayload) => {
                const ids = new Set(p.previous?.findings.flatMap((f) => (f.commentId ? [f.commentId] : [])));
                if (ids.size === 0) return [];
                const actor = scope?.actorFor(p.remoteUrlNormalized) ?? null;
                const poster = new GitHubReviewPoster({ fetch: e.fetch, tokens: e.tokens, actor });
                const list = await poster.listReviewComments({
                  remoteUrlNormalized: p.remoteUrlNormalized,
                  prNumber: p.prNumber,
                });
                return list
                  .filter((c) => c.in_reply_to_id !== null && ids.has(c.in_reply_to_id))
                  .slice(0, 50)
                  .map((c) => ({ inReplyTo: c.in_reply_to_id as number, author: c.user, body: c.body }));
              },
            }
          : {}),
      },
      payload,
    );
  }

  /** `prepareReviewerRun` asks for the clone synchronously: `heads` found it just before. */
  private readonly clones = new Map<string, string>();
  private cloneOf(normalized: string): string | undefined {
    return this.clones.get(normalized);
  }
}

/**
 * Removes `agents/pr-review-<runId>` folders no live run and no live review benchmark lease owns (a crash left them).
 * Returns how many it removed.
 */
export async function sweepPrReviewAgents(
  paths: RunnerPaths,
  liveRunIds: Iterable<string> = [],
  leases: () => Pick<BenchmarkKeep, 'runIds'> = () => liveBenchmarkLeases(paths),
): Promise<number> {
  const root = dirname(paths.agentDir('pr-review-x'));
  // list FIRST, read the leases AFTER: a benchmark names a run in its lease before its agent folder exists
  const names = await readdir(root).catch(() => [] as string[]);
  const keep = new Set([...liveRunIds, ...leases().runIds].map((id) => `pr-review-${id}`));
  let removed = 0;
  for (const name of names) {
    if (!name.startsWith('pr-review-') || keep.has(name)) continue;
    await wipeAgent(paths, name).catch(() => undefined);
    removed++;
  }
  return removed;
}

/** The same actor, whose failures name the operation and the repository. */
function withOperation(actor: AppActor | null, operation: string): AppActor | null {
  if (!actor) return null;
  return {
    ...actor,
    token: async () => {
      try {
        return await actor.token();
      } catch (err) {
        if (err instanceof AppIdentityError) throw inContext(err, { operation, repo: actor.repoName });
        throw err;
      }
    },
  };
}
