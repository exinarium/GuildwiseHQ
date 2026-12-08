import {
  BLOG_COVER_ASSET_FILE_RE,
  BLOG_COVER_ASSET_KEY_RE,
  type BlogCoverSize,
  type SocialChannelNetwork,
} from '@aom/shared';

/** What a cover URL needs: the stock key and, optionally, a generated cover. */
export interface CoverRef {
  defaultKey: string;
  generated?: { assetKey?: string | undefined } | undefined;
}

/**
 * The one place that builds a cover URL: the generated asset of `size` when the cover has one, else the stock cover of
 * `defaultKey` (exactly the URL every page used before generated covers existed).
 */
export function coverUrl(origin: string, cover: CoverRef, size: BlogCoverSize = '1200x630'): string {
  const g = cover.generated;
  return g?.assetKey && BLOG_COVER_ASSET_KEY_RE.test(g.assetKey)
    ? `${origin}/blog/cover/g/${g.assetKey}-${size}.png`
    : `${origin}/blog/cover/${cover.defaultKey}.png`;
}

/** Instagram is square; every other network gets the 1200x630 card. */
export const socialCoverSize = (n: SocialChannelNetwork): BlogCoverSize =>
  n === 'instagram' ? '1080x1080' : '1200x630';

/** `<assetKey>-<size>.png` -> its parts, or null. The only parser of a generated cover's file name. */
export function parseCoverAssetFile(file: string): { assetKey: string; size: BlogCoverSize } | null {
  if (typeof file !== 'string' || file.length > 100) return null;
  const m = BLOG_COVER_ASSET_FILE_RE.exec(file);
  return m ? { assetKey: m[1] as string, size: m[2] as BlogCoverSize } : null;
}
