import { execFileSync } from 'node:child_process';
import { type APIRequestContext, expect, type Page, type Response, test } from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { pool, q, waitFor } from '../support/db.ts';
import { ADMIN, BASE_URL, DATABASE_URL, PLANNER, paths, ROOT } from '../support/env.ts';
import { killRunner, pairRunner, startRunner } from '../support/runner.ts';

// A project from one sentence (2.0 B4): Ada drafts the plan on the runner (mock model), the user edits it, nothing is
// created until "Start the project". The old new-project dialog keeps working.
test.describe.configure({ mode: 'serial' });

const HOME = paths.runnerHome('project-plan');
let api: APIRequestContext;
let page: Page;
let orgId: string;
let baseAgents = 0;

const BOOKING = 'A booking site for my dog-grooming salon, with text reminders and a deposit at booking.';
const PHONE = 'A phone app that lets my sailing club members check the weather and book a boat.';
const RESEARCH = 'A weekly research digest of new papers on battery chemistry for my team.';

const counts = async () => {
  const one = async (sql: string) => Number((await q<{ n: string }>(sql, [orgId]))[0]?.n ?? 0);
  return {
    projects: await one('SELECT count(*) n FROM projects WHERE org_id=$1'),
    cards: await one('SELECT count(*) n FROM cards WHERE org_id=$1'),
    agents: await one("SELECT count(*) n FROM agents WHERE org_id=$1 AND role_key <> 'ceo'"),
  };
};
// After "Start the project" the app opens the setup page of the new bootstrap job (np-06), /new/<jobId>.
const SETUP_URL = /\/new\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const jobsOf = async (key: string) =>
  Number(
    (
      await q<{ n: string }>(
        'SELECT count(*) n FROM bootstrap_jobs j JOIN projects p ON p.id=j.project_id WHERE p.org_id=$1 AND p.key=$2',
        [orgId, key],
      )
    )[0]?.n,
  );
const draftRows = async () =>
  Number(
    (
      await q<{ n: string }>(
        "SELECT count(*) n FROM project_plan_drafts WHERE org_id=$1 AND state <> 'started'",
        [orgId],
      )
    )[0]?.n,
  );

const describeIt = async (text: string) => {
  await page.goto('/new');
  await page.getByTestId('plan-sentence').fill(text);
  await page.getByTestId('plan-draft').click();
};
const discard = async () => {
  await page.getByTestId('plan-discard').first().click();
  await expect.poll(draftRows).toBe(0);
};
const open = async (id: string) => {
  await page.getByTestId(`plan-toggle-${id}`).click();
  await expect(page.getByTestId(`plan-toggle-${id}`)).toHaveAttribute('aria-expanded', 'true');
};
const close = async (id: string) => {
  await page.getByTestId(`plan-toggle-${id}`).click();
  await expect(page.getByTestId(`plan-toggle-${id}`)).toHaveAttribute('aria-expanded', 'false');
};

test.beforeAll(async ({ browser }) => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  await inviteAndAccept(admin, PLANNER);
  // The built-in CEO (Ada) of the new organization is made by a data migration that ran before the role catalogue existed.
  execFileSync('pnpm', ['--filter', '@aom/server', 'exec', 'tsx', `${ROOT}/e2e/support/provision-ceo.ts`], {
    cwd: ROOT,
    env: { ...process.env, DATABASE_URL, AOM_NO_LEAN_TEAM: 'true' },
    stdio: 'pipe',
  });
  api = await apiAs(PLANNER.email, PLANNER.password);
  page = await (
    await browser.newContext({
      storageState: await api.storageState(),
      viewport: { width: 1280, height: 900 },
    })
  ).newPage();
  const code = (await (await api.post('/api/workstations/pairing-codes', { data: {} })).json())
    .code as string;
  pairRunner(BASE_URL, code, 'Plan Box', HOME);
  startRunner({}, HOME);
  await waitFor(
    'runner connected',
    async () => (await (await api.get('/api/workstations')).json()).workstations as any[],
    (w) => w[0]?.connected === true,
    30_000,
  );
  const agents = (await (await api.get('/api/agents')).json()).agents as any[];
  const ada = agents.find((a) => a.roleKey === 'ceo' || a.isCeo || a.role === 'ceo');
  expect(ada, 'the organization has its CEO').toBeTruthy();
  const res = await api.patch(`/api/agents/${ada.id}`, { data: { runtime: 'mock', model: 'mock' } });
  expect(res.ok(), await res.text()).toBeTruthy();
  orgId = (await (await api.get('/api/org')).json()).id as string;
  baseAgents = (await counts()).agents;
});
test.afterAll(async () => {
  killRunner('SIGTERM', HOME);
  await pool.end();
});

