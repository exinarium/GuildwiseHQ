import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { pool } from '../support/db.ts';
import { ADMIN, BASE_URL, paths } from '../support/env.ts';
import { pairRunner } from '../support/runner.ts';

// One Computers page: the old /workstations addresses (bookmarks, links in e-mails already sent) land on
// /settings/computers or its sub-pages and keep the query, the hash and the computer id.
test.describe.configure({ mode: 'serial' });

const OWNER = { email: 'redirector@e2e.test', name: 'E2E Redirector', password: 'redirector-password-12345' };

let page: Page;
let api: APIRequestContext;
let wsId: string;

test.beforeAll(async ({ browser }) => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  await inviteAndAccept(admin, OWNER);
  api = await apiAs(OWNER.email, OWNER.password);
  const code = (await (await api.post('/api/workstations/pairing-codes', { data: {} })).json())
    .code as string;
  pairRunner(BASE_URL, code, 'Redirect Box', paths.runnerHome('redirect-box'));
  const list = (await (await api.get('/api/workstations')).json()).workstations as Array<{
    id: string;
    name: string;
  }>;
  wsId = list.find((w) => w.name === 'Redirect Box')?.id as string;
  expect(wsId).toBeTruthy();
  page = await (await browser.newContext({ storageState: await api.storageState() })).newPage();
});
test.afterAll(async () => {
  await pool.end();
});

test('/workstations lands on the Computers page, which has Retire and the checks block', async () => {
  await page.goto('/workstations');
  await expect(page).toHaveURL(/\/settings\/computers$/);
  await expect(page.getByRole('button', { name: 'Show details of Redirect Box' })).toBeVisible();
  await page.getByRole('button', { name: 'Show details of Redirect Box' }).click();
  await expect(page.getByRole('button', { name: /^Retire/ }).first()).toBeVisible();
});

test('?open=<id> and the hash survive the redirect', async () => {
  await page.goto(`/workstations?open=${wsId}#computer-${wsId}`);
  await expect(page).toHaveURL(new RegExp(`/settings/computers\\?open=${wsId}#computer-${wsId}$`));
  await expect(page.getByRole('button', { name: 'Hide details of Redirect Box' })).toBeVisible();
});

test('old sub-paths land on the matching sub-page of the Computers page', async () => {
  for (const sub of ['approvals', 'devops-log', 'integrations']) {
    await page.goto(`/workstations/${wsId}/${sub}`);
    await expect(page, sub).toHaveURL(new RegExp(`/settings/computers/${wsId}/${sub}$`));
  }
});

test('?add=1 and ?devopsRequest survive the redirect', async () => {
  await page.goto('/workstations?add=1');
  await expect(page).toHaveURL(/\/settings\/computers\?add=1$/);
  const id = '00000000-0000-4000-8000-000000000001';
  await page.goto(`/workstations?devopsRequest=${id}`);
  await expect(page).toHaveURL(new RegExp(`/settings/computers\\?devopsRequest=${id}$`));
});
