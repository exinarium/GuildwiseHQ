import { GAME_UPLOAD_LIMITS, GameUploadDtoSchema } from '@aom/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requireOrg } from '../auth/guards.ts';
import {
  addGameUploadFile,
  createGameUpload,
  deleteGameUpload,
  getGameUpload,
} from '../commands/game-uploads.ts';
import { readUploadPartForJob } from '../commands/upload-plan.ts';
import type { Ctx } from '../context.ts';
import { badRequest } from '../errors.ts';
import { runnerOf } from './card-attachments.ts';
import { typed } from './util.ts';

const BODY_LIMIT = GAME_UPLOAD_LIMITS.maxFileBytes + 64 * 1024;
const IdParam = z.object({ id: z.uuid() });

/**
 * The caller's game uploads (docs/investigations/APP-4 section 3, APP-16): one file per request, the file as the raw
 * body, its name (and for a folder its relative path) in the query. Private to the uploader; nothing is served back.
 */
export function gameUploadRoutes(ctx: Ctx) {
  return async (fastify: FastifyInstance) => {
    // Files arrive as the raw body (any content type): this plugin's routes only.
    fastify.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: BODY_LIMIT }, (_req, body, done) =>
      done(null, body),
    );
    const app = typed(fastify);
    const who = async (req: FastifyRequest) => {
      const a = await requireOrg(ctx, req);
      return { user: a.session.user, org: { id: a.orgId, role: a.role } };
    };

    // The computer that puts a game in place fetches the stored parts of the upload its job names (APP-17).
    app.get(
      '/api/runner/game-uploads/:uploadId/parts/:n',
      {
        schema: {
          params: z.object({ uploadId: z.uuid(), n: z.coerce.number().int().min(0).max(100_000) }),
          querystring: z.object({ job: z.uuid() }),
        },
      },
      async (req, reply) => {
        const { workstationId } = await runnerOf(ctx, req);
        const data = await readUploadPartForJob(
          ctx.pool,
          workstationId,
          req.query.job,
          req.params.uploadId,
          req.params.n,
        );
        return reply
          .header('content-type', 'application/octet-stream')
          .header('cache-control', 'no-store')
          .header('x-content-type-options', 'nosniff')
          .send(data);
      },
    );

    app.post('/api/uploads', async (req, reply) => {
      const w = await who(req);
      reply.code(201);
      return GameUploadDtoSchema.parse(await createGameUpload(ctx, w.user, w.org));
    });

    app.post(
      '/api/uploads/:id/files',
      {
        schema: {
          params: IdParam,
          querystring: z.object({
            name: z.string().min(1).max(1000),
            path: z.string().min(1).max(1000).optional(),
          }),
        },
        bodyLimit: BODY_LIMIT,
      },
      async (req) => {
        const w = await who(req);
        if (!Buffer.isBuffer(req.body))
          throw badRequest('file_required', 'send the file as the request body');
        return GameUploadDtoSchema.parse(
          await addGameUploadFile(
            ctx,
            w.user,
            w.org,
            req.params.id,
            req.query.path ?? req.query.name,
            req.body,
          ),
        );
      },
    );

    app.get('/api/uploads/:id', { schema: { params: IdParam } }, async (req) => {
      const w = await who(req);
      return GameUploadDtoSchema.parse(await getGameUpload(ctx, w.user, w.org, req.params.id));
    });

    app.delete('/api/uploads/:id', { schema: { params: IdParam } }, async (req, reply) => {
      const w = await who(req);
      await deleteGameUpload(ctx, w.user, w.org, req.params.id);
      return reply.code(204).send();
    });
  };
}
