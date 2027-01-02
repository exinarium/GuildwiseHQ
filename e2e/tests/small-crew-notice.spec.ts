import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { q, waitFor } from '../support/db.ts';
import { ADMIN, BASE_URL, paths, SMALLCREW } from '../support/env.ts';
import { addRepoRoot, pairRunner, startRunner } from '../support/runner.ts';

// A small crew (a builder and a reviewer, no architect): an investigation-only card needs an architect and nobody on the
// team can take it. The board tile and the card page say so with a Hire button that opens hiring for that role, the Desk
// holds exactly one item for the project (not one per card), and hiring the architect clears both.
test.describe.configure({ mode: 'serial' });

const HOME = paths.runnerHome('small-crew-notice');
const NOTICE = 'Waits for an architect: nobody on this team does that';
let api: APIRequestContext;
let page: Page;
let workstationId: string;
let projectId: string;
let refs: string[] = [];

test.beforeAll(async ({ browser }) => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  await inviteAndAccept(admin, SMALLCREW);
  api = await apiAs(SMALLCREW.email, SMALLCREW.password);
  page = await (await browser.newContext({ storageState: await api.storageState() })).newPage();
});

const openItems = () =>
  q<{ id: string }>(`SELECT id FROM desk_items WHERE subject_key = $1 AND status = 'open'`, [
    `unstaffed_step:${projectId}`,
  ]);

test('setup: a paired mock runner, project SMC with a builder and a reviewer, no architect', async () => {
  const code = (await (await api.post('/api/workstations/pairing-codes', { data: {} })).json())
    .code as string;
  pairRunner(BASE_URL, code, 'Crew Box', HOME);
  addRepoRoot(paths.repoRoot, HOME);
  startRunner({ AOM_MOCK_STEP_MS: '300' }, HOME);
  const ws = await waitFor(
    'runner connected',
    async () => (await (await api.get('/api/workstations')).json()).workstations as any[],
    (w) => w[0]?.connected === true,
    30_000,
  );
  workstationId = ws[0].id;
  const proj = await api.post('/api/projects', { data: { key: 'SMC', name: 'Small crew project' } });
  expect(proj.status(), await proj.text()).toBe(201);
  projectId = (await proj.json()).project.id;
  const add = await api.post(`/api/projects/${projectId}/repos`, {
    data: { name: 'toy', remoteUrl: paths.origin, workingBranch: 'main' },
  });
  expect(add.status()).toBe(201);
  const repoId = (await add.json()).repos[0].id as string;
  await waitFor(
    'the workstation holds the toy repo',
    async () => (await (await api.get('/api/workstations')).json()).workstations[0].repos.length,
    (n) => n === 1,
    30_000,
  );
  const devops = (await (await api.get('/api/agents')).json()).agents.find((a: any) => a.isDevops);
  expect(
    (await api.patch(`/api/agents/${devops.id}`, { data: { runtime: 'mock', model: 'mock' } })).status(),
  ).toBe(200);
  for (const [name, roleKey, seniority] of [
    ['Bo', 'builder', 'junior'],
    ['Rae', 'reviewer', 'senior'],
  ] as const) {
    const hire = await api.post('/api/agents', {
      data: { name, roleKey, seniority, workstationId, projectId, runtime: 'mock' },
    });
    expect(hire.status(), await hire.text()).toBe(201);
  }
  // Three investigation-only cards: each needs an architect, nobody here is one.
  for (const n of [1, 2, 3]) {
    const res = await api.post('/api/cards', {
      data: {
        projectId,
        title: `Compare options ${n}`,
        cardType: 'feature',
        repoId,
        completionAction: 'merge',
        investigationOnly: true,
        fields: { context: 'why', requirements: 'what' },
        specify: true,
      },
    });
    expect(res.status(), await res.text()).toBe(201);
    refs.push((await res.json()).card.ref as string);
  }
  expect(refs).toHaveLength(3);
});

test('the board tile and the card page say nobody does it, Hire opens hiring for an architect', async () => {
  await page.goto('/p/SMC/board');
  for (const ref of refs) {
    await expect(page.getByTestId(`card-tile-${ref}`)).toBeVisible();
    // the notice sits under the tile, in the same list entry
    const entry = page.getByRole('listitem').filter({ has: page.getByTestId(`card-tile-${ref}`) });
    await expect(entry.getByTestId('workability-warning')).toContainText(NOTICE);
    await expect(entry.getByTestId('workability-hire')).toHaveText('Hire');
  }
  await page.goto(`/cards/${refs[0]}`);
  await expect(page.getByTestId('workability-warning')).toContainText(NOTICE);
  await page.getByTestId('workability-hire').click();
  await expect(page).toHaveURL(/\/agents\?hire=architect/);
  const form = page.getByRole('form', { name: 'Hire agent' });
  await expect(form.getByLabel('Role')).toHaveValue('architect');
});

test('Ada raises one Desk item for the project, not one per card', async () => {
  await waitFor('one open Desk item for the project', openItems, (r) => r.length >= 1, 60_000);
  // Let a few dispatcher passes go by: the item stays one.
  await new Promise((r) => setTimeout(r, 25_000));
  expect(await openItems()).toHaveLength(1);
  const all = await q<{ n: number }>(
    `SELECT count(*)::int AS n FROM desk_items WHERE subject_key LIKE 'unstaffed_step:%' AND project_id = $1`,
    [projectId],
  );
  expect(all[0]?.n).toBe(1);
});

test('hiring the architect clears the notice on the open board and closes the Desk item', async () => {
  await page.goto('/p/SMC/board');
  await expect(page.getByTestId('workability-warning').first()).toBeVisible();
  const hire = await api.post('/api/agents', {
    data: {
      name: 'Aria',
      roleKey: 'architect',
      seniority: 'senior',
      workstationId,
      projectId,
      runtime: 'mock',
    },
  });
  expect(hire.status(), await hire.text()).toBe(201);
  await expect(page.getByText(NOTICE)).toHaveCount(0);
  await waitFor('the Desk item closed', openItems, (r) => r.length === 0, 60_000);
});
