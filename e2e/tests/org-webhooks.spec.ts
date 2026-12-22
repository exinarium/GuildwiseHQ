import { createHmac } from 'node:crypto';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { type APIRequestContext, expect, type Page, request, test } from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { q, waitFor } from '../support/db.ts';
import { ADMIN, BASE_URL, E2E_DIR, runEmail } from '../support/env.ts';
import { deleteMailFor, waitForMail } from '../support/mail.ts';

// Outgoing webhooks (public API events out): Organization settings > Outgoing webhooks, a local receiver that checks the
// signature, retries moved along with the server's test clock, 400/410 answers, redeliver, pause/resume, rotate, delete,
// and who may manage them. The E2E server allows private hosts and http (AOM_WEBHOOK_ALLOW_PRIVATE), so the receiver runs
// in this process on 127.0.0.1.
test.describe.configure({ mode: 'serial' });

const MIN = 60_000;
const MEMBER = {
  email: runEmail('webhooks-member'),
  name: 'Hooks Member',
  password: 'member-password-12345',
};
const OUTSIDER = {
  email: runEmail('webhooks-outsider'),
  name: 'Hooks Outsider',
  password: 'outsider-password-12345',
};
const SPEC = {
  context: 'A feature for the webhook project.',
  requirements: 'Do the thing.',
  acceptanceCriteria: ['It works'],
  affectedAreas: 'index.js',
  constraints: 'None',
  testPlan: 'Run it',
};

interface Hit {
  path: string;
  headers: IncomingHttpHeaders;
  body: string;
}
const hits: Hit[] = [];
/** Status codes the receiver answers with, in order; 200 once the list is empty. */
const answers: number[] = [];
let receiver: Server;
let hookUrl = '';
let otherUrl = '';

let admin: APIRequestContext;
let projectId = '';
let repoId = '';
let keyId = '';
let keySecret = '';
let webhookId = '';
let secret = '';
let page: Page;

const sign = (s: string, ts: string, body: string) =>
  `sha256=${createHmac('sha256', s).update(`${ts}.${body}`).digest('hex')}`;
const hitsOn = (path: string) => hits.filter((h) => h.path === path);
const eventsOn = (path: string, type: string) =>
  hitsOn(path).filter((h) => h.headers['x-guildwise-event'] === type);
const tick = async (advanceMs = 0) => {
  const r = await admin.post('/api/test/clock', { data: { advanceMs } });
  expect(r.ok(), await r.text()).toBeTruthy();
};
const waitHits = (what: string, get: () => Hit[], n: number, ms = 30_000) =>
  waitFor(
    what,
    async () => get().length,
    (c) => c >= n,
    ms,
  );
const deliveries = async (id: string) => {
  const r = await admin.get(`/api/org/webhooks/${id}/deliveries?limit=100`);
  expect(r.status(), await r.text()).toBe(200);
  return (await r.json()) as { data: any[]; nextCursor: string | null };
};
/** A new draft card (card.created); with the repository it can be moved by hand into build (card.moved). */
async function cardEvent(title: string, withRepo = false): Promise<string> {
  const res = await admin.post('/api/cards', {
    data: {
      projectId,
      title,
      cardType: 'feature',
      fields: SPEC,
      ...(withRepo ? { repoId, completionAction: 'merge' } : {}),
    },
  });
  expect(res.status(), await res.text()).toBe(201);
  return (await res.json()).card.id as string;
}

async function openTab() {
  await page.goto('/settings/org');
  await page.getByRole('tab', { name: 'Outgoing webhooks' }).click();
  await expect(page.getByTestId('webhooks-tab')).toBeVisible();
}
const row = () => page.getByTestId('webhook-row').filter({ hasText: '127.0.0.1' });

