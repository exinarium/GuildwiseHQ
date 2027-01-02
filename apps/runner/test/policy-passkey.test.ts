import { createHash, generateKeyPairSync, type KeyObject, sign } from 'node:crypto';
import { APPROVAL_CHALLENGE_VECTORS } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import type { HeldRecord } from '../src/policy/held.ts';
import { checkPasskeyAssertion, newPasskeyChallenge, passkeyChallenge } from '../src/policy/passkey.ts';
import {
  PASSKEY_KINDS,
  passkeyMayApprove,
  passkeyMayApproveGroup,
  passkeyMayApproveRecord,
} from '../src/policy/passkey-kinds.ts';
import type { TrustedPasskey } from '../src/policy/schema.ts';

const RP = 'hq.example';
const ORIGIN = 'https://hq.example';
const NOW = Date.parse('2026-11-21T10:00:00.000Z');
const HASH = 'a'.repeat(64);
const WS = '0190a000-0000-7000-8000-0000000000aa';
const WS2 = '0190a000-0000-7000-8000-0000000000bb';

function authenticator(alg: -7 | -8 | -257) {
  const kp =
    alg === -7
      ? generateKeyPairSync('ec', { namedCurve: 'P-256' })
      : alg === -8
        ? generateKeyPairSync('ed25519')
        : generateKeyPairSync('rsa', { modulusLength: 2048 });
  const trusted: TrustedPasskey = {
    credentialId: `cred${alg < 0 ? -alg : alg}`,
    publicKey: (kp.publicKey as KeyObject).export({ type: 'spki', format: 'der' }).toString('base64'),
    alg,
    rpId: RP,
    origin: ORIGIN,
    signCount: 0,
  };
  return { trusted, privateKey: kp.privateKey as KeyObject };
}

function assertion(
  a: ReturnType<typeof authenticator>,
  challenge: string,
  o: { origin?: string; rpId?: string; flags?: number; count?: number; type?: string; tamper?: boolean } = {},
) {
  const client = Buffer.from(
    JSON.stringify({
      type: o.type ?? 'webauthn.get',
      challenge,
      origin: o.origin ?? ORIGIN,
      crossOrigin: false,
    }),
  );
  const auth = Buffer.alloc(37);
  createHash('sha256')
    .update(o.rpId ?? RP)
    .digest()
    .copy(auth, 0);
  auth[32] = o.flags ?? 0x05; // UP + UV
  auth.writeUInt32BE(o.count ?? 7, 33);
  const data = Buffer.concat([auth, createHash('sha256').update(client).digest()]);
  const sig = a.trusted.alg === -8 ? sign(null, data, a.privateKey) : sign('sha256', data, a.privateKey);
  if (o.tamper) sig.writeUInt8(sig.readUInt8(sig.length - 1) ^ 0xff, sig.length - 1);
  return {
    itemId: 'abc123',
    credentialId: a.trusted.credentialId,
    authenticatorData: auth.toString('base64url'),
    clientDataJSON: client.toString('base64url'),
    signature: sig.toString('base64url'),
  };
}

function item(kind: string, o: { ws?: string; hash?: string; itemId?: string } = {}) {
  const itemId = o.itemId ?? 'abc123';
  const c = newPasskeyChallenge(
    { workstationId: o.ws ?? WS, itemId, kind, requestHash: o.hash ?? HASH },
    NOW,
  );
  return {
    itemId,
    kind,
    eligible: passkeyMayApprove(kind),
    requestHash: HASH,
    workstationId: WS,
    passkey: { ...c, usedNonce: false },
  };
}

