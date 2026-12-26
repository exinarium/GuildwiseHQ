import { RepoInspectionCreateSchema } from '@aom/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireOrg } from '../auth/guards.ts';
import {
  getRepoInspection,
  listWorkstationRepos,
  startRepoInspection,
} from '../commands/repo-inspections.ts';
import type { Ctx } from '../context.ts';
import { typed } from './util.ts';

/** Bring in existing code (2.0 B6): read a repository on the caller's own computer. Strict bodies, no sign-in accepted. */
export function repoInspectionRoutes(ctx: Ctx) {
  return async (fastify: FastifyInstance) => {
    const app = typed(fastify);
    const who = async (req: Parameters<typeof requireOrg>[1]) => {
      const a = await requireOrg(ctx, req);
      return { user: a.session.user, org: { id: a.orgId, role: a.role } };
    };

    app.post(
      '/api/repo-inspections',
      { schema: { body: RepoInspectionCreateSchema } },
      async (req, reply) => {
        const w = await who(req);
        reply.code(201);
        return startRepoInspection(ctx, w.user, w.org, req.body);
      },
    );
    app.get('/api/repo-inspections/:id', { schema: { params: z.object({ id: z.uuid() }) } }, async (req) => {
      const w = await who(req);
      return getRepoInspection(ctx, w.user, w.org, req.params.id);
    });
    app.get('/api/workstation-repos', async (req) => {
      const w = await who(req);
      return listWorkstationRepos(ctx, w.user, w.org);
    });
  };
}
