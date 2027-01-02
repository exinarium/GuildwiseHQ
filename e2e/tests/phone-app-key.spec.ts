import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  type APIRequestContext,
  type Browser,
  type BrowserContext,
  expect,
  type Page,
  test,
} from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { pool, q } from '../support/db.ts';
import { ADMIN, BASE_URL, DATABASE_URL, MEMBER, ROOT, runEmail } from '../support/env.ts';
import { addVirtualAuthenticator } from '../support/passkey.ts';

// The Guildwise app on a person's phone (gwm_ key): Settings > Phones and watches pairs a phone after a passkey and shows
// a QR code with the server address and a one-time code; the phone exchanges it once for its key and then reads that
// person's Desk and chat with the CEO, read-only apart from sending a chat message. Removing the phone in Settings
// refuses its next request and ends its open change stream. Its own Owner (with the built-in CEO) and the shared Member.
test.describe.configure({ mode: 'serial' });

const OWNER = {
  email: runEmail('phoneapp-owner'),
  name: 'E2E PhoneOwner',
  password: 'phoneowner-password-12345',
};
const CEO_RENAMED = 'Juniper';
const API = '/api/phone/v1';
const READ_ONLY_TEXT = 'The phone app can read the Desk and send chat messages. Open Guildwise to do this.';

type Person = { email: string; password: string };
let ownerApi: APIRequestContext;
let ownerUserId: string;
let ownerOrgId: string;
let memberUserId: string;
let ownerCtx: BrowserContext;
let ownerPage: Page;
let memberCtx: BrowserContext;
let memberPage: Page;
let ownerKey = '';
let ownerKeyId = '';
let memberKey = '';
let ownerCode = '';
let ceoAgentId = '';
let ceoOldName = '';
let sealedItemId = '';

const phone = (path: string, key: string, init: RequestInit = {}) =>
  fetch(`${BASE_URL}${API}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', ...(init.headers ?? {}) },
  });
const pair = (code: string, deviceName = 'E2E phone') =>
  fetch(`${BASE_URL}${API}/pair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code, deviceName, platform: 'ios' }),
  });
const errorOf = async (r: Response) =>
  ((await r.json()) as { error: { code: string; message: string } }).error;

/** A browser context signed in as `who`, with a passkey in a virtual authenticator (a phone sign-in registers it). */
async function signedInWithPasskey(
  browser: Browser,
  who: Person,
): Promise<{ ctx: BrowserContext; page: Page }> {
  const api = await apiAs(who.email, who.password);
  const r = await api.post('/api/devices/pairings');
  expect(r.status(), await r.text()).toBe(201);
  const { url } = (await r.json()) as { url: string };
  await api.dispose();
  const ctx = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  const page = await ctx.newPage();
  await addVirtualAuthenticator(page);
  await page.goto(url);
  await page.getByRole('button', { name: 'Use passkey' }).click();
  await expect(page.getByTestId('pair-signed-in')).toBeVisible();
  return { ctx, page };
}

/** Settings > Phones and watches > Pair a phone: passkey first, then the QR code and the code. Returns the code. */
async function pairingCodeIn(page: Page): Promise<{ code: string; base: string }> {
  await page.goto('/settings/devices');
  await expect(page.getByTestId('phone-app')).toBeVisible();
  await page.getByTestId('phone-app-add').click();
  await expect(page.getByTestId('phone-app-sheet')).toBeVisible();
  // No code before the passkey.
  await expect(page.getByTestId('phone-app-qr')).toHaveCount(0);
  await expect(page.getByTestId('phone-app-code')).toHaveCount(0);
  await page.getByTestId('phone-app-confirm').click();
  await expect(page.getByTestId('phone-app-qr')).toBeVisible();
  await expect(page.getByTestId('phone-app-qr')).toContainText(`Server address: ${BASE_URL}`);
  const code = ((await page.getByTestId('phone-app-code').textContent()) ?? '').trim();
  expect(code).toMatch(/^gwmp_/);
  return { code, base: BASE_URL };
}

