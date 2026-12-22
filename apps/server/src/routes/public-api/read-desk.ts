import {
  encodeCursor,
  opOf,
  type Page,
  type PublicDeskHistoryEntry,
  type PublicDeskItem,
  pageLimit,
} from '@aom/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { refusalOfDeskRow } from '../../commands/org-key-actions.ts';
import { assertKeyProject, authenticateOrgKey, type OrgKeyAuth } from '../../commands/org-keys.ts';
import type { Ctx } from '../../context.ts';
import { rows } from '../../db/sql.ts';
import { HttpError, notFound } from '../../errors.ts';
import {
  decodeHistoryCursor,
  encodeHistoryCursor,
  getDeskDto,
  listDesk,
  listDeskHistory,
} from '../../queries/desk.ts';
import { typed } from '../util.ts';
import { byPosition, filterHash, pageSorted, readCursor, strAt, uuidAt } from '../../public-api/keyset.ts';
import { toDeskItem } from './project-dto.ts';
import { ListQuery } from './read-projects.ts';
import { deskItemSubject } from './resolve.ts';

const DeskQuery = ListQuery.extend({
  projectId: z.uuid().optional(),
  status: z.enum(['open', 'closed']).default('open'),
});
const HistoryQuery = ListQuery.extend({ projectId: z.uuid().optional() });
const ItemParams = z.object({ itemId: z.uuid() });

/** The server's own kind, subkind and data of Desk rows: what decides whether a key may close an item. */
async function deskFacts(
  ctx: Ctx,
  orgId: string,
  ids: string[],
): Promise<Map<string, { kind: unknown; subkind: unknown; data: unknown; updatedAt: string }>> {
  if (ids.length === 0) return new Map();
  const found = await rows(
    ctx.pool,
    'SELECT id, kind, subkind, data, updated_at::text AS updated_at_text FROM desk_items WHERE id = ANY($1::uuid[]) AND org_id=$2',
    [ids, orgId],
  );
  return new Map(
    found.map((r) => [
      r.id as string,
      { kind: r.kind, subkind: r.subkind, data: r.data, updatedAt: r.updated_at_text as string },
    ]),
  );
}

