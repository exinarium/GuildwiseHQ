import { randomUUID } from 'node:crypto';
import {
  PHONE_API_PATH,
  PHONE_KEY_BLOCK_MS,
  PHONE_KEY_CHALLENGE_TTL_MS,
  PHONE_KEY_FAIL_LIMIT,
  PHONE_KEY_FAIL_WINDOW_MS,
  PHONE_KEY_IDLE_MS,
  PHONE_KEY_MAX_AGE_MS,
  PHONE_KEY_PREFIX,
  PHONE_KEYS_PER_ORG,
  PHONE_PAIR_ATTEMPTS,
  PHONE_PAIR_WINDOW_MS,
  PHONE_PAIRING_CODE_PREFIX,
  PHONE_PAIRING_TTL_MS,
  PHONE_PAIRINGS_PER_HOUR,
  PHONE_REQUESTS_PER_MINUTE,
  type PhoneKey,
  type PhoneKeyOptionsResponse,
  type PhonePairingRequest,
  type PhonePairingResponse,
  type PhonePairingState,
  type PhonePairRequest,
  type PhonePairResponse,
  phonePairingPayload,
} from '@aom/shared';
import { generateAuthenticationOptions } from '@simplewebauthn/server';
import { SlidingLimit } from '../auth/limits.ts';
import { assertNotOperator } from '../auth/operator.ts';
import { orgRoleOf } from '../auth/org-context.ts';
import { checkPersonPasskey, passkeyCredentialsOf, passkeyRefused } from '../auth/passkey-proof.ts';
import { type AuthSession, sessionOfUser } from '../auth/sessions.ts';
import { passkeyRp } from '../commands/passkeys.ts';
import type { Ctx } from '../context.ts';
import { randomToken, sha256Hex } from '../crypto.ts';
import { exec, one, type Queryable, type Row, rows } from '../db/sql.ts';
import { withTx } from '../db/tx.ts';
import { conflict, forbidden, HttpError, notFound } from '../errors.ts';
import { sendToUser } from '../push/sender.ts';
import { closePhoneStreams } from './streams.ts';

/*
 * The Guildwise app on a person's phone: one key per phone, person and organization. A signed-in person confirms with
 * a passkey and gets a one-time pairing code (5 minutes) shown as a QR code; the app exchanges it once for a `gwm_`
 * key. Only hashes of the code and the key are stored. A key ends after 30 idle days or 90 days, when it is removed,
 * or when the person, their membership or the passkey that made it goes. The key only reads and chats with Ada.
 */

export type PhoneRevokeReason = 'owner' | 'expired' | 'passkey_removed' | 'offboarded' | 'account_locked';

export interface PhoneKeyRow extends Row {
  id: string;
  user_id: string;
  org_id: string;
  label: string;
  platform: 'ios' | 'android' | 'other' | null;
  created_at: Date;
  expires_at: Date;
  last_used_at: Date | null;
  revoked_at: Date | null;
}

/** When the key stops working: the absolute end, or the idle period after its last use (or its making). */
export function phoneKeyEndsAt(k: PhoneKeyRow): Date {
  const lastTouch = Math.max(k.created_at.getTime(), k.last_used_at?.getTime() ?? 0);
  return new Date(Math.min(k.expires_at.getTime(), lastTouch + PHONE_KEY_IDLE_MS));
}

export const phoneKeyLive = (k: PhoneKeyRow, now: Date): boolean =>
  k.revoked_at === null && now.getTime() < phoneKeyEndsAt(k).getTime();

const orgNameOf = async (db: Queryable, orgId: string): Promise<string> =>
  ((await one<{ name: string }>(db, 'SELECT name FROM organizations WHERE id=$1', [orgId]))
    ?.name as string) ?? '';

export async function phoneKeyDto(ctx: Ctx, k: PhoneKeyRow): Promise<PhoneKey> {
  return {
    id: k.id,
    label: k.label,
    platform: k.platform ?? null,
    organization: { id: k.org_id, name: await orgNameOf(ctx.pool, k.org_id) },
    createdAt: k.created_at.toISOString(),
    lastUsedAt: k.last_used_at?.toISOString() ?? null,
    expiresAt: phoneKeyEndsAt(k).toISOString(),
    state: phoneKeyLive(k, ctx.clock.now()) ? 'active' : 'expired',
  };
}

