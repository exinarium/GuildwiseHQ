import { randomUUID } from 'node:crypto';
import {
  API_KEY_DEFAULT_EXPIRY_DAYS,
  API_KEY_LAST_USED_THROTTLE_MS,
  API_KEY_MAX_EXPIRY_DAYS,
  type ApiKeyStatus,
  type ApiScope,
  type CreateOrgApiKeyRequest,
  effectiveScopes,
  isOrgOperational,
  type OrgApiKeyDto,
  operatorName,
} from '@aom/shared';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  checkIp,
  checkLife,
  checkScope,
  createKeyRecord,
  lastUsedDue,
  newOrgKeySecret,
  parseBearer,
  revokeKeyRecord,
  safeEqualHex,
} from '../api-keys/core.ts';
import type { AuthSession } from '../auth/sessions.ts';
import type { Ctx } from '../context.ts';
import { sha256Hex } from '../crypto.ts';
import { exec, iso, one, type Row, rows } from '../db/sql.ts';
import { badRequest, HttpError, notFound } from '../errors.ts';
import { userActor } from './common.ts';

/**
 * Organization API keys of the public API (`/api/v1`, secret `gwo_...`). Only the sha256 of the secret and a 12
 * character prefix are stored; the secret exists only in the return value of `createOrgApiKey`. A key acts through its
 * own operator user (an org Member), never as a person.
 */

const keyScope = (orgId: string) => ({ orgId, projectId: null, audience: 'system' }) as const;
const DAY = 86_400_000;
const keyStream = (id: string) => `orgapikey-${id}`;

export const statusOf = (r: Row, now: Date): ApiKeyStatus =>
  r.revoked_at ? 'revoked' : new Date(r.expires_at as string) <= now ? 'expired' : 'active';

export function orgKeyDto(r: Row, now: Date, names: Map<string, string>): OrgApiKeyDto {
  return {
    id: r.id,
    name: r.name,
    operator: operatorName(r.name),
    prefix: r.prefix,
    scopes: r.scopes,
    projectIds: r.project_ids,
    cardAccess: r.card_access,
    ipAllowList: r.ip_allow_list ?? [],
    status: statusOf(r, now),
    createdAt: iso(r.created_at) as string,
    createdBy: names.get(r.created_by) ?? r.created_by,
    expiresAt: iso(r.expires_at) as string,
    revokedAt: iso(r.revoked_at),
    revokedBy: r.revoked_by ? (names.get(r.revoked_by) ?? r.revoked_by) : null,
    lastUsedAt: iso(r.last_used_at),
  };
}

async function userNames(ctx: Ctx, ids: string[]): Promise<Map<string, string>> {
  const rs = ids.length
    ? await rows(ctx.pool, 'SELECT id, display_name FROM users WHERE id = ANY($1::uuid[])', [ids])
    : [];
  return new Map(rs.map((r) => [r.id as string, r.display_name as string]));
}

export async function listOrgApiKeys(ctx: Ctx, orgId: string): Promise<OrgApiKeyDto[]> {
  const rs = await rows(ctx.pool, 'SELECT * FROM org_api_keys WHERE org_id=$1 ORDER BY created_at DESC', [
    orgId,
  ]);
  const names = await userNames(ctx, [
    ...new Set(rs.flatMap((r) => [r.created_by, r.revoked_by].filter(Boolean))),
  ]);
  const now = ctx.clock.now();
  return rs.map((r) => orgKeyDto(r, now, names));
}

