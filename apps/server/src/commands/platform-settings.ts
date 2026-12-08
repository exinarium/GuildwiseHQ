import {
  ANALYTICS_ID_REQUIRED,
  type EventMeta,
  isMeasurementId,
  type PlatformSettings,
  splitEmails,
  streamId,
} from '@aom/shared';
import type { AuthSession } from '../auth/sessions.ts';
import type { Ctx } from '../context.ts';
import { exec, one, type Queryable, rows } from '../db/sql.ts';
import { type Tx, withAppendTx } from '../db/tx.ts';
import { badRequest } from '../errors.ts';
import { type MailMessage, mailErrorLogged } from '../mail/mailer.ts';
import { securityNoticeMail } from '../mail/security-notices.ts';
import { resetAuditCursor } from './platform-notify.ts';

// The platform administrator's notification settings: who is mailed about new organizations, audit events and (in a
// hosted build) support requests. They live in `platform_settings`.

export async function sendQuietly(ctx: Ctx, msg: MailMessage): Promise<void> {
  try {
    await ctx.mailer.send(msg);
  } catch (err) {
    // a mail problem never loses the request or the notice; the mailer already logged it (with the kind) when it could
    if (mailErrorLogged(err)) return;
    ctx.log.warn({ err, to: msg.to, subject: msg.subject }, 'notification mail was not sent');
  }
}

export const NOTIFY_KEYS = {
  notifyNewOrgs: 'notify_new_orgs',
  notifyAuditEvents: 'notify_audit_events',
} as const;

/** An on/off platform setting; unset means off. */
export async function flagSetting(ctx: Ctx, key: string): Promise<boolean> {
  const r = await one(ctx.pool, `SELECT value FROM platform_settings WHERE key=$1`, [key]);
  return r?.value === true;
}

const SETTING_KEYS = { supportEmail: 'support_email', contactEmail: 'contact_email' } as const;

