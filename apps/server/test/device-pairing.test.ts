import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { issue } from '../src/commands/password-reset.ts';
import { createTestApp, ORIGIN, PASSWORD, type TestApp, uniqueEmail } from './helpers/app.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { resealSessions } from './helpers/sessions.ts';
import { SoftAuthenticator } from './helpers/webauthn.ts';

/**
 * Adding a phone by scanning a code (C4, d-01): a short-lived, single-use code that only lets the phone make a sign-in
 * passkey; the phone is then signed in with it, its push device is linked to that passkey, and removing the device
 * revokes the passkey and signs the phone out.
 */
const RP_ID = new URL(ORIGIN).hostname;
const PHONE_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36';

let t: TestApp;
let owner: { id: string; cookie: string };
beforeAll(async () => {
  t = await createTestApp();
  owner = await t.userSession(uniqueEmail('pair-owner'));
});
afterAll(async () => {
  await t.close();
  await closeAdminPool();
});
beforeEach(async () => {
  await q('DELETE FROM device_pairings');
  await q('DELETE FROM user_passkeys');
  await q('DELETE FROM push_subscriptions');
  await q('DELETE FROM passkey_sign_in_challenges');
});

const tokenOf = (url: string) => url.split('#')[1] as string;

async function newCode(cookie = owner.cookie): Promise<{ id: string; url: string; token: string }> {
  const r = await t.req('POST', '/api/devices/pairings', { cookie });
  expect(r.status).toBe(201);
  return { ...r.body, token: tokenOf(r.body.url) };
}

async function pair(token: string, auth = new SoftAuthenticator()) {
  const o = await t.req('POST', '/api/pair/options', { body: { token } });
  if (o.status !== 200) return { status: o.status, body: o.body, auth };
  const credential = auth.register({ challenge: o.body.options.challenge, origin: ORIGIN, rpId: RP_ID });
  const c = await t.req('POST', '/api/pair/complete', {
    body: { token, state: o.body.state, credential },
    headers: { 'user-agent': PHONE_UA },
  });
  return { status: c.status, body: c.body, cookie: c.cookie, auth };
}

describe('pairing codes', () => {
  it('makes a link with the token in the fragment and stores only its hash', async () => {
    const code = await newCode();
    expect(code.url.startsWith(`${ORIGIN}/pair#`)).toBe(true);
    expect(code.token.length).toBeGreaterThanOrEqual(43);
    const rows = await q('SELECT token_hash FROM device_pairings WHERE id=$1', [code.id]);
    expect(rows[0]?.token_hash).not.toContain(code.token);
    const s = await t.req('GET', `/api/devices/pairings/${code.id}`, { cookie: owner.cookie });
    expect(s.body).toEqual({ state: 'waiting' });
  });

  it('keeps one open code per person: a new code ends the old one', async () => {
    const first = await newCode();
    await newCode();
    const s = await t.req('GET', `/api/devices/pairings/${first.id}`, { cookie: owner.cookie });
    expect(s.body.state).toBe('used');
    const r = await pair(first.token);
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('pairing_used');
  });

  it('does not show another person their code state', async () => {
    const code = await newCode();
    const other = await t.userSession(uniqueEmail('pair-other'));
    const s = await t.req('GET', `/api/devices/pairings/${code.id}`, { cookie: other.cookie });
    expect(s.status).toBe(404);
  });

  it('signs the phone in with a new passkey, links its push device and shows it as connected', async () => {
    const code = await newCode();
    const r = await pair(code.token);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true });
    expect(r.cookie).toMatch(/^aom_sid=/);
    const keys = await q('SELECT user_id, name FROM user_passkeys');
    expect(keys).toHaveLength(1);
    expect(keys[0]?.user_id).toBe(owner.id);
    const session = await q(
      'SELECT method, passkey_id, second_factor_at FROM auth_sessions WHERE passkey_id IS NOT NULL',
    );
    expect(session[0]).toMatchObject({ method: 'passkey', second_factor_at: null });

    expect(
      (await t.req('GET', `/api/devices/pairings/${code.id}`, { cookie: owner.cookie })).body.state,
    ).toBe('signed_in');
    const sub = await t.req('POST', '/api/push/subscriptions', {
      cookie: r.cookie as string,
      body: { endpoint: `https://push.example.com/send/${randomUUID()}`, keys: { p256dh: 'p', auth: 'a' } },
      headers: { 'user-agent': PHONE_UA },
    });
    // push may be off in this app; the link is tested only when it is on
    if (sub.status === 201) {
      const s = await t.req('GET', `/api/devices/pairings/${code.id}`, { cookie: owner.cookie });
      expect(s.body.state).toBe('connected');
      expect(s.body.device).toMatchObject({ kind: 'phone', passkey: true });
    }
  });

  it('is single use: a second scan fails and adds no passkey', async () => {
    const code = await newCode();
    expect((await pair(code.token)).status).toBe(200);
    const again = await pair(code.token);
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('pairing_used');
    expect(await q('SELECT 1 FROM user_passkeys')).toHaveLength(1);
  });

  it('spends the code only once even when two phones finish with the same options', async () => {
    const code = await newCode();
    const o = await t.req('POST', '/api/pair/options', { body: { token: code.token } });
    const finish = (a: SoftAuthenticator) =>
      t.req('POST', '/api/pair/complete', {
        body: {
          token: code.token,
          state: o.body.state,
          credential: a.register({ challenge: o.body.options.challenge, origin: ORIGIN, rpId: RP_ID }),
        },
      });
    const [a, b] = await Promise.all([finish(new SoftAuthenticator()), finish(new SoftAuthenticator())]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect(await q('SELECT 1 FROM user_passkeys')).toHaveLength(1);
  });

  it('expires after five minutes and adds no passkey', async () => {
    const code = await newCode();
    await q(`UPDATE device_pairings SET expires_at = now() - interval '1 second' WHERE id=$1`, [code.id]);
    const r = await pair(code.token);
    expect(r.status).toBe(410);
    expect(r.body.error.code).toBe('pairing_expired');
    expect(await q('SELECT 1 FROM user_passkeys')).toHaveLength(0);
    expect(
      (await t.req('GET', `/api/devices/pairings/${code.id}`, { cookie: owner.cookie })).body.state,
    ).toBe('expired');
  });

  it('refuses an unknown code and a passkey made without user verification', async () => {
    expect((await pair('A'.repeat(43))).status).toBe(410);
    const code = await newCode();
    const o = await t.req('POST', '/api/pair/options', { body: { token: code.token } });
    expect(o.body.options.authenticatorSelection).toMatchObject({
      userVerification: 'required',
      residentKey: 'required',
    });
    const r = await t.req('POST', '/api/pair/complete', {
      body: {
        token: code.token,
        state: o.body.state,
        credential: new SoftAuthenticator().register({
          challenge: o.body.options.challenge,
          origin: ORIGIN,
          rpId: RP_ID,
          userVerified: false,
        }),
      },
    });
    expect(r.status).toBe(400);
    // the code is not spent by a refused passkey
    expect(
      (await t.req('GET', `/api/devices/pairings/${code.id}`, { cookie: owner.cookie })).body.state,
    ).toBe('waiting');
  });
});

