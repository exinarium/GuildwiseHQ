import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BlogComposedCover, BlogContent } from '@aom/shared';
import type { ComposedImages, CompositionInput } from '@aom/video';
import { imageForNetwork } from '../blog/cover.ts';
import { coverRefOf, needsComposition } from '../commands/blog.ts';
import { type CoverImages, readCoverAsset, recordComposedCover } from '../commands/blog-cover.ts';
import type { Ctx } from '../context.ts';
import { one, type Row, rows } from '../db/sql.ts';
import { HttpError } from '../errors.ts';

/**
 * The branded (composed) images of blog posts, made by the video worker's render role (the only process with a
 * browser): a post with a generated background and no composed image of its current title and background is composed
 * (`renderComposition` of @aom/video) and recorded (`recordComposedCover`). Stock-only posts are never composed.
 */

export type ComposeFn = (input: CompositionInput, outDir: string) => Promise<ComposedImages>;

const defaultCompose: ComposeFn = async (input, outDir) => {
  const { renderComposition } = await import('@aom/video');
  return renderComposition(input, outDir);
};

/** The kicker of a blog post's branded image. */
export const COMPOSED_KICKER = 'New article';

/**
 * Candidates in the database: the same rule as `needsComposition` (which stays the single source in code; a test checks
 * that both agree), oldest change first.
 */
export const COMPOSE_CANDIDATES_SQL = `SELECT * FROM blog_posts
  WHERE content->'coverImage'->'generated'->>'assetKey' IS NOT NULL
    AND status <> 'rejected'
    AND (cover_composed IS NULL
      OR cover_composed->>'title' IS DISTINCT FROM title
      OR cover_composed->>'backgroundKey' IS DISTINCT FROM content->'coverImage'->'generated'->>'assetKey')
  ORDER BY updated_at, id`;

const MAX_TRIES = 3;
const BACKOFF_MS = 3_600_000;
/** In-process backoff per post, title and background: a few tries, then wait an hour (a restart tries again). */
const failures = new Map<string, { tries: number; nextAt: number }>();
const failureKey = (id: string, title: string, bg: string) => `${id}|${title}|${bg}`;

/** Forgets the backoff (tests). */
export function resetComposeBackoff(): void {
  failures.clear();
}

function rememberFailure(key: string, now: number): void {
  const f = failures.get(key) ?? { tries: 0, nextAt: 0 };
  f.tries += 1;
  f.nextAt = f.tries >= MAX_TRIES ? now + BACKOFF_MS : now;
  if (f.tries >= MAX_TRIES) f.tries = 0;
  failures.set(key, f);
}

/** Composes the next post that needs it. Returns true when one was handled (made, stale or failed). */
export async function composeNext(ctx: Ctx, deps: { compose?: ComposeFn } = {}): Promise<boolean> {
  const now = ctx.clock.now().getTime();
  const candidates = await rows(ctx.pool, `${COMPOSE_CANDIDATES_SQL} LIMIT 50`);
  const r = candidates.find((c) => {
    if (!needsComposition(c)) return false;
    const g = (c.content as BlogContent).coverImage.generated;
    const f = failures.get(failureKey(c.id, c.title, g?.assetKey ?? ''));
    return !f || f.nextAt <= now;
  });
  if (!r) return false;
  const g = (r.content as BlogContent).coverImage.generated;
  // needsComposition guarantees a picture; a cover that is only a brief is never a background
  if (!g?.assetKey) return false;
  const assetKey = g.assetKey;
  const key = failureKey(r.id, r.title, assetKey);
  const dir = await mkdtemp(join(tmpdir(), 'compose-'));
  try {
    const bg = await readCoverAsset(ctx, assetKey, '1280x720');
    if (!bg) {
      // no picture to brand: do not make a plain one, try again later
      rememberFailure(key, now);
      ctx.log.warn({ postId: r.id }, 'composition: the background picture is not stored');
      return true;
    }
    const bgFile = join(dir, 'background.png');
    await writeFile(bgFile, bg);
    const out = await (deps.compose ?? defaultCompose)(
      { headline: r.title, kicker: COMPOSED_KICKER, background: bgFile },
      dir,
    );
    if (out.blockedRequests)
      ctx.log.warn({ postId: r.id, blocked: out.blockedRequests }, 'composition: requests refused');
    const images: CoverImages = {
      '1200x630': await readFile(out.files.hero),
      '1080x1080': await readFile(out.files.square),
      '1280x720': await readFile(out.files.video),
    };
    await recordComposedCover(ctx, r.id, images, { backgroundKey: assetKey, title: r.title }, {});
    failures.delete(key);
  } catch (err) {
    // changed meanwhile: picked up again on the next pass with the new title or picture
    if (err instanceof HttpError && err.code === 'stale_cover') return true;
    rememberFailure(key, now);
    ctx.log.warn({ err, postId: r.id }, 'composition failed');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  return true;
}

/** YouTube's limit for thumbnails.set. */
export const YOUTUBE_THUMB_MAX_BYTES = 2 * 1024 * 1024;

/**
 * The thumbnail a long video gets: an article's branded 1280x720 image when its blog post has one (and it is within
 * YouTube's limit), else the render's own thumb.png, exactly as before. Null: no thumbnail.
 */
export async function youtubeThumbnail(
  ctx: Ctx,
  post: Row,
  renderThumb: string | null,
): Promise<{ image: string | Buffer; source: 'composed' | 'video'; warning?: string } | null> {
  const own = renderThumb && existsSync(renderThumb) ? renderThumb : null;
  if (post.kind === 'article') {
    const r = await one(ctx.pool, 'SELECT content, cover_composed FROM blog_posts WHERE slug=$1', [post.ref]);
    if (r && imageForNetwork('', coverRefOf(r), 'youtube').source === 'composed') {
      const data = await readCoverAsset(ctx, (r.cover_composed as BlogComposedCover).assetKey, '1280x720');
      if (data && data.length <= YOUTUBE_THUMB_MAX_BYTES) return { image: data, source: 'composed' };
      const warning = data
        ? "thumbnail: the branded image is over 2 MB, the video's own thumbnail was used"
        : "thumbnail: the branded image was not found, the video's own thumbnail was used";
      return own ? { image: own, source: 'video', warning } : null;
    }
  }
  return own ? { image: own, source: 'video' } : null;
}
