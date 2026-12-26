import { join } from 'node:path';
import { type APIRequestContext, expect, request, test } from '@playwright/test';
import { apiAs } from '../support/api.ts';
import { ADMIN, BASE_URL, ROOT } from '../support/env.ts';
import { seedE2eAccounts } from '../support/seed.ts';
import { freshTotp } from '../support/totp.ts';

/**
 * Platform settings: the Google Analytics switch and Measurement ID (off by default, super admin only, audited, and the
 * core alone never emits a Google tag). Own platform administrator, so the spec does not depend on the platform spec.
 */
test.describe.configure({ mode: 'serial' });

const SA = { email: 'gasettings@e2e.test', name: 'E2E GA Settings', password: 'gasettings-password-12345' };
const hdr = { Origin: BASE_URL };
const GOOGLE = /googletagmanager|google-analytics|\/assets\/analytics\.js|G-ABC123XYZ|G-NEW456/i;

let sa: APIRequestContext;

const get = async () => {
  const res = await sa.get('/api/platform/settings');
  expect(res.status()).toBe(200);
  return (await res.json()) as Record<string, unknown>;
};
const patch = (data: Record<string, unknown>) => sa.patch('/api/platform/settings', { data, headers: hdr });
const auditRows = async () => {
  const res = await sa.get('/api/platform/audit?action=PlatformAnalyticsSettingChanged&limit=50');
  expect(res.status()).toBe(200);
  return ((await res.json()) as { rows: { summary: string; actorName: string | null; details: any }[] }).rows;
};

