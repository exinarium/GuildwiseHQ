import { createHash } from 'node:crypto';
import {
  type ArtDirection,
  artDirectionPrompt,
  BLOG_COVER_ASSET,
  BLOG_COVER_ASSET_KEY_RE,
  BLOG_COVER_SIZES,
  BLOG_COVER_STYLE_DEFAULT,
  type BlogComposedCover,
  BlogComposedCoverSchema,
  type BlogContent,
  type BlogCoverSize,
  BlogGeneratedCoverSchema,
  type BlogPost,
  type BlogStoredCover,
} from '@aom/shared';
import type { Ctx } from '../context.ts';
import { one, type Queryable, rows } from '../db/sql.ts';
import { withTx } from '../db/tx.ts';
import { badRequest, conflict, notFound } from '../errors.ts';
import { ConcurrencyError } from '../eventstore/types.ts';
import { blogStream, blogStreamVersion, getPost, getPostRow, type Origin } from './blog.ts';
import { SYSTEM_ACTOR, userActor } from './common.ts';

/**
 * Generated blog covers: three PNGs per cover, stored in `blog_cover_assets` under a key that is a hash of their
 * content (computed here, never taken from a request). Served by `GET /blog/cover/g/<key>-<size>.png`; the URL is built
 * by `blog/cover.ts` only. Nothing here touches the file system.
 */

const adminScope = { orgId: null, projectId: null, audience: 'admin' } as const;

export type CoverImages = Record<BlogCoverSize, Buffer>;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');

/** Why `b` is not a PNG of exactly `size`, or null when it is. */
export function coverImageProblem(b: unknown, size: BlogCoverSize): string | null {
  if (!Buffer.isBuffer(b)) return 'no image';
  if (b.length === 0) return 'the image is empty';
  if (b.length > BLOG_COVER_ASSET.maxBytes) return 'the image is larger than 5 MB';
  if (b.length < 24 || !b.subarray(0, 8).equals(PNG_SIGNATURE)) return 'not a PNG image';
  if (b.subarray(12, 16).toString('latin1') !== 'IHDR') return 'not a PNG image';
  const [w, h] = size.split('x').map(Number);
  const width = b.readUInt32BE(16);
  const height = b.readUInt32BE(20);
  if (width !== w || height !== h) return `the image is ${width}x${height}, expected ${size}`;
  return null;
}

/** The key of a cover: sha256 over the sha256 of each size's PNG, in `BLOG_COVER_SIZES` order. */
export const coverAssetKey = (images: CoverImages): string =>
  sha256(BLOG_COVER_SIZES.map((s) => sha256(images[s])).join('\n'));

/** Stores the three PNGs of one generated cover; returns its key. Idempotent (same bytes, same key, no new rows). */
export async function storeCoverAsset(
  ctx: Ctx,
  images: CoverImages,
  by: { userId?: string } = {},
): Promise<string> {
  for (const size of BLOG_COVER_SIZES) {
    const problem = coverImageProblem(images?.[size], size);
    if (problem) throw badRequest('invalid_cover_image', `${size}: ${problem}`);
  }
  const key = coverAssetKey(images);
  const now = ctx.clock.now();
  await withTx(ctx.pool, async (tx) => {
    for (const size of BLOG_COVER_SIZES) {
      const data = images[size];
      await tx.query(
        `INSERT INTO blog_cover_assets (asset_key, size, bytes, sha256, data, created_by, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (asset_key, size) DO NOTHING`,
        [key, size, data.length, sha256(data), data, by.userId ?? null, now],
      );
    }
  });
  return key;
}

/** The PNG of one size, or null. Called only with a key and size that passed the asset file pattern. */
export async function readCoverAsset(
  ctx: Ctx,
  assetKey: string,
  size: BlogCoverSize,
): Promise<Buffer | null> {
  if (!BLOG_COVER_ASSET_KEY_RE.test(assetKey) || !BLOG_COVER_SIZES.includes(size)) return null;
  const r = await one<{ data: Buffer }>(
    ctx.pool,
    'SELECT data FROM blog_cover_assets WHERE asset_key=$1 AND size=$2',
    [assetKey, size],
  );
  return r?.data ?? null;
}

/** Keys (of a chosen cover and its candidates) that are not stored in all three sizes. */
export async function missingCoverAssets(db: Queryable, keys: string[]): Promise<string[]> {
  const want = [...new Set(keys)];
  if (!want.length) return [];
  const valid = want.filter((k) => BLOG_COVER_ASSET_KEY_RE.test(k));
  const found = valid.length
    ? await rows<{ asset_key: string }>(
        db,
        `SELECT asset_key FROM blog_cover_assets WHERE asset_key = ANY($1::text[])
          GROUP BY asset_key HAVING count(DISTINCT size) = $2`,
        [valid, BLOG_COVER_SIZES.length],
      )
    : [];
  const have = new Set(found.map((r) => r.asset_key));
  return want.filter((k) => !have.has(k));
}

