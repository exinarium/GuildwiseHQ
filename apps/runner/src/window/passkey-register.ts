import { createHash, createPublicKey } from 'node:crypto';
import {
  LOCAL_PASSKEY_MAX,
  LOCAL_RP_ID,
  type LocalPasskey,
  type LocalPasskeyStore,
  type PendingPasskey,
  type PendingReason,
} from './local-passkeys.ts';

/**
 * Registering the approval passkey of this computer (GWP-249). The page sends what `getAuthenticatorData()`,
 * `getPublicKey()` and `getPublicKeyAlgorithm()` return, so no CBOR decoder is needed. Attestation is `none`: the trust
 * anchor is the one-time token from `approvals passkey add` (run on this computer as the runner user).
 */

export const ALGS = [-7, -257, -8] as const;
export const REGISTER_TIMEOUT_MS = 120_000;

export const localOrigin = (port: number): string => `http://${LOCAL_RP_ID}:${port}`;

const sha256 = (b: Buffer | string): Buffer => createHash('sha256').update(b).digest();

/** The `publicKey` options for `navigator.credentials.create()`. */
export function registrationOptions(
  pending: PendingPasskey,
  o: { instance: string; port: number; registeredIds: string[] },
): Record<string, unknown> {
  return {
    rp: { id: LOCAL_RP_ID, name: 'Guildwise approvals' },
    user: {
      id: pending.userId,
      name: `${o.instance} on ${pending.name}`.slice(0, 120),
      displayName: `Guildwise approvals (${o.instance})`,
    },
    challenge: pending.challenge,
    pubKeyCredParams: ALGS.map((alg) => ({ type: 'public-key', alg })),
    authenticatorSelection: { userVerification: 'required', residentKey: 'discouraged' },
    attestation: 'none',
    timeout: REGISTER_TIMEOUT_MS,
    excludeCredentials: o.registeredIds.map((id) => ({ type: 'public-key', id })),
  };
}

export interface RegistrationBody {
  credentialId?: unknown;
  clientDataJSON?: unknown;
  authenticatorData?: unknown;
  publicKey?: unknown;
  alg?: unknown;
  transports?: unknown;
}

const isB64url = (v: unknown, max: number): v is string =>
  typeof v === 'string' && v.length > 0 && v.length <= max && /^[A-Za-z0-9_-]+$/.test(v);

/** The key type each algorithm needs. */
const KEY_TYPE: Record<number, string> = { [-7]: 'ec', [-257]: 'rsa', [-8]: 'ed25519' };

/** Checks one registration in order; returns the record to store, or the plain reason it was refused. */
export function verifyRegistration(
  pending: PendingPasskey,
  body: RegistrationBody,
  o: { port: number; now: number; registered: LocalPasskey[] },
): { ok: true; passkey: LocalPasskey } | { ok: false; reason: string } {
  const bad = (reason: string) => ({ ok: false as const, reason });
  if (!isB64url(body.credentialId, 1024)) return bad('the credential id is not valid');
  if (!isB64url(body.clientDataJSON, 4096)) return bad('clientDataJSON is not valid');
  if (!isB64url(body.authenticatorData, 4096)) return bad('authenticatorData is not valid');
  if (
    typeof body.publicKey !== 'string' ||
    !/^[A-Za-z0-9+/_-]+={0,2}$/.test(body.publicKey) ||
    body.publicKey.length > 4096
  )
    return bad('the public key is not valid');
  if (typeof body.alg !== 'number' || !(ALGS as readonly number[]).includes(body.alg))
    return bad('the passkey algorithm is not supported');

  let client: { type?: unknown; challenge?: unknown; origin?: unknown; crossOrigin?: unknown };
  try {
    client = JSON.parse(Buffer.from(body.clientDataJSON, 'base64url').toString('utf8'));
  } catch {
    return bad('clientDataJSON is not JSON');
  }
  if (client.type !== 'webauthn.create') return bad('not a webauthn.create registration');
  if (client.challenge !== pending.challenge) return bad('the registration was not made for this request');
  if (client.origin !== localOrigin(o.port))
    return bad(`origin ${String(client.origin)} is not ${localOrigin(o.port)}`);
  if (client.crossOrigin === true) return bad('a cross-origin registration is refused');

  const auth = Buffer.from(body.authenticatorData, 'base64url');
  if (auth.length < 55) return bad('authenticatorData is too short');
  if (!auth.subarray(0, 32).equals(sha256(LOCAL_RP_ID))) return bad('the rpIdHash does not match localhost');
  const flags = auth[32] as number;
  if (!(flags & 0x01)) return bad('user presence is missing');
  if (!(flags & 0x04)) return bad('user verification (UV) is missing');
  if (!(flags & 0x40)) return bad('no credential was attested');
  const idLen = auth.readUInt16BE(53);
  const attested = auth.subarray(55, 55 + idLen);
  if (attested.length !== idLen || !attested.equals(Buffer.from(body.credentialId, 'base64url')))
    return bad('the credential id does not match');

  let der: Buffer;
  try {
    der = Buffer.from(body.publicKey, 'base64');
    const key = createPublicKey({ key: der, format: 'der', type: 'spki' });
    if (key.asymmetricKeyType !== KEY_TYPE[body.alg])
      return bad('the public key does not match its algorithm');
    if (key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve !== 'prime256v1')
      return bad('the public key does not match its algorithm');
  } catch {
    return bad('the public key is not valid');
  }

  if (o.registered.some((p) => p.credentialId === body.credentialId))
    return bad('this passkey is already registered');
  if (o.registered.length >= LOCAL_PASSKEY_MAX)
    return bad(`at most ${LOCAL_PASSKEY_MAX} approval passkeys; remove one first`);

  const transports =
    Array.isArray(body.transports) && body.transports.every((t) => typeof t === 'string' && t.length <= 20)
      ? (body.transports as string[]).slice(0, 6)
      : undefined;
  return {
    ok: true,
    passkey: {
      credentialId: body.credentialId,
      publicKey: der.toString('base64'),
      alg: body.alg as LocalPasskey['alg'],
      rpId: LOCAL_RP_ID,
      origin: localOrigin(o.port),
      name: pending.name,
      createdAt: new Date(o.now).toISOString(),
      signCount: auth.readUInt32BE(33),
      ...(transports ? { transports } : {}),
    },
  };
}

const FAIL_REASONS: PendingReason[] = ['cancelled', 'timed_out', 'no_authenticator', 'refused'];
export const failReason = (v: unknown): PendingReason =>
  FAIL_REASONS.includes(v as PendingReason) ? (v as PendingReason) : 'refused';

/** Runs the whole registration: pending → checks → store. Used up whatever the outcome. */
export function completeRegistration(
  store: LocalPasskeyStore,
  pending: PendingPasskey,
  body: RegistrationBody,
  o: { port: number; now: number },
): { ok: true; passkey: LocalPasskey } | { ok: false; reason: string } {
  // used up first: a token never gets a second try
  store.setPending(pending.id, { state: 'failed', reason: 'refused' });
  const r = verifyRegistration(pending, body, { ...o, registered: store.list() });
  if (!r.ok) return r;
  try {
    store.add(r.passkey);
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
  store.setPending(pending.id, { state: 'done', credentialId: r.passkey.credentialId });
  return r;
}
