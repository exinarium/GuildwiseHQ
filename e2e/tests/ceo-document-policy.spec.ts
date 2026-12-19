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
