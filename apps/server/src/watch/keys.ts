import { randomUUID } from 'node:crypto';
import {
  streamId,
  WATCH_KEY_CHALLENGE_TTL_MS,
  WATCH_KEY_IDLE_MS,
  WATCH_KEY_PREFIX,
  WATCH_KEY_RENEW_NOTICE_MS,
  WATCH_KEY_TTL_MS,
  WATCH_WORDS,
  type WatchKey,
  type WatchKeyIssueRequest,
  type WatchKeyIssueResponse,
  type WatchKeyOptionsRequest,
  type WatchKeyOptionsResponse,
  type WatchKeyRenewRequest,
  type WatchRefusal,
} from '@aom/shared';
import { generateAuthenticationOptions } from '@simplewebauthn/server';
import { assertNotOperator } from '../auth/operator.ts';
import { orgRoleOf } from '../auth/org-context.ts';
import { type AuthSession, sessionOfUser } from '../auth/sessions.ts';
import { checkAssertion } from '../auth/webauthn-assertion.ts';
import { orgScope, userActor } from '../commands/common.ts';
import { passkeyRp, passkeyUserHandle } from '../commands/passkeys.ts';
import type { Ctx } from '../context.ts';
import { randomToken, sha256Hex } from '../crypto.ts';
import { exec, one, type Queryable, type Row, rows } from '../db/sql.ts';
import { withTx } from '../db/tx.ts';
import { badRequest, conflict, forbidden, HttpError, notFound } from '../errors.ts';
import { answerSettingFor } from '../push/answer-setting.ts';
import { sendToUser } from '../push/sender.ts';

/*
 * Watch answers: one key per person and organization, for the Apple Watch Shortcut. The key is `gww_` + 32 random
 * bytes; only its sha256 is stored. Issuing and renewing need a fresh passkey assertion with user verification (a
 * sign-in passkey made while pairing a phone, or an approval passkey). A key works 30 days from issue or renewal, and
 * stops after 14 days without a call. Removing it needs no passkey and takes effect on the next request.
 */

export type RevokeReason =
  | 'owner'
  | 'replaced'
  | 'expired'
  | 'alarm'
  | 'passkey_removed'
  | 'offboarded'
  | 'account_locked';

export interface DeviceKeyRow extends Row {
  id: string;
  user_id: string;
  org_id: string;
  label: string;
  created_at: Date;
  renewed_at: Date | null;
  expires_at: Date;
  first_used_at: Date | null;
  last_used_at: Date | null;
  refusals_in_row: number;
  revoked_at: Date | null;
}

/** When the key stops working: the absolute end, or 14 days after its last use (or issue, or renewal). */
export function keyEndsAt(k: DeviceKeyRow): Date {
  const lastTouch = Math.max(
    k.created_at.getTime(),
    k.renewed_at?.getTime() ?? 0,
    k.last_used_at?.getTime() ?? 0,
  );
  return new Date(Math.min(k.expires_at.getTime(), lastTouch + WATCH_KEY_IDLE_MS));
}

export const keyLive = (k: DeviceKeyRow, now: Date): boolean =>
  k.revoked_at === null && now.getTime() < keyEndsAt(k).getTime();

export async function watchKeyDto(ctx: Ctx, k: DeviceKeyRow): Promise<WatchKey> {
  const now = ctx.clock.now();
  const policy = (await answerSettingFor(ctx, k.user_id)).wristPolicy;
  return {
    id: k.id,
    label: k.label,
    kind: 'watch_shortcut',
    createdAt: k.created_at.toISOString(),
    expiresAt: keyEndsAt(k).toISOString(),
    lastUsedAt: k.last_used_at?.toISOString() ?? null,
    firstUsedAt: k.first_used_at?.toISOString() ?? null,
    state: !keyLive(k, now) ? 'expired' : k.first_used_at ? 'active' : 'waiting',
    mayDecide: policy === 'nothing' ? 'nothing' : 'routine',
  };
}

/** The person's keys that are not revoked, in every organization (the device list). */
export async function watchKeysOf(ctx: Ctx, userId: string): Promise<WatchKey[]> {
  const list = await rows<DeviceKeyRow>(
    ctx.pool,
    `SELECT * FROM device_keys WHERE user_id=$1 AND revoked_at IS NULL ORDER BY created_at`,
    [userId],
  );
  return Promise.all(list.map((k) => watchKeyDto(ctx, k)));
}

