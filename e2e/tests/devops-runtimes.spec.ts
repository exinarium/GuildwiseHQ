import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { q, waitFor } from '../support/db.ts';
import { ADMIN, BASE_URL, paths, runEmail } from '../support/env.ts';
import { pairRunner } from '../support/runner.ts';

// DevOps on every runtime and backend: the DevOps engineer moves onto opencode and onto Claude Code through a gateway (a local
// model behind one included); where the runner's safety box cannot run it (Codex in its own sandbox) the
// refusal names the guarantees it cannot hold. Its own owner and a paired mock workstation (no runner process): the
// workstation's reported runtimes are written by the spec.
test.describe.configure({ mode: 'serial' });

const OWNER = {
  email: runEmail('devopsrt'),
  name: 'E2E DevopsRuntimes',
  password: 'devopsrt-password-12345',
};
const HOME = paths.runnerHome('devops-runtimes');
const CODEX_VERSION = '0.163.0';
const GUARANTEES = 'approval ceiling, worktree protection, grant folders';

let api: APIRequestContext;
let page: Page;
let workstationId: string;
let devopsId: string;

const devopsRow = async () =>
  (
    await q<{ runtime: string; model: string }>('SELECT runtime, model FROM agents WHERE id=$1', [devopsId])
  )[0];

const patch = (changes: Record<string, string>) => api.patch(`/api/agents/${devopsId}`, { data: changes });

test.beforeAll(async ({ browser }) => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  await inviteAndAccept(admin, OWNER);
  api = await apiAs(OWNER.email, OWNER.password);
  page = await (await browser.newContext({ storageState: await api.storageState() })).newPage();
  const code = (await (await api.post('/api/workstations/pairing-codes', { data: {} })).json())
    .code as string;
  pairRunner(BASE_URL, code, 'Runtimes Box', HOME);
  const ws = await waitFor(
    'workstation paired',
    async () => (await (await api.get('/api/workstations')).json()).workstations as Array<{ id: string }>,
    (w) => w.length === 1,
    30_000,
  );
  workstationId = ws[0]!.id;
  // every runtime the change is about, each in an enforced sandbox (as a Linux runner reports them)
  await q('UPDATE workstations SET runtimes=$2::jsonb WHERE id=$1', [
    workstationId,
    JSON.stringify(
      ['mock', 'claude-code', 'opencode', 'gemini', 'codex'].map((id) => ({
        id,
        version: id === 'codex' ? CODEX_VERSION : '1',
        available: true,
        capabilities: ['shell', 'edit', 'web'],
        sandbox: 'enforced',
      })),
    ),
  ]);
  const devops = await waitFor(
    'the DevOps engineer hired at pairing',
    async () =>
      (
        (await (await api.get('/api/agents')).json()).agents as Array<{ id: string; isDevops: boolean }>
      ).filter((a) => a.isDevops),
    (list) => list.length === 1,
    30_000,
  );
  devopsId = devops[0]!.id;
});

test('DevOps moves onto the opencode runtime without a role refusal', async () => {
  const res = await patch({ runtime: 'opencode', model: 'openai/gpt-5' });
  expect(res.status(), await res.text()).toBeLessThan(300);
  await expect.poll(devopsRow).toMatchObject({ runtime: 'opencode', model: 'openai/gpt-5' });
});

test('DevOps moves onto Claude Code through a gateway with a local model without a role refusal', async () => {
  const res = await patch({ runtime: 'claude-code', model: 'gateway:qwen3-coder' });
  expect(res.status(), await res.text()).toBeLessThan(300);
  await expect.poll(devopsRow).toMatchObject({ runtime: 'claude-code', model: 'gateway:qwen3-coder' });
  // a model change alone on Claude Code (the gateway check runs without a runtime change too)
  const again = await patch({ model: 'gateway:llama-3.3-70b' });
  expect(again.status(), await again.text()).toBeLessThan(300);
  await expect.poll(devopsRow).toMatchObject({ model: 'gateway:llama-3.3-70b' });
});

// the runner's safety box runs the Gemini CLI; Codex in its own sandbox is refused by the runner (it knows the sandbox), not here
test('DevOps moves onto Gemini CLI without a role refusal', async () => {
  const res = await patch({ runtime: 'gemini', model: 'gemini-2.5-pro' });
  expect(res.status(), await res.text()).toBeLessThan(300);
  await expect.poll(devopsRow).toMatchObject({ runtime: 'gemini', model: 'gemini-2.5-pro' });
});

// DevOps on Codex runs only on the proven versions (0.163.0 and 0.180.0, exact): the server reads the version the workstation reported
const reportCodex = (version: string) =>
  q(
    `UPDATE workstations
        SET runtimes = (SELECT jsonb_agg(CASE WHEN e->>'id'='codex' THEN jsonb_set(e, '{version}', to_jsonb($2::text)) ELSE e END)
                          FROM jsonb_array_elements(runtimes) e)
      WHERE id=$1`,
    [workstationId, version],
  );

test('DevOps moves onto Codex when the workstation reports a proven version', async () => {
  const res = await patch({ runtime: 'codex', model: 'gpt-5-codex' });
  expect(res.status(), await res.text()).toBeLessThan(300);
  await expect.poll(devopsRow).toMatchObject({ runtime: 'codex', model: 'gpt-5-codex' });
  const back = await patch({ runtime: 'gemini', model: 'gemini-2.5-pro' });
  expect(back.status(), await back.text()).toBeLessThan(300);
});

