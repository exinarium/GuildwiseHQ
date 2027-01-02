import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LOG_REDACT } from '../src/app.ts';
import { virtualizationGuideMail } from '../src/commands/desktop-link.ts';
import { createTestApp, type TestApp, uniqueEmail } from './helpers/app.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { ok } from './helpers/world.ts';

let t: TestApp;
const sent: { to: string; subject: string; text: string }[] = [];
const failMail = new Set<string>();
const runner = { name: 'Laptop', platform: 'win32', hostname: 'h', runnerVersion: '0.1.0' };
const tokenOf = (s: { downloadUrl: string }) => new URL(s.downloadUrl).searchParams.get('token') ?? '';

const report = (token: string, body: Record<string, unknown>) =>
  t.req('POST', '/desktop/progress', { headers: { authorization: `Bearer ${token}` }, body });

async function download(cookie: string) {
  const s = await ok<any>(
    t.req('POST', '/api/workstations/desktop-links', { cookie, body: { os: 'windows' } }),
    201,
  );
  return { id: s.id as string, token: tokenOf(s) };
}

beforeAll(async () => {
  t = await createTestApp();
  const ctx = t.app.ctx as { mailer: typeof t.app.ctx.mailer };
  ctx.mailer = {
    ...ctx.mailer,
    send: async (m: { to: string; subject: string; text: string }) => {
      if (failMail.has(m.to)) throw new Error('smtp down');
      sent.push({ to: m.to, subject: m.subject, text: m.text });
    },
  } as typeof ctx.mailer;
});
afterAll(async () => {
  await t.close();
  await closeAdminPool();
});

const VIRT_OFF = {
  step: 'linux-feature',
  status: 'needs_you',
  reason: 'virtualization_off',
  maker: 'Dell Inc.',
  model: 'XPS 15',
  cpuVendor: 'GenuineIntel',
};

