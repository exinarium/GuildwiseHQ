import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { pool, q, waitFor } from '../support/db.ts';
import {
  BASE_URL,
  DATABASE_URL,
  E2E_DIR,
  IN_AGENT_SESSION,
  LOCAL_APPROVAL_REASON,
  paths,
  ROOT,
  runEmail,
} from '../support/env.ts';
import {
  addRepoRoot,
  approveHeld,
  killRunner,
  ownerSetupBeforeStart,
  pairRunner,
  startRunner,
} from '../support/runner.ts';
import { openDeskItem } from '../support/ui.ts';

// "Start the project" as one tracked job (2.0 B5): eight steps, each with its own stored state, shown live on /new/<jobId>
// (boards np-06, np-07, np-08). The code is kept on this computer (a local folder), so no git host sign-in is needed.
test.describe.configure({ mode: 'serial' });

const STARTER = {
  email: runEmail('bootstrapper'),
  name: 'E2E Bootstrapper',
  password: 'bootstrapper-password-12345',
};
const HOME = paths.runnerHome('bootstrap');
const COMPUTER = 'Setup Box';
const BOOKING = 'A booking site for my dog-grooming salon, with text reminders and a deposit at booking.';
const STEPS = ['project', 'repository', 'tools', 'starter', 'commit', 'testcopy', 'crew', 'handover'];
const SETUP_URL = /\/new\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
let api: APIRequestContext;
let page: Page;
let orgId: string;

type Step = {
  key: string;
  state: string;
  attempt: number;
  notApplicable: boolean;
  canRetry: boolean;
  canSkip: boolean;
  error?: { code: string; title: string; body: string };
  lastError?: { code: string; at: string };
  needsYou?: { kind: string; count?: number; computer?: string };
  startedAt?: string;
  finishedAt?: string;
  updatedAt: string;
};
type Job = { id: string; state: string; projectKey: string; doneCount: number; steps: Step[] };

const job = async (id: string): Promise<Job> => {
  const res = await api.get(`/api/bootstrap-jobs/${id}`, { headers: { 'x-aom-org': orgId } });
  expect(res.ok(), await res.text()).toBeTruthy();
  const body = (await res.json()) as Job | { job: Job };
  return 'job' in body ? body.job : body;
};
const stepOf = async (id: string, key: string) => (await job(id)).steps.find((s) => s.key === key)!;
const summary = (j: Job) =>
  `${j.state}: ${j.steps.map((s) => `${s.key}=${s.state}${s.error ? `(${s.error.code})` : ''}`).join(' ')}`;
const n = async (sql: string, args: unknown[]) => Number((await q<{ n: string }>(sql, args))[0]?.n ?? 0);

/** Ada drafts the booking-site plan; the code is kept in a local folder; optionally "Empty repository" is chosen. */
const draftAndStart = async (
  key: string,
  opts: { builtWith?: string; name?: string; beforeStart?: () => Promise<void> },
) => {
  if (
    (await n("SELECT count(*) n FROM project_plan_drafts WHERE org_id=$1 AND state <> 'started'", [orgId])) >
    0
  ) {
    await page.goto('/new');
    await page.getByTestId('plan-discard').first().click();
  }
  await page.goto('/new');
  await page.getByTestId('plan-sentence').fill(BOOKING);
  await page.getByTestId('plan-draft').click();
  await expect(page.getByTestId('plan-view')).toBeVisible({ timeout: 60_000 });
  const section = async (id: string, open: boolean) => {
    const toggle = page.getByTestId(`plan-toggle-${id}`);
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', String(open));
  };
  if (opts.builtWith) {
    await section('built', true);
    await page.getByTestId('plan-section-built').locator('summary').click();
    await page.getByTestId('plan-built-any').selectOption(opts.builtWith);
    await section('built', false);
  }
  await section('code', true);
  if (opts.name) await page.getByTestId('plan-name').fill(opts.name);
  await page.getByTestId('plan-key').fill(key);
  await page.getByTestId('plan-repo-local').check();
  await section('code', false);
  await expect
    .poll(
      async () =>
        (
          await q<{ k: string; r: string }>(
            "SELECT plan->>'key' k, plan->'repository'->>'kind' r FROM project_plan_drafts WHERE org_id=$1 AND state <> 'started'",
            [orgId],
          )
        )[0],
    )
    .toEqual({ k: key, r: 'local' });
  await opts.beforeStart?.();
  await page.getByTestId('plan-start').click();
  await expect(page).toHaveURL(SETUP_URL, { timeout: 60_000 });
  return page.url().split('/new/')[1]!;
};

