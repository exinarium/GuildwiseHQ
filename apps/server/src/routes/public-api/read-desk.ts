import { encodeCursor, opOf, pageLimit } from '@aom/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { refusalOfDeskRow } from '../../commands/org-key-actions.ts';
import { assertKeyProject, authenticateOrgKey } from '../../commands/org-keys.ts';
import type { Ctx } from '../../context.ts';
import { notFound } from '../../errors.ts';
import {
  decodeHistoryCursor,
  encodeHistoryCursor,
  getDeskDto,
  listDesk,
  listDeskHistory,
} from '../../queries/desk.ts';
import { typed } from '../util.ts';
import { byPosition, filterHash, pageSorted, readCursor, strAt, uuidAt } from './paging.ts';
import { toDeskItem } from './project-dto.ts';
import { ListQuery } from './read-projects.ts';
import { deskItemSubject } from './resolve.ts';

const DeskQuery = ListQuery.extend({
  projectId: z.uuid().optional(),
  status: z.enum(['open', 'closed']).default('open'),
});
const HistoryQuery = ListQuery.extend({ projectId: z.uuid().optional() });
const ItemParams = z.object({ itemId: z.uuid() });

export function readDeskRoutes(ctx: Ctx) {
  return async (fastify: FastifyInstance) => {
    const app = typed(fastify);

    app.get('/api/v1/desk', { schema: { querystring: DeskQuery } }, async (req, reply) => {
      const key = await authenticateOrgKey(ctx, req, reply, opOf('desk.list'));
      if (req.query.projectId) assertKeyProject(key, req.query.projectId);
      const res = await listDesk(ctx.pool, key.operatorUserId, key.orgId, {
        projectId: req.query.projectId,
        status: req.query.status,
      });
      // Organization-level items (no project) and items of projects outside the key are never listed.
      const items = res.items
        .filter((d) => d.projectId !== null && key.projectIds.includes(d.projectId))
        .map((d) => toDeskItem(d, refusalOfDeskRow(d, key)));
      const pos = (d: (typeof items)[number]): [string, string] => [d.createdAt, d.id];
      return pageSorted(items.sort(byPosition(pos, true)), {
        limit: pageLimit(req.query.limit),
        cursor: req.query.cursor,
        filters: { projectId: req.query.projectId ?? null, status: req.query.status },
        positionOf: pos,
        desc: true,
      });
    });

    // Registered before `/desk/:itemId`: the fixed path wins in find-my-way, kept in this order for readability.
    app.get('/api/v1/desk/history', { schema: { querystring: HistoryQuery } }, async (req, reply) => {
      const key = await authenticateOrgKey(ctx, req, reply, opOf('desk.history'));
      if (req.query.projectId) assertKeyProject(key, req.query.projectId);
      const filters = { projectId: req.query.projectId ?? null };
      const after = readCursor(req.query.cursor, filters, 2);
      const limit = pageLimit(req.query.limit);
      const res = await listDeskHistory(ctx.pool, key.operatorUserId, key.orgId, {
        limit,
        projectId: req.query.projectId,
        ...(after ? { cursor: encodeHistoryCursor(strAt(after, 0), uuidAt(after, 1)) } : {}),
      });
      const next = decodeHistoryCursor(res.nextCursor ?? undefined);
      return {
        data: res.entries
          .filter((e) => e.project !== null)
          .map((e) => ({
            id: e.id,
            kind: e.kind,
            subkind: e.subkind,
            title: e.title,
            projectKey: e.project?.key ?? null,
            cardRef: e.card?.ref ?? null,
            decision: e.decision,
            decidedAt: e.decidedAt,
          })),
        nextCursor: next ? encodeCursor([next.at, next.id, filterHash(filters)]) : null,
      };
    });

    app.get('/api/v1/desk/:itemId', { schema: { params: ItemParams } }, async (req, reply) => {
      const key = await authenticateOrgKey(ctx, req, reply, opOf('desk.get'));
      await deskItemSubject(ctx, key, req.params.itemId);
      const dto = await getDeskDto(ctx.pool, key.operatorUserId, req.params.itemId);
      if (!dto) throw notFound('desk item not found', 'desk_item_not_found');
      return toDeskItem(dto, refusalOfDeskRow(dto, key));
    });
  };
}
