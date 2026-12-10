import { randomUUID } from 'node:crypto';
import {
  type BlogContent,
  COMPOSITION_BACKOFF_MS,
  COMPOSITION_JOB_ATTEMPT_MAX_MS,
  COMPOSITION_JOB_LEASE_MS,
  COMPOSITION_MAX_TRIES,
} from '@aom/shared';
import { getPostRow, needsComposition } from '../commands/blog.ts';
import { type CoverImages, recordComposedCover } from '../commands/blog-cover.ts';
import type { Ctx } from '../context.ts';
import { connectHeld } from '../db/pool.ts';
import { exec, one, type Queryable, type Row, rows } from '../db/sql.ts';
import { conflict, HttpError, notFound } from '../errors.ts';

/**
 * Composition jobs: the branded images of blog posts (headline, kicker and brand mark over the generated background),
 * made by whoever has a browser: the remote render worker through the render job API (routes/composition-jobs.ts), or
 * the in-process compose step of a render role with a database (compose.ts). Both go through this file: one candidate
 * rule (COMPOSE_CANDIDATES_SQL plus `needsComposition`), one claim, one recording (`recordComposedCover` with the
 * stream version of the claim), one backoff.
 *
 * `composition_jobs` (operational, like image_jobs) holds one row per post: its current attempt (`job_id` is new on
 * every claim), the lease, and the backoff of its title and background (`tries`, `not_before`). Work is found at claim
 * time, never queued ahead: a post that needs composition and is not running or waiting is "queued".
 */

const CLAIM_LOCK = 'composition-job-claim';

/** The kicker of a blog post's branded image. */
export const COMPOSED_KICKER = 'New article';

/**
 * Candidates in the database: the same rule as `needsComposition` (which stays the single source in code; a test checks
 * that both agree), oldest change first.
 */
export const COMPOSE_CANDIDATES_SQL = `SELECT p.*,
    (SELECT COALESCE(max(e.stream_version), 0)::int FROM events e WHERE e.stream_id = 'blog-' || p.id::text) AS stream_version
  FROM blog_posts p
  WHERE content->'coverImage'->'generated'->>'assetKey' IS NOT NULL
    AND status <> 'rejected'
    AND (cover_composed IS NULL
      OR cover_composed->>'title' IS DISTINCT FROM title
      OR cover_composed->>'backgroundKey' IS DISTINCT FROM content->'coverImage'->'generated'->>'assetKey')
  ORDER BY p.updated_at, p.id`;

/** The attempt a claimant holds: the job id of the claim and its attempt number. */
export type HeldComposition = { jobId: string; attempt: number };

/** A claimed composition: the job row and the stored background it composes over. */
export interface ClaimedComposition {
  row: Row;
  background: { sha256: string; bytes: number };
}

/**
 * The backoff after one more failure of a title and background: tries 1 and 2 may run again at once, the 3rd waits
 * COMPOSITION_BACKOFF_MS and starts the count again.
 */
export function failureUpdate(
  tries: number,
  now: Date,
): { status: 'retry' | 'failed'; tries: number; notBefore: Date } {
  return tries + 1 >= COMPOSITION_MAX_TRIES
    ? { status: 'failed', tries: 0, notBefore: new Date(now.getTime() + COMPOSITION_BACKOFF_MS) }
    : { status: 'retry', tries: tries + 1, notBefore: now };
}

const generatedKey = (r: Row): string | undefined =>
  (r.content as BlogContent).coverImage?.generated?.assetKey;

/** One line, at most 480 characters: what is stored and shown as the reason of a failed try. */
export const failureLine = (s: string): string =>
  s
    // biome-ignore lint/suspicious/noControlCharactersInRegex: removing control characters is the point
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 480);

