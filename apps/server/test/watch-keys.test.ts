import { randomUUID } from 'node:crypto';
import { WATCH_KEY_PREFIX } from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { revokeUserPasskeys } from '../src/auth/user-passkeys.ts';
import { revokeDevicePasskey } from '../src/commands/device-pairing.ts';
import { unsavedCascadeTargets } from '../src/projections/rebuild.ts';
import { resetWatchKeyLimiter, revokeWatchKeysOf } from '../src/watch/keys.ts';
import { createTestApp, ORIGIN, type TestApp, uniqueEmail } from './helpers/app.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { SoftAuthenticator } from './helpers/webauthn.ts';

/**
 * Watch answer keys: issued and renewed with a passkey on the phone, kept only as a hash, one per person and
 * organization, refused at once when removed, and ended after 30 days or 14 idle days (tests 3, 4, 11, 12, 14).
 */
const send = vi.hoisted(() => vi.fn());
vi.mock('web-push', () => ({ default: { sendNotification: send, generateVAPIDKeys: () => ({}) } }));

const VAPID = {
  AOM_VAPID_PUBLIC_KEY: 'BPublicKeyForTests',
  AOM_VAPID_PRIVATE_KEY: 'privateKeyForTests',
  AOM_VAPID_SUBJECT: 'mailto:ops@example.com',
  AOM_PUSH_OFFLINE_GRACE_SECONDS: '0',
};
const RP_ID = new URL(ORIGIN).hostname;
const DAY = 24 * 3600_000;

let t: TestApp;
let owner: { id: string; cookie: string };
beforeAll(async () => {
  t = await createTestApp({ env: VAPID });
});
afterAll(async () => {
  await t.close();
  await closeAdminPool();
});
beforeEach(async () => {
  send.mockReset();
  send.mockResolvedValue({ statusCode: 201 });
  t.clock.setOffset(0);
  resetWatchKeyLimiter();
  await q('DELETE FROM desk_pending_answers');
  await q('DELETE FROM watch_prompts');
  await q('DELETE FROM device_key_challenges');
  await q('DELETE FROM device_keys');
  await q('DELETE FROM user_passkeys');
  // a fresh person each time: moving the clock ends the session of the one before
  owner = await t.userSession(uniqueEmail('watch-owner'));
});

/** A sign-in passkey of the person, as pairing a phone leaves it. */
async function signInPasskey(userId = owner.id) {
  const auth = new SoftAuthenticator();
  const id = randomUUID();
  await q(
    `INSERT INTO user_passkeys (id, user_id, credential_id, public_key, alg, name, created_at)
     VALUES ($1,$2,$3,$4,-7,'Phone',now())`,
    [id, userId, auth.id, auth.spki()],
  );
  return { auth, id };
}

const credentialOf = (auth: SoftAuthenticator, challenge: string) => {
  const a = auth.assert({ challenge, origin: ORIGIN, rpId: RP_ID });
  return {
    id: a.credentialId,
    response: {
      authenticatorData: a.authenticatorData,
      clientDataJSON: a.clientDataJSON,
      signature: a.signature,
    },
  };
};

async function options(cookie: string, body: Record<string, unknown> = { purpose: 'issue' }) {
  const o = await t.req('POST', '/api/devices/watch-keys/options', { cookie, body });
  expect(o.status).toBe(200);
  return o.body as { challengeId: string; options: { challenge: string } };
}

async function issue(auth: SoftAuthenticator, cookie = owner.cookie, label = "Ada's Apple Watch") {
  const o = await options(cookie);
  return t.req('POST', '/api/devices/watch-keys', {
    cookie,
    body: { label, challengeId: o.challengeId, credential: credentialOf(auth, o.options.challenge) },
  });
}

async function renew(auth: SoftAuthenticator, keyId: string, cookie = owner.cookie) {
  const o = await options(cookie, { purpose: 'renew', keyId });
  return t.req('POST', `/api/devices/watch-keys/${keyId}/renew`, {
    cookie,
    body: { challengeId: o.challengeId, credential: credentialOf(auth, o.options.challenge) },
  });
}

