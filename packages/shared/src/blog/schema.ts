import { z } from 'zod';
import { ArtDirectionSchema } from './art-direction.ts';
import {
  BLOG_COVER_ASSET,
  BLOG_COVER_ASSET_KEY_RE,
  BLOG_COVER_KEYS,
  BLOG_LIMITS,
  BLOG_TAG_KEYS,
  HASHTAG_RE,
  MANUAL_POST_LIMITS,
  SOCIAL_LIMITS,
  SOCIAL_NETWORKS,
  type SocialNetwork,
} from './constants.ts';
import { cleanTags, graphemeCount } from './social-text.ts';

/** `^[a-z0-9]+(-[a-z0-9]+)*$`, 3-80 chars. */
export const BlogSlugSchema = z
  .string()
  .min(3)
  .max(80)
  .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, 'lowercase letters, digits and single dashes');

const httpUrl = z
  .string()
  .max(2000)
  .refine((u) => {
    try {
      const x = new URL(u);
      return x.protocol === 'http:' || x.protocol === 'https:';
    } catch {
      return false;
    }
  }, 'must be an http(s) URL');

export const BlogSourceSchema = z.object({
  title: z.string().min(1).max(200),
  url: httpUrl,
  accessedAt: z.string().max(40).optional(),
});

/** One hashtag as typed: a leading `#` is dropped, the rest must be a word (letters, digits, underscore). */
export const HashtagSchema = z
  .string()
  .trim()
  .transform((t) => t.replace(/^[#＃]/, ''))
  .pipe(
    z
      .string()
      .regex(HASHTAG_RE, 'a hashtag is one word: letters, digits and underscores, starting with a letter'),
  );

/** Hashtags per network, stored without `#`. Counts are capped by `SOCIAL_LIMITS` (the minimum is only a goal). */
export const SocialHashtagsSchema = z
  .object({
    facebook: z.array(HashtagSchema).max(SOCIAL_LIMITS.facebook.tags[1]),
    linkedin: z.array(HashtagSchema).max(SOCIAL_LIMITS.linkedin.tags[1]),
    x: z.array(HashtagSchema).max(SOCIAL_LIMITS.x.tags[1]),
    bluesky: z.array(HashtagSchema).max(SOCIAL_LIMITS.bluesky.tags[1]),
  })
  .partial()
  .refine((h) => Object.values(h).every((l) => !l || cleanTags(l).length === l.length), {
    message: 'duplicate hashtag',
  });

/**
 * The caption of each network. `hashtags` is optional: a caption written before it existed carries its tags inline and
 * is posted as it is. X and Bluesky: the caption and its hashtags must fit `SOCIAL_LIMITS.<network>.total` together.
 */
export const SocialCaptionsSchema = z
  .object({
    facebookText: z.string().max(SOCIAL_LIMITS.facebook.text).optional(),
    linkedinText: z.string().max(SOCIAL_LIMITS.linkedin.text).optional(),
    xText: z.string().max(1000).optional(),
    blueskyText: z.string().max(2000).optional(),
    hashtags: SocialHashtagsSchema.optional(),
  })
  .superRefine((c, ctx) => {
    for (const [network, key] of [
      ['x', 'xText'],
      ['bluesky', 'blueskyText'],
    ] as const) {
      const text = c[key];
      if (text === undefined) continue;
      const tags = cleanTags(c.hashtags?.[network]);
      const used =
        graphemeCount(text.trim().replace(/\s+/g, ' ')) + tags.reduce((n, t) => n + 2 + graphemeCount(t), 0);
      const max = SOCIAL_LIMITS[network].total;
      if (used > max)
        ctx.addIssue({
          code: 'custom',
          path: [key],
          message: `${network === 'x' ? 'X' : 'Bluesky'} caption with its hashtags is ${used} characters; the limit is ${max}`,
        });
    }
  });
export type SocialCaptions = z.infer<typeof SocialCaptionsSchema>;
/** Fewer hashtags than the network's goal (a hint for editors and the writer, not an error). */
export function hashtagShortfalls(c: SocialCaptions): SocialNetwork[] {
  return SOCIAL_NETWORKS.filter((n) => (c.hashtags?.[n]?.length ?? 0) < SOCIAL_LIMITS[n].tags[0]);
}

const CoverAssetKey = z
  .string()
  .regex(BLOG_COVER_ASSET_KEY_RE, 'a cover asset key is 64 lowercase hex characters');
/** A generated cover: the key of its stored images, how it was made and the other images it was chosen from. */
export const BlogGeneratedCoverSchema = z.object({
  assetKey: CoverAssetKey,
  prompt: z.string().trim().min(1).max(2000),
  style: z.string().trim().min(1).max(100),
  candidates: z
    .array(CoverAssetKey)
    .max(BLOG_COVER_ASSET.candidatesMax)
    .refine((l) => new Set(l).size === l.length, 'duplicate candidate')
    .optional(),
});
export type BlogGeneratedCover = z.infer<typeof BlogGeneratedCoverSchema>;

/**
 * The stored shape of a generated cover (content, events, read model). A cover made from a brief has no picture yet,
 * so `assetKey` is optional here and `brief` may be present. The input shape (`BlogGeneratedCoverSchema`) stays strict.
 */
export const BlogStoredCoverSchema = BlogGeneratedCoverSchema.extend({
  assetKey: CoverAssetKey.optional(),
  brief: ArtDirectionSchema.optional(),
});
export type BlogStoredCover = z.infer<typeof BlogStoredCoverSchema>;

/** The branded image of a post: the composition of a background with its title and the brand mark. */
export const BlogComposedCoverSchema = z.object({
  /** Cover asset (three PNGs in blog_cover_assets). */
  assetKey: CoverAssetKey,
  /** The background under the overlay (the generated cover's key); null: the plain brand background. */
  backgroundKey: CoverAssetKey.nullable(),
  /** The post title the headline was made from: a later title change removes the image. */
  title: z.string().min(1).max(BLOG_LIMITS.titleMax),
});
export type BlogComposedCover = z.infer<typeof BlogComposedCoverSchema>;

/**
 * Where the branded image of a post stands. none: nothing to compose (no generated background, or rejected); queued:
 * waits for a render worker; running: a worker is composing it; failed: three tries failed in a row, tried again by
 * itself at `retryAt` or at once with "Try again"; composed: made for the current title and background.
 */
export const BLOG_COMPOSITION_STATES = ['none', 'queued', 'running', 'failed', 'composed'] as const;
export type BlogCompositionState = (typeof BLOG_COMPOSITION_STATES)[number];

export const BlogCompositionStatusSchema = z.object({
  state: z.enum(BLOG_COMPOSITION_STATES),
  /** failed: why the last try failed; queued after a failed try: the last error. One line, at most 480 characters. */
  error: z.string().nullable(),
  /** failed: when it is tried again by itself. */
  retryAt: z.iso.datetime().nullable(),
});
export type BlogCompositionStatus = z.infer<typeof BlogCompositionStatusSchema>;

export const BlogContentSchema = z.object({
  slug: BlogSlugSchema,
  title: z.string().min(BLOG_LIMITS.titleMin).max(BLOG_LIMITS.titleMax),
  summary: z.string().min(BLOG_LIMITS.summaryMin).max(BLOG_LIMITS.summaryMax),
  bodyMarkdown: z.string().min(BLOG_LIMITS.bodyMin).max(BLOG_LIMITS.bodyMax),
  coverImage: z.object({
    defaultKey: z.enum(BLOG_COVER_KEYS),
    alt: z.string().min(5).max(200),
    /** Optional generated cover; absent: the stock cover of `defaultKey` everywhere. */
    generated: BlogStoredCoverSchema.optional(),
  }),
  tags: z.array(z.enum(BLOG_TAG_KEYS)).min(1).max(BLOG_LIMITS.tagsMax),
  sources: z.array(BlogSourceSchema).max(BLOG_LIMITS.sourcesMax).default([]),
  seo: z
    .object({
      metaTitle: z.string().max(60).optional(),
      metaDescription: z.string().max(160).optional(),
      canonicalUrl: httpUrl.optional(),
      noindex: z.boolean().optional(),
    })
    .default({}),
  social: SocialCaptionsSchema.default({}),
  aiDisclosure: z
    .object({ model: z.string().max(120).optional(), agentName: z.string().max(120).optional() })
    .default({}),
});
export type BlogContent = z.infer<typeof BlogContentSchema>;

/** Looser than `BlogContentSchema`, for an article a person wrote: no minimum of tags, a short body is fine. */
export const ManualBlogContentSchema = BlogContentSchema.extend({
  title: z.string().min(MANUAL_POST_LIMITS.titleMin).max(BLOG_LIMITS.titleMax),
  summary: z.string().min(MANUAL_POST_LIMITS.summaryMin).max(BLOG_LIMITS.summaryMax),
  bodyMarkdown: z.string().min(MANUAL_POST_LIMITS.bodyMin).max(BLOG_LIMITS.bodyMax),
  tags: z.array(z.enum(BLOG_TAG_KEYS)).max(BLOG_LIMITS.tagsMax),
});

/** The slug of a title: ASCII lowercase words joined by single dashes, 3-80 characters. */
export function slugifyTitle(title: string): string {
  let s = title
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (s.length > 80) {
    s = s.slice(0, 80);
    const cut = s.lastIndexOf('-');
    if (cut >= 3) s = s.slice(0, cut);
    s = s.replace(/-+$/g, '');
  }
  if (s.length < 3) s = s ? `post-${s}` : 'post';
  return s.length < 3 ? 'post' : s;
}