test('empty state: the Projects page offers "Start your first project" and /new shows the empty describe screen', async () => {
  await page.goto('/projects');
  await expect(page.getByText('No projects yet')).toBeVisible();
  await page.getByRole('link', { name: 'Start your first project' }).click();
  await expect(page).toHaveURL(/\/new$/);
  await expect(page.getByRole('heading', { name: 'What do you want to build?' })).toBeVisible();
  await expect(page.getByText('Or start from')).toBeVisible();
  // eight starting points and "I already have code" (B6)
  await expect(page.getByTestId('plan-tiles').getByRole('button')).toHaveCount(9);
  await expect(page.getByTestId('plan-tile-existing-code')).toHaveText('I already have code');
  await expect(page.getByTestId('plan-draft')).toBeDisabled();
});

for (const [label, sentence, name] of [
  ['booking site', BOOKING, 'Salon bookings'],
  ['phone app', PHONE, null],
  ['research digest', RESEARCH, 'Weekly research digest'],
] as const) {
  test(`a ${label} sentence gives a valid plan with six sections`, async () => {
    await describeIt(sentence);
    await expect(page.getByTestId('plan-view')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('plan-heading')).toContainText('Here is the plan for');
    if (name) await expect(page.getByTestId('plan-heading')).toContainText(name);
    for (const id of ['built', 'code', 'team', 'tools', 'runs', 'cards'])
      await expect(page.getByTestId(`plan-section-${id}`)).toBeVisible();
    await expect(page.getByTestId('plan-start')).toBeVisible();
    const [row] = await q<{ plan: any; state: string }>(
      "SELECT plan, state FROM project_plan_drafts WHERE org_id=$1 AND state='ready'",
      [orgId],
    );
    expect(row?.plan.builtWith.alternatives).toHaveLength(2);
    expect(row?.plan.firstCards.length).toBeGreaterThanOrEqual(1);
    expect(row?.plan.key).toMatch(/^[A-Z][A-Z0-9]{1,9}$/);
    // nothing exists before Start
    expect(await counts()).toEqual({ projects: 0, cards: 0, agents: baseAgents });
    await discard();
  });
}

test('a starting point gives a valid plan through the same screen', async () => {
  await page.goto('/new');
  await page.getByTestId('plan-tile-research').click();
  await expect(page.getByTestId('plan-view')).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId('plan-section-built')).toBeVisible();
  await discard();
});

test('an existing repository as the input needs a repository this user had read (B6); an unknown one is refused', async () => {
  const res = await api.post('/api/project-plan', {
    headers: { 'x-aom-org': orgId },
    data: { source: { kind: 'repository', inspectionId: '3f2b8c1e-5d4a-4e7b-9a60-1c2d3e4f5a6b' } },
  });
  expect(res.status(), await res.text()).toBe(404);
  expect(await draftRows()).toBe(0);
});