/** Owner only (the route checks the role and step-up). Returns the secret once. */
export async function createOrgApiKey(
  ctx: Ctx,
  by: AuthSession['user'],
  orgId: string,
  input: CreateOrgApiKeyRequest,
): Promise<{ key: OrgApiKeyDto; secret: string }> {
  const now = ctx.clock.now();
  const scopes = [...new Set(input.scopes)];
  const expiresAt = input.expiresAt
    ? new Date(input.expiresAt)
    : new Date(now.getTime() + API_KEY_DEFAULT_EXPIRY_DAYS * DAY);
  if (expiresAt <= now) throw badRequest('validation_error', 'the expiry must be in the future');
  if (expiresAt.getTime() > now.getTime() + API_KEY_MAX_EXPIRY_DAYS * DAY)
    throw badRequest('validation_error', `a key lives at most ${API_KEY_MAX_EXPIRY_DAYS} days`);
  const projectIds = [...new Set(input.projectIds)];
  const found = await rows(ctx.pool, 'SELECT id FROM projects WHERE org_id=$1 AND id = ANY($2::uuid[])', [
    orgId,
    projectIds,
  ]);
  if (found.length !== projectIds.length) throw notFound('project not found', 'project_not_found');

  const id = randomUUID();
  const operatorUserId = randomUUID();
  const { secret, prefix, hash } = newOrgKeySecret();
  // One transaction: the event creates the operator user (through its projector), the key row follows and references
  // it. A failure anywhere leaves no event, no operator user and no key.
  const r = await createKeyRecord(ctx, {
    table: 'org_api_keys',
    check: async (tx) => {
      if (
        await one(
          tx,
          'SELECT 1 FROM org_api_keys WHERE org_id=$1 AND lower(name)=lower($2) AND revoked_at IS NULL',
          [orgId, input.name],
        )
      )
        throw new HttpError(409, 'name_taken', 'an active key with this name exists');
    },
    events: [
      {
        streamId: keyStream(id),
        event: {
          type: 'OrgApiKeyCreated',
          payload: {
            keyId: id,
            orgId,
            name: input.name,
            prefix,
            scopes,
            projectIds,
            cardAccess: input.cardAccess,
            expiresAt: expiresAt.toISOString(),
            operatorUserId,
            by: by.id,
          },
        },
        actor: userActor(by.id),
        scope: keyScope(orgId),
      },
    ],
    row: {
      id,
      org_id: orgId,
      name: input.name,
      prefix,
      key_hash: hash,
      scopes,
      project_ids: projectIds,
      card_access: input.cardAccess,
      ip_allow_list: input.ipAllowList,
      operator_user_id: operatorUserId,
      created_by: by.id,
      created_at: now,
      expires_at: expiresAt,
    },
  });
  const names = await userNames(ctx, [by.id]);
  return { key: orgKeyDto(r, now, names), secret };
}

/**
 * Owner and Admin. Idempotent. A key of another organization is 404. The status change, the `OrgApiKeyRevoked` event
 * and switching off the key's webhooks commit together: once this returns, the key is refused and no delivery of its
 * webhooks is claimed any more.
 */
export async function revokeOrgApiKey(
  ctx: Ctx,
  by: AuthSession['user'],
  orgId: string,
  id: string,
): Promise<OrgApiKeyDto> {
  const now = ctx.clock.now();
  const out = await revokeKeyRecord(ctx, {
    table: 'org_api_keys',
    id,
    orgId,
    at: now,
    set: { revoked_by: by.id },
    events: (k) => [
      {
        streamId: keyStream(id),
        event: {
          type: 'OrgApiKeyRevoked',
          payload: {
            keyId: id,
            orgId,
            name: k.name,
            prefix: k.prefix,
            operatorUserId: k.operator_user_id,
            by: by.id,
          },
        },
        actor: userActor(by.id),
        scope: keyScope(orgId),
      },
    ],
    linked: async (tx) => {
      await exec(
        tx,
        `UPDATE api_webhooks SET status='disabled', disabled_reason='key_revoked', updated_at=$2
         WHERE key_id=$1 AND status='active'`,
        [id, now],
      );
    },
  });
  if (!out) throw notFound('key not found', 'key_not_found');
  const r = out.row;
  return orgKeyDto(r, now, await userNames(ctx, [r.created_by, r.revoked_by].filter(Boolean)));
}

