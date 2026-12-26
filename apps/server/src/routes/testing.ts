import {
  CardParamsSchema,
  FinalizeCardRequestSchema,
  IdParamsSchema,
  MergeCheckLogParamsSchema,
  MergeCheckLogQuerySchema,
  RegressionRequestSchema,
} from '@aom/shared';
import type { FastifyInstance } from 'fastify';
import { requireUser } from '../auth/guards.ts';
import { loadVisibleCard } from '../authz/scope.ts';
import { requestFinalize } from '../commands/finalize.ts';
import { requestRegression } from '../commands/regression.ts';
import type { Ctx } from '../context.ts';
import { notFound } from '../errors.ts';
import { mergeCheckLog } from '../queries/merge-check.ts';
import { typed } from './util.ts';

/** M4: manager-triggered finalize (until the BA exists) and regression runs. */
export function testingRoutes(ctx: Ctx) {
  return async (fastify: FastifyInstance) => {
    const app = typed(fastify);

    app.post(
      '/api/cards/:id/finalize',
      { schema: { params: CardParamsSchema, body: FinalizeCardRequestSchema.default({}) } },
      async (req) => {
        const s = await requireUser(ctx, req);
        return requestFinalize(ctx, s.user, req.params.id, req.body);
      },
    );

    app.post(
      '/api/projects/:id/regression',
      { schema: { params: IdParamsSchema, body: RegressionRequestSchema } },
      async (req, reply) => {
        const s = await requireUser(ctx, req);
        const r = await requestRegression(ctx, s.user, req.params.id, req.body.platform);
        ctx.services.dispatcher.trigger();
        reply.code(201);
        return r;
      },
    );

    /** The stored output tail of one suite of a merge check of this card (read only; the full log stays on the runner). */
    app.get(
      '/api/cards/:id/merge-checks/:checkId/log',
      { schema: { params: MergeCheckLogParamsSchema, querystring: MergeCheckLogQuerySchema } },
      async (req) => {
        const s = await requireUser(ctx, req);
        const { card } = await loadVisibleCard(ctx.pool, s.user.id, req.params.id);
        const log = await mergeCheckLog(ctx.pool, card.id, req.params.checkId, req.query.suite);
        if (!log) throw notFound('no stored output for this merge check');
        return log;
      },
    );
  };
}