/** A try that failed before it was claimed (no stored background): counted on the post's row like any failure. */
async function recordClaimFailure(
  db: Queryable,
  c: Row,
  state: Row | undefined,
  same: boolean,
  now: Date,
  message: string,
): Promise<void> {
  const f = failureUpdate(same && state ? state.tries : 0, now);
  await db.query(
    `INSERT INTO composition_jobs (post_id, job_id, title, background_key, stream_version, status, attempt, tries,
                                   not_before, error, updated_at, finished_at)
     VALUES ($1,$2,$3,$4,$5,$6,0,$7,$8,$9,$10,$10)
     ON CONFLICT (post_id) DO UPDATE SET title=EXCLUDED.title, background_key=EXCLUDED.background_key,
            stream_version=EXCLUDED.stream_version, status=EXCLUDED.status, tries=EXCLUDED.tries,
            not_before=EXCLUDED.not_before, error=EXCLUDED.error, updated_at=EXCLUDED.updated_at,
            finished_at=EXCLUDED.finished_at, attempt=$11, lease_until=NULL, claim_exp=NULL, worker_id=NULL`,
    [
      c.id,
      randomUUID(),
      c.title,
      generatedKey(c),
      c.stream_version,
      f.status,
      f.tries,
      f.notBefore,
      failureLine(message),
      now,
      same && state ? state.attempt : 0,
    ],
  );
}

/**
 * Claims the next post that needs composition for a worker (null: the in-process compose step). A post whose row is
 * running is never claimed (whatever title or background it runs for), nor one that waits out its backoff; a new title
 * or background starts a fresh row (tries 0). The claim carries the post's event stream version at this moment.
 */
export async function claimCompositionJob(
  ctx: Ctx,
  o: { workerId: string | null; urlExp: number | null },
): Promise<ClaimedComposition | undefined> {
  await expireCompositionLeases(ctx);
  const now = ctx.clock.now();
  const db = await connectHeld(ctx.pool, 'composition job claim');
  try {
    await db.query('BEGIN');
    await db.query(`SELECT pg_advisory_xact_lock(hashtext('${CLAIM_LOCK}'))`);
    const pending = (await rows(db, `${COMPOSE_CANDIDATES_SQL} LIMIT 50`)).filter((c) => needsComposition(c));
    let claimed: ClaimedComposition | undefined;
    if (pending.length) {
      const states = new Map(
        (
          await rows(db, 'SELECT * FROM composition_jobs WHERE post_id = ANY($1::uuid[]) FOR UPDATE', [
            pending.map((c) => c.id),
          ])
        ).map((s) => [s.post_id as string, s]),
      );
      for (const c of pending) {
        const bg = generatedKey(c);
        if (!bg) continue;
        const s = states.get(c.id);
        if (s?.status === 'running') continue;
        const same = !!s && s.title === c.title && s.background_key === bg;
        if (same && s.not_before && new Date(s.not_before).getTime() > now.getTime()) continue;
        const asset = await one(
          db,
          `SELECT bytes, sha256 FROM blog_cover_assets WHERE asset_key=$1 AND size='1280x720'`,
          [bg],
        );
        if (!asset) {
          // no picture to brand: never make a plain one; counts as a try of this title and background
          await recordClaimFailure(db, c, s, same, now, 'the background picture is not stored');
          ctx.log.warn({ postId: c.id }, 'composition: the background picture is not stored');
          continue;
        }
        const row = await one(
          db,
          `INSERT INTO composition_jobs (post_id, job_id, title, background_key, stream_version, status, attempt, tries,
                                         not_before, lease_until, claimed_at, claim_exp, worker_id, error, updated_at,
                                         finished_at)
           VALUES ($1,$2,$3,$4,$5,'running',$6,$7,NULL,$8,$9,$10,$11,NULL,$9,NULL)
           ON CONFLICT (post_id) DO UPDATE SET job_id=EXCLUDED.job_id, title=EXCLUDED.title,
                  background_key=EXCLUDED.background_key, stream_version=EXCLUDED.stream_version, status='running',
                  attempt=EXCLUDED.attempt, tries=EXCLUDED.tries, not_before=NULL, lease_until=EXCLUDED.lease_until,
                  claimed_at=EXCLUDED.claimed_at, claim_exp=EXCLUDED.claim_exp, worker_id=EXCLUDED.worker_id,
                  error=NULL, updated_at=EXCLUDED.updated_at, finished_at=NULL
           RETURNING *`,
          [
            c.id,
            randomUUID(),
            c.title,
            bg,
            c.stream_version,
            same && s ? s.attempt + 1 : 1,
            same && s ? s.tries : 0,
            new Date(now.getTime() + COMPOSITION_JOB_LEASE_MS),
            now,
            o.urlExp,
            o.workerId,
          ],
        );
        // files staged by an earlier claim never count for this one
        if (s) await db.query('DELETE FROM composition_job_files WHERE job_id=$1', [s.job_id]);
        claimed = { row: row as Row, background: { sha256: asset.sha256, bytes: asset.bytes } };
        break;
      }
    }
    await db.query('COMMIT');
    if (claimed)
      ctx.log.info(
        {
          postId: claimed.row.post_id,
          compositionJobId: claimed.row.job_id,
          attempt: claimed.row.attempt,
          workerId: o.workerId,
        },
        'composition job claimed',
      );
    return claimed;
  } catch (err) {
    await db.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    db.release();
  }
}

