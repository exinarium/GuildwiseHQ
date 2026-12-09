import { isLibraryRef } from '@aom/shared';
import { z } from 'zod';
import { composedKeyOf } from '../blog/cover.ts';

export { instagramCoverJpegUrl, instagramCoverPreviewPath } from '../blog/cover.ts';

import { coverRefOf } from '../commands/blog.ts';
import type { Ctx } from '../context.ts';
import { one, type Row, rows } from '../db/sql.ts';

/**
 * The Instagram Reel cover: the article's composed 1080x1080 square becomes the cover of the article's Short. Only an
 * article Short (not a library recording) whose article has a stored composed square gets one; every other Reel goes
 * out exactly as before, with no cover.
 */

/** `social_shares.detail.igCover` (operational, Instagram video shares only). */
export interface IgCover {
  assetKey: string;
  /** `sent`: the cover went with the Reel's container. `refused`: Instagram refused the container or its processing. */
  status: 'sent' | 'refused';
  at: string;
  error: string | null;
}

const IgCoverSchema = z.object({
  assetKey: z.string().regex(/^[0-9a-f]{64}$/),
  status: z.enum(['sent', 'refused']),
  at: z.string(),
  error: z.string().nullable(),
});

/** The recorded cover of a share, or undefined (none, or not readable). */
export function readIgCover(detail: unknown): IgCover | undefined {
  const r = IgCoverSchema.safeParse((detail as { igCover?: unknown } | null | undefined)?.igCover);
  return r.success ? r.data : undefined;
}

const takesCover = (post: Row): boolean =>
  post.kind === 'article' &&
  post.format === 'short' &&
  typeof post.ref === 'string' &&
  !isLibraryRef(post.ref);

/** The composed square of the article behind an article Short, or null (then the Reel goes out exactly as before). */
export async function instagramCoverKey(ctx: Ctx, post: Row): Promise<string | null> {
  if (!takesCover(post)) return null;
  const b = await one(ctx.pool, 'SELECT title, content, cover_composed FROM blog_posts WHERE slug=$1', [
    post.ref,
  ]);
  const key = b ? composedKeyOf(coverRefOf(b)) : null;
  if (!key) return null;
  const has = await one(
    ctx.pool,
    `SELECT 1 AS ok FROM blog_cover_assets WHERE asset_key=$1 AND size='1080x1080'`,
    [key],
  );
  return has ? key : null;
}

/**
 * Whether `key` is some blog post's current composed square (one indexed lookup). The public JPEG copy answers only for
 * these keys, so a generated background or an old composed image never gets encoded.
 */
export async function isCurrentComposedKey(ctx: Ctx, key: string): Promise<boolean> {
  if (!/^[0-9a-f]{64}$/.test(key)) return false;
  const r = await one(
    ctx.pool,
    `SELECT 1 AS ok FROM blog_posts
      WHERE cover_composed IS NOT NULL AND cover_composed->>'assetKey' = $1
        AND cover_composed->>'title' = title
        AND cover_composed->>'backgroundKey' IS NOT DISTINCT FROM content->'coverImage'->'generated'->>'assetKey'
      LIMIT 1`,
    [key],
  );
  return !!r;
}

/** Batch form for the post list: video post id -> asset key, article Shorts only. */
export async function instagramCoverKeys(ctx: Ctx, posts: Row[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const shorts = posts.filter(takesCover);
  if (!shorts.length) return out;
  const blogs = await rows(
    ctx.pool,
    `SELECT slug, title, content, cover_composed FROM blog_posts
      WHERE cover_composed IS NOT NULL AND slug = ANY($1::text[])`,
    [[...new Set(shorts.map((p) => p.ref as string))]],
  );
  const keyOf = new Map<string, string>();
  for (const b of blogs) {
    const key = composedKeyOf(coverRefOf(b));
    if (key) keyOf.set(b.slug as string, key);
  }
  if (!keyOf.size) return out;
  const stored = new Set(
    (
      await rows(
        ctx.pool,
        `SELECT asset_key FROM blog_cover_assets WHERE size='1080x1080' AND asset_key = ANY($1::text[])`,
        [[...new Set(keyOf.values())]],
      )
    ).map((r) => r.asset_key as string),
  );
  for (const p of shorts) {
    const key = keyOf.get(p.ref as string);
    if (key && stored.has(key)) out.set(p.id as string, key);
  }
  return out;
}

/** The plain message of a Reel that Instagram refused while it carried the cover; Retry posts it without the cover. */
export const coverRefusedMessage = (reason: string): string =>
  `Instagram did not post the Reel with its cover image: ${reason}. Use Retry to post it without the cover image.`.slice(
    0,
    480,
  );
