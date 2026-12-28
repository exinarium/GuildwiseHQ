import { type APIRequestContext, expect, test } from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { pool, q, waitFor } from '../support/db.ts';
import { ADMIN, BASE_URL, paths } from '../support/env.ts';
import { killRunner, pairRunner, startRunner } from '../support/runner.ts';

// A freshly paired computer that has not finished its first-time questions: the runner reports that step at welcome.
// The Desk shows the notice as soon as the computer serves the organization (also when serving is switched back on),
// once per organization, with no further local step and no reconnect.
// Answering the questions needs the owner's own terminal (never an agent session), so the "gone once answered" part is
// covered by apps/server/test/local-step-serving.test.ts.
test.describe.configure({ mode: 'serial' });

const OWNER = {
  email: 'first-time-notice@e2e.test',
  name: 'E2E First Time',
  password: 'first-time-password-12345',
};
const HOME = paths.runnerHome('first-time-box');

let api: APIRequestContext;
let wsId: string;
let orgId: string;

const notices = () =>
  q<{ id: string; status: string; title: string }>(
    `SELECT id, status, title FROM desk_items
      WHERE org_id=$1 AND subkind='workstation_local_step' AND status='open'`,
    [orgId],
  );

const deskTitles = async (): Promise<string[]> =>
  ((await (await api.get('/api/desk')).json()).items as Array<{ title: string }>).map((i) => i.title);

test.beforeAll(async () => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  await inviteAndAccept(admin, OWNER);
  api = await apiAs(OWNER.email, OWNER.password);
  orgId = (await (await api.get('/api/org')).json()).id as string;
  expect(orgId).toBeTruthy();
});
test.afterAll(async () => {
  killRunner('SIGTERM', HOME);
  await pool.end();
});

test('a freshly paired computer shows the first-time notice on the Desk', async () => {
  const code = (await (await api.post('/api/workstations/pairing-codes', { data: {} })).json())
    .code as string;
  pairRunner(BASE_URL, code, 'First Box', HOME);
  wsId = (
    (await (await api.get('/api/workstations')).json()).workstations as Array<{ id: string; name: string }>
  ).find((w) => w.name === 'First Box')?.id as string;
  expect(wsId).toBeTruthy();
  startRunner({}, HOME);
  await waitFor(
    'the computer connected',
    async () =>
      (
        (await (await api.get('/api/workstations')).json()).workstations as Array<{
          id: string;
          connected: boolean;
        }>
      ).find((w) => w.id === wsId),
    (w) => w?.connected === true,
    30_000,
  );
  // the runner reported its step list at welcome and the notice is on the Desk once
  await waitFor('the first-time notice', notices, (n) => n.length >= 1, 30_000);
  expect(await notices()).toHaveLength(1);
});

const serving = (on: boolean) =>
  api.put(`/api/workstations/${wsId}/orgs/${orgId}`, { data: { serving: on } });

test('the computer stops serving the organization: the notice leaves its Desk', async () => {
  const off = await serving(false);
  expect(off.status(), await off.text()).toBe(200);
  await waitFor('the notice closed', notices, (n) => n.length === 0, 15_000);
  expect((await deskTitles()).filter((t) => t.includes('first-time questions'))).toHaveLength(0);
});

test('serving the organization again puts the notice back on the Desk at once, exactly one', async () => {
  // no runner message and no reconnect in between: the runner is not touched
  const on = await serving(true);
  expect(on.status(), await on.text()).toBe(200);
  const open = await waitFor('the first-time notice', notices, (n) => n.length >= 1, 15_000);
  expect(open).toHaveLength(1);
  expect(open[0]?.title).toContain('First Box');
  expect(open[0]?.title).toContain('finish the first-time questions on this computer');
  expect((await deskTitles()).filter((t) => t.includes('first-time questions'))).toHaveLength(1);
});

test('more serving changes add no second notice', async () => {
  expect((await serving(true)).status()).toBe(200);
  const hired = await api.post('/api/agents', {
    data: { name: 'Pat', roleKey: 'builder', seniority: 'junior', workstationId: wsId, runtime: 'mock' },
  });
  expect(hired.status(), await hired.text()).toBe(201);
  await new Promise((r) => setTimeout(r, 3000));
  expect(await notices()).toHaveLength(1);
  expect((await deskTitles()).filter((t) => t.includes('first-time questions'))).toHaveLength(1);
});