test('every section opens to edit; edits are kept after a reload and after signing out and in', async () => {
  await describeIt(BOOKING);
  await expect(page.getByTestId('plan-view')).toBeVisible({ timeout: 60_000 });

  // Code lives in: name and key
  await open('code');
  await page.getByTestId('plan-name').fill('Paws and Claws');
  await page.getByTestId('plan-key').fill('PAWS');
  await close('code');
  await expect(page.getByTestId('plan-heading')).toContainText('Paws and Claws');

  // Built with: another choice
  await open('built');
  const radios = page.locator('input[name="plan-built-with"]');
  await expect(radios).toHaveCount(3);
  await radios.nth(1).check();
  const builtId = await radios.nth(1).getAttribute('data-testid');
  await close('built');
  const builtSummary = await page.getByTestId('plan-summary-built').innerText();

  // Team
  await open('team');
  await expect(page.getByTestId('plan-crew-roles')).toBeVisible();
  const reviewerCount = page.getByTestId('plan-role-count-reviewer');
  const reviewerBefore = Number(await reviewerCount.innerText());
  await page.getByTestId('plan-role-more-reviewer').click();
  await expect(reviewerCount).toHaveText(String(reviewerBefore + 1));
  await close('team');
  const teamSummary = await page.getByTestId('plan-summary-team').innerText();

  // Tools: flip the first switch
  await open('tools');
  const sw = page.getByRole('switch').first();
  const before = await sw.isChecked();
  await sw.setChecked(!before);
  await close('tools');

  // Where it runs
  await open('runs');
  await expect(page.getByText('Every card gets its own test copy', { exact: false })).toBeVisible();
  await close('runs');

  // First cards: add one and change the first title
  await open('cards');
  await page.getByTestId('plan-card-title-0').fill('Paws first card');
  await page.getByTestId('plan-card-add').click();
  const added = await page.locator('[data-testid^="plan-card-title-"]').count();
  await page.getByTestId(`plan-card-title-${added - 1}`).fill('Extra card');
  await close('cards');

  const check = async () => {
    await expect(page.getByTestId('plan-heading')).toContainText('Paws and Claws');
    await expect(page.getByTestId('plan-summary-built')).toHaveText(builtSummary);
    await expect(page.getByTestId('plan-summary-team')).toHaveText(teamSummary);
    await expect(page.getByTestId('plan-summary-code')).toContainText('paws');
    await expect(page.getByTestId('plan-summary-cards')).toContainText('PAWS-1 Paws first card');
    await expect(page.getByTestId('plan-summary-cards')).toContainText('Extra card');
    await open('tools');
    expect(await page.getByRole('switch').first().isChecked()).toBe(!before);
    await close('tools');
    await open('built');
    await expect(page.getByTestId(builtId as string)).toBeChecked();
    await close('built');
  };
  await check();
  await page.reload();
  await expect(page.getByTestId('plan-view')).toBeVisible();
  await check();

  // sign out and back in (a new browser session)
  const api2 = await apiAs(PLANNER.email, PLANNER.password);
  const page2 = await (
    await page
      .context()
      .browser()!
      .newContext({ storageState: await api2.storageState() })
  ).newPage();
  await page2.goto('/new');
  await expect(page2.getByTestId('plan-heading')).toContainText('Paws and Claws');
  await expect(page2.getByTestId('plan-summary-cards')).toContainText('Extra card');
  await page2.context().close();
});

test('invalid edits are refused: an empty name, a malformed key and a used key', async () => {
  // make a used key: another project in the organization
  const made = await api.post('/api/projects', { data: { key: 'USED', name: 'Used key project' } });
  expect(made.status(), await made.text()).toBe(201);
  await page.goto('/new');
  await expect(page.getByTestId('plan-view')).toBeVisible();

  await open('code');
  await page.getByTestId('plan-name').fill('');
  await page.getByTestId('plan-toggle-code').click();
  await expect(page.getByTestId('plan-toggle-code')).toHaveAttribute('aria-expanded', 'true');
  await expect(
    page
      .getByText(/name/i)
      .filter({ hasText: /(give|enter|needs|required|empty)/i })
      .first(),
  ).toBeVisible();

  await page.getByTestId('plan-name').fill('Paws and Claws');
  await page.getByTestId('plan-key').fill('1 bad key');
  await page.getByTestId('plan-toggle-code').click();
  await expect(page.getByTestId('plan-toggle-code')).toHaveAttribute('aria-expanded', 'true');
  await expect(
    page
      .getByText(/key/i)
      .filter({ hasText: /(letter|capital|use|between|only)/i })
      .first(),
  ).toBeVisible();

  await page.getByTestId('plan-key').fill('USED');
  await page.getByTestId('plan-toggle-code').click();
  await expect(page.getByText('This key is already used by another project.')).toBeVisible();
  await expect(page.getByTestId('plan-toggle-code')).toHaveAttribute('aria-expanded', 'true');

  // the saved draft was not changed by the refused edits
  const [row] = await q<{ plan: any }>(
    "SELECT plan FROM project_plan_drafts WHERE org_id=$1 AND state='ready'",
    [orgId],
  );
  expect(row?.plan.key).toBe('PAWS');
  // the API refuses too
  const draft = await (await api.get('/api/project-plan', { headers: { 'x-aom-org': orgId } })).json();
  const bad = await api.put('/api/project-plan', {
    headers: { 'x-aom-org': orgId },
    data: { version: draft.version, plan: { ...draft.plan, key: 'USED' } },
  });
  expect(bad.status()).toBe(409);
  await discard();
});

test('a vague sentence gives "I need to know..."; answering it gives a plan', async () => {
  await describeIt('Something for my shop');
  await expect(page.getByTestId('plan-question')).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId('plan-question-text')).toContainText(/^I need to know/);
  expect(await counts()).toEqual({ projects: 1, cards: 0, agents: baseAgents }); // only the USED project from the key test
  await page
    .getByTestId('plan-answer')
    .fill('A booking site where customers reserve an appointment at my salon.');
  await page.getByTestId('plan-answer-send').click();
  await expect(page.getByTestId('plan-view')).toBeVisible({ timeout: 60_000 });
  await discard();
});