describe('passkey approvals, verified by the runner (R22)', () => {
  it('the hard-coded kinds are a commit-only redeploy, a recipe write and one exact test recipe internet (D9) and a CI secret release', () => {
    expect([...PASSKEY_KINDS]).toEqual([
      'deploy.commit_redeploy',
      'recipe.write',
      'test.recipe_egress',
      'ci.secret_release',
      'tool.approve',
    ]);
    expect(passkeyMayApprove('ci.secret_release')).toBe(true);
    for (const k of [
      'deploy.exec',
      'devops.task',
      'devops.request',
      'sudo',
      'env.secret',
      'vault.configure',
      'release.sign',
      'installScripts',
      'ci.secret',
      'ci.write',
    ])
      expect(passkeyMayApprove(k)).toBe(false);
  });

  for (const alg of [-7, -8, -257] as const)
    it(`a valid assertion (alg ${alg}) approves a commit-only redeploy and a recipe write`, () => {
      const a = authenticator(alg);
      for (const kind of ['deploy.commit_redeploy', 'recipe.write']) {
        const it = item(kind);
        const r = checkPasskeyAssertion({
          assertion: assertion(a, it.passkey.challenge),
          request: it,
          trusted: [a.trusted],
          signCounts: {},
          now: NOW,
        });
        expect(r).toEqual({
          ok: true,
          credentialId: a.trusted.credentialId,
          signCount: 7,
          requestHash: HASH,
        });
      }
    });

  it('the same assertion is refused for a DevOps grant, aom sudo, a changed deploy and installScripts', () => {
    const a = authenticator(-7);
    for (const kind of ['devops.grant', 'sudo', 'deploy.exec', 'installScripts', 'devops.task']) {
      const it = item(kind);
      const r = checkPasskeyAssertion({
        assertion: assertion(a, it.passkey.challenge),
        request: it,
        trusted: [a.trusted],
        signCounts: {},
        now: NOW,
      });
      expect(r.ok).toBe(false);
    }
  });

  it('refuses an untrusted passkey (an offer is not trust), a wrong origin, rpId, challenge, type, missing UV and a bad signature', () => {
    const a = authenticator(-7);
    const it = item('recipe.write');
    const check = (as: ReturnType<typeof assertion>, trusted = [a.trusted]) =>
      checkPasskeyAssertion({ assertion: as, request: it, trusted, signCounts: {}, now: NOW });
    expect(check(assertion(a, it.passkey.challenge), [])).toMatchObject({ ok: false, reason: /not trusted/ });
    expect(check(assertion(a, it.passkey.challenge, { origin: 'https://evil.example' }))).toMatchObject({
      ok: false,
    });
    expect(check(assertion(a, it.passkey.challenge, { rpId: 'evil.example' }))).toMatchObject({ ok: false });
    expect(check(assertion(a, 'another-challenge'))).toMatchObject({ ok: false });
    expect(check(assertion(a, it.passkey.challenge, { type: 'webauthn.create' }))).toMatchObject({
      ok: false,
    });
    expect(check(assertion(a, it.passkey.challenge, { flags: 0x01 }))).toMatchObject({
      ok: false,
      reason: /UV/,
    });
    expect(check(assertion(a, it.passkey.challenge, { tamper: true }))).toMatchObject({ ok: false });
  });

  it('refuses a replayed nonce, an expired challenge and a lower sign count', () => {
    const a = authenticator(-7);
    const it = item('recipe.write');
    const as = assertion(a, it.passkey.challenge, { count: 5 });
    const base = { assertion: as, trusted: [a.trusted], now: NOW };
    expect(
      checkPasskeyAssertion({
        ...base,
        request: { ...it, passkey: { ...it.passkey, usedNonce: true } },
        signCounts: {},
      }).ok,
    ).toBe(false);
    expect(checkPasskeyAssertion({ ...base, request: it, signCounts: {}, now: NOW + 6 * 60_000 }).ok).toBe(
      false,
    );
    expect(
      checkPasskeyAssertion({ ...base, request: it, signCounts: { [a.trusted.credentialId]: 9 } }),
    ).toMatchObject({
      ok: false,
      reason: /sign count/,
    });
  });

  it('a challenge only fits the request it was made for (request hash and item are bound in)', () => {
    const a = authenticator(-7);
    const it = item('recipe.write');
    const check = (request: typeof it) =>
      checkPasskeyAssertion({
        assertion: assertion(a, it.passkey.challenge),
        request,
        trusted: [a.trusted],
        signCounts: {},
        now: NOW,
      });
    expect(check({ ...it, requestHash: 'b'.repeat(64) })).toMatchObject({
      ok: false,
      reason: /changed after it was shown/,
    });
    expect(check({ ...it, itemId: 'abc124' })).toMatchObject({ ok: false, reason: /does not belong/ });
  });
});

