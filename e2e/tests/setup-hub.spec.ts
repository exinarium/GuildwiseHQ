import { expect, type Page, test } from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { pool, q } from '../support/db.ts';
import { ADMIN, BASE_URL, paths, runEmail } from '../support/env.ts';
import { addRepoRoot, killRunner, pairRunner, startRunner } from '../support/runner.ts';

// The setup hub at /start: a new organization lands there, each step links to its screen, the hub follows what is
// done without a reload and resumes at the first open step, and the all-done state and Home's card follow the four steps.
test.describe.configure({ mode: 'serial' });

const HUB = { email: runEmail('hubowner'), name: 'E2E HubOwner', password: 'hubowner-password-12345' };
const STEPS = ['computer', 'ai', 'code', 'project'] as const;
const row = (page: Page, id: string) => page.getByTestId(`hub-step-${id}`);

async function signIn(page: Page) {
  await page.goto('/login');
  await page.getByLabel('Email').fill(HUB.email);
  await page.getByLabel('Password').fill(HUB.password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
}

// /start opens by itself only on the first visit; later sign-ins land on Home, so open the hub on purpose.
async function signInAndOpenSetup(page: Page) {
  await signIn(page);
  await expect(page).not.toHaveURL(/\/login/);
  await page.goto('/start');
  await expect(page).toHaveURL(/\/start$/);
}

test.beforeAll(async () => {
  await inviteAndAccept(await apiAs(ADMIN.email, ADMIN.password), HUB);
});
test.afterAll(async () => {
  await pool.end();
});

test('a new organization lands on /start: four steps in order, the first one current, no shell around it', async ({
  page,
}) => {
  await signIn(page);
  await expect(page).toHaveURL(/\/start$/);
  await expect(page.getByRole('heading', { level: 1, name: 'Four steps to a working team' })).toBeVisible();
  const rows = page.locator('[data-testid^="hub-step-"]');
  const ids = await rows.evaluateAll((els) =>
    els.map((e) => (e.getAttribute('data-testid') ?? '').replace('hub-step-', '')),
  );
  expect(ids.slice(0, 4)).toEqual([...STEPS]);
  for (const id of STEPS) await expect(row(page, id)).toHaveAttribute('data-state', 'todo');
  await expect(row(page, 'computer')).toHaveAttribute('data-current', 'true');
  await expect(row(page, 'ai')).toHaveAttribute('data-current', 'false');
  await expect(page.getByText('What gets installed, and what stays with you')).toBeVisible();
  // the first-run frame has no sidebar
  await expect(page.getByRole('navigation', { name: 'Main' })).toHaveCount(0);
});

test('leaving the setup works and it does not come back by itself: logo, Go to Home, reload, a new browser', async ({
  page,
  browser,
}) => {
  await signInAndOpenSetup(page);
  // the logo (named Home) leads to the empty Home without a bounce back
  await page.getByRole('link', { name: 'Home' }).first().click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByTestId('home-empty')).toBeVisible();
  await expect(page.getByTestId('finish-setup-card')).toBeVisible();
  await page.reload();
  await expect(page.getByTestId('home-empty')).toBeVisible();
  await expect(page).not.toHaveURL(/\/start/);
  // Go to Home is there while setup is open
  await page.goto('/start');
  await page.getByTestId('hub-go-home').click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByTestId('home-empty')).toBeVisible();
  // the flag is stored with the person: a new browser lands on Home too
  const ctx = await browser.newContext();
  const p2 = await ctx.newPage();
  await signIn(p2);
  await expect(p2.getByTestId('home-empty')).toBeVisible();
  await expect(p2).not.toHaveURL(/\/start/);
  await ctx.close();
});

