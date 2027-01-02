import { randomUUID } from 'node:crypto';
import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { pool, q } from '../support/db.ts';
import { runEmail } from '../support/env.ts';

// A project whose setup did not finish offers the way back into it on every page of the project, in the projects list and
// in the new-project flow; people who may not continue it see only "Setting up". The job is seeded as the server stores it:
// stopped at the repository step (the computer refused to create it).
test.describe.configure({ mode: 'serial' });

const STEPS = ['project', 'repository', 'tools', 'starter', 'commit', 'testcopy', 'crew', 'handover'];
const OWNER = { email: runEmail('setupback'), name: 'E2E SetupBack', password: 'setupback-password-12345' };
const GUEST = {
  email: runEmail('setupguest'),
  name: 'E2E SetupGuest',
  password: 'setupguest-password-12345',
};
const NAME = 'Coffee Corner';
const KEY = 'CCR';

let api: APIRequestContext;
let guestApi: APIRequestContext;
let owner: Page;
let guest: Page;
let projectId = '';
let jobId = '';

test.afterAll(async () => {
  await pool.end();
});

test.beforeAll(async ({ browser }) => {
  await inviteAndAccept(undefined as never, OWNER);
  await inviteAndAccept(undefined as never, GUEST);
  api = await apiAs(OWNER.email, OWNER.password);
  guestApi = await apiAs(GUEST.email, GUEST.password);
  owner = await (
    await browser.newContext({
      storageState: await api.storageState(),
      viewport: { width: 1280, height: 900 },
    })
  ).newPage();
  guest = await (
    await browser.newContext({
      storageState: await guestApi.storageState(),
      viewport: { width: 1280, height: 900 },
    })
  ).newPage();

  const created = await api.post('/api/projects', { data: { key: KEY, name: NAME } });
  expect(created.status(), await created.text()).toBe(201);
  projectId = (await created.json()).id ?? (await created.json()).project?.id;
  expect(projectId).toBeTruthy();

  // the other person is a member of the project, neither its setup's starter nor a manager of the organization
  const invited = await api.post(`/api/projects/${projectId}/members`, { data: { email: GUEST.email } });
  expect(invited.status(), await invited.text()).toBe(201);
  const accepted = await guestApi.post(`/api/projects/${projectId}/members/accept`);
  expect(accepted.ok(), await accepted.text()).toBeTruthy();

  // the setup job stopped at the repository step
  const [u] = await q<{ id: string; org_id: string }>(
    'SELECT u.id, p.org_id FROM users u, projects p WHERE u.email=$1 AND p.id=$2',
    [OWNER.email, projectId],
  );
  jobId = randomUUID();
  const spec = {
    projectName: NAME,
    projectKey: KEY,
    workingBranch: 'main',
    repository: { kind: 'local', name: 'coffee-corner' },
    builtWith: { id: 'any', name: 'Anything' },
    starter: { id: null },
    tools: [],
    workstationId: randomUUID(),
    crewId: 'solo',
    firstCards: [{ title: 'First card', description: 'Start here' }],
  };
  await q(
    `INSERT INTO bootstrap_jobs (id, org_id, project_id, started_by, workstation_id, spec, state, created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,'failed',now(),now())`,
    [jobId, u!.org_id, projectId, u!.id, randomUUID(), JSON.stringify(spec)],
  );
  for (const [i, step] of STEPS.entries()) {
    const state = i === 0 ? 'done' : i === 1 ? 'failed' : 'waiting';
    await q(
      `INSERT INTO bootstrap_steps (job_id, step, position, state, error_code, error_facts, error_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,'{}',$6,now())`,
      [
        jobId,
        step,
        i + 1,
        state,
        state === 'failed' ? 'create_refused' : null,
        state === 'failed' ? new Date() : null,
      ],
    );
  }
});

const openFromList = async (page: Page) => {
  await page.goto('/projects');
  await expect(page.getByTestId(`project-setup-${KEY}`)).toBeVisible({ timeout: 30_000 });
};

test('the project list marks the stopped project "Setup needs you", linking to its setup', async () => {
  await openFromList(owner);
  const status = owner.getByTestId(`project-setup-${KEY}`);
  await expect(status).toContainText('Setup needs you');
  await expect(status).toHaveAttribute('href', `/new/${jobId}`);
  await owner.screenshot({ path: `test-results/setup-list-1280.png` });
});

