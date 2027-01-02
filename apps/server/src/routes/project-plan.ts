import {
  AnswerPlanQuestionRequestSchema,
  EditPlanRequestSchema,
  RedraftPlanRequestSchema,
  StartFromPlanRequestSchema,
  StartPlanDraftRequestSchema,
} from '@aom/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireOrg } from '../auth/guards.ts';
import {
  answerPlanQuestion,
  discardPlanDraft,
  editPlanDraft,
  getPlanDraft,
  redraftPlan,
  retryPlanDraft,
  startFromPlan,
  startPlanDraft,
} from '../commands/project-plan.ts';
import type { Ctx } from '../context.ts';
import { typed } from './util.ts';

/** The caller's plan draft in the active organization (2.0 B4). Nothing is created until `start`. */
export function projectPlanRoutes(ctx: Ctx) {
  return async (fastify: FastifyInstance) => {
    const app = typed(fastify);
    const who = async (req: Parameters<typeof requireOrg>[1]) => {
      const a = await requireOrg(ctx, req);
      return { user: a.session.user, org: { id: a.orgId, role: a.role } };
    };

    app.get('/api/project-plan', async (req, reply) => {
      const w = await who(req);
      const d = await getPlanDraft(ctx, w.user, w.org);
      if (!d) return reply.code(204).send();
      return d;
    });
    app.post('/api/project-plan', { schema: { body: StartPlanDraftRequestSchema } }, async (req, reply) => {
      const w = await who(req);
      reply.code(201);
      return startPlanDraft(ctx, w.user, w.org, req.body);
    });
    app.put('/api/project-plan', { schema: { body: EditPlanRequestSchema } }, async (req) => {
      const w = await who(req);
      return editPlanDraft(ctx, w.user, w.org, req.body);
    });
    app.post(
      '/api/project-plan/answer',
      { schema: { body: AnswerPlanQuestionRequestSchema } },
      async (req) => {
        const w = await who(req);
        return answerPlanQuestion(ctx, w.user, w.org, req.body);
      },
    );
    app.post('/api/project-plan/retry', { schema: { body: z.object({}).nullish() } }, async (req) => {
      const w = await who(req);
      return retryPlanDraft(ctx, w.user, w.org);
    });
    app.post('/api/project-plan/redraft', { schema: { body: RedraftPlanRequestSchema } }, async (req) => {
      const w = await who(req);
      return redraftPlan(ctx, w.user, w.org, req.body);
    });
    app.post(
      '/api/project-plan/start',
      { schema: { body: StartFromPlanRequestSchema } },
      async (req, reply) => {
        const w = await who(req);
        reply.code(201);
        return startFromPlan(ctx, w.user, w.org, req.body);
      },
    );
    app.delete('/api/project-plan', async (req, reply) => {
      const w = await who(req);
      await discardPlanDraft(ctx, w.user, w.org);
      return reply.code(204).send();
    });
  };
}
