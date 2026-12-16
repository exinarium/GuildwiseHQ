import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { ADMIN } from '../support/env.ts';

// The 2.0 Home (boards w-01, w-02, w-03, p-01): an organization with no project shows the empty Home; the first project
// switches it to the day-one layout with the four stats; the old "go to the last board" redirect is gone; the summary is
// organization-scoped. Standalone: one user with an organization of their own.
test.describe.configure({ mode: 'serial' });

const HOMER = { email: 'home@e2e.test', name: 'E2E Homer', password: 'home-password-12345' };

let api: APIRequestContext;
let page: Page;

test.beforeAll(async ({ browser }) => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  await inviteAndAccept(admin, HOMER);
  api = await apiAs(HOMER.email, HOMER.password);
  page = await (await browser.newContext({ storageState: await api.storageState() })).newPage();
});

test('an organization with no project: / shows the empty Home and no stats, projects or live section', async () => {
  await page.goto('/');
  await expect(page.getByTestId('home')).toBeVisible();
  expect(new URL(page.url()).pathname).toBe('/');
  await expect(page.getByTestId('home-empty')).toBeVisible();
  await expect(page.getByText('Your organization is empty, for now')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Start your first project' })).toBeVisible();
  await expect(page.getByTestId('home-stat')).toHaveCount(0);
  await expect(page.getByTestId('home-projects')).toHaveCount(0);
  await expect(page.getByTestId('home-live')).toHaveCount(0);
  await expect(page.getByTestId('home-hero')).toHaveCount(0);
  // the greeting names the signed-in user
  await expect(page.getByTestId('home')).toContainText(/Good (morning|afternoon|evening), E2E/);
});

test('/home lands on /', async () => {
  await page.goto('/home');
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByTestId('home')).toBeVisible();
});

test('the summary of a new organization has no agent working and no card done', async () => {
  const r = await api.get('/api/home');
  expect(r.status(), await r.text()).toBe(200);
  const s = await r.json();
  expect(s.agents.working).toBe(0);
  expect(s.cardsDone.thisWeek).toBe(0);
  expect(s.aiPlan.share).toBeNull();
  expect(s.live).toEqual([]);
  expect(s.projects).toEqual([]);
});

test('the first project switches Home to the day-one layout with the four stats', async () => {
  const proj = await api.post('/api/projects', { data: { key: 'HMX', name: 'Home first' } });
  expect(proj.status(), await proj.text()).toBe(201);
  await page.goto('/');
  await expect(page.getByTestId('home-hero')).toBeVisible();
  await expect(page.getByTestId('home-empty')).toHaveCount(0);
  await expect(page.getByTestId('home-hero')).toContainText('Home first');
  await expect(page.getByTestId('home-hero').getByRole('link', { name: 'Open project' })).toBeVisible();
  const stats = page.getByTestId('home-stat');
  await expect(stats).toHaveCount(4);
  const text = await page.getByTestId('home').innerText();
  for (const label of ['Agents working', 'AI plan today', 'Computers', 'Cards done this week'])
    expect(text.toLowerCase()).toContain(label.toLowerCase());
  await expect(page.getByTestId('home-projects')).toContainText('Home first');
  await expect(page.getByTestId('home-live')).toBeVisible();
  // never a 0% plan tile
  await expect(page.getByTestId('home')).not.toContainText('0% used');
});

test('nothing waits on the Desk: the nothing-needs-you variant, no banner with 0', async () => {
  await page.goto('/');
  await expect(page.getByTestId('home-hero')).toBeVisible();
  await expect(page.getByTestId('home-nothing')).toBeVisible();
  await expect(page.getByTestId('home-needs-you')).toHaveCount(0);
});

test('Open project goes to the project board', async () => {
  await page.goto('/');
  await page.getByTestId('home-hero').getByRole('link', { name: 'Open project' }).click();
  await expect(page).toHaveURL(/\/p\/HMX\/board/);
});

test('phone width: one column in the drawn order, nothing scrolls sideways', async ({ browser }) => {
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    storageState: await api.storageState(),
  });
  const p = await ctx.newPage();
  await p.goto('/');
  await expect(p.getByTestId('home-hero')).toBeVisible();
  const y = async (id: string) => (await p.getByTestId(id).first().boundingBox())?.y ?? -1;
  const x = async (id: string) => (await p.getByTestId(id).first().boundingBox())?.x ?? -1;
  expect(await y('home-hero')).toBeLessThan(await y('home-stat'));
  expect(await y('home-stat')).toBeLessThan(await y('home-projects'));
  expect(await y('home-projects')).toBeLessThan(await y('home-live'));
  expect(Math.abs((await x('home-projects')) - (await x('home-hero')))).toBeLessThan(2);
  expect(await p.locator('html').evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await ctx.close();
});

test('data is scoped: another organization sees none of this organization’s projects on Home', async ({
  browser,
}) => {
  const other = await apiAs(ADMIN.email, ADMIN.password);
  const s = await (await other.get('/api/home')).json();
  expect(JSON.stringify(s)).not.toContain('Home first');
  const ctx = await browser.newContext({ storageState: await other.storageState() });
  const p = await ctx.newPage();
  await p.goto('/');
  await expect(p.getByTestId('home')).toBeVisible();
  await expect(p.getByTestId('home')).not.toContainText('Home first');
  await ctx.close();
});
