import { randomUUID } from 'node:crypto';
import { streamId } from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { issueDeskActionToken } from '../src/push/desk-actions.ts';
import { MAX_RELEASED_PER_USER, releaseHeldPushes } from '../src/push/notifier.ts';
import { kindOf } from '../src/push/sender.ts';
import { createTestApp, type TestApp, uniqueEmail } from './helpers/app.ts';
import { closeAdminPool, q } from './helpers/db.ts';

const send = vi.hoisted(() => vi.fn());
vi.mock('web-push', () => ({ default: { sendNotification: send, generateVAPIDKeys: () => ({}) } }));

/**
 * Phones and watches (C4): the device list says what each device may decide, the wrist policy decides the buttons of a
 * notification and is re-checked when an answer arrives, quiet hours hold routine decisions until they end, and a test
 * notification goes to one device or all with the buttons the policy allows.
 */
const VAPID = {
  AOM_VAPID_PUBLIC_KEY: 'BPublicKeyForTests',
  AOM_VAPID_PRIVATE_KEY: 'privateKeyForTests',
  AOM_VAPID_SUBJECT: 'mailto:ops@example.com',
  AOM_PUSH_OFFLINE_GRACE_SECONDS: '0',
};
const ANDROID_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36';

let t: TestApp;
let owner: { id: string; cookie: string };
beforeAll(async () => {
  t = await createTestApp({ env: VAPID });
  owner = await t.userSession(uniqueEmail('owner'));
});
afterAll(async () => {
  await t.close();
  await closeAdminPool();
});
beforeEach(async () => {
  send.mockReset();
  send.mockResolvedValue({ statusCode: 201 });
  await q('DELETE FROM push_subscriptions');
  await q('DELETE FROM push_deliveries');
  await q('DELETE FROM push_prefs');
  await q('DELETE FROM push_answer_settings');
  await q('DELETE FROM push_held');
  await q('DELETE FROM desk_action_tokens');
  await q(`UPDATE users SET timezone='UTC' WHERE id=$1`, [owner.id]);
});

const ctx = () => t.app.ctx;
const payloads = () => send.mock.calls.map((c) => JSON.parse(c[1] as string));

async function subscribe(ua?: string, label?: string): Promise<string> {
  const r = await t.req('POST', '/api/push/subscriptions', {
    cookie: owner.cookie,
    body: {
      endpoint: `https://push.example.com/send/${randomUUID()}`,
      keys: { p256dh: 'p256dh-key', auth: 'auth-secret' },
      ...(label ? { label } : {}),
    },
    ...(ua ? { headers: { 'user-agent': ua } } : {}),
  });
  expect(r.status).toBe(201);
  return r.body.id as string;
}

async function approval(subkind = 'taste_rule') {
  const deskItemId = randomUUID();
  await ctx().store.append([
    {
      streamId: streamId.desk(deskItemId),
      event: {
        type: 'DeskItemCreated',
        payload: { deskItemId, kind: 'approval', subkind, title: 'Keep the rule?', body: 'Details' },
      } as never,
      actor: { kind: 'system', id: null } as never,
      scope: { orgId: owner.id, projectId: null, audience: 'org' },
    },
  ]);
  await ctx().services.push?.flush();
  return deskItemId;
}

const setPolicy = (enabled: boolean) =>
  t.req('PUT', '/api/push/answer-setting', { cookie: owner.cookie, body: { enabled } });
const quiet = (start: string, end: string) =>
  t.req('PUT', '/api/push/preferences', {
    cookie: owner.cookie,
    body: { quietHours: { enabled: true, start, end }, allOrgs: true },
  });
/** Moves the test clock forward to the next `hh:mm` UTC (within a day). */
const at = (hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number) as [number, number];
  const now = t.clock.now();
  let target = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), h, m);
  if (target <= now.getTime()) target += 24 * 3600_000;
  t.clock.advance(target - now.getTime());
};