/** The person's phones that are not revoked, in every organization, newest first. */
export async function phoneKeysOf(ctx: Ctx, userId: string): Promise<PhoneKey[]> {
  const list = await rows<PhoneKeyRow>(
    ctx.pool,
    `SELECT * FROM phone_keys WHERE user_id=$1 AND revoked_at IS NULL ORDER BY created_at DESC, id`,
    [userId],
  );
  return Promise.all(list.map((k) => phoneKeyDto(ctx, k)));
}

function refuseSession(s: AuthSession): void {
  assertNotOperator(s.user);
  if (s.method === 'demo') throw forbidden('a demo session cannot connect a phone');
}

let pairingsMade = new SlidingLimit(PHONE_PAIRINGS_PER_HOUR, 3600_000);
let pairAttempts = new SlidingLimit(PHONE_PAIR_ATTEMPTS, PHONE_PAIR_WINDOW_MS);
const requestsPerKey = new Map<string, SlidingLimit>();
const failures = new Map<string, number[]>();
const blockedUntil = new Map<string, number>();

/** For tests: forget every phone limit and per-address failure. */
export function resetPhoneLimits(): void {
  pairingsMade = new SlidingLimit(PHONE_PAIRINGS_PER_HOUR, 3600_000);
  pairAttempts = new SlidingLimit(PHONE_PAIR_ATTEMPTS, PHONE_PAIR_WINDOW_MS);
  requestsPerKey.clear();
  failures.clear();
  blockedUntil.clear();
}

/** Options for the passkey prompt that allows a pairing code (3 minutes, single use, bound to person and org). */
export async function phoneKeyOptions(
  ctx: Ctx,
  s: AuthSession,
  orgId: string,
): Promise<PhoneKeyOptionsResponse> {
  refuseSession(s);
  const creds = await passkeyCredentialsOf(ctx.pool, s.user.id);
  if (creds.length === 0)
    throw conflict(
      'no_passkey',
      'add your phone (or an approval passkey) first: connecting the Guildwise app needs a passkey',
    );
  const { rpId } = passkeyRp(ctx);
  const options = await generateAuthenticationOptions({
    rpID: rpId,
    userVerification: 'required',
    timeout: 120_000,
    allowCredentials: creds.map((id) => ({ id })),
  });
  const id = randomUUID();
  const now = ctx.clock.now();
  await exec(
    ctx.pool,
    `INSERT INTO phone_key_challenges (id, user_id, org_id, challenge, created_at, expires_at)
     VALUES ($1,$2,$3,$4,$5,$6)`,
    [id, s.user.id, orgId, options.challenge, now, new Date(now.getTime() + PHONE_KEY_CHALLENGE_TTL_MS)],
  );
  return { challengeId: id, options: options as unknown as Record<string, unknown> };
}

const liveKeyCount = async (db: Queryable, userId: string, orgId: string, now: Date): Promise<number> => {
  const list = await rows<PhoneKeyRow>(
    db,
    'SELECT * FROM phone_keys WHERE user_id=$1 AND org_id=$2 AND revoked_at IS NULL',
    [userId, orgId],
  );
  return list.filter((k) => phoneKeyLive(k, now)).length;
};

/**
 * Makes a one-time pairing code after a fresh passkey check. The code is returned here only; a newer code ends the
 * person's open ones. `base` is the configured public address as it is (it may hold a path).
 */
