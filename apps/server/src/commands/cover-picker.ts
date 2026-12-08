import {
  type ArtDirection,
  ArtDirectionSchema,
  artDirectionIssues,
  artDirectionPrompt,
  BLOG_COVER_ASSET,
  BLOG_COVER_STYLE_DEFAULT,
  type BlogContent,
  type BlogCoverSize,
  type BlogStoredCover,
  COVER_PANEL_MAX,
  COVER_REQUESTS_MAX,
  type CoverRequest,
  type CoverRequestStatus,
  type CoverState,
  isLibraryRef,
  type StockCoverRequest,
  VIDEO_POST_LIMITS,
} from '@aom/shared';
import { coverUrl } from '../blog/cover.ts';
import type { Ctx } from '../context.ts';
import { one, type Row, rows } from '../db/sql.ts';
import { badRequest, conflict, notFound } from '../errors.ts';
import { editorImageBrief, enqueueCoverRegeneration } from '../video/image-jobs.ts';
import { blogStream, type Origin } from './blog.ts';
import { coverBriefEntry, missingCoverAssets, setGeneratedCover } from './blog-cover.ts';
import { SYSTEM_ACTOR, userActor } from './common.ts';
import { rendersUsed, videoPostStream, withLock } from './video-posts.ts';

/**
 * The cover picker of the platform blog editor and the video review: the generated pictures of a post (in use, set
 * aside by a stock switch, and every image job's results), the requests for new pictures and their status. A video
 * picks from its article's pictures. Nothing here builds a public URL by hand (`coverUrl` does) or reads a job's error.
 */

const adminScope = { orgId: null, projectId: null, audience: 'admin' } as const;

/** `image_jobs.status` -> what the panel shows. A failed attempt that waits for a retry is still `queued`. */
const STATUS_OF: Record<string, CoverRequestStatus> = {
  queued: 'queued',
  running: 'generating',
  done: 'ready',
  failed: 'failed',
  expired: 'failed',
};

const FIELD_LABEL: Record<keyof ArtDirection, string> = {
  subject: 'What the picture shows',
  visualMetaphor: 'Visual idea',
  mood: 'Mood',
  compositionNotes: 'Layout notes',
};

interface Pictures {
  content: BlogContent;
  parked: BlogStoredCover | null;
  composed: boolean;
  jobs: Row[];
  keys: string[];
}

const iso = (d: unknown): string | null => (d ? new Date(d as string).toISOString() : null);

/** The pictures of a blog post row: in use, parked, then every job's results (newest job first), stored ones only. */
async function picturesOf(ctx: Ctx, r: Row): Promise<Pictures> {
  const content = r.content as BlogContent;
  const parked = (r.cover_parked as BlogStoredCover | null) ?? null;
  const jobs = await rows(
    ctx.pool,
    `SELECT status, brief, result, created_at, finished_at FROM image_jobs
      WHERE subject_kind='blog_post' AND subject_id=$1 ORDER BY created_at DESC, id DESC`,
    [r.id],
  );
  const g = content.coverImage?.generated;
  const all: string[] = [];
  const add = (k: unknown) => {
    if (typeof k === 'string' && !all.includes(k)) all.push(k);
  };
  add(g?.assetKey);
  for (const k of g?.assetKey ? (g.candidates ?? []) : []) add(k);
  add(parked?.assetKey);
  for (const k of parked?.candidates ?? []) add(k);
  for (const j of jobs)
    for (const k of (j.result as { assetKeys?: unknown[] } | null)?.assetKeys ?? []) add(k);
  const missing = new Set(await missingCoverAssets(ctx.pool, all));
  return {
    content,
    parked,
    composed: !!r.cover_composed,
    jobs,
    keys: all.filter((k) => !missing.has(k)),
  };
}

function requestsOf(jobs: Row[]): { requests: CoverRequest[]; pending: boolean } {
  const requests = jobs.slice(0, COVER_REQUESTS_MAX).map((j) => {
    const status = STATUS_OF[j.status as string] ?? 'failed';
    const art = (j.brief as { art?: unknown } | null)?.art;
    const brief = art ? ArtDirectionSchema.safeParse(art) : null;
    return {
      status,
      requestedAt: iso(j.created_at) as string,
      finishedAt: status === 'ready' || status === 'failed' ? iso(j.finished_at) : null,
      brief: brief?.success ? brief.data : null,
      added:
        status === 'ready' ? ((j.result as { assetKeys?: unknown[] } | null)?.assetKeys?.length ?? 0) : 0,
    };
  });
  return { requests, pending: jobs.some((j) => j.status === 'queued' || j.status === 'running') };
}