test.beforeAll(async ({ browser }) => {
  await inviteAndAccept(undefined as never, STARTER);
  execFileSync('pnpm', ['--filter', '@aom/server', 'exec', 'tsx', `${ROOT}/e2e/support/provision-ceo.ts`], {
    cwd: ROOT,
    env: { ...process.env, DATABASE_URL, AOM_NO_LEAN_TEAM: 'true' },
    stdio: 'pipe',
  });
  api = await apiAs(STARTER.email, STARTER.password);
  page = await (
    await browser.newContext({
      storageState: await api.storageState(),
      viewport: { width: 1280, height: 900 },
    })
  ).newPage();
  const code = (await (await api.post('/api/workstations/pairing-codes', { data: {} })).json())
    .code as string;
  pairRunner(BASE_URL, code, COMPUTER, HOME);
  const root = `${E2E_DIR}/repos-bootstrap`;
  mkdirSync(root, { recursive: true });
  addRepoRoot(root, HOME);
  // the first-time questions are finished at setup, so approving a held command is not refused
  if (!IN_AGENT_SESSION) ownerSetupBeforeStart(HOME, { setupDone: true });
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
});
test.afterAll(async () => {
  killRunner('SIGTERM', HOME);
  await pool.end();
});

let bookJob = '';

test('with the computer off, the job waits at the repository step; Home and the setup page show the progress', async () => {
  // Ada drafts the plan on the computer; the computer is then switched off before Start
  bookJob = await draftAndStart('BOOK', {
    builtWith: 'empty',
    beforeStart: async () => {
      killRunner('SIGKILL', HOME);
      await waitFor(
        'runner disconnected',
        async () => (await (await api.get('/api/workstations')).json()).workstations as any[],
        (w) => w[0]?.connected === false,
        60_000,
      );
    },
  });

  // the server step ran, the machine step is sent and waits for the computer
  await expect.poll(async () => (await stepOf(bookJob, 'project')).state, { timeout: 30_000 }).toBe('done');
  const j = await job(bookJob);
  expect(j.state, summary(j)).toBe('running');
  expect(j.steps.map((s) => s.key)).toEqual(STEPS);
  const repo = j.steps.find((s) => s.key === 'repository')!;
  expect(repo.state).toBe('running');
  expect(repo.startedAt).toBeTruthy();
  // steps that do not apply to an empty repository start as skipped (tools, test copy)
  for (const k of ['tools', 'testcopy']) {
    const s = j.steps.find((x) => x.key === k)!;
    expect(s.state, k).toBe('skipped');
    expect(s.notApplicable, k).toBe(true);
  }
  for (const k of ['starter', 'commit', 'crew', 'handover'])
    expect(j.steps.find((x) => x.key === k)!.state, k).toBe('waiting');
  // every step has its own stored row with timestamps
  const rows = await q<{ step: string; state: string; updated_at: Date }>(
    'SELECT step, state, updated_at FROM bootstrap_steps WHERE job_id=$1 ORDER BY position',
    [bookJob],
  );
  expect(rows.map((r) => r.step)).toEqual(STEPS);
  expect(rows.every((r) => r.updated_at instanceof Date)).toBe(true);

  // the setup page (np-06): title, eight lines, the running line says the computer is off
  await expect(page.getByRole('heading', { name: 'Setting up Salon bookings' })).toBeVisible();
  await expect(page.getByTestId('bootstrap-steps').locator('li')).toHaveCount(8);
  await expect(page.getByTestId('bootstrap-step-project')).toHaveAttribute('data-state', 'done');
  await expect(page.getByTestId('bootstrap-step-repository')).toHaveAttribute('data-state', 'running');
  await expect(page.getByTestId('bootstrap-step-repository')).toContainText(COMPUTER);
  await expect(page.getByTestId('bootstrap-step-tools')).toHaveAttribute('data-state', 'not-applicable');
  await expect(page.getByTestId('bootstrap-step-crew')).toHaveAttribute('data-state', 'waiting');
  await expect(page.getByRole('button', { name: 'Try again' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^Skip/ })).toHaveCount(0);
  await page.screenshot({ path: `${E2E_DIR}-results/bootstrap-np06-waiting.png`, fullPage: true });

  // Home shows the progress while the job is not done
  await page.goto('/');
  const card = page.getByTestId('bootstrap-progress-card');
  await expect(card).toBeVisible({ timeout: 30_000 });
  await expect(card).toContainText('Setting up Salon bookings');
});