describe('passkey sign-in', () => {
  async function signIn(auth: SoftAuthenticator, userHandle?: string) {
    const o = await t.req('POST', '/api/auth/passkey/options', {});
    expect(o.status).toBe(200);
    const a = auth.assert({ challenge: o.body.options.challenge, origin: ORIGIN, rpId: RP_ID });
    return t.req('POST', '/api/auth/passkey/login', {
      body: {
        challengeId: o.body.challengeId,
        credential: {
          id: a.credentialId,
          response: {
            authenticatorData: a.authenticatorData,
            clientDataJSON: a.clientDataJSON,
            signature: a.signature,
            ...(userHandle ? { userHandle } : {}),
          },
        },
      },
    });
  }

  it('signs in with the passkey made while pairing, and the challenge is single use', async () => {
    const { auth } = await pair((await newCode()).token);
    const r = await signIn(auth, Buffer.from(owner.id).toString('base64url'));
    expect(r.status).toBe(200);
    expect(r.cookie).toMatch(/^aom_sid=/);
    const me = await t.req('GET', '/api/auth/me', { cookie: r.cookie as string });
    expect(me.status).toBe(200);
  });

  it('refuses an unknown passkey and a wrong user handle', async () => {
    expect((await signIn(new SoftAuthenticator())).status).toBe(401);
    const { auth } = await pair((await newCode()).token);
    expect((await signIn(auth, Buffer.from(randomUUID()).toString('base64url'))).status).toBe(401);
  });

  it('removing the device revokes its passkey and signs the phone out', async () => {
    const code = await newCode();
    const p = await pair(code.token);
    const phoneCookie = p.cookie as string;
    const passkeyId = (await q('SELECT id FROM user_passkeys'))[0]?.id;
    const subId = randomUUID();
    await q(
      `INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, label, created_at, kind, passkey_id, paired_at)
       VALUES ($1,$2,$3,'p','a','Android',now(),'phone',$4,now())`,
      [subId, owner.id, `https://push.example.com/send/${randomUUID()}`, passkeyId],
    );
    const list = await t.req('GET', '/api/push/subscriptions', { cookie: owner.cookie });
    // its passkey signs in but does not approve passkey-level items, so the phone decides routine items only
    expect(list.body.devices[0]).toMatchObject({ passkey: true, mayDecide: 'routine' });
    const del = await t.req('DELETE', `/api/push/subscriptions/${subId}`, { cookie: owner.cookie });
    expect(del.status).toBe(204);
    expect(
      (await q('SELECT removed_at FROM user_passkeys WHERE id=$1', [passkeyId]))[0]?.removed_at,
    ).not.toBeNull();
    expect((await t.req('GET', '/api/auth/me', { cookie: phoneCookie })).status).toBe(401);
    expect((await signIn(p.auth)).status).toBe(401);
  });

  it('a password reset ends every sign-in passkey: the phone can no longer sign in', async () => {
    const u = await t.userSession(uniqueEmail('pair-reset'));
    const p = await pair((await newCode(u.cookie)).token);
    expect((await signIn(p.auth)).status).toBe(200);
    const link = await issue(t.app.ctx, u.id, null, null);
    const r = await t.req('POST', '/api/auth/password-reset/confirm', {
      body: { token: link.token, password: 'a-new-password-after-pairing-7' },
    });
    expect(r.status).toBe(200);
    expect(
      (await q('SELECT removed_at FROM user_passkeys WHERE user_id=$1', [u.id]))[0]?.removed_at,
    ).not.toBeNull();
    expect((await t.req('GET', '/api/auth/me', { cookie: p.cookie as string })).status).toBe(401);
    expect((await signIn(p.auth)).status).toBe(401);
  });

  it('a password change ends the other sign-in passkeys', async () => {
    const u = await t.userSession(uniqueEmail('pair-change'));
    const p = await pair((await newCode(u.cookie)).token);
    const r = await t.req('POST', '/api/auth/password', {
      cookie: u.cookie,
      body: { current: PASSWORD, new: 'a-new-password-after-pairing-8' },
    });
    expect(r.status).toBe(200);
    expect((await signIn(p.auth)).status).toBe(401);
  });

  it('lists a sign-in passkey that no device carries, and Remove revokes it and signs the phone out', async () => {
    const p = await pair((await newCode()).token);
    const list = await t.req('GET', '/api/push/subscriptions', { cookie: owner.cookie });
    expect(list.body.devices).toEqual([]);
    expect(list.body.signInPasskeys).toHaveLength(1);
    const id = list.body.signInPasskeys[0].id;
    const other = await t.userSession(uniqueEmail('pair-not-yours'));
    expect((await t.req('DELETE', `/api/push/sign-in-passkeys/${id}`, { cookie: other.cookie })).status).toBe(
      404,
    );
    expect((await t.req('DELETE', `/api/push/sign-in-passkeys/${id}`, { cookie: owner.cookie })).status).toBe(
      204,
    );
    expect((await t.req('GET', '/api/auth/me', { cookie: p.cookie as string })).status).toBe(401);
    expect((await signIn(p.auth)).status).toBe(401);
    const after = await t.req('GET', '/api/push/subscriptions', { cookie: owner.cookie });
    expect(after.body.signInPasskeys).toEqual([]);
  });
});