test.beforeAll(async ({ browser }) => {
  receiver = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => {
      body += c;
    });
    req.on('end', () => {
      hits.push({ path: req.url ?? '', headers: req.headers, body });
      res.statusCode = answers.shift() ?? 200;
      res.end('ok');
    });
  });
  await new Promise<void>((r) => receiver.listen(0, '127.0.0.1', r));
  const port = (receiver.address() as AddressInfo).port;
  hookUrl = `http://127.0.0.1:${port}/hook`;
  otherUrl = `http://127.0.0.1:${port}/desk-only`;

  admin = await apiAs(ADMIN.email, ADMIN.password);
  const proj = await admin.post('/api/projects', { data: { key: 'WHK', name: 'Webhooks project' } });
  expect(proj.status(), await proj.text()).toBe(201);
  projectId = (await proj.json()).project.id;
  // a remote no workstation holds: the moved card stays queued in build, nobody picks it up
  const add = await admin.post(`/api/projects/${projectId}/repos`, {
    data: { name: 'hooks', remoteUrl: join(E2E_DIR, 'origin/webhooks-none.git'), workingBranch: 'main' },
  });
  expect(add.status(), await add.text()).toBe(201);
  repoId = (await add.json()).repos[0].id;
  const key = await admin.post('/api/org/api-keys', {
    data: {
      name: 'e2e-hooks',
      scopes: ['events:subscribe', 'board:read', 'desk:read'],
      projectIds: [projectId],
      cardAccess: 'all',
    },
  });
  expect(key.status(), await key.text()).toBe(201);
  const k = await key.json();
  keySecret = k.secret;
  keyId = k.key.id;
  expect(keySecret).toMatch(/^gwo_/);

  const ctx = await browser.newContext({ storageState: await admin.storageState() });
  page = await ctx.newPage();
});

test.afterAll(async () => {
  await admin?.dispose();
  await new Promise<void>((r) => receiver?.close(() => r()));
});

test('an admin creates a webhook in Org settings: the secret is shown once and never listed', async () => {
  await openTab();
  await page.getByTestId('new-webhook').click();
  const dlg = page.getByRole('dialog');
  await dlg.getByTestId('webhook-key').selectOption({ label: 'e2e-hooks' });
  await dlg.getByLabel('URL (https)').fill(hookUrl);
  await expect(dlg.getByLabel('card')).toBeChecked();
  await dlg.getByTestId('webhook-create').click();

  const shown = page.getByTestId('webhook-secret');
  await expect(shown).toBeVisible();
  secret = (await shown.innerText()).trim();
  expect(secret).toMatch(/^whsec_[A-Za-z0-9_-]{20,}$/);
  await page.getByRole('button', { name: 'Done' }).click();

  await page.reload();
  await page.getByRole('tab', { name: 'Outgoing webhooks' }).click();
  await expect(row()).toHaveCount(1);
  await expect(row()).toContainText('card.*');
  await expect(row()).toContainText('key e2e-hooks');
  await expect(row()).toContainText('active');
  await expect(page.locator('body')).not.toContainText(secret);

  const list = await admin.get('/api/org/webhooks');
  expect(list.status()).toBe(200);
  const text = await list.text();
  expect(text).not.toContain(secret);
  expect(text).not.toContain('whsec_');
  const hook = (JSON.parse(text).webhooks as any[]).find((w) => w.url === hookUrl);
  expect(hook.secretSet).toBe(true);
  webhookId = hook.id;
  // stored sealed: the row holds no plaintext secret
  const stored = await q<any>('SELECT secret_enc::text AS s FROM api_webhooks WHERE id=$1', [webhookId]);
  expect(stored[0].s).not.toContain(secret);
});

test('a test event is signed: the signature matches with the secret, not with a tampered body or another secret', async () => {
  await row().getByRole('button', { name: 'Deliveries' }).click();
  const drawer = page.getByTestId('deliveries-drawer');
  await drawer.getByRole('button', { name: 'Send a test event' }).click();
  await waitHits('the ping', () => eventsOn('/hook', 'ping'), 1);
  const h = eventsOn('/hook', 'ping')[0] as Hit;
  const ts = h.headers['x-guildwise-timestamp'] as string;
  const event = JSON.parse(h.body);
  expect(h.headers['x-guildwise-event-id']).toBe(event.id);
  expect(event.type).toBe('ping');
  expect(ts).toMatch(/^\d+$/);
  expect(h.headers['x-guildwise-signature']).toBe(sign(secret, ts, h.body));
  expect(h.headers['x-guildwise-signature']).not.toBe(sign(secret, ts, h.body.replace('ping', 'pong')));
  expect(h.headers['x-guildwise-signature']).not.toBe(sign(`${secret}x`, ts, h.body));
  await expect(drawer).toContainText(event.id);
  await expect(drawer).toContainText('delivered');
  await page.keyboard.press('Escape');
});

