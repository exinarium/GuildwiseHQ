import { execFileSync } from 'node:child_process';
import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { ADMIN, DATABASE_URL, ROOT } from '../support/env.ts';

// The owner renames the CEO on the Team page; the new name shows on the Team page and the CEO page without a reload.
// Standalone: its own Owner with the built-in CEO of its organization.
test.describe.configure({ mode: 'serial' });

const OWNER = {
  email: 'ceorename-owner@e2e.test',
  name: 'E2E RenameOwner',
  password: 'renameowner-password-12345',
};
const NEW_NAME = 'Morgana';

let owner: APIRequestContext;
let page: Page;
let oldName: string;

test('setup: an Owner with the built-in CEO', async ({ browser }) => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  await inviteAndAccept(admin, OWNER);
  execFileSync('pnpm', ['--filter', '@aom/server', 'exec', 'tsx', `${ROOT}/e2e/support/provision-ceo.ts`], {
    cwd: ROOT,
    env: { ...process.env, DATABASE_URL, AOM_NO_LEAN_TEAM: 'true' },
    stdio: 'pipe',
  });
  owner = await apiAs(OWNER.email, OWNER.password);
  const ceo = ((await (await owner.get('/api/agents')).json()).agents as any[]).find(
    (a) => a.roleKey === 'ceo',
  );
  expect(ceo, 'the organization has its CEO').toBeTruthy();
  oldName = ceo.name as string;
  page = await (await browser.newContext({ storageState: await owner.storageState() })).newPage();
});

test('the owner renames the CEO on the Team page and sees the name at once on Team and the CEO page', async () => {
  await page.goto('/team');
  await expect(page.getByTestId('team-ceo-rename')).toBeVisible();
  await page.getByTestId('team-ceo-rename').click();
  await page.getByTestId('team-ceo-rename-input').fill('   ');
  await expect(page.getByTestId('team-ceo-rename-save')).toBeDisabled();
  await page.getByTestId('team-ceo-rename-input').fill(`  ${NEW_NAME}  `);
  await page.getByTestId('team-ceo-rename-save').click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  // no reload: the Team page shows the new name
  await expect(page.getByTestId('team-page')).toContainText(NEW_NAME);
  const agents = (await (await owner.get('/api/agents')).json()).agents as any[];
  expect(agents.find((a) => a.roleKey === 'ceo').name, 'trimmed and saved').toBe(NEW_NAME);
  // the CEO page, reached by navigating inside the app
  await page.goto('/org/ceo');
  await expect(page.locator('main')).toContainText(NEW_NAME);
  if (oldName !== NEW_NAME) await expect(page.locator('main')).not.toContainText(oldName);
});

test('the server rejects an empty name and a name that is too long', async () => {
  for (const name of ['   ', 'x'.repeat(61)]) {
    const res = await owner.put('/api/ceo/name', { data: { name } });
    expect(res.status(), await res.text()).toBe(400);
  }
  const res = await owner.put('/api/ceo/name', { data: { name: ` ${NEW_NAME}2 ` } });
  expect(res.ok(), await res.text()).toBeTruthy();
  const agents = (await (await owner.get('/api/agents')).json()).agents as any[];
  expect(agents.find((a) => a.roleKey === 'ceo').name).toBe(`${NEW_NAME}2`);
});
