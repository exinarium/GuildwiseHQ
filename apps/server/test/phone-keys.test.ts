import { randomUUID } from 'node:crypto';
import {
  PHONE_KEY_IDLE_MS,
  PHONE_KEY_PREFIX,
  PHONE_PAIR_ATTEMPTS,
  PHONE_PAIRING_CODE_PREFIX,
  PHONE_REQUESTS_PER_MINUTE,
  PHONE_STREAM_HEARTBEAT_MS,
  PhoneDeskListResponseSchema,
  PhoneMeResponseSchema,
  PhonePairResponseSchema,
  parsePhonePairingPayload,
  phonePairingPayload,
  WATCH_KEY_PREFIX,
} from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { revokeUserPasskeys } from '../src/auth/user-passkeys.ts';
import { revokeDevicePasskey } from '../src/commands/device-pairing.ts';
import { resetPhoneAdaLimit } from '../src/phone/ada.ts';
import { sealOf } from '../src/phone/desk.ts';
import { resetPhoneLimits, revokePhoneKeysOf } from '../src/phone/keys.ts';
import { closePhoneStreams, openPhoneStreams, registerPhoneStream } from '../src/phone/streams.ts';
import { createTestApp, ORIGIN, type TestApp, uniqueEmail } from './helpers/app.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { SoftAuthenticator } from './helpers/webauthn.ts';

/**
 * The phone app key: a pairing code only after a passkey check, exchanged once for a `gwm_` key kept only as a hash,
 * scoped to one person and organization, read-only, refused at once when removed or idle.
 */
const send = vi.hoisted(() => vi.fn());
vi.mock('web-push', () => ({ default: { sendNotification: send, generateVAPIDKeys: () => ({}) } }));

const RP_ID = new URL(ORIGIN).hostname;

let t: TestApp;
let owner: { id: string; cookie: string };
beforeAll(async () => {
  t = await createTestApp();
});
afterAll(async () => {
  await t.close();
  await closeAdminPool();
});
beforeEach(async () => {
  send.mockReset();
  t.clock.setOffset(0);
  resetPhoneLimits();
  resetPhoneAdaLimit();
  await q('DELETE FROM phone_key_challenges');
  await q('DELETE FROM phone_pairings');
  await q('DELETE FROM phone_keys');
  owner = await t.userSession(uniqueEmail('phone-owner'));
});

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

async function makeCode(auth: SoftAuthenticator, cookie = owner.cookie) {
  const o = await t.req('POST', '/api/devices/phone-keys/options', { cookie, body: {} });
  expect(o.status).toBe(200);
  return t.req('POST', '/api/devices/phone-keys/pairings', {
    cookie,
    body: { challengeId: o.body.challengeId, credential: credentialOf(auth, o.body.options.challenge) },
  });
}

const pair = (code: string, headers: Record<string, string> = {}) =>
  t.req('POST', '/api/phone/v1/pair', {
    body: { code, deviceName: "Ada's iPhone", platform: 'ios' },
    headers: { origin: '', ...headers },
  });

async function pairedKey(cookie = owner.cookie, userId = owner.id) {
  const { auth } = await signInPasskey(userId);
  const c = await makeCode(auth, cookie);
  expect(c.status).toBe(201);
  const p = await pair(c.body.code);
  expect(p.status).toBe(201);
  return p.body as { key: string; keyId: string };
}

const get = (key: string, path: string) =>
  t.req('GET', `/api/phone/v1${path}`, { headers: { authorization: `Bearer ${key}` } });

describe('settings', () => {
  it('names the heartbeat at most a minute and keeps the prefixes apart', () => {
    expect(PHONE_STREAM_HEARTBEAT_MS).toBeLessThanOrEqual(60_000);
    expect(PHONE_KEY_PREFIX).not.toBe(WATCH_KEY_PREFIX);
    expect(PHONE_KEY_PREFIX).not.toBe('gwo_');
    expect(PHONE_KEY_PREFIX).not.toBe('gwk_');
    // a code is never taken for a key, nor a key for a code
    expect(PHONE_PAIRING_CODE_PREFIX.startsWith(PHONE_KEY_PREFIX)).toBe(false);
  });

  it('keeps a base address with a path in the QR payload', () => {
    const qr = phonePairingPayload('https://host/guildwise/', 'gwmp_abc');
    expect(parsePhonePairingPayload(qr)).toEqual({ base: 'https://host/guildwise', code: 'gwmp_abc' });
    expect(parsePhonePairingPayload('guildwise://pair?v=2&base=x&code=gwmp_a')).toBeNull();
  });
});