export interface OrgApiKeyAuditEntry {
  at: string;
  kind: 'event' | 'request';
  /** Event type or `METHOD route`. */
  what: string;
  actor: string;
  result: string;
}

/** Lifecycle events and request rows of one key, newest first. */
export async function orgApiKeyAudit(
  ctx: Ctx,
  orgId: string,
  id: string,
  limit = 100,
): Promise<OrgApiKeyAuditEntry[]> {
  const k = await one(ctx.pool, 'SELECT * FROM org_api_keys WHERE id=$1 AND org_id=$2', [id, orgId]);
  if (!k) throw notFound('key not found', 'key_not_found');
  const n = Math.min(Math.max(limit, 1), 500);
  const evs = await rows(
    ctx.pool,
    `SELECT e.type, e.created_at, e.payload, e.actor_kind, u.display_name
       FROM events e LEFT JOIN users u ON u.id = e.actor_id AND e.actor_kind = 'user'
      WHERE e.stream_id = $1 ORDER BY e.seq DESC LIMIT $2`,
    [keyStream(id), n],
  );
  const reqs = await rows(
    ctx.pool,
    'SELECT * FROM org_api_log WHERE key_id=$1 AND org_id=$2 ORDER BY at DESC, id DESC LIMIT $3',
    [id, orgId, n],
  );
  const out: OrgApiKeyAuditEntry[] = [
    ...evs.map((e) => ({
      at: iso(e.created_at) as string,
      kind: 'event' as const,
      what: e.type as string,
      actor: e.actor_kind === 'user' ? ((e.display_name as string | null) ?? 'user') : operatorName(k.name),
      result: e.type === 'OrgApiKeyRefused' ? String(e.payload?.reason ?? 'refused') : 'ok',
    })),
    ...reqs.map((r) => ({
      at: iso(r.at) as string,
      kind: 'request' as const,
      what: `${r.method} ${r.route}`,
      actor: operatorName(k.name),
      result: r.code ? `${r.status} ${r.code}` : String(r.status),
    })),
  ];
  return out.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0)).slice(0, n);
}

// ---- request authentication

export interface OrgKeyAuth {
  keyId: string;
  orgId: string;
  name: string;
  prefix: string;
  scopes: ApiScope[];
  effectiveScopes: ApiScope[];
  projectIds: string[];
  cardAccess: 'own' | 'all';
  operatorUserId: string;
  expiresAt: string;
}

export interface OrgOperation {
  /** Operation id, for the audit row. */
  operation: string;
  /** The scope the operation needs; null: any valid key. */
  scope: ApiScope | null;
  rateClass: 'read' | 'write';
}

const logMarks = new WeakMap<FastifyRequest, { logId: string; code?: string }>();
const ONE_MINUTE = 60_000;
const RATE: Record<'read' | 'write', Array<{ limit: number; windowMs: number; name: string }>> = {
  read: [{ limit: 120, windowMs: ONE_MINUTE, name: 'reads_per_minute' }],
  write: [
    { limit: 30, windowMs: ONE_MINUTE, name: 'writes_per_minute' },
    { limit: 500, windowMs: 3600_000, name: 'writes_per_hour' },
  ],
};

