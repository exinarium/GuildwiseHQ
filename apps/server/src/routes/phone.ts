import { PassThrough } from 'node:stream';
import {
  PHONE_ADA_MESSAGES_PER_HOUR,
  PHONE_API_PATH,
  PHONE_REQUESTS_PER_MINUTE,
  PHONE_STREAM_HEARTBEAT_MS,
  PHONE_STREAM_MAX_MS,
  PHONE_STREAM_RECHECK_MS,
  PHONE_STREAMS_PER_KEY,
  PhoneAdaSendRequestSchema,
  type PhoneMeResponse,
  PhonePairingRequestSchema,
  PhonePairRequestSchema,
} from '@aom/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requireOrg, requireUser } from '../auth/guards.ts';
import type { Ctx } from '../context.ts';
import { rows } from '../db/sql.ts';
import { HttpError } from '../errors.ts';
import { phoneAdaMessages, phoneAdaState, sendPhoneAdaMessage } from '../phone/ada.ts';
import { phoneChanges, phoneChangesHead } from '../phone/changes.ts';
import { phoneDeskItem, phoneDeskList } from '../phone/desk.ts';
import {
  authenticatePhoneKey,
  cancelPhonePairing,
  createPhonePairing,
  exchangePhonePairing,
  phoneKeyDto,
  phoneKeyOptions,
  phoneKeyStillGood,
  phoneKeysOf,
  phonePairingState,
  removePhoneKey,
} from '../phone/keys.ts';
import { openPhoneStreams, registerPhoneStream } from '../phone/streams.ts';
import { assertInReplayWindow } from '../public-api/events/replay-floor.ts';
import { typed } from './util.ts';

const IdParams = z.object({ id: z.uuid() });
const DeskQuery = z.object({
  cursor: z.string().max(500).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});
const MessagesQuery = z.object({
  before: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});
const ChangesQuery = z.object({
  after: z.string().regex(/^\d+$/),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});
const StreamQuery = z.object({ after: z.string().regex(/^\d+$/).optional() });

export const READ_ONLY_TEXT =
  'The phone app can read the Desk and send chat messages. Open Guildwise to do this.';

/** Every route the phone app may call (the docs list each of them). */
export const PHONE_ROUTES = [
  'POST /api/phone/v1/pair',
  'GET /api/phone/v1/me',
  'GET /api/phone/v1/desk',
  'GET /api/phone/v1/desk/{itemId}',
  'GET /api/phone/v1/ada/messages',
  'POST /api/phone/v1/ada/messages',
  'GET /api/phone/v1/changes',
  'GET /api/phone/v1/changes/stream',
] as const;

/**
 * The Guildwise app on a phone. `/api/phone/v1/*` takes a Bearer `gwm_` phone key only (cookies, API keys and watch
 * keys are never read), no CORS, read-only apart from sending Ada a message. `/api/devices/phone-keys` is the signed-in
 * Settings side: make a pairing code (passkey), follow it, see and remove phones (no passkey).
 */
