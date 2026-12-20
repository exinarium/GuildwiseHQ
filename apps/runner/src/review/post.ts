import {
  findingIdOfComment,
  type PrReviewPostPayload,
  type PrReviewPostResult,
  prReviewMarker,
} from '@aom/shared';
import { type GitHubReviewPoster, ReviewPostError } from './review-poster.ts';

export interface PrReviewPostDeps {
  poster: Pick<GitHubReviewPoster, 'post' | 'findByMarker'> &
    Partial<
      Pick<
        GitHubReviewPoster,
        'listReviewComments' | 'markFixed' | 'postCommitComment' | 'findCommitCommentByMarker' | 'ownLogin'
      >
    >;
  log?: { warn: (obj: Record<string, unknown>, msg: string) => void };
}

const short = (s: string): string => s.slice(0, 400);

/**
 * Posts the findings of one completed round as ONE comment-only review. Only called for a round the server marked
 * completed. A repeated command (a resend after a reconnect) finds its own review by the round marker, and a review of
 * the same head by the head marker, and answers with it instead of posting again. A commit range without a pull request
 * is posted as one commit comment instead. Earlier findings the round found fixed are then marked on their inline
 * comments; a failed mark never fails the post (the summary already lists them as closed).
 */
export async function postPrReview(
  deps: PrReviewPostDeps,
  payload: PrReviewPostPayload,
): Promise<PrReviewPostResult> {
  try {
    const roundMarker = prReviewMarker(payload.runId);
    if (payload.target?.kind === 'commit') return await postOnCommit(deps, payload, payload.target.sha);
    // the head marker is predictable from the head SHA: only a review this poster wrote counts
    const existing =
      (await deps.poster.findByMarker(payload.spec, roundMarker)) ??
      (payload.headMarker
        ? await deps.poster.findByMarker(payload.spec, payload.headMarker, { ownOnly: true })
        : null);
    let reviewUrl: string;
    let alreadyPosted: boolean;
    if (existing !== null) {
      reviewUrl = existing;
      alreadyPosted = true;
    } else {
      const posted = await deps.poster.post(
        { spec: payload.spec },
        payload.findings.map((f) => f.finding),
        payload.summary,
        payload.headMarker ? { summaryListsFindings: true } : {},
      );
      reviewUrl = posted.url;
      alreadyPosted = false;
    }
    const extra = payload.headMarker ? await afterPost(deps, payload) : {};
    return { ok: true, reviewUrl: reviewUrl.slice(0, 500), alreadyPosted, ...extra };
  } catch (err) {
    return failure(err);
  }
}

async function postOnCommit(
  deps: PrReviewPostDeps,
  payload: PrReviewPostPayload,
  sha: string,
): Promise<PrReviewPostResult> {
  const { postCommitComment, findCommitCommentByMarker } = deps.poster;
  if (!postCommitComment || !findCommitCommentByMarker)
    return { ok: false, code: 'unsupported', error: 'this workstation cannot post commit comments' };
  const spec = payload.spec;
  const markers = [prReviewMarker(payload.runId), payload.headMarker].filter((m): m is string => !!m);
  for (const marker of markers) {
    const hit = await findCommitCommentByMarker.call(deps.poster, spec, sha, marker, {
      ownOnly: marker === payload.headMarker,
    });
    if (hit !== null) return { ok: true, reviewUrl: hit.slice(0, 500), alreadyPosted: true };
  }
  // the summary lists every finding; there is no inline comment on a commit comment
  const posted = await postCommitComment.call(deps.poster, spec, sha, payload.summary);
  return { ok: true, reviewUrl: posted.url.slice(0, 500), alreadyPosted: false };
}

/** Maps the posted findings to their inline comments and marks the fixed earlier findings. Never throws. */
async function afterPost(
  deps: PrReviewPostDeps,
  payload: PrReviewPostPayload,
): Promise<{ comments?: Array<{ findingId: string; commentId: number }>; fixedMarked?: string[] }> {
  const out: { comments?: Array<{ findingId: string; commentId: number }>; fixedMarked?: string[] } = {};
  const { listReviewComments, markFixed } = deps.poster;
  if (listReviewComments) {
    try {
      const wanted = new Set(payload.findings.map((f) => f.findingId));
      const seen = new Set<string>();
      const comments: Array<{ findingId: string; commentId: number }> = [];
      const me = deps.poster.ownLogin ? await deps.poster.ownLogin(payload.spec) : null;
      for (const c of await listReviewComments.call(deps.poster, payload.spec)) {
        const id = findingIdOfComment(c.body);
        if (!id || !wanted.has(id) || seen.has(id) || c.in_reply_to_id) continue;
        // a copied finding marker in someone else's comment is never taken for the reviewer's own comment
        if (me !== null && (c.user ?? '').toLowerCase() !== me.toLowerCase()) continue;
        seen.add(id);
        comments.push({ findingId: id, commentId: c.id });
      }
      out.comments = comments.slice(0, 50);
    } catch (err) {
      deps.log?.warn({ err: short(String(err)) }, 'could not read the review comments');
    }
  }
  if (markFixed && payload.fixed?.length) {
    const marked: string[] = [];
    for (const f of payload.fixed) {
      try {
        await markFixed.call(deps.poster, payload.spec, f.commentId, f.sha, f.note);
        marked.push(f.findingId);
      } catch (err) {
        deps.log?.warn(
          { findingId: f.findingId, err: short(err instanceof Error ? err.message : String(err)) },
          'could not mark a finding fixed',
        );
      }
    }
    out.fixedMarked = marked;
  }
  return out;
}

function failure(err: unknown): PrReviewPostResult {
  if (err instanceof ReviewPostError) {
    const error = short(err.message);
    switch (err.code) {
      case 'reviewer_token_missing':
        return { ok: false, code: 'no_token', error };
      case 'unsupported_host':
        return { ok: false, code: 'unsupported', error };
      case 'unreachable':
        return { ok: false, code: 'unreachable', error };
      default:
        if (err.status === 401 || err.status === 403) return { ok: false, code: 'forbidden', error };
        if (err.status === 404) return { ok: false, code: 'not_found', error };
        if (err.status === 422) return { ok: false, code: 'stale_head', error };
        return { ok: false, code: 'error', error };
    }
  }
  return { ok: false, code: 'error', error: short(err instanceof Error ? err.message : String(err)) };
}
