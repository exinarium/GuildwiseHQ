import { SetToolPolicyRequestSchema, ToolsOverviewSchema } from '@aom/shared';
import type { FastifyInstance } from 'fastify';
import { requireOrg } from '../auth/guards.ts';
import { setOrgToolPolicy, toolsOverview } from '../commands/tools.ts';
import type { Ctx } from '../context.ts';
import { typed } from './util.ts';

/** Settings > Tools: the organization's tool policy and what is installed on its computers. */
export function toolRoutes(ctx: Ctx) {
  return async (fastify: FastifyInstance) => {
    const app = typed(fastify);

    app.get('/api/tools', async (req) => {
      const a = await requireOrg(ctx, req);
      return ToolsOverviewSchema.parse(await toolsOverview(ctx, a.session.user.id, a.orgId));
    });

    app.put('/api/tools/policy', { schema: { body: SetToolPolicyRequestSchema } }, async (req) => {
      const a = await requireOrg(ctx, req, { min: 'admin' });
      await setOrgToolPolicy(ctx, a.session.user, a.orgId, req.body.policy);
      return ToolsOverviewSchema.parse(await toolsOverview(ctx, a.session.user.id, a.orgId));
    });
  };
}
