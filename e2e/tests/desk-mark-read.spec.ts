import { randomUUID } from 'node:crypto';
import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { apiAs, storagePath } from '../support/api.ts';
import { pool, q } from '../support/db.ts';
import { MEMBER } from '../support/env.ts';

// GWP-98: Desk sections (Waiting on you / For your information), Dismiss, Mark all as read, Restore from History.
// Runs after the desk spec. Items are seeded straight into desk_items (kind alert = FYI, blocking question = waiting).
test.describe.configure({ mode: 'serial' });
test.use({ storageState: storagePath('member') });

let page: Page;
let api: APIRequestContext;
let orgId: string;
let projectId: string;
const tag = `GWP98 ${randomUUID().slice(0, 6)}`;
const ids = { waiting: randomUUID(), fyi: [randomUUID(), randomUUID(), randomUUID()], devops: randomUUID() };

async function insert(
  id: string,
  kind: string,
  title: string,
  blocking: boolean,
  data: Record<string, unknown> = {},
) {
  await q(
    `INSERT INTO desk_items (id, org_id, project_id, kind, title, blocking, data, created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,now(),now())`,
    [id, orgId, projectId, kind, title, blocking, JSON.stringify(data)],
  );
}

const counts = async () => (await (await api.get('/api/desk')).json()).counts as Record<string, number>;
const statusOf = async (id: string) =>
  (await q<{ status: string }>('SELECT status FROM desk_items WHERE id=$1', [id]))[0]?.status;

test.beforeAll(async ({ browser }) => {
  page = await (await browser.newContext({ storageState: storagePath('member') })).newPage();
  api = await apiAs(MEMBER.email, MEMBER.password);
  const projects = (await (await api.get('/api/projects')).json()).projects;
  projectId = projects.find((p: { key: string }) => p.key === 'TOY').id;
  orgId = (await q<{ org_id: string }>('SELECT org_id FROM projects WHERE id=$1', [projectId]))[0]!.org_id;
  await insert(ids.waiting, 'question', `${tag} blocking question`, true);
  for (const [n, id] of ids.fyi.entries()) await insert(id, 'alert', `${tag} notice ${n + 1}`, false);
  await insert(ids.devops, 'question', `${tag} devops question`, false, { devopsRequestId: randomUUID() });
});

test.afterAll(async () => {
  await q(`UPDATE desk_items SET status='dismissed' WHERE title LIKE $1 AND status='open'`, [`${tag}%`]);
  await pool.end();
});

test('Desk shows Waiting on you above For your information; Dismiss only on FYI', async () => {
  await page.goto('/desk');
  const waiting = page.getByTestId('desk-waiting');
  const fyi = page.getByTestId('desk-fyi');
  await expect(waiting.getByRole('heading', { name: /Waiting on you/ })).toBeVisible();
  await expect(fyi.getByRole('heading', { name: /For your information/ })).toBeVisible();
  const wBox = (await waiting.boundingBox())!;
  const fBox = (await fyi.boundingBox())!;
  expect(wBox.y).toBeLessThan(fBox.y);
  await expect(waiting.getByText(`${tag} blocking question`)).toBeVisible();
  await expect(waiting.getByTestId('desk-dismiss-read')).toHaveCount(0);
  await expect(fyi.getByText(`${tag} notice 1`)).toBeVisible();
  // the FYI item opens in the pane with its one-click Dismiss; a waiting item has none
  await fyi.getByRole('button', { name: `${tag} notice 1`, exact: true }).click();
  await expect(page.getByRole('button', { name: `Dismiss ${tag} notice 1` })).toBeVisible();
  const c = await counts();
  await expect(page.getByTestId('desk-waiting-count')).toHaveText(String(c.waiting));
  await expect(page.getByTestId('desk-fyi-count')).toHaveText(String(c.fyi));
  expect(c.open).toBe(c.waiting);
});

test('Mark all as read: one request, FYI cleared, waiting and DevOps question untouched, Undo restores', async () => {
  const before = await counts();
  const requests: string[] = [];
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.url().includes('/api/desk/')) requests.push(new URL(r.url()).pathname);
  });
  await page.goto('/desk');
  await page.getByTestId('desk-mark-all-read').click();
  await expect(page.getByText(/\d+ items? marked as read/).first()).toBeVisible();
  expect(requests).toEqual(['/api/desk/mark-read']);
  for (const id of ids.fyi) expect(await statusOf(id)).toBe('dismissed');
  expect(await statusOf(ids.waiting)).toBe('open');
  expect(await statusOf(ids.devops)).toBe('open'); // a DevOps question has real effects on dismiss: not read-safe
  const after = await counts();
  expect(after.waiting).toBe(before.waiting);
  await expect(page.getByTestId('desk-waiting').getByText(`${tag} blocking question`)).toBeVisible();
  await expect(page.getByTestId('desk-list').getByText(`${tag} notice 1`)).toHaveCount(0);
  // Undo restores the whole batch
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(page.getByTestId('desk-fyi').getByText(`${tag} notice 1`)).toBeVisible();
  for (const id of ids.fyi) expect(await statusOf(id)).toBe('open');
});

test('server: mark-read skips a waiting item even when the client sends its id, and is idempotent', async () => {
  const res = await api.post('/api/desk/mark-read', { data: { ids: [ids.waiting, ids.fyi[0]] } });
  expect(res.ok(), await res.text()).toBeTruthy();
  const body = await res.json();
  expect(body.dismissed).toEqual([ids.fyi[0]]);
  expect(body.skipped.map((s: { id: string }) => s.id)).toContain(ids.waiting);
  expect(await statusOf(ids.waiting)).toBe('open');
  const again = await (await api.post('/api/desk/mark-read', { data: { ids: [ids.fyi[0]] } })).json();
  expect(again.dismissed).toEqual([]);
  expect(again.alreadyDismissed).toEqual([ids.fyi[0]]);
  expect(await statusOf(ids.fyi[0]!)).toBe('dismissed');
});

test('History shows the item as Dismissed and Restore puts it back in For your information', async () => {
  await page.goto('/desk/history');
  const closed = page.getByTestId(`desk-history-${ids.fyi[0]}`);
  await expect(closed).toContainText('Dismissed');
  await closed.getByRole('button', { name: `Restore ${tag} notice 1` }).click();
  await page.goto('/desk');
  await expect(page.getByTestId('desk-fyi').getByText(`${tag} notice 1`)).toBeVisible();
  expect(await statusOf(ids.fyi[0]!)).toBe('open');
});

test('the DevOps question keeps the confirmed Dismiss, never one-click', async () => {
  await page.goto('/desk');
  await page
    .getByTestId('desk-list')
    .getByRole('button', { name: `${tag} devops question`, exact: true })
    .click();
  const card = page.getByRole('article', { name: `${tag} devops question` });
  await expect(card).toBeVisible();
  await expect(card.getByTestId('desk-dismiss-read')).toHaveCount(0);
});
