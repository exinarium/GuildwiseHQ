import { BacklogFilter, opOf, pageLimit } from '@aom/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { getBacklogItem, listBacklog } from '../../commands/backlog.ts';
import { operatorOf } from '../../commands/org-key-actions.ts';
import { authenticateOrgKey } from '../../commands/org-keys.ts';
import type { Ctx } from '../../context.ts';
import { typed } from '../util.ts';
import { byPosition, pageSorted } from '../../public-api/keyset.ts';
import { toBacklogItem } from './project-dto.ts';
import { ListQuery, ProjectParams } from './read-projects.ts';
import { backlogItemSubject, projectSubject } from './resolve.ts';

const BacklogQuery = ListQuery.extend({
  status: z.enum(['open', 'parked', 'done', 'dropped']).default('open'),
});
const ItemParams = z.object({ itemId: z.uuid() });

export function readBacklogRoutes(ctx: Ctx) {
  return async (fastify: FastifyInstance) => {
    const app = typed(fastify);

    app.get(
      '/api/v1/projects/:projectId/backlog',
      { schema: { params: ProjectParams, querystring: BacklogQuery } },
      async (req, reply) => {
        const key = await authenticateOrgKey(ctx, req, reply, opOf('backlog.list'));
        await projectSubject(ctx, key, req.params.projectId);
        const user = await operatorOf(ctx, key);
        // `parked` arrives with the write cards: until then no item has it and the list is simply empty.
        const filter = BacklogFilter.parse({
          status: [req.query.status === 'parked' ? 'open' : req.query.status],
        });
        const res = await listBacklog(ctx, user, { projectId: req.params.projectId }, filter);
        const items = req.query.status === 'parked' ? [] : res.items.map(toBacklogItem);
        const pos = (b: (typeof items)[number]): [string, string] => [b.createdAt, b.id];
        return pageSorted(items.sort(byPosition(pos, true)), {
          limit: pageLimit(req.query.limit),
          cursor: req.query.cursor,
          filters: { status: req.query.status },
          positionOf: pos,
          desc: true,
        });
      },
    );

    app.get('/api/v1/backlog/:itemId', { schema: { params: ItemParams } }, async (req, reply) => {
      const key = await authenticateOrgKey(ctx, req, reply, opOf('backlog.get'));
      await backlogItemSubject(ctx, key, req.params.itemId);
      return toBacklogItem(await getBacklogItem(ctx, await operatorOf(ctx, key), req.params.itemId));
    });
  };
}
