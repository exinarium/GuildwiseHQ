import { type CeoActionsQuery, opOf, PUBLIC_REPORT_BODY_MAX, type PublicAdaReport } from '@aom/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authenticateOrgKey, type OrgKeyAuth } from '../../commands/org-keys.ts';
import type { Ctx } from '../../context.ts';
import { iso, one, rows } from '../../db/sql.ts';
import { HttpError, notFound } from '../../errors.ts';
import { keysetPage } from '../../public-api/keyset.ts';
import { ceoName } from '../../push/ceo-name.ts';
import { listActions, toActionDto } from '../../queries/ceo.ts';
import { typed } from '../util.ts';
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
      `${await ceoName(ctx.pool, key.orgId)}’s report needs a key that covers every active project`,
      {
        required: 'ada:read',
        reason: 'ada_read_needs_all_projects',
      },
    );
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
      return keysetPage(
        req.query,
        {
          filters: { since: req.query.since ?? null },
          shape: ['uuid'],
          positionOf: (d: ReturnType<typeof toDecision>) => [d.id],
        },
        async (after, take) => {
          const res = await listActions(
            ctx.pool,
            key.orgId,
            {
              mode: 'decided',
              limit: take - 1,
              ...(req.query.since ? { from: req.query.since } : {}),
            } as CeoActionsQuery,
            (after?.[0] as string | undefined) ?? null,
          );
          return { rows: res.actions.map(toDecision), more: res.next !== null };
        },
      );
    });
  };
}
