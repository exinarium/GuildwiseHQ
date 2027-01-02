import {
  GameFilesCompareRequestSchema,
  GameFilesCompareSchema,
  GameFilesConfirmRequestSchema,
  GameFilesConfirmResultSchema,
  GameFilesDtoSchema,
} from '@aom/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requireOrg } from '../auth/guards.ts';
import {
  compareProjectGameFiles,
  confirmProjectGameFiles,
  listGameFiles,
  readGameFilesPartForShift,
} from '../commands/game-files.ts';
import type { Ctx } from '../context.ts';
import { runnerOf } from './card-attachments.ts';
import { typed } from './util.ts';

const IdParam = z.object({ id: z.uuid() });

/** The file line of a project made from a web game (docs/investigations/APP-19): its versions and adding files later. */
export function gameFileRoutes(ctx: Ctx) {
  return async (fastify: FastifyInstance) => {
    const app = typed(fastify);
    const who = async (req: FastifyRequest) => {
      const a = await requireOrg(ctx, req);
      return { user: a.session.user, org: { id: a.orgId, role: a.role } };
    };

    app.get('/api/projects/:id/game-files', { schema: { params: IdParam } }, async (req) => {
      const w = await who(req);
      return GameFilesDtoSchema.parse(await listGameFiles(ctx, w.user, w.org, req.params.id));
    });

    app.post(
      '/api/projects/:id/game-files/compare',
      { schema: { params: IdParam, body: GameFilesCompareRequestSchema } },
      async (req) => {
        const w = await who(req);
        return GameFilesCompareSchema.parse(
          await compareProjectGameFiles(ctx, w.user, w.org, req.params.id, req.body),
        );
      },
    );

    app.post(
      '/api/projects/:id/game-files',
      { schema: { params: IdParam, body: GameFilesConfirmRequestSchema } },
      async (req, reply) => {
        const w = await who(req);
        reply.code(201);
        return GameFilesConfirmResultSchema.parse(
          await confirmProjectGameFiles(ctx, w.user, w.org, req.params.id, req.body),
        );
      },
    );

    // The computer running a shift of the card that brings the files in fetches the stored parts they come from.
    app.get(
      '/api/runner/game-files/:versionId/parts/:n',
      {
        schema: {
          params: z.object({ versionId: z.uuid(), n: z.coerce.number().int().min(0).max(100_000) }),
          querystring: z.object({ shift: z.uuid() }),
        },
      },
      async (req, reply) => {
        const { workstationId } = await runnerOf(ctx, req);
        const data = await readGameFilesPartForShift(
          ctx.pool,
          workstationId,
          req.query.shift,
          req.params.versionId,
          req.params.n,
        );
        return reply
          .header('content-type', 'application/octet-stream')
          .header('cache-control', 'no-store')
          .header('x-content-type-options', 'nosniff')
          .send(data);
      },
    );
  };
}
