import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { pool, q } from '../support/db.ts';
import { ADMIN, BASE_URL, paths } from '../support/env.ts';
import { pairRunner } from '../support/runner.ts';

// Settings opens on "Is everything working?": one list for the whole organization, a fix on every line that is not
// green, the six sections in order, and an offline computer that says since when, what waits for it, and offers
// "Try to reconnect" and "Move its work". Standalone: one Owner with two paired mock computers (no runner process).
test.describe.configure({ mode: 'serial' });

const HEALTHY = { email: 'healthy@e2e.test', name: 'E2E Healthy', password: 'healthy-password-12345' };

let page: Page;
let api: APIRequestContext;
const ws = {} as Record<'down' | 'up', string>;

async function pair(as: APIRequestContext, name: string): Promise<string> {
  const code = (await (await as.post('/api/workstations/pairing-codes', { data: {} })).json()).code as string;
  pairRunner(BASE_URL, code, name, paths.runnerHome(`health-${name.replace(/\W+/g, '-').toLowerCase()}`));
  const list = (await (await as.get('/api/workstations')).json()).workstations as Array<{
    id: string;
    name: string;
  }>;
  const id = list.find((w) => w.name === name)?.id;
  expect(id, `paired ${name}`).toBeTruthy();
  return id as string;
}

/**
 * The server's (test) clock. Global setup pins it and other specs move it on by hours or days, so an online computer's
 * heartbeat stamped with the database's now() would be far in the server's past: its heartbeat reaper would mark the
 * computer offline at once. The browser keeps the real clock, so what the page measures against it (the offline span,
 * "checked …") stays on the database's now().
 */
async function serverNow(): Promise<string> {
  const r = await api.post('/api/test/clock', { data: { advanceMs: 0 } });
  expect(r.ok(), await r.text()).toBeTruthy();
  return (await r.json()).now as string;
}

test.beforeAll(async ({ browser }) => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  await inviteAndAccept(admin, HEALTHY);
  api = await apiAs(HEALTHY.email, HEALTHY.password);
  page = await (await browser.newContext({ storageState: await api.storageState() })).newPage();
});
test.afterAll(async () => {
  await pool.end();
});

test('with no computer the overview shows the "not set up" lines, each with one button', async () => {
  await page.goto('/settings');
  await expect(page.getByRole('heading', { name: 'Is everything working?' })).toBeVisible();
  await expect(page.getByText('Each line that is not green has a button that fixes it.')).toBeVisible();
  await expect(page.getByText('This page replaces the Workstations box in the sidebar')).toBeVisible();
  await expect(page.getByText('No computer connected')).toBeVisible();
  const lines = page.getByTestId('health-lines').locator('li');
  const n = await lines.count();
  expect(n).toBeGreaterThanOrEqual(5);
  for (let i = 0; i < n; i++) {
    const li = lines.nth(i);
    const tone = await li.getAttribute('data-tone');
    const buttons = await li.getByRole('link').count();
    const chevrons = await li.getByRole('link', { name: /^Open / }).count();
    if (tone === 'failing' || tone === 'waiting') {
      // exactly one fix, no chevron
      expect(chevrons, `line ${i}`).toBe(0);
      expect(buttons + (await li.getByRole('button').count()), `line ${i}`).toBe(1);
    } else {
      expect(buttons + (await li.getByRole('button').count()), `line ${i}`).toBe(chevrons);
    }
  }
});

test('the sections are in the Settings navigation, in order', async () => {
  await page.goto('/settings');
  const nav = page.getByRole('navigation', { name: 'Settings sections' });
  await expect(nav).toBeVisible();
  const names = (await nav.getByRole('link').allTextContents()).map((t) => t.trim());
  expect(names.slice(0, 8)).toEqual([
    'Overview',
    'Computers',
    'AI accounts',
    'Code hosting',
    'Tools',
    'Phones and watches',
    'Ada',
    'Organization',
  ]);
  expect(names).toContain('Your account');
  expect(names).toContain('More pages');
});

