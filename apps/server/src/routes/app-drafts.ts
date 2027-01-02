import {
  AnswerAppDraftRequestSchema,
  MakeAppLiveRequestSchema,
  OpenAppDraftRequestSchema,
  StartAppDraftRequestSchema,
  TweakAppDraftRequestSchema,
} from '@aom/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireOrg } from '../auth/guards.ts';
import { whoOf } from '../auth/org-context.ts';
import {
  answerAppDraft,
  discardAppDraft,
  getAppDraft,
  listAppDrafts,
  makeAppLive,
  openAppDraftPart,
  retryAppDraft,
  startAppDraft,
  tweakAppDraft,
} from '../commands/app-drafts.ts';
import type { Ctx } from '../context.ts';
import { typed } from './util.ts';

const IdParams = z.object({ id: z.uuid() });

/**
 * Describe an app: the caller's own drafts. Only the organization Owner and Admins (the same rule as forms); the
 * project-owner right is checked when the journey is made. Nothing is created until Open in designer or Make it live.
 */
export function appDraftRoutes(ctx: Ctx) {
  return async (fastify: FastifyInstance) => {
    const app = typed(fastify);
    const who = async (req: Parameters<typeof requireOrg>[1]) =>
      whoOf(await requireOrg(ctx, req, { min: 'admin' }));

    app.get('/api/app-drafts', async (req) => listAppDrafts(ctx, await who(req)));
    app.post('/api/app-drafts', { schema: { body: StartAppDraftRequestSchema } }, async (req, reply) => {
      const w = await who(req);
      reply.code(201);
      return startAppDraft(ctx, w, req.body);
    });
    app.get('/api/app-drafts/:id', { schema: { params: IdParams } }, async (req) =>
      getAppDraft(ctx, await who(req), req.params.id),
    );
    app.post(
      '/api/app-drafts/:id/tweak',
      { schema: { params: IdParams, body: TweakAppDraftRequestSchema } },
      async (req) => tweakAppDraft(ctx, await who(req), req.params.id, req.body),
    );
    app.post(
      '/api/app-drafts/:id/answer',
      { schema: { params: IdParams, body: AnswerAppDraftRequestSchema } },
      async (req) => answerAppDraft(ctx, await who(req), req.params.id, req.body),
    );
    app.post(
      '/api/app-drafts/:id/retry',
      { schema: { params: IdParams, body: z.object({}).nullish() } },
      async (req) => retryAppDraft(ctx, await who(req), req.params.id),
    );
    app.post(
      '/api/app-drafts/:id/open',
      { schema: { params: IdParams, body: OpenAppDraftRequestSchema } },
      async (req) => openAppDraftPart(ctx, await who(req), req.params.id, req.body.part),
    );
    app.post(
      '/api/app-drafts/:id/live',
      { schema: { params: IdParams, body: MakeAppLiveRequestSchema } },
      async (req, reply) => {
        const r = await makeAppLive(ctx, await who(req), req.params.id, req.body);
        reply.code(r.created ? 201 : 200);
        return r.set;
      },
    );
    app.delete('/api/app-drafts/:id', { schema: { params: IdParams } }, async (req, reply) => {
      await discardAppDraft(ctx, await who(req), req.params.id);
      return reply.code(204).send();
    });
  };
}
