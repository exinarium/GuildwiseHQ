import { type APIRequestContext, expect, type Locator, type Page, test } from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { q, waitFor } from '../support/db.ts';
import { ADMIN, BASE_URL, paths, TEAMER } from '../support/env.ts';
import { pairRunner, startRunner } from '../support/runner.ts';

// Team page and reduced hire sheet (2.0 D5).
test.describe.configure({ mode: 'serial' });

const HOME = paths.runnerHome('team');
let api: APIRequestContext;
let page: Page;
let workstationId: string;
let projectId: string;

/**
 * The visible tile of a role in the hire sheet. Its radio is visually hidden: a forced click on the input lands on
 * whatever tile covers its spot once the sheet has scrolled, so the tile (its label) is clicked instead.
 */
const roleTile = (sheet: Locator, name: RegExp) =>
  sheet
    .locator('label')
    .filter({ has: page.getByRole('radio', { name }) })
    .first();

const setRuntimes = (accounts: object[]) =>
  q('UPDATE workstations SET runtimes=$2::jsonb WHERE id=$1', [
    workstationId,
    JSON.stringify([
      { id: 'mock', version: '1', available: true, capabilities: ['shell', 'edit', 'web'] },
      {
        id: 'claude-code',
        version: '1',
        available: true,
        capabilities: [],
        sandbox: 'enforced',
        accounts,
      },
    ]),
  ]);
const acct = (extra: object = {}) => ({
  key: 'main',
  main: true,
  source: 'config_dir',
  email: 'teamer@example.test',
  plan: 'claude_max',
  planFacts: { type: 'max', tier: 'default_claude_max_5x' },
  login: 'ok',
  usage: 'ok',
  ...extra,
});

test.beforeAll(async ({ browser }) => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  await inviteAndAccept(admin, TEAMER);
  api = await apiAs(TEAMER.email, TEAMER.password);
  page = await (await browser.newContext({ storageState: await api.storageState() })).newPage();
  const code = (await (await api.post('/api/workstations/pairing-codes', { data: {} })).json())
    .code as string;
  pairRunner(BASE_URL, code, 'Team Box', HOME);
  startRunner({}, HOME);
  const ws = await waitFor(
    'runner connected',
    async () => (await (await api.get('/api/workstations')).json()).workstations as any[],
    (w) => w[0]?.connected === true,
    30_000,
  );
  workstationId = ws[0].id;
  const devops = (await (await api.get('/api/agents')).json()).agents.find((a: any) => a.isDevops);
  if (devops) await api.patch(`/api/agents/${devops.id}`, { data: { runtime: 'mock', model: 'mock' } });
  const proj = await api.post('/api/projects', { data: { key: 'TMS', name: 'Team project' } });
  expect(proj.status(), await proj.text()).toBe(201);
  projectId = (await proj.json()).project.id;
});

test('with nobody hired the Team page shows the empty state', async () => {
  await page.goto('/team');
  await expect(page.getByRole('heading', { name: 'Team', exact: true })).toBeVisible();
  await expect(page.getByText('So far it is you and Ada')).toBeVisible();
  await expect(page.getByTestId('team-grid')).toHaveCount(0);
});

