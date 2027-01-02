import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { pool, q, waitFor } from '../support/db.ts';
import { ADMIN, BASE_URL, E2E_DIR, paths, runEmail } from '../support/env.ts';
import { addRepoRoot, killRunner, pairRunner, startRunner } from '../support/runner.ts';

// Keep the code on this computer (no git host): the new-project dialog offers it, the runner makes a bare repository in
// its own data folder, a card runs to done and merges into it, no pull request choice is shown, and moving to GitHub
// without a sign-in waits, and with a failing host shows the failed state while the project keeps running locally.
test.describe.configure({ mode: 'serial' });

const OWNER = { email: runEmail('localcode'), name: 'E2E LocalCode', password: 'localcode-password-12345' };
const HOME = paths.runnerHome('localcode');
const COMPUTER = 'Local Desktop';
const SPEC = {
  context: 'The project needs a feature.',
  requirements: 'Add the thing.',
  acceptanceCriteria: ['It works'],
  affectedAreas: 'index.js',
  constraints: 'None',
  testPlan: 'Run the tests',
};

let api: APIRequestContext;
let page: Page;
let projectId: string;
let repoId: string;
let originPath: string;
let workstationId: string;

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  });

test.beforeAll(async ({ browser }) => {
  await inviteAndAccept(await apiAs(ADMIN.email, ADMIN.password), OWNER);
  api = await apiAs(OWNER.email, OWNER.password);
  const code = (await (await api.post('/api/workstations/pairing-codes', { data: {} })).json())
    .code as string;
  pairRunner(BASE_URL, code, COMPUTER, HOME);
  const root = `${E2E_DIR}/repos-localcode`;
  mkdirSync(root, { recursive: true });
  addRepoRoot(root, HOME);
  startRunner({}, HOME);
  workstationId = await waitFor(
    'the computer is connected and keeps code',
    async () => {
      const ws = (await (await api.get('/api/workstations')).json()).workstations as Array<{
        id: string;
        connected: boolean;
        capabilities?: string[];
      }>;
      return ws.find((w) => w.connected)?.id ?? '';
    },
    (id) => id !== '',
    60_000,
  );
  page = await (await browser.newContext({ storageState: await api.storageState() })).newPage();
});

test.afterAll(async () => {
  killRunner('SIGTERM', HOME);
  await pool.end();
});

test('the contract refuses a remote address with the local choice', async () => {
  const res = await api.post('/api/projects', {
    data: {
      key: 'BAD',
      name: 'Bad local',
      code: { kind: 'local', workstationId, remoteUrl: 'https://example.com/x.git' },
    },
  });
  expect(res.status()).toBe(400);
  const res2 = await api.post('/api/projects', {
    data: { key: 'BAD', name: 'Bad local', code: { kind: 'local', workstationId: 'not-a-uuid' } },
  });
  expect(res2.status()).toBe(400);
});