export async function createPhonePairing(
  ctx: Ctx,
  s: AuthSession,
  orgId: string,
  req: PhonePairingRequest,
): Promise<PhonePairingResponse> {
  refuseSession(s);
  const userId = s.user.id;
  if (!(await orgRoleOf(ctx.pool, userId, orgId)))
    throw forbidden('you are not a member of this organization');
  const now = ctx.clock.now();
  // The challenge is spent first: a refused passkey leaves no code behind.
  const ch = await one<{ challenge: string }>(
    ctx.pool,
    `UPDATE phone_key_challenges SET used_at=$2
      WHERE id=$1 AND used_at IS NULL AND expires_at > $2 AND user_id=$3 AND org_id=$4
      RETURNING challenge`,
    [req.challengeId, now, userId, orgId],
  );
  if (!ch) throw passkeyRefused();
  const pk = await checkPersonPasskey(ctx, userId, ch.challenge, req.credential, 'phone key passkey refused');
  pairingsMade.hit(userId);
  if ((await liveKeyCount(ctx.pool, userId, orgId, now)) >= PHONE_KEYS_PER_ORG)
    throw conflict(
      'too_many_phones',
      'remove a phone in Settings first: this organization has the most phones',
    );
  const code = `${PHONE_PAIRING_CODE_PREFIX}${randomToken(32)}`;
  const id = randomUUID();
  const expiresAt = new Date(now.getTime() + PHONE_PAIRING_TTL_MS);
  await withTx(ctx.pool, async (tx) => {
    await exec(
      tx,
      `UPDATE phone_pairings SET ended_at=$2 WHERE user_id=$1 AND used_at IS NULL AND ended_at IS NULL`,
      [userId, now],
    );
    await exec(
      tx,
      `INSERT INTO phone_pairings (id, user_id, org_id, code_hash, issued_with_passkey_id, issued_with_passkey_kind,
         created_at, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [id, userId, orgId, sha256Hex(code), pk.id, pk.kind, now, expiresAt],
    );
  });
  const base = ctx.config.publicOrigin.replace(/\/+$/, '');
  return {
    pairingId: id,
    base,
    code,
    qr: phonePairingPayload(base, code),
    expiresAt: expiresAt.toISOString(),
  };
}

/** The Settings sheet's poll: waiting, paired (with the phone) or expired. Own pairings only. */
export async function phonePairingState(
  ctx: Ctx,
  s: AuthSession,
  pairingId: string,
): Promise<PhonePairingState> {
  const p = await one(ctx.pool, 'SELECT * FROM phone_pairings WHERE id=$1 AND user_id=$2', [
    pairingId,
    s.user.id,
  ]);
  if (!p) throw notFound('pairing not found');
  if (p.used_at && p.phone_key_id) {
    const k = await one<PhoneKeyRow>(ctx.pool, 'SELECT * FROM phone_keys WHERE id=$1', [p.phone_key_id]);
    if (k) return { state: 'paired', phone: await phoneKeyDto(ctx, k) };
  }
  if (p.ended_at || p.used_at || new Date(p.expires_at) <= ctx.clock.now()) return { state: 'expired' };
  return { state: 'waiting' };
}

/** Ends an open code (the sheet was closed). */
export async function cancelPhonePairing(ctx: Ctx, s: AuthSession, pairingId: string): Promise<void> {
  const p = await one(ctx.pool, 'SELECT id FROM phone_pairings WHERE id=$1 AND user_id=$2', [
    pairingId,
    s.user.id,
  ]);
  if (!p) throw notFound('pairing not found');
  await exec(
    ctx.pool,
    'UPDATE phone_pairings SET ended_at=$2 WHERE id=$1 AND used_at IS NULL AND ended_at IS NULL',
    [pairingId, ctx.clock.now()],
  );
}

export const PAIRING_REFUSED_TEXT =
  'This code does not work. Make a new one in Guildwise, Settings > Phones and watches.';

/** Every failed exchange gives this one answer, whatever the cause. */
const pairingRefused = () => new HttpError(401, 'pairing_refused', PAIRING_REFUSED_TEXT);

/** The person may hold a phone key in this organization now. */
async function personMayHoldKey(db: Queryable, userId: string, orgId: string): Promise<boolean> {
  const u = await one<{ status: string; kind: string | null }>(
    db,
    'SELECT status, kind FROM users WHERE id=$1',
    [userId],
  );
  return !!u && u.status === 'active' && u.kind !== 'operator' && !!(await orgRoleOf(db, userId, orgId));
}

/** The passkey that allowed the code is still there. */
async function passkeyStillThere(db: Queryable, id: string, kind: 'sign_in' | 'approval'): Promise<boolean> {
  return kind === 'sign_in'
    ? !!(await one(db, 'SELECT 1 FROM user_passkeys WHERE id=$1 AND removed_at IS NULL', [id]))
    : !!(await one(db, 'SELECT 1 FROM workstation_passkeys WHERE id=$1 AND removed_at IS NULL', [id]));
}

/**
 * The app's one unauthenticated call: exchanges a code for a key, once, within its lifetime. The code is spent and the
 * key made in one transaction, so two racing exchanges give one key.
 */
export async function exchangePhonePairing(
  ctx: Ctx,
  req: PhonePairRequest,
  ip: string,
): Promise<PhonePairResponse> {
  pairAttempts.hit(ip);
  if (!req.code.startsWith(PHONE_PAIRING_CODE_PREFIX)) throw pairingRefused();
  const now = ctx.clock.now();
  const secret = `${PHONE_KEY_PREFIX}${randomToken(32)}`;
  const keyId = randomUUID();
  const made = await withTx(ctx.pool, async (tx) => {
    const p = await one(
      tx,
      `UPDATE phone_pairings SET used_at=$2, phone_key_id=$3
        WHERE code_hash=$1 AND used_at IS NULL AND ended_at IS NULL AND expires_at > $2 RETURNING *`,
      [sha256Hex(req.code), now, keyId],
    );
    if (!p) return null;
    if (
      !(await personMayHoldKey(tx, p.user_id, p.org_id)) ||
      !(await passkeyStillThere(tx, p.issued_with_passkey_id, p.issued_with_passkey_kind)) ||
      (await liveKeyCount(tx, p.user_id, p.org_id, now)) >= PHONE_KEYS_PER_ORG
    )
      return { refused: true as const };
    await exec(
      tx,
      `INSERT INTO phone_keys (id, user_id, org_id, label, platform, key_hash, issued_with_passkey_id,
         issued_with_passkey_kind, pairing_id, created_at, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        keyId,
        p.user_id,
        p.org_id,
        req.deviceName,
        req.platform ?? null,
        sha256Hex(secret),
        p.issued_with_passkey_id,
        p.issued_with_passkey_kind,
        p.id,
        now,
        new Date(now.getTime() + PHONE_KEY_MAX_AGE_MS),
      ],
    );
    return { userId: p.user_id as string, orgId: p.org_id as string };
  });
  if (!made || 'refused' in made) throw pairingRefused();
  const person = await one<{ display_name: string }>(ctx.pool, 'SELECT display_name FROM users WHERE id=$1', [
    made.userId,
  ]);
  await sendToUser(ctx, made.userId, {
    title: 'A phone was connected',
    body: `A phone was connected: ${req.deviceName.slice(0, 60)}. Not you? Remove it in Settings.`.slice(
      0,
      160,
    ),
    url: '/settings/devices',
    tag: `phone_key:${keyId}`,
    badge: 0,
  }).catch(() => undefined);
  return {
    key: secret,
    keyId,
    person: { id: made.userId, displayName: person?.display_name ?? '' },
    organization: { id: made.orgId, name: await orgNameOf(ctx.pool, made.orgId) },
    expiresAt: new Date(now.getTime() + PHONE_KEY_MAX_AGE_MS).toISOString(),
    idleDays: Math.round(PHONE_KEY_IDLE_MS / (24 * 3600_000)),
    apiPath: PHONE_API_PATH,
  };
}

