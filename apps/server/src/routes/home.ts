import { HomeSummarySchema } from '@aom/shared';
import type { FastifyInstance } from 'fastify';
import { requireOrg } from '../auth/guards.ts';
import type { Ctx } from '../context.ts';
import { homeSummary } from '../queries/home-summary.ts';
import { typed } from './util.ts';

/** Home's summary of the request's organization. Read only: no command, no event, no write. */
export function homeRoutes(ctx: Ctx) {
  return async (fastify: FastifyInstance) => {
    const app = typed(fastify);

    app.get('/api/home', async (req) => {
      const a = await requireOrg(ctx, req);
      return HomeSummarySchema.parse(
        await homeSummary(ctx.pool, {
          orgId: a.orgId,
          userId: a.session.user.id,
          orgRole: a.role,
          now: ctx.clock.now(),
        }),
      );
    });
  };
}
