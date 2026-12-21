import { randomBytes, randomUUID } from 'node:crypto';
import {
  type CreateWebhookRequest,
  classifyWebhookResult,
  decodeCursor,
  effectiveScopes,
  encodeCursor,
  nextAttemptDelayMs,
  PUBLIC_EVENT_EXAMPLES,
  PUBLIC_EVENT_FAMILIES,
  PUBLIC_WEBHOOK_MAX_ATTEMPTS,
  PUBLIC_WEBHOOK_MAX_PER_KEY,
  PUBLIC_WEBHOOK_TIMEOUT_MS,
  type PublicEvent,
  pageLimit,
  shouldAutoDisable,
  type UpdateWebhookRequest,
  type WebhookAttemptDto,
  type WebhookDeliveryDto,
  type WebhookSubscriptionDto,
} from '@aom/shared';
import { decryptFor, encryptFor } from '../../auth/secrets.ts';
import { orgScope, SYSTEM_ACTOR } from '../../commands/common.ts';
import type { Ctx } from '../../context.ts';
import { exec, iso, one, type Row, rows } from '../../db/sql.ts';
import { withTx } from '../../db/tx.ts';
import { badRequest, HttpError, notFound } from '../../errors.ts';
import { assertWebhookUrl, postSignedJson } from '../../webhooks/outbound-http.ts';

/** Who manages a subscription: the key itself (API) or an Owner/Admin of the organization (web). */
export type WebhookOwner =
  | { kind: 'key'; keyId: string; orgId: string }
  | { kind: 'org_admin'; orgId: string; userId: string };

const PURPOSE = 'api-webhook-secret';
const newSecret = (): string => `whsec_${randomBytes(24).toString('base64url')}`;
const ownerSql = (o: WebhookOwner): { where: string; params: unknown[] } =>
  o.kind === 'key'
    ? { where: 'w.org_id=$1 AND w.key_id=$2', params: [o.orgId, o.keyId] }
    : { where: 'w.org_id=$1', params: [o.orgId] };

export function webhookDto(r: Row, keyName: string | null): WebhookSubscriptionDto {
  return {
    id: r.id,
    keyId: r.key_id,
    keyName,
    url: r.url,
    description: r.description,
    types: r.types,
    projectIds: r.project_ids,
    status: r.status,
    disabledReason: r.disabled_reason ?? null,
    secretSet: true,
    previousSecretValidUntil:
      r.previous_until && new Date(r.previous_until) > new Date() ? iso(r.previous_until) : null,
    lastSuccessAt: iso(r.last_success_at),
    consecutiveFailures: r.consecutive_failures,
    createdAt: iso(r.created_at) as string,
  };
}

const SELECT = `SELECT w.*, k.name AS key_name FROM api_webhooks w JOIN org_api_keys k ON k.id = w.key_id`;

async function load(ctx: Ctx, o: WebhookOwner, id: string): Promise<Row> {
  const { where, params } = ownerSql(o);
  const r = await one(ctx.pool, `${SELECT} WHERE ${where} AND w.id = $${params.length + 1}`, [...params, id]);
  if (!r) throw notFound('webhook not found', 'webhook_not_found');
  return r;
}

export async function listWebhooks(ctx: Ctx, o: WebhookOwner): Promise<WebhookSubscriptionDto[]> {
  const { where, params } = ownerSql(o);
  const rs = await rows(ctx.pool, `${SELECT} WHERE ${where} ORDER BY w.created_at DESC, w.id`, params);
  return rs.map((r) => webhookDto(r, r.key_name));
}

export async function getWebhook(ctx: Ctx, o: WebhookOwner, id: string): Promise<WebhookSubscriptionDto> {
  const r = await load(ctx, o, id);
  return webhookDto(r, r.key_name);
}

/** The webhook URL: https only (http only where private hosts are allowed, in tests), public host, no credentials. */
export function checkWebhookUrl(ctx: Ctx, url: string): void {
  const u = assertWebhookUrl(ctx, url);
  if (u.protocol !== 'https:' && !ctx.config.webhookAllowPrivate)
    throw badRequest('invalid_url', 'the webhook URL must start with https://');
}

