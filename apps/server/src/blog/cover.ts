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
 * THE choice of picture per network for a blog post. Used by the share sweep (social.ts), the YouTube upload (sweep.ts)
 * and the approval screens (DTOs), so what the owner sees is what is sent.
 */
export function imageForNetwork(origin: string, cover: CoverRef, target: CoverTarget): NetworkImage {
  const source = validKey(cover.composed?.assetKey)
    ? 'composed'
    : validKey(cover.generated?.assetKey)
      ? 'generated'
      : 'stock';
  switch (target) {
    case 'youtube':
      // only the branded image replaces the video's own thumbnail (a raw background never does)
      return source === 'composed'
        ? { target, source, size: '1280x720', url: coverUrl(origin, cover, '1280x720') }
        : { target, source: 'video', size: null, url: null };
    case 'instagram':
      // video only: the square image is made and stored, not sent
      return { target, source: 'video', size: null, url: null };
    default:
      // the blog page and the link-card networks
      return { target, source, size: '1200x630', url: coverUrl(origin, cover, '1200x630') };
  }
}

/** The square branded image (stored, shown to the owner, not posted anywhere yet), or null. */
export function squareImageUrl(origin: string, cover: CoverRef): string | null {
  return validKey(cover.composed?.assetKey)
    ? coverUrl(origin, { defaultKey: cover.defaultKey, composed: cover.composed }, '1080x1080')
    : null;
}

/** `<assetKey>-<size>.png` -> its parts, or null. The only parser of a generated cover's file name. */
export function parseCoverAssetFile(file: string): { assetKey: string; size: BlogCoverSize } | null {
  if (typeof file !== 'string' || file.length > 100) return null;
  const m = BLOG_COVER_ASSET_FILE_RE.exec(file);
  return m ? { assetKey: m[1] as string, size: m[2] as BlogCoverSize } : null;
}