const next = (secret: string) =>
  t.req('GET', '/api/watch/v1/next', { headers: { authorization: `Bearer ${secret}` } });

const keyRow = async (id: string) => (await q('SELECT * FROM device_keys WHERE id=$1', [id]))[0]!;

describe('issuing a watch key (test 12)', () => {
  it('needs a passkey, returns the secret once and stores only its hash', async () => {
    const { auth, id: passkeyId } = await signInPasskey();
    const r = await issue(auth);
    expect(r.status).toBe(201);
    const secret: string = r.body.secret;
    expect(secret.startsWith(WATCH_KEY_PREFIX)).toBe(true);
    const row = await keyRow(r.body.key.id);
    expect(JSON.stringify(row)).not.toContain(secret);
    expect(JSON.stringify(row)).not.toContain(secret.slice(WATCH_KEY_PREFIX.length));
    expect(row.issued_with_passkey_id).toBe(passkeyId);
    expect(row.issued_with_passkey_kind).toBe('sign_in');
    // the secret is in no event either
    const ev = await q(`SELECT payload FROM events WHERE type LIKE 'WatchKey%'`);
    expect(JSON.stringify(ev)).not.toContain(secret);
    // the person's devices are told
    expect((await next(secret)).status).toBe(200);
  });

  it('refuses without a passkey, without an assertion and with a spent or expired challenge', async () => {
    const none = await t.req('POST', '/api/devices/watch-keys/options', {
      cookie: owner.cookie,
      body: { purpose: 'issue' },
    });
    expect(none.status).toBe(409);

    const { auth } = await signInPasskey();
    const o = await options(owner.cookie);
    const noAssertion = await t.req('POST', '/api/devices/watch-keys', {
      cookie: owner.cookie,
      body: { label: 'W', challengeId: o.challengeId },
    });
    expect(noAssertion.status).toBe(400);

    // a wrong signature (another authenticator's) is refused, and spends the challenge
    const other = new SoftAuthenticator();
    const bad = await t.req('POST', '/api/devices/watch-keys', {
      cookie: owner.cookie,
      body: {
        label: 'W',
        challengeId: o.challengeId,
        credential: { ...credentialOf(other, o.options.challenge), id: auth.id },
      },
    });
    expect(bad.status).toBe(400);
    const reused = await t.req('POST', '/api/devices/watch-keys', {
      cookie: owner.cookie,
      body: { label: 'W', challengeId: o.challengeId, credential: credentialOf(auth, o.options.challenge) },
    });
    expect(reused.status).toBe(400);

    const late = await options(owner.cookie);
    t.clock.setOffset(4 * 60_000);
    const expired = await t.req('POST', '/api/devices/watch-keys', {
      cookie: owner.cookie,
      body: {
        label: 'W',
        challengeId: late.challengeId,
        credential: credentialOf(auth, late.options.challenge),
      },
    });
    expect(expired.status).toBe(400);
    expect(await q('SELECT 1 FROM device_keys')).toHaveLength(0);
  });

  it('refuses another person’s passkey', async () => {
    const stranger = await t.userSession(uniqueEmail('watch-stranger'));
    const { auth } = await signInPasskey(stranger.id);
    await signInPasskey();
    const r = await issue(auth);
    expect(r.status).toBe(400);
  });

  it('a second issue replaces the first, which is refused at once', async () => {
    const { auth } = await signInPasskey();
    const first = await issue(auth);
    const second = await issue(auth);
    expect(second.status).toBe(201);
    expect((await keyRow(first.body.key.id)).revoked_reason).toBe('replaced');
    const r = await next(first.body.secret);
    expect(r.status).toBe(401);
    expect(r.body.error.code).toBe('revoked');
    expect((await next(second.body.secret)).status).toBe(200);
  });
});