describe('the device list', () => {
  it('tells phones from computers and says what each may decide by the wrist policy', async () => {
    expect(kindOf(ANDROID_UA)).toBe('phone');
    expect(kindOf('Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)')).toBe('tablet');
    expect(kindOf('Mozilla/5.0 (X11; Linux x86_64) Chrome/120')).toBe('computer');
    await subscribe(ANDROID_UA);
    await subscribe('Mozilla/5.0 (X11; Linux x86_64) Chrome/120');
    let r = await t.req('GET', '/api/push/subscriptions', { cookie: owner.cookie });
    expect(r.body.devices.map((d: any) => [d.kind, d.mayDecide, d.passkey, d.watch])).toEqual([
      ['phone', 'routine', false, null],
      ['computer', 'routine', false, null],
    ]);
    await setPolicy(false);
    r = await t.req('GET', '/api/push/subscriptions', { cookie: owner.cookie });
    expect(r.body.devices.map((d: any) => d.mayDecide)).toEqual(['nothing', 'nothing']);
  });

  it('a phone counts as a phone added; the watch flag is set on a phone only, and only on own devices', async () => {
    const computer = await subscribe('Mozilla/5.0 (X11; Linux x86_64) Chrome/120');
    expect((await t.req('GET', '/api/push/answer-setting', { cookie: owner.cookie })).body.phoneAdded).toBe(
      false,
    );
    const phone = await subscribe(ANDROID_UA);
    expect((await t.req('GET', '/api/push/answer-setting', { cookie: owner.cookie })).body.phoneAdded).toBe(
      true,
    );
    const patch = (id: string, cookie = owner.cookie) =>
      t.req('PATCH', `/api/push/subscriptions/${id}`, { cookie, body: { watch: 'wear_os' } });
    expect((await patch(phone)).status).toBe(204);
    expect((await patch(computer)).status).toBe(404);
    const other = await t.userSession(uniqueEmail('other'));
    expect((await patch(phone, other.cookie)).status).toBe(404);
    const r = await t.req('GET', '/api/push/subscriptions', { cookie: owner.cookie });
    expect(r.body.devices.find((d: any) => d.id === phone).watch).toBe('wear_os');
  });
});

describe('the buttons by the wrist policy', () => {
  it('routine: the decide buttons; nothing: only Review; a passkey-level item never gets decide buttons', async () => {
    await subscribe(ANDROID_UA);
    await approval();
    expect(
      payloads()
        .at(-1)
        .actions.map((a: any) => a.title),
    ).toEqual(['Approve', 'Reject', 'Not now']);
    await approval('devops');
    expect(
      payloads()
        .at(-1)
        .actions.map((a: any) => a.title),
    ).toEqual(['Review', 'Not now']);

    await setPolicy(false);
    const id = await approval();
    expect(payloads().at(-1).actions).toEqual([
      { action: 'review', title: 'Review', url: `/desk#desk-item-${id}`, mode: 'review' },
    ]);
    await approval('devops');
    expect(
      payloads()
        .at(-1)
        .actions.map((a: any) => a.title),
    ).toEqual(['Review', 'Not now']);
  });

  it('the confirm page refuses a passkey-level item from an old token, audited and spent', async () => {
    const id = await approval('devops');
    const token = await issueDeskActionToken(ctx(), {
      orgId: owner.id,
      userId: owner.id,
      deskItemId: id,
      action: 'approve',
    });
    const r = await t.req('POST', `/api/m/desk/${encodeURIComponent(token)}/apply`, { cookie: owner.cookie });
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe('passkey_level');
    expect((await q('SELECT status FROM desk_items WHERE id=$1', [id]))[0]?.status).toBe('open');
    expect(
      (await q('SELECT used_at FROM desk_action_tokens WHERE desk_item_id=$1', [id]))[0]?.used_at,
    ).not.toBeNull();
    const audit = await q(
      `SELECT payload FROM events WHERE type='DeskNotificationActionTaken' AND payload->>'deskItemId'=$1`,
      [id],
    );
    expect(audit.at(-1)?.payload).toMatchObject({ outcome: 'refused', reason: 'passkey_level' });
  });

  it('no choice and no phone keeps the confirm links, which still apply (the old way)', async () => {
    await subscribe();
    const id = await approval();
    const a = payloads().at(-1).actions;
    expect(a.map((x: any) => [x.title, x.mode])).toEqual([
      ['Approve', undefined],
      ['Reject', undefined],
    ]);
    const r = await t.req('POST', `/api/m/desk${a[0].url.slice('/m/desk'.length)}/apply`, {
      cookie: owner.cookie,
    });
    expect(r.status).toBe(200);
    expect((await q('SELECT status FROM desk_items WHERE id=$1', [id]))[0]?.status).not.toBe('open');
  });
});