export function phoneRoutes(ctx: Ctx) {
  return async (fastify: FastifyInstance) => {
    const app = typed(fastify);
    const auth = (req: FastifyRequest, count = true) =>
      authenticatePhoneKey(ctx, req as unknown as { headers: Record<string, unknown>; ip?: string }, {
        count,
      });

    fastify.addHook('onSend', async (req, reply, payload) => {
      if (req.url.startsWith(`${PHONE_API_PATH}/`) || req.url.startsWith('/api/devices/phone-keys'))
        reply.header('cache-control', reply.getHeader('cache-control') ?? 'no-store');
      return payload;
    });

    // ----- Settings side (cookie session) -----

    app.post('/api/devices/phone-keys/options', async (req) => {
      const a = await requireOrg(ctx, req);
      return phoneKeyOptions(ctx, a.session, a.orgId);
    });

    app.post(
      '/api/devices/phone-keys/pairings',
      { schema: { body: PhonePairingRequestSchema } },
      async (req, reply) => {
        const a = await requireOrg(ctx, req);
        return reply.code(201).send(await createPhonePairing(ctx, a.session, a.orgId, req.body));
      },
    );

    app.get('/api/devices/phone-keys/pairings/:id', { schema: { params: IdParams } }, async (req) =>
      phonePairingState(ctx, await requireUser(ctx, req), req.params.id),
    );

    app.delete(
      '/api/devices/phone-keys/pairings/:id',
      { schema: { params: IdParams } },
      async (req, reply) => {
        await cancelPhonePairing(ctx, await requireUser(ctx, req), req.params.id);
        return reply.code(204).send();
      },
    );

    app.get('/api/devices/phone-keys', async (req) => ({
      phones: await phoneKeysOf(ctx, (await requireUser(ctx, req)).user.id),
    }));

    app.delete('/api/devices/phone-keys/:id', { schema: { params: IdParams } }, async (req, reply) => {
      await removePhoneKey(ctx, await requireUser(ctx, req), req.params.id);
      return reply.code(204).send();
    });

    // ----- Phone side (Bearer gwm_ key) -----

    app.post(`${PHONE_API_PATH}/pair`, { schema: { body: PhonePairRequestSchema } }, async (req, reply) =>
      reply.code(201).send(await exchangePhonePairing(ctx, req.body, req.ip ?? 'unknown')),
    );

    app.get(`${PHONE_API_PATH}/me`, async (req): Promise<PhoneMeResponse> => {
      const { key, user } = await auth(req);
      const orgs = await rows(
        ctx.pool,
        `SELECT o.id, o.name, m.role FROM org_members m JOIN organizations o ON o.id = m.org_id
          WHERE m.user_id=$1 AND m.status='active' ORDER BY o.name, o.id`,
        [key.user_id],
      );
      const mine = orgs.find((o) => o.id === key.org_id);
      const dto = await phoneKeyDto(ctx, key);
      return {
        person: { id: user.id, displayName: user.displayName },
        organization: {
          id: key.org_id,
          name: (mine?.name as string) ?? '',
          role: (mine?.role as string) ?? '',
        },
        otherOrganizations: orgs.filter((o) => o.id !== key.org_id).map((o) => ({ id: o.id, name: o.name })),
        key: { id: key.id, label: key.label, createdAt: dto.createdAt, expiresAt: dto.expiresAt },
        ada: await phoneAdaState(ctx.pool, key),
        changesCursor: String(await phoneChangesHead(ctx)),
        limits: {
          heartbeatSeconds: Math.round(PHONE_STREAM_HEARTBEAT_MS / 1000),
          requestsPerMinute: PHONE_REQUESTS_PER_MINUTE,
          adaMessagesPerHour: PHONE_ADA_MESSAGES_PER_HOUR,
        },
      };
    });

    app.get(`${PHONE_API_PATH}/desk`, { schema: { querystring: DeskQuery } }, async (req) => {
      const { key } = await auth(req);
      return phoneDeskList(ctx, key, req.query);
    });

    app.get(
      `${PHONE_API_PATH}/desk/:itemId`,
      { schema: { params: z.object({ itemId: z.string().max(100) }) } },
      async (req) => {
        const { key } = await auth(req);
        if (!z.uuid().safeParse(req.params.itemId).success)
          throw new HttpError(404, 'desk_item_not_found', 'desk item not found');
        return phoneDeskItem(ctx, key, req.params.itemId);
      },
    );

    app.get(`${PHONE_API_PATH}/ada/messages`, { schema: { querystring: MessagesQuery } }, async (req) => {
      const { key } = await auth(req);
      return phoneAdaMessages(ctx, key, req.query);
    });

    app.post(
      `${PHONE_API_PATH}/ada/messages`,
      { schema: { body: PhoneAdaSendRequestSchema } },
      async (req, reply) => {
        const { key, user } = await auth(req);
        const r = await sendPhoneAdaMessage(ctx, key, user, req.body);
        return reply.code(r.status).send(r.body);
      },
    );

    app.get(`${PHONE_API_PATH}/changes`, { schema: { querystring: ChangesQuery } }, async (req) => {
      const { key } = await auth(req);
      const after = Number(req.query.after);
      await assertInReplayWindow(ctx, after);
      const page = await phoneChanges(ctx, key, after, req.query.limit ?? 100);
      return { data: page.changes, nextCursor: String(page.scannedTo) };
    });

    app.get(
      `${PHONE_API_PATH}/changes/stream`,
      { schema: { querystring: StreamQuery } },
      async (req, reply) => {
        const { key } = await auth(req);
        const header = req.headers['last-event-id'];
        let last = Number(
          req.query.after ?? (typeof header === 'string' && /^\d+$/.test(header) ? header : NaN),
        );
        if (!Number.isFinite(last)) last = await phoneChangesHead(ctx);
        await assertInReplayWindow(ctx, last);
        if (openPhoneStreams(key.id) >= PHONE_STREAMS_PER_KEY)
          throw new HttpError(429, 'too_many_streams', 'this phone already has the most open streams');
        const out = new PassThrough();
        const started = Date.now();
        let closed = false;
        const timers: NodeJS.Timeout[] = [];
        const close = () => {
          if (closed) return;
          closed = true;
          for (const t of timers) clearInterval(t);
          forget();
          out.end();
        };
        const forget = registerPhoneStream(key.id, close);
        let pumping = false;
        const pump = async () => {
          if (closed || pumping) return;
          pumping = true;
          try {
            for (let i = 0; i < 20 && !closed; i++) {
              const page = await phoneChanges(ctx, key, last, 200);
              for (const c of page.changes)
                out.write(`id: ${c.seq}\nevent: ${c.type}\ndata: ${JSON.stringify(c)}\n\n`);
              last = page.scannedTo;
              if (!page.more) break;
            }
          } catch (err) {
            ctx.log.error({ err }, 'phone change stream failed');
            close();
          } finally {
            pumping = false;
          }
        };
        const recheck = async () => {
          if (!(await phoneKeyStillGood(ctx, key.id)) || Date.now() - started > PHONE_STREAM_MAX_MS) close();
        };
        reply.raw.on('close', close);
        // The timers exist before the first pump, so a close() during it (client gone, key removed, pump error)
        // clears them too.
        timers.push(
          setInterval(() => void pump(), 1000),
          setInterval(() => {
            if (!closed) out.write(': hb\n\n');
          }, PHONE_STREAM_HEARTBEAT_MS),
          setInterval(() => void recheck().catch(close), PHONE_STREAM_RECHECK_MS),
        );
        for (const t of timers) t.unref();
        // A first comment sends the headers at once, so the app knows the stream is open before any change.
        out.write(': open\n\n');
        await pump();
        reply
          .header('content-type', 'text/event-stream; charset=utf-8')
          .header('cache-control', 'no-store, no-transform')
          .header('x-accel-buffering', 'no');
        return reply.send(out);
      },
    );

    // Version 1 is read-only: any other write on the phone routes is refused.
    fastify.route({
      method: ['POST', 'PUT', 'PATCH', 'DELETE'],
      url: `${PHONE_API_PATH}/*`,
      handler: async (_req, reply) =>
        reply.code(405).send({ error: { code: 'read_only', message: READ_ONLY_TEXT } }),
    });
  };
}
