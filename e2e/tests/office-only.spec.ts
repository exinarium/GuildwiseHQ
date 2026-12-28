import { rmSync } from 'node:fs';
import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { pool, q } from '../support/db.ts';
import { ADMIN, BASE_URL, OFFICER, paths } from '../support/env.ts';
import { pairRunner } from '../support/runner.ts';

// Office work only, the fallback for a Windows PC that cannot run the Linux feature (GWP-244). The installer script is never
// run here (it needs Windows); this spec plays its part: the progress reports it sends (`linux-feature needs_you` with a
// reason, `office-key` fail, ...) and a workstation that is office only. The runner CLI refuses `--office` off Windows and
// the server accepts it only for win32, so the office workstation is a paired (mock) runner whose mode is set in the
// database, and that is never started (its hello would turn it back into a full computer, as it should).
test.describe.configure({ mode: 'serial' });

let page: Page;
let api: APIRequestContext;
const HOME = paths.runnerHome('office-only');

test.beforeAll(async ({ browser }) => {
  await inviteAndAccept(await apiAs(ADMIN.email, ADMIN.password), OFFICER);
  api = await apiAs(OFFICER.email, OFFICER.password);
  page = await (await browser.newContext({ storageState: await api.storageState() })).newPage();
});
test.afterAll(async () => {
  rmSync(HOME, { recursive: true, force: true });
  await pool.end();
});