test('with no git host connected the new-project dialog offers "Keep it on {computer} for now" and creates the project', async () => {
  await page.goto('/projects?new=1');
  const form = page.getByRole('form', { name: 'New project' });
  await expect(form).toBeVisible();
  await expect(page.getByTestId('github-not-connected')).toContainText(
    'GitHub is not connected yet. Connect it, or keep the code on this computer for now.',
  );
  const choice = form.getByLabel(`Keep it on ${COMPUTER} for now`);
  await expect(choice).toBeVisible();
  await expect(form.getByText('No GitHub needed. Move it there later with its history.')).toBeVisible();
  await form.getByLabel('Name', { exact: true }).first().fill('Local thing');
  await form.getByLabel('Key', { exact: true }).fill('LOC');
  await choice.check();
  await page.screenshot({ path: `${paths.vaults}/local-code-dialog.png` });
  await form.getByRole('button', { name: /^Create/ }).click();
  await expect(page.getByText('Project Local thing created')).toBeVisible();

  const rows = await waitFor(
    'the local repository is recorded',
    () =>
      q<{ id: string; project_id: string; remote_url: string; local_workstation_id: string | null }>(
        `SELECT r.id, r.project_id, r.remote_url, r.local_workstation_id FROM project_repos r
           JOIN projects p ON p.id = r.project_id WHERE p.key = 'LOC'`,
      ),
    (r) => r.length === 1,
    30_000,
  );
  const row = rows[0] as NonNullable<(typeof rows)[0]>;
  projectId = row.project_id;
  repoId = row.id;
  originPath = row.remote_url;
  expect(row.local_workstation_id).toBe(workstationId);
  // only a folder on the computer: no host, no credential
  expect(originPath).toMatch(/\/local-origins\/.+\.git$/);
  expect(originPath).not.toMatch(/https?:|@|token/i);
  const stored = JSON.stringify(await q('SELECT * FROM project_repos WHERE id=$1', [repoId])).toLowerCase();
  for (const s of ['password', 'token', 'secret']) expect(stored).not.toContain(`"${s}`);
  const dto = (await (await api.get(`/api/projects/${projectId}`)).json()) as {
    repos: Array<{ local?: unknown }>;
  };
  expect(dto.repos[0]?.local).toMatchObject({ workstationId, workstationName: COMPUTER });
  // the runner made a real bare repository
  expect(git(originPath, 'rev-parse', '--is-bare-repository').trim()).toBe('true');
  expect(git(originPath, 'log', '-1', '--format=%s', 'main').length).toBeGreaterThan(0);
});

test('the project shows where the code lives, and offers no pull request choice', async () => {
  await waitFor(
    'the workstation holds the repo',
    async () => (await (await api.get('/api/workstations')).json()).workstations[0]?.repos?.length ?? 0,
    (n) => n === 1,
    60_000,
  );
  await page.goto(`/projects/${projectId}/settings`);
  const status = page.getByTestId('local-code-local-thing');
  await expect(status).toBeVisible();
  await expect(status).toContainText(`On ${COMPUTER} for now`);
  await expect(status.getByTestId('no-pull-requests')).toHaveText(
    'Pull requests are not available until you connect a git host',
  );
  await expect(status.getByRole('button', { name: 'Connect GitHub' })).toBeVisible();
  await expect(page.getByText('Pull request I approve')).toHaveCount(0);
  await page.screenshot({ path: `${paths.vaults}/local-code-settings.png` });
});

test('a card runs to done on the local repository: the merge is on the local working branch', async () => {
  expect((await api.put(`/api/projects/${projectId}/manual-qa`, { data: { enabled: false } })).status()).toBe(
    200,
  );
  for (const [name, roleKey, seniority] of [
    ['Bo', 'builder', 'junior'],
    ['Rae', 'reviewer', 'senior'],
    ['Tess', 'tester', 'junior'],
    ['Ben', 'ba', 'senior'],
    ['Aria', 'architect', 'senior'],
  ] as const) {
    const hire = await api.post('/api/agents', {
      data: { name, roleKey, seniority, workstationId, projectId, runtime: 'mock' },
    });
    expect(hire.status(), `${name}: ${await hire.text()}`).toBe(201);
  }
  const before = git(originPath, 'rev-list', '--count', 'main').trim();
  const res = await api.post('/api/cards', {
    data: { projectId, title: 'Add the thing', cardType: 'feature', repoId, fields: SPEC, specify: true },
  });
  expect(res.status(), await res.text()).toBe(201);
  const ref = (await res.json()).card.ref as string;
  await waitFor(
    `${ref} done`,
    async () => (await q<{ status: string }>('SELECT status FROM cards WHERE ref=$1', [ref]))[0]?.status,
    (s) => s === 'done',
    240_000,
  );
  // the completion was a merge, never a pull request
  const done = await q<{ payload: { action?: string } }>(
    `SELECT e.payload FROM events e WHERE e.payload->>'cardRef' = $1 AND e.payload->>'action' IS NOT NULL ORDER BY e.id`,
    [ref],
  ).catch(() => []);
  for (const d of done) expect(d.payload.action).not.toBe('pr');
  const after = git(originPath, 'rev-list', '--count', 'main').trim();
  expect(Number(after)).toBeGreaterThan(Number(before));
  expect(git(originPath, 'ls-tree', '-r', '--name-only', 'main')).toMatch(/\S/);
  const prs = await q('SELECT 1 FROM pull_requests WHERE project_repo_id=$1', [repoId]).catch(() => []);
  expect(prs).toHaveLength(0);

  // the card page offers no pull request choice
  await page.goto(`/cards/${ref}`);
  await expect(page.getByText('Pull request', { exact: false }).first()).toHaveCount(0);
});

