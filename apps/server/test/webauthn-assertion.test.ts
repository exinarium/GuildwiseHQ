import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { type AssertionInput, checkAssertion } from '../src/auth/webauthn-assertion.ts';
import { SoftAuthenticator } from './helpers/webauthn.ts';

const ORIGIN = 'https://app.guildwise.test';
const RP = 'app.guildwise.test';
const CHALLENGE = createHash('sha256').update('challenge').digest('base64url');

function input(auth: SoftAuthenticator, over: Partial<AssertionInput> = {}, assertOver = {}): AssertionInput {
  const a = auth.assert({ challenge: CHALLENGE, origin: ORIGIN, rpId: RP, ...assertOver });
  return {
    spki: auth.spki(),
    alg: auth.alg,
    rpId: RP,
    origin: ORIGIN,
    challenge: CHALLENGE,
    storedSignCount: 0,
    authenticatorData: a.authenticatorData,
    clientDataJSON: a.clientDataJSON,
    signature: a.signature,
    ...over,
  };
}

describe('checkAssertion', () => {
  for (const alg of [-7, -8, -257] as const)
    it(`accepts a good assertion (alg ${alg}) and reports its sign count`, () => {
      const auth = new SoftAuthenticator(alg);
      expect(checkAssertion(input(auth))).toEqual({ ok: true, signCount: 1 });
    });

  it('refuses another challenge, another origin, another rp and another type', () => {
    const auth = new SoftAuthenticator();
    expect(checkAssertion(input(auth, { challenge: 'other' }))).toEqual({
      ok: false,
      reason: 'bad_challenge',
    });
    expect(checkAssertion(input(auth, { origin: 'https://evil.test' }))).toEqual({
      ok: false,
      reason: 'bad_origin',
    });
    expect(checkAssertion(input(auth, { rpId: 'evil.test' }))).toEqual({ ok: false, reason: 'bad_rp' });
    expect(checkAssertion(input(auth, {}, { type: 'webauthn.create' }))).toEqual({
      ok: false,
      reason: 'bad_type',
    });
  });

  it('refuses a signature made by another key, or a changed one', () => {
    const auth = new SoftAuthenticator();
    expect(checkAssertion(input(auth, { spki: new SoftAuthenticator().spki() }))).toEqual({
      ok: false,
      reason: 'bad_signature',
    });
    const i = input(auth);
    const sig = Buffer.from(i.signature, 'base64url');
    sig[sig.length - 1] = (sig[sig.length - 1] ?? 0) ^ 1;
    expect(checkAssertion({ ...i, signature: sig.toString('base64url') })).toEqual({
      ok: false,
      reason: 'bad_signature',
    });
  });

  it('refuses a missing user presence or user verification', () => {
    const auth = new SoftAuthenticator();
    const i = input(auth);
    const data = Buffer.from(i.authenticatorData, 'base64url');
    for (const [flags, reason] of [
      [0x04, 'no_user_presence'],
      [0x01, 'no_user_verification'],
    ] as const) {
      const d = Buffer.from(data);
      d[32] = flags;
      expect(checkAssertion({ ...i, authenticatorData: d.toString('base64url') })).toEqual({
        ok: false,
        reason,
      });
    }
  });

  it('refuses a sign count that does not rise, and accepts a counter that stays at zero', () => {
    const auth = new SoftAuthenticator();
    expect(checkAssertion(input(auth, { storedSignCount: 5 }))).toEqual({ ok: false, reason: 'sign_count' });
    // a synced passkey signs its own zero counter (the soft authenticator counts up before it signs)
    const synced = new SoftAuthenticator();
    synced.signCount = -1;
    expect(checkAssertion(input(synced))).toEqual({ ok: true, signCount: 0 });
  });

  it('refuses malformed input', () => {
    const auth = new SoftAuthenticator();
    expect(
      checkAssertion(input(auth, { clientDataJSON: Buffer.from('nope').toString('base64url') })),
    ).toEqual({
      ok: false,
      reason: 'malformed',
    });
    expect(checkAssertion(input(auth, { authenticatorData: 'AAAA' }))).toEqual({
      ok: false,
      reason: 'malformed',
    });
  });
});