const tokenOf = (command: string) => /\/install\/([^/]+)\//.exec(command)?.[1] as string;
const report = (token: string, body: Record<string, string>) =>
  fetch(`${BASE_URL}/install/${token}/progress`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

async function openWindowsWizard(): Promise<string> {
  await page.goto('/workstations');
  const add = page.getByTestId('add-workstation-empty').or(page.getByTestId('add-workstation-button'));
  await add.first().click();
  await page.getByTestId('os-windows').click();
  await page.getByTestId('get-install-command').click();
  await expect(page.getByTestId('install-command')).toContainText("irm '");
  return tokenOf((await page.getByTestId('install-command').innerText()).trim());
}

test('no reason: the normal setup is unchanged and the office option is not shown', async () => {
  const token = await openWindowsWizard();
  await expect(page.getByTestId('install-progress')).toHaveAttribute('data-state', 'waiting');
  expect((await report(token, { step: 'installer', status: 'start', detail: 'windows' })).status).toBe(200);
  await expect(page.getByTestId('install-progress')).toHaveAttribute('data-state', 'running');
  await expect(page.getByTestId('office-choices')).toHaveCount(0);
  await expect(page.getByText('Start with office work only')).toHaveCount(0);
});

test('no administrator rights: the drawn choices, office work only last and not selected, with the reason', async () => {
  const token = await openWindowsWizard();
  await report(token, { step: 'installer', status: 'start', detail: 'windows' });
  await report(token, {
    step: 'linux-feature',
    status: 'needs_you',
    detail: 'no administrator rights',
    reason: 'no_admin',
  });
  const choices = page.getByTestId('office-choices');
  await expect(choices).toBeVisible();
  await expect(choices).toHaveAttribute('data-reason', 'no_admin');
  await expect(choices).toContainText('This PC is managed by someone else.');
  await expect(choices).toContainText('Ask my IT person');
  await expect(choices).toContainText('Use another computer or a server');
  await expect(choices).toContainText('Start with office work only');
  await expect(choices).toContainText('Try again as administrator');
  const items = page.getByTestId('office-choice');
  await expect(items).toHaveCount(4);
  for (const i of [0, 1, 2, 3]) await expect(items.nth(i)).toHaveAttribute('data-selected', 'false');
  await expect(items.nth(2)).toContainText('Start with office work only');
  await expect(choices.getByRole('link')).toHaveAttribute(
    'href',
    /install-troubleshooting|office|administrator/,
  );
  await page.screenshot({ path: `${paths.vaults}/office-no-admin.png`, fullPage: true });

  // the PC goes on the normal way (an administrator): the choices go away
  await report(token, { step: 'Paired', status: 'ok', detail: 'x' });
  await expect(page.getByTestId('office-choices')).toHaveCount(0);
});

test('virtualization off: the choices of the other drawn screen, office work only added last', async () => {
  const token = await openWindowsWizard();
  await report(token, { step: 'installer', status: 'start', detail: 'windows' });
  await report(token, {
    step: 'linux-feature',
    status: 'needs_you',
    detail: 'virtualization is off',
    reason: 'virtualization_off',
  });
  const choices = page.getByTestId('office-choices');
  await expect(choices).toHaveAttribute('data-reason', 'virtualization_off');
  await expect(choices).toContainText('A setting inside this PC is switched off.');
  await expect(choices).toContainText('Show me how');
  await expect(choices).toContainText('Use an always-on server instead');
  await expect(choices).toContainText('I switched it on, check again');
  const items = page.getByTestId('office-choice');
  await expect(items).toHaveCount(4);
  await expect(items.nth(2)).toContainText('Start with office work only');
  for (const i of [0, 1, 2, 3]) await expect(items.nth(i)).toHaveAttribute('data-selected', 'false');
  await expect(choices.getByRole('link')).toHaveAttribute('href', /windows-virtualization|office/);
});

test('a rejected key shows the failed state with a way to retry; the key never reaches this page', async () => {
  const token = await openWindowsWizard();
  await report(token, { step: 'installer', status: 'start', detail: 'windows' });
  await report(token, { step: 'office', status: 'ok', detail: 'runner installed' });
  await expect(page.getByTestId('office-setting-up')).toBeVisible();
  await report(token, { step: 'office-key', status: 'needs_you', detail: 'waiting for the key' });
  await expect(page.getByTestId('office-key')).toBeVisible();
  await expect(page.getByTestId('office-key')).toContainText('stays on that PC');
  await report(token, { step: 'office-key', status: 'fail', detail: 'Anthropic refused this key.' });
  const failed = page.getByTestId('office-failed');
  await expect(failed).toBeVisible();
  await expect(failed).toContainText('Anthropic refused this key.');
  await expect(failed.getByRole('button', { name: /try again/i })).toBeVisible();
  await page.screenshot({ path: `${paths.vaults}/office-key-rejected.png`, fullPage: true });
  // nothing was registered or hired
  expect((await q<{ n: string }>(`SELECT count(*) AS n FROM workstations WHERE mode='office'`))[0]?.n).toBe(
    '0',
  );
});

test('the server refuses a pair request for office work only from a non-Windows runner', async () => {
  const res = await fetch(`${BASE_URL}/api/runner/pair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: 'AAAA-AAAA', name: 'x', platform: 'linux', mode: 'office' }),
  });
  expect(res.status).toBeGreaterThanOrEqual(400);
  expect(res.status).toBeLessThan(500);
});

test('an office-only workstation: badge on the screen; code role and repository are refused with the explanation', async () => {
  const code = (
    (await (await api.post('/api/workstations/pairing-codes', { data: {} })).json()) as { code: string }
  ).code;
  pairRunner(BASE_URL, code, 'Office Laptop', HOME);
  await q(`UPDATE workstations SET mode='office', office_reason='no_admin' WHERE name='Office Laptop'`);
  const ws = (await q<{ id: string }>(`SELECT id FROM workstations WHERE name='Office Laptop'`))[0]
    ?.id as string;

  await page.goto('/workstations');
  const card = page.getByTestId('workstation-Office Laptop');
  await expect(card).toBeVisible();
  await expect(card.getByTestId('office-only')).toContainText('Office work only');
  await page.screenshot({ path: `${paths.vaults}/office-badge.png`, fullPage: true });

  // the API says so
  const list = (await (await api.get('/api/workstations')).json()) as {
    workstations: { id: string; mode?: string; officeReason?: string }[];
  };
  const dto = list.workstations.find((w) => w.id === ws);
  expect(dto?.mode).toBe('office');
  expect(dto?.officeReason).toBe('no_admin');

  // a code role: refused with the explanation, no agent made
  const before = (await q<{ n: string }>(`SELECT count(*) AS n FROM agents`))[0]?.n;
  const hire = await api.post('/api/agents', {
    data: { name: 'Office Builder', roleKey: 'builder', seniority: 'junior', workstationId: ws, capacity: 1 },
  });
  expect(hire.status()).toBe(409);
  expect(JSON.stringify(await hire.json())).toContain('office_only_workstation');
  expect((await q<{ n: string }>(`SELECT count(*) AS n FROM agents`))[0]?.n).toBe(before);

  // even a code role on the model-only runtime is refused
  const hire2 = await api.post('/api/agents', {
    data: {
      name: 'Office Builder 2',
      roleKey: 'builder',
      seniority: 'junior',
      workstationId: ws,
      runtime: 'direct-model',
      model: 'anthropic:claude-sonnet-5-5',
      capacity: 1,
    },
  });
  expect(hire2.status()).toBe(409);

  // a repository for a project whose only computer is office only
  const proj = await api.post('/api/projects', {
    data: { key: 'OFC', name: 'Office code', workflowKey: 'code' },
  });
  expect(proj.status()).toBeLessThan(300);
  const projectId =
    ((await proj.json()) as { id?: string; project?: { id: string } }).id ??
    (await q<{ id: string }>(`SELECT id FROM projects WHERE key='OFC'`))[0]?.id;
  const repo = await api.post(`/api/projects/${projectId}/repos`, {
    data: { name: 'app', remoteUrl: 'https://github.com/example/app.git' },
  });
  expect(repo.status()).toBe(409);
  expect(JSON.stringify(await repo.json())).toContain('office_only_workstation');
  expect(
    (await q<{ n: string }>(`SELECT count(*) AS n FROM project_repos WHERE project_id=$1`, [projectId]))[0]
      ?.n,
  ).toBe('0');

  // no code card is ever dispatched to it: nothing is assigned to its agents
  expect(
    (
      await q<{ n: string }>(`SELECT count(*) AS n FROM agents WHERE workstation_id=$1 AND NOT is_devops`, [
        ws,
      ])
    )[0]?.n,
  ).toBe('0');
});
