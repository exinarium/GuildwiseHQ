import { execFileSync } from 'node:child_process';
import { expect, request, test } from '@playwright/test';
import { ADMIN, BASE_URL, DATABASE_URL, ROOT } from '../support/env.ts';

test.describe.configure({ mode: 'serial' });

let projectId = '';
let adaSecret = '';
let plainSecret = '';

async function signIn(page: import('@playwright/test').Page) {
  await page.goto('/login');
  await page.getByLabel('Email').fill(ADMIN.email);
  await page.getByLabel('Password').fill(ADMIN.password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.waitForURL((u) => u.pathname !== '/login');
  await page.goto('/desk');
}

async function makeKey(page: import('@playwright/test').Page, name: string, scope: string) {
  await page.goto('/settings/org');
  await page.getByRole('tab', { name: 'API keys' }).click();
  await page.getByTestId('new-api-key').click();
  const dlg = page.getByRole('dialog');
  await dlg.getByLabel('Name').fill(name);
  await dlg.getByText(scope, { exact: true }).click();
  await dlg.getByText('Ada api project').click();
  await dlg.getByRole('button', { name: 'Create key' }).click();
  const shown = page.getByTestId('new-key-secret');
  await expect(shown).toBeVisible();
  const secret = (await shown.innerText()).trim();
  await page.getByRole('button', { name: 'Done' }).click();
  return secret;
}

test('setup: one key with ada:chat and one with only backlog:write', async ({ page }) => {
  await signIn(page);
  const proj = await page.request.post('/api/projects', {
    data: { key: 'ADA', name: 'Ada api project' },
    headers: { Origin: BASE_URL },
  });
  expect(proj.status(), await proj.text()).toBe(201);
  projectId = (await proj.json()).project.id;
  adaSecret = await makeKey(page, 'e2e-ada', 'ada:chat');
  plainSecret = await makeKey(page, 'e2e-plain', 'backlog:write');
});

test('a key without ada:chat is refused; never-list fields and denied paths are refused', async () => {
  const plain = await request.newContext({
    baseURL: BASE_URL,
    extraHTTPHeaders: { Authorization: `Bearer ${plainSecret}` },
  });
  const noScope = await plain.post('/api/v1/ada/messages', { data: { text: 'hi', intent: 'chat' } });
  expect(noScope.status()).toBe(403);
  expect(await noScope.text()).toContain('ada:chat');
  expect((await plain.get('/api/v1/ada/messages')).status()).toBe(403);

  const ada = await request.newContext({
    baseURL: BASE_URL,
    extraHTTPHeaders: { Authorization: `Bearer ${adaSecret}` },
  });
  const never = await ada.post('/api/v1/ada/messages', {
    data: { text: 'hi', intent: 'act', confirm: true, permission: 'x' },
  });
  const nt = await never.text();
  expect(never.status(), nt).toBe(403);
  expect(nt).toContain('never_by_key');
  // the denied Ada actions have no route at all
  for (const path of ['/api/v1/ceo/tasks', '/api/v1/ceo/permissions', '/api/v1/ceo/queue/decide']) {
    const r = await ada.post(path, { data: {} });
    expect(r.status(), path).toBe(404);
  }
});

test('a message is accepted once per Idempotency-Key and the thread is read back', async () => {
  const ada = await request.newContext({
    baseURL: BASE_URL,
    extraHTTPHeaders: { Authorization: `Bearer ${adaSecret}` },
  });
  const key = `e2e-ada-${Date.now()}`;
  const send = () =>
    ada.post('/api/v1/ada/messages', {
      data: { text: 'Hello Ada, please say hi', intent: 'chat' },
      headers: { 'Idempotency-Key': key },
    });
  const first = await send();
  const body1 = await first.text();
  // Ada can be off for a fresh organisation: the refusal is then the documented ada_off
  if (first.status() === 409) {
    expect(body1).toContain('ada_off');
    test.info().annotations.push({ type: 'note', description: 'Ada is off in this organisation' });
    return;
  }
  expect(first.status(), body1).toBe(202);
  const j1 = JSON.parse(body1);
  expect(j1.messageId).toBeTruthy();
  expect(j1.threadId).toBeTruthy();
  const second = await send();
  expect(second.status()).toBe(202);
  expect(JSON.parse(await second.text()).messageId).toBe(j1.messageId);

  const read = await ada.get('/api/v1/ada/messages');
  expect(read.status(), await read.text()).toBe(200);
  const data = (await read.json()).data as { id: string; body?: string }[];
  expect(data.filter((m) => m.id === j1.messageId)).toHaveLength(1);
});

test('the key chat in the web names the key, has no message box, and says revoked after revoke', async ({
  page,
}) => {
  // the organisation's built-in Ada, so the key can post to it
  execFileSync('pnpm', ['--filter', '@aom/server', 'exec', 'tsx', `${ROOT}/e2e/support/provision-ceo.ts`], {
    cwd: ROOT,
    env: { ...process.env, DATABASE_URL, AOM_NO_LEAN_TEAM: 'true' },
    stdio: 'pipe',
  });
  const ada = await request.newContext({
    baseURL: BASE_URL,
    extraHTTPHeaders: { Authorization: `Bearer ${adaSecret}` },
  });
  const sent = await ada.post('/api/v1/ada/messages', {
    data: { text: 'Banner check from the key', intent: 'chat' },
    headers: { 'Idempotency-Key': `e2e-banner-${Date.now()}` },
  });
  if (sent.status() === 409) {
    test.skip(true, 'Ada is off in this organisation');
    return;
  }
  expect(sent.status(), await sent.text()).toBe(202);
  const { threadId } = await sent.json();

  await signIn(page);
  const sendRequests: string[] = [];
  page.on('request', (r) => {
    if (r.method() === 'POST' && /message|send/i.test(r.url())) sendRequests.push(r.url());
  });
  await page.goto(`/chat/${threadId}`);
  const banner = page.getByTestId('key-chat-banner');
  await expect(banner).toContainText('e2e-ada');
  await expect(banner).toContainText('only through the API');
  await expect(page.getByTestId('key-chat-read-only')).toBeVisible();
  await expect(page.getByRole('textbox')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^send$/i })).toHaveCount(0);
  expect(sendRequests).toEqual([]);

  // revoke the key: the banner still names it and says revoked
  await page.goto('/settings/org');
  await page.getByRole('tab', { name: 'API keys' }).click();
  const row = page.getByTestId('api-keys').getByRole('listitem').filter({ hasText: 'e2e-ada' });
  await row.getByRole('button', { name: 'Revoke' }).click();
  await page.getByRole('button', { name: 'Revoke key' }).click();
  await expect(row).toContainText('revoked');
  await page.goto(`/chat/${threadId}`);
  await expect(page.getByTestId('key-chat-banner')).toContainText('e2e-ada');
  await expect(page.getByTestId('key-chat-banner')).toContainText('revoked');
  await expect(page.getByRole('textbox')).toHaveCount(0);
});
