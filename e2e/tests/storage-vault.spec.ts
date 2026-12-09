import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { normalizeRemoteUrl } from '../../packages/shared/src/ids.ts';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { q, waitFor } from '../support/db.ts';
import { ADMIN, BASE_URL, LOCAL_APPROVAL_REASON, paths } from '../support/env.ts';
import { pairRunner, startRunner, writeOwnerPolicy } from '../support/runner.ts';
import { git, makeVault } from '../support/vault.ts';

// Storage connections: a folder in the organization vault. A new vault is cloned by the runner only after the owner's local
// approval, which the runner never writes from an agent session. So this spec gives its own test runner the owner's approval
// before its first start (its own policy folder, never ~/.config/aom-runner), and it is left out of tester shifts: the project
// is excluded under AOM_E2E_NO_DOCKER=1 and a direct run in a shift is skipped with the reason. See e2e/README.md.
test.describe.configure({ mode: 'serial' });
test.skip(!!(process.env.AOM_SHIFT_TOKEN || process.env.AOM_SHIFT_ID), LOCAL_APPROVAL_REASON);

const OWNER = {
  email: 'storage-vault@e2e.test',
  name: 'E2E Vault Storer',
  password: 'vault-storer-password-12345',
};
const HOME = paths.runnerHome('storage-vault');
const POLICY = `${HOME}-policy`;
const SETTINGS = '/settings/org?tab=storage';

let page: Page;
let api: APIRequestContext;
let workstationId: string;
let vaultId: string;
let origin: string;

test.beforeAll(async ({ browser }) => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  await inviteAndAccept(admin, OWNER);
  api = await apiAs(OWNER.email, OWNER.password);
  page = await (await browser.newContext({ storageState: await api.storageState() })).newPage();
  // Seal with the real time, as a live server would give (global setup may pin the server's test clock ahead).
  await page.route('**/api/workstations/*/integrations', async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    if (typeof body?.serverTime === 'string') body.serverTime = new Date().toISOString();
    await route.fulfill({ response: res, json: body });
  });
});

test('setup: the vault is registered, approved for its own runner, and cloned on the workstation', async () => {
  const fixture = makeVault('storage-vault', { 'README.md': 'storage vault\n' });
  origin = fixture.origin;
  // Register the vault before pairing, so the owner's approval can name the exact (vault, remote) pair.
  const reg = await api.post('/api/vaults', {
    data: { kind: 'org', name: 'Firm vault', remoteUrl: origin, syncIntervalSec: 2 },
  });
  expect(reg.status(), await reg.text()).toBe(201);
  const row = (
    await q<{ id: string; remote_url: string }>('SELECT id, remote_url FROM vaults WHERE remote_url=$1', [
      origin,
    ])
  )[0];
  vaultId = row?.id as string;
  mkdirSync(POLICY, { recursive: true });
  // Written before the runner's first start: it adopts and seals the file then. Refuses inside an agent session.
  writeOwnerPolicy(POLICY, {
    version: 1,
    setupDone: true,
    vaultRemotes: [{ vaultId, remote: normalizeRemoteUrl(row?.remote_url as string) }],
  });

  const code = (await (await api.post('/api/workstations/pairing-codes', { data: {} })).json())
    .code as string;
  pairRunner(BASE_URL, code, 'Vault PC', HOME, { AOM_RUNNER_POLICY_DIR: POLICY });
  startRunner({ AOM_RUNNER_POLICY_DIR: POLICY }, HOME);
  const ws = await waitFor(
    'runner connected',
    async () => (await (await api.get('/api/workstations')).json()).workstations as any[],
    (w) => w[0]?.connected === true,
    30_000,
  );
  workstationId = ws[0].id;
  await waitFor(
    'the workstation announced storage:1',
    () =>
      q<{ capabilities: string[] }>(
        'SELECT capabilities FROM workstation_capabilities WHERE workstation_id=$1',
        [workstationId],
      ),
    (rows) => rows.some((r) => r.capabilities.includes('storage:1')),
    30_000,
  );
  await waitFor(
    'the vault is cloned on the workstation',
    async () => existsSync(join(HOME, 'vaults', vaultId, 'README.md')),
    (b) => b,
    60_000,
  );
});

test('vault: a folder in the organization vault connects, tests without leaving a commit, and is removed', async () => {
  const clone = join(HOME, 'vaults', vaultId);
  const head = git(origin, 'rev-parse', 'main').trim();

  const id = await addConnection('vault', 'Firm vault documents');
  const dialog = page.getByTestId('storage-connect-dialog');
  await dialog.getByLabel('Vault', { exact: true }).selectOption({ label: 'Firm vault' });
  await dialog.getByLabel('Folder inside the vault').fill('client-documents');
  await page.getByTestId('storage-seal-connect').click();
  await expect(dialog).toBeHidden({ timeout: 30_000 });
  await expect(page.getByTestId(`storage-state-${id}`)).toHaveText('Connected', { timeout: 20_000 });

  expect((await runTest(id)).state).toBe('done');
  await expect(page.getByTestId('storage-test-ok')).toHaveText('Test passed.');
  // the probe file is gone and was never committed or pushed
  const probeDir = join(clone, 'client-documents');
  expect(existsSync(probeDir) ? readdirSync(probeDir) : []).toEqual([]);
  expect(git(origin, 'rev-parse', 'main').trim()).toBe(head);

  await removeConnection(id);
});

const connections = async () =>
  (await (await api.get('/api/org/storage/connections')).json()).connections as Array<{
    id: string;
    label: string;
    kind: string;
  }>;

async function addConnection(kind: string, label: string): Promise<string> {
  await page.goto(SETTINGS);
  await page.getByTestId('storage-new').click();
  const add = page.getByTestId('storage-add-dialog');
  await add.getByLabel('Type').selectOption(kind);
  await add.getByLabel('Display name').fill(label);
  await expect(add.getByLabel('Workstation')).toHaveValue(workstationId);
  await page.getByTestId('storage-add-next').click();
  await expect(page.getByTestId('storage-connect-dialog')).toBeVisible();
  const row = await waitFor(
    `the ${kind} connection is listed`,
    async () => (await connections()).find((c) => c.label === label),
    (c) => !!c,
    10_000,
  );
  expect(row?.kind).toBe(kind);
  return row?.id as string;
}

async function runTest(id: string): Promise<{ state: string }> {
  const [req] = await Promise.all([
    page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith(`/connections/${id}/test`)),
    page.getByTestId(`storage-test-${id}`).click(),
  ]);
  const rid = (req.postDataJSON() as { requestId: string }).requestId;
  type Req = { state: string };
  const r = await waitFor(
    'the test finished',
    async () =>
      ((await (await api.get(`/api/org/storage/requests/${rid}`)).json()) as { request: Req | null }).request,
    (x) => !!x && ['done', 'failed', 'expired', 'cancelled'].includes(x.state),
    60_000,
  );
  return { state: r?.state ?? '' };
}

async function removeConnection(id: string): Promise<void> {
  await page.getByTestId(`storage-remove-${id}`).click();
  await page.getByRole('button', { name: 'Remove', exact: true }).last().click();
  await expect(page.getByTestId(`storage-row-${id}`)).toHaveCount(0);
  expect((await connections()).some((c) => c.id === id)).toBe(false);
}
