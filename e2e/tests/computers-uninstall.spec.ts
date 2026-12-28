import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { pool } from '../support/db.ts';
import { ADMIN, BASE_URL, paths } from '../support/env.ts';
import { pairRunner } from '../support/runner.ts';

// The Computers page shows how to remove Guildwise from a computer: the guildwise-admin uninstall command per system
// (Linux, macOS, Windows with the dedicated WSL distribution), --instance for a named runner, a --dry-run line, the
// notes, and how to remove the desktop app. Standalone: one Owner with one paired mock computer (no runner process).
test.describe.configure({ mode: 'serial' });

const OWNER = {
  email: 'uninstaller@e2e.test',
  name: 'E2E Uninstaller',
  password: 'uninstaller-password-12345',
};

let page: Page;
let api: APIRequestContext;
let wsId: string;

test.beforeAll(async ({ browser }) => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  await inviteAndAccept(admin, OWNER);
  api = await apiAs(OWNER.email, OWNER.password);
  const code = (await (await api.post('/api/workstations/pairing-codes', { data: {} })).json())
    .code as string;
  pairRunner(BASE_URL, code, 'Uninstall Box', paths.runnerHome('uninstall-box'));
  const list = (await (await api.get('/api/workstations')).json()).workstations as Array<{
    id: string;
    name: string;
  }>;
  wsId = list.find((w) => w.name === 'Uninstall Box')?.id as string;
  expect(wsId).toBeTruthy();
  page = await (await browser.newContext({ storageState: await api.storageState() })).newPage();
});
test.afterAll(async () => {
  await pool.end();
});

const T = (name: string) => page.getByTestId(`${name}-${wsId}`);

async function open(): Promise<void> {
  await page.goto('/settings/computers');
  await page.getByTestId(`uninstall-${wsId}`).locator('summary').click();
  await expect(T('uninstall-notes')).toBeVisible();
}

test('the fold shows the Linux command, the dry-run line and the notes', async () => {
  await open();
  await page.getByTestId(`uninstall-system-${wsId}-linux`).click();
  await T('uninstall-instance').fill('');
  await expect(T('uninstall-command')).toHaveText('sudo /usr/local/lib/guildwise/guildwise-admin uninstall');
  await expect(T('uninstall-dry-run')).toHaveText(
    'sudo /usr/local/lib/guildwise/guildwise-admin uninstall --dry-run',
  );
  await expect(T('uninstall-copy')).toBeVisible();
  const notes = T('uninstall-notes');
  await expect(notes).toContainText(/administrator/i);
  await expect(notes).toContainText('on the Computers page');
  await expect(notes.getByRole('link', { name: /on the Computers page/ })).toHaveAttribute(
    'href',
    `/settings/computers#computer-${wsId}`,
  );
  await expect(notes).toContainText(/Homebrew/);
  await expect(notes).toContainText(/Docker Desktop/);
});

test('a named runner gets its own tools copy and --instance', async () => {
  await open();
  await page.getByTestId(`uninstall-system-${wsId}-linux`).click();
  await T('uninstall-instance').fill('team-b');
  await expect(T('uninstall-command')).toHaveText(
    'sudo /usr/local/lib/guildwise/team-b/guildwise-admin --instance team-b uninstall',
  );
  await expect(T('uninstall-dry-run')).toContainText('--instance team-b uninstall --dry-run');
  await T('uninstall-instance').fill('Bad Name!');
  await expect(T('uninstall-command')).toHaveCount(0);
});

test('macOS and Windows show their command and how to remove the app', async () => {
  await open();
  await page.getByTestId(`uninstall-system-${wsId}-macos`).click();
  await expect(T('uninstall-command')).toContainText('sudo /usr/local/lib/guildwise/');
  await expect(T('uninstall-app')).toContainText(/Applications/);
  await page.getByTestId(`uninstall-system-${wsId}-windows`).click();
  await expect(T('uninstall-command')).toContainText('wsl -d guildwise-runner -u root --');
  await expect(T('uninstall-command')).toContainText('uninstall');
  await expect(T('uninstall-windows')).toContainText('wsl --unregister guildwise-runner');
  await expect(T('uninstall-app')).toContainText(/Apps/);
});

test('on Windows a named runner shows the shared note, not wsl --unregister', async () => {
  await open();
  await page.getByTestId(`uninstall-system-${wsId}-windows`).click();
  await T('uninstall-instance').fill('team-b');
  await expect(T('uninstall-shared')).toBeVisible();
  await expect(T('uninstall-windows')).not.toContainText('wsl --unregister');
  await expect(page.getByTestId(`uninstall-unregister-${wsId}`)).toHaveCount(0);
  await T('uninstall-instance').fill('');
  await expect(T('uninstall-windows')).toContainText('wsl --unregister guildwise-runner');
  await expect(T('uninstall-shared')).toHaveCount(0);
});

test('the command boxes do not overflow a phone screen, and Read more opens the help section', async () => {
  await page.setViewportSize({ width: 375, height: 700 });
  await open();
  await page.getByTestId(`uninstall-system-${wsId}-windows`).click();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(1);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page
    .getByTestId(`uninstall-${wsId}`)
    .getByRole('link', { name: /read more/i })
    .click();
  await expect(page).toHaveURL(/\/help\/workstations-and-installer#uninstalling/);
  await expect(page.getByRole('heading', { name: 'Uninstalling' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Removing the Guildwise app' })).toBeVisible();
});

test('the Computers page help links to the Uninstalling section', async () => {
  await page.goto('/settings/computers');
  const link = page.locator('a[href*="workstations-and-installer#uninstalling"]').first();
  await expect(link).toHaveCount(1);
});
