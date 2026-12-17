import { PairCompleteRequestSchema, PairOptionsRequestSchema, PasskeySignInRequestSchema } from '@aom/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireUser } from '../auth/guards.ts';
import { SlidingLimit } from '../auth/limits.ts';
import { requestedOrgId } from '../auth/org-context.ts';
import { requireStepUp } from '../auth/step-up.ts';
import {
  completePairing,
  createPairing,
  pairingState,
  pairOptions,
  passkeySignIn,
  passkeySignInOptions,
} from '../commands/device-pairing.ts';
import type { Ctx } from '../context.ts';
import { meResponse, setSessionCookie } from './auth.ts';
import { typed } from './util.ts';

/** Adding a phone by scanning a code (the computer side and the public phone side), and signing in with a passkey. */
export function deviceRoutes(ctx: Ctx) {
  return async (fastify: FastifyInstance) => {
    const app = typed(fastify);
    const codesPerUser = new SlidingLimit(10, 60 * 60_000);
    const publicPerIp = new SlidingLimit(30, 60_000);

    app.post('/api/devices/pairings', async (req, reply) => {
      const s = await requireUser(ctx, req);
      // a code mints a lasting sign-in passkey, so it needs a fresh "Confirm it's you", like a workstation passkey (R5)
      requireStepUp(ctx, s);
      if (ctx.config.rateLimit) codesPerUser.hit(s.user.id);
      return reply.code(201).send(await createPairing(ctx, s));
    });

    app.get('/api/devices/pairings/:id', { schema: { params: z.object({ id: z.uuid() }) } }, async (req) => {
      const s = await requireUser(ctx, req);
      return pairingState(ctx, s.user.id, req.params.id);
    });

    app.post(
      '/api/pair/options',
      {
        schema: { body: PairOptionsRequestSchema },
        config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
      },
      async (req) => {
        if (ctx.config.rateLimit) publicPerIp.hit(req.ip);
        return pairOptions(ctx, req.body.token);
      },
    );

    app.post(
      '/api/pair/complete',
      {
        schema: { body: PairCompleteRequestSchema },
        config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
      },
      async (req, reply) => {
        if (ctx.config.rateLimit) publicPerIp.hit(req.ip);
        const r = await completePairing(ctx, req.body, { userAgent: req.headers['user-agent'], ip: req.ip });
        setSessionCookie(ctx, reply, r.token, r.maxAgeSec);
        return { ok: true as const, name: r.name };
      },
    );

    app.post(
      '/api/auth/passkey/options',
      { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } },
      async (req) => {
        if (ctx.config.rateLimit) publicPerIp.hit(req.ip);
        return passkeySignInOptions(ctx);
      },
    );

    app.post(
      '/api/auth/passkey/login',
      {
        schema: { body: PasskeySignInRequestSchema },
        config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
      },
      async (req, reply) => {
        if (ctx.config.rateLimit) publicPerIp.hit(req.ip);
        const r = await passkeySignIn(ctx, req.body, { userAgent: req.headers['user-agent'], ip: req.ip });
        setSessionCookie(ctx, reply, r.token, r.maxAgeSec);
        return meResponse(ctx, r.userId, requestedOrgId(req));
      },
    );
  };
}
