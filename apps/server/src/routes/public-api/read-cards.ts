import {
  BOARD_COLUMN_MAX,
  opOf,
  PUBLIC_BODY_MAX,
  type PublicBoard,
  type PublicCard,
  type PublicCardThreadMessage,
  type PublicDiff,
  type PublicHandoff,
  type ThreadMessagesQuery,
} from '@aom/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { cardDiff } from '../../commands/approval.ts';
import { authenticateOrgKey } from '../../commands/org-keys.ts';
import type { Ctx } from '../../context.ts';
import { iso, rows } from '../../db/sql.ts';
import { HttpError, notFound } from '../../errors.ts';
import { byPosition, keysetCursor, keysetPage, keysetSorted } from '../../public-api/keyset.ts';
import { getBoard } from '../../queries/cards.ts';
import { threadMessages } from '../../queries/threads.ts';
import { typed } from '../util.ts';
import { cut, toCardSummary, toPublicCard, toPublicCardMessage } from './project-dto.ts';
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
                  ? keysetCursor(pos(last), cardsFilters({ stage: col.name }))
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
        return keysetSorted(
          req.query,
          { filters: cardsFilters(req.query), positionOf: pos, desc: true },
          list,
        );
      },
    );

    app.get(
      '/api/v1/cards/:card',
      { schema: { params: CardParams } },
      async (req, reply): Promise<PublicCard> => {
        const key = await authenticateOrgKey(ctx, req, reply, opOf('cards.get'));
        const { cardId } = await cardSubject(ctx, key, req.params.card);
        return toPublicCard(ctx, key.operatorUserId, cardId);
      },
    );

    app.get(
      '/api/v1/cards/:card/thread',
      { schema: { params: CardParams, querystring: ThreadQuery } },
      async (req, reply) => {
        const key = await authenticateOrgKey(ctx, req, reply, opOf('cards.thread'));
        const { cardId } = await cardSubject(ctx, key, req.params.card);
        return keysetPage(
          req.query,
          {
            filters: { kind: req.query.kind ?? null },
            shape: ['uuid'],
            positionOf: (m: PublicCardThreadMessage) => [m.id],
          },
          async (after, take) => {
            const res = await threadMessages(
              ctx.pool,
              key.operatorUserId,
              cardId,
              { limit: take - 1 } as ThreadMessagesQuery,
              { afterId: (after?.[0] as string | undefined) ?? null, kind: req.query.kind },
            );
            const operators = new Set(
              (
                await rows(ctx.pool, `SELECT id FROM users WHERE kind='operator' AND id = ANY($1::uuid[])`, [
                  res.messages.map((m) => m.authorUserId).filter(Boolean),
                ])
              ).map((r) => r.id as string),
            );
            // `hasMore` is the query's own probe (limit + 1); the cursor is the last message of the page.
            return {
              rows: res.messages.map((m) =>
                toPublicCardMessage(m, !!m.authorUserId && operators.has(m.authorUserId)),
              ),
              more: res.hasMore,
            };
          },
        );
      },
    );

    app.get(
      '/api/v1/cards/:card/handoffs',
      { schema: { params: CardParams, querystring: ListQuery } },
      async (req, reply) => {
        const key = await authenticateOrgKey(ctx, req, reply, opOf('cards.handoffs'));
        const { cardId } = await cardSubject(ctx, key, req.params.card);
        const list = (after: (string | number)[] | null, take: number) =>
          rows(
            ctx.pool,
            `SELECT h.*, a.name AS agent_name FROM card_handoffs h LEFT JOIN agents a ON a.id = h.agent_id
              WHERE h.card_id=$1
                AND ($2::uuid IS NULL OR (h.created_at, h.event_seq, h.id) > (
                      SELECT x.created_at, x.event_seq, x.id FROM card_handoffs x WHERE x.id=$2 AND x.card_id=$1))
              ORDER BY h.created_at, h.event_seq, h.id LIMIT $3`,
            [cardId, after?.[0] ?? null, take],
          );
        return keysetPage(
          req.query,
          { filters: {}, shape: ['uuid'], positionOf: (h: PublicHandoff) => [h.id] },
          async (after, take) =>
            (await list(after, take)).map((h): PublicHandoff => {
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
