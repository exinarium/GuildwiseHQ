import { opOf, type PublicDeskHistoryEntry, type PublicDeskItem } from '@aom/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { refusalOfDeskRow } from '../../commands/org-key-actions.ts';
import { assertKeyProject, authenticateOrgKey, type OrgKeyAuth } from '../../commands/org-keys.ts';
import type { Ctx } from '../../context.ts';
import { rows } from '../../db/sql.ts';
import { notFound } from '../../errors.ts';
import { byPosition, keysetPage, keysetSorted, keysetTime, type Position } from '../../public-api/keyset.ts';
import {
  decodeHistoryCursor,
  encodeHistoryCursor,
  getDeskDto,
  listDesk,
  listDeskHistory,
} from '../../queries/desk.ts';
import { typed } from '../util.ts';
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
    `SELECT id, kind, subkind, data, ${keysetTime('updated_at')} AS updated_at_text FROM desk_items WHERE id = ANY($1::uuid[]) AND org_id=$2`,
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
        return keysetSorted(
          req.query,
          { filters, positionOf: pos, desc: true },
          items.sort(byPosition(pos, true)),
        );
      }
      // Closed items: the web query's order (updated_at newest first, then id) as a keyset, so the walk reaches every
      // item. The position is the microsecond `updated_at` text, so rows a microsecond apart are neither skipped nor repeated.
      type Closed = { item: PublicDeskItem; updatedAt: string };
      const page = await keysetPage(
        req.query,
        { filters, shape: ['time', 'uuid'], positionOf: (x: Closed) => [x.updatedAt, x.item.id] },
        async (after, take) => {
          let at = after ? { at: String(after[0]), id: String(after[1]) } : undefined;
          const kept: Closed[] = [];
          for (let batch = 0; batch < 10 && kept.length < take; batch++) {
            const res = await listDesk(ctx.pool, key.operatorUserId, key.orgId, {
              projectId: req.query.projectId,
              status: 'closed',
              closedAfter: at,
              closedLimit: take,
            });
            const decorated = await decorate(res.items);
            const lastScanned = decorated[decorated.length - 1];
            const mine = new Set(res.items.filter(mayList).map((d) => d.id));
            kept.push(...decorated.filter((x) => mine.has(x.item.id)));
            if (res.items.length < take || !lastScanned) return kept;
            at = { at: lastScanned.updatedAt, id: lastScanned.item.id };
          }
          // Ten batches scanned without filling the page: the next page starts after the last row scanned.
          return { rows: kept, more: true, resumeAt: kept.length >= take || !at ? null : [at.at, at.id] };
        },
      );
      return { data: page.data.map((x) => x.item), nextCursor: page.nextCursor };
    });

    // Registered before `/desk/:itemId`: the fixed path wins in find-my-way, kept in this order for readability.
    app.get('/api/v1/desk/history', { schema: { querystring: HistoryQuery } }, async (req, reply) => {
      const key = await authenticateOrgKey(ctx, req, reply, opOf('desk.history'));
      if (req.query.projectId) assertKeyProject(key, req.query.projectId);
      const filters = { projectId: req.query.projectId ?? null };
      const allowed = new Set(
        (
          await rows(ctx.pool, 'SELECT key FROM projects WHERE id = ANY($1::uuid[]) AND org_id=$2', [
            key.projectIds,
            key.orgId,
          ])
        ).map((r) => r.key as string),
      );
      type Entry = Awaited<ReturnType<typeof listDeskHistory>>['entries'][number];
      // The position is the decision time as microsecond text (the entry's `decidedAt` is rounded to milliseconds).
      const exact = new Map<string, string>();
      const page = await keysetPage(
        req.query,
        {
          filters,
          shape: ['time', 'uuid'],
          positionOf: (e: Entry) => [exact.get(e.id) ?? e.decidedAt, e.id],
        },
        async (after, take) => {
          // The web query pages over everything the operator sees: keep the key's projects and page on until full.
          const kept: Entry[] = [];
          let cursor = after ? encodeHistoryCursor(String(after[0]), String(after[1])) : undefined;
          let more = false;
          for (let batch = 0; batch < 10; batch++) {
            const res = await listDeskHistory(ctx.pool, key.operatorUserId, key.orgId, {
              limit: take - 1,
              projectId: req.query.projectId,
              cursor,
            });
            kept.push(...res.entries.filter((e) => e.project !== null && allowed.has(e.project.key)));
            cursor = res.nextCursor ?? undefined;
            more = cursor !== undefined;
            if (kept.length >= take || !more) break;
          }
          const times = await rows(
            ctx.pool,
            `SELECT id, ${keysetTime('answered_at')} AS at FROM desk_items WHERE id = ANY($1::uuid[])`,
            [kept.map((e) => e.id)],
          );
          for (const t of times) exact.set(t.id as string, t.at as string);
          const resume = decodeHistoryCursor(cursor);
          const resumeAt: Position | null = resume ? [resume.at, resume.id] : null;
          return { rows: kept, more, resumeAt: kept.length >= take ? null : resumeAt };
        },
      );
      return {
        data: page.data.map(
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
        nextCursor: page.nextCursor,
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
