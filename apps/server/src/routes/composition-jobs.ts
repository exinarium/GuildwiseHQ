import { createHash } from 'node:crypto';
import {
  BLOG_COVER_ASSET,
  BLOG_COVER_SIZES,
  type BlogCoverSize,
  COMPOSITION_FILE_RE,
  COMPOSITION_HEARTBEAT_MS,
  COMPOSITION_UPLOAD_PREFIX,
  COMPOSITION_URL_TTL_MS,
  CompositionClaimRequestSchema,
  CompositionCompleteRequestSchema,
  CompositionFailRequestSchema,
  CompositionHeartbeatRequestSchema,
  compositionFileName,
  IdParamsSchema,
  WORKER_OUTDATED_CODE,
  workerOutdated,
  workerOutdatedMessage,
} from '@aom/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { type CoverImages, readCoverAsset } from '../commands/blog-cover.ts';
import { beatHeartbeat, serverVersion } from '../commands/video-posts.ts';
import type { Ctx } from '../context.ts';
import { one, type Row, rows } from '../db/sql.ts';
import { badRequest, HttpError, notFound } from '../errors.ts';
import {
  COMPOSED_KICKER,
  claimCompositionJob,
  completeCompositionJob,
  extendCompositionLease,
  failCompositionJob,
} from '../video/composition-jobs.ts';
import { signedQuery, verifySignedLink } from '../video/render-io.ts';
import { logDenied, logWorker } from '../video/render-workers.ts';
import type { WorkerAuth } from './image-jobs.ts';
import { typed } from './util.ts';

/**
 * The composition job part of the render job API: branded blog covers (video/composition-jobs.ts). Registered from
 * inside `renderJobRoutes`, so it shares the worker token check and the rate limits with video and image jobs.
 *
 *   POST /api/render/composition-jobs/claim {version}                   -> 204 | CompositionClaimResponse
 *   GET  /api/render/composition-jobs/:id/background?attempt&exp&sig    -> image/png (the 1280x720 background)
 *   POST /api/render/composition-jobs/:id/heartbeat {attempt}           -> {leaseUntil} | 409 lease_lost
 *   PUT  /api/render/composition-uploads/:id/:name?attempt&exp&sig      -> {ok, name, bytes[, repeated]}
 *   POST /api/render/composition-jobs/:id/complete {attempt, files}     -> {status: 'done' | 'stale'}
 *   POST /api/render/composition-jobs/:id/fail {attempt, message}       -> {status: 'retry' | 'failed'}
 *
 * `:id` is the job id of the claim. The uploads, and only they, live under COMPOSITION_UPLOAD_PREFIX: the edge gives
 * that prefix a larger body limit than the rest of /api/render/. They use the same protocol as the video push (bearer,
 * signed link, x-content-sha256, content-length), so the worker's `pushFile` works unchanged.
 */

const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');
export const compositionUploadPath = (jobId: string, name: string) =>
  `${COMPOSITION_UPLOAD_PREFIX}${jobId}/${encodeURIComponent(name)}`;
export const compositionBackgroundPath = (jobId: string) =>
  `/api/render/composition-jobs/${jobId}/background`;
/** Signed-link names: the prefixes keep them apart from video and image links. */
const uploadLinkName = (file: string) => `compose:${file}`;
const BACKGROUND_LINK = 'compose-bg';
const FILE_NAMES = BLOG_COVER_SIZES.map(compositionFileName);

const LOST = () => new HttpError(409, 'lease_lost', 'this attempt no longer holds the composition job');