/** Refuses a generated cover whose images are not stored (a broken image on every page otherwise). */
export async function assertCoverAssetsStored(db: Queryable, g: BlogStoredCover): Promise<void> {
  // a cover made from a brief has no picture yet: nothing to check
  const missing = new Set(
    await missingCoverAssets(db, [...(g.assetKey ? [g.assetKey] : []), ...(g.candidates ?? [])]),
  );
  if (!missing.size) return;
  const message = 'no stored cover image has this key';
  const errs: Array<{ field: string; message: string }> = [];
  if (g.assetKey && missing.has(g.assetKey)) errs.push({ field: 'coverImage.generated.assetKey', message });
  for (const [i, k] of (g.candidates ?? []).entries())
    if (missing.has(k)) errs.push({ field: `coverImage.generated.candidates.${i}`, message });
  throw badRequest('validation_error', 'the generated cover refers to images that are not stored', errs);
}

/** A revision that does not mention `generated` keeps the post's current one. */
export function keepGeneratedCover(next: BlogContent, prev: BlogContent): BlogContent {
  if (next.coverImage?.generated || !prev.coverImage?.generated) return next;
  return { ...next, coverImage: { ...next.coverImage, generated: prev.coverImage.generated } };
}

/** Equal covers, whatever the key order (a jsonb column does not keep it); null and absent are equal. */
export function sameGeneratedCover(
  a: BlogStoredCover | null | undefined,
  b: BlogStoredCover | null | undefined,
): boolean {
  if (!a || !b) return !a && !b;
  const canon = (g: BlogStoredCover) =>
    JSON.stringify([
      g.assetKey ?? null,
      g.prompt,
      g.style,
      g.candidates ?? null,
      g.brief ? [g.brief.subject, g.brief.visualMetaphor, g.brief.mood, g.brief.compositionNotes] : null,
    ]);
  return canon(a) === canon(b);
}

/**
 * The guard for a cover a caller sends (API, platform, the in-process writer): a generated cover needs its picture, and a
 * client never writes the brief (only the server does, after the output filter). The brief the post already has is kept.
 */
export function coverFromInput(next: BlogContent, prev?: BlogContent): BlogContent {
  const g = next.coverImage?.generated;
  if (!g) return next;
  const parsed = BlogGeneratedCoverSchema.safeParse(g);
  if (!parsed.success)
    throw badRequest(
      'validation_error',
      'invalid generated cover',
      parsed.error.issues.map((i) => ({
        field: ['coverImage', 'generated', ...i.path].join('.'),
        message: i.message,
      })),
    );
  const brief = prev?.coverImage?.generated?.brief;
  return {
    ...next,
    coverImage: { ...next.coverImage, generated: { ...parsed.data, ...(brief ? { brief } : {}) } },
  };
}

/** The `BlogPostCoverChosen` entry that stores a checked brief: on the cover the post has, or as a cover with no picture yet. */
export function coverBriefEntry(postId: string, brief: ArtDirection, by: Origin, current?: BlogStoredCover) {
  const generated: BlogStoredCover = current?.assetKey
    ? { ...current, brief }
    : { prompt: artDirectionPrompt(brief), style: BLOG_COVER_STYLE_DEFAULT, brief };
  return {
    streamId: blogStream(postId),
    event: { type: 'BlogPostCoverChosen' as const, payload: { postId, generated, by } },
    actor: by.userId ? userActor(by.userId) : SYSTEM_ACTOR,
    scope: adminScope,
  };
}