test('a card created and moved gives one signed delivery each; a desk-only webhook gets none', async () => {
  // a second webhook for desk events only, made through the public API with the key itself
  const api = await request.newContext({
    baseURL: BASE_URL,
    extraHTTPHeaders: { Authorization: `Bearer ${keySecret}` },
  });
  const other = await api.post('/api/v1/webhooks', {
    data: { url: otherUrl, types: ['desk.*'] },
    headers: { 'Idempotency-Key': `e2e-desk-only-${Date.now()}` },
  });
  expect(other.status(), await other.text()).toBe(201);
  const otherId = (await other.json()).id as string;

  const cardId = await cardEvent('Webhook card one', true);
  const move = await admin.post(`/api/cards/${cardId}/move`, {
    data: { toStage: 'build', reason: 'ready to build' },
  });
  expect(move.ok(), await move.text()).toBeTruthy();
  await tick();
  await waitHits('card.created', () => eventsOn('/hook', 'card.created'), 1);
  await waitHits('card.moved', () => eventsOn('/hook', 'card.moved'), 1);
  // more scheduler passes: still exactly one of each, none for the desk-only webhook
  await tick();
  await tick();
  await new Promise((r) => setTimeout(r, 1_500));
  expect(eventsOn('/hook', 'card.created')).toHaveLength(1);
  expect(eventsOn('/hook', 'card.moved')).toHaveLength(1);
  expect(hitsOn('/desk-only')).toHaveLength(0);

  const moved = eventsOn('/hook', 'card.moved')[0] as Hit;
  const ev = JSON.parse(moved.body);
  expect(ev.subject).toMatchObject({ kind: 'card', id: cardId });
  expect(ev.data).toMatchObject({ toStage: 'build' });
  expect(ev.projectId).toBe(projectId);
  expect(moved.headers['x-guildwise-signature']).toBe(
    sign(secret, moved.headers['x-guildwise-timestamp'] as string, moved.body),
  );
  // the payload carries no secret or token
  expect(moved.body).not.toMatch(/whsec_|gwo_|gwk_/);

  const del = await api.delete(`/api/v1/webhooks/${otherId}`, {
    headers: { 'Idempotency-Key': `e2e-desk-only-del-${Date.now()}` },
  });
  expect(del.status(), await del.text()).toBeLessThan(300);
  await api.dispose();
});

test('a 500 is retried with the same event id until it is delivered; the log shows each attempt', async () => {
  const before = eventsOn('/hook', 'card.created').length;
  answers.push(500, 500);
  await cardEvent('Webhook card retried');
  await tick();
  await waitHits('first try', () => eventsOn('/hook', 'card.created'), before + 1);
  // first retry after about a minute (plus or minus 10 %): nothing sooner
  await tick(30_000);
  await new Promise((r) => setTimeout(r, 1_000));
  expect(eventsOn('/hook', 'card.created')).toHaveLength(before + 1);
  await tick(2 * MIN);
  await waitHits('second try', () => eventsOn('/hook', 'card.created'), before + 2);
  // the second wait is longer than the first
  await tick(MIN + 10_000);
  await new Promise((r) => setTimeout(r, 1_000));
  expect(eventsOn('/hook', 'card.created')).toHaveLength(before + 2);
  await tick(5 * MIN);
  await waitHits('third try', () => eventsOn('/hook', 'card.created'), before + 3);

  const tries = eventsOn('/hook', 'card.created').slice(before);
  const ids = new Set(tries.map((h) => h.headers['x-guildwise-event-id']));
  expect(ids.size).toBe(1);
  const eventId = [...ids][0] as string;

  const log = await waitFor(
    'the delivered entry',
    async () => (await deliveries(webhookId)).data.find((d) => d.eventId === eventId),
    (d) => d?.status === 'delivered',
  );
  expect(log.attempts).toBe(3);
  expect(log.attemptLog.map((a: any) => a.httpStatus)).toEqual([500, 500, 200]);
  expect(log.attemptLog[0].nextAttemptAt).toBeTruthy();
  expect(log.attemptLog[1].nextAttemptAt).toBeTruthy();
  const gap1 = Date.parse(log.attemptLog[0].nextAttemptAt) - Date.parse(log.attemptLog[0].at);
  const gap2 = Date.parse(log.attemptLog[1].nextAttemptAt) - Date.parse(log.attemptLog[1].at);
  expect(gap2).toBeGreaterThan(gap1);
  for (const a of log.attemptLog) expect(typeof a.durationMs).toBe('number');

  // filters: by status and type
  const failed = await admin.get(`/api/org/webhooks/${webhookId}/deliveries?status=failed`);
  expect(((await failed.json()).data as any[]).some((d) => d.eventId === eventId)).toBe(false);
  const byType = await admin.get(`/api/org/webhooks/${webhookId}/deliveries?type=ping`);
  const pings = (await byType.json()).data as any[];
  expect(pings.length).toBeGreaterThan(0);
  expect(pings.every((d) => d.type === 'ping')).toBe(true);
  // pagination: one per page, the next page is older
  const p1 = await (await admin.get(`/api/org/webhooks/${webhookId}/deliveries?limit=1`)).json();
  expect(p1.data).toHaveLength(1);
  expect(p1.nextCursor).toBeTruthy();
  const p2 = await (
    await admin.get(`/api/org/webhooks/${webhookId}/deliveries?limit=1&cursor=${p1.nextCursor}`)
  ).json();
  expect(p2.data).toHaveLength(1);
  expect(p2.data[0].id).not.toBe(p1.data[0].id);

  // the drawer shows the attempts with their status codes and next try
  await openTab();
  await row().getByRole('button', { name: 'Deliveries' }).click();
  const entry = page
    .getByTestId('deliveries-drawer')
    .getByRole('listitem')
    .filter({ hasText: eventId })
    .first();
  await expect(entry).toContainText('#1');
  await expect(entry).toContainText('500');
  await expect(entry).toContainText('next');
  await expect(entry).toContainText('#3');
  await page.keyboard.press('Escape');
});

