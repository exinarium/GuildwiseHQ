import {
  governanceInFields,
  keyMayChangeCard,
  notPublicFieldsOf,
  outsideFieldsOf,
  type PublicCard,
  PublicCommentRequestSchema,
  type PublicCreateCardRequest,
  PublicCreateCardRequestSchema,
  type PublicCreateCardResponse,
  type PublicPatchCardRequest,
  PublicPatchCardRequestSchema,
  toInternalCreate,
  toInternalPatch,
} from '@aom/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { commentOnCard, createCard, patchCard } from '../../commands/cards.ts';
import type { OrgKeyAuth } from '../../commands/org-keys.ts';
import type { Ctx } from '../../context.ts';
import { one } from '../../db/sql.ts';
import { badRequest, HttpError } from '../../errors.ts';
import { threadMessageById } from '../../queries/threads.ts';
import { registerWrite } from '../public-api-write.ts';
import { toPublicCard, toPublicCardMessage } from './project-dto.ts';
import { cardSubject, projectSubject } from './resolve.ts';

/**
 * Card and comment writes of the public API (API-1 section 8.2). Each runs through the write pipeline (scope,
 * never-list, idempotency key, the key's operator) and then the web's own card command, so validation, events, history
 * and permissions are the web's. Card governance fields are never accepted; a key's @mention starts nothing.
 */

const CardParams = z.object({ card: z.string().min(1).max(100) });

function assertPublicFields(fields: Record<string, unknown> | undefined): void {
  const bad = notPublicFieldsOf(fields);
  if (bad.length > 0)
    throw badRequest(
      'validation_error',
      `these fields cannot be written through the API: ${bad.join(', ')}`,
      {
        fields: bad,
      },
    );
}

const outsideOf = (key: OrgKeyAuth, body: Parameters<typeof outsideFieldsOf>[0]) => ({
  source: 'api_key' as const,
  keyId: key.keyId,
  ...outsideFieldsOf(body),
});

export function writeCardRoutes(ctx: Ctx) {
  return async (fastify: FastifyInstance) => {
    registerWrite(
      fastify,
      ctx,
      'cards.create',
      async ({ ctx, req, key, operator }) => {
        const body = req.body as PublicCreateCardRequest;
        await projectSubject(ctx, key, body.projectId);
        assertPublicFields(body.fields);
        const out = await createCard(ctx, operator, toInternalCreate(body), {
          outside: outsideOf(key, body),
        });
        const card = await toPublicCard(ctx, operator.id, out.cardId);
        const res: PublicCreateCardResponse<PublicCard> = {
          card,
          specified: body.specify === true && !out.missing?.length,
          ...(out.missing?.length ? { missing: out.missing } : {}),
        };
        return { status: 201, body: res, location: `/api/v1/cards/${card.ref}` };
      },
      {
        schema: { body: PublicCreateCardRequestSchema },
        classify: ({ req }) => governanceInFields(req.body),
      },
    );

    registerWrite(
      fastify,
      ctx,
      'cards.update',
      async ({ ctx, req, key, operator }) => {
        const { cardId } = await cardSubject(ctx, key, (req.params as { card: string }).card);
        const owner = await one<{ owner_user_id: string | null }>(
          ctx.pool,
          'SELECT owner_user_id FROM cards WHERE id=$1',
          [cardId],
        );
        if (!keyMayChangeCard(key, owner?.owner_user_id ?? null))
          throw new HttpError(
            403,
            'forbidden',
            "this key may change only the cards it created (card access 'own')",
          );
        const body = req.body as PublicPatchCardRequest;
        assertPublicFields(body.fields);
        // The key's card access decides (keyMayChangeCard above); with keyMayChange the operator only needs to see the
        // card, so its project role (owner for card access 'all', manager for 'own') is not what allows this change.
        await patchCard(ctx, operator, cardId, toInternalPatch(body), {
          outside: outsideOf(key, body),
          keyMayChange: true,
        });
        return { status: 200, body: await toPublicCard(ctx, operator.id, cardId) };
      },
      {
        schema: { params: CardParams, body: PublicPatchCardRequestSchema },
        classify: ({ req }) => governanceInFields(req.body),
      },
    );

    registerWrite(
      fastify,
      ctx,
      'cards.comment',
      async ({ ctx, req, key, operator }) => {
        const { cardId } = await cardSubject(ctx, key, (req.params as { card: string }).card);
        // No mention handling: an @agent in a key's text starts nothing (API-1 section 10).
        const out = await commentOnCard(ctx, operator, cardId, (req.body as { body: string }).body, {
          outside: { source: 'api_key', keyId: key.keyId },
        });
        const msg = await threadMessageById(ctx.pool, out.messageId);
        if (!msg) throw new Error(`comment ${out.messageId} was not stored`);
        return { status: 201, body: toPublicCardMessage(msg, true) };
      },
      { schema: { params: CardParams, body: PublicCommentRequestSchema } },
    );
  };
}