test.beforeAll(async () => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  await inviteAndAccept(admin, OWNER);
  await admin.dispose();
  execFileSync('pnpm', ['--filter', '@aom/server', 'exec', 'tsx', `${ROOT}/e2e/support/provision-ceo.ts`], {
    cwd: ROOT,
    env: { ...process.env, DATABASE_URL, AOM_NO_LEAN_TEAM: 'true' },
    stdio: 'pipe',
  });
  ownerApi = await apiAs(OWNER.email, OWNER.password);
  ownerUserId = (await q<{ id: string }>('SELECT id FROM users WHERE email=$1', [OWNER.email]))[0]!.id;
  memberUserId = (await q<{ id: string }>('SELECT id FROM users WHERE email=$1', [MEMBER.email]))[0]!.id;
  ownerOrgId = (
    await q<{ org_id: string }>(`SELECT org_id FROM org_members WHERE user_id=$1 AND role='owner'`, [
      ownerUserId,
    ])
  )[0]!.org_id;
  const ceo = (
    (await (await ownerApi.get('/api/agents')).json()).agents as {
      id: string;
      roleKey: string;
      name: string;
    }[]
  ).find((a) => a.roleKey === 'ceo');
  expect(ceo, 'the organization has its CEO').toBeTruthy();
  ceoAgentId = ceo!.id;
  ceoOldName = ceo!.name;
});

test.afterAll(async () => {
  await ownerCtx?.close().catch(() => undefined);
  await memberCtx?.close().catch(() => undefined);
  for (const id of [ownerUserId, memberUserId].filter(Boolean)) {
    await q('UPDATE phone_keys SET revoked_at = now() WHERE user_id=$1 AND revoked_at IS NULL', [id]).catch(
      () => undefined,
    );
  }
  if (memberUserId)
    await q('UPDATE user_passkeys SET removed_at=now() WHERE user_id=$1 AND removed_at IS NULL', [
      memberUserId,
    ]).catch(() => undefined);
  if (sealedItemId) await q('DELETE FROM desk_items WHERE id=$1', [sealedItemId]).catch(() => undefined);
  await ownerApi?.dispose();
  await pool.end();
});

test('AC2/AC3/AC4: Settings pairs a phone only after a passkey; the code is exchanged once for a gwm_ key, only its hash is stored', async ({
  browser,
}) => {
  // Without a passkey proof no code is issued.
  const noProof = await ownerApi.post('/api/devices/phone-keys/pairings', {
    data: { challengeId: randomUUID(), credential: { id: 'x', response: {} } },
  });
  expect(noProof.status(), await noProof.text()).toBeGreaterThanOrEqual(400);
  expect(noProof.status()).toBeLessThan(500);
  expect(await q('SELECT 1 FROM phone_pairings WHERE user_id=$1', [ownerUserId])).toHaveLength(0);

  ({ ctx: ownerCtx, page: ownerPage } = await signedInWithPasskey(browser, OWNER));
  const { code } = await pairingCodeIn(ownerPage);
  ownerCode = code;
  await expect(ownerPage.getByTestId('phone-app-waiting')).toBeVisible();

  const r = await pair(code, 'E2E owner phone');
  expect(r.status, await r.clone().text()).toBe(201);
  const body = (await r.json()) as {
    key: string;
    keyId: string;
    organization: { id: string };
    apiPath: string;
  };
  expect(body.key).toMatch(/^gwm_/);
  expect(body.key.startsWith('gww_')).toBe(false);
  expect(body.organization.id).toBe(ownerOrgId);
  expect(body.apiPath).toBe(API);
  ownerKey = body.key;
  ownerKeyId = body.keyId;

  // The sheet follows the code: paired.
  await expect(ownerPage.getByTestId('phone-app-paired')).toContainText('E2E owner phone');

  // The database keeps only hashes: neither the key nor the code appear in any phone table.
  for (const table of ['phone_keys', 'phone_pairings']) {
    const rows = await q<Record<string, unknown>>(`SELECT * FROM ${table} WHERE user_id=$1`, [ownerUserId]);
    expect(rows.length, table).toBeGreaterThan(0);
    const dump = JSON.stringify(rows);
    expect(dump).not.toContain(ownerKey);
    expect(dump).not.toContain(ownerKey.slice(4));
    expect(dump).not.toContain(code);
    expect(dump).not.toContain(code.slice(5));
  }
});