const appendKeyEvent = (
  ctx: Ctx,
  db: Queryable | undefined,
  actorId: string,
  orgId: string,
  userId: string,
  event:
    | {
        type: 'WatchKeyIssued';
        payload: {
          userId: string;
          orgId: string;
          keyId: string;
          label: string;
          passkeyId: string;
          passkeyKind: 'sign_in' | 'approval';
        };
      }
    | {
        type: 'WatchKeyRenewed';
        payload: { userId: string; orgId: string; keyId: string; passkeyId: string; expiresAt: string };
      }
    | {
        type: 'WatchKeyRevoked';
        payload: { userId: string; orgId: string; keyId: string; reason: RevokeReason; why?: string };
      },
) =>
  ctx.store.append(
    [{ streamId: streamId.user(userId), event, actor: userActor(actorId), scope: orgScope(orgId) }],
    db ? { tx: db as never } : undefined,
  );

function refuseSession(s: AuthSession): void {
  assertNotOperator(s.user);
  if (s.method === 'demo') throw forbidden('a demo session cannot add watch answers');
}

interface PasskeyHit {
  id: string;
  kind: 'sign_in' | 'approval';
  publicKey: string;
  alg: number;
  signCount: number;
}

/** The person's live passkeys of both kinds (sign-in and approval), by credential id. */
async function credentialsOf(db: Queryable, userId: string): Promise<string[]> {
  const list = await rows<{ credential_id: string }>(
    db,
    `SELECT credential_id FROM user_passkeys WHERE user_id=$1 AND removed_at IS NULL
     UNION ALL
     SELECT p.credential_id FROM workstation_passkeys p JOIN workstations w ON w.id = p.workstation_id
      WHERE p.user_id=$1 AND w.user_id=$1 AND w.status='active' AND p.removed_at IS NULL`,
    [userId],
  );
  return list.map((c) => c.credential_id);
}