test('Computers with no computer shows the empty card', async () => {
  await page.goto('/settings/computers');
  await expect(page.getByRole('heading', { name: 'Computers', exact: true })).toBeVisible();
  await expect(page.getByTestId('computers-empty')).toContainText('No computer yet');
  await expect(page.getByTestId('computers-empty')).toContainText('Agents need one to work on.');
});

test('a computer that is offline says since when, what waits for it, and offers both actions', async () => {
  ws.down = await pair(api, 'Hlt Down');
  ws.up = await pair(api, 'Hlt Up');
  for (const name of ['Alder', 'Aspen']) {
    const r = await api.post('/api/agents', {
      data: { name, roleKey: 'builder', seniority: 'junior', workstationId: ws.down, runtime: 'mock' },
    });
    expect(r.status(), await r.text()).toBe(201);
  }
  await q(`UPDATE workstations SET connected=false, last_seen_at = now() - interval '2 days' WHERE id=$1`, [
    ws.down,
  ]);
  await q(`UPDATE workstations SET connected=true, last_seen_at = $2::timestamptz WHERE id=$1`, [
    ws.up,
    await serverNow(),
  ]);

  await page.goto('/settings');
  const line = page.getByTestId('health-lines').locator('li', { hasText: 'Hlt Down' });
  await expect(line).toContainText('Offline for 2 days');
  await expect(line.getByRole('link')).toHaveCount(1); // exactly one fix
  await line.getByRole('link').click();
  await expect(page).toHaveURL(/\/settings\/computers/);

  const offline = page.getByTestId(`offline-${ws.down}`);
  await expect(offline).toBeVisible();
  await expect(offline).toContainText('stopped answering');
  await expect(offline).toContainText('Most often it was restarted and Guildwise did not start again.');
  await expect(offline).toContainText('Alder, Aspen work here.');
  await expect(offline.getByRole('button', { name: 'Try to reconnect' })).toBeVisible();
  await expect(offline.getByRole('button', { name: 'Move its work to Hlt Up' })).toBeVisible();
});

test('Move its work moves the agents to the other computer and the line updates', async () => {
  await page.goto('/settings/computers');
  const offline = page.getByTestId(`offline-${ws.down}`);
  await offline.getByRole('button', { name: 'Move its work to Hlt Up' }).click();
  const dlg = page.getByRole('dialog');
  await expect(dlg.getByTestId('move-all-preview')).toBeVisible();
  await dlg.getByRole('button', { name: 'Move 2 agents' }).click();
  await expect(dlg.getByTestId('move-all-result')).toContainText('2 moved to Hlt Up');
  const left = await q<{ n: number }>(
    `SELECT count(*)::int AS n FROM agents WHERE workstation_id=$1 AND status <> 'retired' AND NOT is_builtin`,
    [ws.down],
  );
  expect(left[0]!.n).toBe(0);
  const there = await q<{ n: number }>(
    `SELECT count(*)::int AS n FROM agents WHERE workstation_id=$1 AND status <> 'retired' AND NOT is_builtin`,
    [ws.up],
  );
  expect(there[0]!.n).toBe(2);
  await dlg
    .getByRole('button', { name: /Close|Done/ })
    .first()
    .click();
  await page.goto('/settings');
  await expect(page.getByTestId('health-lines').locator('li', { hasText: 'Hlt Down' })).toContainText(
    'Nothing waits for it.',
  );
});

test('with a computer offline the sidebar health line opens the overview, not the old Workstations page', async () => {
  await page.goto('/desk');
  const health = page.getByTestId('health-line').first();
  await expect(health).toHaveAttribute('data-state', 'check', { timeout: 30_000 });
  await expect(health).toHaveAttribute('href', '/settings');
  await health.click();
  await expect(page).toHaveURL(/\/settings$/);
  await expect(page.getByRole('heading', { name: 'Is everything working?' })).toBeVisible();
  await expect(page.getByTestId('health-lines').locator('li', { hasText: 'Hlt Down' })).toBeVisible();
});