describe('POST /desktop/progress (Windows setup in the desktop app)', () => {
  it('virtualization off: the step goes on the session the page follows, and the guide is sent once', async () => {
    const email = uniqueEmail('virt');
    const user = await t.userSession(email);
    const { id, token } = await download(user.cookie);
    const before = sent.length;
    const a = await report(token, VIRT_OFF);
    expect(a.status).toBe(200);
    expect(a.body).toEqual({ ok: true, guideSent: true });
    const b = await report(token, VIRT_OFF);
    expect(b.body).toEqual({ ok: true, guideSent: true });
    const mine = sent.slice(before).filter((m) => m.to === email);
    expect(mine).toHaveLength(1);
    expect(mine[0]?.subject).toBe('Switch on virtualization: Dell XPS 15');
    expect(mine[0]?.text).toContain('Windows starts and Guildwise setup carries on.');
    const status = await ok<any>(t.req('GET', `/api/workstations/installers/${id}`, { cookie: user.cookie }));
    const step = status.steps.find((s: { step: string }) => s.step === 'linux-feature');
    expect(step).toMatchObject({ status: 'needs_you', reason: 'virtualization_off', model: 'Dell XPS 15' });
    const row = await q('SELECT guide_sent_at FROM installer_sessions WHERE id=$1', [id]);
    expect(row[0]?.guide_sent_at).toBeTruthy();
  });

  it('an unknown model gets the generic guide', async () => {
    const email = uniqueEmail('virtgen');
    const user = await t.userSession(email);
    const { token } = await download(user.cookie);
    await report(token, { ...VIRT_OFF, maker: 'To be filled by O.E.M.', model: 'System Product Name' });
    const mail = sent.filter((m) => m.to === email).at(-1);
    expect(mail?.subject).toBe('Switch on virtualization');
  });

  it('no administrator rights and the restart send no guide; the restart is shown on the step', async () => {
    const email = uniqueEmail('noadmin');
    const user = await t.userSession(email);
    const { id, token } = await download(user.cookie);
    expect(
      (await report(token, { step: 'linux-feature', status: 'needs_you', reason: 'no_admin' })).body,
    ).toEqual({
      ok: true,
      guideSent: false,
    });
    expect((await report(token, { step: 'linux-feature', status: 'needs_you', restart: true })).body).toEqual(
      {
        ok: true,
        guideSent: false,
      },
    );
    expect(sent.filter((m) => m.to === email)).toHaveLength(0);
    const status = await ok<any>(t.req('GET', `/api/workstations/installers/${id}`, { cookie: user.cookie }));
    expect(status.steps.at(-1)).toMatchObject({ step: 'linux-feature', restart: true });
  });

  it('a guide that reached nobody is not counted as sent, and the next report tries again', async () => {
    const email = uniqueEmail('virtfail');
    const user = await t.userSession(email);
    const { id, token } = await download(user.cookie);
    failMail.add(email);
    expect((await report(token, VIRT_OFF)).body).toEqual({ ok: true, guideSent: false });
    const row = await q('SELECT guide_sent_at FROM installer_sessions WHERE id=$1', [id]);
    expect(row[0]?.guide_sent_at).toBeNull();
    failMail.delete(email);
    expect((await report(token, VIRT_OFF)).body).toEqual({ ok: true, guideSent: true });
    expect(sent.filter((m) => m.to === email)).toHaveLength(1);
    expect((await report(token, VIRT_OFF)).body).toEqual({ ok: true, guideSent: true });
    expect(sent.filter((m) => m.to === email)).toHaveLength(1);
  });

  it('takes only the Linux-feature step with needs_you or info: no pairing, summary or end from the app', async () => {
    const user = await t.userSession(uniqueEmail('reserved'));
    const { id, token } = await download(user.cookie);
    for (const body of [
      { step: 'Paired', status: 'ok' },
      { step: 'Pairing', status: 'info' },
      { step: 'summary', status: 'done', detail: 'success' },
      { step: 'installer', status: 'start' },
      { step: 'linux-feature', status: 'done' },
      { step: 'linux-feature', status: 'ok' },
    ])
      expect((await report(token, body)).status).toBe(400);
    const row = await q('SELECT steps, paired_at, finished_at, result FROM installer_sessions WHERE id=$1', [
      id,
    ]);
    expect(row[0]).toMatchObject({ paired_at: null, finished_at: null });
    expect(row[0]?.steps).toEqual([]);
  });

  it('a later info step clears the notice: setup goes on again', async () => {
    const user = await t.userSession(uniqueEmail('clear'));
    const { id, token } = await download(user.cookie);
    await report(token, { step: 'linux-feature', status: 'needs_you', restart: true });
    expect((await report(token, { step: 'linux-feature', status: 'info' })).status).toBe(200);
    const status = await ok<any>(t.req('GET', `/api/workstations/installers/${id}`, { cookie: user.cookie }));
    expect(status.steps.at(-1)).toMatchObject({ step: 'linux-feature', status: 'info' });
    expect(status.steps.at(-1).restart).toBeUndefined();
  });

  it('does not spend the token: link pairing still works afterwards', async () => {
    const user = await t.userSession(uniqueEmail('spend'));
    const { token } = await download(user.cookie);
    await report(token, { step: 'linux-feature', status: 'needs_you', reason: 'no_admin' });
    const pair = await t.req('POST', '/api/runner/pair', { body: { ...runner, linkToken: token } });
    expect(pair.status).toBe(200);
    // used now: no more reports
    expect((await report(token, { step: 'linux-feature', status: 'info' })).status).toBe(404);
  });

  it('refuses unknown, missing, malformed and expired tokens', async () => {
    expect((await report('gwpl_' + 'A'.repeat(43), { step: 'linux-feature', status: 'info' })).status).toBe(
      404,
    );
    expect((await report('nope', { step: 'linux-feature', status: 'info' })).status).toBe(404);
    expect(
      (await t.req('POST', '/desktop/progress', { body: { step: 'linux-feature', status: 'info' } })).status,
    ).toBe(404);
    const user = await t.userSession(uniqueEmail('expired'));
    const { token } = await download(user.cookie);
    t.clock.advance(31 * 60_000);
    expect((await report(token, { step: 'linux-feature', status: 'info' })).status).toBe(404);
  });

  it('the Authorization header is redacted from logs', () => {
    expect(LOG_REDACT.paths).toContain('req.headers.authorization');
  });

  it('the guide e-mail has the 4 steps and the help link', () => {
    const m = virtualizationGuideMail(
      { maker: 'generic', displayName: null, steps: ['a', 'b', 'c', 'd'] },
      'https://hq.example/help/install-troubleshooting#windows-virtualization',
    );
    expect(m.text).toContain('1. a\n2. b\n3. c\n4. d');
    expect(m.text).toContain('#windows-virtualization');
  });
});
