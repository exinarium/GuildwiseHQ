import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { q, waitFor } from '../support/db.ts';
import { ADMIN, BASE_URL, paths, WORKER } from '../support/env.ts';
import { addRepoRoot, pairRunner, startRunner } from '../support/runner.ts';

// A workstation that runs one test environment at a time and two cards that reach Test deploy: the first card gets the
// environment, the second waits with its reason on the card (no Desk item, one note), and it starts by itself once the first
// card's environment has stopped. A real runner process (mock runtime) enforces the limit.
//
// Test deploy is a stage of the lean team workflow: the spec runs with AOM_E2E_LEAN=1 (the classic flow has no such stage).
test.describe.configure({ mode: 'serial' });
test.skip(process.env.AOM_E2E_LEAN !== '1', 'needs the lean team workflow: run with AOM_E2E_LEAN=1');

const HOME = paths.runnerHome('test-env-limit');
const NOTE = '%waits for a free test environment%';
let api: APIRequestContext;
let page: Page;
let workstationId: string;
let projectId: string;
let repoId: string;
const refs: string[] = [];

const SPEC = {
  context: 'The toy project needs a feature.',
  requirements: 'Add the thing to the toy project.',
  acceptanceCriteria: ['It works'],
  affectedAreas: 'index.js',
  constraints: 'None',
  testPlan: 'Run the tests',
};

const originMain = () =>
  execFileSync('git', ['rev-parse', 'main'], { cwd: paths.origin, encoding: 'utf8' }).trim();

const cardId = async (ref: string) =>
  (await q<{ id: string }>('SELECT id FROM cards WHERE ref=$1', [ref]))[0]!.id;
const liveEnv = async (ref: string) =>
  q<{ id: string; state: string }>(
    `SELECT id, state FROM run_environments WHERE card_id=$1 AND state NOT IN ('stopped','failed')`,
    [await cardId(ref)],
  );
const anyEnv = async (ref: string) =>
  q<{ id: string; state: string }>('SELECT id, state FROM run_environments WHERE card_id=$1', [
    await cardId(ref),
  ]);
const waitRows = async (ref: string) =>
  q('SELECT 1 FROM test_env_waits WHERE card_id=$1', [await cardId(ref)]);
const waitNotes = async (ref: string) =>
  q(
    `SELECT 1 FROM thread_messages m JOIN threads t ON t.id=m.thread_id WHERE t.card_id=$1 AND m.body LIKE $2`,
    [await cardId(ref), NOTE],
  );
const deskFor = async (ref: string) => q('SELECT 1 FROM desk_items WHERE card_id=$1', [await cardId(ref)]);

async function cardInTestDeploy(title: string, queuedAgo: string): Promise<string> {
  const res = await api.post('/api/cards', {
    data: {
      projectId,
      title,
      cardType: 'feature',
      repoId,
      completionAction: 'merge',
      fields: SPEC,
      specify: true,
    },
  });
  expect(res.status(), await res.text()).toBe(201);
  const ref = (await res.json()).card.ref as string;
  // No agent is hired, so nothing works on the card: it goes straight to the server-run Test deploy (which never rebases).
  await q(
    `UPDATE cards SET stage='test_deploy', status='queued', claim_id=NULL, claimed_by_agent_id=NULL, repo_id=$2,
       home_workstation_id=$3, head_sha=$4, reviewed_sha=$4, worktree_path=$5, branch_name='main',
       queued_at=now() - $6::interval, risk_tier='small' WHERE ref=$1`,
    [ref, repoId, workstationId, originMain(), paths.toyClone, queuedAgo],
  );
  refs.push(ref);
  return ref;
}

test.beforeAll(async ({ browser }) => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  await inviteAndAccept(admin, WORKER);
  api = await apiAs(WORKER.email, WORKER.password);
  page = await (await browser.newContext({ storageState: await api.storageState() })).newPage();
});

test.afterAll(async () => {
  for (const ref of refs) await api.post(`/api/cards/${ref}/cancel`, { data: { reason: 'e2e: clean-up' } });
  await waitFor(
    'every test environment stopped',
    () =>
      q<{ n: string }>(`SELECT count(*) AS n FROM run_environments WHERE state NOT IN ('stopped','failed')`),
    (r) => Number(r[0]?.n) === 0,
    60_000,
  ).catch(() => undefined);
});

