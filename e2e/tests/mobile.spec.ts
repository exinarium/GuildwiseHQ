import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { apiAs, storagePath } from '../support/api.ts';
import { pool, q, waitFor } from '../support/db.ts';
import { MEMBER, shotPath } from '../support/env.ts';
import { runnerConnected, startRunner, stopRunnerAndWait } from '../support/runner.ts';

// Mobile (PWA) flows at iPhone size (project `mobile`: the iPhone 15 descriptor, WebKit with AOM_E2E_WEBKIT=1, else
// Chromium). Needs only the pairing spec (member, workstation, project TOY); it hires its own agents.
test.describe.configure({ mode: 'serial' });
test.use({ storageState: storagePath('member') });

let page: Page;
let api: APIRequestContext;
let projectId: string;
let repoId: string;
let startedRunner = false;

const SPEC = {
  context: 'Mobile flow.',
  requirements: 'Ask the manager, then build.',
  acceptanceCriteria: ['It works'],
  affectedAreas: 'index.js',
  constraints: 'None',
  testPlan: 'Run the tests',
};

test.beforeAll(async ({ browser }) => {
  page = await (
    await browser.newContext({ storageState: storagePath('member'), ...test.info().project.use })
  ).newPage();
  api = await apiAs(MEMBER.email, MEMBER.password);
  const projects = (await (await api.get('/api/projects')).json()).projects;
  projectId = projects.find((p: { key: string }) => p.key === 'TOY').id;
  repoId = (await (await api.get(`/api/projects/${projectId}`)).json()).repos[0].id;
  const have = (await (await api.get('/api/agents')).json()) as unknown;
  const names = JSON.stringify(have);
  const workstations = (await (await api.get('/api/workstations')).json()) as {
    workstations: Array<{ id: string }>;
  };
  const workstationId = workstations.workstations[0]?.id;
  for (const [name, roleKey, seniority] of [
    ['Ada', 'builder', 'junior'],
    ['Linus', 'reviewer', 'senior'],
  ] as const) {
    if (names.includes(`"${name}"`)) continue;
    const hire = await api.post('/api/agents', {
      data: { name, roleKey, seniority, workstationId, projectId, runtime: 'mock' },
    });
    expect(hire.status(), `${name}: ${await hire.text()}`).toBe(201);
  }
  // The runner uses the shared workstation home: reuse the one pairing left running instead of starting a second
  // connection for the same workstation (which supersedes one of them with 4409).
  if (!(await runnerConnected(api))) {
    startRunner({ AOM_MOCK_CHAT_TOKEN_MS: '50' });
    startedRunner = true;
  }
});
test.afterAll(async () => {
  // Leave the workstation as we found it: a runner this spec started must be gone (server shows none connected)
  // before the next spec on this workstation (desk) starts its own.
  if (startedRunner) await stopRunnerAndWait(api);
  await pool.end();
});

async function createCard(title: string, mock?: Record<string, string[]>, specify = true) {
  const res = await api.post('/api/cards', {
    data: {
      projectId,
      title,
      cardType: 'feature',
      repoId,
      completionAction: 'merge',
      fields: { ...SPEC, ...(mock ? { mock } : {}) },
      specify,
    },
  });
  expect(res.status(), await res.text()).toBe(201);
  const body = await res.json();
  return { ref: body.card.ref as string, id: body.card.id as string };
}
// Compared with the device width, not innerWidth: a mobile browser widens the layout viewport to fit overflowing content.
const noHorizontalScroll = (p: Page) =>
  p.evaluate(`document.documentElement.scrollWidth <= ${p.viewportSize()?.width ?? 390}`) as Promise<boolean>;

