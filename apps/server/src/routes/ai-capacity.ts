import {
  AiCapacityResponseSchema,
  AiPlanCapacityListSchema,
  AiPlanIdSchema,
  IdParamsSchema,
  SetAiPlanCapacityRequestSchema,
  SetAiPlanChoiceRequestSchema,
} from '@aom/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireOrg, requireSuperAdmin, requireUser } from '../auth/guards.ts';
import { aiPlanTable, setAiPlanCapacity, setAiPlanChoice } from '../commands/ai-plans.ts';
import type { Ctx } from '../context.ts';
import { aiCapacityForOrg } from '../queries/ai-capacity.ts';
import { typed } from './util.ts';

const metaOf = (req: { ip: string; headers: Record<string, unknown> }) => {
  const ua = req.headers['user-agent'];
  return { ip: req.ip, ...(typeof ua === 'string' ? { userAgent: ua.slice(0, 400) } : {}) };
};

const PlanParamsSchema = z.object({ planId: AiPlanIdSchema });

/** How many agents the AI plans run at once: the organization's number, the table, the owner's plan choice, the operator's edit. */
export function aiCapacityRoutes(ctx: Ctx) {
  return async (fastify: FastifyInstance) => {
    const app = typed(fastify);

    app.get('/api/ai-capacity', async (req) => {
      const a = await requireOrg(ctx, req);
      return AiCapacityResponseSchema.parse(await aiCapacityForOrg(ctx, a.session.user.id, a.orgId));
    });

    app.get('/api/ai-plans', async (req) => {
      await requireUser(ctx, req);
      const rows = await aiPlanTable(ctx);
      return AiPlanCapacityListSchema.parse(rows.map(({ overridden: _o, ...r }) => r));
    });

    app.put(
      '/api/workstations/:id/ai-plan',
      { schema: { params: IdParamsSchema, body: SetAiPlanChoiceRequestSchema } },
      async (req, reply) => {
        const s = await requireUser(ctx, req);
        await setAiPlanChoice(ctx, s.user, req.params.id, req.body);
        reply.code(204);
      },
    );

    app.get('/api/platform/ai-plans', async (req) => {
      await requireSuperAdmin(ctx, req);
      return AiPlanCapacityListSchema.parse(await aiPlanTable(ctx));
    });

    app.put(
      '/api/platform/ai-plans/:planId',
      { schema: { params: PlanParamsSchema, body: SetAiPlanCapacityRequestSchema } },
      async (req) => {
        const s = await requireSuperAdmin(ctx, req);
        return AiPlanCapacityListSchema.parse(
          await setAiPlanCapacity(ctx, s.user, req.params.planId, req.body.agentsAtOnce, metaOf(req)),
        );
      },
    );
  };
}
