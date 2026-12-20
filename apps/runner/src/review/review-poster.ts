import { fixedCommentBody, parseRemote, type ReviewerRunSpec, type ReviewFinding } from '@aom/shared';
import type { AppActor } from '../forge/types.ts';
import { AppIdentityError, appIdentityWire } from '../git/identity.ts';
import { redactSecrets } from '../secrets/redact.ts';
import type { ReviewerTokenStore } from './reviewer-tokens.ts';

/** Why a review could not be posted. `message` never holds the token. */
export class ReviewPostError extends Error {
  constructor(
    readonly code: 'reviewer_token_missing' | 'unsupported_host' | 'rejected' | 'unreachable',
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

/** What posting needs of a pull request. `headSha` absent: the review goes on the head as the host sees it. */
export type PostTarget = Pick<ReviewerRunSpec, 'remoteUrlNormalized' | 'prNumber'> & { headSha?: string };

export interface ReviewPoster {
  post(
    run: { spec: PostTarget },
    findings: ReviewFinding[],
    summary: string,
    opts?: PostOptions,
  ): Promise<{ reviewId: string; url: string }>;
}

/** The REST base of a GitHub host: api.github.com, or `<host>/api/v3` for GitHub Enterprise Server. */
export function githubApiBase(host: string): string {
  return host === 'github.com' ? 'https://api.github.com' : `https://${host}/api/v3`;
}

const findingText = (f: ReviewFinding): string => `**${f.title}**\n\n${f.body}`;

const whereOf = (f: ReviewFinding): string => (f.path ? `\`${f.path}${f.line ? `:${f.line}` : ''}\`: ` : '');

/** The only review event this product ever sends: a review can never approve, request changes or block a merge. */
export type ReviewEvent = 'COMMENT';
const COMMENT: ReviewEvent = 'COMMENT';

export interface ReviewRequest {
  commit_id?: string;
  event: ReviewEvent;
  body: string;
  comments: Array<{ path: string; line: number; side: 'LEFT' | 'RIGHT'; body: string }>;
}

export interface PostOptions {
  /** The summary already lists every finding (the rendered review summary): loose findings are not appended again. */
  summaryListsFindings?: boolean;
}

/**
 * The review request for a set of findings. `inBody`: the fallback after a 422, every finding in the body and no inline
 * comment. There is no parameter for the event: it is always COMMENT.
 */
export function buildReviewRequest(
  headSha: string | undefined,
  findings: ReviewFinding[],
  summary: string,
  opts: PostOptions & { inBody?: boolean } = {},
): ReviewRequest {
  const inline = opts.inBody ? [] : findings.filter((f) => f.path && f.line);
  const inBody = opts.inBody
    ? opts.summaryListsFindings
      ? findings.filter((f) => f.path && f.line)
      : findings
    : opts.summaryListsFindings
      ? []
      : findings.filter((f) => !(f.path && f.line));
  return {
    ...(headSha ? { commit_id: headSha } : {}),
    event: COMMENT,
    body: inBody.length
      ? [summary, ...inBody.map((f) => `- ${whereOf(f)}${findingText(f)}`)].filter(Boolean).join('\n\n')
      : summary,
    comments: inline.map((f) => ({
      path: f.path as string,
      line: f.line as number,
      side: f.side ?? 'RIGHT',
      body: findingText(f),
    })),
  };
}

/** Every text that goes to the host passes through here: secrets never leave in a posted body. */
const outText = (text: string): string => redactSecrets(text);

/** Hosts paths this poster may never write to: a status or a check run could block a merge. */
const BLOCKING_PATH = /\/(statuses|check-runs)(\/|$|\?)|\/commits\/[^/]+\/status(\/|$|\?)/;

const MAX_PAGES = 10;

export interface ReviewComment {
  id: number;
  body: string;
  in_reply_to_id: number | null;
  user: string | null;
  html_url: string;
}

/**
 * Posts findings as ONE pull request review with the event fixed to COMMENT, so a review can never approve, request
 * changes or merge. The runner posts, never the agent: the token comes from the reviewer store at post time and goes
 * into one HTTPS header. There is no fallback to `gh`, to the owner's git login or to any environment variable.
 */
export class GitHubReviewPoster implements ReviewPoster {
  constructor(
    private readonly env: {
      fetch: typeof fetch;
      tokens: ReviewerTokenStore;
      /** The repository posts as this app: its installation token is used instead of the saved reviewer token. */
      actor?: AppActor | null;
    },
  ) {}

  /**
   * The token for one request: the app's current installation token when the repository posts as an app (a failing
   * app never falls back to the reviewer token), else the saved reviewer token.
   */
  private async tokenFor(spec: Pick<PostTarget, 'remoteUrlNormalized'>): Promise<string> {
    const actor = this.env.actor;
    if (actor) {
      try {
        return await actor.token();
      } catch (err) {
        if (err instanceof AppIdentityError)
          throw new ReviewPostError('reviewer_token_missing', appIdentityWire(err));
        throw err;
      }
    }
    const token = this.env.tokens.get(spec.remoteUrlNormalized)?.token;
    if (!token)
      throw new ReviewPostError('reviewer_token_missing', 'no reviewer token is saved for this repository');
    return token;
  }

  /** The REST path of the repository, after the token is resolved (no request is made without a token). */
  private async repo(
    spec: Pick<PostTarget, 'remoteUrlNormalized'>,
  ): Promise<{ token: string; base: string; api: string }> {
    const token = await this.tokenFor(spec);
    const remote = parseRemote(spec.remoteUrlNormalized);
    if (!remote || remote.kind !== 'github')
      throw new ReviewPostError('unsupported_host', 'reviews can only be posted to GitHub');
    const api = githubApiBase(remote.host);
    return {
      token,
      api,
      base: `${api}/repos/${remote.namespace.join('/')}/${remote.name.replace(/\.git$/i, '')}`,
    };
  }

  private readonly logins = new Map<string, Promise<string | null>>();

  /**
   * The login this poster posts as, or null when it cannot be told: the app's bot login when the repository posts as
   * an app, else the reviewer token's user (`GET /user`). Asked once per repository and kept for this poster.
   */
  async ownLogin(spec: Pick<PostTarget, 'remoteUrlNormalized'>): Promise<string | null> {
    const bot = this.env.actor?.app.botLogin;
    if (bot) return bot;
    const key = spec.remoteUrlNormalized;
    let hit = this.logins.get(key);
    if (!hit) {
      hit = (async () => {
        try {
          const { token, api } = await this.repo(spec);
          const res = await this.request(`${api}/user`, token, 'GET');
          if (!res.ok) return null;
          const me = (await res.json().catch(() => ({}))) as { login?: unknown };
          return typeof me.login === 'string' && me.login ? me.login : null;
        } catch {
          return null;
        }
      })();
      this.logins.set(key, hit);
    }
    return hit;
  }

  /**
   * Whether an item found by its marker was written by this poster. A marker alone proves nothing: anyone who can
   * comment can copy it (the head marker is predictable from the head SHA). When this poster's login is known the
   * author must be it; when it is not known the hit counts only if `ownOnly` is not asked.
   */
  private async isOwn(
    spec: Pick<PostTarget, 'remoteUrlNormalized'>,
    author: string | null,
    ownOnly: boolean,
  ): Promise<boolean> {
    const me = await this.ownLogin(spec);
    if (me === null) return !ownOnly;
    return author !== null && author.toLowerCase() === me.toLowerCase();
  }

  /** The first item holding `marker` that this poster wrote (see `isOwn`). The login is asked only on a hit. */
  private async firstOwn(
    spec: Pick<PostTarget, 'remoteUrlNormalized'>,
    list: Array<{ body?: string | null; html_url?: string; user?: { login?: string } | null }>,
    marker: string,
    ownOnly: boolean,
  ): Promise<string | null> {
    for (const r of list) {
      if (typeof r.body !== 'string' || !r.body.includes(marker)) continue;
      if (await this.isOwn(spec, r.user?.login ?? null, ownOnly)) return r.html_url ?? '';
    }
    return null;
  }

  async post(run: { spec: PostTarget }, findings: ReviewFinding[], summary: string, opts: PostOptions = {}) {
    const { spec } = run;
    const { token, base } = await this.repo(spec);
    const url = `${base}/pulls/${spec.prNumber}/reviews`;
    const withLines = buildReviewRequest(spec.headSha, findings, summary, opts);
    let res = await this.send(url, token, withLines);
    if (res.status === 422 && withLines.comments.length > 0) {
      // a line outside the diff makes the host refuse the whole review: post the same findings in the body, once
      res = await this.send(
        url,
        token,
        buildReviewRequest(spec.headSha, findings, summary, { ...opts, inBody: true }),
      );
    }
    await this.check(res);
    const out = (await res.json().catch(() => ({}))) as { id?: number | string; html_url?: string };
    return { reviewId: String(out.id ?? ''), url: out.html_url ?? '' };
  }

  /**
   * The `html_url` of the first review on the pull request whose body holds `marker`, or null. Lets a repeated post
   * command see that its review already exists. Same token, headers and redaction as `post`. Reads every page. Only a
   * review this poster wrote counts (`ownOnly`: also refused when the poster's login cannot be told).
   */
  async findByMarker(
    spec: PostTarget,
    marker: string,
    opts: { ownOnly?: boolean } = {},
  ): Promise<string | null> {
    const { token, base } = await this.repo(spec);
    const list = await this.getPaged<{
      body?: string | null;
      html_url?: string;
      user?: { login?: string } | null;
    }>(`${base}/pulls/${spec.prNumber}/reviews?per_page=100`, token);
    return this.firstOwn(spec, list, marker, opts.ownOnly === true);
  }

  /** Every review comment on the pull request (inline findings and the replies to them). */
  async listReviewComments(spec: PostTarget): Promise<ReviewComment[]> {
    const { token, base } = await this.repo(spec);
    const list = await this.getPaged<{
      id?: number;
      body?: string | null;
      in_reply_to_id?: number | null;
      user?: { login?: string } | null;
      html_url?: string;
    }>(`${base}/pulls/${spec.prNumber}/comments?per_page=100`, token);
    return list.flatMap((c) =>
      typeof c.id === 'number'
        ? [
            {
              id: c.id,
              body: typeof c.body === 'string' ? c.body : '',
              in_reply_to_id: c.in_reply_to_id ?? null,
              user: c.user?.login ?? null,
              html_url: c.html_url ?? '',
            },
          ]
        : [],
    );
  }

  /**
   * Marks an earlier inline finding fixed by editing the reviewer's own comment: the title struck through and a
   * "Fixed in <sha>" line on top. Returns false when it was already marked (nothing is written).
   */
  async markFixed(spec: PostTarget, commentId: number, sha: string, note: string): Promise<boolean> {
    const { token, base } = await this.repo(spec);
    const url = `${base}/pulls/comments/${commentId}`;
    const res = await this.request(url, token, 'GET');
    await this.check(res);
    const current = (await res.json().catch(() => ({}))) as { body?: string | null };
    const body = typeof current.body === 'string' ? current.body : '';
    const next = fixedCommentBody(body, sha, note);
    if (next === body) return false;
    await this.check(await this.request(url, token, 'PATCH', { body: next }));
    return true;
  }

  /** Posts the review of a commit range without a pull request as one comment on `sha`. Never edited afterwards. */
  async postCommitComment(
    spec: Pick<PostTarget, 'remoteUrlNormalized'>,
    sha: string,
    body: string,
  ): Promise<{ url: string }> {
    const { token, base } = await this.repo(spec);
    const res = await this.request(`${base}/commits/${sha}/comments`, token, 'POST', { body });
    await this.check(res);
    const out = (await res.json().catch(() => ({}))) as { html_url?: string };
    return { url: out.html_url ?? '' };
  }

  /** The `html_url` of this poster's comment on commit `sha` whose body holds `marker`, or null (as `findByMarker`). */
  async findCommitCommentByMarker(
    spec: Pick<PostTarget, 'remoteUrlNormalized'>,
    sha: string,
    marker: string,
    opts: { ownOnly?: boolean } = {},
  ): Promise<string | null> {
    const { token, base } = await this.repo(spec);
    const list = await this.getPaged<{
      body?: string | null;
      html_url?: string;
      user?: { login?: string } | null;
    }>(`${base}/commits/${sha}/comments?per_page=100`, token);
    return this.firstOwn(spec, list, marker, opts.ownOnly === true);
  }

  private async getPaged<T>(first: string, token: string): Promise<T[]> {
    const out: T[] = [];
    let url: string | null = first;
    for (let page = 0; url && page < MAX_PAGES; page++) {
      const res = await this.request(url, token, 'GET');
      await this.check(res);
      const list = (await res.json().catch(() => [])) as unknown;
      if (Array.isArray(list)) out.push(...(list as T[]));
      url = nextLink(res.headers?.get?.('link') ?? null);
    }
    return out;
  }

  private async check(res: Response): Promise<void> {
    if (res.ok) return;
    const text = redactSecrets((await res.text().catch(() => '')).slice(0, 300));
    throw new ReviewPostError(
      'rejected',
      `the host answered ${res.status}${text ? `: ${text}` : ''}`,
      res.status,
    );
  }

  private async send(url: string, token: string, body: ReviewRequest): Promise<Response> {
    return this.request(url, token, 'POST', { ...body });
  }

  /**
   * The one place a request leaves. Refuses, before anything is sent, a review whose event is not COMMENT and any
   * write to a commit status or a check run. Every text field of the body is redacted.
   */
  private async request(
    url: string,
    token: string,
    method: 'GET' | 'POST' | 'PATCH',
    body?: { body?: string; event?: string; comments?: Array<{ body: string }> } & Record<string, unknown>,
  ): Promise<Response> {
    if (BLOCKING_PATH.test(url))
      throw new ReviewPostError('rejected', 'the reviewer never sets a commit status or a check run');
    if (/\/reviews(\?|$)/.test(url) && method !== 'GET' && body?.event !== COMMENT)
      throw new ReviewPostError('rejected', 'only comment reviews are posted');
    const safe = body
      ? {
          ...body,
          ...(typeof body.body === 'string' ? { body: outText(body.body) } : {}),
          ...(Array.isArray(body.comments)
            ? { comments: body.comments.map((c) => ({ ...c, body: outText(c.body) })) }
            : {}),
        }
      : undefined;
    try {
      return await this.env.fetch(url, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          ...(safe ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(safe ? { body: JSON.stringify(safe) } : {}),
      });
    } catch (err) {
      throw new ReviewPostError(
        'unreachable',
        redactSecrets(err instanceof Error ? err.message : String(err)),
      );
    }
  }
}

/** The `rel="next"` URL of a GitHub `Link` header, or null. */
export function nextLink(link: string | null): string | null {
  if (!link) return null;
  for (const part of link.split(',')) {
    const m = /<([^>]+)>\s*;\s*rel="next"/.exec(part);
    if (m) return m[1] as string;
  }
  return null;
}
