import { type Browser, expect, type Page, test } from '@playwright/test';
import { apiAs } from '../support/api.ts';
import { ADMIN } from '../support/env.ts';

// The 2.0 navigation shell: a short main menu (Home, Desk, Projects, Team, Business: Journeys and Apps & forms),
// the health line and Settings; every other page sits under Settings > More pages and in the command palette.
// The owner of the e2e organization signs in with an API session, so the spec needs only the seeded accounts.

async function signedIn(browser: Browser, viewport: { width: number; height: number }): Promise<Page> {
  const state = await (await apiAs(ADMIN.email, ADMIN.password)).storageState();
  const ctx = await browser.newContext({ viewport, storageState: state });
  return ctx.newPage();
}

const MOVED_PAGES: { id: string; url: string }[] = [
  { id: 'workstations', url: '/settings/computers' },
  { id: 'intake', url: '/intake' },
  { id: 'discovery', url: '/discovery' },
  { id: 'boardroom', url: '/boardroom' },
  { id: 'schedules', url: '/automations' },
  { id: 'org-chart', url: '/org-chart' },
  { id: 'org', url: '/org' },
  { id: 'releases', url: '/delivery/releases' },
  { id: 'integrations', url: '/integrations' },
  { id: 'metrics', url: '/metrics' },
  { id: 'costs', url: '/costs' },
  { id: 'organization', url: '/settings/org' },
  { id: 'interests', url: '/interests' },
  { id: 'ledger', url: '/ledger' },
  { id: 'documents', url: '/documents' },
  { id: 'vaults', url: '/settings/vaults' },
  { id: 'capabilities', url: '/settings/capabilities' },
  { id: 'help', url: '/help' },
];

test('the desktop sidebar lists Home, Desk, Projects, Team, Business, the health line and Settings, and no Workstations box', async ({
  browser,
}) => {
  const page = await signedIn(browser, { width: 1280, height: 800 });
  await page.goto('/desk');
  const side = page.getByRole('complementary');
  const nav = page.getByRole('navigation', { name: 'Main' });
  await expect(nav).toBeVisible();
  const names = await nav
    .getByRole('link')
    .evaluateAll((els) => els.map((e) => (e.textContent ?? '').trim()));
  // the Desk entry may carry a count; the rest are exact
  expect(names.map((n) => n.replace(/\d+$/, '').trim())).toEqual([
    'Home',
    'Desk',
    'Projects',
    'Team',
    'Journeys',
    'Apps & forms',
  ]);
  await expect(nav.getByText('Business', { exact: true })).toBeVisible();
  await expect(page.getByTestId('health-line')).toBeVisible();
  await expect(page.getByTestId('nav-settings')).toBeVisible();
  // top to bottom: main menu, health line, Settings
  const y = async (id: string) => (await page.getByTestId(id).boundingBox())?.y ?? -1;
  const navBox = await nav.boundingBox();
  expect(navBox).toBeTruthy();
  expect(await y('health-line')).toBeGreaterThan((navBox?.y ?? 0) + (navBox?.height ?? 0) - 1);
  expect(await y('nav-settings')).toBeGreaterThan(await y('health-line'));
  // the old entries are gone from the sidebar at this width
  for (const gone of ['Workstations', 'Computers', 'Backlog', 'Intake', 'Releases', 'Ledger', 'Vaults'])
    await expect(side.getByRole('link', { name: gone, exact: true })).toHaveCount(0);
  await expect(page.getByTestId('workstations-badge')).toHaveCount(0);
  await expect(page.getByTestId('setup-widget')).toHaveCount(0);
  await page.context().close();
});

test('the active entry follows the route: top-level pages, project pages (Projects) and moved pages (Settings)', async ({
  browser,
}) => {
  const page = await signedIn(browser, { width: 1280, height: 800 });
  const current = async () =>
    page.locator('aside [aria-current="page"], [data-testid="nav-settings"][aria-current="page"]');
  const expectOnly = async (testId: string) => {
    await expect(page.getByTestId(testId)).toHaveAttribute('aria-current', 'page');
    await expect(await current()).toHaveCount(1);
  };
  await page.goto('/desk');
  await expect(page.getByTestId('nav-settings')).toBeVisible();
  await expect(page.locator('[data-tour="nav-desk"]')).toHaveAttribute('aria-current', 'page');
  await page.goto('/projects');
  await expect(page.locator('[data-tour="nav-projects"]')).toHaveAttribute('aria-current', 'page');
  await page.goto('/agents');
  await expectOnly('nav-team');
  await page.goto('/journeys');
  await expect(page.locator('[data-tour="nav-journeys"]')).toHaveAttribute('aria-current', 'page');
  await page.goto('/forms');
  await expectOnly('nav-forms');
  await page.goto('/settings');
  await expectOnly('nav-settings');
  // a page that moved to Settings lights Settings
  await page.goto('/settings/computers');
  await expectOnly('nav-settings');
  await page.goto('/ledger');
  await expectOnly('nav-settings');
  await page.context().close();
});

