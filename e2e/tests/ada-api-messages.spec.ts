import { expect, request, test } from '@playwright/test';
import { ADMIN, BASE_URL } from '../support/env.ts';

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
