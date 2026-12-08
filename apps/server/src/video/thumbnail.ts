import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { BLOG_COVER_ASSET_KEY_RE, type ThumbnailBackgroundRef } from '@aom/shared';
import { thumbnailBackgroundPath } from '../blog/cover.ts';
import { readCoverAsset } from '../commands/blog-cover.ts';
import { artifactPath } from '../commands/video-posts.ts';
import type { Ctx } from '../context.ts';
import { one, type Row } from '../db/sql.ts';
import { closeDeskNotice } from '../delivery/notices.ts';
import { notifyPlatformDesk } from '../platform-team/desk.ts';

/** A generated thumbnail's background: the public 16:9 cover asset, by its key. */
export interface ThumbnailBackground extends ThumbnailBackgroundRef {
  assetKey: string;
}

/**
 * The background of a video post's generated thumbnail, or null (the plain template). A long article video uses the
 * picture chosen in the thumbnail picker (or the template, when that was chosen), else its blog post's generated cover
 * (1280x720); every other video the template.
 */
export async function thumbnailBackgroundFor(
  ctx: Ctx,
  post: Row | null | undefined,
): Promise<ThumbnailBackground | null> {
  if (!post || post.format !== 'long') return null;
  if (post.kind !== 'article' || typeof post.ref !== 'string') return null;
  // the owner's choice in the thumbnail picker comes first (absent on older posts)
  const choice = post.thumbnail_choice as { assetKey?: string; template?: boolean } | null | undefined;
  if (choice?.template) return null;
  if (choice?.assetKey) {
    const chosen = await backgroundAsset(ctx, choice.assetKey);
    if (chosen) return chosen;
  }
  const b = await one(
    ctx.pool,
    `SELECT content->'coverImage'->'generated'->>'assetKey' AS k FROM blog_posts WHERE slug=$1`,
    [post.ref],
  );
  return backgroundAsset(ctx, b?.k);
}

/** The stored 1280x720 asset of `k` as a thumbnail background, or null. */
async function backgroundAsset(ctx: Ctx, k: unknown): Promise<ThumbnailBackground | null> {
  if (typeof k !== 'string' || !BLOG_COVER_ASSET_KEY_RE.test(k)) return null;
  const a = await one(
    ctx.pool,
    `SELECT sha256, bytes FROM blog_cover_assets WHERE asset_key=$1 AND size='1280x720'`,
    [k],
  );
  if (!a) return null;
  return { assetKey: k, sha256: a.sha256, bytes: Number(a.bytes), path: thumbnailBackgroundPath(k) };
}

/** The in-process render: writes the background's bytes to `file` after checking them; null when anything is off. */
export async function writeThumbnailBackground(
  ctx: Ctx,
  ref: ThumbnailBackground,
  file: string,
): Promise<string | null> {
  try {
    const data = await readCoverAsset(ctx, ref.assetKey, '1280x720');
    if (!data || data.length !== ref.bytes) return null;
    if (createHash('sha256').update(data).digest('hex') !== ref.sha256) return null;
    await writeFile(file, data);
    return file;
  } catch (err) {
    ctx.log.warn({ err }, 'thumbnail background could not be read; the plain thumbnail is used');
    return null;
  }
}

/** Where a render's thumbnail came from, by its file name (the artifact name is the record). */
export function thumbnailSourceOf(
  artifacts: Record<string, unknown> | null | undefined,
): 'generated' | 'template' | null {
  const t = artifacts?.thumb;
  if (typeof t !== 'string' || !t) return null;
  return t.endsWith('.jpg') ? 'generated' : 'template';
}

/** The render a video post's YouTube upload uses: the one the owner approved (older posts pin it), else its revision's. */
export async function uploadRenderOf(ctx: Ctx, post: Row): Promise<Row | undefined> {
  return one(
    ctx.pool,
    post.approved_render_id
      ? 'SELECT * FROM video_renders WHERE id=$1'
      : 'SELECT * FROM video_renders WHERE post_id=$1 AND revision=$2',
    post.approved_render_id ? [post.approved_render_id] : [post.id, post.revision],
  );
}

/**
 * The picture of a video's cross-post on the networks that upload one (Bluesky, LinkedIn): the generated thumbnail of
 * the render YouTube got, when it has one and the file is here. Undefined otherwise: the stock cover, as before.
 */
export async function crossPostThumbnail(ctx: Ctx, videoPostId: string): Promise<string | undefined> {
  const post = await one(ctx.pool, 'SELECT * FROM video_posts WHERE id=$1', [videoPostId]);
  if (!post) return undefined;
  const render = await uploadRenderOf(ctx, post);
  const artifacts = (render?.artifacts ?? null) as Record<string, unknown> | null;
  if (!artifacts || thumbnailSourceOf(artifacts) !== 'generated') return undefined;
  const f = artifactPath(ctx, artifacts, 'thumb');
  return f && existsSync(f) ? f : undefined;
}

// ---- the Desk notice for a channel that may not set custom thumbnails

export const thumbnailNoticeKey = (channelId: string) => `youtube-thumbnail-unverified:${channelId}`;
export const THUMBNAIL_NOTICE = {
  title: 'Your YouTube channel is not verified',
  body: 'Your YouTube channel is not verified, so custom thumbnails are skipped. Verify it at youtube.com/verify with a phone code.',
} as const;
export const THUMBNAIL_NOTICE_SUBKIND = 'video_thumbnail_unverified';

const channelIdOf = (ch: Row | null | undefined) =>
  typeof ch?.account_id === 'string' && ch.account_id ? ch.account_id : 'youtube';

/**
 * YouTube refused a custom thumbnail (403): one open Desk item per channel (a repeat coalesces into it). Without a
 * platform team: one mail, once per channel. `alert` is the sweep's mail-once helper.
 */
export async function raiseThumbnailNotice(
  ctx: Ctx,
  ch: Row | null | undefined,
  alert: (ctx: Ctx, key: string, heading: string, reason: string) => Promise<boolean>,
): Promise<void> {
  const key = thumbnailNoticeKey(channelIdOf(ch));
  const raised = await notifyPlatformDesk(ctx, {
    subjectKey: key,
    kind: 'alert',
    subkind: THUMBNAIL_NOTICE_SUBKIND,
    title: THUMBNAIL_NOTICE.title,
    body: THUMBNAIL_NOTICE.body,
    data: { network: 'youtube' },
  });
  if (!raised) await alert(ctx, key, THUMBNAIL_NOTICE.title, THUMBNAIL_NOTICE.body);
}

/** A custom thumbnail was set: the channel's notice (if open) closes. */
export async function closeThumbnailNotice(ctx: Ctx, ch: Row | null | undefined): Promise<void> {
  await closeDeskNotice(
    ctx,
    thumbnailNoticeKey(channelIdOf(ch)),
    undefined,
    'A custom thumbnail was set, so the channel is verified now.',
  );
}