test('an answer from Ada that is not a plan shows the failed state and no plan', async () => {
  await describeIt(`${BOOKING} [mock:bad-plan]`);
  await expect(page.getByTestId('plan-failed')).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId('plan-failed')).toHaveAttribute('data-failure', 'bad_output');
  await expect(page.getByText('Ada could not draft the plan.')).toBeVisible();
  await expect(page.getByTestId('plan-view')).toHaveCount(0);
  const [row] = await q<{ plan: unknown; state: string }>(
    'SELECT plan, state FROM project_plan_drafts WHERE org_id=$1',
    [orgId],
  );
  expect(row?.state).toBe('failed');
  expect(row?.plan).toBeNull();
  await discard();
});

test('the waiting state shows while Ada plans', async () => {
  await describeIt(`${BOOKING} [mock:slow]`);
  await expect(page.getByTestId('plan-waiting')).toBeVisible();
  await expect(page.getByText('Ada is drafting the plan')).toBeVisible();
  await expect(page.getByText('Reading what you asked for')).toBeVisible();
  await expect(page.getByText('Choosing a stack and a team that fits your AI plan')).toBeVisible();
  await expect(page.getByTestId('plan-view')).toBeVisible({ timeout: 90_000 });
  await discard();
});

test('runner offline gives the failed state; Try again works once the runner is back', async () => {
  killRunner('SIGTERM', HOME);
  await waitFor(
    'runner gone',
    async () => (await (await api.get('/api/workstations')).json()).workstations as any[],
    (w) => w[0]?.connected === false,
    30_000,
  );
  await describeIt(BOOKING);
  await expect(page.getByTestId('plan-failed')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('plan-failed')).toHaveAttribute('data-failure', 'offline');
  await expect(page.getByText('Ada could not reach Plan Box.')).toBeVisible();
  await expect(page.getByText('Your sentence is saved.', { exact: false })).toBeVisible();
  startRunner({}, HOME);
  await waitFor(
    'runner back',
    async () => (await (await api.get('/api/workstations')).json()).workstations as any[],
    (w) => w[0]?.connected === true,
    30_000,
  );
  await page.getByTestId('plan-retry').click();
  await expect(page.getByTestId('plan-view')).toBeVisible({ timeout: 60_000 });
  expect((await counts()).projects).toBe(1);
});

test('Start the project creates exactly one project and opens its setup page; throwing away leaves nothing', async () => {
  const before = await counts();
  await open('code');
  await page.getByTestId('plan-key').fill('SALON');
  await close('code');
  await page.getByTestId('plan-start').click();
  await expect(page).toHaveURL(SETUP_URL, { timeout: 60_000 });
  const jobId = page.url().split('/new/')[1];
  // the setup page shows the eight steps of this job (np-06)
  await expect(page.getByTestId('bootstrap-steps').or(page.getByTestId('setup-ready'))).toBeVisible();
  expect(
    Number(
      (
        await q<{ n: string }>(
          'SELECT count(*) n FROM bootstrap_jobs j JOIN projects p ON p.id=j.project_id WHERE j.id=$1 AND p.key=$2',
          [jobId, 'SALON'],
        )
      )[0]?.n,
    ),
  ).toBe(1);
  expect(await jobsOf('SALON')).toBe(1);
  const after = await counts();
  expect(after.projects).toBe(before.projects + 1);
  expect(
    Number(
      (await q<{ n: string }>("SELECT count(*) n FROM projects WHERE org_id=$1 AND key='SALON'", [orgId]))[0]
        ?.n,
    ),
  ).toBe(1);

  // throw away: nothing is left behind
  const base = await counts();
  await describeIt(PHONE);
  await expect(page.getByTestId('plan-view')).toBeVisible({ timeout: 60_000 });
  await discard();
  expect(await counts()).toEqual(base);
  await expect(page).toHaveURL(/\/projects/);
});

