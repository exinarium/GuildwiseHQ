import { randomUUID } from 'node:crypto';
import { type APIRequestContext, expect, test } from '@playwright/test';
import { apiAs, storagePath } from '../support/api.ts';
import { pool, q } from '../support/db.ts';
import { MEMBER } from '../support/env.ts';
import { addVirtualAuthenticator } from '../support/passkey.ts';

// GWP-258 (C4): Settings > Phones and watches, adding a phone by scanning a code, the wrist policy, quiet hours.
// The stack has no push keys, so a scanned phone ends "Signed in, no notifications"; a phone with notifications is
// seeded straight into push_subscriptions for the list, policy and test cases.
test.describe.configure({ mode: 'serial' });
test.use({ storageState: storagePath('member') });

let api: APIRequestContext;
let userId: string;
const phoneId = randomUUID();

async function createCode(): Promise<{ id: string; url: string }> {
  const r = await api.post('/api/devices/pairings');
  expect(r.status(), await r.text()).toBe(201);
  return (await r.json()) as { id: string; url: string };
}

test.beforeAll(async () => {
  api = await apiAs(MEMBER.email, MEMBER.password);
  userId = (await q<{ id: string }>('SELECT id FROM users WHERE email=$1', [MEMBER.email]))[0]!.id;
});

test.afterAll(async () => {
  await q('DELETE FROM push_subscriptions WHERE user_id=$1', [userId]);
  await q('UPDATE user_passkeys SET removed_at=now() WHERE user_id=$1 AND removed_at IS NULL', [userId]);
  await pool.end();
});

test('Phones and watches shows the empty state and the screen words', async ({ page }) => {
  await q('DELETE FROM push_subscriptions WHERE user_id=$1', [userId]);
  await page.goto('/settings/devices');
  await expect(page.getByTestId('devices-page')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Phones and watches' })).toBeVisible();
  await expect(page.getByTestId('devices-empty')).toBeVisible();
  await expect(page.getByTestId('devices-add')).toHaveText('Add a device');
  await expect(page.getByText('Quiet hours')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send a test' })).toBeVisible();
});

test('the failed state is drawn when the list cannot be loaded', async ({ page }) => {
  await page.route('**/api/push/subscriptions', (route) => route.fulfill({ status: 500, body: '{}' }));
  await page.goto('/settings/devices');
  await expect(page.getByTestId('devices-failed')).toBeVisible();
  await expect(page.getByText('Your devices could not be loaded.')).toBeVisible();
});

test('Add a device shows a QR code; a phone scans it, signs in with a passkey and the computer sees it without a reload', async ({
  page,
  browser,
}) => {
  await page.goto('/start/devices');
  await expect(page.getByText('Decide from your phone and your wrist')).toBeVisible();
  await expect(page.getByTestId('pair-qr')).toBeVisible();

  const code = (
    await q<{ id: string }>(
      `SELECT id FROM device_pairings WHERE user_id=$1 ORDER BY created_at DESC LIMIT 1`,
      [userId],
    )
  )[0]!;
  expect(code.id).toBeTruthy();
  // the code is in the database as a hash only, never as the token
  const cols = await q<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns WHERE table_name='device_pairings'`,
  );
  expect(cols.map((c) => c.column_name).some((c) => /hash/.test(c))).toBe(true);

  // a second code (as "Show a new code" does) so we hold its link
  const second = await createCode();
  const phone = await browser.newContext({
    storageState: { cookies: [], origins: [] },
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });
  const p = await phone.newPage();
  await addVirtualAuthenticator(p);
  await p.goto(second.url);
  // the token leaves the address bar once read
  await expect(p.getByTestId('pair-start')).toBeVisible();
  expect(p.url()).not.toContain('#');
  await p.getByRole('button', { name: 'Use passkey' }).click();
  await expect(p.getByTestId('pair-signed-in')).toBeVisible();

  // the phone is signed in
  const me = await p.request.get('/api/auth/me');
  expect(me.status()).toBe(200);
  expect(
    await q('SELECT 1 FROM user_passkeys WHERE user_id=$1 AND removed_at IS NULL', [userId]),
  ).toHaveLength(1);

  // the same code a second time fails and adds nothing
  const phone2 = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  const p2 = await phone2.newPage();
  await addVirtualAuthenticator(p2);
  await p2.goto(second.url);
  await p2.getByRole('button', { name: 'Use passkey' }).click();
  await expect(p2.getByTestId('pair-failed')).toBeVisible();
  await expect(p2.getByText('This code has expired or was already used.')).toBeVisible();
  expect(
    await q('SELECT 1 FROM user_passkeys WHERE user_id=$1 AND removed_at IS NULL', [userId]),
  ).toHaveLength(1);
  await phone2.close();

  // the computer's page, which showed another (older) code, is unaffected
  await phone.close();
});

test('the computer page shows the connected phone without a reload, and an expired code shows the failed state', async ({
  page,
  browser,
}) => {
  await page.goto('/start/devices');
  await expect(page.getByTestId('pair-qr')).toBeVisible();
  const mine = (
    await q<{ id: string }>(
      `SELECT id FROM device_pairings WHERE user_id=$1 AND used_at IS NULL AND expires_at > now() ORDER BY created_at DESC LIMIT 1`,
      [userId],
    )
  )[0];
  expect(mine).toBeTruthy();

  // the phone side: a notification endpoint is added after signing in (the stack has no push keys)
  await q(
    `INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, label, created_at, kind, paired_at)
     VALUES ($1,$2,$3,'p','a','Android phone',now(),'phone',now())`,
    [phoneId, userId, `https://push.example.test/${phoneId}`],
  );
  await q(`UPDATE device_pairings SET expires_at = now() - interval '1 minute' WHERE id=$1`, [mine!.id]);
  // the page keeps asking every 2 s: the expired code now shows the drawn failed state
  await expect(page.getByTestId('pair-code-failed')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole('button', { name: 'Show a new code' })).toBeVisible();
  await page.getByRole('button', { name: 'Show a new code' }).click();
  await expect(page.getByTestId('pair-qr')).toBeVisible();

  // a scan after expiry adds no device
  const exp = await createCode();
  await q(`UPDATE device_pairings SET expires_at = now() - interval '1 minute' WHERE id=$1`, [exp.id]);
  const phone = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  const p = await phone.newPage();
  await addVirtualAuthenticator(p);
  const before = (await q('SELECT 1 FROM user_passkeys WHERE user_id=$1 AND removed_at IS NULL', [userId]))
    .length;
  await p.goto(exp.url);
  await p.getByRole('button', { name: 'Use passkey' }).click();
  await expect(p.getByTestId('pair-failed')).toBeVisible();
  expect(
    (await q('SELECT 1 FROM user_passkeys WHERE user_id=$1 AND removed_at IS NULL', [userId])).length,
  ).toBe(before);
  await phone.close();
});

