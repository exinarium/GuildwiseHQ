import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { COMPOSITION_HEARTBEAT_MS } from '@aom/shared';
import { readCoverAsset } from '../commands/blog-cover.ts';
import type { Ctx } from '../context.ts';
import { exec } from '../db/sql.ts';
import { HttpError } from '../errors.ts';
import {
  COMPOSED_KICKER,
  claimCompositionJob,
  completeCompositionJob,
  extendCompositionLease,
  failCompositionJob,
  type HeldComposition,
} from './composition-jobs.ts';
import {
  type ComposeFn,
  defaultCompose,
  readComposedFiles,
  renderComposedFiles,
} from './composition-render.ts';

/**
 * The in-process compose step of a render role that has a browser and the database: the same composition job as the
 * remote render worker (composition-jobs.ts), claimed with no worker id, rendered here and recorded through the same
 * `completeCompositionJob` (recordComposedCover with the claimed stream version). Stock-only posts are never composed.
 */

export { COMPOSE_CANDIDATES_SQL, COMPOSED_KICKER } from './composition-jobs.ts';
export type { ComposeFn };

/** Forgets every composition row, so the backoff starts again (tests). Without a ctx it does nothing. */
export async function resetComposeBackoff(ctx?: Ctx): Promise<void> {
  if (ctx) await exec(ctx.pool, 'DELETE FROM composition_jobs');
}

const oneLine = (err: unknown) =>
  (err instanceof Error ? err.message : String(err)).replace(/\s+/g, ' ').trim().slice(0, 480);

/** Composes the next post that needs it. Returns true when one was handled (made, stale or failed). */
export async function composeNext(ctx: Ctx, deps: { compose?: ComposeFn } = {}): Promise<boolean> {
  const c = await claimCompositionJob(ctx, { workerId: null, urlExp: null });
  if (!c) return false;
  const held: HeldComposition = { jobId: c.row.job_id, attempt: c.row.attempt };
  const postId = c.row.post_id as string;
  const beat = setInterval(
    () => void extendCompositionLease(ctx, held, null).catch(() => {}),
    COMPOSITION_HEARTBEAT_MS,
  );
  const dir = await mkdtemp(join(tmpdir(), 'compose-'));
  let completing = false;
  try {
    const bg = await readCoverAsset(ctx, c.row.background_key, '1280x720');
    if (!bg) {
      // no picture to brand: never make a plain one
      await failCompositionJob(ctx, held, null, 'the background picture is not stored');
      return true;
    }
    const bgFile = join(dir, 'background.png');
    await writeFile(bgFile, bg);
    const out = await renderComposedFiles(
      deps.compose ?? defaultCompose,
      { headline: c.row.title, kicker: COMPOSED_KICKER, background: bgFile },
      dir,
    );
    if (out.blockedRequests)
      ctx.log.warn({ postId, blocked: out.blockedRequests }, 'composition: requests refused');
    const images = await readComposedFiles(out.files);
    completing = true;
    // 'stale' (the post changed meanwhile) is not a failure: it is claimed again with the new title or picture
    await completeCompositionJob(ctx, held, null, images);
  } catch (err) {
    // complete already counted a refusal of the images as a failed try
    if (!completing && !(err instanceof HttpError && err.code === 'stale_cover'))
      await failCompositionJob(ctx, held, null, oneLine(err)).catch(() => {});
    ctx.log.warn({ err, postId }, 'composition failed');
  } finally {
    clearInterval(beat);
    await rm(dir, { recursive: true, force: true });
  }
  return true;
}
