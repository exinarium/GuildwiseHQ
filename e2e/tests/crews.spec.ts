import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { q, waitFor } from '../support/db.ts';
import { ADMIN, BASE_URL, CREWER, paths } from '../support/env.ts';
import { pairRunner, startRunner } from '../support/runner.ts';

// Crews (2.0 B3): the crew picker with the seat warning, the one-step crew hire and the old one-agent hire.
test.describe.configure({ mode: 'serial' });

const HOME = paths.runnerHome('crews');
let api: APIRequestContext;
let page: Page;
let workstationId: string;
let projectId: string;

const account = (plan?: string) => ({
  key: 'main',
  main: true,
  source: 'config_dir',
  email: 'crewer@example.test',
  ...(plan ? { plan, planFacts: { type: 'max', tier: 'default_claude_max_5x' } } : {}),
  login: 'ok',
  usage: 'ok',
});
const setRuntimes = (plan?: string) =>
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
        accounts: [account(plan)],
      },
    ]),
  ]);

const openDialog = async () => {
  await page.goto('/agents');
  await page.getByRole('button', { name: 'Hire a crew' }).first().click();
  return page.getByRole('form', { name: 'Hire a crew' });
};

test.beforeAll(async ({ browser }) => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  await inviteAndAccept(admin, CREWER);
  api = await apiAs(CREWER.email, CREWER.password);
  page = await (await browser.newContext({ storageState: await api.storageState() })).newPage();
  const code = (await (await api.post('/api/workstations/pairing-codes', { data: {} })).json())
    .code as string;
  pairRunner(BASE_URL, code, 'Crew Box', HOME);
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
  const proj = await api.post('/api/projects', { data: { key: 'CRW', name: 'Crew project' } });
  expect(proj.status(), await proj.text()).toBe(201);
  projectId = (await proj.json()).project.id;
});

test('full crew on a three-seat plan warns, the product crew fits', async () => {
  await setRuntimes('claude_max');
  const form = await openDialog();
  await form.getByRole('radio', { name: /Full crew/ }).check();
  await expect(form.getByText('More than your plan runs at once').first()).toBeVisible();
  await expect(form.getByText('This crew wants 5.', { exact: false })).toBeVisible();
  await form.getByRole('radio', { name: /Product crew/ }).check();
  await expect(form.getByText('More than your plan runs at once')).toHaveCount(1); // only the chip on Full crew
  await expect(form.getByText('This crew wants')).toHaveCount(0);
  await expect(form.getByText('Fits your Claude plan. No extra AI charge from Guildwise.')).toBeVisible();
});

test('an unsized plan shows Not known yet and no warning', async () => {
  await setRuntimes(undefined);
  const form = await openDialog();
  await form.getByRole('radio', { name: /Full crew/ }).check();
  await expect(form.getByText('Not known yet')).toBeVisible();
  await expect(form.getByText('More than your plan runs at once')).toHaveCount(0);
  await expect(form.getByText('This crew wants')).toHaveCount(0);
});

test('hiring the full crew in one step lists all seven agents without a reload', async () => {
  await setRuntimes('claude_max');
  const form = await openDialog();
  await form.getByLabel('Project').selectOption(projectId);
  await form.getByRole('radio', { name: /Full crew/ }).check();
  await form.getByRole('button', { name: 'Hire the crew' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const rows = await waitFor(
    'seven crew agents',
    () =>
      q<{ name: string; workstation_id: string }>(
        'SELECT name, workstation_id FROM agents WHERE NOT is_builtin AND allowed_project_ids @> ARRAY[$1]::uuid[]',
        [projectId],
      ),
    (r) => r.length === 7,
    20_000,
  );
  expect(rows.every((r) => r.workstation_id === workstationId)).toBe(true);
  for (const n of ['Margaret', 'Olga', 'Linus', 'Grace', 'Edsger', 'Barbara', 'Hopper'])
    await expect(page.getByTestId(`agent-${n}`)).toBeVisible();
  await expect(page.getByTestId('agent-Hopper')).toContainText(/Writer/i);
  await expect(page.getByTestId('agent-Hopper')).toContainText('Crew Box');
});

test('a crew hire that cannot be done hires nobody and names the reason', async () => {
  // no computer reachable: the server refuses, one error, nothing hired
  const before = (await q('SELECT count(*)::int AS n FROM agents WHERE NOT is_builtin'))[0] as any;
  const res = await api.post('/api/crews/hire', {
    data: { crewId: 'solo', projectId, workstationId: '00000000-0000-4000-8000-000000000000' },
  });
  expect(res.ok()).toBe(false);
  expect((await res.json()).error.message).toContain('The crew was not hired.');
  const after = (await q('SELECT count(*)::int AS n FROM agents WHERE NOT is_builtin'))[0] as any;
  expect(after.n).toBe(before.n);
});

test('the one-agent Hire agent form still works', async () => {
  await page.goto('/agents');
  await page.getByRole('button', { name: 'Hire agent' }).first().click();
  const form = page.getByRole('form', { name: 'Hire agent' });
  await form.getByLabel('Role', { exact: true }).selectOption({ label: 'Builder' });
  await form.getByLabel('Runtime').selectOption('mock');
  await form.getByLabel('Model').fill('opus');
  await form.getByLabel('Name', { exact: true }).fill('Solo Sam');
  await form.getByRole('button', { name: 'Hire', exact: true }).click();
  await expect(page.getByTestId('agent-Solo Sam')).toBeVisible();
});