/** 403 when the key lacks a read scope of a subscribed family; 404 for a project outside the key. */
function checkAgainstKey(k: Row, types: readonly string[], projectIds: readonly string[]): void {
  const have = effectiveScopes(k.scopes);
  for (const [family, scope] of Object.entries(PUBLIC_EVENT_FAMILIES)) {
    const wanted = types.some((t) => t === `${family}.*` || t.startsWith(`${family}.`));
    if (wanted && !have.has(scope))
      throw new HttpError(
        403,
        'insufficient_scope',
        `the key lacks the scope ${scope} for ${family} events`,
        {
          required: scope,
        },
      );
  }
  for (const p of projectIds)
    if (!(k.project_ids as string[]).includes(p)) throw notFound('project not found', 'project_not_found');
}

async function keyRow(ctx: Ctx, orgId: string, keyId: string): Promise<Row> {
  const k = await one(ctx.pool, 'SELECT * FROM org_api_keys WHERE id=$1 AND org_id=$2', [keyId, orgId]);
  if (!k) throw notFound('key not found', 'key_not_found');
  const now = ctx.clock.now();
  if (k.revoked_at || new Date(k.expires_at) <= now)
    throw badRequest('key_not_active', 'the key is not active');
  if (!effectiveScopes(k.scopes).has('events:subscribe'))
    throw new HttpError(403, 'insufficient_scope', 'the key lacks the scope events:subscribe', {
      required: 'events:subscribe',
    });
  return k;
}

export async function createWebhook(
  ctx: Ctx,
  o: WebhookOwner,
  keyId: string,
  req: CreateWebhookRequest,
  createdBy: string | null,
): Promise<{ webhook: WebhookSubscriptionDto; secret: string }> {
  const k = await keyRow(ctx, o.orgId, keyId);
  checkWebhookUrl(ctx, req.url);
  const types = [...new Set(req.types)];
  const projectIds = [...new Set(req.projectIds ?? [])];
  checkAgainstKey(k, types, projectIds);
  const count = Number(
    (await one(ctx.pool, 'SELECT count(*)::int AS n FROM api_webhooks WHERE key_id=$1', [keyId]))?.n,
  );
  if (count >= PUBLIC_WEBHOOK_MAX_PER_KEY)
    throw new HttpError(409, 'webhook_limit', `a key has at most ${PUBLIC_WEBHOOK_MAX_PER_KEY} webhooks`);
  const id = randomUUID();
  const secret = newSecret();
  const now = ctx.clock.now();
  await exec(
    ctx.pool,
    `INSERT INTO api_webhooks (id, org_id, key_id, url, description, types, project_ids, secret_enc, status, last_seq,
       created_by_user_id, created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'active',(SELECT COALESCE(max(seq),0) FROM events),$9,$10,$10)`,
    [
      id,
      o.orgId,
      keyId,
      req.url,
      req.description ?? '',
      types,
      projectIds,
      await encryptFor(ctx, PURPOSE, id, secret),
      createdBy,
      now,
    ],
  );
  return { webhook: await getWebhook(ctx, o, id), secret };
}

export async function updateWebhook(
  ctx: Ctx,
  o: WebhookOwner,
  id: string,
  req: UpdateWebhookRequest,
): Promise<WebhookSubscriptionDto> {
  const w = await load(ctx, o, id);
  const k = await one(ctx.pool, 'SELECT * FROM org_api_keys WHERE id=$1', [w.key_id]);
  if (!k) throw notFound('key not found', 'key_not_found');
  if (req.url !== undefined) checkWebhookUrl(ctx, req.url);
  const types = req.types ? [...new Set(req.types)] : (w.types as string[]);
  const projectIds = req.projectIds ? [...new Set(req.projectIds)] : (w.project_ids as string[]);
  if (req.types || req.projectIds) checkAgainstKey(k, types, projectIds);
  const now = ctx.clock.now();
  let status = w.status as string;
  let reason: string | null = w.disabled_reason ?? null;
  let lastSeq = w.last_seq as string;
  if (req.status === 'disabled' && status === 'active') {
    status = 'disabled';
    reason = 'paused';
  } else if (req.status === 'active' && status === 'disabled') {
    if (w.disabled_reason === 'key_revoked') throw badRequest('key_not_active', 'the key is revoked');
    // A paused webhook gets nothing for what happened while paused; a failing one catches up within the window.
    const floor =
      (
        await one(ctx.pool, `SELECT COALESCE(min(seq),0) AS s FROM events WHERE created_at >= $1`, [
          new Date(now.getTime() - 7 * 86_400_000),
        ])
      )?.s ?? 0;
    lastSeq =
      w.disabled_reason === 'paused'
        ? String((await one(ctx.pool, 'SELECT COALESCE(max(seq),0) AS m FROM events'))?.m ?? 0)
        : String(Math.max(Number(w.last_seq), Number(floor) - 1));
    status = 'active';
    reason = null;
  }
  await exec(
    ctx.pool,
    `UPDATE api_webhooks SET url=$2, description=$3, types=$4, project_ids=$5, status=$6, disabled_reason=$7,
       last_seq=$8, consecutive_failures = CASE WHEN $6='active' AND status='disabled' THEN 0 ELSE consecutive_failures END,
       failing_since = CASE WHEN $6='active' AND status='disabled' THEN NULL ELSE failing_since END, updated_at=$9 WHERE id=$1`,
    [id, req.url ?? w.url, req.description ?? w.description, types, projectIds, status, reason, lastSeq, now],
  );
  return getWebhook(ctx, o, id);
}