test.beforeAll(async ({ browser }) => {
  await seedE2eAccounts([{ ...SA, role: 'platform' }], { appDir: join(ROOT, 'apps') });
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto('/login');
  await page.getByLabel('Email').fill(SA.email);
  await page.getByLabel('Password').fill(SA.password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByLabel('Your password').fill(SA.password);
  await page.getByRole('button', { name: 'Continue' }).click();
  const secret = (await page.locator('code').first().innerText()).trim();
  await page.getByTestId('totp-code').fill(await freshTotp(secret));
  await page.getByRole('button', { name: 'Turn on two-factor login' }).click();
  await page.getByLabel('I saved my recovery codes somewhere safe').check();
  await page.getByRole('button', { name: 'Done' }).click();
  await expect(page).toHaveURL(/\/platform/);
  sa = ctx.request;
});

test('defaults: analytics off and no Measurement ID on an installation that never set them', async () => {
  const s = await get();
  expect(s.analyticsEnabled).toBe(false);
  expect(s.analyticsMeasurementId).toBeNull();
});

test('invalid IDs and on-without-ID are refused with 400 and save nothing', async () => {
  await expect.poll(async () => (await patch({ supportEmail: 'before@e2e.test' })).status()).toBe(200);
  for (const id of ['UA-12345-1', 'G-abc', 'G-123', 'G-ABCDEFGHIJKLMNOPQ', 'g-ABC123', 'G-ABC 123']) {
    const res = await patch({
      analyticsMeasurementId: id,
      analyticsEnabled: true,
      supportEmail: 'after@e2e.test',
    });
    expect(res.status(), id).toBe(400);
  }
  const noId = await patch({ analyticsEnabled: true, supportEmail: 'after@e2e.test' });
  expect(noId.status()).toBe(400);
  expect(await noId.text()).toContain('analytics_id_required');
  expect((await patch({ analyticsMeasurementId: '', analyticsEnabled: true })).status()).toBe(400);
  const s = await get();
  expect(s.analyticsEnabled).toBe(false);
  expect(s.analyticsMeasurementId).toBeNull();
  expect(s.supportEmail).toBe('before@e2e.test'); // a refused analytics change saves nothing else
  expect(await auditRows()).toHaveLength(0);
});

test('a valid ID (trimmed) with the flag on saves both; a following GET returns them; one audit entry per field', async () => {
  const res = await patch({ analyticsMeasurementId: '  G-ABC123XYZ ', analyticsEnabled: true });
  expect(res.status(), await res.text()).toBe(200);
  const s = await get();
  expect(s.analyticsEnabled).toBe(true);
  expect(s.analyticsMeasurementId).toBe('G-ABC123XYZ');
  const rows = await auditRows();
  expect(rows).toHaveLength(2);
  const idRow = rows.find((r) => r.details.key === 'analyticsMeasurementId');
  expect(idRow?.details).toMatchObject({ before: null, after: 'G-ABC123XYZ' });
  expect(idRow?.actorName).toBe(SA.name);
  expect(rows.find((r) => r.details.key === 'analyticsEnabled')?.details).toMatchObject({
    before: false,
    after: true,
  });
  // a repeat of the same values writes nothing
  expect((await patch({ analyticsMeasurementId: 'G-ABC123XYZ', analyticsEnabled: true })).status()).toBe(200);
  expect(await auditRows()).toHaveLength(2);
});

test('with analytics on, clearing the ID is refused; changing it audits old and new; existing settings still work', async () => {
  expect((await patch({ analyticsMeasurementId: '' })).status()).toBe(400);
  expect((await get()).analyticsMeasurementId).toBe('G-ABC123XYZ');
  expect((await patch({ analyticsMeasurementId: 'G-NEW456' })).status()).toBe(200);
  const rows = await auditRows();
  expect(rows).toHaveLength(3);
  expect(rows.some((r) => r.details.before === 'G-ABC123XYZ' && r.details.after === 'G-NEW456')).toBe(true);
  // support email and notify switches behave as before, and leave analytics alone
  expect((await patch({ supportEmail: 'support@e2e.test', notifyNewOrgs: true })).status()).toBe(200);
  const s = await get();
  expect(s.supportEmail).toBe('support@e2e.test');
  expect(s.notifyNewOrgs).toBe(true);
  expect(s.analyticsMeasurementId).toBe('G-NEW456');
  expect(s.analyticsEnabled).toBe(true);
});

test('the platform audit page shows the analytics entries', async ({ browser }) => {
  const rows = await auditRows();
  expect(rows.map((r) => r.summary).join('\n')).toMatch(/Google Analytics/);
  const state = await sa.storageState();
  const ctx = await browser.newContext({ storageState: state });
  const page = await ctx.newPage();
  await page.goto('/platform/audit');
  await expect(
    page.getByText(/Google Analytics Measurement ID changed from G-ABC123XYZ to G-NEW456/),
  ).toBeVisible();
  await expect(page.getByText(/Google Analytics turned on/)).toBeVisible();
  await ctx.close();
});

test('a signed-in non-super-admin and an anonymous caller get 404 on GET and PATCH, and change nothing', async () => {
  const owner = await apiAs(ADMIN.email, ADMIN.password);
  const anon = await request.newContext({ baseURL: BASE_URL, extraHTTPHeaders: { Origin: BASE_URL } });
  for (const who of [owner, anon]) {
    expect((await who.get('/api/platform/settings')).status()).toBe(404);
    const res = await who.patch('/api/platform/settings', {
      data: { analyticsEnabled: false, analyticsMeasurementId: 'G-EVIL999' },
      headers: hdr,
    });
    expect(res.status()).toBe(404);
  }
  const s = await get();
  expect(s.analyticsEnabled).toBe(true);
  expect(s.analyticsMeasurementId).toBe('G-NEW456');
  await owner.dispose();
  await anon.dispose();
});

test('plain core with analytics ON carries no Google tag, script or CSP host on public pages', async () => {
  const anon = await request.newContext({ baseURL: BASE_URL });
  for (const path of ['/', '/blog', '/releases', '/pricing', '/privacy']) {
    const res = await anon.get(path);
    const body = await res.text();
    expect(body, path).not.toMatch(GOOGLE);
    expect(res.headers()['content-security-policy'] ?? '', path).not.toMatch(/google/i);
  }
  await anon.dispose();
});

test('turning analytics off and clearing the ID in one PATCH works and is audited', async () => {
  expect((await patch({ analyticsEnabled: false, analyticsMeasurementId: '' })).status()).toBe(200);
  const s = await get();
  expect(s.analyticsEnabled).toBe(false);
  expect(s.analyticsMeasurementId).toBeNull();
  expect(await auditRows()).toHaveLength(5);
});
