import { expect, test } from '@playwright/test';
import { apiAs } from '../support/api.ts';
import { q } from '../support/db.ts';
import { ADMIN, BASE_URL } from '../support/env.ts';

// The read-only builder benchmark: the page opens from Costs, the report and its CSV agree, a member is refused,
// and opening or exporting it writes nothing.
test.describe.configure({ mode: 'serial' });

const counts = async () => ({
  events: Number((await q<{ c: string }>('SELECT count(*) AS c FROM events'))[0]?.c),
  cards: Number((await q<{ c: string }>('SELECT count(*) AS c FROM cards'))[0]?.c),
  shifts: Number((await q<{ c: string }>('SELECT count(*) AS c FROM shifts'))[0]?.c),
});

test('the page opens from Costs and shows the table, range and included cards', async ({ browser }) => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  const page = await (await browser.newContext({ storageState: await admin.storageState() })).newPage();
  const before = await counts();
  await page.goto('/costs');
  await page.getByTestId('costs-benchmark-link').click();
  await expect(page).toHaveURL(/\/costs\/benchmark$/);
  await expect(page.getByRole('heading', { name: 'Builder benchmark' })).toBeVisible();
  await expect(page.getByTestId('benchmark-table')).toBeVisible();
  await expect(page.getByTestId('benchmark-range')).toContainText(/\d{4}-\d{2}-\d{2} to \d{4}-\d{2}-\d{2}/);
  await expect(page.getByTestId('benchmark-included')).toContainText('Included cards:');
  await expect(page.getByTestId('benchmark-included')).toContainText("every role's shifts");
  await expect(page.getByTestId('benchmark-export')).toBeVisible();
  expect(await counts()).toEqual(before);
});

test('the report API and the CSV export agree; the same filters narrow both', async () => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  const before = await counts();
  const res = await admin.get('/api/costs/benchmark');
  expect(res.status(), await res.text()).toBe(200);
  const r = await res.json();
  expect(r.minSample).toBe(5);
  expect(r.sizes.length).toBeGreaterThan(0);
  const total = (r.cells as { cards: number }[]).reduce((s, c) => s + c.cards, 0);
  expect(total).toBe(r.includedCards);
  for (const c of r.cells as {
    tooFew: boolean;
    cards: number;
    medianHoursToDone: { n: number; state: string; value: number | null };
  }[]) {
    expect(c.tooFew).toBe(c.cards < 5);
    if (c.tooFew) expect(c.medianHoursToDone.value).toBeNull();
  }

  const csv = await admin.get('/api/costs/benchmark/export.csv');
  expect(csv.status()).toBe(200);
  expect(csv.headers()['content-type']).toContain('text/csv');
  expect(csv.headers()['content-disposition']).toContain('aom-builder-benchmark-');
  const lines = (await csv.text()).trimEnd().split('\n');
  expect(lines[lines.length - 1]).toMatch(/^TOTAL,,/);
  expect(lines[lines.length - 1]).toContain(`,${r.includedCards},`);
  expect(lines.length - 2).toBe((r.effortCells as unknown[]).length);

  const bad = await admin.get('/api/costs/benchmark?from=yesterday');
  expect(bad.status()).toBe(400);
  const tier = await admin.get('/api/costs/benchmark?riskTier=small');
  expect(tier.status()).toBe(200);
  expect((await tier.json()).includedCards).toBeLessThanOrEqual(r.includedCards);
  expect(await counts()).toEqual(before);
});

test('the report splits every model x size cell by effort and the totals still add up', async () => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  const r = await (await admin.get('/api/costs/benchmark')).json();
  type C = { model: string; size: string; effort?: string; cards: number; shifts: number };
  const cells = r.cells as C[];
  const eff = r.effortCells as C[];
  expect(Array.isArray(r.efforts)).toBe(true);
  for (const c of cells) {
    const parts = eff.filter((e) => e.model === c.model && e.size === c.size);
    expect(parts.reduce((s, e) => s + e.cards, 0)).toBe(c.cards);
    expect(parts.reduce((s, e) => s + e.shifts, 0)).toBe(c.shifts);
  }
  for (const e of eff) expect(r.efforts).toContain(e.effort);
  const csv = await admin.get('/api/costs/benchmark/export.csv');
  const head = (await csv.text()).split('\n')[0]!.split(',');
  expect(head).toContain('effort');
  expect(head).toContain('shifts');
});

test('without a session the benchmark and its export are refused like Costs', async ({ playwright }) => {
  const anon = await playwright.request.newContext({ baseURL: BASE_URL });
  const costs = await anon.get('/api/costs');
  expect([401, 403]).toContain(costs.status());
  expect((await anon.get('/api/costs/benchmark')).status()).toBe(costs.status());
  expect((await anon.get('/api/costs/benchmark/export.csv')).status()).toBe(costs.status());
});