test('setup: a runner that runs one test environment at a time, project LIM and the toy repo', async () => {
  const code = (await (await api.post('/api/workstations/pairing-codes', { data: {} })).json())
    .code as string;
  pairRunner(BASE_URL, code, 'Limit Box', HOME);
  // the runner's own limit, before its first start (its hello tells the server)
  const cfgPath = join(HOME, 'config.json');
  const cfg = JSON.parse(readFileSync(cfgPath, 'utf8')) as Record<string, unknown>;
  writeFileSync(cfgPath, JSON.stringify({ ...cfg, maxRunEnvironments: 1 }, null, 2));
  addRepoRoot(paths.repoRoot, HOME);
  startRunner({}, HOME);
  const ws = await waitFor(
    'runner connected',
    async () => (await (await api.get('/api/workstations')).json()).workstations as any[],
    (w) => w[0]?.connected === true,
    30_000,
  );
  workstationId = ws[0].id;
  // a mock runtime never announces that it starts test environments; the real start path below is the runner's own
  await q(
    `UPDATE workstation_capabilities SET capabilities = array_append(capabilities, 'runs:3')
     WHERE workstation_id=$1 AND NOT ('runs:3' = ANY(capabilities))`,
    [workstationId],
  );
  const caps = await q<{ max_run_environments: number | null }>(
    'SELECT max_run_environments FROM workstation_capabilities WHERE workstation_id=$1',
    [workstationId],
  );
  expect(caps[0]?.max_run_environments).toBe(1);

  const proj = await api.post('/api/projects', { data: { key: 'LIM', name: 'Limit project' } });
  expect(proj.status(), await proj.text()).toBe(201);
  projectId = (await proj.json()).project.id;
  expect(
    (
      await api.put(`/api/projects/${projectId}/integration-tests`, { data: { settings: { mode: 'local' } } })
    ).status(),
  ).toBe(200);
  expect((await api.put(`/api/projects/${projectId}/manual-qa`, { data: { enabled: false } })).status()).toBe(
    200,
  );
  const add = await api.post(`/api/projects/${projectId}/repos`, {
    data: { name: 'toy', remoteUrl: paths.origin, workingBranch: 'main' },
  });
  expect(add.status()).toBe(201);
  repoId = (await add.json()).repos[0].id;
  await waitFor(
    'the workstation holds the toy repo',
    async () => (await (await api.get('/api/workstations')).json()).workstations[0].repos.length,
    (n) => n === 1,
    30_000,
  );
  // Test deploy needs a tester on the workstation; no other role is hired, so nothing works on the cards before it.
  const hire = await api.post('/api/agents', {
    data: { name: 'Tess', roleKey: 'tester', seniority: 'junior', workstationId, projectId, runtime: 'mock' },
  });
  expect(hire.status(), await hire.text()).toBe(201);
});

test('the first card gets the environment; the second waits with its reason and costs nothing', async () => {
  const a = await cardInTestDeploy('First card', '5 minutes');
  await waitFor(
    'the first card has a live environment',
    () => liveEnv(a),
    (r) => r.length === 1,
    60_000,
  );
  const b = await cardInTestDeploy('Second card', '1 minute');
  await waitFor(
    'the second card waits',
    () => waitRows(b),
    (r) => r.length === 1,
    60_000,
  );

  expect(await anyEnv(b)).toHaveLength(0);
  expect(await liveEnv(a)).toHaveLength(1);
  expect(await deskFor(a)).toHaveLength(0);
  expect(await deskFor(b)).toHaveLength(0);
  expect(await q('SELECT 1 FROM devops_requests WHERE card_id=$1', [await cardId(b)])).toHaveLength(0);
  expect((await q<{ status: string }>('SELECT status FROM cards WHERE ref=$1', [b]))[0]?.status).toBe(
    'queued',
  );
  await waitFor(
    'one wait note',
    () => waitNotes(b),
    (r) => r.length >= 1,
    30_000,
  );
  expect(await waitNotes(b)).toHaveLength(1);

  // the reason is on the card page and names the first card
  await page.goto(`/cards/${b}`);
  const warning = page.getByTestId('workability-warning');
  await expect(warning).toContainText('Waits for a free test environment');
  await expect(warning).toContainText(a);

  // more dispatcher passes say nothing more
  await new Promise((r) => setTimeout(r, 15_000));
  expect(await waitNotes(b)).toHaveLength(1);
  expect(await anyEnv(b)).toHaveLength(0);
});

test('when the first environment has stopped the second card starts by itself', async () => {
  const [a, b] = refs as [string, string];
  const envA = await liveEnv(a);
  // a person cancels the first card; the sweep stops its environment and the runner reports it stopped
  const cancelled = await api.post(`/api/cards/${a}/cancel`, { data: { reason: 'e2e: first card done' } });
  expect(cancelled.ok(), await cancelled.text()).toBeTruthy();
  await waitFor(
    'the first environment stopped',
    () => q<{ state: string }>('SELECT state FROM run_environments WHERE id=$1', [envA[0]!.id]),
    (r) => r[0]?.state === 'stopped',
    60_000,
  );
  const started = await waitFor(
    'the second card has its own environment',
    () => liveEnv(b),
    (r) => r.length === 1,
    90_000,
  );
  expect(started[0]!.id).not.toBe(envA[0]!.id);
  await waitFor(
    'the wait is over',
    () => waitRows(b),
    (r) => r.length === 0,
    30_000,
  );
  expect(await deskFor(b)).toHaveLength(0);
  expect(await waitNotes(b)).toHaveLength(1);
  expect((await q<{ status: string }>('SELECT status FROM cards WHERE ref=$1', [b]))[0]?.status).not.toBe(
    'blocked',
  );
});
