import { expect, type Page, test } from '@playwright/test';
import { apiAs } from '../support/api.ts';
import { q, waitFor } from '../support/db.ts';
import { ADMIN, BASE_URL, paths } from '../support/env.ts';
import { addRepoRoot, pairRunner, startRunner } from '../support/runner.ts';

// The workstation switch (GWP-462): one backend and model for every agent of a workstation, stored on the workstation,
// never on the agents; the card and the agents show it; turning it off leaves every agent's own model untouched.
test.describe.configure({ mode: 'serial' });

const HOME = `${paths.runnerData}-switch`;
type Api = Awaited<ReturnType<typeof apiAs>>;
let api: Api;
let page: Page;
let wsId = '';
let agentIds: string[] = [];
let before: { id: string; runtime: string; model: string }[] = [];

const agentRows = () =>
  q<{ id: string; runtime: string; model: string }>(
    `SELECT id, runtime, model FROM agents WHERE workstation_id=$1 ORDER BY id`,
    [wsId],
  );

test.beforeAll(async ({ browser }) => {
  api = await apiAs(ADMIN.email, ADMIN.password);
  page = await (
    await browser.newContext({ storageState: await api.storageState(), baseURL: BASE_URL })
  ).newPage();
});

test('setup: a paired mock workstation with two agents', async () => {
  const code = (await (await api.post('/api/workstations/pairing-codes', { data: {} })).json())
    .code as string;
  pairRunner(BASE_URL, code, 'Switch Box', HOME);
  addRepoRoot(paths.repoRoot, HOME);
  startRunner({}, HOME);
  const ws = await waitFor(
    'runner connected',
    async () =>
      ((await (await api.get('/api/workstations')).json()).workstations as any[]).filter(
        (w) => w.name === 'Switch Box',
      ),
    (w) => w[0]?.connected === true,
    30_000,
  );
  wsId = ws[0].id;
  for (const [name, roleKey] of [
    ['Swa', 'builder'],
    ['Swi', 'builder'],
  ] as const) {
    const hire = await api.post('/api/agents', {
      data: { name, roleKey, seniority: 'junior', workstationId: wsId, runtime: 'mock' },
    });
    expect(hire.status(), await hire.text()).toBe(201);
  }
  before = await agentRows();
  agentIds = before.map((a) => a.id);
  expect(before.length).toBeGreaterThanOrEqual(2);
  const ws0 = ((await (await api.get('/api/workstations')).json()).workstations as any[]).find(
    (w) => w.id === wsId,
  );
  expect(ws0.modelOverride ?? null).toBeNull();
});

test('a backend the workstation does not report is refused; an invalid value is rejected', async () => {
  const unreported = await api.put(`/api/workstations/${wsId}/model-override`, {
    data: { override: { backend: 'gateway', model: 'qwen3-coder' } },
  });
  expect(unreported.status(), await unreported.text()).toBeGreaterThanOrEqual(400);
  expect(unreported.status()).toBeLessThan(500);
  const bad = await api.put(`/api/workstations/${wsId}/model-override`, {
    data: { override: { backend: 'nonsense', model: 'x' } },
  });
  expect(bad.status()).toBe(400);
  expect((await q(`SELECT model_override FROM workstations WHERE id=$1`, [wsId]))[0]).toMatchObject({
    model_override: null,
  });
});

test('turning the switch on stores it on the workstation and changes no agent', async () => {
  const on = await api.put(`/api/workstations/${wsId}/model-override`, {
    data: { override: { backend: 'gateway', model: 'qwen3-coder' }, allowUnreported: true },
  });
  expect(on.status(), await on.text()).toBe(200);
  const stored = (
    await q<{ model_override: unknown }>(`SELECT model_override FROM workstations WHERE id=$1`, [wsId])
  )[0];
  expect(stored?.model_override).toMatchObject({ backend: 'gateway', model: 'qwen3-coder' });
  expect(await agentRows()).toEqual(before);
  const events = await q<{ c: string }>(
    `SELECT count(*) c FROM events WHERE type='WorkstationModelOverrideSet'`,
  );
  expect(Number(events[0]?.c)).toBeGreaterThanOrEqual(1);
  const dto = ((await (await api.get('/api/workstations')).json()).workstations as any[]).find(
    (w) => w.id === wsId,
  );
  expect(dto.modelOverride).toMatchObject({ backend: 'gateway', model: 'qwen3-coder' });
});

test('the workstation card and every agent show the override and what it uses', async () => {
  await page.goto('/workstations');
  const badge = page.getByTestId('ws-model-override').first();
  await expect(badge).toBeVisible();
  await expect(badge).toContainText('qwen3-coder');
  await page.goto('/agents');
  const badges = page.getByTestId('agent-workstation-override');
  await expect(badges.first()).toBeVisible();
  await expect(badges.first()).toContainText('qwen3-coder');
  expect(await badges.count()).toBeGreaterThanOrEqual(agentIds.length);
});

test('turning it off removes the badges and the agents keep their own model exactly', async () => {
  const off = await api.put(`/api/workstations/${wsId}/model-override`, { data: { override: null } });
  expect(off.status(), await off.text()).toBe(200);
  expect((await q(`SELECT model_override FROM workstations WHERE id=$1`, [wsId]))[0]).toMatchObject({
    model_override: null,
  });
  expect(await agentRows()).toEqual(before);
  await page.goto('/workstations');
  await expect(page.getByTestId('ws-model-override')).toHaveCount(0);
  await page.goto('/agents');
  await expect(page.getByTestId('agent-workstation-override')).toHaveCount(0);
});

test('turning it on again applies it again, and off again restores the same own models', async () => {
  const on = await api.put(`/api/workstations/${wsId}/model-override`, {
    data: { override: { backend: 'gateway', model: 'llama-local' }, allowUnreported: true },
  });
  expect(on.status(), await on.text()).toBe(200);
  await page.goto('/workstations');
  await expect(page.getByTestId('ws-model-override').first()).toContainText('llama-local');
  expect(await agentRows()).toEqual(before);
  const off = await api.put(`/api/workstations/${wsId}/model-override`, { data: { override: null } });
  expect(off.status()).toBe(200);
  expect(await agentRows()).toEqual(before);
});
