import {
  AcknowledgeAllCeoDecisionsResponseSchema,
  AnswerDeskItemRequestSchema,
  CorrectCeoDecisionRequestSchema,
  DecideDeskItemRequestSchema,
  DeskHistoryQuerySchema,
  DeskHistoryResponseSchema,
  DeskIdsRequestSchema,
  DeskItemParamsSchema,
  DeskPasskeyChallengeRequestSchema,
  DeskQuerySchema,
  DirectAnswerRequestSchema,
  DismissDeskItemRequestSchema,
  MarkDeskItemsReadResponseSchema,
  NotNowRequestSchema,
  type ResolveDeskItemRequest,
  ResolveDeskItemRequestSchema,
  RestoreDeskItemsResponseSchema,
  STEP_UP_APPROVALS,
  UndoAnswerRequestSchema,
} from '@aom/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireUser } from '../auth/guards.ts';
import { requestedOrgId, resolveOrgId } from '../auth/org-context.ts';
import type { AuthSession } from '../auth/sessions.ts';
import { requireStepUp } from '../auth/step-up.ts';
import { acknowledgeAllCeoDecisions, acknowledgeCeoDecision, correctCeoDecision } from '../ceo/decisions.ts';
import {
  answerDeskItem,
  deskItemForPasskey,
  dismissDeskItem,
  markDeskItemsRead,
  resolveDeskItem,
  restoreDeskItems,
} from '../commands/desk.ts';
import {
  auditPasskeyRefusal,
  issueDeskPasskeyChallenge,
  myApprovalPasskeys,
  refusalReasonOf,
  requiresPasskey,
  verifyDeskPasskeyAssertion,
} from '../commands/desk-passkey.ts';
import type { Ctx } from '../context.ts';
import { one, type Row } from '../db/sql.ts';
import { decideDeskChoice } from '../desk/decide.ts';
import { withDecisionDevice } from '../desk/decision-device.ts';
import { notFound } from '../errors.ts';
import { applyDeskAction, previewDeskAction } from '../push/desk-actions.ts';
import { applyDirectAnswer, notNow, undoDirectAnswer } from '../push/direct-answers.ts';
import { getDeskDto, listDesk, listDeskHistory } from '../queries/desk.ts';
import { typed } from './util.ts';

/**
 * A merge or a release that needs a passkey never asks for the password or code: the passkey proof takes its place
 * (`resolveDeskItem` refuses an approval without it). Every other approval keeps its step-up.
 */
async function requireStepUpToApprove(ctx: Ctx, s: AuthSession, itemId: string, resolution: string) {
  if (resolution !== 'approved') return;
  const item = await one(ctx.pool, 'SELECT * FROM desk_items WHERE id=$1', [itemId]);
  if (item && requiresPasskey(item, resolution)) return;
  if (item?.kind === 'approval' && item.subkind && STEP_UP_APPROVALS.has(item.subkind)) requireStepUp(ctx, s);
}