/** Extends the lease of a job this attempt still holds (never past the hard cap). Null when it lost the job. */
export async function extendCompositionLease(
  ctx: Ctx,
  held: HeldComposition,
  workerId: string | null,
): Promise<Date | null> {
  const now = ctx.clock.now();
  const r = await one(
    ctx.pool,
    `UPDATE composition_jobs SET lease_until = LEAST($2::timestamptz, claimed_at + make_interval(secs => $5::double precision / 1000)),
            updated_at = $6
      WHERE job_id=$1 AND status='running' AND attempt=$3 AND worker_id IS NOT DISTINCT FROM $4
        AND lease_until >= $6 AND claimed_at + make_interval(secs => $5::double precision / 1000) > $6
      RETURNING lease_until`,
    [
      held.jobId,
      new Date(now.getTime() + COMPOSITION_JOB_LEASE_MS),
      held.attempt,
      workerId,
      COMPOSITION_JOB_ATTEMPT_MAX_MS,
      now,
    ],
  );
  return r ? new Date(r.lease_until) : null;
}

/** Running jobs whose lease ran out end as a failed try (the backoff counts them). DB only. */
export async function expireCompositionLeases(ctx: Ctx): Promise<number> {
  const due = await rows(
    ctx.pool,
    `SELECT job_id, attempt FROM composition_jobs WHERE status='running' AND lease_until < $1`,
    [ctx.clock.now()],
  );
  let n = 0;
  for (const r of due) {
    const out = await endCompositionAttempt(
      ctx,
      { jobId: r.job_id, attempt: r.attempt },
      null,
      'timed out',
      { checkWorker: false },
    );
    if (out) n++;
  }
  return n;
}

/**
 * Ends a running attempt as a failed try (worker report, refused images or timeout), guarded by job, attempt and status
 * (and worker, when `checkWorker`): 'retry' while tries remain, 'failed' (wait an hour) after the 3rd in a row. Null:
 * the attempt no longer holds the job.
 */
export async function endCompositionAttempt(
  ctx: Ctx,
  held: HeldComposition,
  workerId: string | null,
  message: string,
  opts: { checkWorker: boolean },
): Promise<'retry' | 'failed' | null> {
  const now = ctx.clock.now();
  const cur = await one(
    ctx.pool,
    'SELECT post_id, tries, worker_id FROM composition_jobs WHERE job_id=$1 AND status=$2 AND attempt=$3',
    [held.jobId, 'running', held.attempt],
  );
  if (!cur || (opts.checkWorker && (cur.worker_id ?? null) !== workerId)) return null;
  const f = failureUpdate(cur.tries, now);
  const line = failureLine(message);
  const changed = await exec(
    ctx.pool,
    `UPDATE composition_jobs SET status=$4, tries=$5, not_before=$6, error=$7, lease_until=NULL, claim_exp=NULL,
            worker_id=NULL, finished_at=$8, updated_at=$8
      WHERE job_id=$1 AND status='running' AND attempt=$2 AND tries=$3`,
    [held.jobId, held.attempt, cur.tries, f.status, f.tries, f.notBefore, line, now],
  );
  if (!changed) return null;
  await exec(ctx.pool, 'DELETE FROM composition_job_files WHERE job_id=$1', [held.jobId]);
  ctx.log.warn(
    { postId: cur.post_id, compositionJobId: held.jobId, attempt: held.attempt, error: line.slice(0, 200) },
    f.status === 'failed'
      ? 'composition failed three times in a row; tried again in an hour'
      : 'composition attempt failed; tried again',
  );
  return f.status;
}

