import { randomUUID } from 'node:crypto';
import {
  DEVICE_PAIRING_TTL_MS,
  type DevicePairing,
  type DevicePairingState,
  PASSKEY_ALGS,
  type PairCompleteRequest,
  type PairOptionsResponse,
  type PasskeySignInOptionsResponse,
  type PasskeySignInRequest,
  type PushDevice,
} from '@aom/shared';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import { assertNotOperator } from '../auth/operator.ts';
import { signValue, verifySigned } from '../auth/secrets.ts';
import type { AuthSession } from '../auth/sessions.ts';
import { createSession } from '../auth/sessions.ts';
import { checkAssertion } from '../auth/webauthn-assertion.ts';
import type { Ctx } from '../context.ts';
import { randomToken, sha256Hex } from '../crypto.ts';
import { exec, iso, one, type Queryable, rows } from '../db/sql.ts';
import { withTx } from '../db/tx.ts';
import { badRequest, conflict, forbidden, gone, notFound, unauthorized } from '../errors.ts';
import { revokePhoneKeysOf } from '../phone/keys.ts';
import { answerSettingFor } from '../push/answer-setting.ts';
import { deviceLabel, kindOf } from '../push/sender.ts';
import { revokeWatchKeysOf } from '../watch/keys.ts';
import { myApprovalPasskeys } from './desk-passkey.ts';
import { coseToSpki, passkeyRp } from './passkeys.ts';

/*
 * Adding a phone by scanning a code (C4, d-01). A signed-in computer makes a code: 32 random bytes in the URL fragment,
 * only their hash stored, five minutes, one open code per person. The phone opening it makes a sign-in passkey (user
 * verification required) for that person; the code is spent atomically only after the passkey verified, and the phone
 * is then signed in with a `passkey` session bound to that passkey. Later sign-ins on the phone use the passkey.
 */

const STATE_PURPOSE = 'device-pairing';
/** A passkey sign-in must be finished within this long after its options were issued. */
export const PASSKEY_SIGN_IN_TTL_MS = 3 * 60_000;

type Meta = { userAgent?: string | undefined; ip?: string | undefined };

/** The WebAuthn user handle of a person's sign-in passkeys: their id. */
const userHandleOf = (userId: string): Uint8Array<ArrayBuffer> => new Uint8Array(Buffer.from(userId, 'utf8'));

