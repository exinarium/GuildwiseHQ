import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto';
import {
  type ApprovalChallengeBinding,
  type ApprovalPasskeyPayload,
  approvalChallengePreimage,
} from '@aom/shared';
import type { TrustedPasskey } from './schema.ts';

/**
 * Passkey approvals for routine held items (R18-S2, R22), verified by the runner with `node:crypto` only. The server
 * relays the assertion; it never approves anything itself, and it can never add a trusted passkey: only
 * `guildwise-runner passkey trust` on this machine writes `policy.json` `passkeys[]`.
 */

export const PASSKEY_CHALLENGE_MS = 5 * 60_000;

export const CHANGED_AFTER_SHOWN = 'the request changed after it was shown: look again';

const b64url = (b: Buffer): string => b.toString('base64url');

/** The v2 challenge: `base64url(sha256(utf8(approvalChallengePreimage(binding))))` (throws on a malformed field). */
export function passkeyChallenge(b: ApprovalChallengeBinding): string {
  return b64url(createHash('sha256').update(approvalChallengePreimage(b), 'utf8').digest());
}

/** A stored challenge (one record, or the common one of a group's members). */
export interface HeldPasskey {
  v?: 2 | undefined;
  nonce: string;
  challenge: string;
  expiresAt: string;
  usedNonce: boolean;
  workstationId?: string | undefined;
  requestHash?: string | undefined;
  scope?: 'item' | 'group' | undefined;
  group?: string | undefined;
}

export function newPasskeyChallenge(
  b: Omit<ApprovalChallengeBinding, 'nonce' | 'expiresAt'>,
  now: number,
): { v: 2; nonce: string; challenge: string; expiresAt: string; workstationId: string; requestHash: string } {
  const nonce = b64url(randomBytes(18));
  const expiresAt = new Date(now + PASSKEY_CHALLENGE_MS).toISOString();
  return {
    v: 2,
    nonce,
    expiresAt,
    workstationId: b.workstationId,
    requestHash: b.requestHash,
    challenge: passkeyChallenge({ ...b, nonce, expiresAt }),
  };
}

export interface PasskeyCheckInput {
  assertion: ApprovalPasskeyPayload;
  request: {
    /** The held item id, or the group id. */
    itemId: string;
    /** The held kind, or `group`. */
    kind: string;
    /** `passkeyMayApproveRecord` / `passkeyMayApproveGroup`, decided now. */
    eligible: boolean;
    /** The CURRENT version (or group hash), recomputed now. */
    requestHash: string;
    /** THIS pairing's workstation id. */
    workstationId: string;
    passkey?: HeldPasskey | undefined;
  };
  trusted: readonly TrustedPasskey[];
  /** The highest sign count seen per credential id (kept beside the policy). */
  signCounts: Readonly<Record<string, number>>;
  now: number;
}

export type PasskeyCheck =
  | { ok: true; credentialId: string; signCount: number; requestHash: string }
  | { ok: false; reason: string };

/** What the WebAuthn checks need to know about a credential (the Desk path and the local setup passkey share them). */
export interface WebAuthnCredential {
  credentialId: string;
  /** SPKI, base64. */
  publicKey: string;
  alg: number;
  rpId: string;
  origin: string;
}

export interface WebAuthnAssertionInput {
  credential: WebAuthnCredential;
  assertion: { clientDataJSON: string; authenticatorData: string; signature: string };
  expectedChallenge: string;
  /** The highest sign count seen for this credential (stored or kept beside it). */
  signCountSeen: number;
}

export type WebAuthnCheck = { ok: true; signCount: number } | { ok: false; reason: string };

function keyFor(p: WebAuthnCredential) {
  return createPublicKey({ key: Buffer.from(p.publicKey, 'base64'), format: 'der', type: 'spki' });
}

function verifySignature(p: WebAuthnCredential, data: Buffer, signature: Buffer): boolean {
  try {
    const key = keyFor(p);
    if (p.alg === -8) return verify(null, data, key, signature);
    // ES256: DER-encoded ECDSA over SHA-256 (WebAuthn); RS256: RSASSA-PKCS1-v1_5 with SHA-256
    return verify('sha256', data, key, signature);
  } catch {
    return false;
  }
}

