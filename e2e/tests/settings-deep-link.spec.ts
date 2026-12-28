import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { q, waitFor } from '../support/db.ts';
import { ADMIN, BASE_URL, paths } from '../support/env.ts';
import { pairRunner, startRunner } from '../support/runner.ts';

// Deep links into Settings > AI accounts and Settings > Code hosting on a slow network: the row a link names chooses
// Connect or Manage only once its state has loaded, so a connected account never opens the Connect dialog. The computer
// has a live mock runner, so a Connect step does open its dialog (as it does for a real person).
test.describe.configure({ mode: 'serial' });

const OWNER = { email: 'deeplink@e2e.test', name: 'E2E DeepLink', password: 'deeplink-password-12345' };
const HOME = paths.runnerHome('deep-link');

let api: APIRequestContext;
let page: Page;
let wsId: string;

/** Holds every response of `pattern` back for `ms`, like a slow network. */
const slow = (pattern: string, ms: number) =>
  page.route(pattern, async (route) => {
    await new Promise((r) => setTimeout(r, ms));
    await route.continue().catch(() => {});
  });

test.beforeAll(async ({ browser }) => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  await inviteAndAccept(admin, OWNER);
  api = await apiAs(OWNER.email, OWNER.password);
  page = await (await browser.newContext({ storageState: await api.storageState() })).newPage();
  const code = (await (await api.post('/api/workstations/pairing-codes', { data: {} })).json())
    .code as string;
  pairRunner(BASE_URL, code, 'Deep Link Box', HOME);
  startRunner({}, HOME);
  const ws = await waitFor(
    'runner connected',
    async () => (await (await api.get('/api/workstations')).json()).workstations as any[],
    (w) => w[0]?.connected === true,
    30_000,
  );
  wsId = ws[0].id;
});

test('AI accounts: a link to a connected Claude waits for its state and opens Manage, never the Connect dialog', async () => {
  await q('UPDATE workstations SET runtimes=$2::jsonb WHERE id=$1', [
    wsId,
    JSON.stringify([
      { id: 'mock', version: '1', available: true, capabilities: ['shell', 'edit', 'web'] },
      {
        id: 'claude-code',
        version: '1',
        available: true,
        capabilities: [],
        sandbox: 'enforced',
        accounts: [
          {
            key: 'main',
            main: true,
            source: 'config_dir',
            email: 'deeplink@example.test',
            plan: 'claude_max',
            planFacts: { type: 'max', tier: 'default_claude_max_5x' },
            login: 'ok',
            usage: 'ok',
          },
        ],
      },
    ]),
  ]);
  await slow('**/api/workstations/*/ai-runtimes', 3000);
  await page.goto(`/settings/ai?computer=${wsId}&service=claude-code`);
  const row = page.getByTestId(`ai-${wsId}-claude`);
  await expect(row).toHaveAttribute('data-state', 'connected', { timeout: 15_000 });
  await expect(page.getByTestId(`ai-${wsId}-claude-toggle`)).toHaveText('Hide');
  await expect(row).toContainText('deeplink@example.test');
  await expect(page.getByTestId('account-plan-line').first()).toContainText('Claude Max 5x');
  // the row stays in Manage over a few refreshes: no Connect dialog covers it, and the plan can be changed
  await page.waitForTimeout(4000);
  await expect(page.getByTestId('connect-dialog-claude-code')).toHaveCount(0);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.getByTestId('change-plan').first().click();
  await expect(page.getByTestId('plan-picker')).toBeVisible();
  await page.unroute('**/api/workstations/*/ai-runtimes');
});

test('Code hosting: a link to a connected GitLab waits for its state and opens Manage, never the Connect dialog', async () => {
  const now = new Date().toISOString();
  await q('UPDATE workstations SET git_connections=$2::jsonb WHERE id=$1', [
    wsId,
    JSON.stringify([
      {
        provider: 'gitlab',
        host: 'gitlab.com',
        state: 'connected',
        account: 'deeplink-octo',
        method: 'cli',
        checkedAt: now,
      },
    ]),
  ]);
  await slow('**/api/workstations', 3000);
  await page.goto(`/settings/code?computer=${wsId}&service=gitlab`);
  const gitlab = page.getByTestId(`code-${wsId}-gitlab`);
  await expect(gitlab).toHaveAttribute('data-state', 'connected', { timeout: 15_000 });
  await expect(page.getByTestId(`code-${wsId}-gitlab-toggle`)).toHaveText('Hide');
  await expect(gitlab).toContainText('deeplink-octo');
  await page.waitForTimeout(4000);
  await expect(page.getByTestId('connect-dialog-gitlab')).toHaveCount(0);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.unroute('**/api/workstations');
});

test('Code hosting: a link to a GitLab that is not set up opens the Connect dialog once its state is known', async () => {
  await q('UPDATE workstations SET git_connections=$2::jsonb WHERE id=$1', [wsId, '[]']);
  await slow('**/api/workstations', 3000);
  await page.goto(`/settings/code?computer=${wsId}&service=gitlab`);
  const gitlab = page.getByTestId(`code-${wsId}-gitlab`);
  await expect(page.getByTestId('connect-dialog-gitlab')).toBeVisible({ timeout: 15_000 });
  await expect(gitlab).toHaveAttribute('data-state', 'not_connected');
  await expect(page.getByTestId(`code-${wsId}-gitlab-toggle`)).toHaveText('Hide');
  await page.unroute('**/api/workstations');
});

test('a click while the state is loading wins: the row does not open by itself afterwards', async () => {
  await slow('**/api/workstations', 4000);
  await page.goto(`/settings/code?computer=${wsId}&service=gitlab`);
  const toggle = page.getByTestId(`code-${wsId}-gitlab-toggle`);
  await expect(toggle).toHaveText('Connect');
  await toggle.click();
  await expect(toggle).toHaveText('Hide');
  // the person closes what they opened; once the computers list arrives nothing opens again
  await page.keyboard.press('Escape');
  if ((await toggle.textContent()) === 'Hide') await toggle.click();
  await expect(toggle).not.toHaveText('Hide');
  await page.waitForTimeout(6000);
  await expect(toggle).not.toHaveText('Hide');
  await expect(page.getByTestId('connect-dialog-gitlab')).toHaveCount(0);
  await page.unroute('**/api/workstations');
});