test('two Start requests at once create exactly one project and no server error', async () => {
  // a draft left open by an earlier step would be reused by describeIt; start clean
  if ((await draftRows()) > 0) {
    await page.goto('/new');
    await discard();
  }
  const before = await counts();
  await describeIt(BOOKING);
  await expect(page.getByTestId('plan-view')).toBeVisible({ timeout: 60_000 });
  await open('code');
  await page.getByTestId('plan-key').fill('TWIN');
  await close('code');
  await expect
    .poll(
      async () =>
        (
          await q<{ key: string }>(
            "SELECT plan->>'key' AS key FROM project_plan_drafts WHERE org_id=$1 AND state <> 'started'",
            [orgId],
          )
        )[0]?.key,
    )
    .toBe('TWIN');
  const draft = await (await api.get('/api/project-plan', { headers: { 'x-aom-org': orgId } })).json();
  const version = (draft.draft ?? draft).version as number;
  expect(typeof version).toBe('number');
  const responses = await Promise.all(
    [0, 1].map(() =>
      api.post('/api/project-plan/start', { headers: { 'x-aom-org': orgId }, data: { version } }),
    ),
  );
  const statuses = responses.map((r) => r.status()).sort();
  expect(statuses).toHaveLength(2);
  // the second Start either is refused or answers with the same job (one job per draft)
  expect(statuses.filter((s) => s === 201).length).toBeGreaterThanOrEqual(1);
  expect(
    statuses.every((s) => s < 500),
    `statuses ${statuses.join(',')}`,
  ).toBe(true);
  expect(
    Number(
      (await q<{ n: string }>("SELECT count(*) n FROM projects WHERE org_id=$1 AND key='TWIN'", [orgId]))[0]
        ?.n,
    ),
  ).toBe(1);
  expect((await counts()).projects).toBe(before.projects + 1);
  expect(await jobsOf('TWIN')).toBe(1);
  const bodies = await Promise.all(responses.map((r) => r.json().catch(() => ({}))));
  const jobIds = new Set(bodies.map((b: any) => b.jobId).filter(Boolean));
  expect(jobIds.size, JSON.stringify(bodies)).toBe(1);
  expect(await draftRows()).toBe(0);
});

test('no sign-in, token or key is kept in a draft', async () => {
  await describeIt(BOOKING);
  await expect(page.getByTestId('plan-view')).toBeVisible({ timeout: 60_000 });
  const rows = await q<Record<string, unknown>>('SELECT * FROM project_plan_drafts WHERE org_id=$1', [orgId]);
  const text = JSON.stringify(rows);
  expect(text).not.toMatch(/password|token|api[_-]?key|BEGIN [A-Z ]*PRIVATE KEY|sk-[A-Za-z0-9]{10}/i);
  await discard();
});

test('an edited draft is kept over a projection rebuild; throwing it away afterwards leaves nothing', async () => {
  await describeIt(RESEARCH);
  await expect(page.getByTestId('plan-view')).toBeVisible({ timeout: 60_000 });
  await open('code');
  await page.getByTestId('plan-name').fill('Battery papers');
  await page.getByTestId('plan-key').fill('BATT');
  await close('code');
  await open('cards');
  await page.getByTestId('plan-card-title-0').fill('Collect the feeds');
  await close('cards');
  await expect(page.getByTestId('plan-summary-cards')).toContainText('BATT-1 Collect the feeds');
  const openDraft = async () =>
    (
      await q<{ plan: any; state: string }>(
        "SELECT plan, state FROM project_plan_drafts WHERE org_id=$1 AND state <> 'started'",
        [orgId],
      )
    )[0];
  await expect.poll(async () => (await openDraft())?.plan?.key).toBe('BATT');
  const before = await counts();

  const out = execFileSync('pnpm', ['--filter', '@aom/server', 'run', 'projections:rebuild'], {
    cwd: ROOT,
    env: { ...process.env, DATABASE_URL },
    encoding: 'utf8',
    stdio: 'pipe',
  });
  expect(out).toMatch(/replayed \d+ events/);

  const row = await openDraft();
  expect(row?.state).toBe('ready');
  expect(row?.plan).toMatchObject({ name: 'Battery papers', key: 'BATT' });
  await page.reload();
  await expect(page.getByTestId('plan-view')).toBeVisible();
  await expect(page.getByTestId('plan-heading')).toContainText('Battery papers');
  await expect(page.getByTestId('plan-summary-cards')).toContainText('BATT-1 Collect the feeds');
  expect(await counts()).toEqual(before);

  await discard();
  expect(await counts()).toEqual(before);
  expect(
    Number(
      (await q<{ n: string }>("SELECT count(*) n FROM projects WHERE org_id=$1 AND key='BATT'", [orgId]))[0]
        ?.n,
    ),
  ).toBe(0);
});