const storedBrief = (p: Pictures): ArtDirection | null =>
  p.content.coverImage?.generated?.brief ?? p.parked?.brief ?? null;

const candidatesOf = (p: Pictures, defaultKey: string, size: BlogCoverSize) =>
  p.keys.slice(0, COVER_PANEL_MAX).map((assetKey) => ({
    assetKey,
    previewUrl: coverUrl('', { defaultKey, generated: { assetKey } }, size),
  }));

async function blogRow(ctx: Ctx, postId: string): Promise<Row> {
  const r = await one(ctx.pool, 'SELECT * FROM blog_posts WHERE id=$1', [postId]);
  if (!r) throw notFound('post not found', 'post_not_found');
  return r;
}

// ---- blog

export async function blogCoverState(ctx: Ctx, postId: string): Promise<CoverState> {
  const p = await picturesOf(ctx, await blogRow(ctx, postId));
  const cover = p.content.coverImage;
  const assetKey = cover?.generated?.assetKey;
  return {
    inUse: assetKey ? { kind: 'generated', assetKey } : { kind: 'stock', key: cover?.defaultKey ?? '' },
    stockKey: cover?.defaultKey ?? '',
    alt: cover?.alt ?? null,
    brief: storedBrief(p),
    candidates: candidatesOf(p, cover?.defaultKey ?? '', '1200x630'),
    ...requestsOf(p.jobs),
    sharedWith: null,
    rerenderNeeded: false,
  };
}

const unknownCandidate = () =>
  badRequest('unknown_candidate', "That picture is not one of this post's pictures.");

/** Makes one of the post's pictures its cover (through `setGeneratedCover`: card, hero, og:image and social follow). */
export async function chooseCover(
  ctx: Ctx,
  by: string,
  postId: string,
  assetKey: string,
): Promise<CoverState> {
  const p = await picturesOf(ctx, await blogRow(ctx, postId));
  if (!p.keys.includes(assetKey)) throw unknownCandidate();
  const job = p.jobs.find((j) =>
    ((j.result as { assetKeys?: unknown[] } | null)?.assetKeys ?? []).includes(assetKey),
  );
  const g = p.content.coverImage?.generated;
  const from =
    job?.brief && typeof (job.brief as { prompt?: unknown }).prompt === 'string'
      ? (job.brief as { prompt: string; style?: string })
      : g?.assetKey
        ? g
        : p.parked;
  const brief = storedBrief(p);
  const prompt = (from?.prompt || (brief ? artDirectionPrompt(brief) : '') || 'cover').slice(0, 2000);
  const style = (from?.style || BLOG_COVER_STYLE_DEFAULT).slice(0, 100);
  const candidates = [assetKey, ...p.keys.filter((k) => k !== assetKey)].slice(
    0,
    BLOG_COVER_ASSET.candidatesMax,
  );
  await setGeneratedCover(ctx, postId, { assetKey, prompt, style, candidates }, { userId: by });
  return blogCoverState(ctx, postId);
}

/** A stock cover instead of the generated picture; the pictures are kept and can be chosen again. */
export async function chooseStockCover(
  ctx: Ctx,
  by: string,
  postId: string,
  key: StockCoverRequest['key'],
): Promise<CoverState> {
  const r = await blogRow(ctx, postId);
  const content = r.content as BlogContent;
  const g = content.coverImage?.generated;
  if (content.coverImage?.defaultKey === key && !g?.assetKey) return blogCoverState(ctx, postId);
  const keep: BlogStoredCover | null = g?.brief
    ? { prompt: artDirectionPrompt(g.brief), style: g.style || BLOG_COVER_STYLE_DEFAULT, brief: g.brief }
    : null;
  const origin: Origin = { userId: by };
  const actor = userActor(by);
  await ctx.store.append([
    {
      streamId: blogStream(postId),
      event: { type: 'BlogPostStockCoverChosen', payload: { postId, key, keep, by: origin } },
      actor,
      scope: adminScope,
    },
    // the branded image was made on the generated picture: removed in the same batch (a stock post is never composed)
    ...(r.cover_composed
      ? [
          {
            streamId: blogStream(postId),
            event: {
              type: 'BlogPostCoverComposed' as const,
              payload: { postId, composed: null, reason: 'background_changed' as const, by: origin },
            },
            actor,
            scope: adminScope,
          },
        ]
      : []),
  ]);
  return blogCoverState(ctx, postId);
}

