import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { pairForApp } from '../../apps/runner/src/app-api/pair.ts';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { pool, q } from '../support/db.ts';
import { BASE_URL, paths } from '../support/env.ts';
import { startRunner } from '../support/runner.ts';

const HOME = paths.runnerHome('desktop-link');

// Pairing the desktop app by its download link (A4b): the Add workstation page mints a one-time gwpl_ token for this
// sign-in (30 minutes), the download link carries it, the app redeems it with the runner pair request, and the page turns
// from waiting to connected without a reload. Used and expired tokens are refused; the 6-character code stays the
// fallback. The app itself is played by the same request the runner sends (POST /api/runner/pair with `linkToken`).
test.describe.configure({ mode: 'serial' });

const USER = {
  email: 'desktop-link@e2e.test',
  name: 'E2E Desktop Link',
  password: 'desktop-link-password-12345',
};
const RUNNER = { platform: 'linux', hostname: 'e2e-link-box', runnerVersion: '0.1.0' };

let api: APIRequestContext;
let page: Page;

interface LinkSession {
  id: string;
  downloadUrl: string;
  openUrl: string;
  code: { code: string };
}

const tokenOf = (url: string) => new URL(url, BASE_URL).searchParams.get('token') ?? '';
const pairWith = (body: Record<string, unknown>, name: string) =>
  fetch(`${BASE_URL}/api/runner/pair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...RUNNER, name, ...body }),
  });
async function mint(os = 'linux'): Promise<LinkSession> {
  const res = await api.post('/api/workstations/desktop-links', { data: { os } });
  expect(res.status(), await res.text()).toBe(201);
  return (await res.json()) as LinkSession;
}

test.beforeAll(async ({ browser }) => {
  await inviteAndAccept(undefined as unknown as APIRequestContext, USER);
  api = await apiAs(USER.email, USER.password);
  page = await (await browser.newContext({ storageState: await api.storageState() })).newPage();
});
test.afterAll(async () => {
  await pool.end();
});

test('the Add workstation page offers the app per system; the download link carries a one-time token; waiting, then connected without a reload', async () => {
  await page.goto('/workstations');
  await page.getByTestId('add-workstation-empty').click();
  const section = page.getByTestId('desktop-download');
  await expect(section).toBeVisible();
  await expect(section).toContainText('Guildwise for Linux');
  for (const os of ['Windows', 'macOS'])
    await expect(section.getByRole('button', { name: os, exact: true })).toBeVisible();
  // the other systems switch the title
  await section.getByRole('button', { name: 'macOS', exact: true }).click();
  await expect(page.getByTestId('desktop-download')).toContainText('Guildwise for macOS');
  await page.getByTestId('desktop-download').getByRole('button', { name: 'Linux', exact: true }).click();

  const downloads: string[] = [];
  page.on('request', (r) => {
    if (r.url().includes('/desktop/download/')) downloads.push(r.url());
  });
  await page.getByRole('button', { name: 'Download and open' }).click();
  const waiting = page.getByTestId('desktop-waiting');
  await expect(waiting).toBeVisible();
  await expect(waiting).toContainText('Waiting for the Guildwise app');
  await expect(page.getByRole('button', { name: 'Open the Guildwise app' })).toBeVisible();

  // the download link carries a gwpl_ token; the 6-character code is visible as the fallback
  await expect.poll(() => downloads.length).toBeGreaterThan(0);
  const token = tokenOf(downloads[0] as string);
  expect(token).toMatch(/^gwpl_/);
  expect(new URL(downloads[0] as string).pathname).toBe('/desktop/download/linux');
  const fallback = await page.getByTestId('desktop-fallback').textContent();
  expect(fallback).toMatch(/\b[A-Z0-9]{4}-[A-Z0-9]{4}\b/);
  expect(fallback).toContain('30 minutes');

  // the token is not on the screen, in any attribute or in the page's links
  const html = await page.content();
  expect(html).not.toContain(token);
  expect(html).not.toContain('gwpl_');

  // the app redeems it: the same page, no reload, now says connected
  await page.evaluate(() => {
    (window as unknown as { __noReload: boolean }).__noReload = true;
  });
  // (the runner's own app-API pairing, then the runner starts, as the app does after the link is redeemed)
  mkdirSync(HOME, { recursive: true });
  const paired = await pairForApp(HOME, { server: BASE_URL, linkToken: token, name: 'Desktop Link Box' });
  expect(paired, JSON.stringify(paired)).toMatchObject({ ok: true });
  startRunner({}, HOME);
  const connected = page.getByTestId('desktop-connected');
  await expect(connected).toBeVisible({ timeout: 20_000 });
  await expect(connected).toContainText('Desktop Link Box is connected');
  expect(await page.evaluate(() => (window as unknown as { __noReload?: boolean }).__noReload)).toBe(true);

  // the workstation belongs to this user's organization
  const list = await (await api.get('/api/workstations')).json();
  expect(JSON.stringify(list)).toContain('Desktop Link Box');

  // the used token is refused, with the reason the app shows (the failed state with the code fallback)
  const app = await pairForApp(join(HOME, 'second'), {
    server: BASE_URL,
    linkToken: token,
    name: 'Second Box',
  });
  expect(app).toMatchObject({ ok: false, error: 'pairing_link_refused', reason: 'used' });
  const again = await pairWith({ linkToken: token }, 'Second Box');
  expect(again.status).toBe(401);
  const body = (await again.json()) as { code?: string; error?: { code?: string }; reason?: string };
  expect(JSON.stringify(body)).toContain('pairing_link_refused');
  expect(JSON.stringify(body)).toContain('used');
});

test('the download route never spends the token: opening it twice and then pairing still works', async () => {
  const s = await mint('windows');
  const token = tokenOf(s.downloadUrl);
  for (let i = 0; i < 2; i++) {
    const res = await fetch(`${BASE_URL}${new URL(s.downloadUrl).pathname}?token=${token}`, {
      redirect: 'manual',
    });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).not.toContain(token);
    expect(res.headers.get('location')).toContain('/api/desktop/releases/');
  }
  expect((await pairWith({ linkToken: token }, 'Windows Link Box')).status).toBe(200);
});

test('a token older than 30 minutes is refused; the fallback code of that download pairs', async () => {
  const s = await mint();
  const token = tokenOf(s.downloadUrl);
  const expiry = await q<{ expires_at: Date; created_at: Date }>(
    `SELECT c.expires_at, c.created_at FROM installer_sessions i JOIN pairing_codes c ON c.id = i.pairing_code_id
      WHERE i.id = $1`,
    [s.id],
  );
  const minutes = ((expiry[0]?.expires_at.getTime() ?? 0) - (expiry[0]?.created_at.getTime() ?? 0)) / 60_000;
  expect(minutes).toBeGreaterThan(29);
  expect(minutes).toBeLessThanOrEqual(31);

  await q(
    `UPDATE pairing_codes SET expires_at = now() - interval '1 minute'
      WHERE id = (SELECT pairing_code_id FROM installer_sessions WHERE id = $1)`,
    [s.id],
  );
  const app = await pairForApp(join(HOME, 'late'), { server: BASE_URL, linkToken: token, name: 'Late Box' });
  expect(app).toMatchObject({ ok: false, error: 'pairing_link_refused', reason: 'expired' });
  const res = await pairWith({ linkToken: token }, 'Late Box');
  expect(res.status).toBe(401);
  const text = await res.text();
  expect(text).toContain('pairing_link_refused');
  expect(text).toContain('expired');

  // an unknown token is refused too
  const unknown = await pairWith({ linkToken: `gwpl_${'A'.repeat(43)}` }, 'Unknown Box');
  expect(unknown.status).toBe(401);
  expect(await unknown.text()).toContain('pairing_link_refused');

  // the 6-character code still pairs (the app's and the terminal installer's way)
  const viaCode = await pairWith({ code: s.code.code }, 'Fallback Code Box');
  expect(viaCode.status, await viaCode.text()).toBe(200);
});

test('a link pairs the right way only: not as a typed code; a code is not a link; code first, then the link is refused', async () => {
  const s = await mint();
  const token = tokenOf(s.downloadUrl);
  // the token typed as a code is refused
  expect((await pairWith({ code: token }, 'Cross Box')).status).toBeGreaterThanOrEqual(400);
  // both at once is refused
  expect((await pairWith({ code: s.code.code, linkToken: token }, 'Both Box')).status).toBe(400);
  // the code pairs; the link of the same download is then no longer valid
  expect((await pairWith({ code: s.code.code }, 'Code First Box')).status).toBe(200);
  const late = await pairWith({ linkToken: token }, 'Link After Box');
  expect(late.status).toBe(401);
  expect(await late.text()).toContain('pairing_link_refused');
});

test('the terminal installer still pairs with its code (the wizard script)', async () => {
  const res = await api.post('/api/workstations/installers', { data: { os: 'linux' } });
  expect(res.status(), await res.text()).toBe(201);
  const session = (await res.json()) as { oneLiner: string };
  const url = /'([^']+)'/.exec(session.oneLiner)?.[1] as string;
  const script = await (await fetch(url)).text();
  const code = /PAIRING_CODE='([^']+)'/.exec(script)?.[1] as string;
  expect(code).toBeTruthy();
  expect((await pairWith({ code }, 'Terminal Box')).status).toBe(200);
});

test('the full tokens appear in no server log line', async () => {
  const s = await mint();
  const token = tokenOf(s.downloadUrl);
  await fetch(`${BASE_URL}${new URL(s.downloadUrl).pathname}?token=${token}`, { redirect: 'manual' });
  await pairWith({ linkToken: token }, 'Logged Box');
  await pairWith({ linkToken: token }, 'Logged Box Again');
  const log = readFileSync(paths.serverLog, 'utf8');
  expect(log).not.toContain(token);
  expect(log).not.toContain(token.slice(5)); // not even without the prefix
});