test('regression: the Projects "New project" dialog still creates a project', async () => {
  await page.goto('/projects?new=1');
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await dialog.getByLabel(/name/i).first().fill('Old way');
  await dialog.getByLabel(/key/i).first().fill('OLDW');
  await dialog.getByRole('button', { name: /^(Create|Create project)$/ }).click();
  await expect
    .poll(async () =>
      Number(
        (await q<{ n: string }>("SELECT count(*) n FROM projects WHERE org_id=$1 AND key='OLDW'", [orgId]))[0]
          ?.n,
      ),
    )
    .toBe(1);
});

test('a double click on Start the project creates exactly one project and opens its setup page', async () => {
  const before = await counts();
  await describeIt(RESEARCH);
  await expect(page.getByTestId('plan-view')).toBeVisible({ timeout: 60_000 });
  await open('code');
  await page.getByTestId('plan-key').fill('DBLC');
  await close('code');
  const starts: number[] = [];
  const onResponse = (r: Response) => {
    if (r.url().endsWith('/api/project-plan/start') && r.request().method() === 'POST')
      starts.push(r.status());
  };
  page.on('response', onResponse);
  await page.getByTestId('plan-start').dblclick();
  const keyCount = async () =>
    Number(
      (await q<{ n: string }>("SELECT count(*) n FROM projects WHERE org_id=$1 AND key='DBLC'", [orgId]))[0]
        ?.n,
    );
  await expect.poll(keyCount).toBe(1);
  await expect.poll(() => starts.length).toBeGreaterThanOrEqual(1);
  expect((await counts()).projects).toBe(before.projects + 1);
  // the person lands on the new project's setup page, not back on an empty describe screen
  await expect(page, `start responses: ${starts.join(',')}`).toHaveURL(SETUP_URL, {
    timeout: 30_000,
  });
  page.off('response', onResponse);
  expect(await jobsOf('DBLC')).toBe(1);
});

test('a triple click while the first Start is still slow sends one request and opens the setup page', async () => {
  const before = await counts();
  await describeIt(BOOKING);
  await expect(page.getByTestId('plan-view')).toBeVisible({ timeout: 60_000 });
  await open('code');
  await page.getByTestId('plan-key').fill('TRPL');
  await close('code');
  const sent: string[] = [];
  // hold the first request for two seconds, as on a slow network
  await page.route('**/api/project-plan/start', async (route) => {
    sent.push(route.request().method());
    await new Promise((r) => setTimeout(r, 2_000));
    await route.continue();
  });
  const startButton = page.getByTestId('plan-start');
  await startButton.click({ clickCount: 3 });
  // and once more while the request is still on its way
  await startButton.click({ force: true, timeout: 1_000 }).catch(() => {});
  await expect(page).toHaveURL(SETUP_URL, { timeout: 30_000 });
  await page.unroute('**/api/project-plan/start');
  expect(sent.filter((m) => m === 'POST')).toHaveLength(1);
  expect(await jobsOf('TRPL')).toBe(1);
  expect(
    Number(
      (await q<{ n: string }>("SELECT count(*) n FROM projects WHERE org_id=$1 AND key='TRPL'", [orgId]))[0]
        ?.n,
    ),
  ).toBe(1);
  expect((await counts()).projects).toBe(before.projects + 1);
  expect(await draftRows()).toBe(0);
});

test('a refused Start shows the error, keeps the plan, and a retry opens the setup page', async () => {
  const before = await counts();
  await describeIt(PHONE);
  await expect(page.getByTestId('plan-view')).toBeVisible({ timeout: 60_000 });
  await open('code');
  await page.getByTestId('plan-key').fill('RTRY');
  await close('code');
  let refused = 0;
  await page.route('**/api/project-plan/start', async (route) => {
    if (refused === 0) {
      refused += 1;
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'internal', message: 'Something went wrong' }),
      });
      return;
    }
    await route.continue();
  });
  const startButton = page.getByTestId('plan-start');
  await startButton.click();
  // the refusal shows on the plan, nothing is created, and the button can be pressed again
  await expect(page.getByTestId('plan-view')).toBeVisible();
  await expect(page.getByTestId('plan-view').getByRole('alert').first()).toBeVisible();
  await expect(page).toHaveURL(/\/new/);
  await expect(startButton).toBeEnabled();
  expect((await counts()).projects).toBe(before.projects);
  expect(await draftRows()).toBe(1);
  await startButton.click();
  await expect(page).toHaveURL(SETUP_URL, { timeout: 30_000 });
  await page.unroute('**/api/project-plan/start');
  expect(refused).toBe(1);
  expect(await jobsOf('RTRY')).toBe(1);
  expect((await counts()).projects).toBe(before.projects + 1);
  expect(await draftRows()).toBe(0);
});

