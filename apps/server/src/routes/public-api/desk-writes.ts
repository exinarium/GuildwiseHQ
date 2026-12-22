import {
  AnswerDeskItemRequestSchema,
  ApiAnswerDeskItemRequest,
  ApiDismissDeskItemRequest,
  ApiResolveDeskItemRequest,
  isNeverByKeyCode,
  type NeverByKeyCode,
  type OutsideMark,
} from '@aom/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { answerDeskItem, dismissDeskItem, resolveDeskItem } from '../../commands/desk.ts';
import {
  deskRefusalForKey,
  insufficientDeskScope,
  refusalOfDeskRow,
} from '../../commands/org-key-actions.ts';
import type { OrgKeyAuth } from '../../commands/org-keys.ts';
import type { Ctx } from '../../context.ts';
import { one } from '../../db/sql.ts';
import type { Tx } from '../../db/tx.ts';
import { withDecisionDevice } from '../../desk/decision-device.ts';
import { HttpError, notFound } from '../../errors.ts';
import { type Classifier, neverByKey, registerWrite } from '../public-api-write.ts';
import { publicDeskItemOf } from './read-desk.ts';

const ItemParams = z.object({ itemId: z.uuid() });
const WHERE = 'on the Desk';

/** A refusal reason as a never-list code; anything unexpected reads as a passkey item, which no key closes. */
const asNeverCode = (reason: string): NeverByKeyCode => (isNeverByKeyCode(reason) ? reason : 'passkey_level');

/**
 * The gate before the idempotency claim (API-1 5.2): 404 outside the key's projects or for an org-level item, 403
 * `insufficient_scope` for a non-environment item and an environment-only key, otherwise the never-list code.
 */
export const deskClassifier: Classifier = async ({ ctx, req, key }) => {
  const { itemId } = req.params as { itemId: string };
  const refusal = await deskRefusalForKey(ctx, key, itemId);
  if (!refusal) return null;
  if (refusal.scope) throw insufficientDeskScope();
  return asNeverCode(refusal.reason);
};

/** The same gate on the row the command has locked, inside its transaction: a throw rolls the close back. */
export const recheckInTx = (key: OrgKeyAuth, itemId: string) => async (tx: Tx) => {
  const row = await one(tx, 'SELECT kind, subkind, data FROM desk_items WHERE id=$1', [itemId]);
  // A row that cannot be read fails closed as a passkey item.
  const refusal = row ? refusalOfDeskRow(row, key) : { reason: 'passkey_level' as const, scope: false };
  if (!refusal) return;
  if (refusal.scope) throw insufficientDeskScope();
  throw neverByKey(asNeverCode(refusal.reason), WHERE);
};

/** The command's own 404 is the operation's code (API-1 8.2); every other command code passes through. */
const asDeskNotFound = (e: unknown): never => {
  if (e instanceof HttpError && e.status === 404)
    throw notFound('desk item not found', 'desk_item_not_found');
  throw e;
};

const outsideOf = (key: OrgKeyAuth): OutsideMark => ({ source: 'api_key', keyId: key.keyId });

/**
 * Desk writes of the public API: answer, resolve and dismiss, as the key's operator user through the unchanged web
 * commands (so who may answer is the web app's rule). Always recorded as a decision from a computer, whatever the
 * request's device hint says: a key never makes a passkey decision.
 */
export function deskWriteRoutes(ctx: Ctx) {
  return async (fastify: FastifyInstance) => {
    registerWrite(
      fastify,
      ctx,
      'desk.answer',
      async ({ ctx, req, key, operator }) => {
        const { itemId } = req.params as { itemId: string };
        const body = ApiAnswerDeskItemRequest.parse(req.body);
        const parsed = AnswerDeskItemRequestSchema.parse({
          answer: body.answer,
          ...(body.optionId ? { optionId: body.optionId } : {}),
          ledger: { scope: 'decision' },
        });
        const r = await withDecisionDevice('computer', () =>
          answerDeskItem(ctx, operator, itemId, parsed, {
            withinTx: recheckInTx(key, itemId),
            outside: outsideOf(key),
          }),
        ).catch(asDeskNotFound);
        return {
          body: {
            item: await publicDeskItemOf(ctx, key, itemId),
            ledgerEntryId: r.ledgerEntryId,
            unblockedCardIds: r.unblockedCardIds,
          },
        };
      },
      { classify: deskClassifier, schema: { params: ItemParams, body: ApiAnswerDeskItemRequest } },
    );

    registerWrite(
      fastify,
      ctx,
      'desk.resolve',
      async ({ ctx, req, key, operator }) => {
        const { itemId } = req.params as { itemId: string };
        const body = ApiResolveDeskItemRequest.parse(req.body);
        await withDecisionDevice('computer', () =>
          resolveDeskItem(
            ctx,
            operator,
            itemId,
            { resolution: body.resolution, ...(body.note ? { note: body.note } : {}) },
            { withinTx: recheckInTx(key, itemId), outside: outsideOf(key) },
          ),
        ).catch(asDeskNotFound);
        return { body: await publicDeskItemOf(ctx, key, itemId) };
      },
      { classify: deskClassifier, schema: { params: ItemParams, body: ApiResolveDeskItemRequest } },
    );

    registerWrite(
      fastify,
      ctx,
      'desk.dismiss',
      async ({ ctx, req, key, operator }) => {
        const { itemId } = req.params as { itemId: string };
        const body = ApiDismissDeskItemRequest.parse(req.body ?? {});
        await withDecisionDevice('computer', () =>
          dismissDeskItem(ctx, operator, itemId, body.note, {
            withinTx: recheckInTx(key, itemId),
            outside: outsideOf(key),
          }),
        ).catch(asDeskNotFound);
        return { body: await publicDeskItemOf(ctx, key, itemId) };
      },
      { classify: deskClassifier, schema: { params: ItemParams, body: ApiDismissDeskItemRequest } },
    );
  };
}