test('starting the computer again resumes the same job; it finishes with one project, repository, commit, crew and set of first cards', async () => {
  startRunner({}, HOME);
  await expect
    .poll(async () => summary(await job(bookJob)), { timeout: 180_000, intervals: [2_000] })
    .toMatch(/^done:/);
  const j = await job(bookJob);
  for (const s of j.steps) expect(['done', 'skipped'], `${s.key}: ${summary(j)}`).toContain(s.state);
  for (const k of ['project', 'repository', 'commit', 'crew', 'handover'])
    expect(j.steps.find((s) => s.key === k)!.state, k).toBe('done');
  for (const s of j.steps.filter((x) => x.state === 'done')) expect(s.finishedAt, s.key).toBeTruthy();
  // one job, one project, one repository
  const project = (
    await q<{ id: string }>("SELECT id FROM projects WHERE org_id=$1 AND key='BOOK'", [orgId])
  )[0];
  expect(project).toBeTruthy();
  expect(await n('SELECT count(*) n FROM bootstrap_jobs WHERE project_id=$1', [project!.id])).toBe(1);
  const repos = await q<{ remote_url: string; local_workstation_id: string | null }>(
    'SELECT remote_url, local_workstation_id FROM project_repos WHERE project_id=$1',
    [project!.id],
  );
  expect(repos).toHaveLength(1);
  expect(repos[0]!.local_workstation_id).toBeTruthy();
  // one first commit on the repository's origin, carrying the job's marker
  const remote = repos[0]!.remote_url.replace(/^file:\/\//, '');
  const log = execFileSync('git', ['--git-dir', remote, 'log', '--format=%s%n%b%n--', 'main'], {
    encoding: 'utf8',
  });
  expect(log.match(/^Initial commit$/gm), log).toHaveLength(1);
  expect(log.match(new RegExp(`Bootstrap-Job: ${bookJob}`, 'g')), log).toHaveLength(1);
  // the crew is hired once and the first cards are made once
  const crew = await q<{ role_key: string }>(
    "SELECT a.role_key FROM agents a WHERE a.org_id=$1 AND a.role_key <> 'ceo'",
    [orgId],
  );
  expect(crew.length).toBeGreaterThan(0);
  expect(new Set(crew.map((c) => c.role_key)).size, JSON.stringify(crew)).toBe(crew.length);
  const plan = (
    await q<{ spec: { firstCards: unknown[] } }>('SELECT spec FROM bootstrap_jobs WHERE id=$1', [bookJob])
  )[0]!.spec;
  expect(await n('SELECT count(*) n FROM cards WHERE project_id=$1', [project!.id])).toBe(
    plan.firstCards.length,
  );

  // the ready page (np-08) and Home no longer shows the progress
  await page.goto(`/new/${bookJob}`);
  await expect(page.getByTestId('setup-ready')).toBeVisible();
  await expect(page.getByRole('heading', { name: /Salon bookings/ })).toBeVisible();
  await expect(page.getByTestId('setup-ready')).toContainText('Empty repository');
  await page.screenshot({ path: `${E2E_DIR}-results/bootstrap-np08-ready.png`, fullPage: true });
  await page.goto('/');
  await expect(page.getByRole('heading', { name: /./ }).first()).toBeVisible();
  await expect(page.getByTestId('bootstrap-progress-card')).toHaveCount(0);

  // the job made the first commit itself: no empty-repository Desk item for this project
  await page.waitForTimeout(5_000);
  expect(
    await n("SELECT count(*) n FROM desk_items WHERE project_id=$1 AND subkind ILIKE '%empty%'", [
      project!.id,
    ]),
  ).toBe(0);
});

test('no git, AI or database sign-in is stored in the job or sent through its API', async () => {
  const stored = JSON.stringify(
    await q(
      'SELECT j.spec, s.facts, s.error_facts FROM bootstrap_jobs j JOIN bootstrap_steps s ON s.job_id=j.id WHERE j.org_id=$1',
      [orgId],
    ),
  );
  const served = JSON.stringify(await job(bookJob));
  for (const text of [stored, served])
    expect(text).not.toMatch(
      /password|passwd|token|secret|api[_-]?key|BEGIN [A-Z ]*PRIVATE KEY|sk-[A-Za-z0-9]{10}|ghp_|postgres:\/\/|x-access-token/i,
    );
});

let nextJob = '';

/**
 * The owner answers the open tool install of this job's project on the computer that raised it: one Desk item with the approve
 * command (no separate "Waiting for your approval" alert), then `approve <hold>` in the owner's terminal.
 */
const approveToolOnComputer = async (jobId: string, opts: { inline?: boolean } = {}) => {
  const [tool] = await q<{ id: string; title: string; data: { requestId?: string } }>(
    `SELECT d.id, d.title, d.data FROM desk_items d JOIN bootstrap_jobs j ON j.project_id = d.project_id
      WHERE j.id=$1 AND d.org_id=$2 AND d.kind='tool' AND d.status='open'`,
    [jobId, orgId],
  );
  expect(tool, 'one open tool install of this project on the Desk').toBeTruthy();
  expect(tool!.data.requestId, 'the tool item names its request').toBeTruthy();
  if (!opts.inline) {
    await page.goto('/desk');
    const item = await openDeskItem(page, tool!.title);
    // one item for the question: the tool item carries the approve command, there is no separate alert for the hold
    await expect(item.getByTestId('desk-tool-hold')).toBeVisible({ timeout: 60_000 });
  }
  await expect(page.getByText('Waiting for your approval', { exact: false })).toHaveCount(0);
  const [hold] = await waitFor(
    'the hold of the tool install',
    () =>
      q<{ hold_id: string }>(
        `SELECT hold_id FROM workstation_holds WHERE command_id=$1 AND closed_at IS NULL`,
        [tool!.data.requestId],
      ),
    (r) => r.length >= 1,
    60_000,
  );
  approveHeld(HOME, hold!.hold_id);
  await expect
    .poll(
      async () =>
        (
          await q<{ status: string; answer_option: string | null }>(
            'SELECT status, answer_option FROM desk_items WHERE id=$1',
            [tool!.id],
          )
        )[0],
      { timeout: 120_000, intervals: [2_000] },
    )
    .toMatchObject({ status: 'answered', answer_option: 'approved' });
};
const toolsStateOrDesk = async (jobId: string) => {
  const s = await stepOf(jobId, 'tools');
  return s.state === 'running' && s.needsYou?.kind === 'desk' ? 'desk' : s.state;
};

test('a tool that cannot be downloaded waits for its approval on the computer, then fails the tools step with the drawn failed state; Try again re-runs it', async () => {
  test.skip(IN_AGENT_SESSION, LOCAL_APPROVAL_REASON);
  test.setTimeout(600_000);
  // every download fails the same way: the runner reaches the network only through a proxy that refuses
  killRunner('SIGTERM', HOME);
  // offline first, so the wait for "connected" below does not pass at once on the old state
  await waitFor(
    'runner offline',
    async () => (await (await api.get('/api/workstations')).json()).workstations as any[],
    (w) => w[0]?.connected === false,
    30_000,
  );
  startRunner({ NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://127.0.0.1:9' }, HOME);
  await waitFor(
    'runner connected',
    async () => (await (await api.get('/api/workstations')).json()).workstations as any[],
    (w) => w[0]?.connected === true,
    60_000,
  );
  // its own name: a second "Salon bookings" would want the same folder, which the repository step refuses
  // Go is not on this computer and the test stack cannot reach its download host, so the download fails
  nextJob = await draftAndStart('NEXT', { builtWith: 'go', name: 'Groomer shop' });
  // the tools step waits on the Desk for the Go install (or is done when Go is on this computer already)
  await expect
    .poll(() => toolsStateOrDesk(nextJob), { timeout: 180_000, intervals: [2_000] })
    .toMatch(/^(desk|done)$/);
  const held = await stepOf(nextJob, 'tools');
  // a tools step may only be done when every tool of the plan is on the computer
  const facts = (
    await q<{ facts: { toolsDone?: number; toolsTotal?: number } }>(
      "SELECT facts FROM bootstrap_steps WHERE job_id=$1 AND step='tools'",
      [nextJob],
    )
  )[0]!.facts;
  if (held.state === 'done') {
    expect(facts.toolsDone, `tools step done with ${JSON.stringify(facts)}`).toBe(facts.toolsTotal);
    test.skip(true, 'Go is already on this computer: there is no download to block');
  }
  expect(held.state).toBe('running');
  expect(held.needsYou).toMatchObject({ kind: 'desk', count: 1 });

  // (a) the setup page shows the question inline on the tools line: what is asked, why, the computer, Not now
  await page.goto(`/new/${nextJob}`);
  const row = page.getByTestId('bootstrap-step-tools');
  await expect(row).toHaveAttribute('data-state', 'running');
  const question = row.getByTestId('bootstrap-question');
  await expect(question).toBeVisible({ timeout: 60_000 });
  await expect(question.getByRole('heading', { name: /^Install .+ on .+\?/ })).toBeVisible();
  await expect(question.getByTestId('bootstrap-question-computer')).toBeVisible();
  await expect(question.getByTestId('setup-question-on-computer')).toBeVisible();
  await expect(question.getByTestId('setup-question-not-now')).toBeVisible();
  await page.screenshot({ path: `${E2E_DIR}-results/bootstrap-np07-waiting-desk.png`, fullPage: true });

  // (b) the owner approves the Go install on the computer, without leaving the setup page
  await approveToolOnComputer(nextJob, { inline: true });
  await expect(page).toHaveURL(new RegExp(`/new/${nextJob}`));

  // (c) the step runs again, the download fails and the tools line shows the failure
  await expect
    .poll(async () => (await stepOf(nextJob, 'tools')).state, { timeout: 180_000, intervals: [2_000] })
    .toBe('failed');
  const tools = await stepOf(nextJob, 'tools');
  expect(tools.attempt).toBeGreaterThan(held.attempt);
  expect(tools.error?.code).not.toBe('tools_declined'); // an approval is never read as a decline
  const j = await job(nextJob);
  expect(j.state, summary(j)).toBe('failed');
  expect(tools.error?.code).toBeTruthy();
  expect(tools.lastError?.code).toBe(tools.error?.code);
  expect(tools.canRetry).toBe(true);
  expect(tools.canSkip).toBe(true);

  await page.goto(`/new/${nextJob}`);
  await expect(row).toHaveAttribute('data-state', 'failed');
  await expect(row.getByTestId('bootstrap-error')).toBeVisible();
  await expect(row.getByTestId('bootstrap-error')).toContainText(tools.error!.title);
  await expect(row.getByRole('button', { name: 'Try again' })).toBeVisible();
  await expect(row.getByRole('button', { name: 'Skip, install it later' })).toBeVisible();
  // the steps after it wait
  for (const k of ['starter', 'commit', 'crew', 'handover'])
    await expect(page.getByTestId(`bootstrap-step-${k}`)).toHaveAttribute('data-state', 'waiting');
  await page.screenshot({ path: `${E2E_DIR}-results/bootstrap-np07-failed.png`, fullPage: true });

  // Home says the job needs the person
  await page.goto('/');
  await expect(page.getByTestId('bootstrap-progress-card').filter({ hasText: 'Groomer shop' })).toHaveCount(
    1,
  );

  // Try again: a new attempt of the same step is sent
  await page.goto(`/new/${nextJob}`);
  await row.getByRole('button', { name: 'Try again' }).click();
  await expect
    .poll(async () => (await stepOf(nextJob, 'tools')).attempt, { timeout: 30_000 })
    .toBe(tools.attempt + 1);
  // the step may ask on the Desk again for the same tool: answer it the same way
  await expect
    .poll(() => toolsStateOrDesk(nextJob), { timeout: 180_000, intervals: [2_000] })
    .toMatch(/^(desk|failed|done)$/);
  if ((await toolsStateOrDesk(nextJob)) === 'desk') {
    await approveToolOnComputer(nextJob);
    await expect
      .poll(async () => (await stepOf(nextJob, 'tools')).state, { timeout: 180_000, intervals: [2_000] })
      .toMatch(/^(failed|done)$/);
  }
});

test('Skip on the tools step marks it skipped and the job goes on by itself; steps not safe to skip never offer Skip', async () => {
  test.skip(!nextJob, 'the tools test did not run');
  const tools = await stepOf(nextJob, 'tools');
  test.skip(tools.state !== 'failed', 'the tools step did not fail');
  await page.goto(`/new/${nextJob}`);
  await page
    .getByTestId('bootstrap-step-tools')
    .getByRole('button', { name: 'Skip, install it later' })
    .click();
  await expect(page.getByTestId('bootstrap-step-tools')).toHaveAttribute('data-state', 'skipped');
  // the job continues with the starter without a click
  await expect
    .poll(async () => (await stepOf(nextJob, 'starter')).state, { timeout: 30_000 })
    .not.toBe('waiting');
  // skipping a step that is not safe to skip is refused by the server
  for (const k of ['project', 'repository', 'commit']) {
    const res = await api.post(`/api/bootstrap-jobs/${nextJob}/steps/${k}/skip`, {
      headers: { 'x-aom-org': orgId },
    });
    expect(res.status(), `${k}: ${await res.text()}`).toBeGreaterThanOrEqual(400);
    expect(res.status()).toBeLessThan(500);
  }
  const j = await job(nextJob);
  for (const s of j.steps)
    if (!['tools', 'testcopy'].includes(s.key)) expect(s.canSkip, `${s.key}: ${summary(j)}`).toBe(false);
  await expect(
    page.getByTestId('bootstrap-step-repository').getByRole('button', { name: /^Skip/ }),
  ).toHaveCount(0);
});