test('Redeliver from the log sends the same event id again and records a new attempt', async () => {
  await openTab();
  await row().getByRole('button', { name: 'Deliveries' }).click();
  const drawer = page.getByTestId('deliveries-drawer');
  const first = drawer.getByRole('listitem').filter({ hasText: 'card.moved' }).first();
  const eventId = (await first.locator('span.font-mono').innerText()).trim();
  const before = hits.filter((h) => h.headers['x-guildwise-event-id'] === eventId).length;
  expect(before).toBe(1);
  await first.getByTestId('delivery-redeliver').click();
  await waitHits(
    'the redelivery',
    () => hits.filter((h) => h.headers['x-guildwise-event-id'] === eventId),
    2,
  );
  await expect(first).toContainText('(redelivery)');
  const log = (await deliveries(webhookId)).data.find((d) => d.eventId === eventId);
  expect(log.attemptLog).toHaveLength(2);
  expect(log.attemptLog[1].redelivery).toBe(true);
  await page.keyboard.press('Escape');
});

test('a 400 is not retried and ends as failed', async () => {
  const before = eventsOn('/hook', 'card.created').length;
  answers.push(400);
  await cardEvent('Webhook card refused');
  await tick();
  await waitHits('the try', () => eventsOn('/hook', 'card.created'), before + 1);
  const eventId = eventsOn('/hook', 'card.created')[before]?.headers['x-guildwise-event-id'];
  const log = await waitFor(
    'the failed entry',
    async () => (await deliveries(webhookId)).data.find((d) => d.eventId === eventId),
    (d) => d?.status === 'failed',
  );
  expect(log.attempts).toBe(1);
  expect(log.attemptLog[0].httpStatus).toBe(400);
  expect(log.attemptLog[0].nextAttemptAt).toBeNull();
  await tick(2 * 60 * MIN);
  await new Promise((r) => setTimeout(r, 1_000));
  expect(eventsOn('/hook', 'card.created')).toHaveLength(before + 1);
});

