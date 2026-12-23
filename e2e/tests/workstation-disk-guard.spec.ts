import { expect, type Page, test } from '@playwright/test';
import { apiAs } from '../support/api.ts';
import { waitFor } from '../support/db.ts';
import { ADMIN, BASE_URL, paths } from '../support/env.ts';
import { addRepoRoot, pairRunner, startRunner } from '../support/runner.ts';

// The low-disk guard: limits above the real free space put the workstation in the warning and stop states; the owner gets
// one Desk item, the Workstations page says new shifts are paused, and resetting to the defaults lifts both.
test.describe.configure({ mode: 'serial' });

const HOME = `${paths.runnerData}-disk`;
const NAME = 'Disk Box';
type Api = Awaited<ReturnType<typeof apiAs>>;
let api: Api;
let page: Page;
let wsId = '';

const ws = async () =>
  ((await (await api.get('/api/workstations')).json()).workstations as any[]).find((w) => w.id === wsId);
const diskItems = async () =>
  ((await (await api.get('/api/desk')).json()).items as any[]).filter((i) =>
    JSON.stringify(i).includes(`Low disk space on ${NAME}`),
  );

test.beforeAll(async ({ browser }) => {
  api = await apiAs(ADMIN.email, ADMIN.password);
  page = await (
    await browser.newContext({ storageState: await api.storageState(), baseURL: BASE_URL })
  ).newPage();
});

test('setup: a paired mock workstation reports its disk', async () => {
  const code = (await (await api.post('/api/workstations/pairing-codes', { data: {} })).json())
    .code as string;
  pairRunner(BASE_URL, code, NAME, HOME);
  addRepoRoot(paths.repoRoot, HOME);
  startRunner({}, HOME);
  const list = await waitFor(
    'runner connected',
    async () =>
      ((await (await api.get('/api/workstations')).json()).workstations as any[]).filter(
        (w) => w.name === NAME,
      ),
    (w) => w[0]?.connected === true,
    30_000,
  );
  wsId = list[0].id;
  expect((await diskItems()).length).toBe(0);
});

test('invalid limits are rejected with a plain message (API)', async () => {
  for (const data of [
    { warnGb: 10, stopGb: 10 },
    { warnGb: 5, stopGb: 20 },
    { warnGb: 20, stopGb: -1 },
    { warnGb: 'abc', stopGb: 5 },
  ]) {
    const r = await api.put(`/api/workstations/${wsId}/disk-limits`, { data });
    expect(r.status(), JSON.stringify(data)).toBeGreaterThanOrEqual(400);
    expect(r.status()).toBeLessThan(500);
  }
});

test('invalid limits are rejected in the editor with a message', async () => {
  await page.goto('/workstations');
  await page.getByRole('button', { name: `Show details of ${NAME}` }).click();
  const form = page.getByTestId(`workstation-${NAME}`).getByTestId('computer-disk-limits');
  await expect(form).toBeVisible({ timeout: 30_000 });
  await form.getByLabel('Warn below (GB)').fill('10');
  await form.getByLabel('Stop below (GB)').fill('10');
  await form.getByRole('button', { name: 'Save' }).click();
  await expect(form.getByTestId('computer-disk-limits-error')).toBeVisible();
  await form.getByLabel('Warn below (GB)').fill('abc');
  await form.getByRole('button', { name: 'Save' }).click();
  await expect(form.getByTestId('computer-disk-limits-error')).toContainText('numbers');
});

test('limits above the free space: one Desk item, and the card says shifts are paused', async () => {
  const r = await api.put(`/api/workstations/${wsId}/disk-limits`, { data: { warnGb: 9000, stopGb: 8000 } });
  expect(r.status(), await r.text()).toBeLessThan(300);
  const items = await waitFor('one low-disk desk item', diskItems, (i) => i.length >= 1, 90_000);
  expect(items.length).toBe(1);
  expect(JSON.stringify(items[0])).toMatch(/free/);
  const w = await waitFor('paused state', ws, (x) => x?.disk?.state === 'paused', 60_000);
  expect(w.disk.freeBytes).toBeGreaterThan(0);
  await page.goto('/workstations');
  await expect(page.getByTestId(`workstation-${NAME}`).getByTestId('workstation-disk-paused')).toContainText(
    'Not starting new shifts: low disk space',
    { timeout: 30_000 },
  );
  // a repeated report does not add a second item
  await page.waitForTimeout(5_000);
  expect((await diskItems()).length).toBe(1);
});

test('defaults restore: the pause line goes and the Desk item closes', async () => {
  const r = await api.put(`/api/workstations/${wsId}/disk-limits`, { data: { warnGb: null, stopGb: null } });
  expect(r.status(), await r.text()).toBeLessThan(300);
  await waitFor('state not paused', ws, (x) => x?.disk?.state !== 'paused', 60_000);
  await page.goto('/workstations');
  await expect(page.getByTestId('workstation-disk-paused')).toHaveCount(0, { timeout: 30_000 });
  await waitFor('desk item closed', diskItems, (i) => i.length === 0, 90_000);
});