describe('removing a watch (test 3, a lost watch)', () => {
  it('refuses the key at once after a remove from a computer, without a passkey', async () => {
    const { auth } = await signInPasskey();
    const r = await issue(auth);
    expect((await next(r.body.secret)).status).toBe(200);
    const del = await t.req('DELETE', `/api/devices/watch-keys/${r.body.key.id}`, { cookie: owner.cookie });
    expect(del.status).toBe(204);
    const after = await next(r.body.secret);
    expect(after.status).toBe(401);
    expect(after.body.error.code).toBe('revoked');
    const answer = await t.req('POST', '/api/watch/v1/answer', {
      headers: { authorization: `Bearer ${r.body.secret}` },
      body: { promptId: randomUUID(), choiceId: 'approve' },
    });
    expect(answer.status).toBe(401);
    expect((await keyRow(r.body.key.id)).revoked_reason).toBe('owner');
  });

  it('does not let another person remove or read the key', async () => {
    const { auth } = await signInPasskey();
    const r = await issue(auth);
    const stranger = await t.userSession(uniqueEmail('watch-other'));
    const del = await t.req('DELETE', `/api/devices/watch-keys/${r.body.key.id}`, {
      cookie: stranger.cookie,
    });
    expect(del.status).toBe(404);
    const get = await t.req('GET', `/api/devices/watch-keys/${r.body.key.id}`, { cookie: stranger.cookie });
    expect(get.status).toBe(404);
    expect((await next(r.body.secret)).status).toBe(200);
  });
});

describe('expiry and renewal (test 4)', () => {
  it('ends after 30 days even when used every day', async () => {
    const { auth } = await signInPasskey();
    const r = await issue(auth);
    for (let d = 5; d < 30; d += 5) {
      t.clock.setOffset(d * DAY);
      expect((await next(r.body.secret)).status).toBe(200);
    }
    t.clock.setOffset(30 * DAY + 1000);
    const late = await next(r.body.secret);
    expect(late.status).toBe(401);
    expect(late.body.error.code).toBe('key_expired');
  });

  it('ends after 14 days without use', async () => {
    const { auth } = await signInPasskey();
    const r = await issue(auth);
    t.clock.setOffset(10 * DAY);
    expect((await next(r.body.secret)).status).toBe(200);
    t.clock.setOffset(24 * DAY + 1000);
    const idle = await next(r.body.secret);
    expect(idle.status).toBe(401);
    expect(idle.body.error.code).toBe('key_expired');
  });

  it('renews only with a passkey, and the same secret works again', async () => {
    const { auth } = await signInPasskey();
    const r = await issue(auth);
    // ended (the session on the phone stays signed in)
    await q(`UPDATE device_keys SET expires_at=now() - interval '1 minute' WHERE id=$1`, [r.body.key.id]);
    expect((await next(r.body.secret)).body.error.code).toBe('key_expired');
    const o = await options(owner.cookie, { purpose: 'renew', keyId: r.body.key.id });
    const noAssertion = await t.req('POST', `/api/devices/watch-keys/${r.body.key.id}/renew`, {
      cookie: owner.cookie,
      body: { challengeId: o.challengeId },
    });
    expect(noAssertion.status).toBe(400);
    // an issue challenge does not renew
    const issueCh = await options(owner.cookie);
    const wrongPurpose = await t.req('POST', `/api/devices/watch-keys/${r.body.key.id}/renew`, {
      cookie: owner.cookie,
      body: { challengeId: issueCh.challengeId, credential: credentialOf(auth, issueCh.options.challenge) },
    });
    expect(wrongPurpose.status).toBe(400);
    const ok = await renew(auth, r.body.key.id);
    expect(ok.status).toBe(200);
    expect((await next(r.body.secret)).status).toBe(200);
    const ev = await q(`SELECT payload FROM events WHERE type='WatchKeyRenewed' AND payload->>'keyId'=$1`, [
      r.body.key.id,
    ]);
    expect(ev).toHaveLength(1);
  });

  it('never renews a removed key', async () => {
    const { auth } = await signInPasskey();
    const r = await issue(auth);
    await t.req('DELETE', `/api/devices/watch-keys/${r.body.key.id}`, { cookie: owner.cookie });
    const o = await t.req('POST', '/api/devices/watch-keys/options', {
      cookie: owner.cookie,
      body: { purpose: 'renew', keyId: r.body.key.id },
    });
    expect(o.status).toBe(404);
  });
});