export async function deleteWebhook(ctx: Ctx, o: WebhookOwner, id: string): Promise<void> {
  await load(ctx, o, id);
  await exec(ctx.pool, 'DELETE FROM api_webhooks WHERE id=$1', [id]);
}

export async function rotateWebhookSecret(
  ctx: Ctx,
  o: WebhookOwner,
  id: string,
): Promise<{ webhook: WebhookSubscriptionDto; secret: string }> {
  const w = await load(ctx, o, id);
  const secret = newSecret();
  const now = ctx.clock.now();
  await exec(
    ctx.pool,
    `UPDATE api_webhooks SET previous_secret_enc=secret_enc, previous_until=$2, secret_enc=$3, updated_at=$4 WHERE id=$1`,
    [id, new Date(now.getTime() + 86_400_000), await encryptFor(ctx, PURPOSE, id, secret), now],
  );
  void w;
  return { webhook: await getWebhook(ctx, o, id), secret };
}

// ---------------------------------------------------------------------------------------------- deliveries

export function deliveryDto(r: Row, attempts: Row[]): WebhookDeliveryDto {
  return {
    id: r.id,
    eventId: r.event_id,
    type: r.type,
    status: r.status,
    attempts: r.attempts,
    nextAttemptAt: r.status === 'pending' ? iso(r.next_attempt_at) : null,
    lastHttpStatus: r.last_http_status ?? null,
    lastError: r.last_error ?? null,
    createdAt: iso(r.created_at) as string,
    deliveredAt: iso(r.delivered_at),
    attemptLog: attempts.map(
      (a): WebhookAttemptDto => ({
        attempt: a.attempt,
        at: iso(a.at) as string,
        httpStatus: a.http_status ?? null,
        error: a.error ?? null,
        durationMs: a.duration_ms,
        nextAttemptAt: iso(a.next_attempt_at),
        redelivery: a.redelivery,
      }),
    ),
  };
}

export interface DeliveryQuery {
  type?: string | undefined;
  status?: string | undefined;
  from?: string | undefined;
  to?: string | undefined;
  cursor?: string | undefined;
  limit?: unknown;
}

const invalidCursor = () =>
  new HttpError(400, 'invalid_cursor', 'the cursor cannot be used with this request');

export async function listDeliveries(
  ctx: Ctx,
  o: WebhookOwner,
  webhookId: string,
  q: DeliveryQuery,
): Promise<{ data: WebhookDeliveryDto[]; nextCursor: string | null }> {
  await load(ctx, o, webhookId);
  const limit = pageLimit(q.limit);
  let pos: [string, string] | null = null;
  if (q.cursor) {
    const c = decodeCursor(q.cursor);
    const ok =
      c &&
      c.length === 2 &&
      typeof c[0] === 'string' &&
      typeof c[1] === 'string' &&
      !Number.isNaN(Date.parse(c[0]));
    if (!ok || !/^[0-9a-f-]{36}$/i.test(c[1] as string)) throw invalidCursor();
    pos = [c[0] as string, c[1] as string];
  }
  const found = await rows(
    ctx.pool,
    `SELECT * FROM api_webhook_deliveries WHERE webhook_id=$1
       AND ($2::text IS NULL OR type=$2) AND ($3::text IS NULL OR status=$3)
       AND ($4::timestamptz IS NULL OR created_at >= $4) AND ($5::timestamptz IS NULL OR created_at <= $5)
       AND ($6::timestamptz IS NULL OR (created_at, id) < ($6::timestamptz, $7::uuid))
     ORDER BY created_at DESC, id DESC LIMIT $8`,
    [
      webhookId,
      q.type ?? null,
      q.status ?? null,
      q.from ?? null,
      q.to ?? null,
      pos?.[0] ?? null,
      pos?.[1] ?? null,
      limit + 1,
    ],
  );
  const page = found.slice(0, limit);
  const attempts = page.length
    ? await rows(
        ctx.pool,
        'SELECT * FROM api_webhook_attempts WHERE delivery_id = ANY($1::uuid[]) ORDER BY id',
        [page.map((d) => d.id)],
      )
    : [];
  const last = page[page.length - 1];
  return {
    data: page.map((d) =>
      deliveryDto(
        d,
        attempts.filter((a) => a.delivery_id === d.id),
      ),
    ),
    nextCursor:
      found.length > limit && last ? encodeCursor([new Date(last.created_at).toISOString(), last.id]) : null,
  };
}

