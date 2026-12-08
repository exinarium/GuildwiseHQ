import type { EventOf } from '@aom/shared';
import { exec } from '../db/sql.ts';
import type { Projector } from '../eventstore/types.ts';

/** video_posts (one row per kind, ref and format) and video_topics. Replay-safe: every statement is idempotent. */
export const videoPostProjectors: Record<string, Projector> = {
  VideoPostSubmitted: async (tx, e) => {
    const p = (e.event as EventOf<'VideoPostSubmitted'>).payload;
    await exec(
      tx,
      `INSERT INTO video_posts (id, kind, format, ref, parent_id, script, meta, title, revision, status, origin_user_id, origin_system, review_since, created_at, updated_at, submit_captions, thumbnail_brief)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,1,$9,$10,$11,$12,$13,$13,$14::jsonb,$15::jsonb)
       ON CONFLICT DO NOTHING`,
      [
        p.postId,
        p.kind,
        p.format,
        p.ref,
        p.parentId ?? null,
        p.script ? JSON.stringify(p.script) : null,
        JSON.stringify(p.meta),
        p.meta.title,
        p.status,
        p.origin.userId ?? null,
        p.origin.system ?? null,
        p.status === 'in_review' ? e.createdAt : null,
        e.createdAt,
        p.captions ? JSON.stringify(p.captions) : null,
        p.thumbnail ? JSON.stringify(p.thumbnail) : null,
      ],
    );
    // a tutorial written for a topic: the topic is done (its ref is the topic id)
    if (p.kind === 'tutorial')
      await exec(
        tx,
        `UPDATE video_topics SET status='drafted', post_id=$2, updated_at=$3
          WHERE id::text=$1 AND status IN ('queued','writing')`,
        [p.ref, p.postId, e.createdAt],
      );
  },
  /**
   * A video already published on an older install: approved, no script (nothing renders it), no slot, and only the
   * destinations it was sent to (each has a `sent` share row, so `createMissingUploads` adds nothing).
   */
  VideoPostImported: async (tx, e) => {
    const p = (e.event as EventOf<'VideoPostImported'>).payload;
    await exec(
      tx,
      `INSERT INTO video_posts (id, kind, format, ref, parent_id, script, meta, title, revision, status, origin_user_id,
         origin_system, review_since, approved_at, created_at, updated_at, destinations)
       VALUES ($1,$2,$3,$4,$5,NULL,$6,$7,1,'approved',$8,NULL,NULL,$9,$10,$9,$11::text[])
       ON CONFLICT (id) DO NOTHING`,
      [
        p.postId,
        p.kind,
        p.format,
        p.ref,
        p.parentId ?? null,
        JSON.stringify(p.meta),
        p.meta.title,
        p.origin.userId,
        p.approvedAt,
        p.createdAt,
        p.destinations,
      ],
    );
  },
  VideoPostRevised: async (tx, e) => {
    const p = (e.event as EventOf<'VideoPostRevised'>).payload;
    await exec(
      tx,
      `UPDATE video_posts SET script=$2, meta=$3, title=$4, revision=$5, updated_at=$6,
              status = CASE WHEN status='rejected' THEN 'in_review' ELSE status END,
              review_since = CASE WHEN status='rejected' THEN $6 ELSE review_since END,
              rejection_reason = NULL
        WHERE id=$1 AND status <> 'approved'`,
      [
        p.postId,
        p.script ? JSON.stringify(p.script) : null,
        JSON.stringify(p.meta),
        p.meta.title,
        p.revision,
        e.createdAt,
      ],
    );
  },
  /** A destination was rendered again: the approved post moves to a new revision (its own render, its own folder). */
  VideoRetryRequested: async (tx, e) => {
    const p = (e.event as EventOf<'VideoRetryRequested'>).payload;
    if (p.what !== 'rerender' || !p.revision) return;
    await exec(
      tx,
      `UPDATE video_posts SET revision=$2, approved_render_id=NULL, updated_at=$3
        WHERE id=$1 AND status='approved' AND revision < $2`,
      [p.postId, p.revision, e.createdAt],
    );
  },
  VideoPostApproved: async (tx, e) => {
    const p = (e.event as EventOf<'VideoPostApproved'>).payload;
    await exec(
      tx,
      `UPDATE video_posts SET status='approved', approved_render_id=$2, approved_at=COALESCE(approved_at,$3),
              rejection_reason=NULL, updated_at=$3
        WHERE id=$1 AND status <> 'approved'`,
      [p.postId, p.renderId ?? null, e.createdAt],
    );
  },
  VideoPostScheduled: async (tx, e) => {
    const p = (e.event as EventOf<'VideoPostScheduled'>).payload;
    await exec(
      tx,
      `UPDATE video_posts SET slot_at=$2, publish_mode=$3, destinations=$4::text[],
              captions = CASE WHEN $5::jsonb IS NULL THEN captions ELSE COALESCE(captions, '{}'::jsonb) || $5::jsonb END,
              destination_options = COALESCE($7::jsonb, destination_options), updated_at=$6,
              slipped_at = CASE WHEN $8::text = 'slipped' THEN $6::timestamptz WHEN $8::text = 'migrated' THEN slipped_at ELSE NULL END
        WHERE id=$1 AND status='approved'`,
      [
        p.postId,
        p.slotAt,
        p.mode,
        p.destinations,
        p.captions ? JSON.stringify(p.captions) : null,
        e.createdAt,
        p.destinationOptions ? JSON.stringify(p.destinationOptions) : null,
        p.reason,
      ],
    );
  },
  VideoPostUnscheduled: async (tx, e) => {
    const p = (e.event as EventOf<'VideoPostUnscheduled'>).payload;
    await exec(
      tx,
      `UPDATE video_posts SET status='in_review', slot_at=NULL, publish_mode=NULL, approved_render_id=NULL,
              approved_at=NULL, review_since=$2, updated_at=$2,
              destinations='{}', captions=NULL, destination_options=NULL
        WHERE id=$1 AND status='approved'`,
      [p.postId, e.createdAt],
    );
  },
  VideoPostRejected: async (tx, e) => {
    const p = (e.event as EventOf<'VideoPostRejected'>).payload;
    await exec(
      tx,
      `UPDATE video_posts SET status='rejected', rejection_reason=$2, updated_at=$3
        WHERE id=$1 AND status <> 'approved'`,
      [p.postId, p.reason, e.createdAt],
    );
  },
  VideoThumbnailChosen: async (tx, e) => {
    const p = (e.event as EventOf<'VideoThumbnailChosen'>).payload;
    await exec(
      tx,
      `UPDATE video_posts SET thumbnail_choice=$2::jsonb, updated_at=$3 WHERE id=$1 AND status <> 'approved'`,
      [p.postId, JSON.stringify(p.choice), e.createdAt],
    );
  },
  VideoTopicQueued: async (tx, e) => {
    const p = (e.event as EventOf<'VideoTopicQueued'>).payload;
    await exec(
      tx,
      `INSERT INTO video_topics (id, title, brief, origin, status, queued_at, sort_at, updated_at)
       VALUES ($1,$2,$3,$4,'queued',$5,$5,$5) ON CONFLICT DO NOTHING`,
      [p.topicId, p.title, p.brief, p.origin, e.createdAt],
    );
  },
  VideoTopicTaken: async (tx, e) => {
    const p = (e.event as EventOf<'VideoTopicTaken'>).payload;
    await exec(
      tx,
      `UPDATE video_topics SET status='writing', attempts=attempts+1, updated_at=$2 WHERE id=$1 AND status='queued'`,
      [p.topicId, e.createdAt],
    );
  },
  VideoTopicReleased: async (tx, e) => {
    const p = (e.event as EventOf<'VideoTopicReleased'>).payload;
    await exec(
      tx,
      `UPDATE video_topics
          SET status = CASE WHEN attempts >= 2 THEN 'rejected' ELSE 'queued' END,
              reason = COALESCE($2, reason), updated_at=$3
        WHERE id=$1 AND status='writing'`,
      [p.topicId, p.reason ?? null, e.createdAt],
    );
  },
  VideoTopicRejected: async (tx, e) => {
    const p = (e.event as EventOf<'VideoTopicRejected'>).payload;
    await exec(
      tx,
      `UPDATE video_topics SET status='rejected', reason=$2, updated_at=$3 WHERE id=$1 AND status IN ('queued','writing')`,
      [p.topicId, p.reason, e.createdAt],
    );
  },
  VideoTopicMoved: async (tx, e) => {
    const p = (e.event as EventOf<'VideoTopicMoved'>).payload;
    await exec(
      tx,
      `UPDATE video_topics SET sort_at = (SELECT COALESCE(min(sort_at), $2) - interval '1 second' FROM video_topics WHERE status='queued'),
              updated_at=$2 WHERE id=$1 AND status='queued'`,
      [p.topicId, e.createdAt],
    );
  },
  // render workers (R16): only the token's sha256 is kept; last_*, version and encoder* are written directly by the API
  RenderWorkerAdded: async (tx, e) => {
    const p = (e.event as EventOf<'RenderWorkerAdded'>).payload;
    await exec(
      tx,
      `INSERT INTO render_workers (id, name, token_hash, created_by, created_at) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT DO NOTHING`,
      [p.workerId, p.name, p.tokenHash, p.by, e.createdAt],
    );
  },
  RenderWorkerRevoked: async (tx, e) => {
    const p = (e.event as EventOf<'RenderWorkerRevoked'>).payload;
    await exec(tx, `UPDATE render_workers SET revoked_at=$2 WHERE id=$1 AND revoked_at IS NULL`, [
      p.workerId,
      e.createdAt,
    ]);
  },
};
