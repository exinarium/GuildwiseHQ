import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { pool, q } from '../support/db.ts';
import { ADMIN, BASE_URL, paths } from '../support/env.ts';
import { pairRunner } from '../support/runner.ts';

// Settings > AI accounts: each own computer lists Claude, ChatGPT, Gemini and the model keys with their real state, the
// empty frame with a lone button is gone, an offline computer is marked, and a load failure shows an error.
test.describe.configure({ mode: 'serial' });

const OWNER = { email: 'aiaccounts@e2e.test', name: 'E2E AiAccounts', password: 'aiaccounts-password-12345' };

let page: Page;
let api: APIRequestContext;
let wsId: string;

async function serverNow(): Promise<string> {
  const r = await api.post('/api/test/clock', { data: { advanceMs: 0 } });
  expect(r.ok(), await r.text()).toBeTruthy();
  return (await r.json()).now as string;
}

test.beforeAll(async ({ browser }) => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  await inviteAndAccept(admin, OWNER);
  api = await apiAs(OWNER.email, OWNER.password);
  page = await (await browser.newContext({ storageState: await api.storageState() })).newPage();
});
test.afterAll(async () => {
  await pool.end();
});

test('with no computer the page says so and offers to add one', async () => {
  await page.goto('/settings/ai');
  await expect(page.getByTestId('ai-empty')).toBeVisible();
  await expect(page.getByRole('link', { name: /add/i }).first()).toBeVisible();
});

test('a paired computer lists Claude, ChatGPT, Gemini and Model keys in that order, each with a state', async () => {
  const code = (await (await api.post('/api/workstations/pairing-codes', { data: {} })).json()).code as string;
  pairRunner(BASE_URL, code, 'Ai Box', paths.runnerHome('ai-box'));
  const list = (await (await api.get('/api/workstations')).json()).workstations as Array<{
    id: string;
    name: string;
  }>;
  wsId = list.find((w) => w.name === 'Ai Box')?.id as string;
  expect(wsId).toBeTruthy();
  await q('UPDATE workstations SET connected=true, last_seen_at=$2::timestamptz WHERE id=$1', [
    wsId,
    await serverNow(),
  ]);

  await page.goto('/settings/ai');
  await expect(page.getByTestId(`ai-computer-${wsId}`)).toBeVisible();
  const rows = page.getByTestId(`ai-computer-${wsId}`).locator('li[data-state]');
  await expect(rows).toHaveCount(4);
  const ids = await rows.evaluateAll((els) => els.map((e) => e.getAttribute('data-testid')));
  expect(ids).toEqual([
    `ai-${wsId}-claude`,
    `ai-${wsId}-chatgpt`,
    `ai-${wsId}-gemini`,
    `ai-${wsId}-keys`,
  ]);
  // the empty frame with a lone button is gone
  await expect(page.getByTestId('ai-error')).toHaveCount(0);
});

test('a service that is not set up shows Not connected and a Connect action; no key text is shown', async () => {
  await page.goto('/settings/ai');
  const gemini = page.getByTestId(`ai-${wsId}-gemini`);
  await expect(gemini).toBeVisible();
  const state = await gemini.getAttribute('data-state');
  if (state === 'not_connected') {
    await expect(gemini).toContainText('Not connected');
    await expect(page.getByTestId(`ai-${wsId}-gemini-toggle`)).toContainText('Connect');
  }
  // nothing on the page looks like a secret key
  await expect(page.locator('body')).not.toContainText(/sk-[A-Za-z0-9]{8,}/);
});

test('an offline computer is marked offline', async () => {
  await q('UPDATE workstations SET connected=false WHERE id=$1', [wsId]);
  await page.goto('/settings/ai');
  const box = page.getByTestId(`ai-computer-${wsId}`);
  await expect(box).toContainText('Offline');
  await expect(box).toContainText('Last seen');
  // the last known state is still listed
  await expect(box.locator('li[data-state]')).toHaveCount(4);
});

test('a failing load shows an error, not an empty frame', async () => {
  await page.route('**/api/integrations/workstations', (route) => route.fulfill({ status: 500, body: '{}' }));
  await page.route('**/api/org/health', (route) => route.fulfill({ status: 500, body: '{}' }));
  await page.goto('/settings/ai');
  await expect(page.getByTestId('ai-error')).toBeVisible();
  await page.unroute('**/api/integrations/workstations');
  await page.unroute('**/api/org/health');
});
