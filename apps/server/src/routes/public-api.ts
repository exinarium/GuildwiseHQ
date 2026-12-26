import { CreateOrgApiKeyRequestSchema, effectiveScopes, operatorName, RUN_START_RATE } from '@aom/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireOrg } from '../auth/guards.ts';
import { requireStepUp } from '../auth/step-up.ts';
import {
  authenticateOrgKey,
  createOrgApiKey,
  listOrgApiKeys,
  logOrgApiRequest,
  orgApiKeyAudit,
  revokeOrgApiKey,
} from '../commands/org-keys.ts';
import type { Ctx } from '../context.ts';
import { backlogWriteRoutes } from './public-api/backlog-writes.ts';
import { deskWriteRoutes } from './public-api/desk-writes.ts';
import { readAdaRoutes } from './public-api/read-ada.ts';
import { readBacklogRoutes } from './public-api/read-backlog.ts';
import { readCardRoutes } from './public-api/read-cards.ts';
import { readDeliveryRoutes } from './public-api/read-delivery.ts';
import { readDeskRoutes } from './public-api/read-desk.ts';
import { readProjectRoutes } from './public-api/read-projects.ts';
import { writeCardRoutes } from './public-api/write-cards.ts';
import { eventRoutes } from './public-api-events.ts';
import { typed } from './util.ts';

const IdParams = z.object({ id: z.string().uuid() });

/**
 * Key management for organization admins: session only (cookie), never reachable with a key. Creating a key is the
 * Owner's, with a fresh step-up; listing, auditing and revoking are Owner and Admin. The secret appears only in the
 * create response.
 */
export function orgApiKeyRoutes(ctx: Ctx) {
  return async (fastify: FastifyInstance) => {
    const app = typed(fastify);

    app.get('/api/org/api-keys', async (req) => {
      const a = await requireOrg(ctx, req, { min: 'admin' });
      return { keys: await listOrgApiKeys(ctx, a.orgId) };
    });

    app.post('/api/org/api-keys', { schema: { body: CreateOrgApiKeyRequestSchema } }, async (req, reply) => {
      const a = await requireOrg(ctx, req, { min: 'owner' });
      requireStepUp(ctx, a.session);
      const out = await createOrgApiKey(ctx, a.session.user, a.orgId, req.body);
      void reply.header('cache-control', 'no-store');
      reply.code(201);
      return out;
    });

    app.post('/api/org/api-keys/:id/revoke', { schema: { params: IdParams } }, async (req) => {
      const a = await requireOrg(ctx, req, { min: 'admin' });
      return { key: await revokeOrgApiKey(ctx, a.session.user, a.orgId, req.params.id) };
    });

    app.get('/api/org/api-keys/:id/audit', { schema: { params: IdParams } }, async (req) => {
      const a = await requireOrg(ctx, req, { min: 'admin' });
      return { entries: await orgApiKeyAudit(ctx, a.orgId, req.params.id) };
    });
  };
}

/**
 * The public API (`/api/v1`): authenticated only by `Authorization: Bearer gwo_...`. Session cookies are never read.
 * Every operation goes through `authenticateOrgKey` with its operation id and scope (deny by default).
 */
export function publicApiRoutes(ctx: Ctx) {
  return async (fastify: FastifyInstance) => {
    const app = typed(fastify);
    app.addHook('onSend', async (req, reply, payload) => {
      await logOrgApiRequest(ctx, req, reply.statusCode);
      return payload;
    });

    eventRoutes(ctx, fastify);
    // The read operations are registered inside this plugin so the audit hook above covers them.
    await fastify.register(readProjectRoutes(ctx));
    await fastify.register(readCardRoutes(ctx));
    await fastify.register(readDeskRoutes(ctx));
    await fastify.register(readBacklogRoutes(ctx));
    await fastify.register(readDeliveryRoutes(ctx));
    await fastify.register(readAdaRoutes(ctx));
    await fastify.register(deskWriteRoutes(ctx));
    await fastify.register(backlogWriteRoutes(ctx));
    await fastify.register(writeCardRoutes(ctx));

    app.get('/api/v1/me', async (req, reply) => {
      const key = await authenticateOrgKey(ctx, req, reply, {
        operation: 'me',
        scope: null,
        rateClass: 'read',
      });
      return {
        key: {
          id: key.keyId,
          name: key.name,
          prefix: key.prefix,
          scopes: key.scopes,
          effectiveScopes: [...effectiveScopes(key.scopes)],
          projectIds: key.projectIds,
          cardAccess: key.cardAccess,
          expiresAt: key.expiresAt,
        },
        operator: { id: key.operatorUserId, name: operatorName(key.name) },
        limits: {
          read: { perMinute: 120 },
          write: { perMinute: 30, perHour: 500 },
          run: { perHour: RUN_START_RATE.limit },
        },
      };
    });
  };
}
