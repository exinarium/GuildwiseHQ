import { createHash } from 'node:crypto';
import {
  BLOG_COVER_ASSET,
  BLOG_COVER_SIZES,
  type BlogCoverSize,
  IdParamsSchema,
  IMAGE_CANDIDATE_FILE_RE,
  IMAGE_HEARTBEAT_MS,
  IMAGE_JOB_CANDIDATES,
  IMAGE_UPLOAD_URL_TTL_MS,
  ImageClaimRequestSchema,
  ImageCompleteRequestSchema,
  ImageFailRequestSchema,
  ImageHeartbeatRequestSchema,
  WORKER_OUTDATED_CODE,
  workerOutdated,
  workerOutdatedMessage,
} from '@aom/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { CoverImages } from '../commands/blog-cover.ts';
import { beatHeartbeat, serverVersion } from '../commands/video-posts.ts';
import type { Ctx } from '../context.ts';
import { one, type Row, rows } from '../db/sql.ts';
import { badRequest, HttpError, notFound } from '../errors.ts';
import {
  claimImageJob,
  completeImageJob,
  extendImageLease,
  failImageJob,
  type ImageBrief,
} from '../video/image-jobs.ts';
import { signedQuery, verifySignedLink } from '../video/render-io.ts';
import { logDenied, logWorker } from '../video/render-workers.ts';
import { typed } from './util.ts';

/**
 * The image job part of the render job API: generated cover backgrounds, a queue of its own (video/image-jobs.ts).
 * Registered from inside `renderJobRoutes`, so it shares the worker token check and the rate limits with video.
 *
 *   POST /api/render/image-jobs/claim {version}                            -> 204 | ImageClaimResponse
 *   POST /api/render/image-jobs/:id/heartbeat {attempt}                    -> {leaseUntil} | 409 lease_lost
 *   PUT  /api/render/image-jobs/:id/files/:name?attempt&exp&sig            -> {ok, name, bytes[, repeated]}
 *   POST /api/render/image-jobs/:id/complete {attempt, files}              -> {status:'done', candidates, picked}
 *   POST /api/render/image-jobs/:id/fail {attempt, message, reason, weights?} -> {status}
 *
 * Uploads use the same protocol as the video push (bearer, signed link, x-content-sha256, content-length), so the
 * worker's `pushFile` works unchanged; the bytes are staged in Postgres until complete.
 */

export type WorkerAuth = (req: FastifyRequest, action: string, version?: string | null) => Promise<Row>;

const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');
export const imageUploadPath = (jobId: string, name: string) =>
  `/api/render/image-jobs/${jobId}/files/${encodeURIComponent(name)}`;
/** The signed-link name of an image upload: the prefix keeps it apart from video links. */
const linkName = (file: string) => `image:${file}`;

const LOST = () => new HttpError(409, 'lease_lost', 'this attempt no longer holds the image job');