test('pausing stops deliveries; resuming starts again; rotating shows a new secret and signs with both', async () => {
  await openTab();
  await row().getByTestId('webhook-pause').click();
  await expect(row()).toContainText('off: paused');
  await expect(row().getByTestId('webhook-pause')).toHaveText('Resume');
  const before = eventsOn('/hook', 'card.created').length;
  await cardEvent('Webhook card while paused');
  await tick();
  await tick();
  await new Promise((r) => setTimeout(r, 1_500));
  expect(eventsOn('/hook', 'card.created')).toHaveLength(before);

  await row().getByTestId('webhook-pause').click();
  await expect(row()).toContainText('active');
  await cardEvent('Webhook card after resume');
  await tick();
  await waitHits('after resume', () => eventsOn('/hook', 'card.created'), before + 1);
  await new Promise((r) => setTimeout(r, 1_000));
  // what happened while paused is not sent
  expect(eventsOn('/hook', 'card.created')).toHaveLength(before + 1);

  await row().getByTestId('webhook-rotate').click();
  const shown = page.getByTestId('webhook-secret');
  await expect(shown).toBeVisible();
  const rotated = (await shown.innerText()).trim();
  expect(rotated).toMatch(/^whsec_/);
  expect(rotated).not.toBe(secret);
  await page.getByRole('button', { name: 'Done' }).click();
  await expect(page.locator('body')).not.toContainText(rotated);
  expect(await (await admin.get('/api/org/webhooks')).text()).not.toContain(rotated);

  const pings = eventsOn('/hook', 'ping').length;
  const ping = await admin.post(`/api/org/webhooks/${webhookId}/ping`);
  expect(ping.status(), await ping.text()).toBe(200);
  await waitHits('the ping after rotate', () => eventsOn('/hook', 'ping'), pings + 1);
  const h = eventsOn('/hook', 'ping')[pings] as Hit;
  const ts = h.headers['x-guildwise-timestamp'] as string;
  const sigs = (h.headers['x-guildwise-signature'] as string).split(',').map((s) => s.trim());
  expect(sigs).toContain(sign(rotated, ts, h.body));
  expect(sigs).toContain(sign(secret, ts, h.body));
  secret = rotated;
});

test('a 410 switches the webhook off and a Desk item tells the admin', async () => {
  const before = eventsOn('/hook', 'card.created').length;
  answers.push(410);
  await cardEvent('Webhook card gone');
  await tick();
  await waitHits('the 410 try', () => eventsOn('/hook', 'card.created'), before + 1);
  await waitFor(
    'the webhook switched off',
    async () =>
      (await q<any>('SELECT status, disabled_reason FROM api_webhooks WHERE id=$1', [webhookId]))[0],
    (w) => w?.status === 'disabled',
  );
  const items = await waitFor(
    'the Desk notice',
    () =>
      q<any>(
        `SELECT title FROM desk_items WHERE subkind='webhook_disabled' AND status='open' AND data->>'webhookId'=$1`,
        [webhookId],
      ),
    (r) => r.length === 1,
  );
  expect(items[0].title).toContain('127.0.0.1');
  await page.goto('/desk');
  await expect(page.getByText(items[0].title).first()).toBeVisible();
  await openTab();
  await expect(row()).toContainText('off:');
  await expect(row().getByTestId('webhook-pause')).toHaveText('Resume');
});

test('the public API never replays a secret for a repeated Idempotency-Key', async () => {
  const api = await request.newContext({
    baseURL: BASE_URL,
    extraHTTPHeaders: { Authorization: `Bearer ${keySecret}`, 'Idempotency-Key': `e2e-hooks-${Date.now()}` },
  });
  const body = { url: `${hookUrl}?idem=1`, types: ['card.moved'] };
  const a = await api.post('/api/v1/webhooks', { data: body });
  expect(a.status(), await a.text()).toBe(201);
  const first = await a.json();
  expect(first.secret).toMatch(/^whsec_/);
  const b = await api.post('/api/v1/webhooks', { data: body });
  expect(b.status()).toBeLessThan(500);
  expect(await b.text()).not.toContain(first.secret);
  const rows = await q<any>('SELECT response_body::text AS b FROM api_idempotency');
  expect(rows.some((r) => (r.b ?? '').includes('whsec_'))).toBe(false);
  // a repeat runs again (a second subscription) instead of replaying the stored secret: remove what it made
  const second = b.ok() ? ((await b.json()) as { id?: string }).id : undefined;
  for (const id of [first.id as string, second].filter(Boolean))
    expect(
      (await api.delete(`/api/v1/webhooks/${id}`, { headers: { 'Idempotency-Key': `del-${id}` } })).status(),
    ).toBe(204);
  await api.dispose();
});