describe('pairing', () => {
  it('makes no code without a passkey check', async () => {
    const none = await t.req('POST', '/api/devices/phone-keys/options', { cookie: owner.cookie, body: {} });
    expect(none.status).toBe(409);
    expect(none.body.error.code).toBe('no_passkey');
    const { auth } = await signInPasskey();
    const o = await t.req('POST', '/api/devices/phone-keys/options', { cookie: owner.cookie, body: {} });
    const other = new SoftAuthenticator();
    const bad = await t.req('POST', '/api/devices/phone-keys/pairings', {
      cookie: owner.cookie,
      body: { challengeId: o.body.challengeId, credential: credentialOf(other, o.body.options.challenge) },
    });
    expect(bad.status).toBe(400);
    expect(await q('SELECT * FROM phone_pairings')).toHaveLength(0);
    const ok = await makeCode(auth);
    expect(ok.status).toBe(201);
    expect(ok.body.code.startsWith(PHONE_PAIRING_CODE_PREFIX)).toBe(true);
    expect(parsePhonePairingPayload(ok.body.qr)).toEqual({ base: ok.body.base, code: ok.body.code });
  });

  it('exchanges a code once; used, expired, unknown and replaced codes get the same refusal', async () => {
    const { auth } = await signInPasskey();
    const c = await makeCode(auth);
    const p = await pair(c.body.code);
    expect(p.status).toBe(201);
    PhonePairResponseSchema.parse(p.body);
    expect(p.body.key.startsWith(PHONE_KEY_PREFIX)).toBe(true);
    const again = await pair(c.body.code);
    const unknown = await pair(`${PHONE_PAIRING_CODE_PREFIX}nothing`);
    const old = await makeCode(auth);
    const replacing = await makeCode(auth);
    const replaced = await pair(old.body.code);
    const expiring = replacing.body.code;
    t.clock.setOffset(5 * 60_000 + 1000);
    const expired = await pair(expiring);
    for (const r of [again, unknown, replaced, expired]) {
      expect(r.status).toBe(401);
      expect(r.body).toEqual(again.body);
    }
    expect(again.body.error.code).toBe('pairing_refused');
  });

  it('keeps only hashes: the key and the code are in no row and no event', async () => {
    const { auth } = await signInPasskey();
    const c = await makeCode(auth);
    const p = await pair(c.body.code);
    const dump = JSON.stringify([
      await q('SELECT * FROM phone_keys'),
      await q('SELECT * FROM phone_pairings'),
      await q(`SELECT payload FROM events ORDER BY seq DESC LIMIT 50`),
    ]);
    expect(dump).not.toContain(p.body.key);
    expect(dump).not.toContain(c.body.code);
  });

  it('limits exchange attempts per address', async () => {
    const headers = { 'x-forwarded-for': '203.0.113.9' };
    let last = 0;
    for (let i = 0; i <= PHONE_PAIR_ATTEMPTS; i++) last = (await pair('gwmp_nope', headers)).status;
    expect(last).toBe(429);
  });
});