test('Settings > Phones and watches is the devices page the setup hub step points at', async () => {
  await page.goto('/settings');
  await page.getByRole('link', { name: 'Phones and watches' }).first().click();
  await expect(page).toHaveURL(/\/settings\/devices$/);
  await expect(page.getByTestId('devices-page')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Phones and watches', exact: true })).toBeVisible();
  await expect(page.getByText('Where decisions reach you, and what each device may decide.')).toBeVisible();
  await expect(page.getByTestId('devices-add')).toHaveAttribute('href', '/start/devices');
  // this person has no device yet: the list offers one row per kind
  await expect(page.getByTestId('devices-empty')).toBeVisible();
});

test('the notification sign-up lives on Your account', async () => {
  await page.goto('/settings/account');
  await expect(page.getByRole('heading', { name: 'Notifications', exact: true })).toBeVisible();
  // this server has no Web Push keys: the sign-up says so instead of offering the button
  await expect(page.getByTestId('push-disabled')).toBeVisible();
});

test('Check again answers with a toast and the org health read lists this organization computers only', async () => {
  const r = await api.get('/api/org/health');
  expect(r.status(), await r.text()).toBe(200);
  const body = await r.json();
  const names = (body.computers as Array<{ name: string }>).map((c) => c.name).sort();
  expect(names).toEqual(['Hlt Down', 'Hlt Up']);
  await page.goto('/settings');
  await page.getByRole('button', { name: 'Check again' }).first().click();
  await expect(page.getByText(/Checked \d+ things just now|No computer is online to check\./)).toBeVisible();
});

test('the personal settings live on /settings/account and More pages on /settings/more', async () => {
  await page.goto('/settings/account');
  await expect(page.getByTestId('change-picture')).toBeVisible();
  await page.goto('/settings/more');
  await expect(page.getByTestId('more-pages')).toBeVisible();
});

test('/settings/org shows one Organization header and keeps its tabs', async () => {
  await page.goto('/settings/org?tab=members');
  await expect(page.getByRole('heading', { name: 'Organization', exact: true })).toHaveCount(1);
});

test('Computers shows a card for each computer', async () => {
  await page.goto('/settings/computers');
  await expect(page.getByTestId('workstation-Hlt Down')).toBeVisible();
  await expect(page.getByTestId('workstation-Hlt Up')).toBeVisible();
});

test('a failing check shows its one fix, the fix opens the right screen, and passing lines only open their section', async () => {
  // The runner's last preflight report, as the server stores it: code hosting needs the user, the rest is fine.
  const checks = [
    { id: 'sandbox', title: 'Private space', detail: 'The private space is ready.', state: 'ok' },
    { id: 'ai-runtime-sign-in', title: 'Claude', detail: 'Signed in.', state: 'ok' },
    {
      id: 'git-host-sign-in',
      title: 'Code hosting sign-in',
      detail: 'GitHub is not signed in on this computer.',
      state: 'needs_you',
      fixId: 'connect-code-hosting',
    },
    { id: 'docker-cli', title: 'Docker', detail: 'Docker is installed.', state: 'ok' },
  ];
  await q(
    `UPDATE workstations SET preflight=$2::jsonb, preflight_checked_at=now(), preflight_requested_at=NULL,
            connected=true, last_seen_at=$3::timestamptz WHERE id=$1`,
    [ws.up, JSON.stringify(checks), await serverNow()],
  );
  await page.goto('/settings');
  const lines = page.getByTestId('health-lines');
  const code = lines.locator('li', { hasText: 'Code hosting' });
  await expect(code).toContainText('Not connected');
  await expect(code).toHaveAttribute('data-tone', 'failing');
  await expect(code.getByRole('link', { name: /^Open / })).toHaveCount(0);
  await expect(code.getByRole('link')).toHaveCount(1);
  await expect(code.getByRole('link')).toHaveText(/Connect/);

  const ai = lines.locator('li', { hasText: 'AI account' });
  await expect(ai).toContainText('Claude signed in');
  await expect(ai).toHaveAttribute('data-tone', 'ok');
  await expect(ai.getByRole('link')).toHaveCount(1);
  await expect(ai.getByRole('link', { name: 'Open AI account' })).toBeVisible();

  const tools = lines.locator('li', { hasText: 'Tools' });
  await expect(tools).toContainText('All tools your projects need are installed');
  await expect(tools.getByRole('link', { name: 'Open Tools' })).toBeVisible();

  await code.getByRole('link').click();
  await expect(page).toHaveURL(/\/settings\/code$/);
  await expect(page.getByRole('heading', { name: 'Code hosting', exact: true })).toBeVisible();
});

test('a stored report with Off (optional) lines and a state this server does not know loads, and none of them is a problem', async () => {
  const checks = [
    { id: 'sandbox', title: 'Private space', detail: 'The private space is ready.', state: 'ok' },
    { id: 'ai-runtime-sign-in', title: 'Claude', detail: 'Signed in.', state: 'ok' },
    { id: 'git-host-sign-in', title: 'Code hosting sign-in', detail: 'GitHub is signed in.', state: 'ok' },
    { id: 'docker-daemon', title: 'Docker', detail: 'Docker is off on this computer.', state: 'optional' },
    {
      id: 'yt-dlp',
      title: 'Video downloader',
      detail: 'From a newer runner.',
      state: 'a-state-from-the-future',
    },
  ];
  await q(
    `UPDATE workstations SET preflight=$2::jsonb, preflight_checked_at=now(), preflight_requested_at=NULL,
            connected=true, last_seen_at=$3::timestamptz WHERE id=$1`,
    [ws.up, JSON.stringify(checks), await serverNow()],
  );
  const res = await page.request.get('/api/org/health');
  expect(res.status()).toBe(200);
  const body = JSON.stringify(await res.json());
  expect(body).toContain('"optional"');
  expect(body).not.toContain('a-state-from-the-future');
  await page.goto('/settings');
  await expect(page.getByText('Could not check')).toHaveCount(0);
  const lines = page.getByTestId('health-lines');
  await expect(lines).toBeVisible();
  await expect(lines.locator('li', { hasText: 'Code hosting' })).toHaveAttribute('data-tone', 'ok');
  await expect(
    lines.locator('li[data-tone="failing"]').filter({ hasText: /Docker|Video downloader/ }),
  ).toHaveCount(0);
});

/** Store a runner report on the online computer whose code hosting record is `git`, the rest green. */
async function reportCodeHosting(git: Record<string, string>): Promise<void> {
  const checks = [
    { id: 'sandbox', title: 'Private space', detail: 'The private space is ready.', state: 'ok' },
    { id: 'ai-runtime-sign-in', title: 'Claude', detail: 'Signed in.', state: 'ok' },
    { id: 'git-host-sign-in', title: 'Code hosting sign-in', ...git },
    { id: 'docker-cli', title: 'Docker', detail: 'Docker is installed.', state: 'ok' },
  ];
  await q(
    `UPDATE workstations SET preflight=$2::jsonb, preflight_checked_at=now(), preflight_requested_at=NULL,
            connected=true, last_seen_at=$3::timestamptz WHERE id=$1`,
    [ws.up, JSON.stringify(checks), await serverNow()],
  );
}

test('GitHub signed in from the web page: the Code hosting line is green with the sign-in detail and only opens its section', async () => {
  await reportCodeHosting({ detail: 'GitHub connected as octo-e2e.', state: 'ok' });
  await page.goto('/settings');
  const code = page.getByTestId('health-lines').locator('li', { hasText: 'Code hosting' });
  await expect(code).toHaveAttribute('data-tone', 'ok');
  await expect(code).toContainText('GitHub connected as octo-e2e, checked');
  await expect(code.getByRole('button')).toHaveCount(0);
  await expect(code.getByRole('link')).toHaveCount(1);
  await code.getByRole('link', { name: 'Open Code hosting' }).click();
  await expect(page).toHaveURL(/\/settings\/code$/);
  await expect(page.getByRole('heading', { name: 'Code hosting', exact: true })).toBeVisible();
});

test('GitHub signed out on the computer: the line says why, its one Connect opens Code hosting and leads on to Integrations', async () => {
  await reportCodeHosting({
    detail: 'GitHub sign-in expired on this computer; connect again.',
    state: 'failed',
    fixId: 'connect-code-hosting',
  });
  await page.goto('/settings');
  const code = page.getByTestId('health-lines').locator('li', { hasText: 'Code hosting' });
  await expect(code).toHaveAttribute('data-tone', 'failing');
  await expect(code).toContainText('GitHub sign-in expired on this computer; connect again.');
  await expect(code.getByRole('link', { name: /^Open / })).toHaveCount(0);
  await expect(code.getByRole('link')).toHaveCount(1);
  await code.getByRole('link', { name: 'Connect' }).click();
  await expect(page).toHaveURL(/\/settings\/code$/);
  await expect(page.getByRole('heading', { name: 'Code hosting', exact: true })).toBeVisible();
  await expect(page.getByText('Sign in once. No keys to make.')).toBeVisible();
  // its Connect GitHub leads to today's Integrations, where the user picks the computer to sign in on (the GitHub panel
  // itself needs the runner's git report and is covered by the github-signin spec)
  await page.getByRole('link', { name: 'Connect GitHub' }).click();
  await expect(page).toHaveURL(/\/integrations/);
  await expect(page.getByRole('heading', { name: 'Integrations' })).toBeVisible();
  await expect(page.getByText('Hlt Up').first()).toBeVisible();
});

test('/settings/tools shows the Tools help and one Settings > Tools breadcrumb', async () => {
  await page.goto('/settings/tools');
  const crumbs = page.getByRole('navigation', { name: 'Breadcrumb' }).locator('li');
  await expect(crumbs).toHaveText(['Settings', 'Tools']);
  await page.getByTestId('page-help-button').click();
  const panel = page.getByTestId('page-help');
  await expect(panel).toBeVisible();
  await expect(panel.getByRole('heading', { name: 'Tools', exact: true }).first()).toBeVisible();
  await expect(panel).not.toContainText('Is everything working?');
  await page.keyboard.press('Escape');
});

test('the personal settings on /settings/account still save', async () => {
  await page.goto('/settings/account');
  const zone = page.getByTestId('timezone');
  await expect(zone).toBeVisible();
  const target = (await zone.inputValue()) === 'Europe/Amsterdam' ? 'Asia/Tokyo' : 'Europe/Amsterdam';
  await zone.selectOption(target);
  await expect(page.getByText('Time zone saved').first()).toBeVisible();
  const expert = page.getByTestId('git-expert');
  await expect(expert).toBeEnabled();
  const was = await expert.isChecked();
  await expert.click();
  await expect(expert).toBeChecked({ checked: !was });
  await expect(expert).toBeEnabled();
  await page.reload();
  await expect(page.getByTestId('timezone')).toHaveValue(target);
  await expect(page.getByTestId('git-expert')).toBeChecked({ checked: !was });
});

test('two-factor setup still starts from /settings/account', async () => {
  await page.goto('/settings/account');
  await page.getByTestId('set-up-2fa').click();
  const dlg = page.getByRole('dialog', { name: 'Set up two-factor login' });
  await expect(dlg).toBeVisible();
  await dlg.getByLabel('Your password').fill(HEALTHY.password);
  await dlg.getByRole('button', { name: 'Continue' }).click();
  // the key to scan: the server started the setup for this account (not finished here, so later logins stay one-step)
  await expect(dlg.getByRole('form', { name: 'Confirm the code' })).toBeVisible();
  await expect(dlg.getByText('No camera? Enter this key by hand:')).toBeVisible();
  await page.keyboard.press('Escape');
});

test('the pages around Settings still open: the approvals of a computer and what each AI plan allows', async () => {
  await page.goto(`/settings/computers/${ws.up}/approvals`);
  await expect(page.getByRole('heading', { name: 'Approvals', exact: true })).toBeVisible();
  await expect(page.getByTestId('held-items')).toBeVisible();
  await page.goto('/ai/plans');
  await expect(page.getByRole('heading', { name: 'What each plan allows', level: 1 })).toBeVisible();
  await expect(page.getByTestId('plans-claude')).toBeVisible();
});
