import { type APIRequestContext, expect, test } from '@playwright/test';
import { apiAs, storagePath } from '../support/api.ts';
import { pool, q } from '../support/db.ts';
import { BASE_URL, MEMBER } from '../support/env.ts';
import { addVirtualAuthenticator } from '../support/passkey.ts';

// GWP-731: Settings > Phones and watches, the Apple Watch answers sheet: add a watch (passkey), see the key once,
// renew it with a passkey step-up and remove it; a removed key is refused at once by the watch API.
test.describe.configure({ mode: 'serial' });
test.use({ storageState: storagePath('member') });

let api: APIRequestContext;
let userId: string;
let secret = '';

test.beforeAll(async () => {
  api = await apiAs(MEMBER.email, MEMBER.password);
  userId = (await q<{ id: string }>('SELECT id FROM users WHERE email=$1', [MEMBER.email]))[0]!.id;
});

test.afterAll(async () => {
  await q('UPDATE device_keys SET revoked_at = now() WHERE user_id=$1 AND revoked_at IS NULL', [
    userId,
  ]).catch(() => undefined);
  await q('UPDATE user_passkeys SET removed_at=now() WHERE user_id=$1 AND removed_at IS NULL', [userId]);
  await pool.end();
});

const watchGet = (path: string, key: string) =>
  fetch(`${BASE_URL}${path}`, { headers: { authorization: `Bearer ${key}` } });

test('add a watch with a passkey, see the key once, renew with a passkey step-up, remove it and the key is refused at once', async ({
  page,
  browser,
}) => {
  // A phone signs in with a passkey (the virtual authenticator keeps it), as on a real device.
  const r = await api.post('/api/devices/pairings');
  expect(r.status(), await r.text()).toBe(201);
  const code = (await r.json()) as { url: string };
  const phone = await browser.newContext({
    storageState: { cookies: [], origins: [] },
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });
  const p = await phone.newPage();
  await addVirtualAuthenticator(p);
  await p.goto(code.url);
  await p.getByRole('button', { name: 'Use passkey' }).click();
  await expect(p.getByTestId('pair-signed-in')).toBeVisible();

  // Add
  await p.goto('/settings/devices');
  await expect(p.getByTestId('watch-answers')).toBeVisible();
  await expect(p.getByTestId('watch-row')).toHaveCount(0);
  await p.getByTestId('watch-add').click();
  await expect(p.getByTestId('watch-sheet')).toBeVisible();
  await p.getByTestId('watch-label').fill('E2E watch');
  await p.getByTestId('watch-confirm').click();
  const shown = p.getByTestId('watch-secret');
  await expect(shown).toBeVisible();
  secret = ((await shown.textContent()) ?? '').trim();
  expect(secret).toMatch(/^gww_/);

  // The database keeps a hash only, never the key.
  const rows = await q<Record<string, unknown>>(
    'SELECT * FROM device_keys WHERE user_id=$1 AND revoked_at IS NULL',
    [userId],
  );
  expect(rows).toHaveLength(1);
  expect(JSON.stringify(rows[0])).not.toContain(secret);

  // The key works for the watch API.
  const ok = await watchGet('/api/watch/v1/next', secret);
  expect(ok.status).not.toBe(401);
  expect(ok.status).toBeLessThan(500);

  // Close the sheet; the row is listed; the key is not shown again.
  await p.keyboard.press('Escape');
  await expect(p.getByTestId('watch-row')).toHaveCount(1);
  await p.reload();
  await expect(p.getByTestId('watch-row')).toContainText('E2E watch');
  await expect(p.getByTestId('watch-secret')).toHaveCount(0);

  // Renew (passkey step-up): the expiry moves out.
  await q(
    `UPDATE device_keys SET expires_at = now() + interval '2 days' WHERE user_id=$1 AND revoked_at IS NULL`,
    [userId],
  );
  await p.reload();
  await p.getByTestId('watch-renew').click();
  await expect(p.getByTestId('watch-renewed')).toBeVisible();
  const exp = await q<{ left: number }>(
    `SELECT extract(epoch FROM (expires_at - now()))/86400 AS left FROM device_keys WHERE user_id=$1 AND revoked_at IS NULL`,
    [userId],
  );
  expect(Number(exp[0]!.left)).toBeGreaterThan(25);
  expect((await watchGet('/api/watch/v1/next', secret)).status).toBeLessThan(400);

  // Remove: the next request with the key is refused at once.
  await p.getByTestId('watch-remove').click();
  await p.getByRole('button', { name: 'Remove', exact: true }).last().click();
  await expect(p.getByTestId('watch-row')).toHaveCount(0);
  expect((await watchGet('/api/watch/v1/next', secret)).status).toBe(401);
  await phone.close();
});

test('a made-up key is refused', async () => {
  expect((await watchGet('/api/watch/v1/next', 'gww_notakey')).status).toBe(401);
});