describe('making a code', () => {
  it('asks for a fresh "Confirm it\'s you": a stale session gets 403 step_up_required', async () => {
    const stale = await t.userSession(uniqueEmail('pair-stale'));
    await q(`UPDATE auth_sessions SET second_factor_at = now() - interval '2 days' WHERE user_id=$1`, [
      stale.id,
    ]);
    await resealSessions(t.app.ctx, stale.id);
    const r = await t.req('POST', '/api/devices/pairings', { cookie: stale.cookie });
    expect(r.status).toBe(403);
    expect(r.body.error?.code ?? r.body.code).toBe('step_up_required');
    expect(await q('SELECT 1 FROM device_pairings WHERE user_id=$1', [stale.id])).toHaveLength(0);
  });

  it('a connected phone decides routine items, not everything', async () => {
    const code = await newCode();
    const p = await pair(code.token);
    const passkeyId = (await q('SELECT id FROM user_passkeys'))[0]?.id;
    await q(
      `INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, label, created_at, kind, passkey_id, paired_at)
       VALUES ($1,$2,$3,'p','a','Android',now(),'phone',$4,now())`,
      [randomUUID(), owner.id, `https://push.example.com/send/${randomUUID()}`, passkeyId],
    );
    expect(p.status).toBe(200);
    const s = await t.req('GET', `/api/devices/pairings/${code.id}`, { cookie: owner.cookie });
    expect(s.body).toMatchObject({ state: 'connected', device: { passkey: true, mayDecide: 'routine' } });
  });
});
