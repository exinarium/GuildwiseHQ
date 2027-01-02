import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { signValue } from '../src/auth/secrets.ts';
import { REPLY_ADDRESS_PURPOSE } from '../src/commands/org-reply-address.ts';
import { createMailer } from '../src/mail/mailer.ts';
import { q } from './helpers/db.ts';
import { captureTransport } from './helpers/mail-transport.ts';
import { addMember } from './helpers/members.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

/**
 * The organization's reply address for Send a message steps: set by Owner and Admins, counted only after the link
 * mailed to it was opened, refused for a wrong, expired or replaced link, and removable.
 */
let w: World;
let orgId: string;
let transport: ReturnType<typeof captureTransport>;
const ctx = () => w.t.app.ctx;
const api = (method: string, url: string, body?: unknown) =>
  w.t.req(method, url, { cookie: w.owner.cookie, ...(body !== undefined ? { body } : {}) });
const confirm = (token: string) => w.t.req('POST', '/api/public/reply-address/confirm', { body: { token } });
const tokenOf = (raw: string) => {
  const m = /confirm-reply-address\?token=([^\s]+)/.exec(raw.replace(/=\r?\n/g, '').replace(/=3D/g, '='));
  return decodeURIComponent(m?.[1] ?? '');
};
const orgRow = async () =>
  (
    (await q(
      'SELECT reply_address, reply_address_verified_at, reply_address_pending FROM organizations WHERE id=$1',
      [orgId],
    )) as any[]
  )[0];

beforeAll(async () => {
  w = await createWorld({
    env: { AOM_SMTP_URL: 'smtp://127.0.0.1:2525', AOM_MAIL_FROM: 'Server <noreply@example.test>' },
  });
  orgId = (await q('SELECT id FROM organizations WHERE owner_user_id=$1', [w.owner.id]))[0]?.id as string;
});
afterAll(async () => {
  await w?.t.close();
});
beforeEach(async () => {
  transport = captureTransport();
  ctx().mailer = createMailer('smtp://127.0.0.1:2525', ctx().config.mailFrom, { transport });
  ctx().config.journeyMail.ready = true;
  await api('DELETE', '/api/org/reply-address');
});

describe('reply address', () => {
  it('is pending until the mailed link is opened, then confirmed; opening it twice is fine', async () => {
    const s = await ok<any>(api('PUT', '/api/org/reply-address', { address: ' hiring@firm.example ' }));
    expect(s).toEqual({ address: null, verified: false, pending: 'hiring@firm.example' });
    expect(transport.sent).toHaveLength(1);
    expect(transport.sent[0]!.raw).toMatch(/^To: hiring@firm\.example$/m);
    const token = tokenOf(transport.sent[0]!.raw);
    expect(token.length).toBeGreaterThan(20);
    await ok(confirm(token));
    expect(await ok<any>(api('GET', '/api/org/reply-address'))).toEqual({
      address: 'hiring@firm.example',
      verified: true,
      pending: null,
    });
    await ok(confirm(token));
  });

  it('refuses a changed, expired, foreign-purpose or replaced link with the same answer', async () => {
    await ok(api('PUT', '/api/org/reply-address', { address: 'first@firm.example' }));
    const first = tokenOf(transport.sent[0]!.raw);
    const tampered = `${first.slice(0, -2)}xx`;
    const expired = await signValue(
      ctx(),
      REPLY_ADDRESS_PURPOSE,
      `${orgId}.${first.split('.')[1]}.${Date.now() - 1000}`,
    );
    const otherPurpose = await signValue(ctx(), 'something-else', first.slice(0, first.lastIndexOf('.')));
    // a new request replaces the pending address: the first link no longer counts
    await ok(api('PUT', '/api/org/reply-address', { address: 'second@firm.example' }));
    const answers = await Promise.all([tampered, expired, otherPurpose, first].map((t) => confirm(t)));
    for (const a of answers) {
      expect(a.status).toBe(400);
      expect(a.body).toEqual(answers[0]!.body);
    }
    expect((await orgRow()).reply_address).toBeNull();
    await ok(confirm(tokenOf(transport.sent[1]!.raw)));
    expect((await orgRow()).reply_address).toBe('second@firm.example');
  });

  it('refuses a value that is not one plain address, and needs outbound mail', async () => {
    for (const address of ['a@b.c, d@e.f', 'x@y.z\r\nBcc: e@f.g', 'no-at-sign'])
      expect((await api('PUT', '/api/org/reply-address', { address })).status).toBe(400);
    ctx().config.journeyMail.ready = false;
    const r = await api('PUT', '/api/org/reply-address', { address: 'hiring@firm.example' });
    expect(r.status).toBe(409);
    expect(transport.sent).toHaveLength(0);
    expect((await orgRow()).reply_address_pending).toBeNull();
  });

  it('can be removed, and only Owner and Admins may see or change it', async () => {
    await ok(api('PUT', '/api/org/reply-address', { address: 'hiring@firm.example' }));
    await ok(confirm(tokenOf(transport.sent[0]!.raw)));
    const m = await addMember(w, 'plain');
    for (const [method, body] of [['GET'], ['PUT', { address: 'evil@x.example' }], ['DELETE']] as const)
      expect(
        (
          await w.t.req(method, '/api/org/reply-address', {
            cookie: m.cookie,
            headers: { 'x-aom-org': orgId },
            ...(body ? { body } : {}),
          })
        ).status,
      ).toBe(403);
    expect((await orgRow()).reply_address).toBe('hiring@firm.example');
    expect(await ok<any>(api('DELETE', '/api/org/reply-address'))).toEqual({
      address: null,
      verified: false,
      pending: null,
    });
  });
});
