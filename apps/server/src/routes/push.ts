import {
  AnswerSettingUpdateSchema,
  type PushConfig,
  type PushDevice,
  PushDeviceUpdateSchema,
  type PushPayload,
  PushPreferencesSchema,
  PushPreferencesUpdateSchema,
  PushSubscribeRequestSchema,
  PushTestRequestSchema,
} from '@aom/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireOrg, requireUser } from '../auth/guards.ts';
import { deviceDecideRule, revokeDevicePasskey } from '../commands/device-pairing.ts';
import type { Ctx } from '../context.ts';
import { exec, iso, one, type Row, rows } from '../db/sql.ts';
import { withTx } from '../db/tx.ts';
import { badRequest, notFound } from '../errors.ts';
import { answerSettingFor, saveAnswerSetting } from '../push/answer-setting.ts';
import { testPushActions } from '../push/desk-actions.ts';
import { loadPreferences, savePreferences } from '../push/prefs.ts';
import { addSubscription, badgeCountFor, deviceLabel, kindOf, sendToUser } from '../push/sender.ts';
import { TEST_PUSH_BODY } from '../push/watch-text.ts';
import { watchKeysOf } from '../watch/keys.ts';
import { typed } from './util.ts';

/** Web Push: the public key, this person's devices, their preferences and a test send. */
export function pushRoutes(ctx: Ctx) {
  return async (fastify: FastifyInstance) => {
    const app = typed(fastify);

    app.get('/api/push/config', async (req): Promise<PushConfig> => {
      await requireUser(ctx, req);
      const p = ctx.config.push;
      return p.enabled && p.publicKey ? { enabled: true, publicKey: p.publicKey } : { enabled: false };
    });

    app.get('/api/push/subscriptions', async (req) => {
      const s = await requireUser(ctx, req);
      const r = await rows(
        ctx.pool,
        `SELECT s.id, s.label, s.endpoint, s.created_at, s.last_success_at, s.last_failure_at, s.failure_count, s.kind,
                s.paired_at, s.watch,
                EXISTS (SELECT 1 FROM user_passkeys k WHERE k.id = s.passkey_id AND k.removed_at IS NULL) AS has_passkey
           FROM push_subscriptions s WHERE s.user_id=$1 ORDER BY s.created_at`,
        [s.user.id],
      );
      const rule = await deviceDecideRule(ctx, s.user.id);
      const mayDecide = (d: Row): PushDevice['mayDecide'] => rule(d.kind);
      // Sign-in passkeys no device of the person carries (a phone that signed in but never allowed notifications, or
      // whose notifications another account took over): listed so they can be seen and removed.
      const loose = await rows(
        ctx.pool,
        `SELECT k.id, k.name, k.created_at, k.last_used_at FROM user_passkeys k
          WHERE k.user_id=$1 AND k.removed_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM push_subscriptions s WHERE s.user_id=$1 AND s.passkey_id=k.id)
          ORDER BY k.created_at, k.id`,
        [s.user.id],
      );
      return {
        signInPasskeys: loose.map((k) => ({
          id: k.id,
          name: k.name,
          createdAt: iso(k.created_at),
          lastUsedAt: iso(k.last_used_at),
        })),
        devices: r.map((d) => ({
          id: d.id,
          label: d.label,
          endpoint: d.endpoint,
          createdAt: iso(d.created_at),
          lastSuccessAt: iso(d.last_success_at),
          lastFailureAt: iso(d.last_failure_at),
          failureCount: d.failure_count,
          kind: d.kind,
          passkey: !!d.has_passkey,
          pairedAt: iso(d.paired_at),
          watch: d.watch ?? null,
          mayDecide: mayDecide(d),
        })),
        watchKeys: await watchKeysOf(ctx, s.user.id),
      };
    });

    app.post(
      '/api/push/subscriptions',
      { schema: { body: PushSubscribeRequestSchema } },
      async (req, reply) => {
        const s = await requireUser(ctx, req);
        if (!ctx.config.push.enabled)
          return reply.code(409).send({
            error: { code: 'push_disabled', message: 'push notifications are not set up on this server' },
          });
        const id = await addSubscription(ctx, s.user.id, {
          endpoint: req.body.endpoint,
          p256dh: req.body.keys.p256dh,
          auth: req.body.keys.auth,
          label: req.body.label ?? deviceLabel(req.headers['user-agent']),
          kind: kindOf(req.headers['user-agent'], req.body.label),
          passkeyId: s.method === 'passkey' ? (s.passkeyId ?? null) : null,
        });
        return reply.code(201).send({ id });
      },
    );

    app.delete(
      '/api/push/subscriptions/:id',
      { schema: { params: z.object({ id: z.uuid() }) } },
      async (req, reply) => {
        const s = await requireUser(ctx, req);
        // Own devices only: another person's id is indistinguishable from none. A device added by scanning a code takes
        // its sign-in passkey and that passkey's sessions with it (when no other device of the person uses it).
        const removed = await withTx(ctx.pool, async (tx) => {
          const row = await one<{ passkey_id: string | null }>(
            tx,
            'DELETE FROM push_subscriptions WHERE id=$1 AND user_id=$2 RETURNING passkey_id',
            [req.params.id, s.user.id],
          );
          if (row?.passkey_id) await revokeDevicePasskey(tx, s.user.id, row.passkey_id, ctx.clock.now());
          return !!row;
        });
        if (!removed) throw notFound();
        return reply.code(204).send();
      },
    );

    // A sign-in passkey with no device in the list: revoked with its sessions (own passkeys only).
    app.delete(
      '/api/push/sign-in-passkeys/:id',
      { schema: { params: z.object({ id: z.uuid() }) } },
      async (req, reply) => {
        const s = await requireUser(ctx, req);
        const removed = await withTx(ctx.pool, async (tx) => {
          const pk = await one(
            tx,
            'SELECT id FROM user_passkeys WHERE id=$1 AND user_id=$2 AND removed_at IS NULL FOR UPDATE',
            [req.params.id, s.user.id],
          );
          if (!pk) return false;
          await exec(tx, 'UPDATE push_subscriptions SET passkey_id=NULL WHERE user_id=$1 AND passkey_id=$2', [
            s.user.id,
            pk.id,
          ]);
          await revokeDevicePasskey(tx, s.user.id, pk.id, ctx.clock.now());
          return true;
        });
        if (!removed) throw notFound();
        return reply.code(204).send();
      },
    );

    // The watch that mirrors a phone (d-02 "Turn on"); own devices only.
    app.patch(
      '/api/push/subscriptions/:id',
      { schema: { params: z.object({ id: z.uuid() }), body: PushDeviceUpdateSchema } },
      async (req, reply) => {
        const s = await requireUser(ctx, req);
        const n = await exec(
          ctx.pool,
          `UPDATE push_subscriptions SET watch=$3 WHERE id=$1 AND user_id=$2 AND kind IN ('phone','tablet')`,
          [req.params.id, s.user.id, req.body.watch],
        );
        if (n === 0) throw notFound();
        return reply.code(204).send();
      },
    );

    app.get('/api/push/preferences', async (req) => {
      const a = await requireOrg(ctx, req);
      return PushPreferencesSchema.parse(await loadPreferences(ctx, a.session.user.id, a.orgId));
    });

    app.put('/api/push/preferences', { schema: { body: PushPreferencesUpdateSchema } }, async (req) => {
      const a = await requireOrg(ctx, req);
      return PushPreferencesSchema.parse(await savePreferences(ctx, a.session.user.id, a.orgId, req.body));
    });

    // "Answer from notifications": per person, every device; on by default once a phone is added.
    app.get('/api/push/answer-setting', async (req) => {
      const s = await requireUser(ctx, req);
      return answerSettingFor(ctx, s.user.id);
    });
    app.put('/api/push/answer-setting', { schema: { body: AnswerSettingUpdateSchema } }, async (req) => {
      const s = await requireUser(ctx, req);
      return saveAnswerSetting(ctx, s.user.id, req.body.enabled);
    });

    // One device, or every device when no id is sent. The buttons are those the wrist policy allows; they change nothing.
    app.post('/api/push/test', async (req) => {
      const s = await requireUser(ctx, req);
      const parsed = PushTestRequestSchema.safeParse(req.body ?? {});
      if (!parsed.success) throw badRequest('bad_device', 'deviceId must be a device id');
      const deviceId = parsed.data.deviceId;
      const count = await one<{ n: string }>(
        ctx.pool,
        'SELECT count(*) AS n FROM push_subscriptions WHERE user_id=$1 AND ($2::uuid IS NULL OR id=$2)',
        [s.user.id, deviceId ?? null],
      );
      if (deviceId && Number(count?.n ?? 0) === 0) throw notFound();
      if (!ctx.config.push.enabled) return { sent: 0, failed: 0 };
      if (Number(count?.n ?? 0) === 0) return { sent: 0, failed: 0 };
      const setting = await answerSettingFor(ctx, s.user.id);
      const payload: PushPayload = {
        title: 'Test notification',
        body: TEST_PUSH_BODY,
        url: '/settings/account',
        tag: 'test',
        badge: await badgeCountFor(ctx, s.user.id),
        actions: testPushActions(setting.wristPolicy),
      };
      return sendToUser(ctx, s.user.id, payload, {
        urgency: 'high',
        ttlSeconds: 300,
        ...(deviceId ? { subscriptionId: deviceId } : {}),
      });
    });
  };
}