test('each step links to the screen that completes it', async ({ page }) => {
  await signInAndOpenSetup(page);
  const hrefs: Record<string, string> = {
    computer: '/settings/computers?add=1',
    ai: '/integrations?focus=claude-code',
    code: '/integrations?focus=github',
    project: '/new',
  };
  for (const [id, href] of Object.entries(hrefs)) {
    await expect(row(page, id)).toHaveAttribute('href', href);
  }
  await row(page, 'computer').click();
  await expect(page).toHaveURL(/\/settings\/computers\?add=1/);
  await expect(page.getByTestId('add-workstation')).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/\/start$/);
  await row(page, 'project').click();
  await expect(page).toHaveURL(/\/new$/);
  await page.getByRole('link', { name: 'Fill in the form yourself' }).click();
  await expect(page).toHaveURL(/\/projects\?new=1/);
  await expect(page.getByRole('form', { name: 'New project' })).toBeVisible();
  await page.goto('/start');
  await row(page, 'ai').click();
  await expect(page).toHaveURL(/\/integrations/);
  await page.goBack();
  await row(page, 'code').click();
  await expect(page).toHaveURL(/\/integrations/);
});

test('on a phone the project step opens the 2.0 page /new', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signInAndOpenSetup(page);
  await row(page, 'project').click();
  await expect(page).toHaveURL(/\/new$/);
  await expect(page.getByRole('link', { name: 'Fill in the form yourself' })).toBeVisible();
});

test('finishing steps updates the hub without a reload; a reload resumes at the first open step; no credentials in the response', async ({
  page,
}) => {
  await signInAndOpenSetup(page);
  // a marker on the window survives only while the page is not reloaded
  await page.evaluate(() => {
    (window as unknown as { __noReload: boolean }).__noReload = true;
  });

  // 1. the computer: pair a runner for this user
  const api = await apiAs(HUB.email, HUB.password);
  const code = (await (await api.post('/api/workstations/pairing-codes', { data: {} })).json())
    .code as string;
  pairRunner(BASE_URL, code, 'Hub Desktop', paths.runnerHome('hub'));
  addRepoRoot(paths.repoRoot, paths.runnerHome('hub'));
  startRunner({}, paths.runnerHome('hub'));
  await expect(row(page, 'computer')).toHaveAttribute('data-state', 'done', { timeout: 45_000 });
  await expect(row(page, 'computer')).toContainText('Hub Desktop');
  await expect(row(page, 'ai')).toHaveAttribute('data-current', 'true', { timeout: 30_000 });

  // reload: still on the first open step
  await page.reload();
  await expect(row(page, 'computer')).toHaveAttribute('data-state', 'done');
  await expect(row(page, 'ai')).toHaveAttribute('data-current', 'true');

  // 2. AI and 3. code, as the runner reports them
  await page.evaluate(() => {
    (window as unknown as { __noReload: boolean }).__noReload = true;
  });
  // stop the runner first: it would report its own runtimes over the ones set here
  killRunner('SIGKILL', paths.runnerHome('hub'));
  await q(
    `UPDATE workstations SET runtimes = $2::jsonb, git_connections = $3::jsonb
       WHERE user_id = (SELECT id FROM users WHERE email = $1)`,
    [
      HUB.email,
      JSON.stringify([
        { id: 'claude-code', version: '2.0.0', available: true, capabilities: [], auth: 'ok' },
      ]),
      JSON.stringify([
        {
          provider: 'github',
          host: 'github.com',
          state: 'connected',
          account: 'hub-octocat',
          method: 'cli',
          checkedAt: new Date().toISOString(),
        },
      ]),
    ],
  );
  await expect(row(page, 'ai')).toHaveAttribute('data-state', 'done', { timeout: 45_000 });
  await expect(row(page, 'ai')).toContainText('Claude');
  await expect(row(page, 'code')).toHaveAttribute('data-state', 'done', { timeout: 45_000 });
  await expect(row(page, 'code')).toContainText('GitHub');
  await expect(row(page, 'project')).toHaveAttribute('data-current', 'true');
  expect(await page.evaluate(() => (window as unknown as { __noReload?: boolean }).__noReload)).toBe(true);

  // the response carries labels only
  const body = JSON.stringify((await (await api.get('/api/setup-checklist')).json()).hub);
  for (const secret of ['configDir', 'cloneUrl', 'token', 'password', 'secret']) {
    expect(body.toLowerCase()).not.toContain(secret.toLowerCase());
  }

  // Help carries the same card: 3 of 4 while the project is open. Home itself sends this organization to /start.
  await page.goto('/help');
  await expect(page.getByTestId('finish-setup-card')).toBeVisible();
  await expect(page.getByTestId('finish-setup-count')).toContainText('3 of 4 steps done');
  await page.getByTestId('finish-setup-card').getByRole('link', { name: 'Continue' }).click();
  await expect(page).toHaveURL(/\/start$/);
  await expect(row(page, 'project')).toHaveAttribute('data-current', 'true');
  // Home stays Home: the empty Home with the card at 3 of 4 and the call to action, no redirect to /start
  await page.goto('/');
  await expect(page).not.toHaveURL(/\/start/);
  await expect(page.getByTestId('home-empty')).toBeVisible();
  await expect(page.getByTestId('finish-setup-card')).toContainText('3 of 4 steps done');
  await expect(page.getByRole('link', { name: 'Start your first project' })).toBeVisible();
});