/** A failure the worker (or the in-process step) reports. Null: the attempt no longer holds the job. */
export async function failCompositionJob(
  ctx: Ctx,
  held: HeldComposition,
  workerId: string | null,
  message: string,
): Promise<'retry' | 'failed' | null> {
  return endCompositionAttempt(ctx, held, workerId, message, { checkWorker: true });
}

/**
 * Records the composed images with `recordComposedCover`, always with the title, background and stream version stored
 * at claim time (never anything the worker sends). 'stale': the post changed since the claim (recordComposedCover's
 * stale_cover); the job closes without counting a try and the post is claimed again with its new version. Any other
 * refusal counts as a failed try and is thrown. Null: the attempt no longer holds the job.
 */
export async function completeCompositionJob(
  ctx: Ctx,
  held: HeldComposition,
  workerId: string | null,
  images: CoverImages,
): Promise<'done' | 'stale' | null> {
  const row = await one(ctx.pool, 'SELECT * FROM composition_jobs WHERE job_id=$1', [held.jobId]);
  if (row?.status !== 'running' || row.attempt !== held.attempt || (row.worker_id ?? null) !== workerId)
    return null;
  const now = ctx.clock.now();
  try {
    await recordComposedCover(
      ctx,
      row.post_id,
      images,
      { backgroundKey: row.background_key, title: row.title },
      {},
      row.stream_version,
    );
  } catch (err) {
    if (err instanceof HttpError && err.code === 'stale_cover') {
      await exec(
        ctx.pool,
        `UPDATE composition_jobs SET status='stale', lease_until=NULL, claim_exp=NULL, worker_id=NULL, error=NULL,
                finished_at=$3, updated_at=$3
          WHERE job_id=$1 AND attempt=$2`,
        [held.jobId, held.attempt, now],
      );
      await exec(ctx.pool, 'DELETE FROM composition_job_files WHERE job_id=$1', [held.jobId]);
      ctx.log.info(
        { postId: row.post_id, compositionJobId: held.jobId },
        'composition stale: the post changed meanwhile; composed again later',
      );
      return 'stale';
    }
    await endCompositionAttempt(
      ctx,
      held,
      workerId,
      `the images were refused: ${(err as Error).message}`,
      { checkWorker: true },
    );
    throw err;
  }
  await exec(
    ctx.pool,
    `UPDATE composition_jobs SET status='done', tries=0, not_before=NULL, error=NULL, lease_until=NULL, claim_exp=NULL,
            worker_id=NULL, finished_at=$3, updated_at=$3
      WHERE job_id=$1 AND attempt=$2`,
    [held.jobId, held.attempt, now],
  );
  await exec(ctx.pool, 'DELETE FROM composition_job_files WHERE job_id=$1', [held.jobId]);
  ctx.log.info({ postId: row.post_id, compositionJobId: held.jobId }, 'composition done');
  return 'done';
}

/**
 * "Try again": forgets the backoff of a post that still needs its branded image, so the next claim takes it. A running
 * attempt is left alone. 404 without the post; 409 nothing_to_compose when it has no generated background or its
 * branded image is already made.
 */
export async function retryComposition(ctx: Ctx, postId: string): Promise<void> {
  const r = await getPostRow(ctx, 'id', postId);
  if (!r) throw notFound('post not found', 'post_not_found');
  if (!needsComposition(r))
    throw conflict(
      'nothing_to_compose',
      'This post has no generated background, or its branded picture is already made.',
    );
  const now = ctx.clock.now();
  const changed = await exec(
    ctx.pool,
    `UPDATE composition_jobs SET status='retry', tries=0, not_before=NULL, error=NULL, updated_at=$2
      WHERE post_id=$1 AND status <> 'running'`,
    [postId, now],
  );
  ctx.log.info({ postId, reset: changed > 0 }, 'composition queued again (try again)');
}

/** Times out running jobs whose lease ran out and prunes staged files. DB only. */
export async function compositionJobWatch(ctx: Ctx): Promise<void> {
  await expireCompositionLeases(ctx);
  await exec(
    ctx.pool,
    `DELETE FROM composition_job_files f
      WHERE created_at < $1
         OR NOT EXISTS (SELECT 1 FROM composition_jobs j WHERE j.job_id=f.job_id AND j.status='running')`,
    [new Date(ctx.clock.now().getTime() - 3_600_000)],
  );
}