/** A refused use is written to the audit log (once per key and reason per minute). Never carries the secret. */
async function noteRefusal(
  ctx: Ctx,
  k: Row,
  reason: string,
  route: string,
  op: OrgOperation,
  req: FastifyRequest,
  err: HttpError,
): Promise<void> {
  const now = ctx.clock.now();
  try {
    await exec(
      ctx.pool,
      `INSERT INTO org_api_log (key_id, org_id, at, method, route, operation, rate_class, status, code, ip)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [k.id, k.org_id, now, req.method, route, op.operation, op.rateClass, err.status, err.code, req.ip],
    );
    const recent = await one(
      ctx.pool,
      `SELECT 1 FROM events WHERE stream_id=$1 AND type='OrgApiKeyRefused' AND payload->>'reason'=$2 AND created_at > $3`,
      [keyStream(k.id), reason, new Date(now.getTime() - ONE_MINUTE)],
    );
    if (recent) return;
    await ctx.store.append([
      {
        streamId: keyStream(k.id),
        event: {
          type: 'OrgApiKeyRefused',
          payload: { keyId: k.id, orgId: k.org_id, name: k.name, prefix: k.prefix, reason, route, count: 1 },
        },
        actor: { kind: 'system', id: null },
        scope: keyScope(k.org_id),
      },
    ]);
  } catch (e) {
    ctx.log.error({ err: e }, 'api key refusal audit failed');
  }
}

/**
 * The key guard of every `/api/v1` operation (API-1 section 3.4): header, key kind, lookup by hash, life, IP,
 * organization state, scope, rate limits, then the audit row. The row is read on every request (no cache), so a
 * revocation takes effect on the next one. Session cookies are never looked at.
 */
export async function authenticateOrgKey(
  ctx: Ctx,
  req: FastifyRequest,
  reply: FastifyReply,
  op: OrgOperation,
): Promise<OrgKeyAuth> {
  const route = ((req.routeOptions?.url as string | undefined) ?? req.url.split('?')[0] ?? '').slice(0, 200);
  const b = parseBearer(req.headers.authorization);
  if (b.kind === 'blog')
    throw new HttpError(401, 'wrong_key_kind', 'blog keys work only on /api/v1/blog and /api/v1/social');
  if (b.kind !== 'org')
    throw new HttpError(401, 'invalid_key', 'send the API key as "Authorization: Bearer gwo_..."');
  const hash = sha256Hex(b.secret);
  const k = await one(ctx.pool, 'SELECT * FROM org_api_keys WHERE key_hash=$1', [hash]);
  if (!k || !safeEqualHex(hash, k.key_hash)) throw new HttpError(401, 'invalid_key', 'unknown API key');
  const now = ctx.clock.now();
  const refuse = async (reason: string, err: HttpError): Promise<never> => {
    await noteRefusal(ctx, k, reason, route, op, req, err);
    throw err;
  };
  try {
    checkLife(
      { revokedAt: k.revoked_at ? new Date(k.revoked_at) : null, expiresAt: new Date(k.expires_at) },
      now,
    );
  } catch (e) {
    if (e instanceof HttpError) {
      if (
        e.code === 'key_expired' &&
        !(await one(ctx.pool, `SELECT 1 FROM events WHERE stream_id=$1 AND type='OrgApiKeyExpired'`, [
          keyStream(k.id),
        ]))
      )
        await ctx.store.append([
          {
            streamId: keyStream(k.id),
            event: {
              type: 'OrgApiKeyExpired',
              payload: {
                keyId: k.id,
                orgId: k.org_id,
                name: k.name,
                prefix: k.prefix,
                expiredAt: new Date(k.expires_at).toISOString(),
              },
            },
            actor: { kind: 'system', id: null },
            scope: keyScope(k.org_id),
          },
        ]);
      return refuse(e.code, e);
    }
    throw e;
  }
  try {
    checkIp(k.ip_allow_list ?? [], req.ip);
  } catch (e) {
    if (e instanceof HttpError) return refuse(e.code, e);
    throw e;
  }
  const org = await one(ctx.pool, 'SELECT status FROM organizations WHERE id=$1', [k.org_id]);
  if (!org || !isOrgOperational(org.status))
    return refuse('org_not_active', new HttpError(403, 'org_not_active', 'the organization is not active'));
  if (op.scope) {
    try {
      checkScope(k.scopes, op.scope);
    } catch (e) {
      if (e instanceof HttpError) return refuse(e.code, e);
      throw e;
    }
  }
  // The window nearest its limit; its headers go on every answer after this check, as the 429 carries them.
  let tightest: { limit: number; remaining: number } | null = null;
  for (const w of RATE[op.rateClass]) {
    const n = (
      await one(
        ctx.pool,
        `SELECT count(*)::int AS n FROM org_api_log WHERE key_id=$1 AND rate_class=$2 AND status < 400 AND at >= $3
           AND code IS DISTINCT FROM 'idempotent_replay'`,
        [k.id, op.rateClass, new Date(now.getTime() - w.windowMs)],
      )
    )?.n as number;
    if (n >= w.limit) {
      const retry = Math.ceil(w.windowMs / 2000);
      void reply.header('retry-after', String(retry));
      void reply.header('ratelimit-limit', String(w.limit));
      void reply.header('ratelimit-remaining', '0');
      return refuse(
        'rate_limited',
        new HttpError(429, 'rate_limited', `at most ${w.limit} ${w.name.replace(/_/g, ' ')} per key`, {
          limit: w.name,
          retryAfterSeconds: retry,
        }),
      );
    }
    // This request's own log row is inserted below, so it counts here.
    const remaining = Math.max(0, w.limit - n - 1);
    if (!tightest || remaining < tightest.remaining) tightest = { limit: w.limit, remaining };
  }
  if (tightest) {
    void reply.header('ratelimit-limit', String(tightest.limit));
    void reply.header('ratelimit-remaining', String(tightest.remaining));
  }
  void reply.header('guildwise-api-version', '1');
  const log = await one(
    ctx.pool,
    `INSERT INTO org_api_log (key_id, org_id, at, method, route, operation, rate_class, status, ip)
     VALUES ($1,$2,$3,$4,$5,$6,$7,0,$8) RETURNING id`,
    [k.id, k.org_id, now, req.method, route, op.operation, op.rateClass, req.ip],
  );
  logMarks.set(req, { logId: String(log?.id) });
  if (lastUsedDue(k.last_used_at ? new Date(k.last_used_at) : null, now, API_KEY_LAST_USED_THROTTLE_MS))
    await exec(ctx.pool, 'UPDATE org_api_keys SET last_used_at=$2, last_ip=$3 WHERE id=$1', [
      k.id,
      now,
      req.ip,
    ]);
  const eff = [...effectiveScopes(k.scopes)];
  return {
    keyId: k.id,
    orgId: k.org_id,
    name: k.name,
    prefix: k.prefix,
    scopes: k.scopes,
    effectiveScopes: eff,
    projectIds: k.project_ids,
    cardAccess: k.card_access,
    operatorUserId: k.operator_user_id,
    expiresAt: iso(k.expires_at) as string,
  };
}

/** Records the audit code of this request (a refusal after the key check, or `idempotent_replay`). */
export function markOrgApiCode(req: FastifyRequest, code: string): void {
  const m = logMarks.get(req);
  if (m) m.code = code;
}

/** Fills in the response status (and the audit code, when one was marked or passed) of the audit row (an onSend hook). */
export async function logOrgApiRequest(
  ctx: Ctx,
  req: FastifyRequest,
  status: number,
  code?: string | null,
): Promise<void> {
  const m = logMarks.get(req);
  if (!m) return;
  logMarks.delete(req);
  try {
    await exec(ctx.pool, 'UPDATE org_api_log SET status=$2, code=COALESCE($3, code) WHERE id=$1', [
      m.logId,
      status,
      code ?? m.code ?? null,
    ]);
  } catch (err) {
    ctx.log.error({ err }, 'api log write failed');
  }
}

/** A project outside the key's project list is a 404, never a 403, so a key cannot probe for ids. */
export function assertKeyProject(key: OrgKeyAuth, projectId: string, code = 'project_not_found'): void {
  if (!key.projectIds.includes(projectId)) throw notFound('not found', code);
}
