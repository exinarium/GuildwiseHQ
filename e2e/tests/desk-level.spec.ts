import { randomUUID } from 'node:crypto';
import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { apiAs, storagePath } from '../support/api.ts';
import { pool, q } from '../support/db.ts';
import { MEMBER } from '../support/env.ts';

// GWP-261: every Desk item shows its level (Routine / Needs your passkey) and one sentence, on computer and phone.
// Items are seeded straight into desk_items; the level is worked out by the server on every read.
test.describe.configure({ mode: 'serial' });
test.use({ storageState: storagePath('member') });

let page: Page;
let api: APIRequestContext;
let orgId: string;
let projectId: string;
const tag = `GWP261 ${randomUUID().slice(0, 6)}`;
const ids = { question: randomUUID(), merge: randomUUID() };

async function insert(id: string, kind: string, subkind: string | null, title: string, data = {}) {
  await q(
    `INSERT INTO desk_items (id, org_id, project_id, kind, subkind, title, blocking, data, created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,true,$7,now(),now())`,
    [id, orgId, projectId, kind, subkind, title, JSON.stringify(data)],
  );
}

test.beforeAll(async ({ browser }) => {
  page = await (await browser.newContext({ storageState: storagePath('member') })).newPage();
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

test('the list API returns the level and its sentence', async () => {
  const items = (await (await api.get('/api/desk')).json()).items as Array<{
    id: string;
    level: string;
    levelText: string;
  }>;
  const q1 = items.find((i) => i.id === ids.question)!;
  const m = items.find((i) => i.id === ids.merge)!;
  expect(q1.level).toBe('routine');
  expect(q1.levelText.length).toBeGreaterThan(0);
  expect(m.level).toBe('passkey');
  expect(m.levelText.length).toBeGreaterThan(0);
  for (const i of items) {
    expect(['routine', 'passkey']).toContain(i.level);
    expect(i.levelText.length).toBeGreaterThan(0);
  }
});

for (const [name, size] of [
  ['computer', { width: 1280, height: 900 }],
  ['phone', { width: 390, height: 844 }],
] as const) {
  test(`Desk at ${name} width shows the level and the sentence`, async () => {
    await page.setViewportSize(size);
    await page.goto('/desk');
    if (name === 'computer') {
      // list rows carry the level icon; the item opens in the pane
      await expect(page.getByTestId(`desk-card-${ids.merge}`).getByTestId('desk-level-icon')).toHaveAttribute(
        'data-level',
        'passkey',
      );
      await page.getByTestId(`desk-card-${ids.question}`).click();
      const qi = page.getByTestId(`desk-item-${ids.question}`);
      await expect(qi.getByTestId('desk-level')).toHaveAttribute('data-level', 'routine');
      await expect(qi.getByTestId('desk-level')).toContainText('Routine');
      await expect(qi.getByTestId('desk-level-text')).not.toBeEmpty();
      await page.getByTestId(`desk-card-${ids.merge}`).click();
      const mi = page.getByTestId(`desk-item-${ids.merge}`);
      await expect(mi.getByTestId('desk-level')).toHaveAttribute('data-level', 'passkey');
      await expect(mi.getByTestId('desk-level')).toContainText('Needs your passkey');
      await expect(mi.getByTestId('desk-level-text')).not.toBeEmpty();
    } else {
      const qc = page.getByTestId(`desk-card-${ids.question}`);
      await expect(qc.getByTestId('desk-level-icon')).toHaveAttribute('data-level', 'routine');
      await expect(qc).toHaveAttribute('aria-description', 'Routine');
      const mc = page.getByTestId(`desk-card-${ids.merge}`);
      await expect(mc.getByTestId('desk-level-icon')).toHaveAttribute('data-level', 'passkey');
      await expect(mc).toHaveAttribute('aria-description', 'Needs your passkey');
      await mc.click();
      await expect(page.getByTestId('desk-level-text').first()).not.toBeEmpty();
    }
  });
}

test('a forged level in an answer does not change the level', async () => {
  await api.post(`/api/desk/${ids.merge}/dismiss`, {
    data: { level: 'routine', subkind: 'x', levelText: 'Routine' },
  });
  const items = (await (await api.get('/api/desk?status=all')).json()).items as Array<{
    id: string;
    level: string;
  }>;
  const m = items.find((i) => i.id === ids.merge);
  if (m) expect(m.level).toBe('passkey');
});