test('Settings > More pages opens every page that left the sidebar, and each old URL still opens', async ({
  browser,
}) => {
  const page = await signedIn(browser, { width: 1280, height: 800 });
  const crashed = page.getByText('Something went wrong');
  for (const { id, url } of MOVED_PAGES) {
    await page.goto('/settings/more');
    const link = page.getByTestId(`settings-link-${id}`);
    await expect(link, id).toBeVisible();
    await link.click();
    await expect(page.locator('main'), id).toBeVisible();
    await expect(page, id).toHaveURL(new RegExp(`${url.replace(/\//g, '\\/')}(\\?.*)?$`));
    await expect(crashed, id).toHaveCount(0);
    // the old URL, opened directly
    await page.goto(url);
    await expect(page.locator('main'), `${id} direct`).toBeVisible();
    await expect(page, `${id} direct`).toHaveURL(new RegExp(`${url.replace(/\//g, '\\/')}(\\?.*)?$`));
    await expect(crashed, `${id} direct`).toHaveCount(0);
  }
  // older deep links that are not a link of their own
  for (const url of ['/org/workflows', '/hr']) {
    await page.goto(url);
    await expect(page.locator('main'), url).toBeVisible();
    await expect(crashed, url).toHaveCount(0);
    await expect(page.getByText('Page not found'), url).toHaveCount(0);
  }
  // Workstations is called Computers, first among the pages of its group
  await page.goto('/settings/more');
  await expect(page.getByTestId('settings-link-workstations')).toContainText('Computers');
  await page.context().close();
});

test('the command palette finds the new destinations and the moved pages by their new and their old names', async ({
  browser,
}) => {
  const page = await signedIn(browser, { width: 1280, height: 800 });
  await page.goto('/desk');
  // the shortcut is listened for by the shell, which mounts once the session is loaded
  await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
  // The desk has its own Sort select once it holds items: address the search field inside the palette.
  const search = page.getByTestId('command-palette').getByRole('combobox');
  const find = async (query: string, option: string) => {
    await page.keyboard.press('Control+k');
    await expect(page.getByTestId('command-palette')).toBeVisible();
    await search.fill(query);
    await expect(page.getByRole('option', { name: new RegExp(option, 'i') }).first(), query).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('command-palette')).toBeHidden();
  };
  await find('Home', 'Home');
  await find('Team', 'Team');
  await find('Agents', 'Team'); // the old name
  await find('Apps', 'Apps');
  await find('Forms', 'Apps'); // the old name
  await find('Computers', 'Computers');
  await find('Workstations', 'Computers'); // the old name
  await find('Journeys', 'Journeys');
  await find('Ledger', 'Ledger');
  await find('Settings', 'Settings');
  // choosing one goes there
  await page.keyboard.press('Control+k');
  await expect(page.getByTestId('command-palette')).toBeVisible();
  await search.fill('Workstations');
  await page
    .getByRole('option', { name: /Computers/i })
    .first()
    .click();
  await expect(page).toHaveURL(/\/settings\/computers/);
  await page.context().close();
});

test('the tablet rail shows icons with a tooltip carrying each label', async ({ browser }) => {
  const page = await signedIn(browser, { width: 900, height: 800 });
  // a fresh page for each entry: a tooltip that was open stays on screen for a moment after the pointer leaves
  const tipOf = async (label: string, entry: (p: Page) => ReturnType<Page['locator']>) => {
    await page.goto('/desk');
    await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
    await entry(page).hover();
    await expect(page.getByRole('tooltip').first(), label).toHaveText(label);
  };
  for (const label of ['Home', 'Desk', 'Projects', 'Team', 'Journeys', 'Apps & forms'])
    await tipOf(label, (p) =>
      p.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: new RegExp(`^${label}`) }),
    );
  await tipOf('Settings', (p) => p.getByTestId('nav-settings'));
  // the health line is in the rail too, its tooltip says the state in words
  await page.goto('/desk');
  await page.getByTestId('health-line').hover();
  await expect(page.getByRole('tooltip').first()).not.toHaveText('');
  await page.context().close();
});

test('a failed computers fetch shows the failed health state, and navigation keeps working', async ({
  browser,
}) => {
  const page = await signedIn(browser, { width: 1280, height: 800 });
  await page.route('**/api/workstations', (route) =>
    route.request().method() === 'GET' ? route.fulfill({ status: 500, body: '{}' }) : route.continue(),
  );
  await page.goto('/desk');
  await expect(page.getByTestId('health-line')).toHaveAttribute('data-state', 'failed', { timeout: 30_000 });
  await page.locator('[data-tour="nav-projects"]').click();
  await expect(page).toHaveURL(/\/projects/);
  await page.getByTestId('nav-settings').click();
  await page.goto('/settings/more');
  await expect(page.getByTestId('more-pages')).toBeVisible();
  await page.context().close();
});

test('on a phone the tab bar has Home, Projects, Ada, Desk, Team and the plus button, and the menu button opens the full menu', async ({
  browser,
}) => {
  const page = await signedIn(browser, { width: 390, height: 844 });
  await page.goto('/desk');
  const bar = page.getByTestId('mobile-tabbar');
  await expect(bar).toBeVisible();
  const ids = await bar
    .locator('[data-testid^="tab-"]')
    .evaluateAll((els) => els.map((e) => e.getAttribute('data-testid') ?? ''));
  expect(ids.filter((i) => !i.endsWith('-badge') && !i.endsWith('-working'))).toEqual([
    'tab-home',
    'tab-projects',
    'tab-ada',
    'tab-desk',
    'tab-team',
    'tab-new',
  ]);
  await page.getByTestId('tab-new').click();
  await expect(page.getByTestId('new-chooser')).toBeVisible();
  await page.keyboard.press('Escape');
  await page.getByTestId('mobile-menu').click();
  const menu = page.getByRole('dialog', { name: 'Main menu' });
  await expect(menu).toBeVisible();
  await expect(menu.getByRole('link', { name: 'Settings' })).toBeVisible();
  await expect(menu.getByTestId('health-line')).toBeVisible();
  await page.context().close();
});
