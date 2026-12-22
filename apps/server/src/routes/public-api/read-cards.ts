import {
  BOARD_COLUMN_MAX,
  encodeCursor,
  opOf,
  PUBLIC_BODY_MAX,
  type PublicBoard,
  type PublicCard,
  type PublicCardThreadMessage,
  type PublicDiff,
  type PublicHandoff,
  pageLimit,
  type ThreadMessagesQuery,
} from '@aom/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { cardDiff } from '../../commands/approval.ts';
import { authenticateOrgKey } from '../../commands/org-keys.ts';
import type { Ctx } from '../../context.ts';
import { iso, one, rows } from '../../db/sql.ts';
import { HttpError, notFound } from '../../errors.ts';
import { getBoard, getCardDetail } from '../../queries/cards.ts';
import { threadMessages } from '../../queries/threads.ts';
import { typed } from '../util.ts';
import { byPosition, filterHash, pageOf, pageSorted, readCursor, uuidAt } from './paging.ts';
import { cut, toCardSummary } from './project-dto.ts';
import { ListQuery, ProjectParams } from './read-projects.ts';
import { cardSubject, projectSubject } from './resolve.ts';
import { parseUnifiedDiff } from './unified-diff.ts';

const CardParams = z.object({ card: z.string().min(1).max(100) });
const BoardQuery = z.object({ phaseId: z.union([z.uuid(), z.literal('none')]).optional() });
const CardsQuery = ListQuery.extend({
  status: z.string().max(40).optional(),
  stage: z.string().max(120).optional(),
  q: z.string().max(200).optional(),
});
const ThreadQuery = ListQuery.extend({ kind: z.string().max(40).optional() });
const DiffQuery = z.object({ format: z.enum(['unified', 'stat']).default('stat') });

type Summary = ReturnType<typeof toCardSummary>;
const pos = (c: Summary): [string, string] => [c.updatedAt, c.id];
const cardsFilters = (f: {
  status?: string | undefined;
  stage?: string | undefined;
  q?: string | undefined;
}) => ({
  status: f.status ?? null,
  stage: f.stage ?? null,
  q: f.q?.trim().toLowerCase() || null,
});

async function summariesOf(ctx: Ctx, board: Awaited<ReturnType<typeof getBoard>>) {
  const cards = board.columns.flatMap((c) => c.cards.map((x) => ({ column: c.name, card: x })));
  const repo = new Map(
    (
      await rows(ctx.pool, `SELECT id, repo_id FROM cards WHERE id = ANY($1::uuid[])`, [
        cards.map((c) => c.card.id),
      ])
    ).map((r) => [r.id as string, (r.repo_id as string | null) ?? null]),
  );
  return cards.map((c) => ({
    column: c.column,
    summary: toCardSummary(c.card, repo.get(c.card.id) ?? null),
  }));
}

