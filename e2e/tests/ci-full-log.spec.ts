import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { answerKey, setCiAnswers } from '../support/ci-script.ts';
import { pool, q, waitFor } from '../support/db.ts';
import { ADMIN, BASE_URL, CIFULL, E2E_DIR } from '../support/env.ts';
import { addRepoRoot, killRunner, pairRunner, startScriptedCiRunner } from '../support/runner.ts';

// View a CI run's full log in the browser. One repository with approved CI checks, a workstation that is the product's own
// runner host whose `ci.run` answers come from a script and that keeps each job's log file in its own logs folder
// (e2e/support/ci-script-host.ts). The `ci.log.fetch` frame, the server hub and route, the runner's reader and masking, and
// the dialog are the real thing.

const DIR = join(E2E_DIR, 'ci-full-log');
const ROOT = join(DIR, 'repos');
const WORK = join(DIR, 'work');
const origin = join(DIR, 'origin', 'app.git');
const workApp = join(WORK, 'app');
const SCRIPT = join(DIR, 'script');
const HOME = join(E2E_DIR, 'runner-ci-full');
const KEY = 'CFL';
const SECRET = 'sk-live-TopSecretValue-9f3a1c';
const ESC = String.fromCharCode(27);

const git = (cwd: string, ...a: string[]) =>
  execFileSync('git', ['-c', 'user.name=Shop', '-c', 'user.email=shop@e2e.test', ...a], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();

let api: APIRequestContext;
let projectId = '';
let repoId = '';
let workstationId = '';
let seq = 0;

/** Push a commit with a scripted answer; returns the CI run row once the run is finished. */
async function runCi(log: string, status: 'passed' | 'failed' = 'failed') {
  seq += 1;
  writeFileSync(join(workApp, 'app.txt'), `run ${seq}\n`);
  git(workApp, 'add', '-A');
  git(workApp, 'commit', '-m', `Change ${seq}`);
  const sha = git(workApp, 'rev-parse', 'HEAD');
  setCiAnswers(SCRIPT, {
    [answerKey('app', sha)]: {
      secret: SECRET,
      jobs: [
        {
          name: 'Unit tests',
          status,
          failingStep: status === 'failed' ? { index: 0, name: 'Vitest', command: 'pnpm test' } : undefined,
          logTail: ['tail line'],
          log,
        },
      ],
    },
  });
  git(workApp, 'push', 'origin', 'main');
  const res = await api.post(`/api/projects/${projectId}/ci-checks/${repoId}/run`, { data: { commit: sha } });
  expect(res.status(), await res.text()).toBe(202);
  const rows = await waitFor(
    `CI run of ${sha.slice(0, 7)} finished`,
    () =>
      q<{ id: string; status: string; ci_run_id?: string }>(
        `SELECT id, status FROM ci_runs WHERE project_id=$1 AND commit=$2`,
        [projectId, sha],
      ),
    (r) => r.length === 1 && r[0]?.status !== 'queued' && r[0]?.status !== 'running',
    60_000,
  );
  return { id: rows[0]?.id as string, sha };
}

const logUrl = (runId: string, job: number | string) =>
  `/api/projects/${projectId}/ci-runs/${runId}/jobs/${job}/log`;

async function openRunPage(page: Page) {
  await page.goto(`/p/${KEY}/environments`);
  await expect(page.getByTestId('ci-last-run').first()).toBeVisible({ timeout: 30_000 });
}

test.beforeAll(async () => {
  const known = await q('SELECT id FROM users WHERE email=$1', [CIFULL.email]);
  if (known.length) {
    api = await apiAs(CIFULL.email, CIFULL.password);
    projectId = (await q<{ id: string }>('SELECT id FROM projects WHERE key=$1', [KEY]))[0]?.id ?? '';
    return;
  }
  rmSync(DIR, { recursive: true, force: true });
  rmSync(HOME, { recursive: true, force: true });
  for (const d of [join(DIR, 'origin'), ROOT, WORK, SCRIPT]) mkdirSync(d, { recursive: true });
  git(DIR, 'init', '--bare', '-b', 'main', origin);
  git(DIR, 'clone', origin, workApp);
  git(workApp, 'checkout', '-b', 'main');
  writeFileSync(join(workApp, 'app.txt'), 'start\n');
  git(workApp, 'add', '-A');
  git(workApp, 'commit', '-m', 'Start');
  git(workApp, 'push', '-u', 'origin', 'main');
  git(DIR, 'clone', origin, join(ROOT, 'app'));

  const admin = await apiAs(ADMIN.email, ADMIN.password);
  await inviteAndAccept(admin, CIFULL);
  api = await apiAs(CIFULL.email, CIFULL.password);
  const code = (await (await api.post('/api/workstations/pairing-codes', { data: {} })).json())
    .code as string;
  pairRunner(BASE_URL, code, 'CI Log Box', HOME);
  addRepoRoot(ROOT, HOME);
  startScriptedCiRunner({ AOM_MOCK_STEP_MS: '100', AOM_E2E_CI_SCRIPT: SCRIPT }, HOME);
  const ws = await waitFor(
    'runner connected',
    async () => (await (await api.get('/api/workstations')).json()).workstations as any[],
    (w) => w[0]?.connected === true,
    60_000,
  );
  workstationId = ws[0].id;
  await waitFor(
    'the ci-run and ci-log-fetch capabilities',
    () =>
      q<{ capabilities: string[] }>(
        'SELECT capabilities FROM workstation_capabilities WHERE workstation_id=$1',
        [workstationId],
      ),
    (r) => !!r[0]?.capabilities.includes('ci-run:1') && !!r[0]?.capabilities.includes('ci-log-fetch:1'),
    60_000,
  );
});

test.afterAll(async () => {
  await pool.end();
});

test.describe('CI full log in the browser', () => {
  test.describe.configure({ mode: 'serial' });
  test.setTimeout(180_000);

  test('setup: project with one repository and approved CI checks', async () => {
    const proj = await api.post('/api/projects', { data: { key: KEY, name: 'CI full log' } });
    expect(proj.status(), await proj.text()).toBe(201);
    projectId = (await proj.json()).project.id as string;
    const add = await api.post(`/api/projects/${projectId}/repos`, {
      data: { name: 'app', remoteUrl: origin, workingBranch: 'main' },
    });
    expect(add.status(), await add.text()).toBe(201);
    repoId = ((await add.json()).repos as Array<{ id: string; name: string }>).find((r) => r.name === 'app')
      ?.id as string;
    await waitFor(
      'the workstation holds the repository',
      () => q('SELECT project_repo_id FROM workstation_repos WHERE project_repo_id=$1', [repoId]),
      (r) => r.length === 1,
      30_000,
    );
    const def = {
      version: 1,
      repo: 'app',
      jobs: [
        { name: 'Unit tests', services: [], secrets: [], steps: [{ name: 'Vitest', run: 'pnpm test' }] },
      ],
    };
    const save = await api.put(`/api/projects/${projectId}/ci-checks/${repoId}`, {
      data: { definition: def, baseSha256: null },
    });
    expect(save.status(), await save.text()).toBe(202);
    const repo = await waitFor(
      'the CI checks are written',
      async () =>
        ((await (await api.get(`/api/projects/${projectId}/ci-checks`)).json()).repos as any[]).find(
          (r) => r.repoName === 'app',
        ),
      (r) => !r.pendingWrite && !!r.observedSha256,
      60_000,
    );
    const ok = await api.post(`/api/projects/${projectId}/ci-checks/${repoId}/approve`, {
      data: { sha256: repo.observedSha256 },
    });
    expect(ok.status(), await ok.text()).toBe(200);
  });

  test('AC1+AC2: View full log opens the whole log, masked: the secret and ANSI codes never appear; tail and path unchanged', async ({
    browser,
  }) => {
    const log = `${ESC}[31mFAIL${ESC}[0m cart totals\nusing key ${SECRET} now\nlast line ${ESC}[1mdone${ESC}[0m\n`;
    await runCi(log);
    const ctx = await browser.newContext({ storageState: await api.storageState() });
    const page = await ctx.newPage();
    await openRunPage(page);
    // the existing tail and path display are still there
    await expect(page.getByTestId('ci-log-tail').first()).toContainText('tail line');
    await expect(page.getByText(/Full log on/).first()).toBeVisible();
    await page.getByTestId('ci-view-full-log').first().click();
    const pre = page.getByTestId('ci-full-log');
    await expect(pre).toBeVisible({ timeout: 30_000 });
    const text = await pre.textContent();
    expect(text).toContain('FAIL cart totals');
    expect(text).toContain('last line done');
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain(ESC);
    expect(text).not.toContain('[31m');
    await expect(page.getByTestId('ci-full-log-truncated')).toHaveCount(0);
    // copy and download
    await expect(page.getByTestId('ci-full-log-copy')).toBeVisible();
    const dl = page.waitForEvent('download');
    await page.getByTestId('ci-full-log-download').click();
    expect((await dl).suggestedFilename()).toMatch(/^ci-app-[0-9a-f]+-unit-tests\.log$/);
    await ctx.close();
  });

  test('AC3: a log over 1 MiB is cut to its end, the notice shows the total size, the failure at the end is there', async ({
    browser,
  }) => {
    const line = 'filler line of the long test output 0123456789\n';
    const big = `HEAD-MARKER-START\n${line.repeat(Math.ceil((2 * 1024 * 1024) / line.length))}FAILURE-MARKER-END\n`;
    const { id } = await runCi(big);
    const res = await api.get(logUrl(id, 0));
    expect(res.status(), await res.text()).toBe(200);
    const dto = await res.json();
    expect(dto.truncated).toBe(true);
    expect(dto.totalBytes).toBeGreaterThan(2 * 1024 * 1024);
    expect(Buffer.byteLength(dto.text)).toBeLessThanOrEqual(1024 * 1024);
    expect(dto.text).toContain('FAILURE-MARKER-END');
    expect(dto.text).not.toContain('HEAD-MARKER-START');
    expect(JSON.stringify(dto)).not.toContain(HOME); // the workstation's file path is never sent

    const ctx = await browser.newContext({ storageState: await api.storageState() });
    const page = await ctx.newPage();
    await openRunPage(page);
    await page.getByTestId('ci-view-full-log').first().click();
    const notice = page.getByTestId('ci-full-log-truncated');
    await expect(notice).toBeVisible({ timeout: 30_000 });
    await expect(notice).toContainText(/MB|MiB/);
    await expect(page.getByTestId('ci-full-log')).toContainText('FAILURE-MARKER-END');
    await ctx.close();
  });

  test('AC4: no path is accepted; unknown run, bad job and bad ids are refused', async () => {
    const { id } = await runCi('plain log\n', 'passed');
    expect((await api.get(logUrl(id, 0))).status()).toBe(200);
    // a job that does not exist for the run
    const noJob = await api.get(logUrl(id, 5));
    expect([404, 409]).toContain(noJob.status());
    // path-like and non-numeric job / run ids never reach a file
    for (const job of ['..%2F..%2Fetc%2Fpasswd', 'abc', '-1', '1000']) {
      const r = await api.get(logUrl(id, job));
      expect(r.status(), `job ${job}`).toBeGreaterThanOrEqual(400);
      expect(r.status(), `job ${job}`).toBeLessThan(500);
    }
    for (const run of ['..%2F..%2Fetc', '00000000-0000-4000-8000-000000000000', 'not-a-uuid']) {
      const r = await api.get(logUrl(run, 0));
      expect(r.status(), `run ${run}`).toBeGreaterThanOrEqual(400);
      expect(r.status(), `run ${run}`).toBeLessThan(500);
      expect(await r.text()).not.toContain('root:');
    }
    // a query-string path is ignored: the log is still the run's own
    const r = await api.get(`${logUrl(id, 0)}?path=/etc/passwd&file=/etc/passwd`);
    expect(r.status()).toBe(200);
    expect((await r.json()).text).toBe('plain log\n');
  });

  test('AC6: users without access to the project get an authorisation error', async () => {
    const { id } = await runCi('plain log 2\n', 'passed');
    const anon = await (await import('@playwright/test')).request.newContext({ baseURL: BASE_URL });
    const noSession = await anon.get(logUrl(id, 0));
    expect(noSession.status()).toBe(401);
    await anon.dispose();
    // a signed-in user who is not a member of the project
    const outsider = await apiAs(ADMIN.email, ADMIN.password);
    const r = await outsider.get(logUrl(id, 0));
    expect([403, 404]).toContain(r.status());
    expect(await r.text()).not.toContain('plain log 2');
  });

  test('AC5a: the log file is gone: a specific message, no spinner, no empty log', async ({ browser }) => {
    const { id } = await runCi('will be pruned\n', 'passed');
    rmSync(join(HOME, 'logs', 'ci', id), { recursive: true, force: true });
    const res = await api.get(logUrl(id, 0));
    expect(res.status()).toBe(409);
    expect((await res.json()).error?.code ?? (await res.json()).code).toBe('ci_log_missing');
    const ctx = await browser.newContext({ storageState: await api.storageState() });
    const page = await ctx.newPage();
    await openRunPage(page);
    await page.getByTestId('ci-view-full-log').first().click();
    const err = page.getByTestId('ci-full-log-error');
    await expect(err).toBeVisible({ timeout: 30_000 });
    await expect(err).toHaveAttribute('data-code', 'ci_log_missing');
    await expect(err).toContainText('no longer on the computer');
    await expect(page.getByTestId('ci-full-log-loading')).toHaveCount(0);
    await expect(page.getByTestId('ci-full-log')).toHaveCount(0);
    await ctx.close();
  });

  test('AC5b: the workstation is offline: a specific message with Try again', async ({ browser }) => {
    const { id } = await runCi('logged before the runner stops\n', 'passed');
    expect(existsSync(join(HOME, 'logs', 'ci', id))).toBe(true);
    killRunner('SIGTERM', HOME);
    await waitFor(
      'the workstation shows offline',
      async () => (await (await api.get('/api/workstations')).json()).workstations as any[],
      (w) => w[0]?.connected === false,
      30_000,
    );
    const res = await api.get(logUrl(id, 0));
    expect(res.status()).toBe(409);
    const ctx = await browser.newContext({ storageState: await api.storageState() });
    const page = await ctx.newPage();
    await openRunPage(page);
    await page.getByTestId('ci-view-full-log').first().click();
    const err = page.getByTestId('ci-full-log-error');
    await expect(err).toBeVisible({ timeout: 30_000 });
    await expect(err).toHaveAttribute('data-code', 'workstation_offline');
    await expect(err).toContainText('offline');
    await expect(page.getByTestId('ci-full-log-retry')).toBeVisible();
    await expect(page.getByTestId('ci-full-log-loading')).toHaveCount(0);
    await ctx.close();
  });
});
