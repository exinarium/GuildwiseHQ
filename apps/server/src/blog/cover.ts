import {
  BLOG_COVER_ASSET_FILE_RE,
  BLOG_COVER_ASSET_KEY_RE,
  type BlogCoverSize,
  type CoverTarget,
  type NetworkImage,
  type SocialChannelNetwork,
} from '@aom/shared';

/** What a cover URL needs: the stock key and, optionally, a generated cover and a branded (composed) image. */
export interface CoverRef {
  defaultKey: string;
  /** A cover made from a brief has no picture yet (no `assetKey`): the stock cover is used. */
  generated?: { assetKey?: string | undefined } | undefined;
  composed?: { assetKey: string } | undefined;
}

const validKey = (k: string | undefined): k is string => !!k && BLOG_COVER_ASSET_KEY_RE.test(k);

/** The composed (branded) image's asset key, or null. THE reader of a post's composed key. */
export const composedKeyOf = (cover: CoverRef): string | null => {
  const key = cover.composed?.assetKey;
  return validKey(key) ? key : null;
};

/**
 * The one place that builds a cover URL: the composed (branded) asset of `size` when the cover has one, else the
 * generated asset, else the stock cover of `defaultKey` (exactly the URL every page used before generated covers existed).
 */
export function coverUrl(origin: string, cover: CoverRef, size: BlogCoverSize = '1200x630'): string {
  const key = [cover.composed?.assetKey, cover.generated?.assetKey].find(validKey);
  return key ? `${origin}/blog/cover/g/${key}-${size}.png` : `${origin}/blog/cover/${cover.defaultKey}.png`;
}

/** Instagram is square; every other network gets the 1200x630 card. */
export const socialCoverSize = (n: SocialChannelNetwork): BlogCoverSize =>
  n === 'instagram' ? '1080x1080' : '1200x630';

/**
 * THE choice of picture per network for a blog post. Used by the share sweep (social.ts) and the approval screens (DTOs), so what the owner sees is what is sent.
 */
export function imageForNetwork(origin: string, cover: CoverRef, target: CoverTarget): NetworkImage {
  const source = validKey(cover.composed?.assetKey)
    ? 'composed'
    : validKey(cover.generated?.assetKey)
      ? 'generated'
      : 'stock';
  switch (target) {
    case 'youtube':
      // a video always goes out with its own thumbnail (the render composes it from the same background with a short
      // title, or the plain template), never the blog post's branded image
      return { target, source: 'video', size: null, url: null };
    case 'instagram':
      // Instagram gets the video; the square branded image is the Reel cover of the article's Short
      // (video/instagram-cover.ts), not a picture of its own
      return { target, source: 'video', size: null, url: null };
    default:
      // the blog page and the link-card networks
      return { target, source, size: '1200x630', url: coverUrl(origin, cover, '1200x630') };
  }
}

/**
 * The square branded image, or null. It is shown to the owner and used as the Instagram Reel cover of the article's
 * Short (video/instagram-cover.ts).
 */
export function squareImageUrl(origin: string, cover: CoverRef): string | null {
  const key = composedKeyOf(cover);
  return key
    ? coverUrl(origin, { defaultKey: cover.defaultKey, composed: { assetKey: key } }, '1080x1080')
    : null;
}

/** `<assetKey>-<size>.png` -> its parts, or null. The only parser of a generated cover's file name. */
export function parseCoverAssetFile(file: string): { assetKey: string; size: BlogCoverSize } | null {
  if (typeof file !== 'string' || file.length > 100) return null;
  const m = BLOG_COVER_ASSET_FILE_RE.exec(file);
  return m ? { assetKey: m[1] as string, size: m[2] as BlogCoverSize } : null;
}

const COVER_JPEG_FILE_RE = /^([0-9a-f]{64})-1080x1080\.jpg$/;

/**
 * `<assetKey>-1080x1080.jpg` -> the asset key, or null. Only the square has a JPEG copy (Instagram takes JPEG covers
 * only); every other `.jpg` name is refused.
 */
export function parseCoverJpegFile(file: string): { assetKey: string } | null {
  if (typeof file !== 'string' || file.length > 100) return null;
  const m = COVER_JPEG_FILE_RE.exec(file);
  return m ? { assetKey: m[1] as string } : null;
}

/** The public JPEG of the composed square that Meta fetches as the Instagram Reel cover. */
export const instagramCoverJpegUrl = (origin: string, key: string): string =>
  `${origin}/blog/cover/g/${key}-1080x1080.jpg`;

/** The square PNG the owner sees as the Reel cover on the approval screen (same pixels as the JPEG). */
export const instagramCoverPreviewPath = (key: string): string => `/blog/cover/g/${key}-1080x1080.png`;

/** The stored 1280x720 asset of `key` as a path on this server (the thumbnail background). */
export const thumbnailBackgroundPath = (key: string): string => `/blog/cover/g/${key}-1280x720.png`;
