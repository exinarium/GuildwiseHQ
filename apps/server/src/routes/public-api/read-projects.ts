import { opOf, type PublicProject, pageLimit } from '@aom/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authenticateOrgKey } from '../../commands/org-keys.ts';
import type { Ctx } from '../../context.ts';
import { iso, rows } from '../../db/sql.ts';
import { getBoard } from '../../queries/cards.ts';
import { getProjectDetail, listProjects } from '../../queries/misc.ts';
import { typed } from '../util.ts';
import { byPosition, pageSorted } from '../../public-api/keyset.ts';
import { toProjectSummary } from './project-dto.ts';
import { projectSubject } from './resolve.ts';

export const ListQuery = z.object({
  cursor: z.string().max(500).optional(),
  limit: z.string().max(10).optional(),
});
export const ProjectParams = z.object({ projectId: z.uuid() });

export function readProjectRoutes(ctx: Ctx) {
  return async (fastify: FastifyInstance) => {
    const app = typed(fastify);

    app.get('/api/v1/projects', { schema: { querystring: ListQuery } }, async (req, reply) => {
      const key = await authenticateOrgKey(ctx, req, reply, opOf('projects.list'));
      const list = (await listProjects(ctx, key.operatorUserId)).filter(
        (p) => key.projectIds.includes(p.id) && p.orgId === key.orgId,
      );
      const extra = await rows(ctx.pool, `SELECT id, created_at FROM projects WHERE id = ANY($1::uuid[])`, [
        list.map((p) => p.id),
      ]);
      const created = new Map(extra.map((r) => [r.id as string, iso(r.created_at) as string]));
      const repos = await rows(
        ctx.pool,
        `SELECT id, project_id, name FROM project_repos WHERE project_id = ANY($1::uuid[]) AND removed_at IS NULL ORDER BY name`,
        [list.map((p) => p.id)],
      );
      const items = list.map((p) => ({
        at: created.get(p.id) ?? '',
        summary: toProjectSummary(
          p,
          repos
            .filter((r) => r.project_id === p.id)
            .map((r) => ({ id: r.id as string, name: r.name as string })),
        ),
      }));
      const pos = (x: (typeof items)[number]): [string, string] => [x.at, x.summary.id];
      const page = pageSorted(items.sort(byPosition(pos, true)), {
        limit: pageLimit(req.query.limit),
        cursor: req.query.cursor,
        filters: {},
        positionOf: pos,
        desc: true,
      });
      return { data: page.data.map((x) => x.summary), nextCursor: page.nextCursor };
    });

    app.get(
      '/api/v1/projects/:projectId',
      { schema: { params: ProjectParams } },
      async (req, reply): Promise<PublicProject> => {
        const key = await authenticateOrgKey(ctx, req, reply, opOf('projects.get'));
        await projectSubject(ctx, key, req.params.projectId);
        const detail = await getProjectDetail(ctx, key.operatorUserId, req.params.projectId);
        const board = await getBoard(ctx, key.operatorUserId, req.params.projectId);
        const phases = await rows(
          ctx.pool,
          `SELECT id, ref, name, status FROM phases WHERE project_id=$1 ORDER BY created_at, id`,
          [req.params.projectId],
        );
        return {
          ...toProjectSummary(
            detail.project,
            detail.repos.filter((r) => !r.removedAt),
          ),
          phases: phases.map((p) => ({ id: p.id, ref: p.ref, name: p.name, status: p.status })),
          board: { stages: board.columns.map((c) => c.name) },
        };
      },
    );
  };
}