export function deskRoutes(ctx: Ctx) {
  return async (fastify: FastifyInstance) => {
    const app = typed(fastify);

    const dto = async (userId: string, id: string) => {
      const item = await getDeskDto(ctx.pool, userId, id, ctx.services.runners);
      if (!item) throw notFound('desk item not found');
      return item;
    };

    /** Resolves an item as `/resolve` does: the step-up, the passkey proof and the audit of a refused passkey. */
    const resolveThroughRoute = async (s: AuthSession, id: string, body: ResolveDeskItemRequest) => {
      await requireStepUpToApprove(ctx, s, id, body.resolution);
      const item = await one(ctx.pool, 'SELECT * FROM desk_items WHERE id=$1', [id]);
      const bound = !!item && item.subkind !== 'approval_step' && requiresPasskey(item, body.resolution);
      const proof =
        bound && body.passkey
          ? await verifyDeskPasskeyAssertion(ctx, s.user, item as Row, body.passkey)
          : undefined;
      try {
        // an approval proven with a passkey is recorded as made with the passkey, whatever screen it came from
        const run = () => resolveDeskItem(ctx, s.user, id, body, {}, proof);
        await (proof ? withDecisionDevice('passkey', run) : run());
      } catch (err) {
        // the refusal of a passkey approval is audited with the item, the person and the reason
        const reason = refusalReasonOf(err);
        if (bound && item && reason && (proof || reason === 'passkey_required'))
          await auditPasskeyRefusal(ctx, s.user.id, item, reason, proof);
        throw err;
      }
    };

    app.get('/api/desk', { schema: { querystring: DeskQuerySchema } }, async (req) => {
      const s = await requireUser(ctx, req);
      const orgId = await resolveOrgId(ctx, s, requestedOrgId(req));
      return listDesk(
        ctx.pool,
        s.user.id,
        orgId,
        { ...req.query, snoozed: req.query.snoozed === 'true', now: ctx.clock.now() },
        { runners: ctx.services.runners, now: ctx.clock.now() },
      );
    });

    // What you decided: the closed items the caller could act on, newest first, a page at a time.
    app.get(
      '/api/desk/history',
      { schema: { querystring: DeskHistoryQuerySchema, response: { 200: DeskHistoryResponseSchema } } },
      async (req) => {
        const s = await requireUser(ctx, req);
        const orgId = await resolveOrgId(ctx, s, requestedOrgId(req));
        return listDeskHistory(ctx.pool, s.user.id, orgId, req.query);
      },
    );

    // The CEO's own decisions, for the Owner and Admins to acknowledge or correct (informational items).
    app.post(
      '/api/desk/ceo-decisions/acknowledge-all',
      { schema: { response: { 200: AcknowledgeAllCeoDecisionsResponseSchema } } },
      async (req) => {
        const s = await requireUser(ctx, req);
        const orgId = await resolveOrgId(ctx, s, requestedOrgId(req));
        if (!orgId) throw notFound('organization not found');
        return { acknowledged: await acknowledgeAllCeoDecisions(ctx, s.user, orgId) };
      },
    );

    app.post(
      '/api/desk/:id/ceo-decision/acknowledge',
      { schema: { params: DeskItemParamsSchema } },
      async (req) => {
        const s = await requireUser(ctx, req);
        await acknowledgeCeoDecision(ctx, s.user, req.params.id);
        return dto(s.user.id, req.params.id);
      },
    );

    app.post(
      '/api/desk/:id/ceo-decision/correct',
      { schema: { params: DeskItemParamsSchema, body: CorrectCeoDecisionRequestSchema } },
      async (req) => {
        const s = await requireUser(ctx, req);
        const r = await correctCeoDecision(ctx, s.user, req.params.id, req.body);
        return {
          item: await dto(s.user.id, req.params.id),
          applied: r.applied,
          compensation: r.compensation,
        };
      },
    );

    // S-B1: the one-tap link of a notification. GET only shows what it would do (safe to prefetch); POST applies, for the
    // signed-in person the link was made for, once.
    const TokenParams = z.object({ token: z.string().min(20).max(300) });
    app.get('/api/m/desk/:token', { schema: { params: TokenParams } }, async (req, reply) => {
      void reply.header('cache-control', 'no-store');
      const s = await requireUser(ctx, req);
      return previewDeskAction(ctx, s.user, req.params.token);
    });
    app.post('/api/m/desk/:token/apply', { schema: { params: TokenParams } }, async (req, reply) => {
      void reply.header('cache-control', 'no-store');
      const s = await requireUser(ctx, req);
      // checked before the token is spent, so the retry after the step-up can still use it; a link that is not this
      // person's (or not valid) is refused and audited by applyDeskAction itself
      const preview = await previewDeskAction(ctx, s.user, req.params.token).catch(() => null);
      if (preview?.state === 'ready' && preview.action === 'approve')
        await requireStepUpToApprove(ctx, s, preview.deskItemId, 'approved');
      return withDecisionDevice('one_tap_link', () => applyDeskAction(ctx, s.user, req.params.token));
    });

    // C2: a notification button on a routine item, from the service worker (no page opens). Needs the session of the
    // token's person; the server alone decides the item is routine. The answer is held for the undo window.
    app.post(
      '/api/m/desk/:token/direct',
      { schema: { params: TokenParams, body: DirectAnswerRequestSchema } },
      async (req, reply) => {
        void reply.header('cache-control', 'no-store');
        const s = await requireUser(ctx, req);
        return applyDirectAnswer(ctx, s.user, req.params.token, {
          endpoint: req.body.endpoint,
          userAgent: req.headers['user-agent'],
        });
      },
    );
    app.post(
      '/api/m/desk/undo/:token',
      { schema: { params: TokenParams, body: UndoAnswerRequestSchema } },
      async (req, reply) => {
        void reply.header('cache-control', 'no-store');
        const s = await requireUser(ctx, req);
        return undoDirectAnswer(ctx, s.user, req.params.token);
      },
    );
    // Not now never needs a passkey or a fresh sign-in: it changes nothing, it is only recorded.
    app.post('/api/m/desk/not-now', { schema: { body: NotNowRequestSchema } }, async (req, reply) => {
      void reply.header('cache-control', 'no-store');
      const s = await requireUser(ctx, req);
      return notNow(ctx, s.user, req.body.deskItemId, {
        endpoint: req.body.endpoint,
        userAgent: req.headers['user-agent'],
      });
    });

    // Mark all as read (and the one-click Dismiss of an FYI item): the ids shown; the server skips what is waiting.
    app.post(
      '/api/desk/mark-read',
      { schema: { body: DeskIdsRequestSchema, response: { 200: MarkDeskItemsReadResponseSchema } } },
      async (req) => {
        const s = await requireUser(ctx, req);
        const orgId = await resolveOrgId(ctx, s, requestedOrgId(req));
        return markDeskItemsRead(ctx, s.user, orgId, req.body.ids);
      },
    );

    // Restore (and Undo): dismissed-as-read items back on the Desk.
    app.post(
      '/api/desk/restore',
      { schema: { body: DeskIdsRequestSchema, response: { 200: RestoreDeskItemsResponseSchema } } },
      async (req) => {
        const s = await requireUser(ctx, req);
        const orgId = await resolveOrgId(ctx, s, requestedOrgId(req));
        return restoreDeskItems(ctx, s.user, orgId, req.body.ids);
      },
    );

    app.post(
      '/api/desk/:id/answer',
      { schema: { params: DeskItemParamsSchema, body: AnswerDeskItemRequestSchema } },
      async (req) => {
        const s = await requireUser(ctx, req);
        const r = await answerDeskItem(ctx, s.user, req.params.id, req.body);
        return { item: await dto(s.user.id, req.params.id), ...r };
      },
    );

    app.post(
      '/api/desk/:id/resolve',
      { schema: { params: DeskItemParamsSchema, body: ResolveDeskItemRequestSchema } },
      async (req) => {
        const s = await requireUser(ctx, req);
        await resolveThroughRoute(s, req.params.id, req.body);
        return dto(s.user.id, req.params.id);
      },
    );

    // One choice of the item's decision, carried out through the existing command of its effect (the same as its button).
    app.post(
      '/api/desk/:id/decide',
      { schema: { params: DeskItemParamsSchema, body: DecideDeskItemRequestSchema } },
      async (req) => {
        const s = await requireUser(ctx, req);
        const { passkey, release, ...choice } = req.body;
        await decideDeskChoice(ctx, s.user, req.params.id, choice, (body) =>
          resolveThroughRoute(s, req.params.id, {
            ...body,
            ...(passkey ? { passkey } : {}),
            ...(release ? { release } : {}),
          }),
        );
        return { item: await dto(s.user.id, req.params.id) };
      },
    );

    // The challenge a passkey signs to approve this item: bound to the exact version it shows now.
    app.post(
      '/api/desk/:id/passkey/challenge',
      { schema: { params: DeskItemParamsSchema, body: DeskPasskeyChallengeRequestSchema.optional() } },
      async (req) => {
        const s = await requireUser(ctx, req);
        const { item, mayAct } = await deskItemForPasskey(ctx, s.user, req.params.id);
        return issueDeskPasskeyChallenge(ctx, s.user, item, mayAct, req.body ?? {});
      },
    );

    // The person's own passkeys that can approve a Desk item.
    app.get('/api/me/approval-passkeys', async (req) => {
      const s = await requireUser(ctx, req);
      return myApprovalPasskeys(ctx.pool, s.user.id);
    });

    app.post(
      '/api/desk/:id/dismiss',
      { schema: { params: DeskItemParamsSchema, body: DismissDeskItemRequestSchema.optional() } },
      async (req) => {
        const s = await requireUser(ctx, req);
        await dismissDeskItem(ctx, s.user, req.params.id, req.body?.note);
        return dto(s.user.id, req.params.id);
      },
    );
  };
}