test('the plan screen warns when the open crew is larger than the seats the AI plan runs at once, and stays usable when the seats are not known', async () => {
  const capacity = { mode: 'known' as 'known' | 'unknown' | 'fail', requests: 0 };
  await page.route('**/api/ai-capacity', async (route) => {
    capacity.requests += 1;
    if (capacity.mode === 'fail') {
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: { code: 'internal', message: 'boom' } }),
      });
      return;
    }
    const org =
      capacity.mode === 'known' ? { state: 'known', seats: 3, label: 'Claude' } : { state: 'unknown' };
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ org, accounts: [] }) });
  });
  await describeIt(BOOKING);
  await expect(page.getByTestId('plan-view')).toBeVisible({ timeout: 60_000 });
  const view = page.getByTestId('plan-view');
  const card = view.getByTestId('ai-plan-card');
  await expect(card).toBeVisible();
  await open('team');
  const capacityLine = view.getByTestId('plan-crew-capacity');
  const turns = view.getByTestId('plan-crew-turns');
  const roleRows = view.locator('[data-testid^="plan-role-count-"]');
  const setAll = async (target: number) => {
    const keys = (
      await roleRows.evaluateAll((els) => els.map((e) => e.getAttribute('data-testid') ?? ''))
    ).map((t) => t.replace('plan-role-count-', ''));
    for (const key of keys) {
      const count = view.getByTestId(`plan-role-count-${key}`);
      for (let i = 0; i < 6 && Number(await count.innerText()) > target; i++) {
        await view.getByTestId(`plan-role-less-${key}`).click();
      }
    }
  };

  // the capacity line in plain words
  await expect(capacityLine).toContainText(/\d+ people can work at the same time on .+ and your AI plan\./);

  // over: raise every role above the seats -> take turns
  for (const key of ['builder', 'reviewer', 'tester']) {
    const more = view.getByTestId(`plan-role-more-${key}`);
    for (let i = 0; i < 4; i++) {
      if (await more.isEnabled()) await more.click();
    }
  }
  await expect(turns).toBeVisible();
  await expect(turns).toContainText(
    /Your team has \d+ people, so they take turns\. It is slower, not more expensive\./,
  );

  // within: lower everything to zero -> no take-turns text
  await setAll(0);
  await expect(turns).toHaveCount(0);
  // advisory: Start stays enabled
  await close('team');
  await expect(page.getByTestId('plan-start')).toBeEnabled();

  // seat count not known: no warning, the rest renders
  capacity.mode = 'unknown';
  await page.reload();
  await expect(page.getByTestId('plan-view')).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId('ai-plan-unknown')).toBeVisible();
  await expect(page.getByText('Not known yet')).toBeVisible();
  await expect(page.getByTestId('plan-crew-turns')).toHaveCount(0);
  await expect(page.getByTestId('plan-start')).toBeEnabled();

  // failed request: unknown state, and no request storm
  capacity.mode = 'fail';
  await page.reload();
  await expect(page.getByTestId('plan-view')).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId('ai-plan-unknown')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('plan-crew-turns')).toHaveCount(0);
  await expect(page.getByTestId('plan-start')).toBeEnabled();
  const seen = capacity.requests;
  await page.waitForTimeout(4_000);
  expect(capacity.requests - seen).toBeLessThanOrEqual(2);
  await expect(page.getByTestId('ai-plan-unknown')).toBeVisible();

  await page.unroute('**/api/ai-capacity');
  await discard();
});