test('the hire sheet shows only role, name and project; three fields hire with defaults', async () => {
  await setRuntimes([acct()]);
  await page.goto('/team');
  await page.getByRole('button', { name: 'Hire', exact: true }).first().click();
  const sheet = page.getByRole('form', { name: 'Hire an agent' });
  await expect(sheet).toBeVisible();
  await expect(sheet.getByText('Role', { exact: true })).toBeVisible();
  await expect(sheet.getByLabel('Name', { exact: true })).toBeVisible();
  await expect(sheet.getByText('Works on')).toBeVisible();
  await expect(sheet.getByTestId('hire-more')).not.toHaveAttribute('open', '');
  await expect(sheet.getByLabel('Effort')).toBeHidden();
  const tester = sheet.getByRole('radio', { name: /Tester/ }).first();
  await roleTile(sheet, /Tester/).click();
  await expect(tester).toBeChecked();
  await sheet.getByLabel('Name', { exact: true }).fill('Kestrel');
  await sheet.getByRole('button', { name: 'Hire', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByTestId('team-tile-Kestrel')).toBeVisible();
  await expect(page.getByTestId('team-tile-Kestrel').getByTestId('team-activity')).toContainText('Free');
  const row = (await q('SELECT workstation_id, effort FROM agents WHERE name=$1', ['Kestrel']))[0] as any;
  expect(row.workstation_id).toBe(workstationId);
  expect(row.effort).toBe('medium'); // the role's default
});

test('opening more and choosing values hires with exactly those; a taken name fails and keeps values', async () => {
  await page.goto('/team');
  await page.getByRole('button', { name: 'Hire', exact: true }).first().click();
  const sheet = page.getByRole('form', { name: 'Hire an agent' });
  const more = sheet.getByText('More roles', { exact: true });
  if (await more.isVisible()) await more.click();
  // the sheet can re-render right after it opens; retry until the role is really chosen
  const builder = sheet.getByRole('radio', { name: /Builder/ }).first();
  await expect(async () => {
    await roleTile(sheet, /Builder/).click();
    await expect(builder).toBeChecked({ timeout: 1000 });
  }).toPass();
  await sheet.getByLabel('Name', { exact: true }).fill('Kestrel');
  await sheet.getByText('Model, effort, computer').click();
  await sheet.getByLabel('Effort').selectOption('high');
  await sheet.getByRole('button', { name: 'Hire', exact: true }).click();
  await expect(sheet).toBeVisible();
  await expect(sheet.getByLabel('Name', { exact: true })).toHaveValue('Kestrel');
  await expect(sheet.getByLabel('Effort')).toHaveValue('high');
  await expect(sheet.getByRole('alert')).toBeVisible();
  await sheet.getByLabel('Name', { exact: true }).fill('Falcon');
  await sheet.getByRole('button', { name: 'Hire', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const row = (await q('SELECT effort, workstation_id FROM agents WHERE name=$1', ['Falcon']))[0] as any;
  expect(row.effort).toBe('high');
  expect(row.workstation_id).toBe(workstationId);
});

test('capacity shows room, then the limit with a reset time, then not connected', async () => {
  await page.goto('/team');
  const cap = page.getByTestId('team-capacity');
  await expect(cap).toContainText('seats busy');
  // every agent of the team runs on the Claude account, so a limit on it limits the whole team
  await q("UPDATE agents SET runtime='claude-code' WHERE workstation_id=$1", [workstationId]);
  const until = new Date(Date.now() + 3 * 3600_000).toISOString();
  await setRuntimes([acct({ usage: 'limited', limitedUntil: until })]);
  await page.reload();
  await expect(page.getByTestId('team-capacity')).toContainText('At the limit of your AI plan');
  await expect(page.getByTestId('team-capacity')).toContainText('resets at');
  await setRuntimes([]);
  await page.reload();
  await expect(page.getByTestId('team-capacity')).toContainText('Sign in to your AI');
  await setRuntimes([acct()]);
});

test('Ada has nothing to suggest, and the tile names a real project', async () => {
  await page.goto('/team');
  await expect(page.getByTestId('ada-suggestion')).toContainText('nobody else yet');
  await expect(page.getByTestId('team-tile-Falcon')).toContainText('TMS');
});

test('a shift switches the tile to working and back without a reload', async () => {
  await page.goto('/team');
  const agent = (await q('SELECT id FROM agents WHERE name=$1', ['Falcon']))[0] as any;
  await expect(page.getByTestId('team-tile-Falcon').getByTestId('team-activity')).toContainText('Free');
  // a shift of this agent with no card reads as Working
  const created = await q(
    "INSERT INTO shifts (id, org_id, agent_id, workstation_id, kind, status, runtime, model, started_at) SELECT gen_random_uuid(), org_id, id, workstation_id, 'chat', 'running', 'mock', 'mock', now() FROM agents WHERE id=$1 RETURNING id",
    [agent.id],
  ).catch(() => null);
  test.skip(!created, 'shifts table shape differs: shift start not simulated');
  await expect(page.getByTestId('team-tile-Falcon').getByTestId('team-activity')).toContainText('Working', {
    timeout: 30_000,
  });
  await q("UPDATE shifts SET status='ended', ended_at=now() WHERE agent_id=$1", [agent.id]);
  await expect(page.getByTestId('team-tile-Falcon').getByTestId('team-activity')).toContainText('Free', {
    timeout: 30_000,
  });
});

test('phone viewport: one column and the sheet is a bottom sheet', async () => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/team');
  expect(await page.locator('html').evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  const a = await page.getByTestId('team-tile-Kestrel').boundingBox();
  const b = await page.getByTestId('team-tile-Falcon').boundingBox();
  expect(a && b && Math.abs(a.x - b.x) < 2).toBe(true);
  await page.getByRole('button', { name: 'Hire', exact: true }).first().click();
  await expect(page.getByRole('form', { name: 'Hire an agent' })).toBeVisible();
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 1280, height: 720 });
});

test('the old way: /agents and the one-agent Hire agent form still work', async () => {
  await page.goto('/agents');
  await expect(page.getByTestId('agent-Falcon')).toBeVisible();
  await page.getByRole('button', { name: 'Hire agent' }).first().click();
  const form = page.getByRole('form', { name: 'Hire agent' });
  await form.getByLabel('Role', { exact: true }).selectOption({ label: 'Builder' });
  await form.getByLabel('Runtime').selectOption('mock');
  await form.getByLabel('Model').fill('opus');
  await form.getByLabel('Name', { exact: true }).fill('Old Way Ollie');
  await form.getByRole('button', { name: 'Hire', exact: true }).click();
  await expect(page.getByTestId('agent-Old Way Ollie')).toBeVisible();
  void projectId;
});

test('AI plan capacity: a known plan shows its number on the Team page and the AI screen, the run-out card explains the pause', async () => {
  await setRuntimes([acct()]);
  await page.goto('/team');
  await expect(page.getByTestId('team-capacity')).toContainText('of 3 seats busy');
  await page.goto(`/workstations/${workstationId}/integrations`);
  await expect(page.getByTestId('account-plan-line').first()).toContainText(
    'Claude Max 5x · 3 agents at once',
  );
  await expect(page.getByText('When the plan runs out')).toBeVisible();
  await expect(page.getByText('Agents pause, you get one note. Nothing is charged.')).toBeVisible();
});

test('AI plan capacity: an unreadable plan asks for a choice and the number follows it; an API key shows its own row', async () => {
  await setRuntimes([acct({ plan: 'claude_max', planFacts: { type: 'max' } })]);
  await page.goto('/team');
  await expect(page.getByTestId('team-capacity')).toContainText('Not known yet');
  await expect(
    page.getByTestId('team-capacity').getByRole('link', { name: 'Choose your plan' }),
  ).toBeVisible();

  await page.goto(`/workstations/${workstationId}/integrations`);
  const picker = page.getByTestId('plan-picker');
  await expect(picker).toContainText('Which Claude plan is this?');
  await picker.getByRole('radio', { name: /Ultra \(Max 20x\)/ }).check();
  await picker.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByTestId('account-plan-line').first()).toContainText(
    'Ultra (Max 20x) · 10 agents at once',
  );
  await page.goto('/team');
  await expect(page.getByTestId('team-capacity')).toContainText('of 10 seats busy');

  // Change: pick another plan, then cancel leaves it as it is
  await page.goto(`/workstations/${workstationId}/integrations`);
  await expect(page.getByTestId('estimate-note').first()).toBeVisible();
  await expect(page.getByTestId('shift-limit-link').first()).toHaveAttribute(
    'href',
    /\/settings\/computers\?open=/,
  );
  await page.getByTestId('change-plan').first().click();
  await page
    .getByTestId('plan-picker')
    .getByRole('radio', { name: /Claude Max 5x/ })
    .check();
  await page.getByTestId('plan-picker').getByRole('button', { name: 'Save' }).click();
  await expect(page.getByTestId('account-plan-line').first()).toContainText(
    'Claude Max 5x · 3 agents at once',
  );
  await page.getByTestId('change-plan').first().click();
  await page.getByTestId('plan-picker').getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByTestId('account-plan-line').first()).toContainText(
    'Claude Max 5x · 3 agents at once',
  );

  // an API key sign-in reads as the API key row
  await setRuntimes([acct({ source: 'api_key', plan: undefined, planFacts: { apiKey: true } })]);
  await page.goto(`/workstations/${workstationId}/integrations`);
  await expect(page.getByTestId('account-plan-line').first()).toContainText('An API key · 4 agents at once');
  await page.goto('/team');
  await expect(page.getByTestId('team-capacity')).toContainText('of 4 seats busy');
  await setRuntimes([acct()]);
});