test('opening the project from the list shows the setup card on every page; Continue opens the setup', async () => {
  await openFromList(owner);
  await owner
    .getByRole('link', { name: new RegExp(NAME) })
    .first()
    .click();
  await expect(owner).toHaveURL(new RegExp(`/p/${KEY}`));
  const card = owner.getByTestId('bootstrap-progress-card');
  await expect(card).toBeVisible({ timeout: 30_000 });
  await expect(card).toContainText(NAME);
  await expect(card.getByRole('link', { name: 'Continue' })).toHaveAttribute('href', `/new/${jobId}`);

  for (const path of [
    `/p/${KEY}/board`,
    `/p/${KEY}/overview`,
    `/p/${KEY}/environments`,
    `/projects/${projectId}/settings`,
  ]) {
    await owner.goto(path);
    await expect(owner.getByTestId('bootstrap-progress-card'), path).toBeVisible({ timeout: 30_000 });
    await expect(
      owner.getByTestId('bootstrap-progress-card').getByRole('link', { name: 'Continue' }),
      path,
    ).toHaveAttribute('href', `/new/${jobId}`);
  }

  await owner.goto(`/p/${KEY}/board`);
  await owner.getByTestId('bootstrap-progress-card').getByRole('link', { name: 'Continue' }).click();
  await expect(owner).toHaveURL(new RegExp(`/new/${jobId}$`));
  await expect(owner.getByRole('heading', { name: /Coffee Corner/ })).toBeVisible();
});

test('the card and the status read at 375 px and in the dark theme', async () => {
  await owner.setViewportSize({ width: 375, height: 800 });
  await owner.emulateMedia({ colorScheme: 'dark' });
  await owner.goto(`/p/${KEY}/board`);
  const card = owner.getByTestId('bootstrap-progress-card');
  await expect(card).toBeVisible({ timeout: 30_000 });
  const box = await card.boundingBox();
  expect(box!.x + box!.width).toBeLessThanOrEqual(375);
  await expect(card.getByRole('link', { name: 'Continue' })).toBeVisible();
  await owner.screenshot({ path: `test-results/setup-board-375-dark.png` });
  await owner.goto('/projects');
  await expect(owner.getByTestId(`project-setup-${KEY}`)).toBeVisible({ timeout: 30_000 });
  await owner.screenshot({ path: `test-results/setup-list-375-dark.png` });
  await owner.setViewportSize({ width: 1280, height: 900 });
  await owner.emulateMedia({ colorScheme: 'light' });
});

test('starting a project with the same name offers to continue the setup first; another name does not', async () => {
  await owner.goto('/projects?new=1');
  const form = owner.getByRole('form', { name: 'New project' });
  await expect(form).toBeVisible({ timeout: 30_000 });
  await form.getByLabel('Name').first().fill('Something else');
  await expect(owner.getByTestId('continue-setup-offer')).toHaveCount(0);
  await form.getByLabel('Name').first().fill('  coffee corner ');
  await expect(owner.getByTestId('continue-setup-offer')).toBeVisible();
  await expect(owner.getByTestId('continue-setup-offer')).toContainText('Continue the setup');
  await expect(owner.getByTestId('continue-setup-link')).toHaveAttribute('href', `/new/${jobId}`);
});

test('a member who may not continue sees only "Setting up": no button, no link, no job id', async () => {
  await guest.goto('/projects');
  const status = guest.getByTestId(`project-setup-${KEY}`);
  await expect(status).toBeVisible({ timeout: 30_000 });
  await expect(status).toHaveText('Setting up');
  await expect(status).not.toHaveAttribute('href', /.+/);
  await guest.goto(`/p/${KEY}/board`);
  const notice = guest.getByTestId('bootstrap-setting-up');
  await expect(notice).toBeVisible({ timeout: 30_000 });
  await expect(notice).toContainText('Setting up');
  await expect(guest.getByTestId('bootstrap-progress-card')).toHaveCount(0);
  await expect(guest.locator(`a[href*="/new/${jobId}"]`)).toHaveCount(0);
  const res = await guestApi.get('/api/projects');
  expect(JSON.stringify(await res.json())).not.toContain(jobId);
});

test('when the setup is done the card and the status go away', async () => {
  await q(`UPDATE bootstrap_jobs SET state='done', finished_at=now() WHERE id=$1`, [jobId]);
  await q(`UPDATE bootstrap_steps SET state='done' WHERE job_id=$1`, [jobId]);
  await owner.goto(`/p/${KEY}/board`);
  await expect(owner.getByTestId('bootstrap-progress-card')).toHaveCount(0);
  await owner.goto('/projects');
  await expect(owner.getByRole('link', { name: new RegExp(NAME) }).first()).toBeVisible({ timeout: 30_000 });
  await expect(owner.getByTestId(`project-setup-${KEY}`)).toHaveCount(0);
  await guest.goto(`/p/${KEY}/board`);
  await expect(guest.getByTestId('bootstrap-setting-up')).toHaveCount(0);
});