export function readCardRoutes(ctx: Ctx) {
  return async (fastify: FastifyInstance) => {
    const app = typed(fastify);

    app.get(
      '/api/v1/projects/:projectId/board',
      { schema: { params: ProjectParams, querystring: BoardQuery } },
      async (req, reply): Promise<PublicBoard> => {
        const key = await authenticateOrgKey(ctx, req, reply, opOf('board.get'));
        await projectSubject(ctx, key, req.params.projectId);
        const board = await getBoard(ctx, key.operatorUserId, req.params.projectId, req.query.phaseId);
        const all = await summariesOf(ctx, board);
        return {
          columns: board.columns.map((col) => {
            const mine = all
              .filter((x) => x.column === col.name)
              .map((x) => x.summary)
              .sort(byPosition(pos, true));
            const shown = mine.slice(0, BOARD_COLUMN_MAX);
            const last = shown[shown.length - 1];
            return {
              stage: col.name,
              label: col.name,
              cards: shown,
              nextCursor:
                mine.length > BOARD_COLUMN_MAX && last
                  ? encodeCursor([...pos(last), filterHash(cardsFilters({ stage: col.name }))])
                  : null,
            };
          }),
        };
      },
    );

    app.get(
      '/api/v1/projects/:projectId/cards',
      { schema: { params: ProjectParams, querystring: CardsQuery } },
      async (req, reply) => {
        const key = await authenticateOrgKey(ctx, req, reply, opOf('cards.list'));
        await projectSubject(ctx, key, req.params.projectId);
        const board = await getBoard(ctx, key.operatorUserId, req.params.projectId);
        const q = req.query.q?.trim().toLowerCase();
        const list = (await summariesOf(ctx, board))
          .filter(
            (x) =>
              (!req.query.stage || x.column === req.query.stage) &&
              (!req.query.status || x.summary.status === req.query.status) &&
              (!q || x.summary.title.toLowerCase().includes(q) || x.summary.ref.toLowerCase().includes(q)),
          )
          .map((x) => x.summary)
          .sort(byPosition(pos, true));
        return pageSorted(list, {
          limit: pageLimit(req.query.limit),
          cursor: req.query.cursor,
          filters: cardsFilters(req.query),
          positionOf: pos,
          desc: true,
        });
      },
    );

    app.get(
      '/api/v1/cards/:card',
      { schema: { params: CardParams } },
      async (req, reply): Promise<PublicCard> => {
        const key = await authenticateOrgKey(ctx, req, reply, opOf('cards.get'));
        const { card, cardId } = await cardSubject(ctx, key, req.params.card);
        const detail = await getCardDetail(ctx, key.operatorUserId, cardId);
        const c = detail.card;
        const f = c.fields as Record<string, unknown>;
        const str = (k: string): string | null => (typeof f[k] === 'string' ? (f[k] as string) : null);
        const untrusted = await one(ctx.pool, 'SELECT fields, title FROM card_untrusted WHERE card_id=$1', [
          cardId,
        ]);
        const prUrl = (card.finalize_result as { prUrl?: unknown } | null)?.prUrl;
        return {
          id: c.id,
          ref: c.ref,
          title: c.title,
          status: c.status,
          stage: c.stage,
          priority: c.priority,
          repoId: c.repoId,
          assignee: c.claimedByAgentId
            ? { agentId: c.claimedByAgentId, name: c.claimedByAgentName ?? '' }
            : null,
          blocked: c.status === 'blocked',
          updatedAt: c.updatedAt,
          description: str('context'),
          requirements: str('requirements'),
          acceptanceCriteria: Array.isArray(f.acceptanceCriteria) ? (f.acceptanceCriteria as string[]) : [],
          affectedAreas: str('affectedAreas'),
          constraints: str('constraints'),
          testPlan: str('testPlan'),
          type: c.cardType,
          riskTier: c.riskTier,
          completionAction: c.completionAction,
          groupId: c.lean?.groupId ?? null,
          dependencies: c.dependencies.map((d) => ({
            cardId: d.cardId,
            ref: d.ref,
            title: d.title,
            status: d.status,
          })),
          blockers: detail.blockers?.map((b) => ({ deskItemId: b.deskItemId, title: b.title })) ?? [],
          branch: c.branchName,
          pullRequestUrl: typeof prUrl === 'string' ? prUrl : null,
          createdBy: c.ownerUserId,
          createdAt: c.createdAt,
          outsideContent: {
            fields: ((untrusted?.fields as string[] | undefined) ?? []).length > 0,
            title: !!untrusted?.title,
          },
        };
      },
    );

    app.get(
      '/api/v1/cards/:card/thread',
      { schema: { params: CardParams, querystring: ThreadQuery } },
      async (req, reply) => {
        const key = await authenticateOrgKey(ctx, req, reply, opOf('cards.thread'));
        const { cardId } = await cardSubject(ctx, key, req.params.card);
        const filters = { kind: req.query.kind ?? null };
        const after = readCursor(req.query.cursor, filters, 1);
        const limit = pageLimit(req.query.limit);
        const res = await threadMessages(
          ctx.pool,
          key.operatorUserId,
          cardId,
          { limit } as ThreadMessagesQuery,
          { afterId: after ? uuidAt(after, 0) : null, kind: req.query.kind },
        );
        const operators = new Set(
          (
            await rows(ctx.pool, `SELECT id FROM users WHERE kind='operator' AND id = ANY($1::uuid[])`, [
              res.messages.map((m) => m.authorUserId).filter(Boolean),
            ])
          ).map((r) => r.id as string),
        );
        const data: PublicCardThreadMessage[] = res.messages.map((m) => {
          const b = cut(m.body, PUBLIC_BODY_MAX);
          return {
            id: m.id,
            kind: m.kind,
            authorKind: m.authorKind,
            authorName: m.authorName ?? null,
            body: b.text,
            createdAt: m.createdAt,
            outside:
              (m.authorUserId !== null && operators.has(m.authorUserId)) ||
              (m.data as { untrusted?: unknown } | null)?.untrusted === true,
            ...(b.cut ? { truncated: true as const, bodyLength: m.body.length } : {}),
          };
        });
        // `hasMore` is the query's own probe (limit + 1); the cursor is the last message of the page.
        const last = data[data.length - 1];
        return {
          data,
          nextCursor: res.hasMore && last ? encodeCursor([last.id, filterHash(filters)]) : null,
        };
      },
    );

    app.get(
      '/api/v1/cards/:card/handoffs',
      { schema: { params: CardParams, querystring: ListQuery } },
      async (req, reply) => {
        const key = await authenticateOrgKey(ctx, req, reply, opOf('cards.handoffs'));
        const { cardId } = await cardSubject(ctx, key, req.params.card);
        const after = readCursor(req.query.cursor, {}, 1);
        const limit = pageLimit(req.query.limit);
        const list = await rows(
          ctx.pool,
          `SELECT h.*, a.name AS agent_name FROM card_handoffs h LEFT JOIN agents a ON a.id = h.agent_id
            WHERE h.card_id=$1
              AND ($2::uuid IS NULL OR (h.created_at, h.event_seq, h.id) > (
                    SELECT x.created_at, x.event_seq, x.id FROM card_handoffs x WHERE x.id=$2 AND x.card_id=$1))
            ORDER BY h.created_at, h.event_seq, h.id LIMIT $3`,
          [cardId, after ? uuidAt(after, 0) : null, limit + 1],
        );
        return pageOf(
          list.map((h): PublicHandoff => {
            const n = cut(String(h.note ?? ''), PUBLIC_BODY_MAX);
            return {
              id: h.id,
              stage: h.stage,
              outcome: h.outcome,
              by: h.agent_name ?? null,
              note: n.text,
              createdAt: iso(h.created_at) as string,
              ...(n.cut ? { truncated: true as const, bodyLength: String(h.note).length } : {}),
            };
          }),
          limit,
          (h) => [h.id],
          {},
        );
      },
    );

    app.get(
      '/api/v1/cards/:card/diff',
      { schema: { params: CardParams, querystring: DiffQuery } },
      async (req, reply): Promise<PublicDiff> => {
        const key = await authenticateOrgKey(ctx, req, reply, opOf('cards.diff'));
        const { cardId } = await cardSubject(ctx, key, req.params.card);
        let d: Awaited<ReturnType<typeof cardDiff>>;
        try {
          d = await cardDiff(ctx.pool, { id: key.operatorUserId }, cardId);
        } catch (e) {
          if (e instanceof HttpError && e.status === 404)
            throw notFound('no diff was stored for this card', 'no_diff');
          throw e;
        }
        const parsed = parseUnifiedDiff(d.body, req.query.format === 'unified');
        return { base: d.base, head: d.sha, truncated: d.truncated, ...parsed };
      },
    );
  };
}