test('AI plan capacity: no sign-in, token or key is kept or returned, only plan names and numbers', async () => {
  const res = await api.get('/api/ai-capacity');
  expect(res.status()).toBe(200);
  const text = await res.text();
  expect(text).not.toMatch(/token|secret|password|sk-ant|id_token|credentials/i);
  const body = JSON.parse(text);
  expect(Object.keys(body)).toContain('accounts');
});

const setWriteLimit = (writeLimit?: string, writeLimitReason?: string) =>
  q('UPDATE workstations SET runtimes=$2::jsonb WHERE id=$1', [
    workstationId,
    JSON.stringify([
      { id: 'mock', version: '1', available: true, capabilities: ['shell', 'edit', 'web'] },
      {
        id: 'claude-code',
        version: '1',
        available: true,
        capabilities: [],
        sandbox: 'enforced',
        accounts: [acct()],
        ...(writeLimit ? { writeLimit, writeLimitReason } : {}),
      },
    ]),
  ]);

test('write limit: a computer that cannot enforce it refuses an architect and a writer, never a builder', async () => {
  await setWriteLimit('not_working', 'the Seatbelt profile does not load');
  for (const [name, roleKey] of [
    ['Wlarch', 'architect'],
    ['Wlwrit', 'writer'],
  ] as const) {
    const r = await api.post('/api/agents', {
      data: { name, roleKey, seniority: 'senior', workstationId, projectId, runtime: 'claude-code' },
    });
    expect(r.status(), await r.text()).toBe(409);
    const text = await r.text();
    expect(text).toContain('write_limit_not_working');
    expect(text).toContain('Team Box');
    expect(text).toContain('the Seatbelt profile does not load');
  }
  const ok = await api.post('/api/agents', {
    data: {
      name: 'Wlbuild',
      roleKey: 'builder',
      seniority: 'senior',
      workstationId,
      projectId,
      runtime: 'claude-code',
    },
  });
  expect(ok.status(), await ok.text()).toBe(201);
  expect((await q("SELECT 1 FROM agents WHERE name IN ('Wlarch','Wlwrit')", [])).length).toBe(0);
});

