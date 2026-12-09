import { createHash, randomUUID } from 'node:crypto';
import {
  type ArtDirection,
  artDirectionPrompt,
  type BlogContent,
  type BlogStoredCover,
  IMAGE_DESK_SUBKIND,
  IMAGE_JOB_ATTEMPT_MAX_MS,
  IMAGE_JOB_CANDIDATES,
  IMAGE_JOB_FAILURE_STREAK,
  IMAGE_JOB_LEASE_MS,
  IMAGE_JOB_MAX_ATTEMPTS,
  IMAGE_JOB_QUEUE_TTL_MS,
  IMAGE_JOB_RETRY_WAIT_MS,
  IMAGE_WEIGHTS_WAIT_MS,
  type ImageFailReason,
} from '@aom/shared';
import { type CoverImages, setGeneratedCover, storeCoverAsset } from '../commands/blog-cover.ts';
import type { Ctx } from '../context.ts';
import { connectHeld } from '../db/pool.ts';
import { exec, one, type Row, rows } from '../db/sql.ts';
import { closeDeskNotice } from '../delivery/notices.ts';
import { badRequest, conflict } from '../errors.ts';
import { notifyPlatformDesk } from '../platform-team/desk.ts';
import { alertVideoOnce } from './sweep.ts';

/**
 * Image jobs: generated cover backgrounds made by a render worker, in a queue of their own (never a kind of video
 * render). Own table (`image_jobs`, operational like `video_renders`), own claim lock ('image-job-claim'), own lease and
 * heartbeat (IMAGE_JOB_* in @aom/shared). A video render queued or running never delays an image claim, and the other
 * way round. Results are stored as generated cover assets (`blog_cover_assets`); the first candidate becomes the post's
 * cover through the existing `BlogPostCoverChosen`. No new events.
 */

const CLAIM_LOCK = 'image-job-claim';
const STREAK_KEY = 'image_jobs:failure_streak';
const FAILING_SUBJECT = 'image_jobs_failing';

/** The brand style every derived brief uses (the 2.0 palette of the cover composition: deep ink-blue, lime accents). */
export const IMAGE_BRAND_STYLE = {
  style: 'brand',
  stylePrompt:
    'flat geometric illustration, soft gradients, deep ink-blue background with small lime accents, generous calm space on the left, subject centred so a square crop keeps it',
  negativePrompt:
    'text, letters, words, numbers, typography, watermark, signature, logo, brand mark, people, faces, hands',
} as const;

export interface ImageBrief {
  prompt: string;
  style: string;
  stylePrompt: string;
  negativePrompt: string;
  /** 'editor': asked for from the cover picker (its pictures are offered, never picked automatically). */
  source: 'post_prompt' | 'derived' | 'editor';
  /** The art-direction brief of an editor request, when one was given. */
  art?: ArtDirection | null;
}

export type Held = { id: string; attempts: number };

