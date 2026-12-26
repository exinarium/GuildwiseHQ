import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { apiAs } from '../support/api.ts';
import { pool } from '../support/db.ts';
import { ADMIN } from '../support/env.ts';

// The CEO policy has two document classes: "file a document" (default decide) and "document approval" (default recommend).
// The owner sees them on the Authority tab, a change is saved and a reset restores the defaults.
test.describe.configure({ mode: 'serial' });

let page: Page;
let api: APIRequestContext;

test.beforeAll(async ({ browser }) => {
  api = await apiAs(ADMIN.email, ADMIN.password);
  page = await (
    await browser.newContext({
      storageState: await api.storageState(),
      viewport: { width: 1280, height: 900 },
    })
  ).newPage();
});
test.afterAll(async () => {
  await pool.end();
});

const policy = async () => (await (await api.get('/api/ceo/policy')).json()).policy as any;

test('the policy has the document classes with their defaults', async () => {
  const reset = await api.post('/api/ceo/policy/reset');
  expect(reset.status(), await reset.text()).toBe(200);
  const p = await policy();
  expect(p.classes['document.file'].mode).toBe('decide');
  expect(p.classes['document.approve'].mode).toBe('recommend');
});

test('the Authority tab lists both document classes', async () => {
  await page.goto('/org/ceo?tab=authority');
  await expect(page.getByTestId('ceo-class-document.file')).toBeVisible();
  await expect(page.getByTestId('ceo-class-document.approve')).toBeVisible();
  await expect(page.getByTestId('ceo-class-document.approve')).toContainText('Approve documents');
});

test('document approval can be set to decide, is saved, and reset restores recommend', async () => {
  const p = await policy();
  p.classes['document.approve'] = { mode: 'decide' };
  const put = await api.put('/api/ceo/policy', { data: { policy: p } });
  expect(put.status(), await put.text()).toBe(200);
  expect((await policy()).classes['document.approve'].mode).toBe('decide');

  const reset = await api.post('/api/ceo/policy/reset');
  expect(reset.status()).toBe(200);
  const after = await policy();
  expect(after.classes['document.approve'].mode).toBe('recommend');
  expect(after.classes['document.file'].mode).toBe('decide');
});

// A reset after the owner took the working-branch hand-over back is one confirmation and succeeds.
test('reset after taking back the working branch: one confirmation, no error, delegation restored', async () => {
  const reset0 = await api.post('/api/ceo/policy/reset');
  expect(reset0.status(), await reset0.text()).toBe(200);
  const base = await policy();
  expect(base.delegated).toContain('working_branch');

  await page.goto('/org/ceo?tab=authority');
  const row = page.getByTestId('ceo-reserved');
  await page.getByRole('button', { name: /Take back: Choosing which branch/ }).click();
  await page.getByTestId('ceo-policy-save').click();
  await expect(page.getByTestId('ceo-policy-version')).toContainText(`Policy version ${base.version + 1}`);
  expect((await policy()).delegated).not.toContain('working_branch');
  await expect(row).toContainText('You decide');

  await page.getByRole('button', { name: 'Reset to defaults' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByTestId('ceo-reset-delegations')).toContainText('Choosing which branch');
  await dialog.getByRole('button', { name: 'Reset', exact: true }).click();
  await expect(page.getByTestId('ceo-policy-version')).toContainText(`Policy version ${base.version + 2}`);
  await expect(page.getByRole('alert')).toHaveCount(0);
  expect((await policy()).delegated).toContain('working_branch');

  // a following edit does not hit delegation_unconfirmed
  const p = await policy();
  p.classes['document.approve'] = { mode: 'decide' };
  const put = await api.put('/api/ceo/policy', { data: { policy: p } });
  expect(put.status(), await put.text()).toBe(200);
});

test('reset API: explicit confirmDelegation:false is still refused, with a body true succeeds', async () => {
  const p = await policy();
  const taken = { ...p, delegated: p.delegated.filter((k: string) => k !== 'working_branch') };
  const put = await api.put('/api/ceo/policy', { data: { policy: taken } });
  expect(put.status(), await put.text()).toBe(200);
  const refused = await api.post('/api/ceo/policy/reset', { data: { confirmDelegation: false } });
  expect(refused.status()).toBe(409);
  const body = await refused.json();
  expect(body?.error?.code ?? body?.code).toBe('delegation_unconfirmed');
  const ok = await api.post('/api/ceo/policy/reset', { data: { confirmDelegation: true } });
  expect(ok.status(), await ok.text()).toBe(200);
  expect((await policy()).delegated).toContain('working_branch');
});