export function imageJobRoutes(ctx: Ctx, deps: { worker: WorkerAuth }) {
  const { worker } = deps;
  return async (fastify: FastifyInstance) => {
    const app = typed(fastify);

    /** The job this worker and attempt hold (with a live lease when `live`), or 409 lease_lost. */
    async function held(
      req: FastifyRequest,
      w: Row,
      jobId: string,
      attempt: number,
      action: string,
      live: boolean,
    ): Promise<Row> {
      const j = await one(ctx.pool, 'SELECT * FROM image_jobs WHERE id=$1', [jobId]);
      const now = ctx.clock.now().getTime();
      if (
        j?.status !== 'running' ||
        j.attempts !== attempt ||
        j.worker_id !== w.id ||
        (live && !(j.lease_until && new Date(j.lease_until).getTime() >= now))
      ) {
        await logDenied(ctx, {
          workerId: w.id,
          action,
          renderId: jobId,
          ip: req.ip,
          outcome: 'denied: lease lost',
        });
        throw LOST();
      }
      return j;
    }

    app.post(
      '/api/render/image-jobs/claim',
      { schema: { body: ImageClaimRequestSchema } },
      async (req, reply) => {
        const w = await worker(req, 'image-claim', req.body.version);
        const server = await serverVersion(ctx);
        await beatHeartbeat(ctx, 'render', { version: req.body.version });
        if (workerOutdated(req.body.version, server)) {
          await logDenied(ctx, {
            workerId: w.id,
            action: 'image-claim',
            ip: req.ip,
            outcome: 'denied: outdated',
          });
          throw new HttpError(
            409,
            WORKER_OUTDATED_CODE,
            workerOutdatedMessage(req.body.version, server as string),
          );
        }
        const uploadExp = ctx.clock.now().getTime() + IMAGE_UPLOAD_URL_TTL_MS;
        const j = await claimImageJob(ctx, { workerId: w.id, uploadExp });
        if (!j) return reply.code(204).send();
        const attempt = j.attempts as number;
        const brief = j.brief as ImageBrief;
        const uploadUrls: Record<string, string> = {};
        for (let n = 1; n <= j.candidates; n++)
          for (const size of BLOG_COVER_SIZES) {
            const file = `c${n}-${size}.png`;
            uploadUrls[file] =
              `${imageUploadPath(j.id, file)}?${await signedQuery(ctx, { method: 'PUT', renderId: j.id, attempt, name: linkName(file) }, IMAGE_UPLOAD_URL_TTL_MS, uploadExp)}`;
          }
        await logWorker(ctx, {
          workerId: w.id,
          action: 'image-claim',
          renderId: j.id,
          ip: req.ip,
          outcome: `attempt ${attempt}`,
        });
        return {
          jobId: j.id,
          attempt,
          leaseUntil: new Date(j.lease_until).toISOString(),
          heartbeatMs: IMAGE_HEARTBEAT_MS,
          input: {
            prompt: brief.prompt,
            style: brief.style,
            stylePrompt: brief.stylePrompt,
            negativePrompt: brief.negativePrompt,
            candidates: j.candidates,
            sizes: [...BLOG_COVER_SIZES],
          },
          uploadUrls,
        };
      },
    );

    app.post(
      '/api/render/image-jobs/:id/heartbeat',
      { schema: { params: IdParamsSchema, body: ImageHeartbeatRequestSchema } },
      async (req) => {
        const w = await worker(req, 'image-heartbeat');
        await held(req, w, req.params.id, req.body.attempt, 'image-heartbeat', false);
        const until = await extendImageLease(ctx, { id: req.params.id, attempts: req.body.attempt }, w.id);
        if (!until) {
          await logDenied(ctx, {
            workerId: w.id,
            action: 'image-heartbeat',
            renderId: req.params.id,
            ip: req.ip,
            outcome: 'denied: lease lost',
          });
          throw LOST();
        }
        return { leaseUntil: until.toISOString() };
      },
    );

    // Candidate files travel as the raw request body: the route of this child plugin only (5 MB per file).
    await fastify.register(async (inner) => {
      const limit = BLOG_COVER_ASSET.maxBytes + 1024;
      inner.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: limit }, (_req, body, done) =>
        done(null, body),
      );
      typed(inner).put(
        '/api/render/image-jobs/:id/files/:name',
        {
          bodyLimit: limit,
          schema: {
            params: z.object({ id: z.uuid(), name: z.string().max(40) }),
            querystring: z.object({
              attempt: z.string().optional(),
              exp: z.string().optional(),
              sig: z.string().optional(),
            }),
          },
        },
        async (req) => {
          const w = await worker(req, 'image-upload');
          const { id, name } = req.params;
          const m = IMAGE_CANDIDATE_FILE_RE.exec(name);
          if (!m) throw notFound('no such candidate file');
          let link: { attempt: number; exp: number };
          try {
            link = await verifySignedLink(
              ctx,
              { method: 'PUT', renderId: id, name: linkName(name) },
              req.query,
            );
          } catch (err) {
            await logDenied(ctx, {
              workerId: w.id,
              action: 'image-upload',
              renderId: id,
              ip: req.ip,
              outcome: `denied: ${(err as Error).message}`,
            });
            throw err;
          }
          const j = await held(req, w, id, link.attempt, 'image-upload', true);
          if (Number(m[1]) > j.candidates) throw notFound('no such candidate file');
          if (Number(j.claim_exp) !== link.exp) {
            await logDenied(ctx, {
              workerId: w.id,
              action: 'image-upload',
              renderId: id,
              ip: req.ip,
              outcome: 'denied: link of another claim',
            });
            throw LOST();
          }
          const want = String(req.headers['x-content-sha256'] ?? '');
          if (!/^[0-9a-f]{64}$/.test(want))
            throw badRequest('sha256_required', 'send x-content-sha256 (hex)');
          const body = req.body;
          if (!Buffer.isBuffer(body) || body.length === 0)
            throw badRequest('file_required', 'send the file as the body');
          if (body.length > BLOG_COVER_ASSET.maxBytes)
            throw new HttpError(413, 'too_large', 'a candidate file is at most 5 MB');
          const declared = Number(req.headers['content-length']);
          if (Number.isFinite(declared) && declared !== body.length)
            throw badRequest('length_mismatch', 'the body is not as long as content-length says');
          if (sha256(body) !== want) {
            await logDenied(ctx, {
              workerId: w.id,
              action: 'image-upload',
              renderId: id,
              ip: req.ip,
              outcome: `denied: ${name} differs`,
            });
            throw badRequest('hash_mismatch', `${name} does not match its sha256`);
          }
          // a slot of an earlier claim is overwritten; this claim's slot only takes the same bytes again
          const stored = await one(
            ctx.pool,
            `INSERT INTO image_job_files (job_id, name, attempt, claim_exp, sha256, bytes, data, created_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
             ON CONFLICT (job_id, name) DO UPDATE SET attempt=EXCLUDED.attempt, claim_exp=EXCLUDED.claim_exp,
                    sha256=EXCLUDED.sha256, bytes=EXCLUDED.bytes, data=EXCLUDED.data, created_at=EXCLUDED.created_at
               WHERE image_job_files.attempt <> EXCLUDED.attempt OR image_job_files.claim_exp <> EXCLUDED.claim_exp
             RETURNING 1 AS x`,
            [id, name, link.attempt, link.exp, want, body.length, body, ctx.clock.now()],
          );
          if (stored) return { ok: true, name, bytes: body.length };
          const prev = await one(ctx.pool, 'SELECT sha256 FROM image_job_files WHERE job_id=$1 AND name=$2', [
            id,
            name,
          ]);
          if (prev?.sha256 === want) return { ok: true, name, bytes: body.length, repeated: true };
          throw new HttpError(409, 'already_uploaded', `${name} was already uploaded with other content`);
        },
      );
    });

    app.post(
      '/api/render/image-jobs/:id/complete',
      { schema: { params: IdParamsSchema, body: ImageCompleteRequestSchema } },
      async (req) => {
        const w = await worker(req, 'image-complete');
        const j = await held(req, w, req.params.id, req.body.attempt, 'image-complete', true);
        // the candidate list: c1..cN without gaps, min <= N <= the job's count, three sizes each
        const byIndex = new Map<number, Set<string>>();
        for (const name of Object.keys(req.body.files)) {
          const m = IMAGE_CANDIDATE_FILE_RE.exec(name);
          if (!m) throw badRequest('unknown_file', `unknown file ${name}`);
          const n = Number(m[1]);
          if (!byIndex.has(n)) byIndex.set(n, new Set());
          byIndex.get(n)?.add(m[2] as string);
        }
        const count = byIndex.size;
        const contiguous = [...byIndex.keys()].every((n) => n >= 1 && n <= count);
        if (count < IMAGE_JOB_CANDIDATES.min || count > j.candidates || !contiguous)
          throw badRequest(
            'incomplete',
            `send ${IMAGE_JOB_CANDIDATES.min} to ${j.candidates} candidates, numbered from c1 without gaps`,
          );
        for (const [n, sizes] of byIndex)
          if (sizes.size !== BLOG_COVER_SIZES.length)
            throw badRequest('incomplete', `candidate c${n} needs all ${BLOG_COVER_SIZES.length} sizes`);
        const staged = await rows(
          ctx.pool,
          'SELECT name, attempt, claim_exp, sha256, bytes, data FROM image_job_files WHERE job_id=$1',
          [j.id],
        );
        const byName = new Map(staged.map((f) => [f.name as string, f]));
        const candidates: CoverImages[] = [];
        for (let n = 1; n <= count; n++) {
          const images = {} as CoverImages;
          for (const size of BLOG_COVER_SIZES) {
            const name = `c${n}-${size}.png`;
            const want = req.body.files[name] as { sha256: string; size: number };
            const f = byName.get(name);
            if (!f || f.attempt !== j.attempts || Number(f.claim_exp) !== Number(j.claim_exp))
              throw badRequest('missing_artifact', `${name} was not uploaded`);
            if (f.sha256 !== want.sha256 || f.bytes !== want.size || sha256(f.data) !== want.sha256)
              throw badRequest('hash_mismatch', `${name} on the server does not match its sha256 and size`);
            images[size as BlogCoverSize] = f.data as Buffer;
          }
          candidates.push(images);
        }
        const out = await completeImageJob(ctx, { id: j.id, attempts: j.attempts }, w.id, candidates);
        if (!out) throw LOST();
        await logWorker(ctx, {
          workerId: w.id,
          action: 'image-complete',
          renderId: j.id,
          ip: req.ip,
          outcome: `done: ${out.assetKeys.length} candidates${out.picked ? ', picked' : ''}`,
        });
        return { status: 'done', candidates: out.assetKeys.length, picked: out.picked };
      },
    );

    app.post(
      '/api/render/image-jobs/:id/fail',
      { schema: { params: IdParamsSchema, body: ImageFailRequestSchema } },
      async (req) => {
        const w = await worker(req, 'image-fail');
        const j = await held(req, w, req.params.id, req.body.attempt, 'image-fail', false);
        const status = await failImageJob(ctx, { id: j.id, attempts: j.attempts }, w.id, {
          message: req.body.message,
          reason: req.body.reason,
          weights: req.body.weights,
          workerName: w.name ?? null,
        });
        if (!status) throw LOST();
        await logWorker(ctx, {
          workerId: w.id,
          action: 'image-fail',
          renderId: j.id,
          ip: req.ip,
          outcome: `${req.body.reason}: ${req.body.message}`.slice(0, 480),
        });
        return { status };
      },
    );
  };
}