test('answer a desk question: tap the card, pick an option in the full-screen sheet, answer', async () => {
  const card = await createCard('Mobile question', { build: ['question', 'ok'] });
  await waitFor(
    'card blocked',
    async () => (await q<any>('SELECT status FROM cards WHERE ref=$1', [card.ref]))[0],
    (r) => r?.status === 'blocked',
    90_000,
  );
  await page.goto('/desk');
  const row = page.getByRole('button', { name: `Mock question for ${card.ref}?` });
  await expect(row).toBeVisible();
  expect(await noHorizontalScroll(page)).toBe(true);
  await row.tap();
  const view = page.getByTestId('desk-item-view'); // the item on its own page, with 'All {n}' above it (p-03)
  await expect(view).toBeVisible();
  await expect(page).toHaveURL(/\/desk\/[0-9a-f-]{36}/);
  await expect(page.getByTestId('desk-back')).toContainText(/^All \d+/);
  await expect(view.getByRole('radio', { name: /yes/ })).toBeChecked();
  await page.screenshot({ path: shotPath('mobile-desk-sheet.png') });
  const article = page.getByRole('article', { name: `Mock question for ${card.ref}?` });
  await view.getByRole('button', { name: 'Answer' }).tap();
  await expect(article).toHaveCount(0); // the next open item (or the list) shows instead
  const done = await q<any>(
    `SELECT status FROM desk_items WHERE card_id=$1 ORDER BY created_at DESC LIMIT 1`,
    [card.id],
  );
  expect(done[0].status).not.toBe('open');
});

test('approve an owner approval: unified diff accordion, approval binds to the sha, tap plus send', async () => {
  const sha = 'a'.repeat(40);
  const cardId = '0192f3a0-0000-7000-8000-0000000000c1';
  const item = {
    id: '0192f3a0-0000-7000-8000-000000000a01',
    kind: 'question',
    subkind: 'approval_step',
    status: 'open',
    routedTo: 'manager',
    title: 'Approve MOB-1?',
    body: '',
    doing: null,
    options: [],
    recommendation: null,
    blocking: true,
    pinned: false,
    urgent: false,
    affectedCardIds: [cardId],
    affectedCount: 1,
    askedBy: { kind: 'system' },
    card: {
      id: cardId,
      ref: 'MOB-1',
      title: 'Mobile',
      stage: 'owner_approval',
      status: 'waiting',
      projectKey: 'MOB',
    },
    projectId,
    dedupEntries: [],
    answer: null,
    answerOption: null,
    answeredAt: null,
    answeredByName: null,
    decisionPolicy: 'owner_only',
    canAnswer: true,
    createdAt: new Date().toISOString(),
  };
  const diff = `diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new ${'x'.repeat(200)}\ndiff --git a/b.ts b/b.ts\n--- a/b.ts\n+++ b/b.ts\n@@ -1 +1 @@\n-1\n+2\n`;
  let approveBody: unknown = null;
  await page.route('**/api/desk?*', async (route) => {
    const status = new URL(route.request().url()).searchParams.get('status');
    await route.fulfill({
      json: { items: status === 'open' ? [item] : [], counts: { open: 1, blocking: 1, urgent: 0 } },
    });
  });
  await page.route(`**/api/cards/${cardId}/diff*`, (route) =>
    route.fulfill({ json: { body: diff, truncated: false, sha } }),
  );
  await page.route(`**/api/cards/${cardId}/approval/approve`, async (route) => {
    approveBody = route.request().postDataJSON();
    await route.fulfill({ json: { ok: true } });
  });
  await page.goto('/desk');
  await page.getByRole('button', { name: 'Approve MOB-1?' }).tap();
  const sheet = page.getByTestId('desk-item-view');
  await sheet.getByTestId('approval-desk-diff-toggle').tap();
  await expect(sheet.getByTestId('diff-view')).toBeVisible();
  const toggles = sheet.getByTestId('diff-file-toggle');
  await expect(toggles).toHaveCount(2);
  await expect(toggles.first()).toHaveAttribute('aria-expanded', 'false');
  await toggles.first().tap();
  expect(await noHorizontalScroll(page)).toBe(true);
  await sheet.getByTestId('approval-desk-approve').tap();
  await expect.poll(() => approveBody).toMatchObject({ sha });
  await page.unroute('**/api/desk?*');
});