test('a move the git host refuses shows the failed state with a reason; the project stays local and Try again is offered', async () => {
  // the computer reports a GitHub sign-in the runner cannot actually use: the move starts and the host side fails
  await q(`UPDATE workstations SET git_connections = $2::jsonb WHERE id = $1`, [
    workstationId,
    JSON.stringify([
      {
        provider: 'github',
        host: 'github.com',
        state: 'connected',
        account: 'loc-octocat',
        method: 'cli',
        checkedAt: new Date().toISOString(),
      },
    ]),
  ]);
  await page.goto(`/projects/${projectId}/settings`);
  const status = page.getByTestId('local-code-local-thing');
  const failed = page.getByTestId('move-failed');
  await expect(status).toBeVisible();
  await status.getByRole('button', { name: 'Connect GitHub' }).click();
  await expect(failed).toBeVisible({ timeout: 90_000 });
  await expect(failed).toContainText('Could not move Local thing to GitHub');
  await expect(failed).toContainText(`Your code is still on ${COMPUTER}; nothing was lost.`);
  // the second line is the reason the move gave
  await expect(failed.locator('p').nth(1)).not.toBeEmpty();
  await expect(status.getByRole('button', { name: 'Try again' })).toBeVisible();
  await page.screenshot({ path: `${paths.vaults}/local-code-failed.png` });

  // nothing lost: still the local repository, same history
  const repo = (
    await q<{ local_workstation_id: string | null; remote_url: string }>(
      'SELECT local_workstation_id, remote_url FROM project_repos WHERE id=$1',
      [repoId],
    )
  )[0];
  expect(repo?.local_workstation_id).toBe(workstationId);
  expect(repo?.remote_url).toBe(originPath);
  expect(git(originPath, 'rev-list', '--count', 'main').trim()).not.toBe('0');
});

test('a card still runs on the local repository after the failed move', async () => {
  const res = await api.post('/api/cards', {
    data: {
      projectId,
      title: 'After the failed move',
      cardType: 'feature',
      repoId,
      fields: SPEC,
      specify: true,
    },
  });
  expect(res.status(), await res.text()).toBe(201);
  const ref = (await res.json()).card.ref as string;
  const before = git(originPath, 'rev-list', '--count', 'main').trim();
  await waitFor(
    `${ref} done`,
    async () => (await q<{ status: string }>('SELECT status FROM cards WHERE ref=$1', [ref]))[0]?.status,
    (s) => s === 'done',
    240_000,
  );
  expect(Number(git(originPath, 'rev-list', '--count', 'main').trim())).toBeGreaterThan(Number(before));
});

test('Try again with no sign-in on the computer waits for the sign-in; the project stays local', async () => {
  await q(`UPDATE workstations SET git_connections = '[]'::jsonb WHERE id = $1`, [workstationId]);
  await page.goto(`/projects/${projectId}/settings`);
  await page
    .getByTestId('local-code-local-thing')
    .getByRole('button', { name: /Connect GitHub|Try again/ })
    .click();
  const waiting = page.getByTestId('move-waiting');
  await expect(waiting).toBeVisible();
  await expect(waiting).toContainText('Connect GitHub to move the code');
  await page.screenshot({ path: `${paths.vaults}/local-code-waiting.png` });
  const repo = (
    await q<{ local_workstation_id: string | null }>(
      'SELECT local_workstation_id FROM project_repos WHERE id=$1',
      [repoId],
    )
  )[0];
  expect(repo?.local_workstation_id).toBe(workstationId);
});
