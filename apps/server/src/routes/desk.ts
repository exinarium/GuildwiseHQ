import {
  AcknowledgeAllCeoDecisionsResponseSchema,
  AnswerDeskItemRequestSchema,
  CorrectCeoDecisionRequestSchema,
  DeskHistoryQuerySchema,
  DeskHistoryResponseSchema,
  DeskIdsRequestSchema,
  DeskItemParamsSchema,
  DeskQuerySchema,
  DismissDeskItemRequestSchema,
  MarkDeskItemsReadResponseSchema,
  ResolveDeskItemRequestSchema,
  RestoreDeskItemsResponseSchema,
  STEP_UP_APPROVALS,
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
  dismissDeskItem,
  markDeskItemsRead,
  resolveDeskItem,
  restoreDeskItems,
} from '../commands/desk.ts';
import type { Ctx } from '../context.ts';
import { one } from '../db/sql.ts';
import { withDecisionDevice } from '../desk/decision-device.ts';
import { notFound } from '../errors.ts';
import { applyDeskAction, previewDeskAction } from '../push/desk-actions.ts';
import { getDeskDto, listDesk, listDeskHistory } from '../queries/desk.ts';
import { typed } from './util.ts';

async function requireStepUpToApprove(ctx: Ctx, s: AuthSession, itemId: string, resolution: string) {
  if (resolution !== 'approved') return;
  const item = await one<{ kind: string; subkind: string | null }>(
    ctx.pool,
    'SELECT kind, subkind FROM desk_items WHERE id=$1',
    [itemId],
  );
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
        return { item: await dto(s.user.id, req.params.id), applied: r.applied };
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
        await requireStepUpToApprove(ctx, s, req.params.id, req.body.resolution);
        await resolveDeskItem(ctx, s.user, req.params.id, req.body);
        return dto(s.user.id, req.params.id);
      },
    );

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
