import { z } from 'zod';
import { ArtDirectionSchema } from '../blog/art-direction.ts';
import { BLOG_API_SCOPES, BLOG_COVER_KEYS, SOCIAL_CHANNEL_NETWORKS } from '../blog/constants.ts';
import {
  BlogComposedCoverSchema,
  BlogContentSchema,
  BlogSlugSchema,
  BlogStoredCoverSchema,
  ManualBlogContentSchema,
} from '../blog/schema.ts';
import { AnySocialPostContentSchema, SOCIAL_POST_KINDS } from '../blog/social-post.ts';
import { TOPIC_LIMITS, TopicAreaSchema } from '../blog/topic.ts';
import { defineEvent, Id, IsoDate } from './define.ts';

/** The sha256 (hex) of a carried-over bundle's manifest: which bundle an imported item came from. */
const BundleId = z.string().regex(/^[0-9a-f]{64}$/);

/** Who wrote a post: a platform API key, or a super admin typing in the platform UI. */
export const BlogOriginSchema = z.object({
  apiKeyId: Id.optional(),
  userId: Id.optional(),
  /** A platform job (no key, no person): the server-side blog writer. */
  system: z.literal('blog-writer').optional(),
});

/** The writer shape parses first (so every stored writer payload is unchanged); a hand-written article may be looser. */
export const BlogEventContentSchema = BlogContentSchema.or(ManualBlogContentSchema);

const SettingsChange = z.object({
  enabled: z.boolean().optional(),
  /** From this instant posts auto-publish after the hold; before it every post waits for the owner. `null`: never auto-publish. */
  autoPublishFrom: IsoDate.nullable().optional(),
  holdHours: z.number().int().min(0).max(168).optional(),
  digestEnabled: z.boolean().optional(),
});