/** One line: control characters removed, whitespace collapsed, quotes dropped (quoted words invite drawn text). */
const oneLine = (s: string | undefined | null): string =>
  (s ?? '')
    // biome-ignore lint/suspicious/noControlCharactersInRegex: removing control characters is the point
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/["“”„«»]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

const PROMPT_MAX = 2000;

/** The brief of a post: its own prompt when it has one without a picture yet, else built from the post. */
export function imageBriefFor(content: BlogContent): ImageBrief {
  const g = content.coverImage?.generated as
    | { prompt?: string; style?: string; assetKey?: string }
    | undefined;
  const own = oneLine(g?.prompt);
  if (own && !g?.assetKey) {
    return {
      ...IMAGE_BRAND_STYLE,
      prompt: own.slice(0, PROMPT_MAX),
      style: (oneLine(g?.style) || IMAGE_BRAND_STYLE.style).slice(0, 100),
      source: 'post_prompt',
    };
  }
  const title = oneLine(content.title);
  const tags = (content.tags ?? []).map(oneLine).filter(Boolean);
  const alt = oneLine(content.coverImage?.alt);
  const head = `A calm abstract background picture for an article about ${title}.`;
  const tail = `${tags.length ? ` Themes: ${tags.join(', ')}.` : ''}${alt ? ` Scene: ${alt}.` : ''}`;
  const room = PROMPT_MAX - head.length - tail.length - 1;
  const summary = room > 0 ? oneLine(content.summary).slice(0, room) : '';
  const prompt = `${head}${summary ? ` ${summary}` : ''}${tail}`.slice(0, PROMPT_MAX);
  return { ...IMAGE_BRAND_STYLE, prompt, source: 'derived' };
}

/** Queues the cover job of a new post (at most one open job per post). Never throws: a failure is a log line. */
export async function enqueueCoverJob(ctx: Ctx, postId: string): Promise<string | null> {
  try {
    const post = await one(ctx.pool, 'SELECT content FROM blog_posts WHERE id=$1', [postId]);
    if (!post) return null;
    const content = post.content as BlogContent;
    // a post that came with its own picture gets no job
    if (content.coverImage?.generated?.assetKey) return null;
    const brief = imageBriefFor(content);
    const id = randomUUID();
    const added = await exec(
      ctx.pool,
      `INSERT INTO image_jobs (id, subject_kind, subject_id, status, brief, candidates, created_at)
       VALUES ($1,'blog_post',$2,'queued',$3::jsonb,$4,$5)
       ON CONFLICT (subject_kind, subject_id) WHERE status IN ('queued','running') DO NOTHING`,
      [id, postId, JSON.stringify(brief), IMAGE_JOB_CANDIDATES.default, ctx.clock.now()],
    );
    if (!added) return null;
    ctx.log.info({ imageJobId: id, postId, source: brief.source }, 'image job queued');
    return id;
  } catch (err) {
    ctx.log.warn({ err, postId }, 'image job could not be queued; the post keeps its stock cover');
    return null;
  }
}

/**
 * The brief of a request from the cover picker, first present wins: the edited brief, the stored brief (in use or
 * parked), the newest job's prompt, else one built from the post.
 */
export function editorImageBrief(
  content: BlogContent,
  parked: BlogStoredCover | null,
  lastJobPrompt: string | null,
  edited: ArtDirection | null,
): ImageBrief {
  const stored = content.coverImage?.generated?.brief ?? parked?.brief ?? null;
  const art = edited ?? stored;
  const prompt = art ? artDirectionPrompt(art) : oneLine(lastJobPrompt) || imageBriefFor(content).prompt;
  return {
    ...IMAGE_BRAND_STYLE,
    prompt: oneLine(prompt).slice(0, PROMPT_MAX),
    source: 'editor',
    art: edited,
  };
}

/**
 * Queues new pictures for a post from the cover picker, also when it already has a picture. At most one open job per
 * post: 409 `already_generating` while one is queued or running.
 */
export async function enqueueCoverRegeneration(ctx: Ctx, postId: string, brief: ImageBrief): Promise<string> {
  const id = randomUUID();
  const added = await exec(
    ctx.pool,
    `INSERT INTO image_jobs (id, subject_kind, subject_id, status, brief, candidates, created_at)
     VALUES ($1,'blog_post',$2,'queued',$3::jsonb,$4,$5)
     ON CONFLICT (subject_kind, subject_id) WHERE status IN ('queued','running') DO NOTHING`,
    [id, postId, JSON.stringify(brief), IMAGE_JOB_CANDIDATES.default, ctx.clock.now()],
  );
  if (!added)
    throw conflict('already_generating', 'New pictures are already being made. Wait for them to finish.');
  ctx.log.info({ imageJobId: id, postId, source: brief.source }, 'image job queued');
  return id;
}

/** Running jobs whose lease ran out: back to the queue after a wait, or failed after the last attempt. DB only. */
export async function expireImageLeases(ctx: Ctx): Promise<number> {
  const now = ctx.clock.now();
  const due = await rows(
    ctx.pool,
    `SELECT id, attempts FROM image_jobs WHERE status='running' AND lease_until < $1`,
    [now],
  );
  let n = 0;
  for (const r of due) {
    const outcome = await endAttempt(ctx, { id: r.id, attempts: r.attempts }, null, 'timed out', {
      checkWorker: false,
    });
    if (outcome) n++;
  }
  return n;
}

/**
 * Ends an attempt that failed (worker report or timeout), guarded by status and attempt (and worker, when given): back
 * to the queue with a wait while attempts remain, otherwise failed for good (the stock cover stays; streak + 1).
 */
async function endAttempt(
  ctx: Ctx,
  held: Held,
  workerId: string | null,
  message: string,
  opts: { checkWorker: boolean },
): Promise<'queued' | 'failed' | null> {
  const now = ctx.clock.now();
  const final = held.attempts >= IMAGE_JOB_MAX_ATTEMPTS;
  const guard = opts.checkWorker ? ' AND worker_id IS NOT DISTINCT FROM $5' : '';
  // $4: when it finished (final) or when it may be claimed again (queued)
  const params: unknown[] = [
    held.id,
    held.attempts,
    message.slice(0, 480),
    final ? now : new Date(now.getTime() + IMAGE_JOB_RETRY_WAIT_MS),
  ];
  if (opts.checkWorker) params.push(workerId);
  const changed = final
    ? await exec(
        ctx.pool,
        `UPDATE image_jobs SET status='failed', error=$3, finished_at=$4, lease_until=NULL, claim_exp=NULL
          WHERE id=$1 AND status='running' AND attempts=$2${guard}`,
        params,
      )
    : await exec(
        ctx.pool,
        `UPDATE image_jobs SET status='queued', error=$3, not_before=$4, lease_until=NULL, claim_exp=NULL,
                worker_id=NULL, claimed_at=NULL
          WHERE id=$1 AND status='running' AND attempts=$2${guard}`,
        params,
      );
  if (!changed) return null;
  if (final) {
    ctx.log.warn(
      { imageJobId: held.id, attempt: held.attempts, error: message.slice(0, 200) },
      'image job failed; the post keeps its stock cover',
    );
    await recordFinalFailure(ctx);
    return 'failed';
  }
  ctx.log.info(
    { imageJobId: held.id, attempt: held.attempts, error: message.slice(0, 200) },
    'image job attempt failed; queued again',
  );
  return 'queued';
}

/** Claims the oldest claimable image job for a worker (null: in-process). Never reads `video_renders`. */
export async function claimImageJob(
  ctx: Ctx,
  o: { workerId: string | null; uploadExp: number },
): Promise<Row | undefined> {
  await expireImageLeases(ctx);
  const now = ctx.clock.now();
  const db = await connectHeld(ctx.pool, 'image job claim');
  try {
    await db.query('BEGIN');
    await db.query(`SELECT pg_advisory_xact_lock(hashtext('${CLAIM_LOCK}'))`);
    const claimed = await one(
      db,
      `UPDATE image_jobs j SET status='running', attempts=j.attempts+1, lease_until=$2, claimed_at=$1,
              claim_exp=$4, worker_id=$3, error=NULL
        WHERE j.id = (SELECT id FROM image_jobs
                       WHERE status='queued' AND (not_before IS NULL OR not_before <= $1) AND attempts < $5
                       ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED)
        RETURNING j.*`,
      [now, new Date(now.getTime() + IMAGE_JOB_LEASE_MS), o.workerId, o.uploadExp, IMAGE_JOB_MAX_ATTEMPTS],
    );
    // files staged by an earlier claim never count for this one
    if (claimed) await db.query('DELETE FROM image_job_files WHERE job_id=$1', [claimed.id]);
    await db.query('COMMIT');
    return claimed;
  } catch (err) {
    await db.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    db.release();
  }
}

/** Extends the lease of a job this attempt still holds (never past the hard cap). Null when it lost the job. */
export async function extendImageLease(ctx: Ctx, held: Held, workerId: string | null): Promise<Date | null> {
  const now = ctx.clock.now();
  const r = await one(
    ctx.pool,
    `UPDATE image_jobs SET lease_until = LEAST($2::timestamptz, claimed_at + make_interval(secs => $5::double precision / 1000))
      WHERE id=$1 AND status='running' AND attempts=$3 AND worker_id IS NOT DISTINCT FROM $4
        AND lease_until >= $6 AND claimed_at + make_interval(secs => $5::double precision / 1000) > $6
      RETURNING lease_until`,
    [
      held.id,
      new Date(now.getTime() + IMAGE_JOB_LEASE_MS),
      held.attempts,
      workerId,
      IMAGE_JOB_ATTEMPT_MAX_MS,
      now,
    ],
  );
  return r ? new Date(r.lease_until) : null;
}

/**
 * Stores the candidates as cover assets, marks the job done (only while this attempt holds a live lease), then
 * auto-picks the first candidate when the post has no generated cover yet. Null: the attempt lost the job.
 */
export async function completeImageJob(
  ctx: Ctx,
  held: Held,
  workerId: string | null,
  candidates: CoverImages[],
): Promise<{ picked: boolean; assetKeys: string[] } | null> {
  const job = await one(ctx.pool, 'SELECT * FROM image_jobs WHERE id=$1', [held.id]);
  if (!job) return null;
  const assetKeys: string[] = [];
  try {
    for (const c of candidates) assetKeys.push(await storeCoverAsset(ctx, c));
    if (new Set(assetKeys).size !== assetKeys.length)
      throw badRequest('duplicate_candidate', 'two candidates are the same picture');
  } catch (err) {
    await failImageJob(ctx, held, workerId, {
      message: `the candidates were refused: ${(err as Error).message}`,
      reason: 'error',
    });
    throw err;
  }
  const now = ctx.clock.now();
  const done = await exec(
    ctx.pool,
    `UPDATE image_jobs SET status='done', finished_at=$5, lease_until=NULL, claim_exp=NULL, error=NULL, result=$4::jsonb
      WHERE id=$1 AND status='running' AND attempts=$2 AND worker_id IS NOT DISTINCT FROM $3 AND lease_until >= $5`,
    [held.id, held.attempts, workerId, JSON.stringify({ assetKeys, picked: false }), now],
  );
  if (!done) return null;
  let picked = false;
  const brief = job.brief as ImageBrief;
  try {
    const post = await one(ctx.pool, 'SELECT content FROM blog_posts WHERE id=$1', [job.subject_id]);
    const generated = (post?.content as BlogContent | undefined)?.coverImage?.generated;
    // pictures asked for from the cover picker are offered, never picked: the owner chooses
    if (brief.source === 'editor') {
      ctx.log.info({ imageJobId: held.id }, 'image job done; new pictures offered in the cover picker');
    } else if (post && !generated?.assetKey) {
      await setGeneratedCover(
        ctx,
        job.subject_id,
        { assetKey: assetKeys[0] as string, prompt: brief.prompt, style: brief.style, candidates: assetKeys },
        {},
      );
      picked = true;
    } else {
      ctx.log.info({ imageJobId: held.id }, 'image job done; the post already has a cover, left alone');
    }
  } catch (err) {
    ctx.log.warn({ err, imageJobId: held.id }, 'image job done but the cover could not be chosen');
  }
  if (picked)
    await exec(ctx.pool, `UPDATE image_jobs SET result = jsonb_set(result, '{picked}', 'true') WHERE id=$1`, [
      held.id,
    ]);
  await exec(ctx.pool, 'DELETE FROM image_job_files WHERE job_id=$1', [held.id]);
  await recordSuccess(ctx);
  ctx.log.info({ imageJobId: held.id, candidates: assetKeys.length, picked }, 'image job done');
  return { picked, assetKeys };
}

/**
 * A failure the worker reports. 'error': back to the queue (one retry) or failed for good. 'weights_refused': the model
 * files did not pass their check; the attempt does not count, the job waits, one Desk item per file and version.
 */
export async function failImageJob(
  ctx: Ctx,
  held: Held,
  workerId: string | null,
  f: {
    message: string;
    reason: ImageFailReason;
    weights?: { file: string; version: string } | undefined;
    workerName?: string | null;
  },
): Promise<'queued' | 'failed' | 'waiting' | null> {
  if (f.reason === 'weights_refused') {
    const now = ctx.clock.now();
    const changed = await exec(
      ctx.pool,
      `UPDATE image_jobs SET status='queued', attempts=attempts-1, error=$4, lease_until=NULL, claim_exp=NULL,
              worker_id=NULL, claimed_at=NULL, not_before=$5
        WHERE id=$1 AND status='running' AND attempts=$2 AND worker_id IS NOT DISTINCT FROM $3`,
      [
        held.id,
        held.attempts,
        workerId,
        f.message.slice(0, 480),
        new Date(now.getTime() + IMAGE_WEIGHTS_WAIT_MS),
      ],
    );
    if (!changed) return null;
    ctx.log.warn(
      { imageJobId: held.id, weights: f.weights },
      'image job: the worker refused its model files',
    );
    if (f.weights) await raiseWeightsRefused(ctx, f.weights, f.workerName ?? null);
    return 'waiting';
  }
  return endAttempt(ctx, held, workerId, f.message, { checkWorker: true });
}

/** A job that ended failed (after its last attempt): the streak grows; the 3rd in a row raises one Desk item. */
export async function recordFinalFailure(ctx: Ctx): Promise<void> {
  const now = ctx.clock.now();
  const r = await one(
    ctx.pool,
    `INSERT INTO platform_settings (key, value, updated_by, updated_at)
     VALUES ($1, jsonb_build_object('count', 1, 'raised', false, 'since', $2::text), NULL, $3)
     ON CONFLICT (key) DO UPDATE SET updated_at=$3, value = jsonb_set(
       CASE WHEN (platform_settings.value->>'count')::int = 0
            THEN jsonb_set(platform_settings.value, '{since}', to_jsonb($2::text)) ELSE platform_settings.value END,
       '{count}', to_jsonb(COALESCE((platform_settings.value->>'count')::int, 0) + 1))
     RETURNING value`,
    [STREAK_KEY, now.toISOString(), now],
  );
  const count = Number(r?.value?.count ?? 0);
  ctx.log.info({ count }, 'image jobs: final failures in a row');
  if (count < IMAGE_JOB_FAILURE_STREAK || r?.value?.raised) return;
  // only the caller that flips `raised` raises the item: exactly one per streak, also under concurrency
  const won = await exec(
    ctx.pool,
    `UPDATE platform_settings SET value = jsonb_set(value, '{raised}', 'true')
      WHERE key=$1 AND NOT COALESCE((value->>'raised')::boolean, false)`,
    [STREAK_KEY],
  );
  if (!won) return;
  const title = `Cover pictures could not be made for the last ${IMAGE_JOB_FAILURE_STREAK} posts`;
  const body =
    `The last ${IMAGE_JOB_FAILURE_STREAK} blog posts kept their standard cover picture because making a new picture failed each time. ` +
    'Posts still go out as normal. Check on the Video page that the render worker is switched on and up to date. ' +
    'This notice closes by itself as soon as a picture is made again.';
  const raised = await notifyPlatformDesk(ctx, {
    subjectKey: FAILING_SUBJECT,
    subkind: IMAGE_DESK_SUBKIND.failing,
    kind: 'alert',
    title,
    body,
  });
  if (!raised) {
    const since = String(r?.value?.since ?? now.toISOString()).slice(0, 10);
    await alertVideoOnce(ctx, `${FAILING_SUBJECT}:${since}`, title, body);
  }
}

/** A job succeeded: the streak starts again, and an open "pictures failing" item closes. */
export async function recordSuccess(ctx: Ctx): Promise<void> {
  const prev = await one(ctx.pool, 'SELECT value FROM platform_settings WHERE key=$1', [STREAK_KEY]);
  if (!prev || (Number(prev.value?.count ?? 0) === 0 && !prev.value?.raised)) return;
  const was = await one(
    ctx.pool,
    `UPDATE platform_settings p SET value = jsonb_build_object('count', 0, 'raised', false), updated_at=$2
      FROM (SELECT value FROM platform_settings WHERE key=$1 FOR UPDATE) old
      WHERE p.key=$1 RETURNING old.value AS old`,
    [STREAK_KEY, ctx.clock.now()],
  );
  if (was?.old?.raised)
    await closeDeskNotice(ctx, FAILING_SUBJECT, undefined, 'Cover pictures are being made again.');
}

/** One plain-language Desk item per weight file and version a worker refused. */
export async function raiseWeightsRefused(
  ctx: Ctx,
  weights: { file: string; version: string },
  workerName: string | null,
): Promise<boolean> {
  const key = `image_weights_refused:${createHash('sha256').update(`${weights.file}\n${weights.version}`).digest('hex')}`;
  const claimed = await exec(
    ctx.pool,
    `INSERT INTO platform_settings (key, value, updated_by, updated_at) VALUES ($1,$2::jsonb,NULL,$3)
     ON CONFLICT (key) DO NOTHING`,
    [key, JSON.stringify(weights), ctx.clock.now()],
  );
  if (!claimed) return false;
  const who = workerName ? oneLine(workerName).slice(0, 80) : 'the render worker';
  const title = `The picture model on ${who} failed its safety check`;
  const body =
    `The model files on ${workerName ? `the render worker ${who}` : who} do not match the approved version (${weights.version}), ` +
    'so the worker refused to use them and makes no pictures. Covers keep their standard picture until this is fixed. ' +
    'Ask the person who looks after the render worker to download the model again. ' +
    'The worker checks the files again before it makes the next picture.';
  const raised = await notifyPlatformDesk(ctx, {
    subjectKey: key,
    subkind: IMAGE_DESK_SUBKIND.weightsRefused,
    kind: 'alert',
    title,
    body,
    data: { file: weights.file, version: weights.version },
  });
  if (!raised) await alertVideoOnce(ctx, key, title, body);
  return true;
}

/** Times out running jobs whose lease ran out, expires jobs nobody claimed in time, prunes staged files. DB only. */
export async function imageJobWatch(ctx: Ctx): Promise<void> {
  await expireImageLeases(ctx);
  const now = ctx.clock.now();
  const expired = await rows(
    ctx.pool,
    `UPDATE image_jobs SET status='expired', finished_at=$1
      WHERE status='queued' AND created_at < $2 RETURNING id`,
    [now, new Date(now.getTime() - IMAGE_JOB_QUEUE_TTL_MS)],
  );
  for (const r of expired)
    ctx.log.info({ imageJobId: r.id }, 'image job expired unclaimed; the post keeps its stock cover');
  await exec(
    ctx.pool,
    `DELETE FROM image_job_files f
      WHERE created_at < $1 OR NOT EXISTS (SELECT 1 FROM image_jobs j WHERE j.id=f.job_id AND j.status='running')`,
    [new Date(now.getTime() - 3_600_000)],
  );
}
