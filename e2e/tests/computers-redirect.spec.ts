import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { pool, q } from '../support/db.ts';
import { ADMIN, BASE_URL, paths } from '../support/env.ts';
import { pairRunner } from '../support/runner.ts';

// One Computers page: the old /workstations addresses (bookmarks, links in e-mails already sent) land on
// /settings/computers or its sub-pages and keep the query, the hash and the computer id.
test.describe.configure({ mode: 'serial' });

const OWNER = { email: 'redirector@e2e.test', name: 'E2E Redirector', password: 'redirector-password-12345' };

let page: Page;
let api: APIRequestContext;
let wsId: string;
let spareId: string;

async function pair(name: string): Promise<string> {
  const code = (await (await api.post('/api/workstations/pairing-codes', { data: {} })).json())
    .code as string;
  pairRunner(BASE_URL, code, name, paths.runnerHome(name.replace(/\W+/g, '-').toLowerCase()));
  const list = (await (await api.get('/api/workstations')).json()).workstations as Array<{
    id: string;
    name: string;
  }>;
  const id = list.find((w) => w.name === name)?.id as string;
  expect(id, `paired ${name}`).toBeTruthy();
  return id;
}

/** The server's (test) clock: a heartbeat stamped with it keeps the computer online for the heartbeat reaper. */
async function serverNow(): Promise<string> {
  const r = await api.post('/api/test/clock', { data: { advanceMs: 0 } });
  expect(r.ok(), await r.text()).toBeTruthy();
  return (await r.json()).now as string;
}

test.beforeAll(async ({ browser }) => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  await inviteAndAccept(admin, OWNER);
  api = await apiAs(OWNER.email, OWNER.password);
  wsId = await pair('Redirect Box');
  spareId = await pair('Redirect Spare');
  page = await (await browser.newContext({ storageState: await api.storageState() })).newPage();
});
test.afterAll(async () => {
  await pool.end();
});

test('/workstations lands on the Computers page, which has Retire and the checks block', async () => {
  await page.goto('/workstations');
  await expect(page).toHaveURL(/\/settings\/computers$/);
  await expect(page.getByRole('button', { name: 'Show details of Redirect Box' })).toBeVisible();
  await page.getByRole('button', { name: 'Show details of Redirect Box' }).click();
  await expect(page.getByRole('button', { name: /^Retire/ }).first()).toBeVisible();
});

test('?open=<id> and the hash survive the redirect', async () => {
  await page.goto(`/workstations?open=${wsId}#computer-${wsId}`);
  await expect(page).toHaveURL(new RegExp(`/settings/computers\\?open=${wsId}#computer-${wsId}$`));
  await expect(page.getByRole('button', { name: 'Hide details of Redirect Box' })).toBeVisible();
});

test('old sub-paths land on the matching sub-page of the Computers page', async () => {
  for (const sub of ['approvals', 'devops-log', 'integrations']) {
    await page.goto(`/workstations/${wsId}/${sub}`);
    await expect(page, sub).toHaveURL(new RegExp(`/settings/computers/${wsId}/${sub}$`));
  }
});

test('?add=1 and ?devopsRequest survive the redirect', async () => {
  await page.goto('/workstations?add=1');
  await expect(page).toHaveURL(/\/settings\/computers\?add=1$/);
  const id = '00000000-0000-4000-8000-000000000001';
  await page.goto(`/workstations?devopsRequest=${id}`);
  await expect(page).toHaveURL(new RegExp(`/settings/computers\\?devopsRequest=${id}$`));
});

test('/workstations/<id> opens that computer on the Computers page', async () => {
  await page.goto(`/workstations/${wsId}`);
  await expect(page).toHaveURL(new RegExp(`/settings/computers\\?open=${wsId}#computer-${wsId}$`));
  await expect(page.getByRole('button', { name: 'Hide details of Redirect Box' })).toBeVisible();
});

test('a computer that has not connected yet: "Checks on this computer" says checks come after it connects', async () => {
  await q(
    `UPDATE workstations SET connected=false, preflight=NULL, preflight_checked_at=NULL, preflight_requested_at=NULL
      WHERE id=$1`,
    [spareId],
  );
  await page.goto('/settings/computers');
  const none = page.getByTestId(`checks-none-${spareId}`);
  await expect(none).toContainText('Checks on this computer');
  await expect(none).toContainText(
    'No checks have arrived yet. They come about a minute after Redirect Spare connects.',
  );
});

test('a connected computer with no checks yet: "Checks on this computer" says none arrived and when they are expected', async () => {
  // connected a few minutes from now (the database clock), no report yet, its runner can send checks
  await q(
    `UPDATE workstations SET connected=true, last_seen_at=$2::timestamptz, connected_at=now() + interval '5 minutes',
            preflight=NULL, preflight_checked_at=NULL, preflight_requested_at=NULL WHERE id=$1`,
    [wsId, await serverNow()],
  );
  await q(
    `INSERT INTO workstation_capabilities (workstation_id, capabilities, updated_at)
     VALUES ($1, ARRAY['preflight:1'], now())
     ON CONFLICT (workstation_id) DO UPDATE SET capabilities =
       array_append(array_remove(workstation_capabilities.capabilities, 'preflight:1'), 'preflight:1')`,
    [wsId],
  );
  const [row] = await q<{ connected_at: Date }>('SELECT connected_at FROM workstations WHERE id=$1', [wsId]);
  expect(row?.connected_at).toBeTruthy();
  const connectedAt = new Date(row?.connected_at as Date).getTime();
  const health = (await (await api.get('/api/org/health')).json()) as {
    computers: Array<{ id: string; checksExpectedAt: string | null; preflight: unknown }>;
  };
  const mine = health.computers.find((c) => c.id === wsId);
  expect(mine?.preflight).toBeNull();
  // the runner sends its first checks a minute after it connects
  expect(mine?.checksExpectedAt).toBe(new Date(connectedAt + 60_000).toISOString());

  await page.goto('/settings/computers');
  const none = page.getByTestId(`checks-none-${wsId}`);
  await expect(none).toContainText('Checks on this computer');
  await expect(none).toContainText(/No checks have arrived yet\. They are expected at .+\./);
  await expect(page.getByTestId(`checks-${wsId}`)).toHaveCount(0);
});

test('Retire works on the Computers page itself: the computer is retired and leaves the list', async () => {
  await page.goto('/settings/computers');
  await expect(page).toHaveURL(/\/settings\/computers$/);
  await page.getByRole('button', { name: 'Retire Redirect Spare', exact: true }).click();
  const form = page.getByRole('form', { name: 'Retire workstation' });
  await expect(form).toBeVisible();
  await expect(form.getByTestId('retire-no-agents')).toContainText('This workstation has no agents');
  await form.getByRole('button', { name: 'Retire', exact: true }).click();
  await expect(page.getByText('Redirect Spare retired', { exact: true })).toBeVisible();
  const [retired] = await q<{ status: string }>('SELECT status FROM workstations WHERE id=$1', [spareId]);
  expect(retired?.status).toBe('unlinked');
  await expect(page).toHaveURL(/\/settings\/computers/);
  await expect(page.getByRole('button', { name: 'Retire Redirect Spare', exact: true })).toHaveCount(0);
});