describe('quiet hours', () => {
  it('hold a routine decision and push it when they end; a passkey-level one comes through at once', async () => {
    await subscribe(ANDROID_UA);
    at('23:00');
    expect((await quiet('22:00', '07:00')).status).toBe(200);
    const routine = await approval();
    const passkey = await approval('devops');
    expect(payloads().map((p) => p.deskItemId)).toEqual([passkey]);
    expect((await q('SELECT desk_item_id FROM push_held')).map((r) => r.desk_item_id)).toEqual([routine]);

    // still quiet (after midnight): nothing is released
    at('03:00');
    expect(await releaseHeldPushes(ctx())).toBe(0);
    at('07:30');
    expect(await releaseHeldPushes(ctx())).toBe(1);
    const released = payloads().at(-1);
    expect(released.deskItemId).toBe(routine);
    expect(released.actions.map((a: any) => a.title)).toEqual(['Approve', 'Reject', 'Not now']);
    expect(await q('SELECT 1 FROM push_held')).toHaveLength(0);
  });

  it('are read in the person’s own time zone', async () => {
    await subscribe(ANDROID_UA);
    await q(`UPDATE users SET timezone='Asia/Tokyo' WHERE id=$1`, [owner.id]);
    // 14:00 UTC is 23:00 in Tokyo
    at('14:00');
    await quiet('22:00', '07:00');
    await approval();
    expect(payloads()).toHaveLength(0);
    expect(await q('SELECT 1 FROM push_held')).toHaveLength(1);
    at('23:00'); // 08:00 in Tokyo
    expect(await releaseHeldPushes(ctx())).toBe(1);
  });

  it('a decision closed meanwhile is dropped, and at most five go out to one person', async () => {
    await subscribe(ANDROID_UA);
    at('23:00');
    await quiet('22:00', '07:00');
    const ids: string[] = [];
    for (let i = 0; i < MAX_RELEASED_PER_USER + 2; i++) ids.push(await approval());
    expect(payloads()).toHaveLength(0);
    await t.req('POST', `/api/desk/${ids[0]}/resolve`, {
      cookie: owner.cookie,
      body: { resolution: 'approved' },
    });
    at('08:00');
    expect(await releaseHeldPushes(ctx())).toBe(MAX_RELEASED_PER_USER);
    expect(payloads().map((p) => p.deskItemId)).not.toContain(ids[0]);
    expect(await q('SELECT 1 FROM push_held')).toHaveLength(0);
  });

  it('outside quiet hours a routine decision is pushed at once', async () => {
    await subscribe(ANDROID_UA);
    at('12:00');
    await quiet('22:00', '07:00');
    const id = await approval();
    expect(payloads().map((p) => p.deskItemId)).toEqual([id]);
    expect(await q('SELECT 1 FROM push_held')).toHaveLength(0);
  });
});

describe('Send a test', () => {
  it('to all devices or one, with the buttons the policy allows; another person’s device is not found', async () => {
    const phone = await subscribe(ANDROID_UA);
    await subscribe();
    let r = await t.req('POST', '/api/push/test', { cookie: owner.cookie, body: {} });
    expect(r.body).toEqual({ sent: 2, failed: 0 });
    expect(payloads()[0].actions).toEqual([
      { action: 'test-approve', title: 'Approve', url: '/settings/devices', mode: 'test' },
      { action: 'test-notnow', title: 'Not now', url: '/settings/devices', mode: 'test' },
    ]);
    send.mockClear();
    await setPolicy(false);
    r = await t.req('POST', '/api/push/test', { cookie: owner.cookie, body: { deviceId: phone } });
    expect(r.body).toEqual({ sent: 1, failed: 0 });
    expect(payloads()[0].actions).toEqual([
      { action: 'test-review', title: 'Review', url: '/settings/devices', mode: 'test' },
    ]);
    const other = await t.userSession(uniqueEmail('stranger'));
    r = await t.req('POST', '/api/push/test', { cookie: other.cookie, body: { deviceId: phone } });
    expect(r.status).toBe(404);
  });

  it('reports a failed device', async () => {
    await subscribe();
    send.mockRejectedValue(Object.assign(new Error('boom'), { statusCode: 500 }));
    const r = await t.req('POST', '/api/push/test', { cookie: owner.cookie, body: {} });
    expect(r.body).toEqual({ sent: 0, failed: 1 });
  });
});
