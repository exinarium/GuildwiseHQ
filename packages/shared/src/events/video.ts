import { z } from 'zod';
import { VideoPostMetaSchema, VideoThumbnailSchema } from '../video/post.ts';
import { VIDEO_DESTINATIONS, VideoCaptionsSchema, VideoDestinationOptionsSchema } from '../video/schedule.ts';
import { VIDEO_FORMATS, VIDEO_KINDS, VideoScriptSchema } from '../video/schema.ts';
import { BlogOriginSchema } from './blog.ts';
import { defineEvent, Id, IsoDate } from './define.ts';

/**
 * The YouTube push. Streams `video-<postId>` (posts) and `video-topics` / `video-settings`. Renders and the upload are
 * operational (tables `video_renders`, `social_shares`), only the owner's decisions and the drafts are events.
 */
export const videoEvents = [
  defineEvent(
    'VideoPostSubmitted',
    z.object({
      postId: Id,
      kind: z.enum(VIDEO_KINDS),
      format: z.enum(VIDEO_FORMATS),
      /** Article slug, release version, topic id or `lib:<slug>`. One post per kind, ref and format. */
      ref: z.string().min(1).max(120),
      /** A Short points at its long video. */
      parentId: Id.optional(),
      /** Null for a library video: the recorded help video is the artifact. */
      script: VideoScriptSchema.nullable(),
      meta: VideoPostMetaSchema,
      origin: BlogOriginSchema,
      status: z.enum(['draft', 'in_review']),
      /** Default captions per destination from the drafter (optional; the owner edits them when scheduling). */
      captions: VideoCaptionsSchema.optional(),
      /** The checked art-direction brief for the thumbnail (no picture yet). Absent on every older draft. */
      thumbnail: VideoThumbnailSchema.optional(),
    }),
  ),
  /**
   * A video already published on an older install (`blog-bundle-import`). Projected `approved` with no script and no slot:
   * nothing renders it. `destinations` are exactly the networks it was sent to, and the import inserts a `sent` share row
   * for each, so the publisher never queues it again.
   */
  defineEvent(
    'VideoPostImported',
    z.object({
      postId: Id,
      kind: z.enum(VIDEO_KINDS),
      format: z.enum(VIDEO_FORMATS),
      ref: z.string().min(1).max(120),
      parentId: Id.optional(),
      meta: VideoPostMetaSchema,
      destinations: z.array(z.enum(VIDEO_DESTINATIONS)).min(1),
      origin: z.object({ userId: Id }),
      createdAt: IsoDate,
      approvedAt: IsoDate,
      bundle: z.string().regex(/^[0-9a-f]{64}$/),
    }),
  ),
  /** An edit. `rerender`: the render changes (new revision, new render); else only metadata changed. */
  defineEvent(
    'VideoPostRevised',
    z.object({
      postId: Id,
      script: VideoScriptSchema.nullable(),
      meta: VideoPostMetaSchema,
      revision: z.number().int().min(1),
      rerender: z.boolean(),
      by: BlogOriginSchema,
    }),
  ),
  /**
   * Always a person. Scheduling a post is approving it: `renderId` is absent now (nothing is rendered before the owner
   * approves the script; the worker uses the render of the post's revision) and present on older events.
   */
  defineEvent('VideoPostApproved', z.object({ postId: Id, renderId: Id.optional(), by: Id })),
  /**
   * The slot of an approved post (appended right after `VideoPostApproved`, and again for a move, a swap, a slip by the
   * system or a re-flow). `mode` `now`: published as soon as it is rendered.
   */
  defineEvent(
    'VideoPostScheduled',
    z.object({
      postId: Id,
      slotAt: z.iso.datetime(),
      mode: z.enum(['slot', 'now']),
      destinations: z.array(z.enum(VIDEO_DESTINATIONS)).min(1),
      captions: VideoCaptionsSchema.optional(),
      destinationOptions: VideoDestinationOptionsSchema.optional(),
      reason: z.enum(['approved', 'moved', 'slipped', 'reflow', 'migrated']),
      by: z.union([Id, z.literal('system')]),
    }),
  ),
  /** Back to review: refused once any destination has the video or is posting. */
  defineEvent(
    'VideoPostUnscheduled',
    z.object({ postId: Id, reason: z.string().max(500).optional(), by: Id }),
  ),
  /** The owner asked for a preview render of the current revision (audit only; the render row is operational). */
  defineEvent('VideoPreviewRequested', z.object({ postId: Id, revision: z.number().int().min(1), by: Id })),
  defineEvent('VideoPostRejected', z.object({ postId: Id, reason: z.string().min(1).max(2000), by: Id })),
  /**
   * The owner chose the thumbnail background of a video: one of its article's generated pictures (`assetKey`) or the
   * plain template. Used from the next render. Absent on every older post (the article's cover, as before).
   */
  defineEvent(
    'VideoThumbnailChosen',
    z.object({
      postId: Id,
      choice: z.union([
        z.strictObject({ assetKey: z.string().regex(/^[0-9a-f]{64}$/) }),
        z.strictObject({ template: z.literal(true) }),
      ]),
      by: Id,
    }),
  ),
  /** YouTube kept the uploaded video private although another privacy was requested (the audit is missing). */
  defineEvent('VideoUploadLockedPrivate', z.object({ postId: Id, videoId: z.string().max(40) })),
  /** An Instagram rejection (ProcessingFailedError) or a check before posting a re-rendered file: the file was checked against the Reels rules. */
  defineEvent(
    'VideoFileChecked',
    z.object({
      postId: Id,
      network: z.literal('instagram'),
      renderId: Id,
      passed: z.boolean(),
      failed: z.array(z.object({ rule: z.string().max(40), message: z.string().max(300) })).max(20),
      outcome: z.enum(['needs_rerender', 'one_more_attempt', 'check_failed', 'preflight_ok', 'reels_copy']),
    }),
  ),
  /** The owner asked for a render or an upload to be tried again, or said a locked upload was dealt with. */
  defineEvent(
    'VideoRetryRequested',
    z.object({
      postId: Id,
      what: z.enum(['render', 'upload', 'resolve-locked', 'rerender']),
      by: Id,
      /** rerender: the destination that is retried once the new render is done. */
      network: z.enum(VIDEO_DESTINATIONS).optional(),
      /** rerender: the new revision of the approved post (its render is the new file). Events without it are older and change nothing. */
      revision: z.number().int().min(2).optional(),
    }),
  ),
  defineEvent(
    'VideoSettingsChanged',
    z.object({
      change: z.record(z.string(), z.unknown()),
      by: Id,
    }),
  ),
  defineEvent(
    'VideoTopicQueued',
    z.object({
      topicId: Id,
      title: z.string().min(1).max(200),
      brief: z.string().max(800),
      origin: z.enum(['platform', 'writer']),
      by: Id.nullable(),
    }),
  ),
  /** A writer run took the topic. */
  defineEvent('VideoTopicTaken', z.object({ topicId: Id })),
  /** The run failed: the topic is queued again (after two failures it is rejected). */
  defineEvent('VideoTopicReleased', z.object({ topicId: Id, reason: z.string().max(500).optional() })),
  defineEvent(
    'VideoTopicRejected',
    z.object({ topicId: Id, reason: z.string().min(1).max(500), by: Id.nullable() }),
  ),
  defineEvent('VideoTopicMoved', z.object({ topicId: Id, by: Id })),
  // ---- render job API (R16): stream `render-worker-<id>`, platform audit `always`
  /** The super admin added a remote render worker; only the sha256 of its `aomv_` token is kept (shown once). */
  defineEvent(
    'RenderWorkerAdded',
    z.object({
      workerId: Id,
      name: z.string().min(1).max(80),
      tokenHash: z.string().regex(/^[0-9a-f]{64}$/),
      by: Id,
    }),
  ),
  /** The worker's token stops working at once (401 on its next request). */
  defineEvent('RenderWorkerRevoked', z.object({ workerId: Id, by: Id })),
] as const;