/** Plain messages for a brief the picker sent, or the checked brief. */
export function checkEditedBrief(raw: unknown): ArtDirection {
  const parsed = ArtDirectionSchema.safeParse(raw);
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path[0] as keyof ArtDirection | undefined;
    const label = (field && FIELD_LABEL[field]) || 'The description';
    const message =
      field === 'subject' && parsed.error.issues[0]?.code === 'too_small'
        ? `${label} needs at least 3 characters.`
        : `${label} is not valid plain text.`;
    throw badRequest('brief_not_allowed', message);
  }
  const issues = artDirectionIssues(parsed.data);
  if (issues.length) {
    const i = issues[0] as (typeof issues)[number];
    throw badRequest(
      'brief_not_allowed',
      `A picture cannot show text, logos or people: remove "${i.term}" from ${FIELD_LABEL[i.field]}.`,
    );
  }
  return parsed.data;
}

/**
 * Asks for new pictures of a blog post (for a video: of its article). 409 `already_generating` while a request is
 * open. An edited brief of a blog post is stored on the post; a video's goes only into the request.
 */
export async function requestCoverRegeneration(
  ctx: Ctx,
  by: string,
  subject: { kind: 'blog' | 'video'; id: string },
  rawBrief: Record<string, unknown> | undefined,
): Promise<void> {
  let target: Row;
  if (subject.kind === 'blog') target = await blogRow(ctx, subject.id);
  else {
    const v = await videoRow(ctx, subject.id);
    const article = await articleOf(ctx, v);
    if (!article) throw noThumbnailChoice();
    target = article;
  }
  const edited = rawBrief !== undefined ? checkEditedBrief(rawBrief) : null;
  const content = target.content as BlogContent;
  const lastJob = await one(
    ctx.pool,
    `SELECT brief->>'prompt' AS prompt FROM image_jobs WHERE subject_kind='blog_post' AND subject_id=$1
      ORDER BY created_at DESC LIMIT 1`,
    [target.id],
  );
  const brief = editorImageBrief(
    content,
    (target.cover_parked as BlogStoredCover | null) ?? null,
    (lastJob?.prompt as string | undefined) ?? null,
    edited,
  );
  await enqueueCoverRegeneration(ctx, target.id as string, brief);
  const generated = content.coverImage?.generated;
  await ctx.store.append([
    {
      streamId: subject.kind === 'blog' ? blogStream(subject.id) : videoPostStream(subject.id),
      event: {
        type: 'CoverRegenerationRequested',
        payload: { subject, blogPostId: target.id as string, brief: edited, by },
      },
      actor: by ? userActor(by) : SYSTEM_ACTOR,
      scope: adminScope,
    },
    ...(subject.kind === 'blog' && edited
      ? [coverBriefEntry(subject.id, edited, { userId: by }, generated)]
      : []),
  ]);
}

// ---- video

const noThumbnailChoice = () => badRequest('no_thumbnail_choice', 'This video has no picture to choose.');

async function videoRow(ctx: Ctx, id: string): Promise<Row> {
  const r = await one(ctx.pool, 'SELECT * FROM video_posts WHERE id=$1', [id]);
  if (!r) throw notFound('video post not found', 'video_post_not_found');
  return r;
}

/** The article of a long article video (its pictures are the thumbnail's), or null: no thumbnail picker. */
async function articleOf(ctx: Ctx, v: Row): Promise<Row | null> {
  if (v.format !== 'long' || v.kind !== 'article' || typeof v.ref !== 'string' || isLibraryRef(v.ref))
    return null;
  return (await one(ctx.pool, 'SELECT * FROM blog_posts WHERE slug=$1', [v.ref])) ?? null;
}

const EMPTY_VIDEO_STATE: CoverState = {
  inUse: { kind: 'stock', key: 'template' },
  stockKey: 'template',
  alt: null,
  brief: null,
  candidates: [],
  requests: [],
  pending: false,
  sharedWith: null,
  rerenderNeeded: false,
};