test('all four done: the all-done state, no Finish setting up card, no redirect to /start', async ({
  page,
}) => {
  await signInAndOpenSetup(page);
  const api = await apiAs(HUB.email, HUB.password);
  const res = await api.post('/api/projects', { data: { key: 'HUB', name: 'Hub project' } });
  expect(res.status(), await res.text()).toBe(201);
  // the project appears on the open hub without a reload
  await expect(row(page, 'project')).toHaveAttribute('data-state', 'done', { timeout: 45_000 });
  await expect(page.getByRole('heading', { level: 1, name: 'You are set up.' })).toBeVisible();
  await expect(row(page, 'project')).toContainText('Hub project');

  // with a project but no code sign-in, Home shows the card at 3 of 4 and the sidebar line
  await q(
    `UPDATE workstations SET git_connections = '[]'::jsonb WHERE user_id = (SELECT id FROM users WHERE email = $1)`,
    [HUB.email],
  );
  await page.goto('/');
  await expect(page).not.toHaveURL(/\/start/);
  await expect(page.getByTestId('finish-setup-card')).toBeVisible();
  await expect(page.getByTestId('finish-setup-count')).toContainText('3 of 4 steps done');
  const setupLine = page.getByTestId('health-line').filter({ hasText: 'Setup not finished' }).first();
  await expect(setupLine).toBeVisible();
  // while setup is not finished the health line opens the setup hub, not the Settings overview
  await expect(setupLine).toHaveAttribute('href', '/start');
  await q(
    `UPDATE workstations SET git_connections = $2::jsonb WHERE user_id = (SELECT id FROM users WHERE email = $1)`,
    [
      HUB.email,
      JSON.stringify([
        {
          provider: 'github',
          host: 'github.com',
          state: 'connected',
          account: 'hub-octocat',
          method: 'cli',
          checkedAt: new Date().toISOString(),
        },
      ]),
    ],
  );
  await page.goto('/start');
  await expect(page.getByRole('heading', { level: 1, name: 'You are set up.' })).toBeVisible();

  await page.getByRole('link', { name: 'Go to Home' }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByTestId('finish-setup-card')).toHaveCount(0);
  await expect(page.getByTestId('health-line').filter({ hasText: 'Setup not finished' })).toHaveCount(0);
  // set up: the health line opens the "Is everything working?" overview
  await expect(page.getByTestId('health-line').first()).toHaveAttribute('href', '/settings');
  // the optional phone-and-watch step never keeps the card up; `/` goes to the board, not the hub
  await page.goto('/');
  await expect(page).not.toHaveURL(/\/start/);
  await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
});

test('an existing organization with a project is not redirected to /start', async ({ page }) => {
  await page.goto('/login');
  await page.getByLabel('Email').fill(ADMIN.email);
  await page.getByLabel('Password').fill(ADMIN.password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
  await page.goto('/');
  await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
  await expect(page).not.toHaveURL(/\/start/);
});
