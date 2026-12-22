import { PassThrough } from 'node:stream';
import {
  CreateWebhookRequestSchema,
  DeliveryListQuerySchema,
  PUBLIC_WEBHOOK_RETENTION_DAYS,
  UpdateWebhookRequestSchema,
} from '@aom/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireOrg } from '../auth/guards.ts';
import { authenticateOrgKey, type OrgKeyAuth } from '../commands/org-keys.ts';
import type { Ctx } from '../context.ts';
import { one } from '../db/sql.ts';
import { HttpError } from '../errors.ts';
import { type FeedFilter, visiblePublicEvents } from '../public-api/events/feed.ts';
import {
  createWebhook,
  deleteWebhook,
  getWebhook,
  listDeliveries,
  listWebhooks,
  pingWebhook,
  redeliver,
  rotateWebhookSecret,
  updateWebhook,
  type WebhookOwner,
} from '../public-api/events/webhooks.ts';
import { registerWrite } from './public-api-write.ts';
import { typed } from './util.ts';

const IdParams = z.object({ id: z.uuid() });
const DeliveryParams = z.object({ id: z.uuid(), deliveryId: z.uuid() });
const FeedQuery = z.object({
  after: z.string().regex(/^\d+$/).optional(),
  types: z.string().max(2000).optional(),
  projectId: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});

const openStreams = new Map<string, number>();
const STREAM_MAX_PER_KEY = 2;
const STREAM_MAX_MS = 3_600_000;
const HEARTBEAT_MS = 25_000;

async function replayFloor(ctx: Ctx, after: number): Promise<void> {
  const cutoff = new Date(ctx.clock.now().getTime() - PUBLIC_WEBHOOK_RETENTION_DAYS * 86_400_000);
  const oldest = Number(
    (await one(ctx.pool, 'SELECT min(seq) AS s FROM events WHERE created_at >= $1', [cutoff]))?.s ?? 0,
  );
  if (after > 0 && oldest > 0 && after < oldest - 1)
    throw new HttpError(410, 'replay_window_passed', 'that event is older than the replay window', {
      oldestSeq: oldest,
    });
}

const feedKey = (k: OrgKeyAuth) => ({
  orgId: k.orgId,
  projectIds: k.projectIds,
  operatorUserId: k.operatorUserId,
  effectiveScopes: k.effectiveScopes,
});