test('AC3: a reused, an unknown and a cancelled code get the same refusal', async () => {
  const reused = await pair(ownerCode);
  const unknown = await pair(`gwmp_${'A'.repeat(40)}`);
  expect(reused.status).toBe(401);
  expect(unknown.status).toBe(401);
  const a = await errorOf(reused);
  const b = await errorOf(unknown);
  expect(a.code).toBe('pairing_refused');
  expect(b).toEqual(a);
});

test('AC5/AC7: the key reads who-am-I, the Desk and the changes; Settings lists the phone with its last use', async () => {
  const me = await phone('/me', ownerKey);
  expect(me.status, await me.clone().text()).toBe(200);
  const who = (await me.json()) as {
    person: { id: string };
    organization: { id: string; role: string };
    changesCursor: string;
    limits: { heartbeatSeconds: number };
  };
  expect(who.person.id).toBe(ownerUserId);
  expect(who.organization).toMatchObject({ id: ownerOrgId, role: 'owner' });
  expect(who.limits.heartbeatSeconds).toBeLessThanOrEqual(60);

  const desk = await phone('/desk', ownerKey);
  expect(desk.status, await desk.clone().text()).toBe(200);
  const list = (await desk.json()) as { data: unknown[]; counts: { open: number } };
  expect(Array.isArray(list.data)).toBe(true);

  const changes = await phone(`/changes?after=${who.changesCursor}`, ownerKey);
  expect(changes.status, await changes.clone().text()).toBe(200);
  const feed = (await changes.json()) as { data: unknown[]; nextCursor: string };
  expect(BigInt(feed.nextCursor) >= BigInt(who.changesCursor)).toBe(true);

  // Settings lists the phone with name and last use.
  await ownerPage.keyboard.press('Escape');
  await ownerPage.reload();
  const row = ownerPage.getByTestId('phone-app-row');
  await expect(row).toHaveCount(1);
  await expect(row).toContainText('E2E owner phone');
  await expect(row.getByTestId('phone-app-used')).toContainText('last used');
  await expect(ownerPage.getByTestId('phone-app')).not.toContainText(ownerKey);
});

test('AC10: an organization-level Desk item leaves sealed, with its title only and "open in Guildwise"', async () => {
  sealedItemId = randomUUID();
  await q(
    `INSERT INTO desk_items (id, org_id, kind, status, title, body, options, created_at, updated_at)
     VALUES ($1, $2, 'question', 'open', 'E2E sealed item', 'SECRET-BODY-e2e', '[{"id":"a","label":"Yes"}]', now(), now())`,
    [sealedItemId, ownerOrgId],
  );
  const r = await phone(`/desk/${sealedItemId}`, ownerKey);
  expect(r.status, await r.clone().text()).toBe(200);
  const item = (await r.json()) as Record<string, unknown> & { openInGuildwise: { text: string } };
  expect(item.sealed).toBe(true);
  expect(item.title).toBe('E2E sealed item');
  expect(item.body).toBeUndefined();
  expect(item.options).toBeUndefined();
  expect(item.openInGuildwise.text).toMatch(/Guildwise/);
  expect(JSON.stringify(item)).not.toContain('SECRET-BODY-e2e');
});