// ---- A starting point from the stack catalogue (B4 follow-up) ----
test('a stack picked from the catalogue gives a plan through the same screen, built by code, and Edit keeps the starter', async () => {
  await page.goto('/new');
  await expect(page.getByTestId('plan-tiles').getByRole('button')).toHaveCount(9);
  const pick = page.getByTestId('plan-pick-stack');
  await expect(pick).toHaveText('Start from a stack');
  // reachable from the keyboard
  await pick.focus();
  await expect(pick).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('plan-starter-pick')).toBeVisible();
  await page.getByTestId('plan-starter-nextjs').click();
  await expect(page.getByTestId('plan-view')).toBeVisible({ timeout: 60_000 });
  for (const id of ['built', 'code', 'team', 'tools', 'runs', 'cards'])
    await expect(page.getByTestId(`plan-section-${id}`)).toBeVisible();
  await expect(page.getByTestId('plan-start')).toBeVisible();
  await expect(page.getByTestId('plan-summary-built')).toContainText('Next.js');
  await expect(page.getByTestId('plan-redraft')).toBeVisible();
  const [row] = await q<{ plan: any; source: any; state: string }>(
    "SELECT plan, source, state FROM project_plan_drafts WHERE org_id=$1 AND state='ready'",
    [orgId],
  );
  expect(row?.source).toEqual({ kind: 'starter', starterId: 'nextjs' });
  expect(row?.plan.builtWith.chosen).toBe('nextjs');
  expect(row?.plan.builtWith.alternatives).toHaveLength(2);
  expect(row?.plan.firstCards.length).toBeGreaterThanOrEqual(1);
  expect(row?.plan.key).toMatch(/^[A-Z][A-Z0-9]{1,9}$/);

  // Edit: pick another stack; the source follows
  await page.getByTestId('plan-redraft').click();
  await page.getByTestId('plan-pick-stack').click();
  await page.getByTestId('plan-starter-django').click();
  await expect(page.getByTestId('plan-summary-built')).toContainText('Django', { timeout: 60_000 });
  const [row2] = await q<{ plan: any; source: any }>(
    "SELECT plan, source FROM project_plan_drafts WHERE org_id=$1 AND state='ready'",
    [orgId],
  );
  expect(row2?.source).toEqual({ kind: 'starter', starterId: 'django' });
  expect(row2?.plan.builtWith.chosen).toBe('django');
  expect(await draftRows()).toBe(1);
  await discard();
});

test('a starter plan can be started: one project is created and the setup page opens', async () => {
  const before = await counts();
  await page.goto('/new');
  await page.getByTestId('plan-pick-stack').click();
  await page.getByTestId('plan-starter-nextjs').click();
  await expect(page.getByTestId('plan-view')).toBeVisible({ timeout: 60_000 });
  await open('code');
  await page.getByTestId('plan-key').fill('STRT');
  await close('code');
  await page.getByTestId('plan-start').click();
  await expect(page).toHaveURL(SETUP_URL, { timeout: 60_000 });
  expect(await jobsOf('STRT')).toBe(1);
  expect((await counts()).projects).toBe(before.projects + 1);
  expect(await draftRows()).toBe(0);
});

test('a starter plan Try again after a failure becomes ready without asking the computer', async () => {
  await page.goto('/new');
  await page.getByTestId('plan-pick-stack').click();
  await page.getByTestId('plan-starter-astro').click();
  await expect(page.getByTestId('plan-view')).toBeVisible({ timeout: 60_000 });
  const cmds = async () =>
    Number(
      (await q<{ n: string }>("SELECT count(*) n FROM runner_commands WHERE type LIKE 'project.plan%'"))[0]
        ?.n,
    );
  const before = await cmds();
  await q("UPDATE project_plan_drafts SET state='failed', failure='error', plan=NULL WHERE org_id=$1", [
    orgId,
  ]).catch(() => {});
  await page.reload();
  if (await page.getByTestId('plan-failed').isVisible()) {
    await page.getByTestId('plan-retry').click();
    await expect(page.getByTestId('plan-view')).toBeVisible({ timeout: 60_000 });
  }
  expect(await cmds()).toBe(before);
  const [row] = await q<{ source: any; state: string }>(
    "SELECT source, state FROM project_plan_drafts WHERE org_id=$1 AND state <> 'started'",
    [orgId],
  );
  expect(row?.state).toBe('ready');
  expect(row?.source).toEqual({ kind: 'starter', starterId: 'astro' });
  await discard();
});

test('an unknown starter id is refused with a 4xx and a readable message; no draft is made', async () => {
  const res = await api.post('/api/project-plan', {
    headers: { 'x-aom-org': orgId },
    data: { source: { kind: 'starter', starterId: 'no-such-stack' } },
  });
  expect(res.status(), await res.text()).toBe(400);
  expect(await res.text()).toMatch(/stack/i);
  expect(await draftRows()).toBe(0);
});

test('a sentence that contains a secret is refused with a 4xx and no draft', async () => {
  const res = await api.post('/api/project-plan', {
    headers: { 'x-aom-org': orgId },
    data: { source: { kind: 'sentence', text: 'A site. My key is sk-abcdefghijklmnopqrstuvwxyz123456' } },
  });
  expect(res.status()).toBeGreaterThanOrEqual(400);
  expect(res.status()).toBeLessThan(500);
  expect(await draftRows()).toBe(0);
});