/** Revokes one key and closes its open streams; false when it was already revoked. */
export async function revokePhoneKey(ctx: Ctx, keyId: string, reason: PhoneRevokeReason): Promise<boolean> {
  const r = await ctx.pool.query(
    `UPDATE phone_keys SET revoked_at=$2, revoked_reason=$3 WHERE id=$1 AND revoked_at IS NULL`,
    [keyId, ctx.clock.now(), reason],
  );
  closePhoneStreams([keyId]);
  return !!r.rowCount;
}

/** Remove (DELETE /api/devices/phone-keys/:id): the person's own key, no passkey needed (a lost phone). */
export async function removePhoneKey(ctx: Ctx, s: AuthSession, keyId: string): Promise<void> {
  const k = await one(ctx.pool, 'SELECT id FROM phone_keys WHERE id=$1 AND user_id=$2', [keyId, s.user.id]);
  if (!k) throw notFound('phone not found');
  await revokePhoneKey(ctx, keyId, 'owner');
}

/**
 * Revokes the phone keys of a lock-down or removal inside the caller's transaction (like `revokeWatchKeysOf`). Open
 * streams of those keys are closed; a rolled back caller only costs the app a reconnect.
 */
export async function revokePhoneKeysOf(
  db: Queryable,
  userId: string,
  where: { orgId?: string; passkeyId?: string; passkeyKind?: 'sign_in' | 'approval' },
  reason: PhoneRevokeReason,
  at: Date = new Date(),
): Promise<number> {
  const keys = await rows<{ id: string }>(
    db,
    `UPDATE phone_keys SET revoked_at=$5, revoked_reason=$6
      WHERE user_id=$1 AND revoked_at IS NULL
        AND ($2::uuid IS NULL OR org_id=$2::uuid)
        AND ($3::uuid IS NULL OR issued_with_passkey_id=$3::uuid)
        AND ($4::text IS NULL OR issued_with_passkey_kind=$4::text)
      RETURNING id`,
    [userId, where.orgId ?? null, where.passkeyId ?? null, where.passkeyKind ?? null, at, reason],
  );
  await exec(
    db,
    `UPDATE phone_pairings SET ended_at=$4 WHERE user_id=$1 AND used_at IS NULL AND ended_at IS NULL
        AND ($2::uuid IS NULL OR org_id=$2::uuid) AND ($3::uuid IS NULL OR issued_with_passkey_id=$3::uuid)`,
    [userId, where.orgId ?? null, where.passkeyId ?? null, at],
  );
  closePhoneStreams(keys.map((k) => k.id));
  return keys.length;
}

