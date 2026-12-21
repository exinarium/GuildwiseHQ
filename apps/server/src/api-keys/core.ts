import { timingSafeEqual } from 'node:crypto';
import { type ApiScope, effectiveScopes } from '@aom/shared';
import { randomToken, sha256Hex } from '../crypto.ts';
import { HttpError } from '../errors.ts';

/**
 * The generic parts of API key handling for organization keys (`gwo_`): secret format, hashing, constant-time compare,
 * life (revoked, expired) and scope checks. Pure: no database, so every rule is unit tested directly.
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