async function emailSetting(ctx: Ctx, key: string): Promise<string | null> {
  const r = await one(ctx.pool, `SELECT value FROM platform_settings WHERE key=$1`, [key]);
  const v = r?.value;
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

/** The addresses new support requests (and follow-ups) are emailed to: the platform setting, else `AOM_SUPPORT_EMAIL`. */
export async function supportAddresses(ctx: Ctx): Promise<string[]> {
  return splitEmails((await emailSetting(ctx, 'support_email')) ?? ctx.config.supportEmail ?? null);
}

/** The addresses new Contact us messages (from visitors) go to: their own setting, else the support addresses. */
export async function contactAddresses(ctx: Ctx): Promise<string[]> {
  const own = splitEmails(await emailSetting(ctx, 'contact_email'));
  return own.length ? own : supportAddresses(ctx);
}

/** Where the Google Analytics settings are stored in `platform_settings`. Absent rows read as off / no ID. */
export const ANALYTICS_KEYS = {
  enabled: 'analytics.enabled',
  measurementId: 'analytics.measurement_id',
} as const;

export interface AnalyticsSettings {
  enabled: boolean;
  measurementId: string | null;
}

/**
 * The stored Google Analytics settings (absent = off / null). A stored ID that is not a valid Measurement ID reads as
 * null. Pass `db` to read inside a transaction.
 */
export async function analyticsSettings(ctx: Ctx, db: Queryable = ctx.pool): Promise<AnalyticsSettings> {
  const stored = new Map(
    (
      await rows<{ key: string; value: unknown }>(
        db,
        `SELECT key, value FROM platform_settings WHERE key = ANY($1::text[])`,
        [[ANALYTICS_KEYS.enabled, ANALYTICS_KEYS.measurementId]],
      )
    ).map((r) => [r.key, r.value]),
  );
  const id = stored.get(ANALYTICS_KEYS.measurementId);
  return {
    enabled: stored.get(ANALYTICS_KEYS.enabled) === true,
    measurementId: isMeasurementId(id) ? id : null,
  };
}

/**
 * For server extensions (their `publicAnalytics` hook): the Measurement ID to put on the public pages, or null when
 * Google Analytics is off or no valid ID is set. The core itself never calls this, so it loads no analytics on its own.
 */
export async function activeMeasurementId(ctx: Ctx): Promise<string | null> {
  const s = await analyticsSettings(ctx);
  return s.enabled && s.measurementId ? s.measurementId : null;
}

export async function platformSettings(ctx: Ctx): Promise<PlatformSettings> {
  const analytics = await analyticsSettings(ctx);
  return {
    supportEmail: await emailSetting(ctx, 'support_email'),
    contactEmail: await emailSetting(ctx, 'contact_email'),
    notifyNewOrgs: await flagSetting(ctx, NOTIFY_KEYS.notifyNewOrgs),
    notifyAuditEvents: await flagSetting(ctx, NOTIFY_KEYS.notifyAuditEvents),
    analyticsEnabled: analytics.enabled,
    analyticsMeasurementId: analytics.measurementId,
  };
}

const upsertSetting = (db: Queryable, key: string, value: unknown, by: string, at: Date) =>
  exec(
    db,
    `INSERT INTO platform_settings (key, value, updated_by, updated_at) VALUES ($1, $2::jsonb, $3, $4)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at`,
    [key, JSON.stringify(value), by, at],
  );

/**
 * The Google Analytics part of a settings change, in one transaction under the append lock (so two changes cannot both
 * pass the check). 400 `analytics_id_required` when the result would be on without a valid ID; nothing is written then.
 * Each changed field appends one `PlatformAnalyticsSettingChanged` (platform audit); a repeat writes nothing.
 */
async function applyAnalyticsPatch(
  ctx: Ctx,
  by: { id: string },
  patch: { analyticsEnabled?: boolean | undefined; analyticsMeasurementId?: string | undefined },
  meta: EventMeta,
): Promise<void> {
  if (patch.analyticsEnabled === undefined && patch.analyticsMeasurementId === undefined) return;
  await withAppendTx(ctx.pool, async (tx: Tx) => {
    const before = await analyticsSettings(ctx, tx);
    const nextId =
      patch.analyticsMeasurementId === undefined
        ? before.measurementId
        : patch.analyticsMeasurementId.trim() || null;
    if (nextId !== null && !isMeasurementId(nextId))
      throw badRequest('invalid_measurement_id', 'not a Google Analytics Measurement ID');
    const nextEnabled = patch.analyticsEnabled ?? before.enabled;
    if (nextEnabled && !nextId)
      throw badRequest(
        ANALYTICS_ID_REQUIRED,
        before.enabled && patch.analyticsEnabled === undefined
          ? 'turn Google Analytics off before clearing the Measurement ID'
          : 'enter a Google Analytics Measurement ID before turning Google Analytics on',
      );
    const now = ctx.clock.now();
    const changes: Array<{
      key: 'analyticsEnabled' | 'analyticsMeasurementId';
      before: boolean | string | null;
      after: boolean | string | null;
    }> = [];
    if (nextId !== before.measurementId) {
      if (nextId === null)
        await exec(tx, `DELETE FROM platform_settings WHERE key=$1`, [ANALYTICS_KEYS.measurementId]);
      else await upsertSetting(tx, ANALYTICS_KEYS.measurementId, nextId, by.id, now);
      changes.push({ key: 'analyticsMeasurementId', before: before.measurementId, after: nextId });
    }
    if (nextEnabled !== before.enabled) {
      await upsertSetting(tx, ANALYTICS_KEYS.enabled, nextEnabled, by.id, now);
      changes.push({ key: 'analyticsEnabled', before: before.enabled, after: nextEnabled });
    }
    if (!changes.length) return;
    await ctx.store.append(
      changes.map((c) => ({
        streamId: streamId.platformSettings(),
        event: {
          type: 'PlatformAnalyticsSettingChanged' as const,
          payload: { ...c, by: by.id, ...(meta ? { meta } : {}) },
        },
        actor: { kind: 'user' as const, id: by.id },
        scope: { orgId: null, projectId: null, audience: 'admin' as const },
      })),
      { tx },
    );
  });
}

export async function patchPlatformSettings(
  ctx: Ctx,
  by: AuthSession['user'],
  patch: {
    supportEmail?: string | undefined;
    contactEmail?: string | undefined;
    notifyNewOrgs?: boolean | undefined;
    notifyAuditEvents?: boolean | undefined;
    analyticsEnabled?: boolean | undefined;
    analyticsMeasurementId?: string | undefined;
  },
  meta?: EventMeta,
): Promise<PlatformSettings> {
  // First, and the only step that can refuse: a 400 here leaves every setting as it was.
  await applyAnalyticsPatch(ctx, by, patch, meta);
  const changed: Array<{ field: keyof typeof SETTING_KEYS; before: string[] }> = [];
  for (const field of Object.keys(NOTIFY_KEYS) as Array<keyof typeof NOTIFY_KEYS>) {
    const v = patch[field];
    if (v === undefined) continue;
    await exec(
      ctx.pool,
      `INSERT INTO platform_settings (key, value, updated_by, updated_at) VALUES ($1, $2::jsonb, $3, $4)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at`,
      [NOTIFY_KEYS[field], JSON.stringify(v), by.id, ctx.clock.now()],
    );
    // Switching audit mail on starts from now: the history is never mailed.
    if (field === 'notifyAuditEvents' && v) await resetAuditCursor(ctx);
  }
  for (const field of Object.keys(SETTING_KEYS) as Array<keyof typeof SETTING_KEYS>) {
    const v = patch[field];
    if (v === undefined) continue;
    const key = SETTING_KEYS[field];
    const before = field === 'supportEmail' ? await supportAddresses(ctx) : await contactAddresses(ctx);
    changed.push({ field, before });
    if (v === '') await exec(ctx.pool, `DELETE FROM platform_settings WHERE key=$1`, [key]);
    else
      await exec(
        ctx.pool,
        `INSERT INTO platform_settings (key, value, updated_by, updated_at) VALUES ($1, $2::jsonb, $3, $4)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at`,
        [key, JSON.stringify(splitEmails(v).join(', ')), by.id, ctx.clock.now()],
      );
  }
  for (const c of changed) {
    const after = c.field === 'supportEmail' ? await supportAddresses(ctx) : await contactAddresses(ctx);
    await mailOldAddresses(ctx, c.field, c.before, after, by);
  }
  return platformSettings(ctx);
}

/**
 * R17-7: changing where support (or Contact us) mail goes tells the addresses that received it until now, so a
 * compromised super admin cannot quietly steer the notices away. Nothing is sent when the addresses stay the same.
 */
async function mailOldAddresses(
  ctx: Ctx,
  field: keyof typeof SETTING_KEYS,
  before: string[],
  after: string[],
  by: AuthSession['user'],
): Promise<void> {
  const same = before.length === after.length && before.every((a) => after.includes(a));
  if (same) return;
  const label = field === 'supportEmail' ? 'support' : 'Contact us';
  for (const to of before)
    await sendQuietly(ctx, {
      ...securityNoticeMail({
        to,
        subject: `The ${label} address of ${ctx.config.publicOrigin} changed`,
        heading: `The ${label} address changed`,
        paragraphs: [
          `${label === 'support' ? 'Support requests and platform notices' : 'Contact us messages'} for ${ctx.config.publicOrigin} no longer come to this address only.`,
          'If you did not expect this, check the platform account that made the change.',
        ],
        facts: [
          ['Before', before.join(', ') || '(none)'],
          ['Now', after.join(', ') || '(none)'],
          ['Changed by', by.email],
        ],
        origin: ctx.config.publicOrigin,
      }),
      kind: 'security.notice-address-changed',
    });
}