describe('key separation (test 11)', () => {
  it('a watch key is no API key, and only a watch key opens the watch routes', async () => {
    const { auth } = await signInPasskey();
    const r = await issue(auth);
    const api = await t.req('GET', '/api/v1/projects', {
      headers: { authorization: `Bearer ${r.body.secret}` },
    });
    expect(api.status).toBe(401);

    const cookieOnly = await t.req('GET', '/api/watch/v1/next', { cookie: owner.cookie });
    expect(cookieOnly.status).toBe(401);
    expect(cookieOnly.body.error.code).toBe('unknown_key');

    const apiKey = await t.req('GET', '/api/watch/v1/next', {
      headers: { authorization: 'Bearer aom_live_0123456789abcdef0123456789abcdef' },
    });
    expect(apiKey.status).toBe(401);
    expect(apiKey.body.error.code).toBe('unknown_key');

    const unknown = await next(`${WATCH_KEY_PREFIX}not-a-real-key`);
    expect(unknown.status).toBe(401);
  });

  it('blocks an address after five refused keys', async () => {
    for (let i = 0; i < 5; i += 1) expect((await next(`${WATCH_KEY_PREFIX}guess${i}`)).status).toBe(401);
    const blocked = await next(`${WATCH_KEY_PREFIX}guess-again`);
    expect(blocked.status).toBe(429);
    t.clock.setOffset(16 * 60_000);
    expect((await next(`${WATCH_KEY_PREFIX}guess-later`)).status).toBe(401);
  });
});

describe('revocation hooks (test 14)', () => {
  it('a password change (revokeUserPasskeys) ends the key', async () => {
    const { auth } = await signInPasskey();
    const r = await issue(auth);
    await revokeUserPasskeys(t.app.ctx.pool, owner.id);
    expect((await keyRow(r.body.key.id)).revoked_reason).toBe('account_locked');
    expect((await next(r.body.secret)).status).toBe(401);
  });

  it('removing the sign-in passkey that issued it ends the key; another passkey does not', async () => {
    const { auth, id } = await signInPasskey();
    const other = await signInPasskey();
    const r = await issue(auth);
    await revokeDevicePasskey(t.app.ctx.pool, owner.id, other.id, new Date());
    expect((await keyRow(r.body.key.id)).revoked_at).toBeNull();
    await revokeDevicePasskey(t.app.ctx.pool, owner.id, id, new Date());
    expect((await keyRow(r.body.key.id)).revoked_reason).toBe('passkey_removed');
  });

  it('removing the approval passkey that issued it ends only keys issued with that kind', async () => {
    const { auth, id } = await signInPasskey();
    const r = await issue(auth);
    // an approval passkey with the same id never matches a sign-in issued key
    await revokeWatchKeysOf(
      t.app.ctx.pool,
      owner.id,
      { passkeyId: id, passkeyKind: 'approval' },
      'passkey_removed',
    );
    expect((await keyRow(r.body.key.id)).revoked_at).toBeNull();
    await q(`UPDATE device_keys SET issued_with_passkey_kind='approval' WHERE id=$1`, [r.body.key.id]);
    await revokeWatchKeysOf(
      t.app.ctx.pool,
      owner.id,
      { passkeyId: id, passkeyKind: 'approval' },
      'passkey_removed',
    );
    expect((await keyRow(r.body.key.id)).revoked_reason).toBe('passkey_removed');
  });

  it('offboarding from the organization ends the key of that organization only', async () => {
    const { auth } = await signInPasskey();
    const r = await issue(auth);
    await revokeWatchKeysOf(t.app.ctx.pool, owner.id, { orgId: randomUUID() }, 'offboarded');
    expect((await keyRow(r.body.key.id)).revoked_at).toBeNull();
    await revokeWatchKeysOf(
      t.app.ctx.pool,
      owner.id,
      { orgId: (await keyRow(r.body.key.id)).org_id },
      'offboarded',
    );
    expect((await keyRow(r.body.key.id)).revoked_reason).toBe('offboarded');
  });

  it('the new tables cascade from no projection table (14b)', async () => {
    expect(await unsavedCascadeTargets(t.app.ctx.pool)).toEqual([]);
  });
});