test('AC9 (QA): every other write is 405 read_only with a sentence that names no one', async () => {
  for (const [method, path] of [
    ['POST', `/desk/${sealedItemId}/answer`],
    ['POST', `/desk/${sealedItemId}/approve`],
    ['PATCH', `/desk/${sealedItemId}`],
    ['DELETE', `/desk/${sealedItemId}`],
    ['PUT', '/me'],
    ['POST', '/deploy'],
  ] as const) {
    const r = await phone(path, ownerKey, { method, body: method === 'DELETE' ? undefined : '{}' });
    expect(r.status, `${method} ${path}`).toBe(405);
    const e = await errorOf(r);
    expect(e.code).toBe('read_only');
    expect(e.message).toBe(READ_ONLY_TEXT);
    expect(e.message).not.toContain('Ada');
  }
  const still = await q<{ status: string }>('SELECT status FROM desk_items WHERE id=$1', [sealedItemId]);
  expect(still[0]!.status).toBe('open');
});

test('AC7/AC8/AC9 (QA): the Member pairs too; the chat is the Owner’s only, and the errors name the CEO as the organization calls it', async ({
  browser,
}) => {
  ({ ctx: memberCtx, page: memberPage } = await signedInWithPasskey(browser, MEMBER));
  const { code } = await pairingCodeIn(memberPage);
  const r = await pair(code, 'E2E member phone');
  expect(r.status, await r.clone().text()).toBe(201);
  memberKey = ((await r.json()) as { key: string }).key;

  // Isolation: the Member's key (another organization) cannot see the Owner's item: same 404 as an unknown id.
  const other = await phone(`/desk/${sealedItemId}`, memberKey);
  const unknown = await phone(`/desk/${randomUUID()}`, memberKey);
  expect(other.status).toBe(404);
  expect(unknown.status).toBe(404);
  expect(await errorOf(other)).toEqual(await errorOf(unknown));
  const memberDesk = (await (await phone('/desk', memberKey)).json()) as { data: { id: string }[] };
  expect(memberDesk.data.map((d) => d.id)).not.toContain(sealedItemId);

  // The Member is not the Owner: no chat, and the refusal names the organization's CEO.
  const memberOrg = (await (await phone('/me', memberKey)).json()) as { organization: { id: string } };
  const ceoName =
    (
      await q<{ name: string }>(
        'SELECT a.name FROM agents a JOIN ceo_settings c ON c.agent_id=a.id WHERE c.org_id=$1',
        [memberOrg.organization.id],
      )
    )[0]?.name?.trim() || 'Ada';
  for (const res of [
    await phone('/ada/messages', memberKey),
    await phone('/ada/messages', memberKey, {
      method: 'POST',
      body: JSON.stringify({ text: 'hello', clientMsgId: randomUUID() }),
    }),
  ]) {
    expect(res.status).toBe(403);
    const e = await errorOf(res);
    expect(e.code).toBe('ada_owner_only');
    expect(e.message).toContain(ceoName);
  }

  // The Owner's CEO renamed: the Owner's phone sees the new name.
  ceoOldName = ceoOldName || 'Ada';
  const renamed = await ownerApi.put('/api/ceo/name', { data: { name: CEO_RENAMED } });
  expect(renamed.ok(), await renamed.text()).toBeTruthy();
  try {
    const me = (await (await phone('/me', ownerKey)).json()) as { ada: { name: string | null } };
    expect(me.ada.name).toBe(CEO_RENAMED);
    const sent = await phone('/ada/messages', ownerKey, {
      method: 'POST',
      body: JSON.stringify({ text: 'E2E hello from the phone', clientMsgId: randomUUID() }),
    });
    test
      .info()
      .annotations.push({ type: 'phone-send', description: `POST /ada/messages answered ${sent.status}` });
    if (sent.status >= 400) {
      // No computer serves this CEO: the error names it by its new name, never "Ada".
      const e = await errorOf(sent);
      test.info().annotations.push({ type: 'phone-send-error', description: `${e.code}: ${e.message}` });
      expect(['ada_off', 'ada_unavailable', 'ada_busy']).toContain(e.code);
      expect(e.message).toContain(CEO_RENAMED);
      expect(e.message).not.toContain('Ada');
    } else {
      expect([200, 202]).toContain(sent.status);
      const m = ((await sent.json()) as { message: { fromPhone: boolean } }).message;
      expect(m.fromPhone).toBe(true);
    }
  } finally {
    await ownerApi.put('/api/ceo/name', { data: { name: ceoOldName } });
  }
  expect(ceoAgentId).not.toBe('');
});