export function readDeskRoutes(ctx: Ctx) {
  return async (fastify: FastifyInstance) => {
    const app = typed(fastify);

    app.get('/api/v1/desk', { schema: { querystring: DeskQuery } }, async (req, reply) => {
      const key = await authenticateOrgKey(ctx, req, reply, opOf('desk.list'));
      if (req.query.projectId) assertKeyProject(key, req.query.projectId);
      const filters = { projectId: req.query.projectId ?? null, status: req.query.status };
      const limit = pageLimit(req.query.limit);
      // Organization-level items (no project) and items of projects outside the key are never listed.
      const mayList = (d: { projectId: string | null }) =>
        d.projectId !== null && key.projectIds.includes(d.projectId);
      const decorate = async (list: Awaited<ReturnType<typeof listDesk>>['items']) => {
        const facts = await deskFacts(
          ctx,
          key.orgId,
          list.map((d) => d.id),
        );
        return list.map((d) => ({
          item: toDeskItem(d, refusalOfDeskRow(facts.get(d.id) ?? {}, key)),
          updatedAt: facts.get(d.id)?.updatedAt ?? d.createdAt,
        }));
      };
      if (req.query.status === 'open') {
        const res = await listDesk(ctx.pool, key.operatorUserId, key.orgId, {
          projectId: req.query.projectId,
          status: 'open',
        });
        const items = (await decorate(res.items.filter(mayList))).map((x) => x.item);
        const pos = (d: (typeof items)[number]): [string, string] => [d.createdAt, d.id];
        return pageSorted(items.sort(byPosition(pos, true)), {
          limit,
          cursor: req.query.cursor,
          filters,
          positionOf: pos,
          desc: true,
        });
      }
      // Closed items: the web query's order (updated_at newest first, then id) as a keyset, so the walk reaches every item.
      const after = readCursor(req.query.cursor, filters, 2);
      let at: { at: string; id: string } | undefined = after
        ? { at: strAt(after, 0), id: uuidAt(after, 1) }
        : undefined;
      if (at && Number.isNaN(Date.parse(at.at)))
        throw new HttpError(400, 'invalid_cursor', 'the cursor cannot be used with this request');
      const kept: Array<{ item: PublicDeskItem; updatedAt: string }> = [];
      let exhausted = false;
      for (let batch = 0; batch < 10 && kept.length <= limit; batch++) {
        const res = await listDesk(ctx.pool, key.operatorUserId, key.orgId, {
          projectId: req.query.projectId,
          status: 'closed',
          closedAfter: at,
          closedLimit: limit + 1,
        });
        const decorated = await decorate(res.items);
        const lastScanned = decorated[decorated.length - 1];
        const mine = new Set(res.items.filter(mayList).map((d) => d.id));
        kept.push(...decorated.filter((x) => mine.has(x.item.id)));
        if (res.items.length < limit + 1 || !lastScanned) {
          exhausted = true;
          break;
        }
        at = { at: lastScanned.updatedAt, id: lastScanned.item.id };
      }
      const page = kept.slice(0, limit);
      const last = page[page.length - 1];
      const next =
        kept.length > limit && last
          ? last
          : exhausted
            ? null
            : at
              ? { updatedAt: at.at, item: { id: at.id } }
              : null;
      return {
        data: page.map((x) => x.item),
        nextCursor: next ? encodeCursor([next.updatedAt, next.item.id, filterHash(filters)]) : null,
      } satisfies Page<PublicDeskItem>;
    });

    // Registered before `/desk/:itemId`: the fixed path wins in find-my-way, kept in this order for readability.
    app.get('/api/v1/desk/history', { schema: { querystring: HistoryQuery } }, async (req, reply) => {
      const key = await authenticateOrgKey(ctx, req, reply, opOf('desk.history'));
      if (req.query.projectId) assertKeyProject(key, req.query.projectId);
      const filters = { projectId: req.query.projectId ?? null };
      const after = readCursor(req.query.cursor, filters, 2);
      const limit = pageLimit(req.query.limit);
      const allowed = new Set(
        (
          await rows(ctx.pool, 'SELECT key FROM projects WHERE id = ANY($1::uuid[]) AND org_id=$2', [
            key.projectIds,
            key.orgId,
          ])
        ).map((r) => r.key as string),
      );
      // The web query pages over everything the operator sees: keep the key's projects and page on until full.
      const kept: Awaited<ReturnType<typeof listDeskHistory>>['entries'] = [];
      let cursor: string | undefined = after
        ? encodeHistoryCursor(strAt(after, 0), uuidAt(after, 1))
        : undefined;
      let more = false;
      for (let batch = 0; batch < 10; batch++) {
        const res = await listDeskHistory(ctx.pool, key.operatorUserId, key.orgId, {
          limit,
          projectId: req.query.projectId,
          cursor,
        });
        kept.push(...res.entries.filter((e) => e.project !== null && allowed.has(e.project.key)));
        cursor = res.nextCursor ?? undefined;
        more = cursor !== undefined;
        if (kept.length >= limit || !more) break;
      }
      const page = kept.slice(0, limit);
      const last = page[page.length - 1];
      const next =
        kept.length > limit && last
          ? { at: last.decidedAt, id: last.id }
          : more
            ? decodeHistoryCursor(cursor)
            : null;
      return {
        data: page.map(
          (e): PublicDeskHistoryEntry => ({
            id: e.id,
            kind: e.kind,
            subkind: e.subkind,
            title: e.title,
            projectKey: e.project?.key ?? null,
            cardRef: e.card?.ref ?? null,
            decision: e.decision,
            decidedAt: e.decidedAt,
          }),
        ),
        nextCursor: next ? encodeCursor([next.at, next.id, filterHash(filters)]) : null,
      };
    });

    app.get('/api/v1/desk/:itemId', { schema: { params: ItemParams } }, async (req, reply) => {
      const key = await authenticateOrgKey(ctx, req, reply, opOf('desk.get'));
      await deskItemSubject(ctx, key, req.params.itemId);
      return publicDeskItemOf(ctx, key, req.params.itemId);
    });
  };
}

/** One Desk item as the API shows it to this key (open or closed), with whether the key may close it. */
export async function publicDeskItemOf(ctx: Ctx, key: OrgKeyAuth, itemId: string): Promise<PublicDeskItem> {
  const dto = await getDeskDto(ctx.pool, key.operatorUserId, itemId);
  if (!dto) throw notFound('desk item not found', 'desk_item_not_found');
  const facts = await deskFacts(ctx, key.orgId, [dto.id]);
  return toDeskItem(dto, refusalOfDeskRow(facts.get(dto.id) ?? {}, key));
}