export function compositionJobRoutes(ctx: Ctx, deps: { worker: WorkerAuth }) {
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
      const j = await one(ctx.pool, 'SELECT * FROM composition_jobs WHERE job_id=$1', [jobId]);
      const now = ctx.clock.now().getTime();
      if (
        j?.status !== 'running' ||
        j.attempt !== attempt ||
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

    /** Checks a signed link; a refusal is logged and thrown. */
    async function link(
      req: FastifyRequest,
      query: { attempt?: string | undefined; exp?: string | undefined; sig?: string | undefined },
      w: Row,
      c: { method: 'GET' | 'PUT'; renderId: string; name: string },
      action: string,
    ): Promise<{ attempt: number; exp: number }> {
      try {
        return await verifySignedLink(ctx, c, query);
      } catch (err) {
        await logDenied(ctx, {
          workerId: w.id,
          action,
          renderId: c.renderId,
          ip: req.ip,
          outcome: `denied: ${(err as Error).message}`,
        });
        throw err;
      }
    }

    app.post(
      '/api/render/composition-jobs/claim',
      { schema: { body: CompositionClaimRequestSchema } },
      async (req, reply) => {
        const w = await worker(req, 'compose-claim', req.body.version);
        const server = await serverVersion(ctx);
        await beatHeartbeat(ctx, 'render', { version: req.body.version });
        if (workerOutdated(req.body.version, server)) {
          await logDenied(ctx, {
            workerId: w.id,
            action: 'compose-claim',
            ip: req.ip,
            outcome: 'denied: outdated',
          });
          throw new HttpError(
            409,
            WORKER_OUTDATED_CODE,
            workerOutdatedMessage(req.body.version, server as string),
          );
        }
        const urlExp = ctx.clock.now().getTime() + COMPOSITION_URL_TTL_MS;
        const c = await claimCompositionJob(ctx, { workerId: w.id, urlExp });
        if (!c) return reply.code(204).send();
        const j = c.row;
        const jobId = j.job_id as string;
        const attempt = j.attempt as number;
        const bgQuery = await signedQuery(
          ctx,
          { method: 'GET', renderId: jobId, attempt, name: BACKGROUND_LINK },
          COMPOSITION_URL_TTL_MS,
          urlExp,
        );
        const uploadUrls: Record<string, string> = {};
        for (const file of FILE_NAMES)
          uploadUrls[file] =
            `${compositionUploadPath(jobId, file)}?${await signedQuery(ctx, { method: 'PUT', renderId: jobId, attempt, name: uploadLinkName(file) }, COMPOSITION_URL_TTL_MS, urlExp)}`;
        await logWorker(ctx, {
          workerId: w.id,
          action: 'compose-claim',
          renderId: jobId,
          ip: req.ip,
          outcome: `attempt ${attempt}`,
        });
        return {
          jobId,
          attempt,
          leaseUntil: new Date(j.lease_until).toISOString(),
          heartbeatMs: COMPOSITION_HEARTBEAT_MS,
          input: {
            headline: j.title as string,
            kicker: COMPOSED_KICKER,
            streamVersion: j.stream_version as number,
            background: {
              url: `${compositionBackgroundPath(jobId)}?${bgQuery}`,
              sha256: c.background.sha256,
              bytes: c.background.bytes,
            },
            sizes: [...BLOG_COVER_SIZES],
          },
          uploadUrls,
        };
      },
    );

    app.get(
      '/api/render/composition-jobs/:id/background',
      {
        schema: {
          params: IdParamsSchema,
          querystring: z.object({
            attempt: z.string().optional(),
            exp: z.string().optional(),
            sig: z.string().optional(),
          }),
        },
      },
      async (req, reply) => {
        const w = await worker(req, 'compose-background');
        const id = req.params.id;
        const l = await link(
          req,
          req.query,
          w,
          { method: 'GET', renderId: id, name: BACKGROUND_LINK },
          'compose-background',
        );
        const j = await held(req, w, id, l.attempt, 'compose-background', true);
        if (Number(j.claim_exp) !== l.exp) {
          await logDenied(ctx, {
            workerId: w.id,
            action: 'compose-background',
            renderId: id,
            ip: req.ip,
            outcome: 'denied: link of another claim',
          });
          throw LOST();
        }
        const bg = await readCoverAsset(ctx, j.background_key, '1280x720');
        if (!bg) throw notFound('the background picture is not stored', 'background_missing');
        return reply.header('content-type', 'image/png').header('cache-control', 'no-store').send(bg);
      },
    );

    app.post(
      '/api/render/composition-jobs/:id/heartbeat',
      { schema: { params: IdParamsSchema, body: CompositionHeartbeatRequestSchema } },
      async (req) => {
        const w = await worker(req, 'compose-heartbeat');
        await held(req, w, req.params.id, req.body.attempt, 'compose-heartbeat', false);
        const until = await extendCompositionLease(
          ctx,
          { jobId: req.params.id, attempt: req.body.attempt },
          w.id,
        );
        if (!until) {
          await logDenied(ctx, {
            workerId: w.id,
            action: 'compose-heartbeat',
            renderId: req.params.id,
            ip: req.ip,
            outcome: 'denied: lease lost',
          });
          throw LOST();
        }
        return { leaseUntil: until.toISOString() };
      },
    );

    // Composed files travel as the raw request body: the route of this child plugin only (5 MB per file).
    await fastify.register(async (inner) => {
      const limit = BLOG_COVER_ASSET.maxBytes + 1024;
      inner.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: limit }, (_req, body, done) =>
        done(null, body),
      );
      typed(inner).put(
        `${COMPOSITION_UPLOAD_PREFIX}:id/:name`,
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
          const w = await worker(req, 'compose-upload');
          const { id, name } = req.params;
          if (!COMPOSITION_FILE_RE.test(name)) throw notFound('no such composed file');
          const l = await link(
            req,
            req.query,
            w,
            { method: 'PUT', renderId: id, name: uploadLinkName(name) },
            'compose-upload',
          );
          const j = await held(req, w, id, l.attempt, 'compose-upload', true);
          if (Number(j.claim_exp) !== l.exp) {
            await logDenied(ctx, {
              workerId: w.id,
              action: 'compose-upload',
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
            throw new HttpError(413, 'too_large', 'a composed file is at most 5 MB');
          const declared = Number(req.headers['content-length']);
          if (Number.isFinite(declared) && declared !== body.length)
            throw badRequest('length_mismatch', 'the body is not as long as content-length says');
          if (sha256(body) !== want) {
            await logDenied(ctx, {
              workerId: w.id,
              action: 'compose-upload',
              renderId: id,
              ip: req.ip,
              outcome: `denied: ${name} differs`,
            });
            throw badRequest('hash_mismatch', `${name} does not match its sha256`);
          }
          // a slot of an earlier claim is overwritten; this claim's slot only takes the same bytes again
          const stored = await one(
            ctx.pool,
            `INSERT INTO composition_job_files (job_id, name, attempt, claim_exp, sha256, bytes, data, created_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
             ON CONFLICT (job_id, name) DO UPDATE SET attempt=EXCLUDED.attempt, claim_exp=EXCLUDED.claim_exp,
                    sha256=EXCLUDED.sha256, bytes=EXCLUDED.bytes, data=EXCLUDED.data, created_at=EXCLUDED.created_at
               WHERE composition_job_files.attempt <> EXCLUDED.attempt
                  OR composition_job_files.claim_exp <> EXCLUDED.claim_exp
             RETURNING 1 AS x`,
            [id, name, l.attempt, l.exp, want, body.length, body, ctx.clock.now()],
          );
          if (stored) return { ok: true, name, bytes: body.length };
          const prev = await one(
            ctx.pool,
            'SELECT sha256 FROM composition_job_files WHERE job_id=$1 AND name=$2',
            [id, name],
          );
          if (prev?.sha256 === want) return { ok: true, name, bytes: body.length, repeated: true };
          throw new HttpError(409, 'already_uploaded', `${name} was already uploaded with other content`);
        },
      );
    });

    app.post(
      '/api/render/composition-jobs/:id/complete',
      { schema: { params: IdParamsSchema, body: CompositionCompleteRequestSchema } },
      async (req) => {
        const w = await worker(req, 'compose-complete');
        const j = await held(req, w, req.params.id, req.body.attempt, 'compose-complete', true);
        const names = Object.keys(req.body.files);
        if (names.length !== FILE_NAMES.length || !FILE_NAMES.every((n) => names.includes(n)))
          throw badRequest('incomplete', `send exactly ${FILE_NAMES.join(', ')}`);
        const staged = await rows(
          ctx.pool,
          'SELECT name, attempt, claim_exp, sha256, bytes, data FROM composition_job_files WHERE job_id=$1',
          [j.job_id],
        );
        const byName = new Map(staged.map((f) => [f.name as string, f]));
        const images = {} as CoverImages;
        for (const size of BLOG_COVER_SIZES) {
          const name = compositionFileName(size);
          const want = req.body.files[name] as { sha256: string; size: number };
          const f = byName.get(name);
          if (!f || f.attempt !== j.attempt || Number(f.claim_exp) !== Number(j.claim_exp))
            throw badRequest('missing_artifact', `${name} was not uploaded`);
          if (f.sha256 !== want.sha256 || f.bytes !== want.size || sha256(f.data) !== want.sha256)
            throw badRequest('hash_mismatch', `${name} on the server does not match its sha256 and size`);
          images[size as BlogCoverSize] = f.data as Buffer;
        }
        const status = await completeCompositionJob(
          ctx,
          { jobId: j.job_id, attempt: j.attempt },
          w.id,
          images,
        );
        if (!status) throw LOST();
        await logWorker(ctx, {
          workerId: w.id,
          action: 'compose-complete',
          renderId: j.job_id,
          ip: req.ip,
          outcome: status,
        });
        // stale is not an error: the post changed since the claim and is composed again later
        return { status };
      },
    );

    app.post(
      '/api/render/composition-jobs/:id/fail',
      { schema: { params: IdParamsSchema, body: CompositionFailRequestSchema } },
      async (req) => {
        const w = await worker(req, 'compose-fail');
        const j = await held(req, w, req.params.id, req.body.attempt, 'compose-fail', false);
        const status = await failCompositionJob(
          ctx,
          { jobId: j.job_id, attempt: j.attempt },
          w.id,
          req.body.message,
        );
        if (!status) throw LOST();
        await logWorker(ctx, {
          workerId: w.id,
          action: 'compose-fail',
          renderId: j.job_id,
          ip: req.ip,
          outcome: req.body.message.slice(0, 480),
        });
        return { status };
      },
    );
  };
}