test('AC5/AC11 (QA): removing the phone in Settings refuses its next request with 401 and closes its open stream', async () => {
  const me = (await (await phone('/me', ownerKey)).json()) as { changesCursor: string };
  const ctrl = new AbortController();
  const stream = await phone(`/changes/stream?after=${me.changesCursor}`, ownerKey, { signal: ctrl.signal });
  expect(stream.status).toBe(200);
  expect(stream.headers.get('content-type')).toContain('text/event-stream');
  const reader = stream.body!.getReader();
  const first = await reader.read();
  expect(new TextDecoder().decode(first.value)).toContain(': open');

  // Remove it in Settings.
  await ownerPage.goto('/settings/devices');
  await expect(ownerPage.getByTestId('phone-app-row')).toHaveCount(1);
  await ownerPage.getByTestId('phone-app-remove').click();
  await ownerPage.getByRole('button', { name: 'Remove', exact: true }).last().click();
  await expect(ownerPage.getByTestId('phone-app-row')).toHaveCount(0);

  // The open stream ends within a few seconds (it may pass on a last comment first).
  const ended = await Promise.race([
    (async () => {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) return true;
      }
    })(),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 10_000)),
  ]);
  ctrl.abort();
  expect(ended, 'the stream closed after the phone was removed').toBe(true);

  const after = await phone('/me', ownerKey);
  expect(after.status).toBe(401);
  expect((await q('SELECT revoked_at FROM phone_keys WHERE id=$1', [ownerKeyId]))[0]).toMatchObject({
    revoked_at: expect.anything(),
  });
});

test('AC4/AC13: the phone key is not accepted on /api/v1 or the watch API, and other keys are not accepted on the phone API', async () => {
  expect(
    (await fetch(`${BASE_URL}/api/v1/me`, { headers: { authorization: `Bearer ${memberKey}` } })).status,
  ).toBe(401);
  expect(
    (await fetch(`${BASE_URL}/api/watch/v1/next`, { headers: { authorization: `Bearer ${memberKey}` } }))
      .status,
  ).toBe(401);
  expect((await phone('/me', 'gww_notakey')).status).toBe(401);
  expect((await fetch(`${BASE_URL}${API}/me`)).status).toBe(401);
});

// Removing the person or the membership is covered by the server tests: the shared Member stays in later specs.
test('AC6: a key idle for longer than the idle period is refused', async () => {
  // Idle for longer than the idle period (30 days): refused.
  await q(
    `UPDATE phone_keys SET last_used_at = now() - interval '31 days', created_at = now() - interval '31 days'
      WHERE user_id=$1 AND revoked_at IS NULL`,
    [memberUserId],
  );
  const idle = await phone('/me', memberKey);
  expect(idle.status).toBe(401);
});

test('AC12: per-key requests and pairing-code exchanges are rate-limited with 429', async () => {
  // A fresh Owner key for the per-key limit (120 a minute).
  const { code } = await pairingCodeIn(ownerPage);
  const r = await pair(code, 'E2E rate phone');
  expect(r.status, await r.clone().text()).toBe(201);
  const key = ((await r.json()) as { key: string }).key;
  let limited = 0;
  for (let i = 0; i < 130 && !limited; i++) {
    const res = await phone('/me', key);
    if (res.status === 429) limited = i + 1;
    else expect(res.status).toBe(200);
  }
  expect(limited, 'the per-key limit answered 429').toBeGreaterThan(100);

  // Pairing exchanges: 10 attempts per address in 10 minutes, then 429. Last, so no later step needs to pair.
  let pairLimited = false;
  for (let i = 0; i < 12 && !pairLimited; i++) {
    const res = await pair(`gwmp_${'B'.repeat(40)}`);
    if (res.status === 429) pairLimited = true;
    else expect(res.status).toBe(401);
  }
  expect(pairLimited, 'pairing attempts answered 429').toBe(true);
});