/** A usable (rendered, not purged) render of the revision. */
async function hasRender(ctx: Ctx, postId: string, revision: number, op: '=' | '<'): Promise<boolean> {
  const r = await one(
    ctx.pool,
    `SELECT 1 AS x FROM video_renders WHERE post_id=$1 AND revision ${op} $2 AND NOT library
        AND status='rendered' AND purged_at IS NULL LIMIT 1`,
    [postId, revision],
  );
  return !!r;
}

export async function videoThumbnailState(ctx: Ctx, videoPostId: string): Promise<CoverState> {
  const v = await videoRow(ctx, videoPostId);
  const article = await articleOf(ctx, v);
  if (!article) return EMPTY_VIDEO_STATE;
  const p = await picturesOf(ctx, article);
  const choice = v.thumbnail_choice as { assetKey?: string; template?: boolean } | null;
  const articleKey = p.content.coverImage?.generated?.assetKey;
  const inUse: CoverState['inUse'] =
    choice?.assetKey && p.keys.includes(choice.assetKey)
      ? { kind: 'generated', assetKey: choice.assetKey }
      : choice?.template
        ? { kind: 'stock', key: 'template' }
        : articleKey && p.keys.includes(articleKey)
          ? { kind: 'generated', assetKey: articleKey }
          : { kind: 'stock', key: 'template' };
  const own = (v.thumbnail_brief as { brief?: unknown } | null)?.brief;
  const ownBrief = own ? ArtDirectionSchema.safeParse(own) : null;
  const revision = Number(v.revision);
  const rerenderNeeded =
    !!choice &&
    !(await hasRender(ctx, videoPostId, revision, '=')) &&
    (await hasRender(ctx, videoPostId, revision, '<'));
  return {
    inUse,
    stockKey: 'template',
    alt: null,
    brief: (ownBrief?.success ? ownBrief.data : null) ?? storedBrief(p),
    candidates: candidatesOf(p, p.content.coverImage?.defaultKey ?? '', '1280x720'),
    ...requestsOf(p.jobs),
    sharedWith: article.title as string,
    rerenderNeeded,
  };
}

/**
 * Chooses the thumbnail background of a video (one of its article's pictures, or the plain template). Used from the next
 * render: when the current revision was rendered, the post moves to a new revision that needs a new render.
 */
export async function chooseThumbnail(
  ctx: Ctx,
  by: string,
  videoPostId: string,
  choice: { assetKey: string } | { template: true },
): Promise<CoverState> {
  await withLock(ctx, `video-post-edit:${videoPostId}`, async () => {
    const v = await videoRow(ctx, videoPostId);
    if (v.status === 'approved')
      throw conflict('already_approved', 'A scheduled video cannot change its thumbnail.');
    const article = await articleOf(ctx, v);
    if (!article) throw noThumbnailChoice();
    const state = await videoThumbnailState(ctx, videoPostId);
    if ('assetKey' in choice && !state.candidates.some((c) => c.assetKey === choice.assetKey))
      throw unknownCandidate();
    const current = v.thumbnail_choice as { assetKey?: string; template?: boolean } | null;
    if (current && JSON.stringify(current) === JSON.stringify(choice)) return;
    const revision = Number(v.revision);
    const rendered = await hasRender(ctx, videoPostId, revision, '=');
    if (rendered && (await rendersUsed(ctx, videoPostId)) >= VIDEO_POST_LIMITS.maxRenders)
      throw conflict(
        'render_limit',
        'This video was made too many times already, so its thumbnail cannot change. Schedule it or reject it.',
      );
    const actor = userActor(by);
    await ctx.store.append([
      {
        streamId: videoPostStream(videoPostId),
        event: { type: 'VideoThumbnailChosen', payload: { postId: videoPostId, choice, by } },
        actor,
        scope: adminScope,
      },
      // the preview carries the old thumbnail: a new revision, so the final render is made again
      ...(rendered
        ? [
            {
              streamId: videoPostStream(videoPostId),
              event: {
                type: 'VideoPostRevised' as const,
                payload: {
                  postId: videoPostId,
                  script: v.script,
                  meta: v.meta,
                  revision: revision + 1,
                  rerender: true,
                  by: { userId: by },
                },
              },
              actor,
              scope: adminScope,
            },
          ]
        : []),
    ]);
  });
  return videoThumbnailState(ctx, videoPostId);
}
