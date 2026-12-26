import { HireCrewRequestSchema } from '@aom/shared';
import type { FastifyInstance } from 'fastify';
import { requireOrg } from '../auth/guards.ts';
import { hireCrew } from '../commands/crews.ts';
import type { Ctx } from '../context.ts';
import { notFound } from '../errors.ts';
import { getAgentDto } from '../queries/agents.ts';
import { typed } from './util.ts';

export function crewRoutes(ctx: Ctx) {
  return async (fastify: FastifyInstance) => {
    const app = typed(fastify);

    // Hires a whole crew in one step: all of it or none of it.
    app.post('/api/crews/hire', { schema: { body: HireCrewRequestSchema } }, async (req, reply) => {
      const a = await requireOrg(ctx, req);
      const out = await hireCrew(ctx, a.session.user, { id: a.orgId }, req.body);
      const agents = await Promise.all(
        out.agentIds.map(async (id) => {
          const dto = await getAgentDto(ctx, a.session.user.id, id);
          if (!dto) throw notFound('agent not found');
          return dto;
        }),
      );
      reply.code(201);
      return { crewId: out.crewId, workstationId: out.workstationId, agents };
    });
  };
}