/** A refused key: 401 (or 429) with a code and the sentence the app shows. */
export class PhoneKeyRefused extends HttpError {
  constructor(
    status: number,
    code: 'unknown_key' | 'key_revoked' | 'key_expired' | 'too_many',
    text: string,
  ) {
    super(status, code, text);
  }
}

export const PHONE_KEY_WORDS = {
  unknownKey: 'This phone is not connected. Connect it again in Guildwise, Settings > Phones and watches.',
  removed: 'This phone was removed. Connect it again in Guildwise, Settings > Phones and watches.',
  ended: 'This connection ended. Connect the phone again in Guildwise, Settings > Phones and watches.',
  tooMany: 'Too many tries. Wait a few minutes.',
} as const;

function noteFailure(ctx: Ctx, ip: string): void {
  const now = ctx.clock.now().getTime();
  const list = (failures.get(ip) ?? []).filter((t) => t > now - PHONE_KEY_FAIL_WINDOW_MS);
  list.push(now);
  failures.set(ip, list);
  if (list.length >= PHONE_KEY_FAIL_LIMIT) {
    blockedUntil.set(ip, now + PHONE_KEY_BLOCK_MS);
    failures.delete(ip);
  }
  if (failures.size > 10_000) failures.clear();
}

/** The key's state now, without touching it (the open stream's recheck). */
export async function phoneKeyStillGood(ctx: Ctx, keyId: string): Promise<boolean> {
  const k = await one<PhoneKeyRow>(ctx.pool, 'SELECT * FROM phone_keys WHERE id=$1', [keyId]);
  return !!k && phoneKeyLive(k, ctx.clock.now()) && (await personMayHoldKey(ctx.pool, k.user_id, k.org_id));
}

/**
 * The key of a phone request (`Authorization: Bearer gwm_…`). Cookies, API keys and watch keys are never accepted
 * here. On success the last use is recorded (at most once a minute) and the per-key rate limit counts the request.
 */