// ---------------------------------------------------------------------------------------------- sending

const eventHeaders = (type: string, eventId: string, deliveryId: string): Record<string, string> => ({
  'content-type': 'application/json',
  'user-agent': 'GuildwiseHQ-Webhook/1',
  'x-guildwise-event': type,
  'x-guildwise-event-id': eventId,
  'x-guildwise-delivery': deliveryId,
});

/** The result of one try, recorded with its attempt row; the subscription's health follows. */
export async function sendDelivery(
  ctx: Ctx,
  deliveryId: string,
  opts: { single?: boolean; redelivery?: boolean } = {},
): Promise<WebhookDeliveryDto | null> {
  const d = await one(ctx.pool, 'SELECT * FROM api_webhook_deliveries WHERE id=$1', [deliveryId]);
  const w = d && (await one(ctx.pool, 'SELECT * FROM api_webhooks WHERE id=$1', [d.webhook_id]));
  if (!d || !w) return null;
  const now = ctx.clock.now();
  const secrets = [await decryptFor(ctx, PURPOSE, w.id, w.secret_enc)];
  if (w.previous_secret_enc && w.previous_until && new Date(w.previous_until) > now)
    secrets.push(await decryptFor(ctx, PURPOSE, w.id, w.previous_secret_enc));
  const body = JSON.stringify(d.body);
  const res = await postSignedJson(ctx, w.url, {
    headers: eventHeaders(d.type, d.event_id, d.id),
    body,
    secrets,
    timeoutMs: PUBLIC_WEBHOOK_TIMEOUT_MS,
    httpsOnly: true,
  });
  const verdict = classifyWebhookResult({
    ...(res.httpStatus !== undefined ? { httpStatus: res.httpStatus } : {}),
    networkError: res.httpStatus === undefined && !res.urlRefused,
    ...(res.urlRefused ? { urlRefused: true } : {}),
  });
  const attempt = d.attempts + 1;
  const single = opts.single === true || opts.redelivery === true;
  let status: 'pending' | 'delivered' | 'failed';
  let next: Date | null = null;
  if (verdict === 'ok') status = 'delivered';
  else if (verdict === 'retry' && !single && attempt < PUBLIC_WEBHOOK_MAX_ATTEMPTS) {
    status = 'pending';
    next = new Date(now.getTime() + nextAttemptDelayMs(attempt, res.retryAfterMs));
  } else status = 'failed';
  const error = res.ok ? null : (res.error ?? `answered ${res.httpStatus}`).slice(0, 300);
  let disable: 'failing' | 'gone' | null = null;
  await withTx(ctx.pool, async (tx) => {
    await exec(
      tx,
      `INSERT INTO api_webhook_attempts (delivery_id, webhook_id, attempt, at, http_status, error, duration_ms, next_attempt_at, redelivery)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        d.id,
        w.id,
        attempt,
        now,
        res.httpStatus ?? null,
        error,
        res.durationMs,
        next,
        opts.redelivery === true,
      ],
    );
    await exec(
      tx,
      `UPDATE api_webhook_deliveries SET attempts=$2, status=$3, next_attempt_at=$4, leased_until=NULL,
         last_http_status=$5, last_error=$6, delivered_at = CASE WHEN $3='delivered' THEN $7 ELSE delivered_at END WHERE id=$1`,
      [d.id, attempt, status, next, res.httpStatus ?? null, error, now],
    );
    if (opts.single) return;
    if (verdict === 'ok')
      await exec(
        tx,
        'UPDATE api_webhooks SET last_success_at=$2, consecutive_failures=0, failing_since=NULL WHERE id=$1',
        [w.id, now],
      );
    else {
      const failures = w.consecutive_failures + (status === 'pending' ? 0 : 1);
      const since = w.failing_since ? new Date(w.failing_since) : now;
      disable =
        verdict === 'gone'
          ? 'gone'
          : shouldAutoDisable({ consecutiveFailures: failures, failingSince: since }, now)
            ? 'failing'
            : null;
      await exec(
        tx,
        `UPDATE api_webhooks SET consecutive_failures=$2, failing_since=$3,
           status = CASE WHEN $4::text IS NULL THEN status ELSE 'disabled' END, disabled_reason = COALESCE($4::text, disabled_reason),
           updated_at=$5 WHERE id=$1`,
        [w.id, failures, since, disable, now],
      );
    }
  });
  if (disable) await notifyDisabled(ctx, w).catch((err) => ctx.log.error({ err }, 'webhook notice failed'));
  const fresh = await one(ctx.pool, 'SELECT * FROM api_webhook_deliveries WHERE id=$1', [d.id]);
  const att = await rows(ctx.pool, 'SELECT * FROM api_webhook_attempts WHERE delivery_id=$1 ORDER BY id', [
    d.id,
  ]);
  return fresh ? deliveryDto(fresh, att) : null;
}

/** One Desk notice for the key's creator: the subscription was switched off. No URL path, no secret. */
async function notifyDisabled(ctx: Ctx, w: Row): Promise<void> {
  const k = await one(ctx.pool, 'SELECT created_by FROM org_api_keys WHERE id=$1', [w.key_id]);
  let host = 'webhook';
  try {
    host = new URL(w.url).host;
  } catch {
    /* keep the generic name */
  }
  const open = await one(
    ctx.pool,
    `SELECT 1 FROM desk_items WHERE subkind='webhook_disabled' AND status='open' AND data->>'webhookId'=$1`,
    [w.id],
  );
  if (open) return;
  const deskItemId = randomUUID();
  await ctx.store.append([
    {
      streamId: `desk-${deskItemId}`,
      event: {
        type: 'DeskItemCreated',
        payload: {
          deskItemId,
          kind: 'alert',
          subkind: 'webhook_disabled',
          title: `Webhook ${host} was switched off`,
          body: 'Deliveries kept failing, so it was switched off. Fix the receiver, then switch it on again in Settings > Outgoing webhooks.',
          blocking: false,
          pinned: false,
          options: [],
          affectedCardIds: [],
          askedBy: { kind: 'system' },
          data: { webhookId: w.id },
          ...(k?.created_by ? { addresseeUserId: k.created_by } : {}),
        },
      },
      actor: SYSTEM_ACTOR,
      scope: orgScope(w.org_id),
    },
  ]);
}

/** One immediate try of a `ping`, recorded in the log (no retries). */
export async function pingWebhook(ctx: Ctx, o: WebhookOwner, id: string): Promise<WebhookDeliveryDto> {
  await load(ctx, o, id);
  const deliveryId = randomUUID();
  const ev: PublicEvent = {
    ...PUBLIC_EVENT_EXAMPLES.ping,
    id: `evt_ping_${randomUUID()}`,
    occurredAt: ctx.clock.now().toISOString(),
    orgId: o.orgId,
    subject: { kind: 'webhook', id },
  };
  await exec(
    ctx.pool,
    `INSERT INTO api_webhook_deliveries (id, webhook_id, seq, event_id, type, body, status, created_at)
     VALUES ($1,$2,NULL,$3,'ping',$4::jsonb,'pending',$5)`,
    [deliveryId, id, ev.id, JSON.stringify(ev), ctx.clock.now()],
  );
  const out = await sendDelivery(ctx, deliveryId, { single: true });
  if (!out) throw notFound('webhook not found', 'webhook_not_found');
  return out;
}

/** The same event, id and delivery id again: one immediate try, no further retries. */
export async function redeliver(
  ctx: Ctx,
  o: WebhookOwner,
  webhookId: string,
  deliveryId: string,
): Promise<WebhookDeliveryDto> {
  await load(ctx, o, webhookId);
  const d = await one(ctx.pool, 'SELECT * FROM api_webhook_deliveries WHERE id=$1 AND webhook_id=$2', [
    deliveryId,
    webhookId,
  ]);
  if (!d) throw notFound('delivery not found', 'delivery_not_found');
  if (d.status === 'pending')
    throw new HttpError(409, 'delivery_pending', 'the delivery is still being tried');
  const out = await sendDelivery(ctx, deliveryId, { redelivery: true });
  if (!out) throw notFound('delivery not found', 'delivery_not_found');
  return out;
}
