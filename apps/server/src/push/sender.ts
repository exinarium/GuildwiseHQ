import { randomUUID } from 'node:crypto';
import type { PushDeviceKind, PushPayload } from '@aom/shared';
import webpush from 'web-push';
import { assertNotOperatorId } from '../auth/operator.ts';
import type { Ctx } from '../context.ts';
import { exec, one, rows } from '../db/sql.ts';
import { DESK_VISIBLE, deskOpenCountedSql } from '../queries/desk.ts';

/** A subscription answered with an error this many times in a row is dropped (the push service never said "gone"). */
export const MAX_CONSECUTIVE_FAILURES = 15;

interface SubRow {
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
}

/** "iPhone Safari", "Android Chrome", ... from a user agent (a label for the device list, nothing more). */
export function deviceLabel(userAgent: string | undefined): string {
  const ua = userAgent ?? '';
  const os = /iPhone/.test(ua)
    ? 'iPhone'
    : /iPad/.test(ua)
      ? 'iPad'
      : /Android/.test(ua)
        ? 'Android'
        : /Mac OS X/.test(ua)
          ? 'Mac'
          : /Windows/.test(ua)
            ? 'Windows'
            : /Linux/.test(ua)
              ? 'Linux'
              : 'Device';
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /Firefox\//.test(ua)
      ? 'Firefox'
      : /CriOS|Chrome\//.test(ua)
        ? 'Chrome'
        : /Safari\//.test(ua)
          ? 'Safari'
          : 'browser';
  return `${os} ${browser}`;
}

/**
 * Phone, tablet or computer from a user agent (the device list and "a phone is added"; nothing is stored but the class).
 * A label the browser sent ("Android Chrome") decides when the user agent does not, by the same rule as the backfill.
 */
export function kindOf(userAgent: string | undefined, label?: string): PushDeviceKind {
  const ua = userAgent ?? '';
  if (/iPhone/.test(ua) || /Android.*Mobile/.test(ua)) return 'phone';
  if (/iPad|Android/.test(ua)) return 'tablet';
  if (label && /^iPad\b/.test(label)) return 'tablet';
  if (label && /^(Android|iPhone)\b/.test(label)) return 'phone';
  return 'computer';
}

export async function addSubscription(
  ctx: Ctx,
  userId: string,
  sub: {
    endpoint: string;
    p256dh: string;
    auth: string;
    label: string;
    kind?: PushDeviceKind;
    /** The sign-in passkey of the session that subscribed (a phone added by scanning a code). */
    passkeyId?: string | null;
  },
): Promise<string> {
  await assertNotOperatorId(ctx.pool, userId);
  const id = randomUUID();
  const now = ctx.clock.now();
  const passkeyId = sub.passkeyId ?? null;
  // The same browser subscribing again (or another account signed in on it) takes the endpoint over. A passkey link
  // survives a re-subscribe of the same person from a password session; it never passes to another account.
  const r = await one<{ id: string }>(
    ctx.pool,
    `INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, label, created_at, kind, passkey_id, paired_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,CASE WHEN $9::uuid IS NULL THEN NULL ELSE $7::timestamptz END)
     ON CONFLICT (endpoint) DO UPDATE SET user_id=EXCLUDED.user_id, p256dh=EXCLUDED.p256dh, auth=EXCLUDED.auth,
       label=EXCLUDED.label, kind=EXCLUDED.kind, failure_count=0,
       passkey_id = CASE WHEN push_subscriptions.user_id = EXCLUDED.user_id
                         THEN COALESCE(EXCLUDED.passkey_id, push_subscriptions.passkey_id) ELSE EXCLUDED.passkey_id END,
       paired_at = CASE WHEN push_subscriptions.user_id = EXCLUDED.user_id
                        THEN COALESCE(push_subscriptions.paired_at, EXCLUDED.paired_at) ELSE EXCLUDED.paired_at END
     RETURNING id`,
    [id, userId, sub.endpoint, sub.p256dh, sub.auth, sub.label, now, sub.kind ?? 'computer', passkeyId],
  );
  return r?.id ?? id;
}

export async function subscriptionsOf(ctx: Ctx, userId: string, subscriptionId?: string): Promise<SubRow[]> {
  return rows<SubRow>(
    ctx.pool,
    `SELECT id, endpoint, p256dh, auth FROM push_subscriptions
      WHERE user_id=$1 AND ($2::uuid IS NULL OR id=$2) ORDER BY created_at`,
    [userId, subscriptionId ?? null],
  );
}

/**
 * Desk items Waiting on you that the person sees: the number on the app icon. The same filter as the Desk's open count
 * (routed to the manager, not snoozed, no legacy CEO decision, DESK_WAITING_SQL), across every organization of the person.
 */
export async function badgeCountFor(ctx: Ctx, userId: string): Promise<number> {
  const r = await one<{ n: string }>(
    ctx.pool,
    `SELECT count(*) AS n FROM desk_items d WHERE ${DESK_VISIBLE} AND ${deskOpenCountedSql('$2')}`,
    [userId, ctx.clock.now()],
  );
  return Number(r?.n ?? 0);
}

/**
 * Sends one payload to every device of `userId`. 404/410 from the push service delete the subscription; other failures
 * are counted. Never throws (a failed push must not fail whatever raised it).
 */
export async function sendToUser(
  ctx: Ctx,
  userId: string,
  payload: PushPayload,
  opts: { urgency?: 'normal' | 'high'; ttlSeconds?: number; subscriptionId?: string } = {},
): Promise<{ sent: number; failed: number }> {
  const { publicKey, privateKey, subject } = ctx.config.push;
  if (!ctx.config.push.enabled || !publicKey || !privateKey || !subject) return { sent: 0, failed: 0 };
  const subs = await subscriptionsOf(ctx, userId, opts.subscriptionId);
  // An API key's operator user is never pushed to (it has no device).
  if (
    subs.length > 0 &&
    (await one(ctx.pool, `SELECT 1 FROM users WHERE id=$1 AND kind='operator'`, [userId]))
  )
    return { sent: 0, failed: 0 };
  let sent = 0;
  let failed = 0;
  const body = JSON.stringify(payload);
  for (const s of subs) {
    try {
      await webpush.sendNotification(
        { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
        body,
        {
          vapidDetails: { subject, publicKey, privateKey },
          TTL: opts.ttlSeconds ?? 24 * 3600,
          urgency: opts.urgency === 'high' ? 'high' : 'normal',
        },
      );
      sent++;
      await exec(ctx.pool, 'UPDATE push_subscriptions SET last_success_at=$2, failure_count=0 WHERE id=$1', [
        s.id,
        ctx.clock.now(),
      ]);
    } catch (err) {
      failed++;
      const status = (err as { statusCode?: number }).statusCode;
      if (status === 404 || status === 410) {
        await exec(ctx.pool, 'DELETE FROM push_subscriptions WHERE id=$1', [s.id]).catch(() => 0);
        continue;
      }
      ctx.log.warn({ status, subscriptionId: s.id }, 'web push failed');
      await exec(
        ctx.pool,
        `UPDATE push_subscriptions SET last_failure_at=$2, failure_count=failure_count+1 WHERE id=$1`,
        [s.id, ctx.clock.now()],
      ).catch(() => 0);
      await exec(ctx.pool, 'DELETE FROM push_subscriptions WHERE id=$1 AND failure_count >= $2', [
        s.id,
        MAX_CONSECUTIVE_FAILURES,
      ]).catch(() => 0);
    }
  }
  return { sent, failed };
}