export async function authenticatePhoneKey(
  ctx: Ctx,
  req: { headers: Record<string, unknown>; ip?: string },
  opts: { count?: boolean } = {},
): Promise<{ key: PhoneKeyRow; user: AuthSession['user'] }> {
  const ip = req.ip ?? 'unknown';
  const now = ctx.clock.now();
  const until = blockedUntil.get(ip);
  if (until !== undefined && until > now.getTime())
    throw new PhoneKeyRefused(429, 'too_many', PHONE_KEY_WORDS.tooMany);
  const fail = (code: 'unknown_key' | 'key_revoked' | 'key_expired', text: string): never => {
    noteFailure(ctx, ip);
    throw new PhoneKeyRefused(401, code, text);
  };
  const header = req.headers.authorization;
  const m = typeof header === 'string' ? /^Bearer\s+(\S+)$/i.exec(header) : null;
  const token = m?.[1];
  if (
    !token?.startsWith(PHONE_KEY_PREFIX) ||
    token.startsWith(PHONE_PAIRING_CODE_PREFIX) ||
    token.length > 200
  )
    return fail('unknown_key', PHONE_KEY_WORDS.unknownKey);
  const k = await one<PhoneKeyRow>(ctx.pool, 'SELECT * FROM phone_keys WHERE key_hash=$1', [
    sha256Hex(token),
  ]);
  if (!k) return fail('unknown_key', PHONE_KEY_WORDS.unknownKey);
  if (k.revoked_at) return fail('key_revoked', PHONE_KEY_WORDS.removed);
  if (!phoneKeyLive(k, now)) return fail('key_expired', PHONE_KEY_WORDS.ended);
  if (!(await personMayHoldKey(ctx.pool, k.user_id, k.org_id))) {
    await revokePhoneKey(ctx, k.id, 'offboarded');
    return fail('key_revoked', PHONE_KEY_WORDS.removed);
  }
  if (opts.count !== false) {
    let limit = requestsPerKey.get(k.id);
    if (!limit) {
      limit = new SlidingLimit(PHONE_REQUESTS_PER_MINUTE, 60_000, () => ctx.clock.now().getTime());
      requestsPerKey.set(k.id, limit);
      if (requestsPerKey.size > 10_000) requestsPerKey.clear();
    }
    limit.hit(k.id);
  }
  let key = k;
  if (!k.last_used_at || now.getTime() - k.last_used_at.getTime() >= 60_000) {
    const touched = await one<PhoneKeyRow>(
      ctx.pool,
      `UPDATE phone_keys SET last_used_at=$2 WHERE id=$1 AND revoked_at IS NULL RETURNING *`,
      [k.id, now],
    );
    if (!touched) return fail('key_revoked', PHONE_KEY_WORDS.removed);
    key = touched;
  }
  return { key, user: (await sessionOfUser(ctx, k.user_id)).user };
}

/**
 * Housekeeping (from the desk-action sweep): keys past their idle or absolute end are revoked `expired`, open codes
 * past their end are ended, old challenges and old codes go.
 */
export async function sweepPhoneKeys(ctx: Ctx): Promise<void> {
  const now = ctx.clock.now();
  const day = 24 * 3600_000;
  const live = await rows<PhoneKeyRow>(ctx.pool, 'SELECT * FROM phone_keys WHERE revoked_at IS NULL', []);
  for (const k of live) if (!phoneKeyLive(k, now)) await revokePhoneKey(ctx, k.id, 'expired');
  await exec(
    ctx.pool,
    'UPDATE phone_pairings SET ended_at=$1 WHERE used_at IS NULL AND ended_at IS NULL AND expires_at <= $1',
    [now],
  );
  await exec(ctx.pool, 'DELETE FROM phone_key_challenges WHERE expires_at < $1', [
    new Date(now.getTime() - day),
  ]);
  await exec(ctx.pool, 'DELETE FROM phone_pairings WHERE created_at < $1', [
    new Date(now.getTime() - 30 * day),
  ]);
}
