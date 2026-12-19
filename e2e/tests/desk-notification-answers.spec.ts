import { randomUUID } from 'node:crypto';
import { type APIRequestContext, expect, test } from '@playwright/test';
import { apiAs, storagePath } from '../support/api.ts';
import { pool, q } from '../support/db.ts';
import { MEMBER } from '../support/env.ts';

// GWP-260: answering a routine Desk item from a notification. The server decides what is routine; "Not now" never
// changes an item and needs no passkey; a token that is not a valid desk token is refused; the Settings switch is per user.
test.describe.configure({ mode: 'serial' });
test.use({ storageState: storagePath('member') });

let api: APIRequestContext;
let orgId: string;
let projectId: string;
const tag = `GWP260 ${randomUUID().slice(0, 6)}`;
const ids = { question: randomUUID(), merge: randomUUID() };

async function insert(id: string, kind: string, subkind: string | null, title: string) {
  await q(
    `INSERT INTO desk_items (id, org_id, project_id, kind, subkind, title, blocking, data, created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,true,'{}',now(),now())`,
    [id, orgId, projectId, kind, subkind, title],
  );
}
const status = async (id: string) =>
  (await q<{ status: string }>('SELECT status FROM desk_items WHERE id=$1', [id]))[0]!.status;
const taken = async (id: string) =>
  q<{ payload: Record<string, unknown> }>(
    `SELECT payload FROM events WHERE type='DeskNotificationActionTaken' AND payload->>'deskItemId'=$1`,
    [id],
  );

test.beforeAll(async () => {
  api = await apiAs(MEMBER.email, MEMBER.password);
  const projects = (await (await api.get('/api/projects')).json()).projects;
  projectId = projects.find((p: { key: string }) => p.key === 'TOY').id;
  orgId = (await q<{ org_id: string }>('SELECT org_id FROM projects WHERE id=$1', [projectId]))[0]!.org_id;
  await insert(ids.question, 'question', null, `${tag} question`);
  await insert(ids.merge, 'approval', 'large_merge', `${tag} merge into main`);
});

test.afterAll(async () => {
  await q(`UPDATE desk_items SET status='dismissed' WHERE title LIKE $1 AND status='open'`, [`${tag}%`]);
  await pool.end();
});

test('Not now on a routine and on a passkey-level item changes nothing and is audited', async () => {
  for (const id of [ids.question, ids.merge]) {
    const r = await api.post('/api/m/desk/not-now', { data: { deskItemId: id } });
    expect(r.status(), await r.text()).toBeLessThan(300);
    expect(await status(id)).toBe('open');
    await expect.poll(async () => (await taken(id)).length).toBeGreaterThan(0);
    expect((await taken(id)).some((e) => e.payload.outcome === 'not_now')).toBe(true);
  }
});

test('a direct answer with a token that is not a desk token is refused and the item stays open', async () => {
  for (const id of [ids.question, ids.merge]) {
    const r = await api.post(`/api/m/desk/${'x'.repeat(40)}/direct`, { data: {} });
    expect(r.status()).toBeGreaterThanOrEqual(400);
    expect(await status(id)).toBe('open');
  }
});

test('a direct answer without a session is refused', async ({ playwright, baseURL }) => {
  const anon = await playwright.request.newContext({ baseURL: baseURL! });
  const r = await anon.post(`/api/m/desk/${'x'.repeat(40)}/direct`, { data: {} });
  expect([401, 403]).toContain(r.status());
  await anon.dispose();
});

test('the setting is per user: it can be turned off and on and is kept', async ({ page }) => {
  const off = await api.put('/api/push/answer-setting', { data: { enabled: false } });
  expect(off.status(), await off.text()).toBeLessThan(300);
  const got = await (await api.get('/api/push/answer-setting')).json();
  expect(got.enabled).toBe(false);
  expect(got.explicit).toBe(false);

  // the switch itself is only drawn when the server has push keys; this stack has none
  await page.goto('/settings/account');
  await expect(page.getByTestId('push-disabled')).toBeVisible();

  const on = await api.put('/api/push/answer-setting', { data: { enabled: true } });
  expect(on.status()).toBeLessThan(300);
  expect((await (await api.get('/api/push/answer-setting')).json()).enabled).toBe(true);
});