test('a Member gets 403; a key without the scope is refused; another organization sees nothing', async ({
  browser,
}) => {
  // a Member of the same organization
  await deleteMailFor(MEMBER.email);
  const inv = await admin.post('/api/org/invitations', { data: { email: MEMBER.email, role: 'member' } });
  expect(inv.ok(), await inv.text()).toBeTruthy();
  const mail = await waitForMail(MEMBER.email);
  const link = /https?:\/\/\S+\/invite\/[A-Za-z0-9_-]+/.exec(mail.text)?.[0] as string;
  const ctx = await browser.newContext();
  const mp = await ctx.newPage();
  await mp.goto(link);
  await mp.getByLabel('Your name').fill(MEMBER.name);
  await mp.getByLabel('Password', { exact: true }).fill(MEMBER.password);
  await mp.getByLabel('Confirm password').fill(MEMBER.password);
  await mp.getByRole('button', { name: /join/i }).click();
  await expect(mp.getByRole('navigation', { name: 'Main' })).toBeVisible();
  await mp.goto('/settings/org');
  await expect(mp.getByRole('tab', { name: 'Members' })).toBeVisible();
  await expect(mp.getByRole('tab', { name: 'Outgoing webhooks' })).toHaveCount(0);
  expect((await mp.request.get('/api/org/webhooks')).status()).toBe(403);
  expect((await mp.request.get(`/api/org/webhooks/${webhookId}/deliveries`)).status()).toBe(403);
  expect((await mp.request.post(`/api/org/webhooks/${webhookId}/rotate-secret`)).status()).toBe(403);
  await ctx.close();

  // a second key of the organization without events:subscribe: refused; with it but another key's webhook: 404
  const k2 = await admin.post('/api/org/api-keys', {
    data: { name: 'e2e-hooks-other', scopes: ['board:read'], projectIds: [projectId] },
  });
  expect(k2.status(), await k2.text()).toBe(201);
  const api = await request.newContext({
    baseURL: BASE_URL,
    extraHTTPHeaders: { Authorization: `Bearer ${(await k2.json()).secret}` },
  });
  expect((await api.get('/api/v1/webhooks')).status()).toBe(403);
  expect((await api.get(`/api/v1/webhooks/${webhookId}`)).status()).toBeGreaterThanOrEqual(403);
  await api.dispose();
  // the key's own list never shows another key's or org's webhooks
  const own = await request.newContext({
    baseURL: BASE_URL,
    extraHTTPHeaders: { Authorization: `Bearer ${keySecret}` },
  });
  const listed = await own.get('/api/v1/webhooks');
  expect(listed.status(), await listed.text()).toBe(200);
  const body = await listed.json();
  const all = (body.data ?? body.webhooks ?? []) as any[];
  expect(all.every((w) => w.keyId === undefined || w.keyId === keyId)).toBe(true);
  expect(JSON.stringify(body)).not.toContain('whsec_');
  await own.dispose();

  // the Owner of another organization and a key of theirs: 404 for this webhook, and their lists do not show it
  await inviteAndAccept(admin, OUTSIDER);
  const out = await apiAs(OUTSIDER.email, OUTSIDER.password);
  expect((await out.get(`/api/org/webhooks/${webhookId}/deliveries`)).status()).toBe(404);
  expect((await out.patch(`/api/org/webhooks/${webhookId}`, { data: { status: 'disabled' } })).status()).toBe(
    404,
  );
  expect(await (await out.get('/api/org/webhooks')).text()).not.toContain(webhookId);
  const oproj = await out.post('/api/projects', { data: { key: 'WHO', name: 'Outsider hooks' } });
  expect(oproj.status(), await oproj.text()).toBe(201);
  const ok = await out.post('/api/org/api-keys', {
    data: {
      name: 'outsider-hooks',
      scopes: ['events:subscribe', 'board:read'],
      projectIds: [(await oproj.json()).project.id],
    },
  });
  expect(ok.status(), await ok.text()).toBe(201);
  const oapi = await request.newContext({
    baseURL: BASE_URL,
    extraHTTPHeaders: { Authorization: `Bearer ${(await ok.json()).secret}` },
  });
  expect((await oapi.get(`/api/v1/webhooks/${webhookId}`)).status()).toBe(404);
  expect((await oapi.get(`/api/v1/webhooks/${webhookId}/deliveries`)).status()).toBe(404);
  const olist = await oapi.get('/api/v1/webhooks');
  expect(olist.status()).toBe(200);
  expect((await olist.json()).data).toEqual([]);
  await oapi.dispose();
  await out.dispose();
});

test('an admin deletes the webhook with its log', async () => {
  await openTab();
  await row().getByTestId('webhook-delete').click();
  await page.getByRole('button', { name: 'Delete', exact: true }).last().click();
  await expect(row()).toHaveCount(0);
  expect((await admin.get(`/api/org/webhooks/${webhookId}/deliveries`)).status()).toBe(404);
  const left = await q<any>('SELECT count(*)::int AS n FROM api_webhook_deliveries WHERE webhook_id=$1', [
    webhookId,
  ]);
  expect(left[0].n).toBe(0);
});
