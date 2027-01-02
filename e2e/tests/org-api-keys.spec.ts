import { expect, request, test } from '@playwright/test';
import { ADMIN, BASE_URL, runEmail } from '../support/env.ts';
import { deleteMailFor, waitForMail } from '../support/mail.ts';

test.describe.configure({ mode: 'serial' });

const MEMBER = { email: runEmail('apikeys-member'), name: 'Keys Member', password: 'member-password-12345' };
let projectId = '';
let secret = '';
let prefix = '';

async function signIn(page: import('@playwright/test').Page) {
  await page.goto('/login');
  await page.getByLabel('Email').fill(ADMIN.email);
  await page.getByLabel('Password').fill(ADMIN.password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.waitForURL((u) => u.pathname !== '/login');
  await page.goto('/desk');
  await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
}

test('an Owner creates a key, sees the secret once, and the list shows only the prefix', async ({ page }) => {
  await signIn(page);

  const proj = await page.request.post('/api/projects', {
    data: { key: 'APK', name: 'Api keys project' },
    headers: { Origin: BASE_URL },
  });
  expect(proj.status(), await proj.text()).toBe(201);
  projectId = (await proj.json()).project.id;

  await page.goto('/settings/org');
  await page.getByRole('tab', { name: 'API keys' }).click();
  await page.getByTestId('new-api-key').click();
  const dlg = page.getByRole('dialog');
  await dlg.getByLabel('Name').fill('e2e-writer');
  await dlg.getByText('backlog:write').click();
  await dlg.getByText('Api keys project').click();
  await dlg.getByRole('button', { name: 'Create key' }).click();

  const shown = page.getByTestId('new-key-secret');
  await expect(shown).toBeVisible();
  secret = (await shown.innerText()).trim();
  expect(secret).toMatch(/^gwo_/);
  await page.getByRole('button', { name: 'Done' }).click();

  await page.reload();
  await page.getByRole('tab', { name: 'API keys' }).click();
  const row = page.getByTestId('api-keys').getByRole('listitem').filter({ hasText: 'e2e-writer' });
  await expect(row).toContainText('active');
  await expect(row).toContainText('never used');
  prefix = ((await row.locator('p.font-mono').innerText()) ?? '').replace('…', '').trim();
  expect(prefix.length).toBeGreaterThan(3);
  expect(secret.startsWith(prefix)).toBe(true);
  // the secret is not on the page and no list call returns it
  await expect(page.locator('body')).not.toContainText(secret);
  const list = await page.request.get('/api/org/api-keys');
  expect(await list.text()).not.toContain(secret);
});

test('the key adds a backlog item as its own operator, is refused outside its scopes, then is revoked', async ({
  page,
}) => {
  const api = await request.newContext({
    baseURL: BASE_URL,
    extraHTTPHeaders: { Authorization: `Bearer ${secret}` },
  });
  const me = await api.get('/api/v1/me');
  expect(me.status(), await me.text()).toBe(200);
  expect((await me.json()).operator.name).toBe('api-key:e2e-writer');

  const add = await api.post(`/api/v1/projects/${projectId}/backlog`, {
    data: { title: 'From the key' },
    headers: { 'Idempotency-Key': 'org-api-keys-backlog-1' },
  });
  expect(add.status(), await add.text()).toBeLessThan(300);

  await signIn(page);
  // a scope the key lacks: 403 naming it
  const noScope = await api.post('/api/v1/cards/APK-1/comments', {
    data: { body: 'hello' },
    headers: { 'Idempotency-Key': 'org-api-keys-comment-1' },
  });
  expect(noScope.status()).toBe(403);
  expect(await noScope.text()).toContain('cards:comment');

  // the key cannot manage keys
  expect((await api.get('/api/org/api-keys')).status()).toBeGreaterThanOrEqual(401);
  expect((await api.get('/api/org/api-keys')).status()).toBeLessThan(500);

  // the Backlog shows the operator, not "You"
  await page.goto('/p/APK/backlog');
  const item = page.getByText('From the key').first();
  await expect(item).toBeVisible();
  await expect(page.getByText('e2e-writer (API key)').first()).toBeVisible();

  // last used and audit
  await page.goto('/settings/org');
  await page.getByRole('tab', { name: 'API keys' }).click();
  const row = page.getByTestId('api-keys').getByRole('listitem').filter({ hasText: 'e2e-writer' });
  await expect(row).toContainText('last used');
  await row.getByRole('button', { name: 'Audit' }).click();
  await expect(page.getByTestId('api-key-audit')).toContainText('api-key:e2e-writer');
  await page.keyboard.press('Escape');

  // revoke with confirmation
  await row.getByRole('button', { name: 'Revoke' }).click();
  await page.getByRole('button', { name: 'Revoke key' }).click();
  await expect(row).toContainText('revoked');
  expect((await api.get('/api/v1/me')).status()).toBe(401);
  await api.dispose();
});

test('a Member sees no API keys tab and gets 403 from the management endpoints', async ({
  browser,
  request: admin,
}) => {
  const ctxA = await request.newContext({ baseURL: BASE_URL, extraHTTPHeaders: { Origin: BASE_URL } });
  const login = await ctxA.post('/api/auth/login', {
    data: { email: ADMIN.email, password: ADMIN.password },
  });
  expect(login.ok(), await login.text()).toBeTruthy();
  await deleteMailFor(MEMBER.email);
  const inv = await ctxA.post('/api/org/invitations', { data: { email: MEMBER.email, role: 'member' } });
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
  await expect(mp.getByRole('tab', { name: 'API keys' })).toHaveCount(0);
  expect((await mp.request.get('/api/org/api-keys')).status()).toBe(403);
  void admin;
  await ctxA.dispose();
  await ctx.close();
});