/** The WebAuthn part of an assertion check: client data, origin, rpIdHash, flags, sign count and the signature. */
export function verifyWebAuthnAssertion(i: WebAuthnAssertionInput): WebAuthnCheck {
  const { credential: trusted, assertion: a } = i;
  let client: { type?: unknown; challenge?: unknown; origin?: unknown; crossOrigin?: unknown };
  const clientRaw = Buffer.from(a.clientDataJSON, 'base64url');
  try {
    client = JSON.parse(clientRaw.toString('utf8'));
  } catch {
    return { ok: false, reason: 'clientDataJSON is not JSON' };
  }
  if (client.type !== 'webauthn.get') return { ok: false, reason: 'not a webauthn.get assertion' };
  if (client.challenge !== i.expectedChallenge)
    return { ok: false, reason: 'the assertion was not made for this request on this workstation' };
  if (client.origin !== trusted.origin)
    return {
      ok: false,
      reason: `origin ${String(client.origin)} is not the pinned origin ${trusted.origin}`,
    };
  if (client.crossOrigin === true) return { ok: false, reason: 'a cross-origin assertion is refused' };

  const auth = Buffer.from(a.authenticatorData, 'base64url');
  if (auth.length < 37) return { ok: false, reason: 'authenticatorData is too short' };
  const rpIdHash = createHash('sha256').update(trusted.rpId, 'utf8').digest();
  if (!auth.subarray(0, 32).equals(rpIdHash))
    return { ok: false, reason: 'the rpIdHash does not match the pinned rpId' };
  const flags = auth[32] as number;
  if (!(flags & 0x01)) return { ok: false, reason: 'user presence is missing' };
  if (!(flags & 0x04)) return { ok: false, reason: 'user verification (UV) is missing' };
  const signCount = auth.readUInt32BE(33);
  const seen = i.signCountSeen;
  if (signCount < seen || (seen > 0 && signCount === 0))
    return {
      ok: false,
      reason: `the sign count ${signCount} is lower than before (${seen}): a cloned authenticator?`,
    };

  const signed = Buffer.concat([auth, createHash('sha256').update(clientRaw).digest()]);
  if (!verifySignature(trusted, signed, Buffer.from(a.signature, 'base64url')))
    return { ok: false, reason: 'the signature does not verify' };
  return { ok: true, signCount };
}

/** Every check of R18-S2 "Approval", in order; the first that fails is the reason. */
export function checkPasskeyAssertion(i: PasskeyCheckInput): PasskeyCheck {
  const { assertion: a, request: rq } = i;
  if (!rq.eligible)
    return { ok: false, reason: `a passkey cannot approve ${rq.kind}: approve it on the workstation` };
  const pk = rq.passkey;
  if (!pk || pk.v !== 2) return { ok: false, reason: 'no passkey challenge was published for this item' };
  if (pk.usedNonce) return { ok: false, reason: 'this challenge was already used' };
  const exp = Date.parse(pk.expiresAt);
  if (!(exp >= i.now)) return { ok: false, reason: 'the challenge expired' };
  // a record the runner did not make itself (an expiry further ahead than it ever sets)
  if (exp > i.now + PASSKEY_CHALLENGE_MS + 60_000)
    return { ok: false, reason: 'the challenge does not belong to this request' };
  if (pk.workstationId !== rq.workstationId)
    return { ok: false, reason: 'the approval was made for another workstation' };
  if (pk.requestHash !== rq.requestHash || (a.requestHash !== undefined && a.requestHash !== rq.requestHash))
    return { ok: false, reason: CHANGED_AFTER_SHOWN };
  let expected: string;
  try {
    expected = passkeyChallenge({
      workstationId: rq.workstationId,
      itemId: rq.itemId,
      kind: rq.kind,
      requestHash: rq.requestHash,
      nonce: pk.nonce,
      expiresAt: pk.expiresAt,
    });
  } catch {
    return { ok: false, reason: 'the challenge does not belong to this request' };
  }
  if (pk.challenge !== expected)
    return { ok: false, reason: 'the challenge does not belong to this request' };
  const trusted = i.trusted.find((t) => t.credentialId === a.credentialId);
  if (!trusted || (trusted.workstationId !== undefined && trusted.workstationId !== rq.workstationId))
    return { ok: false, reason: 'the passkey is not trusted for this workstation' };

  const seen = Math.max(i.signCounts[trusted.credentialId] ?? 0, trusted.signCount);
  const w = verifyWebAuthnAssertion({
    credential: trusted,
    assertion: a,
    expectedChallenge: pk.challenge,
    signCountSeen: seen,
  });
  if (!w.ok) return w;
  return {
    ok: true,
    credentialId: trusted.credentialId,
    signCount: w.signCount,
    requestHash: rq.requestHash,
  };
}
