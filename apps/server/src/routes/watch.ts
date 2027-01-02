import {
  WatchAnswerRequestSchema,
  WatchKeyIssueRequestSchema,
  WatchKeyOptionsRequestSchema,
  WatchKeyRenewRequestSchema,
  WatchNotNowRequestSchema,
  WatchUndoRequestSchema,
} from '@aom/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requireOrg, requireUser } from '../auth/guards.ts';
import type { Ctx } from '../context.ts';
import { withDecisionDevice } from '../desk/decision-device.ts';
import { answerWatchPrompt, undoWatchAnswer } from '../watch/answer.ts';
import {
  authenticateWatchKey,
  issueWatchKey,
  removeWatchKey,
  renewWatchKey,
  WatchKeyRefused,
  watchKeyOptions,
  watchKeyState,
} from '../watch/keys.ts';
import { nextPrompt } from '../watch/prompts.ts';
import { typed } from './util.ts';

/**
 * Watch answers. `/api/watch/v1/*` is for the Apple Watch Shortcut: a Bearer `gww_` device key only (cookies and API keys
 * are never read here), no CORS. `/api/devices/watch-keys` is the signed-in settings side: add (passkey), renew
 * (passkey), see and remove (no passkey) the person's watch.
 */
export function watchRoutes(ctx: Ctx) {
  return async (fastify: FastifyInstance) => {
    const app = typed(fastify);

    /** Runs a watch request with its key; a refused key answers 401 (or 429) with the sentence the Shortcut shows. */
    const withKey = async <T>(
      req: FastifyRequest,
      reply: FastifyReply,
      fn: (a: Awaited<ReturnType<typeof authenticateWatchKey>>) => Promise<T>,
    ) => {
      try {
        const a = await authenticateWatchKey(ctx, req);
        return await withDecisionDevice('watch', () => fn(a));
      } catch (err) {
        if (err instanceof WatchKeyRefused)
          return reply
            .code(err.status)
            .send({ error: { code: err.reason, message: err.text }, text: err.text });
        throw err;
      }
    };

    app.get('/api/watch/v1/next', async (req, reply) =>
      withKey(req, reply, ({ key, user }) => nextPrompt(ctx, key, user)),
    );

    app.post('/api/watch/v1/answer', { schema: { body: WatchAnswerRequestSchema } }, async (req, reply) =>
      withKey(req, reply, ({ key, user }) => answerWatchPrompt(ctx, key, user, req.body)),
    );

    app.post('/api/watch/v1/not-now', { schema: { body: WatchNotNowRequestSchema } }, async (req, reply) =>
      withKey(req, reply, ({ key, user }) =>
        answerWatchPrompt(ctx, key, user, { promptId: req.body.promptId, notNow: true }),
      ),
    );

    app.post('/api/watch/v1/undo', { schema: { body: WatchUndoRequestSchema } }, async (req, reply) =>
      withKey(req, reply, ({ key, user }) => undoWatchAnswer(ctx, key, user, req.body.undoToken)),
    );

    app.post(
      '/api/devices/watch-keys/options',
      { schema: { body: WatchKeyOptionsRequestSchema } },
      async (req) => watchKeyOptions(ctx, await requireUser(ctx, req), req.body),
    );

    app.post(
      '/api/devices/watch-keys',
      { schema: { body: WatchKeyIssueRequestSchema } },
      async (req, reply) => {
        const a = await requireOrg(ctx, req);
        return reply.code(201).send(await issueWatchKey(ctx, a.session, a.orgId, req.body));
      },
    );

    app.get('/api/devices/watch-keys/:id', { schema: { params: z.object({ id: z.uuid() }) } }, async (req) =>
      watchKeyState(ctx, await requireUser(ctx, req), req.params.id),
    );

    app.post(
      '/api/devices/watch-keys/:id/renew',
      { schema: { params: z.object({ id: z.uuid() }), body: WatchKeyRenewRequestSchema } },
      async (req) => renewWatchKey(ctx, await requireUser(ctx, req), req.params.id, req.body),
    );

    app.delete(
      '/api/devices/watch-keys/:id',
      { schema: { params: z.object({ id: z.uuid() }) } },
      async (req, reply) => {
        await removeWatchKey(ctx, await requireUser(ctx, req), req.params.id);
        return reply.code(204).send();
      },
    );
  };
}