/** Key-authenticated routes: replay, stream and the key's own webhooks. Registered inside `publicApiRoutes`. */
export function eventRoutes(ctx: Ctx, fastify: FastifyInstance): void {
  const app = typed(fastify);
  const auth = (req: any, reply: any, operation: string, rateClass: 'read' | 'write') =>
    authenticateOrgKey(ctx, req, reply, { operation, scope: 'events:subscribe', rateClass });
  const owner = (k: OrgKeyAuth): WebhookOwner => ({ kind: 'key', keyId: k.keyId, orgId: k.orgId });
  const filterOf = (q: z.infer<typeof FeedQuery>): FeedFilter => ({
    ...(q.types ? { types: q.types.split(',').map((t) => t.trim()) } : {}),
    ...(q.projectId ? { projectIds: [q.projectId] } : {}),
  });

  app.get('/api/v1/events', { schema: { querystring: FeedQuery } }, async (req, reply) => {
    const key = await auth(req, reply, 'events.list', 'read');
    const after = Number(req.query.after ?? 0);
    await replayFloor(ctx, after);
    const limit = req.query.limit ?? 100;
    const page = await visiblePublicEvents(ctx.pool, feedKey(key), after, limit, filterOf(req.query));
    return { data: page.events, nextCursor: page.more || page.events.length ? String(page.scannedTo) : null };
  });

  app.get('/api/v1/events/stream', { schema: { querystring: FeedQuery } }, async (req, reply) => {
    const key = await auth(req, reply, 'events.stream', 'read');
    const header = req.headers['last-event-id'];
    let last = Number(req.query.after ?? (typeof header === 'string' && /^\d+$/.test(header) ? header : 0));
    await replayFloor(ctx, last);
    if ((openStreams.get(key.keyId) ?? 0) >= STREAM_MAX_PER_KEY)
      throw new HttpError(429, 'too_many_streams', 'this key already has the maximum number of open streams');
    openStreams.set(key.keyId, (openStreams.get(key.keyId) ?? 0) + 1);
    const out = new PassThrough();
    const filter = filterOf(req.query);
    const started = Date.now();
    let closed = false;
    const timers: NodeJS.Timeout[] = [];
    const close = () => {
      if (closed) return;
      closed = true;
      for (const t of timers) clearInterval(t);
      openStreams.set(key.keyId, Math.max(0, (openStreams.get(key.keyId) ?? 1) - 1));
      out.end();
    };
    let pumping = false;
    const pump = async () => {
      if (closed || pumping) return;
      pumping = true;
      try {
        for (let i = 0; i < 20 && !closed; i++) {
          const page = await visiblePublicEvents(ctx.pool, feedKey(key), last, 500, filter);
          for (const ev of page.events)
            out.write(`id: ${ev.seq}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
          last = page.scannedTo;
          if (!page.more) break;
        }
      } catch (err) {
        ctx.log.error({ err }, 'event stream failed');
        close();
      } finally {
        pumping = false;
      }
    };
    const alive = async () => {
      const k = await one(ctx.pool, 'SELECT revoked_at, expires_at FROM org_api_keys WHERE id=$1', [
        key.keyId,
      ]);
      if (
        !k ||
        k.revoked_at ||
        new Date(k.expires_at) <= ctx.clock.now() ||
        Date.now() - started > STREAM_MAX_MS
      )
        return close();
      out.write(': hb\n\n');
    };
    reply.raw.on('close', close);
    await pump();
    timers.push(
      setInterval(() => void pump(), 1000),
      setInterval(() => void alive().catch(close), HEARTBEAT_MS),
    );
    for (const t of timers) t.unref();
    reply
      .header('content-type', 'text/event-stream; charset=utf-8')
      .header('cache-control', 'no-store, no-transform')
      .header('x-accel-buffering', 'no');
    return reply.send(out);
  });

  app.get('/api/v1/webhooks', async (req, reply) => {
    const key = await auth(req, reply, 'webhooks.list', 'read');
    return { data: await listWebhooks(ctx, owner(key)), nextCursor: null };
  });
  app.get('/api/v1/webhooks/:id', { schema: { params: IdParams } }, async (req, reply) => {
    const key = await auth(req, reply, 'webhooks.get', 'read');
    return getWebhook(ctx, owner(key), req.params.id);
  });
  app.get(
    '/api/v1/webhooks/:id/deliveries',
    { schema: { params: IdParams, querystring: DeliveryListQuerySchema } },
    async (req, reply) => {
      const key = await auth(req, reply, 'webhooks.deliveries.list', 'read');
      return listDeliveries(ctx, owner(key), req.params.id, req.query);
    },
  );
  registerWebhookWrites(ctx, fastify);
}

function registerWebhookWrites(ctx: Ctx, fastify: FastifyInstance): void {
  const owner = (k: OrgKeyAuth): WebhookOwner => ({ kind: 'key', keyId: k.keyId, orgId: k.orgId });
  registerWrite(
    fastify,
    ctx,
    'webhooks.create',
    async ({ req, key }) => {
      const out = await createWebhook(
        ctx,
        owner(key),
        key.keyId,
        CreateWebhookRequestSchema.parse(req.body),
        key.operatorUserId,
      );
      return { status: 201, body: { ...out.webhook, secret: out.secret } };
    },
    { schema: { body: CreateWebhookRequestSchema } },
  );
  registerWrite(
    fastify,
    ctx,
    'webhooks.update',
    async ({ req, key }) => ({
      body: await updateWebhook(
        ctx,
        owner(key),
        IdParams.parse(req.params).id,
        UpdateWebhookRequestSchema.parse(req.body),
      ),
    }),
    { schema: { params: IdParams, body: UpdateWebhookRequestSchema } },
  );
  registerWrite(
    fastify,
    ctx,
    'webhooks.delete',
    async ({ req, key }) => {
      await deleteWebhook(ctx, owner(key), IdParams.parse(req.params).id);
      return { status: 204, body: undefined };
    },
    { schema: { params: IdParams } },
  );
  registerWrite(
    fastify,
    ctx,
    'webhooks.rotate',
    async ({ req, key }) => {
      const out = await rotateWebhookSecret(ctx, owner(key), IdParams.parse(req.params).id);
      return { body: { secret: out.secret, previousSecretValidUntil: out.webhook.previousSecretValidUntil } };
    },
    { schema: { params: IdParams } },
  );
  registerWrite(
    fastify,
    ctx,
    'webhooks.ping',
    async ({ req, key }) => ({
      body: { delivery: await pingWebhook(ctx, owner(key), IdParams.parse(req.params).id) },
    }),
    { schema: { params: IdParams } },
  );
  registerWrite(
    fastify,
    ctx,
    'webhooks.deliveries.redeliver',
    async ({ req, key }) => {
      const p = DeliveryParams.parse(req.params);
      return { body: { delivery: await redeliver(ctx, owner(key), p.id, p.deliveryId) } };
    },
    { schema: { params: DeliveryParams } },
  );
}

/** Web session routes for Owners and Admins: every subscription of the organization. */
export function orgWebhookRoutes(ctx: Ctx) {
  return async (fastify: FastifyInstance) => {
    const app = typed(fastify);
    const admin = async (req: any) => {
      const a = await requireOrg(ctx, req, { min: 'admin' });
      return { a, o: { kind: 'org_admin', orgId: a.orgId, userId: a.session.user.id } as WebhookOwner };
    };
    const CreateWeb = CreateWebhookRequestSchema.extend({ keyId: z.uuid() });
    app.get('/api/org/webhooks', async (req) => ({
      webhooks: await listWebhooks(ctx, (await admin(req)).o),
    }));
    app.post('/api/org/webhooks', { schema: { body: CreateWeb } }, async (req, reply) => {
      const { a, o } = await admin(req);
      const { keyId, ...rest } = req.body;
      const out = await createWebhook(ctx, o, keyId, rest, a.session.user.id);
      void reply.header('cache-control', 'no-store');
      reply.code(201);
      return { webhook: out.webhook, secret: out.secret };
    });
    app.patch(
      '/api/org/webhooks/:id',
      { schema: { params: IdParams, body: UpdateWebhookRequestSchema } },
      async (req) => ({
        webhook: await updateWebhook(ctx, (await admin(req)).o, req.params.id, req.body),
      }),
    );
    app.delete('/api/org/webhooks/:id', { schema: { params: IdParams } }, async (req, reply) => {
      await deleteWebhook(ctx, (await admin(req)).o, req.params.id);
      reply.code(204);
    });
    app.post('/api/org/webhooks/:id/rotate-secret', { schema: { params: IdParams } }, async (req, reply) => {
      const out = await rotateWebhookSecret(ctx, (await admin(req)).o, req.params.id);
      void reply.header('cache-control', 'no-store');
      return { webhook: out.webhook, secret: out.secret };
    });
    app.post('/api/org/webhooks/:id/ping', { schema: { params: IdParams } }, async (req) => ({
      delivery: await pingWebhook(ctx, (await admin(req)).o, req.params.id),
    }));
    app.get(
      '/api/org/webhooks/:id/deliveries',
      { schema: { params: IdParams, querystring: DeliveryListQuerySchema } },
      async (req) => listDeliveries(ctx, (await admin(req)).o, req.params.id, req.query),
    );
    app.post(
      '/api/org/webhooks/:id/deliveries/:deliveryId/redeliver',
      { schema: { params: DeliveryParams } },
      async (req) => ({
        delivery: await redeliver(ctx, (await admin(req)).o, req.params.id, req.params.deliveryId),
      }),
    );
  };
}
