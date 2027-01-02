import { expect, test } from '@playwright/test';
import { storagePath } from '../support/api.ts';

// The 2.0 project page: four tabs with their own addresses, the Where it runs wording before going live, and the old
// project pages still reachable. Needs only the pairing spec (member, project TOY).
test.use({ storageState: storagePath('member') });

const TABS = [
  { id: 'project-tab-overview', label: 'Overview', path: /\/p\/TOY\/?$/ },
  { id: 'project-tab-board', label: 'Board', path: /\/p\/TOY\/board$/ },
  { id: 'project-tab-stack', label: 'Stack and tools', path: /\/p\/TOY\/stack$/ },
  { id: 'project-tab-where-it-runs', label: 'Where it runs', path: /\/p\/TOY\/where-it-runs$/ },
];

test('the four tabs show in order, each has its own address and a reload keeps it', async ({ page }) => {
  await page.goto('/p/TOY');
  for (const t of TABS) {
    const tab = page.getByTestId(t.id).first();
    await expect(tab).toBeVisible();
    await expect(tab).toHaveText(t.label);
    await tab.click();
    await expect(page).toHaveURL(t.path);
    await page.reload();
    await expect(page).toHaveURL(t.path);
    await expect(page.getByTestId(t.id).first()).toBeVisible();
  }
});

test('Where it runs asks for no hosting before Go live', async ({ page }) => {
  await page.goto('/p/TOY/where-it-runs');
  await expect(page.getByRole('heading', { name: 'Test copies' }).first()).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Live site' }).first()).toBeVisible();
  const text = (await page.locator('main').innerText()).toLowerCase();
  for (const word of ['domain', 'ssh', 'password', 'server address']) expect(text).not.toContain(word);
  await expect(page.locator('input')).toHaveCount(0);
});

test('Stack and tools opens, and the old project pages still open from More', async ({ page }) => {
  await page.goto('/p/TOY/stack');
  await expect(page.getByTestId('project-tab-stack').first()).toBeVisible();
  await page.getByTestId('project-more').first().getByRole('button').click();
  await page
    .getByRole('menuitem', { name: /backlog/i })
    .first()
    .click();
  await expect(page).toHaveURL(/\/p\/TOY\/backlog/);
});