export const blogEvents = [
  defineEvent(
    'BlogPostSubmitted',
    z.object({
      postId: Id,
      content: BlogEventContentSchema,
      contentHash: z.string(),
      origin: BlogOriginSchema,
      /** `in_review` for API submissions; `draft` for a super admin's own first save. */
      status: z.enum(['draft', 'in_review']),
      /** Content-check findings (suspicious links, ...) that keep the post from auto-publishing. */
      warnings: z.array(z.string()).default([]),
      /** A launch-set article pre-loaded by the `blog-launch-2026-10` data migration: never shared to social networks, never in the digest. */
      launch: z.boolean().optional(),
      /** The queued research topic this article answers (`blog_topics.id`); absent for the rotation and for hand-written posts. */
      topicId: Id.optional(),
      /** Present on an article a person wrote in the platform UI: its byline. Absent on every writer post. */
      manual: z.object({ authorName: z.string().min(1).max(80) }).optional(),
    }),
  ),
  defineEvent(
    'BlogPostRevised',
    z.object({
      postId: Id,
      content: BlogEventContentSchema,
      contentHash: z.string(),
      by: BlogOriginSchema,
      /** A rejected or draft post goes back to review when revised. */
      resubmit: z.boolean().default(true),
      warnings: z.array(z.string()).default([]),
      /** A hand-written article: a new byline and, for an article never published, a new slug. */
      authorName: z.string().min(1).max(80).optional(),
      slug: BlogSlugSchema.optional(),
    }),
  ),
  defineEvent(
    'BlogPostPublished',
    z.object({ postId: Id, auto: z.boolean(), by: BlogOriginSchema.optional() }),
  ),
  /**
   * A published article carried over from an older install (`blog-bundle-import`, docs/SELF-HOSTING.md). It keeps its
   * id, slug and dates (the projector inserts them from here, not from the event's own time), so existing URLs and social
   * links resolve. Always projected with `launch`: never shared again, never in the digest, no video drafted.
   */
  defineEvent(
    'BlogPostImported',
    z.object({
      postId: Id,
      content: BlogEventContentSchema,
      contentHash: z.string().regex(/^[0-9a-f]{64}$/),
      /** The super admin who ran the import. */
      origin: z.object({ userId: Id }),
      /** A hand-written article's byline; absent on writer posts (their byline is `BLOG_AUTHOR`). */
      manual: z.object({ authorName: z.string().min(1).max(80) }).optional(),
      /** The post was a launch-set article on the old install. */
      wasLaunch: z.boolean(),
      createdAt: IsoDate,
      updatedAt: IsoDate,
      publishedAt: IsoDate,
      bundle: BundleId,
    }),
  ),
  defineEvent('BlogPostRejected', z.object({ postId: Id, reason: z.string().min(1).max(2000), by: Id })),
  defineEvent(
    'BlogPostUnpublished',
    z.object({
      postId: Id,
      by: Id,
      /** A hand-written article goes back to a draft (its address answers 404); a writer post becomes `unpublished` (410). */
      toDraft: z.boolean().optional(),
    }),
  ),
  defineEvent('BlogSettingsChanged', z.object({ change: SettingsChange, by: Id })),
  /** The super admin changed the blog writer's settings (the values are summarised, never secrets). */
  defineEvent('BlogWriterSettingsChanged', z.object({ change: z.record(z.string(), z.unknown()), by: Id })),
  defineEvent(
    'ApiKeyCreated',
    z.object({
      keyId: Id,
      name: z.string().min(1).max(100),
      scopes: z.array(z.enum(BLOG_API_SCOPES)).min(1),
      prefix: z.string().min(4).max(16),
      expiresAt: IsoDate.nullable().optional(),
      by: Id,
    }),
  ),
  // ---- the research-topic queue (docs/design/ceo-blog-topics.md). Stream `blog-topics`; no organization anywhere.
  /**
   * A research question joined the writer's queue. Strict on purpose: a question, an area and a bucket, and nowhere to
   * put source material. Customer-origin topics are appended by the hand-off with the system actor and no causation id.
   */
  defineEvent(
    'BlogTopicQueued',
    z.strictObject({
      topicId: Id,
      question: z.string().min(TOPIC_LIMITS.questionMin).max(TOPIC_LIMITS.questionMax),
      area: TopicAreaSchema,
      origin: z.enum(['platform', 'customer']),
    }),
  ),
  /** The writer took the topic for a run (a run takes it for one attempt). */
  defineEvent('BlogTopicWriting', z.object({ topicId: Id, runId: Id })),
  /** The run failed for a technical reason: the topic is queued again, or declined after the second attempt. */
  defineEvent('BlogTopicReleased', z.object({ topicId: Id, runId: Id, reason: z.string().max(500) })),
  /** The writer found no public sources for the question (its `problem` field). */
  defineEvent(
    'BlogTopicDeclined',
    z.object({ topicId: Id, reason: z.string().max(500), runId: Id.nullable() }),
  ),
  /** A super admin removed the topic from the queue (or it was withdrawn with a customer's consent). */
  defineEvent(
    'BlogTopicRejected',
    z.object({ topicId: Id, reason: z.string().min(1).max(500), by: Id.nullable() }),
  ),
  /** The question is already covered by a published post (`postId`) or by another queued topic (`ofTopicId`). */
  defineEvent(
    'BlogTopicDuplicate',
    z.object({ topicId: Id, postId: Id.optional(), ofTopicId: Id.optional() }),
  ),
  /** A super admin moved a queued topic to the front of the queue. */
  defineEvent('BlogTopicMoved', z.object({ topicId: Id, by: Id })),
  defineEvent('ApiKeyRevoked', z.object({ keyId: Id, by: Id })),
  defineEvent(
    'UserDigestPreferenceSet',
    z.object({ userId: Id, optedIn: z.boolean(), via: z.enum(['signup', 'invite', 'settings', 'link']) }),
  ),
  defineEvent(
    'BlogDigestSent',
    z.object({
      digestId: z.string(),
      cutoff: IsoDate,
      postIds: z.array(Id),
      recipients: z.number().int().nonnegative(),
    }),
  ),
  defineEvent('BlogDigestSkipped', z.object({ digestId: z.string(), reason: z.string() })),
  defineEvent(
    'SocialChannelConnected',
    z.object({ network: z.enum(SOCIAL_CHANNEL_NETWORKS), accountName: z.string().max(200), by: Id }),
  ),
  defineEvent('SocialChannelDisconnected', z.object({ network: z.enum(SOCIAL_CHANNEL_NETWORKS), by: Id })),
  // ---- social posts that are not articles (a release announcement). Stream `social-post-<postId>`.
  defineEvent(
    'SocialPostSubmitted',
    z.object({
      postId: Id,
      kind: z.enum(SOCIAL_POST_KINDS),
      /** For a release: its version. One post per kind and ref. */
      ref: z.string().min(1).max(100),
      content: AnySocialPostContentSchema,
      origin: BlogOriginSchema,
      status: z.enum(['draft', 'in_review']),
      /** The checked art-direction brief (release drafts). Absent on every older post and on video cross-posts. */
      artDirection: ArtDirectionSchema.optional(),
    }),
  ),
  defineEvent(
    'SocialPostRevised',
    z.object({ postId: Id, content: AnySocialPostContentSchema, by: BlogOriginSchema }),
  ),
  /** An approved release announcement carried over from an older install (`blog-bundle-import`); its shares were sent there. */
  defineEvent(
    'SocialPostImported',
    z.object({
      postId: Id,
      kind: z.literal('release'),
      ref: z.string().min(1).max(100),
      content: AnySocialPostContentSchema,
      origin: z.object({ userId: Id }),
      createdAt: IsoDate,
      approvedAt: IsoDate,
      bundle: BundleId,
    }),
  ),
  /** A draft goes to the super admin's review queue. */
  defineEvent('SocialPostReviewRequested', z.object({ postId: Id, by: Id })),
  /** Always a person: a release post never publishes by itself. */
  defineEvent('SocialPostApproved', z.object({ postId: Id, by: Id })),
  defineEvent('SocialPostRejected', z.object({ postId: Id, reason: z.string().min(1).max(2000), by: Id })),
  defineEvent(
    'SocialShareSucceeded',
    z.object({
      postId: Id,
      network: z.enum(SOCIAL_CHANNEL_NETWORKS),
      externalId: z.string(),
      url: z.string().nullable(),
    }),
  ),
  defineEvent(
    'SocialShareFailed',
    z.object({
      postId: Id,
      network: z.enum(SOCIAL_CHANNEL_NETWORKS),
      error: z.string().max(500),
      final: z.boolean(),
    }),
  ),
  /** A generated cover was chosen for the post (`generated`), or cleared (`null`: the stock cover again). */
  defineEvent(
    'BlogPostCoverChosen',
    z.object({ postId: Id, generated: BlogStoredCoverSchema.nullable(), by: BlogOriginSchema }),
  ),
  /**
   * The post uses a stock cover (`key`) instead of its generated picture. The picture and its candidates are kept aside
   * (projection: `blog_posts.cover_parked`) so they can be chosen again; `keep` is the brief-only cover that stays in
   * the content (null: the post has no brief).
   */
  defineEvent(
    'BlogPostStockCoverChosen',
    z.object({
      postId: Id,
      key: z.enum(BLOG_COVER_KEYS),
      keep: BlogStoredCoverSchema.nullable(),
      by: BlogOriginSchema,
    }),
  ),
  /**
   * New cover pictures were asked for from the cover picker (audit only; the image job row is operational). `subject` is
   * where the request was made; `blogPostId` is the post whose pictures are made. `brief`: an edited brief, or null.
   */
  defineEvent(
    'CoverRegenerationRequested',
    z.object({
      subject: z.object({ kind: z.enum(['blog', 'video']), id: Id }),
      blogPostId: Id,
      brief: ArtDirectionSchema.nullable(),
      by: Id,
    }),
  ),
  /** The branded (composed) image of a post was recorded (`composed`), or removed (`null`). */
  defineEvent(
    'BlogPostCoverComposed',
    z.object({
      postId: Id,
      composed: BlogComposedCoverSchema.nullable(),
      /** Why it was removed; absent when recorded. */
      reason: z.enum(['title_changed', 'background_changed', 'removed']).optional(),
      by: BlogOriginSchema,
    }),
  ),
];
