import { execFileSync } from 'node:child_process';
import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { pool, q, waitFor } from '../support/db.ts';
import { BASE_URL, DATABASE_URL, paths, ROOT } from '../support/env.ts';
import { killRunner, pairRunner, startRunner } from '../support/runner.ts';

/**
 * The CEO leaves a removed computer: a new organization, computer A paired, A unlinked (what an uninstall does), a message
 * written while the home is the removed computer, then the same person pairs computer B. The CEO's home becomes B and the
 * waiting message is answered once on B without being sent again. Before B is paired the chat says the computer was
 * removed (never "offline"). Own Owner, two mock runners.
 */
test.describe.configure({ mode: 'serial' });

const OWNER = {
  email: 'ceohomeremoved@e2e.test',
  name: 'E2E Home Removed',
  password: 'homeremoved-password-12345',
};
const HOME_A = paths.runnerHome('ceo-home-a');
const HOME_B = paths.runnerHome('ceo-home-b');
const TEXT = 'are you there after the reinstall';

let api: APIRequestContext;
let page: Page;
let wsA: string;
let wsB: string;
let ceoId: string;
let threadId: string;

const pair = async (name: string, home: string): Promise<string> => {
  const code = (await (await api.post('/api/workstations/pairing-codes', { data: {} })).json())
    .code as string;
  pairRunner(BASE_URL, code, name, home);
  startRunner({ AOM_MOCK_STEP_MS: '200' }, home);
  const list = await waitFor(
    `${name} connected`,
    async () =>
      (await (await api.get('/api/workstations')).json()).workstations as Array<{
        id: string;
        name: string;
        connected: boolean;
      }>,
    (w) => w.some((x) => x.name === name && x.connected),
    30_000,
  );
  return list.find((x) => x.name === name)?.id as string;
};

const ceoHome = async (): Promise<string | null> =>
  (await q<{ workstation_id: string | null }>('SELECT workstation_id FROM agents WHERE id=$1', [ceoId]))[0]
    ?.workstation_id ?? null;

test.beforeAll(async ({ browser }) => {
  const { ADMIN } = await import('../support/env.ts');
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  await inviteAndAccept(admin, OWNER);
  await admin.dispose();
  execFileSync('pnpm', ['--filter', '@aom/server', 'exec', 'tsx', `${ROOT}/e2e/support/provision-ceo.ts`], {
    cwd: ROOT,
    env: { ...process.env, DATABASE_URL, AOM_NO_LEAN_TEAM: 'true' },
    stdio: 'pipe',
  });
  api = await apiAs(OWNER.email, OWNER.password);
  page = await (
    await browser.newContext({
      storageState: await api.storageState(),
      viewport: { width: 1280, height: 900 },
    })
  ).newPage();
});
test.afterAll(async () => {
  killRunner('SIGTERM', HOME_A);
  killRunner('SIGTERM', HOME_B);
  await pool.end();
});

test('setup: the first computer becomes the CEO home and Ada answers on it', async () => {
  wsA = await pair('Home Box A', HOME_A);
  const agents = (await (await api.get('/api/agents')).json()).agents as any[];
  const ada = agents.find((a) => a.roleKey === 'ceo');
  expect(ada, 'the organization has its CEO').toBeTruthy();
  ceoId = ada.id;
  const patch = await api.patch(`/api/agents/${ceoId}`, { data: { runtime: 'mock', model: 'mock' } });
  expect(patch.ok(), await patch.text()).toBeTruthy();
  await waitFor(
    'home is A',
    async () => ceoHome(),
    (h) => h === wsA,
    30_000,
  );
  threadId = (await (await api.post('/api/ceo/chat', { data: {} })).json()).threadId as string;
});

test('the computer is removed: the chat says so and never says offline', async () => {
  killRunner('SIGKILL', HOME_A);
  const res = await api.post(`/api/workstations/${wsA}/unlink`, { data: {} });
  expect(res.ok(), await res.text()).toBeTruthy();
  // the only computer is gone: no home
  await waitFor(
    'CEO has no home',
    async () => ceoHome(),
    (h) => h === null,
    15_000,
  );
  await page.goto(`/ceo-chat/${threadId}`);
  const screen = page.getByTestId('ceo-chat-screen');
  await expect(screen).toBeVisible();
  await expect(screen).toContainText(/removed/i);
  await expect(screen).toContainText(/add a computer/i);
  await expect(screen).not.toContainText(/offline/i);
});

test('a message written while the home is removed waits, then the new computer answers it once', async () => {
  const box = page.getByLabel('Message', { exact: true });
  await box.fill(TEXT);
  await page.getByRole('button', { name: 'Send' }).click();
  await waitFor(
    'a waiting CEO turn',
    async () =>
      q<{ status: string }>(`SELECT status FROM ceo_turns WHERE thread_id=$1 ORDER BY queued_at`, [threadId]),
    (rows) => rows.length === 1 && rows[0]?.status === 'queued',
    15_000,
  );

  // the same person pairs the computer again, as a new computer
  wsB = await pair('Home Box B', HOME_B);
  expect(wsB).not.toBe(wsA);
  // in the same append as the pairing: the home is B at once
  await waitFor(
    'home is B',
    async () => ceoHome(),
    (h) => h === wsB,
    15_000,
  );

  const turns = await waitFor(
    'the waiting turn is done',
    async () =>
      q<{ status: string; workstation_id: string | null }>(
        `SELECT status, workstation_id FROM ceo_turns WHERE thread_id=$1 ORDER BY queued_at`,
        [threadId],
      ),
    (rows) => rows.length === 1 && ['done', 'failed'].includes(rows[0]?.status ?? ''),
    60_000,
  );
  expect(turns).toEqual([{ status: 'done', workstation_id: wsB }]);
  const saved = await q<{ author_kind: string; body: string }>(
    `SELECT author_kind, body FROM thread_messages WHERE thread_id=$1 AND kind='chat' ORDER BY created_at, event_seq`,
    [threadId],
  );
  expect(saved.filter((m) => m.author_kind === 'user').map((m) => m.body)).toEqual([TEXT]);
  expect(saved.filter((m) => m.author_kind === 'agent')).toHaveLength(1);
  await expect(page.getByTestId('ceo-chat-screen')).not.toContainText(/offline/i);
});

test('the Computers page lists the new computer after the pairing', async () => {
  await page.goto('/settings/computers');
  await expect(page.getByText('Home Box B').first()).toBeVisible();
  await expect(page.getByTestId('ceo-chat-screen')).toHaveCount(0);
});