/** Options for the passkey prompt that issues or renews a key (3 minutes, single use, bound to the purpose). */
export async function watchKeyOptions(
  ctx: Ctx,
  s: AuthSession,
  req: WatchKeyOptionsRequest,
): Promise<WatchKeyOptionsResponse> {
  refuseSession(s);
  const creds = await credentialsOf(ctx.pool, s.user.id);
  if (creds.length === 0)
    throw conflict(
      'no_passkey',
      'add your phone (or an approval passkey) first: watch answers need a passkey',
    );
  let keyId: string | null = null;
  if (req.purpose === 'renew') {
    if (!req.keyId) throw badRequest('key_required', 'which watch to renew');
    const k = await one(
      ctx.pool,
      `SELECT id FROM device_keys WHERE id=$1 AND user_id=$2 AND revoked_at IS NULL`,
      [req.keyId, s.user.id],
    );
    if (!k) throw notFound('watch not found');
    keyId = k.id;
  }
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
    `INSERT INTO device_key_challenges (id, user_id, purpose, device_key_id, challenge, created_at, expires_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [
      id,
      s.user.id,
      req.purpose === 'issue' ? 'watch-key-issue' : 'watch-key-renew',
      keyId,
      options.challenge,
      now,
      new Date(now.getTime() + WATCH_KEY_CHALLENGE_TTL_MS),
    ],
  );
  return { challengeId: id, options: options as unknown as Record<string, unknown> };
}

type Credential = WatchKeyIssueRequest['credential'];

/** Spends the challenge and checks the assertion against the person's own passkey; returns that passkey. */
async function provePasskey(
  ctx: Ctx,
  userId: string,
  challengeId: string,
  purpose: 'watch-key-issue' | 'watch-key-renew',
  credential: Credential,
  keyId: string | null,
): Promise<PasskeyHit> {
  const now = ctx.clock.now();
  const refused = () => new HttpError(400, 'passkey_invalid', 'that passkey could not confirm it is you');
  const ch = await one<{ challenge: string }>(
    ctx.pool,
    `UPDATE device_key_challenges SET used_at=$2
      WHERE id=$1 AND used_at IS NULL AND expires_at > $2 AND user_id=$3 AND purpose=$4
        AND device_key_id IS NOT DISTINCT FROM $5::uuid
      RETURNING challenge`,
    [challengeId, now, userId, purpose, keyId],
  );
  if (!ch) throw refused();
  const handle = credential.response.userHandle;
  let hit: PasskeyHit | null = null;
  const signIn = await one(
    ctx.pool,
    `SELECT id, public_key, alg, sign_count FROM user_passkeys WHERE credential_id=$1 AND user_id=$2 AND removed_at IS NULL`,
    [credential.id, userId],
  );
  if (signIn) {
    if (handle && Buffer.from(handle, 'base64url').toString('utf8') !== userId) throw refused();
    hit = {
      id: signIn.id,
      kind: 'sign_in',
      publicKey: signIn.public_key,
      alg: signIn.alg,
      signCount: Number(signIn.sign_count),
    };
  } else {
    const ap = await one(
      ctx.pool,
      `SELECT p.id, p.public_key, p.alg, p.sign_count, p.workstation_id
         FROM workstation_passkeys p JOIN workstations w ON w.id = p.workstation_id
        WHERE p.credential_id=$1 AND p.user_id=$2 AND w.user_id=$2 AND w.status='active' AND p.removed_at IS NULL`,
      [credential.id, userId],
    );
    if (!ap) throw refused();
    if (handle && handle !== Buffer.from(passkeyUserHandle(userId, ap.workstation_id)).toString('base64url'))
      throw refused();
    hit = {
      id: ap.id,
      kind: 'approval',
      publicKey: ap.public_key,
      alg: ap.alg,
      signCount: Number(ap.sign_count),
    };
  }
  const { rpId, origin } = passkeyRp(ctx);
  const r = checkAssertion({
    spki: hit.publicKey,
    alg: hit.alg,
    rpId,
    origin,
    challenge: ch.challenge,
    storedSignCount: hit.signCount,
    authenticatorData: credential.response.authenticatorData,
    clientDataJSON: credential.response.clientDataJSON,
    signature: credential.response.signature,
  });
  if (!r.ok) {
    ctx.log.info({ reason: r.reason }, 'watch key passkey refused');
    throw refused();
  }
  if (hit.kind === 'sign_in')
    await exec(ctx.pool, 'UPDATE user_passkeys SET sign_count=$2, last_used_at=$3 WHERE id=$1', [
      hit.id,
      r.signCount,
      now,
    ]);
  else
    await exec(ctx.pool, 'UPDATE workstation_passkeys SET sign_count=$2 WHERE id=$1', [hit.id, r.signCount]);
  return hit;
}

/** Issues a key for the current organization after a passkey check. The secret is returned here only, once. */
export async function issueWatchKey(
  ctx: Ctx,
  s: AuthSession,
  orgId: string,
  req: WatchKeyIssueRequest,
): Promise<WatchKeyIssueResponse> {
  refuseSession(s);
  const userId = s.user.id;
  if (!(await orgRoleOf(ctx.pool, userId, orgId)))
    throw forbidden('you are not a member of this organization');
  const pk = await provePasskey(ctx, userId, req.challengeId, 'watch-key-issue', req.credential, null);
  const secret = `${WATCH_KEY_PREFIX}${randomToken(32)}`;
  const id = randomUUID();
  const now = ctx.clock.now();
  const replaced = await withTx(ctx.pool, async (tx) => {
    const old = await rows<{ id: string }>(
      tx,
      `SELECT id FROM device_keys WHERE user_id=$1 AND org_id=$2 AND kind='watch_shortcut' AND revoked_at IS NULL`,
      [userId, orgId],
    );
    for (const o of old) await revokeInTx(tx, now, o.id, 'replaced');
    await exec(
      tx,
      `INSERT INTO device_keys (id, user_id, org_id, kind, label, key_hash, issued_with_passkey_id,
         issued_with_passkey_kind, created_at, expires_at)
       VALUES ($1,$2,$3,'watch_shortcut',$4,$5,$6,$7,$8,$9)`,
      [
        id,
        userId,
        orgId,
        req.label,
        sha256Hex(secret),
        pk.id,
        pk.kind,
        now,
        new Date(now.getTime() + WATCH_KEY_TTL_MS),
      ],
    );
    return old.map((o) => o.id);
  });
  for (const keyId of replaced)
    await appendKeyEvent(ctx, undefined, userId, orgId, userId, {
      type: 'WatchKeyRevoked',
      payload: { userId, orgId, keyId, reason: 'replaced' },
    });
  await appendKeyEvent(ctx, undefined, userId, orgId, userId, {
    type: 'WatchKeyIssued',
    payload: {
      userId,
      orgId,
      keyId: id,
      label: req.label.slice(0, 80),
      passkeyId: pk.id,
      passkeyKind: pk.kind,
    },
  });
  await sendToUser(ctx, userId, {
    title: 'Watch answers turned on',
    body: `Watch answers were turned on for ${req.label.slice(0, 60)}. Not you? Remove it in Settings.`.slice(
      0,
      160,
    ),
    url: '/settings/devices',
    tag: `watch_key:${id}`,
    badge: 0,
  }).catch(() => undefined);
  const row = await one<DeviceKeyRow>(ctx.pool, 'SELECT * FROM device_keys WHERE id=$1', [id]);
  if (!row) throw new Error('watch key vanished');
  return { key: await watchKeyDto(ctx, row), secret };
}

/** Renews a key (also an expired one that is not revoked) for 30 days after a passkey check. The secret stays the same. */
export async function renewWatchKey(
  ctx: Ctx,
  s: AuthSession,
  keyId: string,
  req: WatchKeyRenewRequest,
): Promise<WatchKey> {
  refuseSession(s);
  const userId = s.user.id;
  const k = await one<DeviceKeyRow>(
    ctx.pool,
    'SELECT * FROM device_keys WHERE id=$1 AND user_id=$2 AND revoked_at IS NULL',
    [keyId, userId],
  );
  if (!k) throw notFound('watch not found');
  const pk = await provePasskey(ctx, userId, req.challengeId, 'watch-key-renew', req.credential, keyId);
  const now = ctx.clock.now();
  const expiresAt = new Date(now.getTime() + WATCH_KEY_TTL_MS);
  const r = await one<DeviceKeyRow>(
    ctx.pool,
    `UPDATE device_keys SET renewed_at=$2, expires_at=$3, renew_reminded_at=NULL
      WHERE id=$1 AND revoked_at IS NULL RETURNING *`,
    [keyId, now, expiresAt],
  );
  if (!r) throw notFound('watch not found');
  await appendKeyEvent(ctx, undefined, userId, k.org_id, userId, {
    type: 'WatchKeyRenewed',
    payload: { userId, orgId: k.org_id, keyId, passkeyId: pk.id, expiresAt: expiresAt.toISOString() },
  });
  return watchKeyDto(ctx, r);
}

/** In a transaction: the key stops, its open prompts are spent and its held answers are not delivered. */
async function revokeInTx(db: Queryable, now: Date, keyId: string, reason: RevokeReason): Promise<boolean> {
  const r = await db.query(
    `UPDATE device_keys SET revoked_at=$2, revoked_reason=$3 WHERE id=$1 AND revoked_at IS NULL`,
    [keyId, now, reason],
  );
  if (!r.rowCount) return false;
  await exec(
    db,
    `UPDATE watch_prompts SET used_at=$2, outcome='refused' WHERE device_key_id=$1 AND used_at IS NULL`,
    [keyId, now],
  );
  await exec(
    db,
    `UPDATE desk_pending_answers SET state='failed', settled_at=$2, reason='revoked'
      WHERE device_key_id=$1 AND state='pending'`,
    [keyId, now],
  );
  return true;
}

/** Revokes one key; returns false when it was already revoked. */
export async function revokeWatchKey(
  ctx: Ctx,
  keyId: string,
  reason: RevokeReason,
  opts: { actorId?: string; why?: string } = {},
): Promise<boolean> {
  const k = await one<DeviceKeyRow>(ctx.pool, 'SELECT * FROM device_keys WHERE id=$1', [keyId]);
  if (!k) return false;
  const done = await withTx(ctx.pool, (tx) => revokeInTx(tx, ctx.clock.now(), keyId, reason));
  if (!done) return false;
  await appendKeyEvent(ctx, undefined, opts.actorId ?? k.user_id, k.org_id, k.user_id, {
    type: 'WatchKeyRevoked',
    payload: {
      userId: k.user_id,
      orgId: k.org_id,
      keyId,
      reason,
      ...(opts.why ? { why: opts.why.slice(0, 200) } : {}),
    },
  });
  return true;
}

/** Remove (DELETE /api/devices/watch-keys/:id): the person's own key, no passkey needed. */
export async function removeWatchKey(ctx: Ctx, s: AuthSession, keyId: string): Promise<void> {
  const k = await one(ctx.pool, 'SELECT id FROM device_keys WHERE id=$1 AND user_id=$2', [keyId, s.user.id]);
  if (!k) throw notFound('watch not found');
  await revokeWatchKey(ctx, keyId, 'owner', { actorId: s.user.id });
}

/** The person's own key (the "Waiting for your watch…" poll). */
export async function watchKeyState(ctx: Ctx, s: AuthSession, keyId: string): Promise<WatchKey> {
  const k = await one<DeviceKeyRow>(
    ctx.pool,
    'SELECT * FROM device_keys WHERE id=$1 AND user_id=$2 AND revoked_at IS NULL',
    [keyId, s.user.id],
  );
  if (!k) throw notFound('watch not found');
  return watchKeyDto(ctx, k);
}

/**
 * Revokes the keys of a lock-down or removal inside the caller's statement flow (no event: the caller's own event says
 * what happened). Used by the account lock-down, passkey removal and offboarding paths.
 */
export async function revokeWatchKeysOf(
  db: Queryable,
  userId: string,
  where: { orgId?: string; passkeyId?: string; passkeyKind?: 'sign_in' | 'approval' },
  reason: RevokeReason,
  at: Date = new Date(),
): Promise<number> {
  const keys = await rows<{ id: string }>(
    db,
    `SELECT id FROM device_keys WHERE user_id=$1 AND revoked_at IS NULL
        AND ($2::uuid IS NULL OR org_id=$2::uuid)
        AND ($3::uuid IS NULL OR issued_with_passkey_id=$3::uuid)
        AND ($4::text IS NULL OR issued_with_passkey_kind=$4::text)`,
    [userId, where.orgId ?? null, where.passkeyId ?? null, where.passkeyKind ?? null],
  );
  let n = 0;
  for (const k of keys) if (await revokeInTx(db, at, k.id, reason)) n++;
  return n;
}

/** A refused key: the HTTP status, the code and the sentence the Shortcut shows. */
export class WatchKeyRefused extends HttpError {
  constructor(
    status: number,
    readonly reason: WatchRefusal | 'too_many',
    readonly text: string,
  ) {
    super(status, reason, text);
  }
}

/** Failed key checks per address: 5 in 10 minutes block the address for 15 minutes. */
const FAIL_WINDOW_MS = 10 * 60_000;
const FAIL_LIMIT = 5;
const BLOCK_MS = 15 * 60_000;
const failures = new Map<string, number[]>();
const blockedUntil = new Map<string, number>();

function noteFailure(ctx: Ctx, ip: string): void {
  const now = ctx.clock.now().getTime();
  const list = (failures.get(ip) ?? []).filter((t) => t > now - FAIL_WINDOW_MS);
  list.push(now);
  failures.set(ip, list);
  if (list.length >= FAIL_LIMIT) {
    blockedUntil.set(ip, now + BLOCK_MS);
    failures.delete(ip);
  }
  if (failures.size > 10_000) failures.clear();
}

/** For tests: forget the per-address failures. */
export function resetWatchKeyLimiter(): void {
  failures.clear();
  blockedUntil.clear();
}

/**
 * The key of a watch request (`Authorization: Bearer gww_…`). Cookies and API keys are never accepted here. On success
 * the key's last use is recorded; returns the key and its person.
 */
export async function authenticateWatchKey(
  ctx: Ctx,
  req: { headers: Record<string, unknown>; ip?: string },
): Promise<{ key: DeviceKeyRow; user: AuthSession['user'] }> {
  const ip = req.ip ?? 'unknown';
  const now = ctx.clock.now();
  const until = blockedUntil.get(ip);
  if (until !== undefined && until > now.getTime())
    throw new WatchKeyRefused(429, 'too_many', WATCH_WORDS.tooMany);
  const fail = (reason: WatchRefusal, text: string): never => {
    noteFailure(ctx, ip);
    throw new WatchKeyRefused(401, reason, text);
  };
  const header = req.headers.authorization;
  const m = typeof header === 'string' ? /^Bearer\s+(\S+)$/i.exec(header) : null;
  const token = m?.[1];
  if (!token?.startsWith(WATCH_KEY_PREFIX) || token.length > 200)
    return fail('unknown_key', WATCH_WORDS.unknownKey);
  const k = await one<DeviceKeyRow>(ctx.pool, 'SELECT * FROM device_keys WHERE key_hash=$1', [
    sha256Hex(token),
  ]);
  if (!k) return fail('unknown_key', WATCH_WORDS.unknownKey);
  if (k.revoked_at) return fail('revoked', WATCH_WORDS.removed);
  if (!keyLive(k, now)) return fail('key_expired', WATCH_WORDS.ended);
  const u = await one<{ status: string; kind: string | null }>(
    ctx.pool,
    'SELECT status, kind FROM users WHERE id=$1',
    [k.user_id],
  );
  if (
    !u ||
    u.status !== 'active' ||
    u.kind === 'operator' ||
    !(await orgRoleOf(ctx.pool, k.user_id, k.org_id))
  ) {
    await revokeWatchKey(ctx, k.id, 'offboarded');
    return fail('revoked', WATCH_WORDS.removed);
  }
  const touched = await one<DeviceKeyRow>(
    ctx.pool,
    `UPDATE device_keys SET last_used_at=$2, first_used_at=COALESCE(first_used_at, $2)
      WHERE id=$1 AND revoked_at IS NULL RETURNING *`,
    [k.id, now],
  );
  if (!touched) return fail('revoked', WATCH_WORDS.removed);
  return { key: touched, user: (await sessionOfUser(ctx, k.user_id)).user };
}

/**
 * Housekeeping (from the desk-action sweep): keys expired for more than 30 days are revoked `expired`, the renew
 * reminder goes once 7 days before the end, old challenges go, and prompts older than 30 days no held answer cites go.
 */
export async function sweepWatchKeys(ctx: Ctx): Promise<void> {
  const now = ctx.clock.now();
  const day = 24 * 3600_000;
  const old = await rows<DeviceKeyRow>(
    ctx.pool,
    `SELECT * FROM device_keys WHERE revoked_at IS NULL AND expires_at < $1`,
    [new Date(now.getTime() - 30 * day)],
  );
  for (const k of old) await revokeWatchKey(ctx, k.id, 'expired');
  const due = await rows<DeviceKeyRow>(
    ctx.pool,
    `UPDATE device_keys SET renew_reminded_at=$1
      WHERE revoked_at IS NULL AND renew_reminded_at IS NULL AND expires_at > $1 AND expires_at <= $2 RETURNING *`,
    [now, new Date(now.getTime() + WATCH_KEY_RENEW_NOTICE_MS)],
  );
  for (const k of due)
    await sendToUser(ctx, k.user_id, {
      title: 'Watch answers end soon',
      body: `Watch answers on ${k.label.slice(0, 60)} end on ${k.expires_at.toISOString().slice(0, 10)}. Renew them in Settings.`,
      url: '/settings/devices',
      tag: `watch_key:${k.id}`,
      badge: 0,
    }).catch(() => undefined);
  await exec(ctx.pool, `DELETE FROM device_key_challenges WHERE expires_at < $1`, [
    new Date(now.getTime() - day),
  ]);
  await exec(
    ctx.pool,
    `DELETE FROM watch_prompts w WHERE w.created_at < $1
        AND NOT EXISTS (SELECT 1 FROM desk_pending_answers p WHERE p.prompt_id = w.id)
        AND NOT EXISTS (SELECT 1 FROM watch_prompts a WHERE a.ask_back_of = w.id)`,
    [new Date(now.getTime() - 30 * day)],
  );
}
