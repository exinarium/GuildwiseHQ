import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { pool, q } from '../support/db.ts';
import { ADMIN, BASE_URL, paths } from '../support/env.ts';
import { pairRunner } from '../support/runner.ts';

// The per-computer maintenance permission is switched only on the computer; the organization's Settings (DevOps tab,
// Owner only) show it per computer, read-only, with a link to that computer's DevOps log.
test.describe.configure({ mode: 'serial' });

const OWNER = { email: 'maintowner@e2e.test', name: 'E2E MaintOwner', password: 'maintowner-password-12345' };

let api: APIRequestContext;
let page: Page;
let orgId: string;
let wsId: string;

test.beforeAll(async ({ browser }) => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  await inviteAndAccept(admin, OWNER);
  api = await apiAs(OWNER.email, OWNER.password);
  orgId = (await (await api.get('/api/org')).json()).id;
  page = await (await browser.newContext({ storageState: await api.storageState() })).newPage();
  const code = (await (await api.post('/api/workstations/pairing-codes', { data: {} })).json())
    .code as string;
  pairRunner(BASE_URL, code, 'Maint Box', paths.runnerHome('maint-box'));
  const list = (await (await api.get('/api/workstations')).json()).workstations as Array<{
    id: string;
    name: string;
  }>;
  wsId = list.find((w) => w.name === 'Maint Box')?.id as string;
  expect(wsId).toBeTruthy();
});
test.afterAll(async () => {
  await pool.end();
});

test('the API lists the computer as not reported, then On / Off as the runner reported it (read-only)', async () => {
  const get = async () =>
    (
      (await (await api.get('/api/org/maintenance')).json()) as {
        computers: Array<{ workstationId: string; on: boolean | null; ownedByMe: boolean }>;
      }
    ).computers.find((c) => c.workstationId === wsId);
  expect((await get())?.on).toBeNull();
  expect((await get())?.ownedByMe).toBe(true);
  await q(
    `UPDATE workstations SET safety_state = jsonb_build_object('maintenance', jsonb_build_object($1::text, true)) WHERE id=$2`,
    [orgId, wsId],
  );
  expect((await get())?.on).toBe(true);
  await q(
    `UPDATE workstations SET safety_state = jsonb_build_object('maintenance', jsonb_build_object($1::text, false)) WHERE id=$2`,
    [orgId, wsId],
  );
  expect((await get())?.on).toBe(false);
  // no write route: the grant cannot be switched from the server side
  for (const method of ['post', 'put', 'patch', 'delete'] as const) {
    const r = await api[method]('/api/org/maintenance', { data: { on: true } });
    expect([404, 405], `${method}`).toContain(r.status());
  }
});

test('org Settings DevOps tab shows the computer On, read-only, with a link to its DevOps log', async () => {
  await q(
    `UPDATE workstations SET safety_state = jsonb_build_object('maintenance', jsonb_build_object($1::text, true)) WHERE id=$2`,
    [orgId, wsId],
  );
  await page.goto('/settings/org?tab=devops');
  const tab = page.getByRole('tab', { name: 'DevOps commands' });
  if (await tab.count()) await tab.click();
  const row = page.getByTestId('maintenance-computer').filter({ hasText: 'Maint Box' });
  await expect(row).toBeVisible();
  await expect(row).toContainText('On');
  await expect(row.getByRole('button')).toHaveCount(0);
  await expect(row.getByRole('switch')).toHaveCount(0);
  await expect(row.getByRole('checkbox')).toHaveCount(0);
  await row.getByTestId('maintenance-devops-log').click();
  await expect(page).toHaveURL(new RegExp(`/settings/computers/${wsId}/devops-log`));
});

test('the row turns Off when the computer reports it off', async () => {
  await q(
    `UPDATE workstations SET safety_state = jsonb_build_object('maintenance', jsonb_build_object($1::text, false)) WHERE id=$2`,
    [orgId, wsId],
  );
  await page.goto('/settings/org?tab=devops');
  const tab = page.getByRole('tab', { name: 'DevOps commands' });
  if (await tab.count()) await tab.click();
  await expect(page.getByTestId('maintenance-computer').filter({ hasText: 'Maint Box' })).toContainText(
    'Off',
  );
});
