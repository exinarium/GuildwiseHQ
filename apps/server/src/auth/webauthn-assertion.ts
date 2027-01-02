import { createHash, createPublicKey, verify } from 'node:crypto';

/**
 * Checks a WebAuthn assertion against a stored public key (SPKI DER, base64). The server owns this check for Desk
 * approvals: the browser's verdict is never trusted. Checks, in order: clientDataJSON (type, challenge, origin, not
 * cross-origin), the rpIdHash, user presence, user verification, the sign count, and the signature over
 * `authenticatorData || sha256(clientDataJSON)`.
 */
export interface AssertionInput {
  /** SPKI DER, base64. */
  spki: string;
  /** COSE algorithm: -7 ES256, -8 EdDSA, -257 RS256. */
  alg: number;
  rpId: string;
  origin: string;
  /** The challenge the server issued (base64url). */
  challenge: string;
  storedSignCount: number;
  authenticatorData: string;
  clientDataJSON: string;
  signature: string;
}

export type AssertionResult = { ok: true; signCount: number } | { ok: false; reason: string };

const REASON = {
  malformed: 'malformed',
  bad_type: 'bad_type',
  bad_challenge: 'bad_challenge',
  bad_origin: 'bad_origin',
  bad_rp: 'bad_rp',
  no_user_presence: 'no_user_presence',
  no_user_verification: 'no_user_verification',
  sign_count: 'sign_count',
  bad_signature: 'bad_signature',
} as const;

const fail = (reason: keyof typeof REASON): AssertionResult => ({ ok: false, reason: REASON[reason] });

export function checkAssertion(i: AssertionInput): AssertionResult {
  const clientRaw = Buffer.from(i.clientDataJSON, 'base64url');
  let client: { type?: unknown; challenge?: unknown; origin?: unknown; crossOrigin?: unknown };
  try {
    client = JSON.parse(clientRaw.toString('utf8'));
  } catch {
    return fail('malformed');
  }
  if (client === null || typeof client !== 'object') return fail('malformed');
  if (client.type !== 'webauthn.get') return fail('bad_type');
  if (client.challenge !== i.challenge) return fail('bad_challenge');
  if (client.origin !== i.origin || client.crossOrigin === true) return fail('bad_origin');

  const auth = Buffer.from(i.authenticatorData, 'base64url');
  if (auth.length < 37) return fail('malformed');
  if (!auth.subarray(0, 32).equals(createHash('sha256').update(i.rpId, 'utf8').digest()))
    return fail('bad_rp');
  const flags = auth[32] as number;
  if (!(flags & 0x01)) return fail('no_user_presence');
  if (!(flags & 0x04)) return fail('no_user_verification');
  const signCount = auth.readUInt32BE(33);
  // synced passkeys always report 0: fine while the stored count is 0 too; a counter that does not rise is a clone
  if (i.storedSignCount > 0 && signCount <= i.storedSignCount) return fail('sign_count');

  const signed = Buffer.concat([auth, createHash('sha256').update(clientRaw).digest()]);
  try {
    const key = createPublicKey({ key: Buffer.from(i.spki, 'base64'), format: 'der', type: 'spki' });
    const ok =
      i.alg === -8
        ? verify(null, signed, key, Buffer.from(i.signature, 'base64url'))
        : verify('sha256', signed, key, Buffer.from(i.signature, 'base64url'));
    if (!ok) return fail('bad_signature');
  } catch {
    return fail('bad_signature');
  }
  return { ok: true, signCount };
}