/** Makes a new code and ends the person's open ones. Not for demo sessions. */
export async function createPairing(ctx: Ctx, s: AuthSession): Promise<DevicePairing> {
  assertNotOperator(s.user);
  if (s.method === 'demo') throw forbidden('a demo session cannot add a phone');
  const token = randomToken(32);
  const id = randomUUID();
  const now = ctx.clock.now();
  const expiresAt = new Date(now.getTime() + DEVICE_PAIRING_TTL_MS);
  await withTx(ctx.pool, async (tx) => {
    await exec(
      tx,
      'UPDATE device_pairings SET ended_at=$2 WHERE user_id=$1 AND used_at IS NULL AND ended_at IS NULL',
      [s.user.id, now],
    );
    await exec(
      tx,
      `INSERT INTO device_pairings (id, user_id, token_hash, created_session_id, created_at, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [id, s.user.id, sha256Hex(token), s.sessionId, now, expiresAt],
    );
  });
  const origin = new URL(ctx.config.publicOrigin).origin;
  return { id, url: `${origin}/pair#${token}`, expiresAt: expiresAt.toISOString() };
}

interface PairingRow {
  id: string;
  user_id: string;
  expires_at: Date;
  used_at: Date | null;
  ended_at: Date | null;
  passkey_id: string | null;
}

/** The code is usable: not spent, not replaced, not expired. */
function openState(p: PairingRow, now: Date): 'open' | 'expired' | 'used' {
  if (p.used_at || p.ended_at) return 'used';
  if (p.expires_at.getTime() <= now.getTime()) return 'expired';
  return 'open';
}

/** What the computer shows while its code is on screen. Own codes only. */
/**
 * What a decision reaching each of the person's devices may do. Display only: every answer is re-checked on the server.
 * A phone's sign-in passkey (added by scanning a code) signs in but does not approve passkey-level items, so only a
 * computer with an approval passkey may decide everything; every other device follows the wrist policy.
 */
export async function deviceDecideRule(
  ctx: Ctx,
  userId: string,
): Promise<(kind: string | null | undefined) => PushDevice['mayDecide']> {
  const setting = await answerSettingFor(ctx, userId);
  const computerPasskey = (await myApprovalPasskeys(ctx.pool, userId)).passkeys.length > 0;
  return (kind) =>
    kind === 'computer' && computerPasskey
      ? 'everything'
      : setting.wristPolicy === 'nothing'
        ? 'nothing'
        : 'routine';
}

export async function pairingState(ctx: Ctx, userId: string, id: string): Promise<DevicePairingState> {
  const p = await one<PairingRow>(ctx.pool, 'SELECT * FROM device_pairings WHERE id=$1 AND user_id=$2', [
    id,
    userId,
  ]);
  if (!p) throw notFound();
  if (p.used_at && p.passkey_id) {
    const d = await one(
      ctx.pool,
      `SELECT id, label, endpoint, created_at, last_success_at, last_failure_at, failure_count, kind, paired_at, watch
         FROM push_subscriptions WHERE user_id=$1 AND passkey_id=$2 ORDER BY created_at DESC LIMIT 1`,
      [userId, p.passkey_id],
    );
    if (!d) return { state: 'signed_in' };
    return {
      state: 'connected',
      device: {
        id: d.id,
        label: d.label,
        endpoint: d.endpoint,
        createdAt: iso(d.created_at) ?? new Date(0).toISOString(),
        lastSuccessAt: iso(d.last_success_at),
        lastFailureAt: iso(d.last_failure_at),
        failureCount: d.failure_count,
        kind: d.kind,
        passkey: true,
        pairedAt: iso(d.paired_at),
        watch: d.watch ?? null,
        mayDecide: (await deviceDecideRule(ctx, userId))(d.kind),
      },
    };
  }
  const st = openState(p, ctx.clock.now());
  return { state: st === 'open' ? 'waiting' : st };
}

async function pairingOfToken(db: Queryable, token: string): Promise<PairingRow | undefined> {
  return one<PairingRow>(db, 'SELECT * FROM device_pairings WHERE token_hash=$1', [sha256Hex(token)]);
}

const refusal = (st: 'expired' | 'used' | 'unknown') =>
  st === 'used'
    ? conflict('pairing_used', 'this code was already used: show a new code on your computer')
    : gone('pairing_expired', 'this code has expired: show a new code on your computer');

/** WebAuthn create options for the person behind a usable code. Does not spend the code. */
export async function pairOptions(ctx: Ctx, token: string): Promise<PairOptionsResponse> {
  const p = await pairingOfToken(ctx.pool, token);
  if (!p) throw refusal('unknown');
  const st = openState(p, ctx.clock.now());
  if (st !== 'open') throw refusal(st);
  const u = await one<{ email: string; display_name: string; status: string }>(
    ctx.pool,
    'SELECT email, display_name, status FROM users WHERE id=$1',
    [p.user_id],
  );
  if (!u || u.status !== 'active') throw refusal('unknown');
  const existing = await rows<{ credential_id: string }>(
    ctx.pool,
    'SELECT credential_id FROM user_passkeys WHERE user_id=$1 AND removed_at IS NULL',
    [p.user_id],
  );
  const { rpId } = passkeyRp(ctx);
  const options = await generateRegistrationOptions({
    rpName: 'Guildwise',
    rpID: rpId,
    userName: u.email,
    userDisplayName: u.display_name,
    userID: userHandleOf(p.user_id),
    attestationType: 'none',
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    excludeCredentials: existing.map((c) => ({ id: c.credential_id })),
    supportedAlgorithmIDs: [...PASSKEY_ALGS],
    timeout: 120_000,
  });
  const exp = Math.floor((ctx.clock.now().getTime() + DEVICE_PAIRING_TTL_MS) / 1000);
  const state = await signValue(ctx, STATE_PURPOSE, `${p.id}|${options.challenge}|${exp}`);
  return { options: options as unknown as Record<string, unknown>, state };
}

const firstName = (name: string) => name.trim().split(/\s+/)[0] || name;

/**
 * Verifies the phone's new passkey, then spends the code atomically (a second scan, or one after expiry, adds nothing),
 * stores the passkey and signs the phone in with it.
 */
export async function completePairing(
  ctx: Ctx,
  body: PairCompleteRequest,
  meta: Meta,
): Promise<{ token: string; maxAgeSec: number; name: string; userId: string }> {
  const p = await pairingOfToken(ctx.pool, body.token);
  if (!p) throw refusal('unknown');
  const value = await verifySigned(ctx, STATE_PURPOSE, body.state);
  const [pairingId, challenge, exp] = value?.split('|') ?? [];
  if (!value || pairingId !== p.id || !challenge || !exp)
    throw badRequest('passkey_invalid', 'this passkey registration is not valid: start again');
  const now = ctx.clock.now();
  const st = openState(p, now);
  if (st !== 'open') throw refusal(st);
  if (Number(exp) * 1000 < now.getTime()) throw refusal('expired');
  const { rpId, origin } = passkeyRp(ctx);
  let verification: Awaited<ReturnType<typeof verifyRegistrationResponse>>;
  try {
    verification = await verifyRegistrationResponse({
      response: body.credential as unknown as Parameters<typeof verifyRegistrationResponse>[0]['response'],
      expectedChallenge: challenge,
      expectedOrigin: origin,
      expectedRPID: rpId,
      expectedType: 'webauthn.create',
      requireUserPresence: true,
      requireUserVerification: true,
      supportedAlgorithmIDs: [...PASSKEY_ALGS],
    });
  } catch (err) {
    ctx.log.info({ code: (err as { code?: string }).code }, 'pairing passkey refused');
    throw badRequest('passkey_invalid', 'the passkey could not be verified');
  }
  if (!verification.verified || !verification.registrationInfo?.userVerified)
    throw badRequest('passkey_invalid', 'the passkey could not be verified');
  const info = verification.registrationInfo;
  const { alg, spki } = coseToSpki(info.credential.publicKey);
  const passkeyId = randomUUID();
  const u = await one<{ display_name: string; status: string }>(
    ctx.pool,
    'SELECT display_name, status FROM users WHERE id=$1',
    [p.user_id],
  );
  if (!u || u.status !== 'active') throw refusal('unknown');
  const kind = kindOf(meta.userAgent);
  const name = kind === 'computer' ? deviceLabel(meta.userAgent) : `${firstName(u.display_name)}’s phone`;
  await withTx(ctx.pool, async (tx) => {
    const spent = await exec(
      tx,
      `UPDATE device_pairings SET used_at=$2, passkey_id=$3
        WHERE id=$1 AND used_at IS NULL AND ended_at IS NULL AND expires_at > $2`,
      [p.id, now, passkeyId],
    );
    if (spent === 0) throw refusal('used');
    if (await one(tx, 'SELECT 1 FROM user_passkeys WHERE credential_id=$1', [info.credential.id]))
      throw conflict('passkey_exists', 'this passkey is already registered');
    await exec(
      tx,
      `INSERT INTO user_passkeys (id, user_id, credential_id, public_key, alg, sign_count, transports, name, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        passkeyId,
        p.user_id,
        info.credential.id,
        spki,
        alg,
        info.credential.counter ?? 0,
        JSON.stringify(info.credential.transports ?? []),
        name,
        now,
      ],
    );
  });
  const s = await createSession(ctx, p.user_id, meta, 'passkey', { passkeyId });
  return { token: s.token, maxAgeSec: s.maxAgeSec, name, userId: p.user_id };
}

/** Discoverable-credential sign-in options; the challenge is single use and lives three minutes. */
export async function passkeySignInOptions(ctx: Ctx): Promise<PasskeySignInOptionsResponse> {
  const { rpId } = passkeyRp(ctx);
  const options = await generateAuthenticationOptions({
    rpID: rpId,
    userVerification: 'required',
    timeout: 120_000,
  });
  const id = randomUUID();
  const now = ctx.clock.now();
  await exec(ctx.pool, 'DELETE FROM passkey_sign_in_challenges WHERE expires_at < $1', [
    new Date(now.getTime() - 24 * 3600_000),
  ]);
  await exec(
    ctx.pool,
    `INSERT INTO passkey_sign_in_challenges (id, challenge, created_at, expires_at) VALUES ($1,$2,$3,$4)`,
    [id, options.challenge, now, new Date(now.getTime() + PASSKEY_SIGN_IN_TTL_MS)],
  );
  return { options: options as unknown as Record<string, unknown>, challengeId: id };
}

/** Checks a sign-in assertion against a stored, not removed, sign-in passkey and starts a `passkey` session. */
export async function passkeySignIn(
  ctx: Ctx,
  body: PasskeySignInRequest,
  meta: Meta,
): Promise<{ token: string; maxAgeSec: number; userId: string }> {
  const now = ctx.clock.now();
  const ch = await one<{ challenge: string }>(
    ctx.pool,
    `UPDATE passkey_sign_in_challenges SET used_at=$2
      WHERE id=$1 AND used_at IS NULL AND expires_at > $2 RETURNING challenge`,
    [body.challengeId, now],
  );
  const refused = () => unauthorized('that passkey could not sign you in');
  if (!ch) throw refused();
  const pk = await one<{ id: string; user_id: string; public_key: string; alg: number; sign_count: string }>(
    ctx.pool,
    `SELECT k.id, k.user_id, k.public_key, k.alg, k.sign_count FROM user_passkeys k JOIN users u ON u.id = k.user_id
      WHERE k.credential_id=$1 AND k.removed_at IS NULL AND u.status='active'`,
    [body.credential.id],
  );
  if (!pk) throw refused();
  const handle = body.credential.response.userHandle;
  if (handle && Buffer.from(handle, 'base64url').toString('utf8') !== pk.user_id) throw refused();
  const { rpId, origin } = passkeyRp(ctx);
  const r = checkAssertion({
    spki: pk.public_key,
    alg: pk.alg,
    rpId,
    origin,
    challenge: ch.challenge,
    storedSignCount: Number(pk.sign_count),
    authenticatorData: body.credential.response.authenticatorData,
    clientDataJSON: body.credential.response.clientDataJSON,
    signature: body.credential.response.signature,
  });
  if (!r.ok) {
    ctx.log.info({ reason: r.reason }, 'passkey sign-in refused');
    throw refused();
  }
  await exec(ctx.pool, 'UPDATE user_passkeys SET sign_count=$2, last_used_at=$3 WHERE id=$1', [
    pk.id,
    r.signCount,
    now,
  ]);
  const s = await createSession(ctx, pk.user_id, meta, 'passkey', { passkeyId: pk.id });
  return { token: s.token, maxAgeSec: s.maxAgeSec, userId: pk.user_id };
}

/**
 * Removing a device whose sign-in passkey no other device of the person uses revokes that passkey and ends its
 * sessions: the removed phone is signed out and cannot sign in with it again.
 */
export async function revokeDevicePasskey(db: Queryable, userId: string, passkeyId: string, at: Date) {
  if (
    await one(db, 'SELECT 1 FROM push_subscriptions WHERE user_id=$1 AND passkey_id=$2 LIMIT 1', [
      userId,
      passkeyId,
    ])
  )
    return;
  await exec(db, 'UPDATE user_passkeys SET removed_at=$3 WHERE id=$1 AND user_id=$2 AND removed_at IS NULL', [
    passkeyId,
    userId,
    at,
  ]);
  await exec(db, 'DELETE FROM auth_sessions WHERE user_id=$1 AND passkey_id=$2', [userId, passkeyId]);
  // A watch key issued with this passkey ends with it.
  await revokeWatchKeysOf(db, userId, { passkeyId, passkeyKind: 'sign_in' }, 'passkey_removed', at);
  // And a phone key made with it.
  await revokePhoneKeysOf(db, userId, { passkeyId, passkeyKind: 'sign_in' }, 'passkey_removed', at);
}