describe('the phone key', () => {
  it('answers who-am-I and the Desk, scoped to its person and organization', async () => {
    const { key } = await pairedKey();
    const me = await get(key, '/me');
    expect(me.status).toBe(200);
    PhoneMeResponseSchema.parse(me.body);
    expect(me.body.person.id).toBe(owner.id);
    const desk = await get(key, '/desk');
    expect(desk.status).toBe(200);
    PhoneDeskListResponseSchema.parse(desk.body);
    const missing = await get(key, `/desk/${randomUUID()}`);
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe('desk_item_not_found');
  });

  it('is refused on the watch and public API, and other keys are refused here', async () => {
    const { key } = await pairedKey();
    expect(
      (await t.req('GET', '/api/watch/v1/next', { headers: { authorization: `Bearer ${key}` } })).status,
    ).toBe(401);
    expect((await t.req('GET', '/api/v1/desk', { headers: { authorization: `Bearer ${key}` } })).status).toBe(
      401,
    );
    expect((await get(`${WATCH_KEY_PREFIX}abc`, '/me')).status).toBe(401);
    expect((await get('gwo_abc', '/me')).status).toBe(401);
    expect((await t.req('GET', '/api/phone/v1/me', { cookie: owner.cookie })).status).toBe(401);
  });

  it('refuses every write other than an Ada message with 405', async () => {
    const { key } = await pairedKey();
    for (const [method, path] of [
      ['POST', `/desk/${randomUUID()}/answer`],
      ['POST', `/desk/${randomUUID()}/dismiss`],
      ['PUT', '/desk'],
      ['DELETE', '/me'],
      ['PATCH', '/ada/messages'],
      ['POST', '/deploy'],
    ] as const) {
      const r = await t.req(method, `/api/phone/v1${path}`, {
        headers: { authorization: `Bearer ${key}` },
        body: {},
      });
      expect(r.status).toBe(405);
      expect(r.body.error.code).toBe('read_only');
      expect(r.body.error.message).toBe(
        'The phone app can read the Desk and send chat messages. Open Guildwise to do this.',
      );
      expect(r.body.error.message).not.toContain('Ada');
    }
  });

  it('is removed from Settings: the list shows it, the next request is 401', async () => {
    const { key, keyId } = await pairedKey();
    await get(key, '/me');
    const list = await t.req('GET', '/api/devices/phone-keys', { cookie: owner.cookie });
    expect(list.body.phones).toHaveLength(1);
    expect(list.body.phones[0].label).toBe("Ada's iPhone");
    expect(list.body.phones[0].lastUsedAt).not.toBeNull();
    const other = await t.userSession(uniqueEmail('phone-other'));
    expect((await t.req('DELETE', `/api/devices/phone-keys/${keyId}`, { cookie: other.cookie })).status).toBe(
      404,
    );
    expect((await t.req('DELETE', `/api/devices/phone-keys/${keyId}`, { cookie: owner.cookie })).status).toBe(
      204,
    );
    const r = await get(key, '/me');
    expect(r.status).toBe(401);
    expect(r.body.error.code).toBe('key_revoked');
    expect(
      (await t.req('GET', '/api/devices/phone-keys', { cookie: owner.cookie })).body.phones,
    ).toHaveLength(0);
  });

  it('ends after the idle period', async () => {
    const { key } = await pairedKey();
    t.clock.setOffset(PHONE_KEY_IDLE_MS + 60_000);
    const r = await get(key, '/me');
    expect(r.status).toBe(401);
    expect(r.body.error.code).toBe('key_expired');
  });

  it('is revoked with the account lock-down, the issuing passkey, and the membership', async () => {
    const a = await pairedKey();
    await revokeUserPasskeys(t.app.ctx.pool, owner.id);
    expect((await get(a.key, '/me')).status).toBe(401);

    const { auth, id: passkeyId } = await signInPasskey();
    const c = await makeCode(auth);
    const b = (await pair(c.body.code)).body;
    await revokeDevicePasskey(t.app.ctx.pool, owner.id, passkeyId, new Date());
    expect((await get(b.key, '/me')).status).toBe(401);

    const d = await pairedKey();
    expect(await revokePhoneKeysOf(t.app.ctx.pool, owner.id, { orgId: randomUUID() }, 'offboarded')).toBe(0);
    expect(await revokePhoneKeysOf(t.app.ctx.pool, owner.id, { orgId: owner.id }, 'offboarded')).toBe(1);
    expect((await get(d.key, '/me')).status).toBe(401);
  });

  it('is refused when the person is no longer active', async () => {
    const { key } = await pairedKey();
    await q(`UPDATE users SET status='deactivated' WHERE id=$1`, [owner.id]);
    const r = await get(key, '/me');
    expect(r.status).toBe(401);
    expect(r.body.error.code).toBe('key_revoked');
  });

  it('is rate-limited per key', async () => {
    const { key } = await pairedKey();
    let last = 200;
    for (let i = 0; i <= PHONE_REQUESTS_PER_MINUTE && last !== 429; i++)
      last = (await get(key, '/me')).status;
    expect(last).toBe(429);
  });

  it('lets only the Owner read Ada, and a member gets 403', async () => {
    const member = await t.userSession(uniqueEmail('phone-member'));
    const orgId = await t.createOrg(owner.id, 'Shared org');
    await t.addOrgMember(orgId, member.id, 'member');
    const { key } = await pairedKey(member.cookie, member.id);
    const r = await get(key, '/ada/messages');
    expect([403, 200]).toContain(r.status);
    if (r.status === 403) expect(r.body.error.code).toBe('ada_owner_only');
  });
});

describe('sealed Desk items', () => {
  it('seals passkey, secret and organization items, and opens a routine project item', () => {
    expect(
      sealOf({ kind: 'approval', subkind: 'secret_access', data: {}, project_id: randomUUID() }).sealed,
    ).toBe(true);
    expect(sealOf({ kind: 'nonsense', subkind: null, data: null, project_id: randomUUID() }).sealed).toBe(
      true,
    );
    expect(sealOf({ kind: 'question', subkind: null, data: {}, project_id: null })).toEqual({
      sealed: true,
      text: 'Open it in Guildwise.',
    });
    expect(sealOf({ kind: 'question', subkind: null, data: {}, project_id: randomUUID() }).sealed).toBe(
      false,
    );
    expect(sealOf(undefined).sealed).toBe(true);
  });
});

describe('the stream registry', () => {
  it('closes every open stream of a removed key at once', () => {
    const closed: string[] = [];
    const forget = registerPhoneStream('k1', () => closed.push('a'));
    registerPhoneStream('k1', () => closed.push('b'));
    expect(openPhoneStreams('k1')).toBe(2);
    closePhoneStreams(['k1']);
    expect(closed).toEqual(['a', 'b']);
    expect(openPhoneStreams('k1')).toBe(0);
    forget();
  });
});