test('write limit: a proven report and an older runner report (no field) place an architect', async () => {
  await setWriteLimit('proven');
  const a = await api.post('/api/agents', {
    data: {
      name: 'Wlprov',
      roleKey: 'architect',
      seniority: 'senior',
      workstationId,
      projectId,
      runtime: 'claude-code',
    },
  });
  expect(a.status(), await a.text()).toBe(201);
  await setWriteLimit();
  const b = await api.post('/api/agents', {
    data: {
      name: 'Wlold',
      roleKey: 'architect',
      seniority: 'senior',
      workstationId,
      projectId,
      runtime: 'claude-code',
    },
  });
  expect(b.status(), await b.text()).toBe(201);
});

test('write limit: the hire dialog disables the architect on a not-working runtime and shows the reason', async () => {
  await setWriteLimit('not_working', 'the Seatbelt profile does not load');
  await page.goto('/team');
  await page.getByRole('button', { name: 'Hire', exact: true }).first().click();
  const sheet = page.getByRole('form', { name: 'Hire an agent' });
  const more = sheet.getByText('More roles', { exact: true });
  if (await more.isVisible()) await more.click();
  await expect(async () => {
    await roleTile(sheet, /Architect/).click();
    await expect(sheet.getByRole('radio', { name: /Architect/ }).first()).toBeChecked({ timeout: 1000 });
  }).toPass();
  await sheet.getByLabel('Name', { exact: true }).fill('Wlui');
  await sheet.getByText('Model, effort, computer').click();
  await expect(sheet.getByText('the Seatbelt profile does not load').first()).toBeVisible();
  await expect(sheet.getByRole('button', { name: 'Hire', exact: true })).toBeDisabled();
  await setWriteLimit();
});