test('send a chat message from the desk chat screen', async () => {
  await page.goto('/desk');
  await page.getByRole('button', { name: 'Chat', exact: true }).tap();
  const drawer = page.getByRole('dialog', { name: 'Chat' });
  await drawer.getByLabel('Agent').selectOption({ label: 'Linus (reviewer)' });
  await drawer.getByRole('button', { name: 'Start chat' }).tap();
  await expect(drawer.getByTestId('chat-panel')).toBeVisible();
  const box = await drawer.getByRole('form', { name: 'Compose' }).boundingBox();
  const vp = page.viewportSize();
  expect(box && vp && box.y + box.height <= vp.height + 1).toBe(true);
  await drawer.getByLabel('Message', { exact: true }).fill('hello from the phone');
  await drawer.getByRole('button', { name: 'Send' }).tap();
  await expect(drawer.getByTestId('chat-message').last()).toContainText('hello from the phone', {
    timeout: 30_000,
  });
  await expect(drawer.getByTestId('chat-message').last()).toContainText('(turn 1)', { timeout: 30_000 });
  await page.screenshot({ path: shotPath('mobile-chat.png') });
});

test('create a card from the intake form (New card) on a phone', async () => {
  await page.goto('/cards/new?project=TOY');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  expect(await noHorizontalScroll(page)).toBe(true);
  await page.getByLabel(/^Title/).fill('Phone-made card');
  // the picker offers exactly the kinds the server takes; photos from the camera stay possible (image/jpeg, image/png)
  const accept = (await page.getByTestId('new-card-file-input').getAttribute('accept')) ?? '';
  expect(accept.split(',')).toEqual(expect.arrayContaining(['image/jpeg', 'image/png']));
  expect(accept).not.toMatch(/audio\/|video\//);
  await page.getByRole('button', { name: 'Save draft' }).tap();
  await expect
    .poll(async () => (await q<any>(`SELECT 1 FROM cards WHERE title='Phone-made card'`)).length)
    .toBe(1);
});

test('move a card with "Move to..." from the card detail actions sheet', async () => {
  const card = await createCard('Phone move', undefined, false);
  await page.goto(`/cards/${card.ref}`);
  expect(await noHorizontalScroll(page)).toBe(true);
  await page.getByTestId('card-actions').tap();
  await page.getByTestId('move-to').tap();
  const sheet = page.getByTestId('move-to-sheet');
  await expect(sheet).toBeVisible();
  const target = sheet.locator('ul button:not([disabled])').first();
  const targetId = await target.getAttribute('data-testid');
  await target.tap();
  await sheet.getByLabel('Reason').fill('moved from my phone');
  await sheet.getByRole('button', { name: 'Move card' }).tap();
  await expect(sheet).toHaveCount(0);
  const stage = targetId?.replace('move-to-', '');
  await expect
    .poll(async () => (await q<any>('SELECT stage FROM cards WHERE ref=$1', [card.ref]))[0]?.stage)
    .toBe(stage);
});

const PAGES = [
  '/',
  '/desk',
  '/projects',
  '/p/TOY/board',
  '/p/TOY/archive',
  '/cards/new?project=TOY',
  '/agents',
  '/metrics',
  '/org',
  '/org-chart',
  '/org/ceo',
  '/costs',
  '/settings/computers',
  '/integrations',
  '/settings',
  '/settings/computers',
  '/settings/account',
  '/settings/vaults',
  '/settings/org',
  '/automations',
  '/interests',
  '/ledger',
  '/intake',
  '/help',
  '/help/glossary',
  '/help/contact',
];

test('smoke: every page fits a 390px screen without sideways scrolling', async () => {
  const projects = (await (await api.get('/api/projects')).json()).projects as Array<{ id: string }>;
  const list = [...PAGES, ...projects.slice(0, 2).map((p) => `/projects/${p.id}/settings`)];
  const board = (await (await api.get(`/api/board?projectId=${projectId}`)).json()) as {
    columns: Array<{ cards: Array<{ ref: string }> }>;
  };
  const first = board.columns.flatMap((c) => c.cards)[0];
  if (first) list.push(`/cards/${first.ref}`);
  const offenders: string[] = [];
  for (const path of list) {
    await page.goto(path);
    // Not `networkidle`: a page with a live-updates stream never goes idle and each wait would cost its 30 s timeout.
    await expect(page.getByRole('main').first()).toBeVisible();
    await page.waitForTimeout(500);
    if (!(await noHorizontalScroll(page))) {
      const w = await page.evaluate('document.documentElement.scrollWidth');
      offenders.push(`${path} (${w}px)`);
    }
  }
  expect(offenders, `pages wider than the screen: ${offenders.join(', ')}`).toEqual([]);
});