test('DevOps onto Codex 0.170.0 is refused naming the version, the proven versions and the guarantees; the engineer stays', async () => {
  await reportCodex('0.170.0');
  const res = await patch({ runtime: 'codex', model: 'gpt-5-codex' });
  const body = await res.text();
  expect(res.status(), body).toBe(400);
  const err = JSON.parse(body).error as { code: string; message: string };
  expect(err.code).toBe('runtime_not_for_role');
  expect(err.message).toContain('Codex 0.170.0 is installed here');
  expect(err.message).toContain('Codex 0.163.0 and 0.180.0');
  expect(err.message).toContain(GUARANTEES);
  await expect.poll(devopsRow).toMatchObject({ runtime: 'gemini', model: 'gemini-2.5-pro' });
  await reportCodex(CODEX_VERSION);
});

test('DevOps moves onto Claude Code with a Bedrock model: no refusal, the runner signs for the box', async () => {
  await expect(patch({ runtime: 'claude-code', model: 'gateway:qwen3-coder' })).resolves.toBeTruthy();
  const res = await patch({ model: 'bedrock:us.anthropic.claude-sonnet-4-6' });
  expect(res.status(), await res.text()).toBeLessThan(300);
  await expect
    .poll(devopsRow)
    .toMatchObject({ runtime: 'claude-code', model: 'bedrock:us.anthropic.claude-sonnet-4-6' });
});

test('DevOps moves onto Claude Code with a Vertex AI model: no refusal, the runner mints the token for the box', async () => {
  const res = await patch({ model: 'vertex:claude-sonnet-4-6' });
  expect(res.status(), await res.text()).toBeLessThan(300);
  await expect.poll(devopsRow).toMatchObject({ runtime: 'claude-code', model: 'vertex:claude-sonnet-4-6' });
  // and back to a gateway model
  const back = await patch({ model: 'gateway:qwen3-coder' });
  expect(back.status(), await back.text()).toBeLessThan(300);
  await expect.poll(devopsRow).toMatchObject({ model: 'gateway:qwen3-coder' });
});

test('another role keeps its answer: a builder is still hired on opencode', async () => {
  const hired = await api.post('/api/agents', {
    data: {
      name: 'Oscar',
      roleKey: 'builder',
      seniority: 'senior',
      workstationId,
      runtime: 'opencode',
      model: 'openai/gpt-5',
    },
  });
  expect(hired.status(), await hired.text()).toBe(201);
});

test('DevOps goes back to Claude Code on the subscription and stays there (no regression)', async () => {
  const res = await patch({ runtime: 'claude-code', model: 'sonnet' });
  expect(res.status(), await res.text()).toBeLessThan(300);
  await expect.poll(devopsRow).toMatchObject({ runtime: 'claude-code', model: 'sonnet' });
  const again = await patch({ model: 'opus' });
  expect(again.status(), await again.text()).toBeLessThan(300);
  await expect.poll(devopsRow).toMatchObject({ runtime: 'claude-code', model: 'opus' });
});

test('the hire dialog: DevOps is still not offered, and a builder on opencode, Gemini or Codex shows no refusal', async () => {
  await page.goto('/agents');
  await page.getByRole('button', { name: 'Hire agent' }).first().click();
  const form = page.getByRole('form', { name: 'Hire agent' });
  const roleSelect = form.getByLabel('Role', { exact: true });
  await expect(roleSelect.getByRole('option', { name: 'Builder', exact: true })).toHaveCount(1);
  await expect(roleSelect.getByRole('option', { name: /DevOps/ })).toHaveCount(0);
  await roleSelect.selectOption({ label: 'Builder' });
  for (const runtime of ['opencode', 'gemini', 'codex', 'claude-code']) {
    await form.getByLabel('Runtime').selectOption(runtime);
    await expect(form.getByLabel('Runtime')).toHaveValue(runtime);
    await expect(page.getByTestId('hire-runtime-problem')).toHaveCount(0);
  }
  await page.keyboard.press('Escape');
});

test("the help article and the what's-new entry describe DevOps on every runtime and the remaining refusals", async () => {
  await page.goto('/help/devops-and-hygiene');
  await expect(page.getByText('Runtimes and the three guarantees.', { exact: false }).first()).toBeVisible();
  await expect(page.getByText('Codex 0.163.0 and 0.180.0', { exact: false }).first()).toBeVisible();
  await expect(page.getByText('Claude Code through **Amazon Bedrock**', { exact: false })).toHaveCount(0);
  await expect(page.getByText('Google Vertex AI', { exact: false }).first()).toBeVisible();
  await expect(page.getByText('Codex in its own private space', { exact: false }).first()).toBeVisible();
  await page.goto('/help');
  await page.getByTestId('help-open-whats-new').click();
  const list = page.getByTestId('whats-new-list');
  await expect(list).toContainText('DevOps on opencode and on a Claude Code gateway');
  await expect(list).toContainText('DevOps on the Gemini CLI and Codex');
  await expect(list).toContainText('DevOps on Claude Code with Amazon Bedrock');
  await expect(list).toContainText('DevOps on Vertex AI');
});
