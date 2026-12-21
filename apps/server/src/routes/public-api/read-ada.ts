import {
  type CeoActionsQuery,
  encodeCursor,
  opOf,
  PUBLIC_REPORT_BODY_MAX,
  type PublicAdaReport,
  type PublicThreadMessage,
  pageLimit,
} from '@aom/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authenticateOrgKey, type OrgKeyAuth } from '../../commands/org-keys.ts';
import type { Ctx } from '../../context.ts';
import { iso, one, type Queryable, rows } from '../../db/sql.ts';
import { HttpError, notFound } from '../../errors.ts';
import { listActions, toActionDto } from '../../queries/ceo.ts';
import { typed } from '../util.ts';
import { filterHash, pageOf, readCursor, uuidAt } from './paging.ts';
import { cut, toDecision } from './project-dto.ts';
import { ListQuery } from './read-projects.ts';

/**
 * Ada's report and decisions are organization-wide: a key sees them only when it covers every active project of the
 * organization (a project-limited key must not learn about projects it cannot see).
 */
async function assertAllProjects(ctx: Ctx, key: OrgKeyAuth): Promise<void> {
  const all = await rows(
    ctx.pool,
    `SELECT id FROM projects WHERE org_id=$1 AND status='active' AND kind='project'`,
    [key.orgId],
  );
  if (all.some((p) => !key.projectIds.includes(p.id as string)))
    throw new HttpError(
      403,
      'insufficient_scope',
      'Ada’s report needs a key that covers every active project',
      {
        required: 'ada:read',
        reason: 'ada_read_needs_all_projects',
      },
    );
}

/** The thread of the key's own chat with Ada (created by the chat card); null while there is none. */
export async function findKeyAdaThread(
  db: Queryable,
  orgId: string,
  operatorUserId: string,
): Promise<string | null> {
  const t = await one(
    db,
    `SELECT id FROM threads WHERE org_id=$1 AND created_by=$2 AND kind='persona_chat' AND deleted_at IS NULL
      ORDER BY created_at DESC, id DESC LIMIT 1`,
    [orgId, operatorUserId],
  );
  return (t?.id as string | undefined) ?? null;
}

const ReportQuery = z.object({
  date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
});
const DecidedQuery = ListQuery.extend({ since: z.string().datetime().optional() });

export function readAdaRoutes(ctx: Ctx) {
  return async (fastify: FastifyInstance) => {
    const app = typed(fastify);

    app.get(
      '/api/v1/ada/report',
      { schema: { querystring: ReportQuery } },
      async (req, reply): Promise<PublicAdaReport> => {
        const key = await authenticateOrgKey(ctx, req, reply, opOf('ada.report'));
        await assertAllProjects(ctx, key);
        const r = await one(
          ctx.pool,
          `SELECT * FROM desk_items WHERE org_id=$1 AND subkind='ceo_report' AND project_id IS NULL
            AND ($2::text IS NULL OR data->'digest'->>'localDate' = $2)
          ORDER BY created_at DESC, id DESC LIMIT 1`,
          [key.orgId, req.query.date ?? null],
        );
        if (!r) throw notFound('no report found', 'report_not_found');
        const data = (r.data ?? {}) as {
          fallback?: boolean;
          digest?: { localDate?: string; resolvedByBa?: Array<{ id: string; title: string; how: string }> };
          ceo?: { actions?: Array<{ id: string; class: string; mode: string; subject: string | null }> };
        };
        const actions = data.ceo?.actions ?? [];
        const decidedIds = actions.filter((a) => a.mode === 'decided').map((a) => a.id);
        const decided = decidedIds.length
          ? await rows(
              ctx.pool,
              `SELECT * FROM ceo_actions WHERE org_id=$1 AND id = ANY($2::uuid[]) ORDER BY created_at DESC, id`,
              [key.orgId, decidedIds],
            )
          : [];
        const body = cut(String(r.body ?? ''), PUBLIC_REPORT_BODY_MAX);
        return {
          id: r.id,
          date: data.digest?.localDate ?? null,
          postedAt: iso(r.created_at) as string,
          fallback: data.fallback === true,
          needsYou: actions
            .filter((a) => a.mode === 'recommended')
            .map((a) => ({ actionId: a.id, class: a.class, subject: a.subject ?? null })),
          decidedForYou: decided.map((a) => toDecision(toActionDto(a))),
          handledByTheTeam: (data.digest?.resolvedByBa ?? []).map((x) => ({
            id: x.id,
            title: x.title,
            outcome: x.how,
          })),
          body: body.text,
          bodyTruncated: body.cut,
        };
      },
    );

    app.get('/api/v1/ada/decided-for-you', { schema: { querystring: DecidedQuery } }, async (req, reply) => {
      const key = await authenticateOrgKey(ctx, req, reply, opOf('ada.decided'));
      await assertAllProjects(ctx, key);
      const filters = { since: req.query.since ?? null };
      const after = readCursor(req.query.cursor, filters, 1);
      const limit = pageLimit(req.query.limit);
      const res = await listActions(
        ctx.pool,
        key.orgId,
        { mode: 'decided', limit, ...(req.query.since ? { from: req.query.since } : {}) } as CeoActionsQuery,
        after ? uuidAt(after, 0) : null,
      );
      const data = res.actions.map(toDecision);
      const last = data[data.length - 1];
      return { data, nextCursor: res.next && last ? encodeCursor([last.id, filterHash(filters)]) : null };
    });

    app.get('/api/v1/ada/messages', { schema: { querystring: ListQuery } }, async (req, reply) => {
      const key = await authenticateOrgKey(ctx, req, reply, opOf('ada.messages'));
      const filters = {};
      const after = readCursor(req.query.cursor, filters, 1);
      const limit = pageLimit(req.query.limit);
      const threadId = await findKeyAdaThread(ctx.pool, key.orgId, key.operatorUserId);
      if (!threadId) return { data: [], nextCursor: null };
      const list = await rows(
        ctx.pool,
        `SELECT m.*, u.display_name AS user_name, a.name AS agent_name FROM thread_messages m
           LEFT JOIN users u ON u.id = m.author_user_id LEFT JOIN agents a ON a.id = m.author_agent_id
          WHERE m.thread_id=$1
            AND ($2::uuid IS NULL OR (m.created_at, m.event_seq, m.id) > (
                  SELECT c.created_at, c.event_seq, c.id FROM thread_messages c WHERE c.id=$2 AND c.thread_id=$1))
          ORDER BY m.created_at, m.event_seq, m.id LIMIT $3`,
        [threadId, after ? uuidAt(after, 0) : null, limit + 1],
      );
      return pageOf(
        list.map((m): PublicThreadMessage => {
          const b = cut(String(m.body ?? ''), 20_000);
          return {
            id: m.id,
            kind: m.kind,
            authorKind: m.author_kind,
            authorName: m.user_name ?? m.agent_name ?? null,
            body: b.text,
            createdAt: iso(m.created_at) as string,
            outside: m.author_user_id === key.operatorUserId,
            ...(b.cut ? { truncated: true as const, bodyLength: String(m.body).length } : {}),
          };
        }),
        limit,
        (m) => [m.id],
        filters,
      );
    });
  };
}
