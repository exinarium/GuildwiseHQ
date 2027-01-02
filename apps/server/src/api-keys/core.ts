import { timingSafeEqual } from 'node:crypto';
import { type ApiScope, effectiveScopes } from '@aom/shared';
import type { Ctx } from '../context.ts';
import { randomToken, sha256Hex } from '../crypto.ts';
import { one, type Row } from '../db/sql.ts';
import { type Tx, withAppendTx } from '../db/tx.ts';
import { HttpError } from '../errors.ts';
import type { AppendInput } from '../eventstore/types.ts';

/**
 * The generic parts of API key handling for organization keys (`gwo_`) and blog keys (`gwk_`). The first section is
 * pure (secret format, hashing, constant-time compare, life, IP and scope checks), so every rule is unit tested
 * directly. The second section, "Key records (database)", writes a key's row and its lifecycle events in one
 * transaction for both kinds of key.
 */

export const ORG_KEY_PREFIX = 'gwo_';
/** Characters of the secret kept as the non-secret display prefix. */
export const ORG_KEY_PREFIX_LENGTH = 12;

export interface NewKeySecret {
  /** The full secret. Shown once, never stored. */
  secret: string;
  /** Non-secret, for lists and logs. */
  prefix: string;
  /** sha256 hex of the full secret: the only thing stored. */
  hash: string;
}

export function newOrgKeySecret(): NewKeySecret {
  const secret = `${ORG_KEY_PREFIX}${randomToken(32)}`;
  return { secret, prefix: secret.slice(0, ORG_KEY_PREFIX_LENGTH), hash: sha256Hex(secret) };
}

export const BLOG_KEY_PREFIX = 'gwk_';
/** Characters of a blog key secret kept as the display prefix. */
export const BLOG_KEY_PREFIX_LENGTH = 8;

export function newBlogKeySecret(): NewKeySecret {
  const secret = `${BLOG_KEY_PREFIX}${randomToken(32)}`;
  return { secret, prefix: secret.slice(0, BLOG_KEY_PREFIX_LENGTH), hash: sha256Hex(secret) };
}

export type BearerParse = { kind: 'org'; secret: string } | { kind: 'blog' } | { kind: 'none' };

/** Reads `Authorization: Bearer ...`. A blog key (`gwk_`) is reported as such so the caller can say it is the wrong kind. */
export function parseBearer(header: unknown): BearerParse {
  const h = typeof header === 'string' ? header : '';
  const m = /^Bearer\s+(\S+)$/.exec(h);
  const token = m?.[1];
  if (!token) return { kind: 'none' };
  if (/^gwo_[A-Za-z0-9_-]{43}$/.test(token)) return { kind: 'org', secret: token };
  if (token.startsWith('gwk_')) return { kind: 'blog' };
  return { kind: 'none' };
}

/** Constant-time comparison of two hex digests. Different lengths are never equal. */
export function safeEqualHex(a: string, b: string): boolean {
  const x = Buffer.from(a, 'hex');
  const y = Buffer.from(b, 'hex');
  return x.length > 0 && x.length === y.length && timingSafeEqual(x, y);
}

export interface KeyLife {
  revokedAt: Date | null;
  expiresAt: Date | null;
}

/** Revoked first (401 `key_revoked`), then expired (401 `key_expired`). Takes effect on the next request: no cache. */
export function checkLife(k: KeyLife, now: Date): void {
  if (k.revokedAt) throw new HttpError(401, 'key_revoked', 'this API key was revoked');
  if (k.expiresAt && k.expiresAt <= now) throw new HttpError(401, 'key_expired', 'this API key has expired');
}

/** IP allow list: empty means any address. */
export function checkIp(allow: readonly string[], ip: string): void {
  if (allow.length && !allow.includes(ip))
    throw new HttpError(403, 'ip_not_allowed', 'this key may not be used from this address');
}

/** 403 `insufficient_scope` naming the missing scope in the message and in `details.required`. */
export function checkScope(have: readonly ApiScope[], need: ApiScope): void {
  if (!effectiveScopes(have).has(need))
    throw new HttpError(403, 'insufficient_scope', `this key needs the scope ${need}`, { required: need });
}

/** Whether last-used should be written now (at most once per `windowMs`). */
export function lastUsedDue(last: Date | null, now: Date, windowMs: number): boolean {
  return !last || now.getTime() - last.getTime() >= windowMs;
}

// ---- Key records (database)

/** The key tables. A closed union: the table name in SQL always comes from code, never from a request. */
export type KeyTable = 'org_api_keys' | 'blog_api_keys';

/**
 * Writes one new key: its lifecycle events and its row commit together, or nothing is written. The events go first
 * because a projector may create rows the key row references (the operator user of an organization key). `check` runs
 * first inside the transaction (for example "no active key with this name"). Returns the stored row.
 */
export async function createKeyRecord(
  ctx: Ctx,
  rec: {
    table: KeyTable;
    events: AppendInput[];
    row: Record<string, unknown>;
    check?: (tx: Tx) => Promise<void>;
  },
): Promise<Row> {
  const cols = Object.keys(rec.row);
  return withAppendTx(ctx.pool, async (tx) => {
    if (rec.check) await rec.check(tx);
    await ctx.store.append(rec.events, { tx });
    return (await one(
      tx,
      `INSERT INTO ${rec.table} (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(',')}) RETURNING *`,
      cols.map((c) => rec.row[c]),
    )) as Row;
  });
}

/**
 * Revokes a key once. The status change, its events and the `linked` rows commit together; the caller gets the row
 * only after the commit, so a key reported revoked is refused on its next request. null: no such key (of `orgId`, when
 * given). A key revoked already comes back with `changed: false` and no new event (revoke is idempotent).
 */
export async function revokeKeyRecord(
  ctx: Ctx,
  rec: {
    table: KeyTable;
    id: string;
    orgId?: string;
    at: Date;
    set?: Record<string, unknown>;
    events: (row: Row) => AppendInput[];
    linked?: (tx: Tx, row: Row) => Promise<void>;
  },
): Promise<{ row: Row; changed: boolean } | null> {
  return withAppendTx(ctx.pool, async (tx) => {
    const extra = Object.entries(rec.set ?? {});
    const params: unknown[] = [rec.id, rec.at, ...extra.map(([, v]) => v)];
    const sets = ['revoked_at=$2', ...extra.map(([c], i) => `${c}=$${i + 3}`)];
    let where = 'id=$1';
    if (rec.orgId !== undefined) {
      params.push(rec.orgId);
      where += ` AND org_id=$${params.length}`;
    }
    const row = await one(
      tx,
      `UPDATE ${rec.table} SET ${sets.join(', ')} WHERE ${where} AND revoked_at IS NULL RETURNING *`,
      params,
    );
    if (!row) {
      const old = await one(
        tx,
        `SELECT * FROM ${rec.table} WHERE id=$1${rec.orgId !== undefined ? ' AND org_id=$2' : ''}`,
        rec.orgId !== undefined ? [rec.id, rec.orgId] : [rec.id],
      );
      return old ? { row: old, changed: false } : null;
    }
    await ctx.store.append(rec.events(row), { tx });
    if (rec.linked) await rec.linked(tx, row);
    return { row, changed: true };
  });
}