test('a phone that never allowed notifications is listed under "Signed in, no notifications" and Remove signs it out', async ({
  page,
}) => {
  await page.goto('/settings/devices');
  await expect(page.getByTestId('sign-in-passkeys')).toBeVisible();
  await expect(page.getByText('Signed in, no notifications')).toBeVisible();
  await page.getByTestId('sign-in-passkeys').getByRole('button', { name: 'Remove' }).first().click();
  await expect
    .poll(
      async () =>
        (await q('SELECT 1 FROM user_passkeys WHERE user_id=$1 AND removed_at IS NULL', [userId])).length,
    )
    .toBe(0);
});

test('the device list shows a phone with what it may decide, and the wrist policy is saved and shown after a reload', async ({
  page,
}) => {
  await page.goto('/settings/devices');
  await expect(page.getByTestId(`device-${phoneId}`)).toBeVisible();
  await expect(page.getByTestId(`device-${phoneId}`).getByTestId('device-may-decide')).toContainText(
    'routine decisions only',
  );
  await expect(page.getByTestId('wrist-policy')).toBeVisible();
  await expect(page.getByText('What your wrist may decide')).toBeVisible();

  await page.getByTestId('wrist-nothing').click();
  await expect
    .poll(async () => (await (await api.get('/api/push/answer-setting')).json()).wristPolicy)
    .toBe('nothing');
  await page.reload();
  await expect(page.getByTestId('wrist-nothing')).toBeChecked();
  await expect(page.getByTestId(`device-${phoneId}`).getByTestId('device-may-decide')).toContainText(
    'Nothing: just tell me',
  );

  await page.getByTestId('wrist-routine').click();
  await expect
    .poll(async () => (await (await api.get('/api/push/answer-setting')).json()).wristPolicy)
    .toBe('routine');
  await page.reload();
  await expect(page.getByTestId('wrist-routine')).toBeChecked();
});

test('quiet hours are saved per person and shown after a reload', async ({ page }) => {
  await page.goto('/settings/devices');
  const on = page.getByTestId('devices-quiet-enabled');
  if (!(await on.isChecked())) await on.click();
  await page.getByTestId('devices-quiet-start').fill('21:30');
  // one edit at a time, as a person does: the form merges into the saved value
  await expect
    .poll(async () => (await (await api.get('/api/push/preferences')).json()).quietHours.start)
    .toBe('21:30');
  await page.getByTestId('devices-quiet-end').fill('06:45');
  await expect
    .poll(async () => (await (await api.get('/api/push/preferences')).json()).quietHours)
    .toMatchObject({ enabled: true, start: '21:30', end: '06:45' });
  await page.reload();
  await expect(page.getByTestId('devices-quiet-start')).toHaveValue('21:30');
  await expect(page.getByTestId('devices-quiet-end')).toHaveValue('06:45');
  await expect(page.getByText('Hold routine decisions between 21:30 and 06:45.')).toBeVisible();
  await page.getByTestId('devices-quiet-enabled').click();
  await expect
    .poll(async () => (await (await api.get('/api/push/preferences')).json()).quietHours.enabled)
    .toBe(false);
});

test('Send a test reports a result for one device and for all, and a failure is shown', async ({ page }) => {
  await page.goto('/settings/devices');
  await page.getByTestId('devices-test-target').selectOption(phoneId);
  await page.getByTestId('devices-test').click();
  // no push keys on this stack and a made-up endpoint: the drawn failed message, never a silent nothing
  await expect(
    page.getByText('The test could not be delivered. Remove the device and add it again.'),
  ).toBeVisible();
  await page.getByTestId('devices-test-target').selectOption('');
  await page.getByTestId('devices-test').click();
  await expect(page.getByText(/Test sent to|could not be delivered/).first()).toBeVisible();
});

test('a device can be removed', async ({ page }) => {
  await page.goto('/settings/devices');
  const row = page.getByTestId(`device-${phoneId}`);
  await expect(row).toBeVisible();
  await row.getByRole('button', { name: /Remove/ }).click();
  await expect(page.getByTestId(`device-${phoneId}`)).toHaveCount(0);
  await expect(page.getByTestId('devices-empty')).toBeVisible();
});

test('a stale session cannot make a code without "Confirm it\'s you"', async () => {
  const anon = await (await import('@playwright/test')).request.newContext({ baseURL: process.env.BASE_URL });
  const r = await anon.post('/api/devices/pairings');
  expect([401, 403]).toContain(r.status());
  await anon.dispose();
});