/** Choose (an object) or clear (null) the generated cover of a post: appends `BlogPostCoverChosen`. */
export async function setGeneratedCover(
  ctx: Ctx,
  postId: string,
  /** Read back from a post (a brief, or no picture, is refused or dropped by the strict parse below). */
  generated: BlogStoredCover | null,
  by: Origin,
): Promise<BlogPost> {
  let value: BlogStoredCover | null = null;
  if (generated !== null) {
    const parsed = BlogGeneratedCoverSchema.safeParse(generated);
    if (!parsed.success)
      throw badRequest(
        'validation_error',
        'invalid generated cover',
        parsed.error.issues.map((i) => ({
          field: ['coverImage', 'generated', ...i.path].join('.'),
          message: i.message,
        })),
      );
    value = parsed.data;
  }
  const r = await getPostRow(ctx, 'id', postId);
  if (!r) throw notFound('post not found', 'post_not_found');
  const current = (r.content as BlogContent).coverImage?.generated;
  // the picture comes and goes, the brief it was made from stays
  if (value && current?.brief) value = { ...value, brief: current.brief };
  if (value) await assertCoverAssetsStored(ctx.pool, value);
  if (sameGeneratedCover(current, value)) return getPost(ctx, 'id', postId);
  const actor = by.userId ? userActor(by.userId) : SYSTEM_ACTOR;
  // a new (or no) background makes the branded image wrong: remove it in the same batch (it is made again)
  const backgroundChanged = !!r.cover_composed && (current?.assetKey ?? null) !== (value?.assetKey ?? null);
  await ctx.store.append([
    {
      streamId: blogStream(postId),
      event: { type: 'BlogPostCoverChosen', payload: { postId, generated: value, by } },
      actor,
      scope: adminScope,
    },
    ...(backgroundChanged
      ? [
          {
            streamId: blogStream(postId),
            event: {
              type: 'BlogPostCoverComposed' as const,
              payload: { postId, composed: null, reason: 'background_changed' as const, by },
            },
            actor,
            scope: adminScope,
          },
        ]
      : []),
  ]);
  return getPost(ctx, 'id', postId);
}

/**
 * Records the branded image of a post: stores the three PNGs and appends `BlogPostCoverComposed`. Refuses (409
 * `stale_cover`) an image made for a title or background the post no longer has (they changed while it was made).
 * Internal: the video worker's compose step is the only caller; no route writes it.
 */
export async function recordComposedCover(
  ctx: Ctx,
  postId: string,
  images: CoverImages,
  meta: { backgroundKey: string | null; title: string },
  by: Origin,
  /** The event stream version of the post the image was made from. */
  expectedVersion: number,
): Promise<BlogPost> {
  const r = await getPostRow(ctx, 'id', postId);
  if (!r) throw notFound('post not found', 'post_not_found');
  const metaParsed = BlogComposedCoverSchema.omit({ assetKey: true }).safeParse(meta);
  if (!metaParsed.success)
    throw badRequest(
      'validation_error',
      'invalid composed cover',
      metaParsed.error.issues.map((i) => ({ field: i.path.join('.'), message: i.message })),
    );
  const stale = () =>
    conflict('stale_cover', 'the post changed while the image was made, it is composed again later');
  // every refusal comes before the pictures are stored (no unused assets)
  if ((await blogStreamVersion(ctx.pool, postId)) !== expectedVersion) throw stale();
  const background = (r.content as BlogContent).coverImage?.generated?.assetKey ?? null;
  if (metaParsed.data.title !== r.title || metaParsed.data.backgroundKey !== background) throw stale();
  const assetKey = await storeCoverAsset(ctx, images);
  const parsed = BlogComposedCoverSchema.safeParse({ assetKey, ...meta });
  if (!parsed.success)
    throw badRequest(
      'validation_error',
      'invalid composed cover',
      parsed.error.issues.map((i) => ({ field: i.path.join('.'), message: i.message })),
    );
  const value = parsed.data;
  const cur = r.cover_composed as BlogComposedCover | null;
  if (
    cur &&
    cur.assetKey === value.assetKey &&
    cur.backgroundKey === value.backgroundKey &&
    cur.title === value.title
  )
    return getPost(ctx, 'id', postId);
  try {
    await ctx.store.append([
      {
        streamId: blogStream(postId),
        event: { type: 'BlogPostCoverComposed', payload: { postId, composed: value, by } },
        actor: by.userId ? userActor(by.userId) : SYSTEM_ACTOR,
        scope: adminScope,
        expectedVersion,
      },
    ]);
  } catch (err) {
    if (err instanceof ConcurrencyError) throw stale();
    throw err;
  }
  return getPost(ctx, 'id', postId);
}

/** Removes the branded image (the post falls back to its generated or stock cover). No event when it has none. */
export async function clearComposedCover(
  ctx: Ctx,
  postId: string,
  reason: 'title_changed' | 'background_changed' | 'removed',
  by: Origin,
): Promise<BlogPost> {
  const r = await getPostRow(ctx, 'id', postId);
  if (!r) throw notFound('post not found', 'post_not_found');
  if (!r.cover_composed) return getPost(ctx, 'id', postId);
  await ctx.store.append([
    {
      streamId: blogStream(postId),
      event: { type: 'BlogPostCoverComposed', payload: { postId, composed: null, reason, by } },
      actor: by.userId ? userActor(by.userId) : SYSTEM_ACTOR,
      scope: adminScope,
    },
  ]);
  return getPost(ctx, 'id', postId);
}
