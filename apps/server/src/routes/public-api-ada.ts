import { AdaMessagesQuerySchema, type PostAdaMessageRequest, PostAdaMessageRequestSchema } from '@aom/shared';
import type { FastifyInstance } from 'fastify';
import { assertAdaMessageRate, keyThreadPage, postKeyMessage } from '../ceo/key-chat.ts';
import { authenticateOrgKey, logOrgApiRequest } from '../commands/org-keys.ts';
import type { Ctx } from '../context.ts';
import { registerWrite } from './public-api-write.ts';
import { typed } from './util.ts';

/**
 * Chat with Ada through the public API (API-1 D6, section 8.2). The write goes through the write pipeline (scope
 * `ada:chat`, idempotency key, never-list); the Ada-authority actions have no route at all (they are denied actions).
 */
export function publicApiAdaRoutes(ctx: Ctx) {
  return async (fastify: FastifyInstance) => {
    const app = typed(fastify);
    app.addHook('onSend', async (req, reply, payload) => {
      await logOrgApiRequest(ctx, req, reply.statusCode);
      return payload;
    });

    registerWrite(
      fastify,
      ctx,
      'ada.message.post',
      async ({ ctx, req, key, operator }) => {
        await assertAdaMessageRate(ctx, key);
        const out = await postKeyMessage(ctx, key, operator, req.body as PostAdaMessageRequest);
        return { status: 202, body: out };
      },
      { schema: { body: PostAdaMessageRequestSchema } },
    );

    app.get(
      '/api/v1/ada/messages',
      { schema: { querystring: AdaMessagesQuerySchema } },
      async (req, reply) => {
        const key = await authenticateOrgKey(ctx, req, reply, {
          operation: 'ada.messages.list',
          scope: 'ada:chat',
          rateClass: 'read',
        });
        return keyThreadPage(ctx, key, req.query.cursor, req.query.limit);
      },
    );
  };
}