describe('v2: bound to the workstation and the exact request', () => {
  const a = authenticator(-7);
  const run = (
    request: ReturnType<typeof item>,
    o: { trusted?: TrustedPasskey[]; requestHash?: string; now?: number } = {},
  ) =>
    checkPasskeyAssertion({
      assertion: {
        ...assertion(a, request.passkey.challenge),
        ...(o.requestHash ? { requestHash: o.requestHash } : {}),
      },
      request,
      trusted: o.trusted ?? [a.trusted],
      signCounts: {},
      now: o.now ?? NOW,
    });

  it('the runner hashes the shared fixed vectors to their recorded challenges', () => {
    for (const v of APPROVAL_CHALLENGE_VECTORS) expect(passkeyChallenge(v.binding)).toBe(v.challenge);
  });

  it('an approval made for another workstation is refused', () => {
    expect(run({ ...item('recipe.write', { ws: WS2 }) })).toMatchObject({
      ok: false,
      reason: /another workstation/,
    });
  });

  it('a challenge whose stored workstation was rewritten does not verify', () => {
    const it = item('recipe.write', { ws: WS2 });
    expect(run({ ...it, passkey: { ...it.passkey, workstationId: WS } })).toMatchObject({
      ok: false,
      reason: /does not belong/,
    });
  });

  it('a changed request (other hash than the challenge, or than the browser showed) is refused', () => {
    expect(run(item('recipe.write', { hash: 'c'.repeat(64) }))).toMatchObject({
      ok: false,
      reason: /changed after/,
    });
    expect(run(item('recipe.write'), { requestHash: 'd'.repeat(64) })).toMatchObject({
      ok: false,
      reason: /changed after/,
    });
    expect(run(item('recipe.write'), { requestHash: HASH }).ok).toBe(true);
  });

  it('a 1.10.x challenge (no v), an expired one and one too far ahead are refused', () => {
    const it = item('recipe.write');
    const { v: _v, ...v1 } = it.passkey;
    expect(run({ ...it, passkey: v1 as typeof it.passkey })).toMatchObject({
      ok: false,
      reason: /no passkey challenge/,
    });
    expect(run(it, { now: NOW + 6 * 60_000 })).toMatchObject({ ok: false, reason: /expired/ });
    expect(run(it, { now: NOW - 10 * 60_000 })).toMatchObject({ ok: false, reason: /does not belong/ });
  });

  it('a passkey trusted for another workstation cannot approve; a legacy unbound one can', () => {
    expect(run(item('recipe.write'), { trusted: [{ ...a.trusted, workstationId: WS2 }] })).toMatchObject({
      ok: false,
      reason: /not trusted for this workstation/,
    });
    expect(run(item('recipe.write'), { trusted: [{ ...a.trusted, workstationId: WS }] }).ok).toBe(true);
    expect(run(item('recipe.write'), { trusted: [a.trusted] }).ok).toBe(true);
  });

  it('an ineligible request is refused before anything else', () => {
    expect(run({ ...item('env.ensure'), eligible: false })).toMatchObject({
      ok: false,
      reason: /cannot approve env.ensure/,
    });
  });
});

describe('which held records a passkey may approve (owner decision 2026-12-02)', () => {
  const tool = {
    kind: 'tool.install',
    label: 't',
    hash: 'e'.repeat(64),
    fields: { tool: 'node', checksum: `sha256:${'a'.repeat(64)}` },
  };
  const deps = {
    kind: 'deps.install',
    label: 'd',
    hash: 'f'.repeat(64),
    fields: { repo: 'x/r', lockfile: `pnpm-lock.yaml sha256:${'b'.repeat(64)}`, scripts: 'script-free' },
  };
  const rec = (kind: string, actions?: unknown[], writes?: string[]) =>
    ({
      id: 'abc123',
      kind,
      replay: { type: 'command', body: {}, ...(writes ? { writes } : {}) },
      ...(actions ? { actions } : {}),
    }) as unknown as HeldRecord;

  it('the three kinds stay eligible, but never with write folders', () => {
    expect(passkeyMayApproveRecord(rec('recipe.write'))).toBe(true);
    expect(passkeyMayApproveRecord(rec('recipe.write', undefined, ['/opt/x']))).toBe(false);
    expect(passkeyMayApproveRecord(rec('devops.task'))).toBe(false);
  });

  it('env.ensure: checksum downloads and script-free pinned dependency installs only', () => {
    expect(passkeyMayApproveRecord(rec('env.ensure', [tool, deps]))).toBe(true);
    expect(passkeyMayApproveRecord(rec('env.ensure'))).toBe(false);
    expect(passkeyMayApproveRecord(rec('env.ensure', []))).toBe(false);
    for (const bad of [
      { ...tool, fields: { tool: 'foo', commands: 'curl | sh' } },
      { ...tool, fields: { ...tool.fields, commands: 'x' } },
      { ...deps, fields: { ...deps.fields, scripts: 'allowed' } },
      { ...deps, fields: { ...deps.fields, lockfile: 'none' } },
      { ...deps, fields: { ...deps.fields, lockfile: 'pnpm-lock.yaml not a plain file' } },
      { kind: 'path.write', label: 'p', hash: 'a'.repeat(64), fields: { path: '/opt/x' } },
    ])
      expect(passkeyMayApproveRecord(rec('env.ensure', [tool, bad]))).toBe(false);
  });

  it('a group only when it has two or more members and every one is eligible', () => {
    expect(passkeyMayApproveGroup([rec('env.ensure', [tool]), rec('test.recipe_egress')])).toBe(true);
    expect(passkeyMayApproveGroup([rec('env.ensure', [tool])])).toBe(false);
    expect(passkeyMayApproveGroup([rec('env.ensure', [tool]), rec('shift.start')])).toBe(false);
  });
});
