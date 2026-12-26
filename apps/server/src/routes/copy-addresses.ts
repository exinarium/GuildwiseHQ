import { CopyAddressDtoSchema, IdParamsSchema } from '@aom/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireOrg, requireUser } from '../auth/guards.ts';
import { retryRun } from '../commands/runs.ts';
import type { Ctx } from '../context.ts';
import { copyAddressesOfProject, copyAddressView, ensureCopyAddressIn } from '../copy-address/addresses.ts';
import { one } from '../db/sql.ts';
import { forbidden, notFound } from '../errors.ts';
import { typed } from './util.ts';

const ProjectParamsSchema = z.object({ projectId: z.uuid() });
const AuthorizeBodySchema = z.object({
  host: z.string().min(1).max(300),
  path: z.string().max(2100).default('/'),
});
const ParamsDialSchema = z.object({ dialId: z.uuid() });

/**
 * Owner-only addresses of running copies: the list for the screens, "Try again" for the starter, the first-visit check
 * the app answers for a copy host, and the door the runner dials back to.
 */
export function copyAddressRoutes(ctx: Ctx) {
  return async (fastify: FastifyInstance) => {
    const app = typed(fastify);

    // Only the owner sees an address; everyone else gets 403 and the screens show nothing.
    app.get(
      '/api/projects/:projectId/copy-addresses',
      { schema: { params: ProjectParamsSchema } },
      async (req) => {
        const a = await requireOrg(ctx, req);
        if (a.role !== 'owner') throw forbidden('only the owner can see the address of a test copy');
        const p = await one(ctx.pool, 'SELECT 1 AS x FROM projects WHERE id=$1 AND org_id=$2', [
          req.params.projectId,
          a.orgId,
        ]);
        if (!p) throw notFound('project not found');
        return z.array(CopyAddressDtoSchema).parse(await copyAddressesOfProject(ctx, req.params.projectId));
      },
    );

    app.post('/api/copy-addresses/:id/retry', { schema: { params: IdParamsSchema } }, async (req) => {
      const a = await requireOrg(ctx, req);
      if (a.role !== 'owner') throw forbidden('only the owner can do that');
      const row = await one(
        ctx.pool,
        'SELECT id, org_id, project_id, kind, card_id, env_id FROM copy_addresses WHERE id=$1 AND org_id=$2',
        [req.params.id, a.orgId],
      );
      if (!row) throw notFound('address not found');
      const view = await copyAddressView(ctx, row.id as string);
      // a card's copy belongs to the dispatcher; the starter's is started anew, and the same address follows it
      if (row.kind === 'starter' && row.env_id && view?.failure?.code === 'copy_failed') {
        const fresh = await retryRun(ctx, a.session.user, row.env_id as string);
        await ensureCopyAddressIn(ctx, ctx.pool, {
          orgId: row.org_id as string,
          projectId: row.project_id as string,
          kind: 'starter',
          envId: fresh.id,
          workstationId: fresh.workstationId,
        });
        ctx.services.copyAddresses.envChanged(fresh.id);
      }
      const after = await copyAddressView(ctx, row.id as string);
      return CopyAddressDtoSchema.parse(after);
    });

    // The app's half of the first visit: a signed-in user asks to open a copy host; only the owner is sent on.
    app.post('/api/copy-access/authorize', { schema: { body: AuthorizeBodySchema } }, async (req) => {
      const s = await requireUser(ctx, req);
      return ctx.services.copyAccess.authorize(s, req.body);
    });

    // The runner's door: it dials back here with its token to give the server one pipe to a copy.
    app.get(
      '/api/runner/copy-dial/:dialId',
      { websocket: true, schema: { params: ParamsDialSchema } },
      (socket, req) => {
        const { dialId } = req.params as { dialId: string };
        void ctx.services.copyDial.onSocket(socket, dialId, req.headers.authorization);
      },
    );
  };
}
