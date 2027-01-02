import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TOTP_STEP_SECONDS, totpStep } from '../src/auth/totp.ts';
import { createTestApp, PASSWORD, type TestApp, uniqueEmail } from './helpers/app.ts';
import { closeAdminPool } from './helpers/db.ts';

let t: TestApp;
const STEP_MS = TOTP_STEP_SECONDS * 1000;

beforeAll(async () => {
  t = await createTestApp();
});
afterAll(async () => {
  await t.close();
  await closeAdminPool();
});

/** Moves the test clock just past the next 30 s boundary. */
const crossBoundary = () => t.clock.advance(STEP_MS - (t.clock.now().getTime() % STEP_MS) + 1);

async function twoFactorUser() {
  const email = uniqueEmail('lh');
  const id = await t.createUser(email);
  await t.enableTwoFactor(id);
  return { id, email };
}

/** Password step, a code from the helper, a boundary crossed, then the second step. */
async function loginAcrossBoundary(u: { id: string; email: string }) {
  const r = await t.req('POST', '/api/auth/login', { body: { email: u.email, password: PASSWORD } });
  expect(r.body.twoFactorRequired).toBe(true);
  const code = await t.totpCode(u.id);
  const before = totpStep(t.clock.now());
  crossBoundary();
  expect(totpStep(t.clock.now())).toBeGreaterThan(before);
  return t.req('POST', '/api/auth/login/2fa', { body: { challenge: r.body.challenge, code } });
}

describe('login helper two-factor codes', () => {
  it('a boundary between making and checking the code does not fail the sign-in', async () => {
    const u = await twoFactorUser();
    expect((await loginAcrossBoundary(u)).status).toBe(200);
    // the same user again: the next-step branch
    expect((await loginAcrossBoundary(u)).status).toBe(200);
  });

  it('signs the same user in three times directly after each other, and a fourth', async () => {
    const u = await twoFactorUser();
    for (let i = 0; i < 4; i++) {
      const cookie = await t.login(u.email);
      expect((await t.req('GET', '/api/auth/me', { cookie })).status).toBe(200);
    }
  });
});
