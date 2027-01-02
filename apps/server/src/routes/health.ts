import { OrgHealthCheckResponseSchema, OrgHealthResponseSchema } from '@aom/shared';
import type { FastifyInstance } from 'fastify';
import { requireOrg } from '../auth/guards.ts';
import { requestPreflightCheck } from '../commands/preflight.ts';
import type { Ctx } from '../context.ts';
import { orgHealth } from '../queries/org-health.ts';
import { typed } from './util.ts';

/**
 * Settings "Is everything working?": the preflight records the runners reported for the organization's computers, and
 * "Check again". The checks run on the computers; nothing here calls a model or a provider, or stores a sign-in.
 */
export function healthRoutes(ctx: Ctx) {
  return async (fastify: FastifyInstance) => {
    const app = typed(fastify);

    app.get('/api/org/health', { schema: { response: { 200: OrgHealthResponseSchema } } }, async (req) => {
      const s = await requireOrg(ctx, req, { min: 'member' });
      return orgHealth(ctx, { userId: s.session.user.id, orgId: s.orgId, role: s.role });
    });

    app.post(
      '/api/org/health/check',
      { schema: { response: { 202: OrgHealthCheckResponseSchema } } },
      async (req, reply) => {
        const s = await requireOrg(ctx, req, { min: 'member' });
        reply.code(202);
        return requestPreflightCheck(ctx, { userId: s.session.user.id, orgId: s.orgId, role: s.role });
      },
    );
  };
}
