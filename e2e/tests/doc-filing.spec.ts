import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { q, waitFor } from '../support/db.ts';
import { ADMIN, BASE_URL, DOCFILER, paths } from '../support/env.ts';
import { addRepoRoot, pairRunner, startRunner } from '../support/runner.ts';

/** Files of the runner's home (its project vault folder lives there) whose path ends with `suffix`. */
const inVault = (suffix: string): string[] =>
  execFileSync(
    'find',
    [HOME, '-path', '*/.git', '-prune', '-o', '-type', 'f', '-path', `*${suffix}`, '-print'],
    {
      encoding: 'utf8',
    },
  )
    .split('\n')
    .filter(Boolean);

// Shifts file documents (`aom doc file`): a build shift files Markdown and a design shift an HTML file; neither is refused by
// the stage. They wait in Documents as "Awaiting approval", are not in the vault until the owner approves, and a rejected one
// writes nothing. The mock agent does the filing (action doc_file).
test.describe.configure({ mode: 'serial' });

const HOME = paths.runnerHome('docfiler');
let page: Page;
let api: APIRequestContext;
let projectId: string;
let repoId: string;

const SPEC = {
  context: 'The toy project needs a feature.',
  requirements: 'Add the thing.',
  acceptanceCriteria: ['It works'],
  affectedAreas: 'index.js',
  constraints: 'None',
  testPlan: 'Run the tests',
};

interface DocRow {
  id: string;
  title: string;
  status: string;
  approval: string | null;
  card_ref: string | null;
  filed_by_agent_name: string | null;
  tags: string[] | null;
  approval_reason: string | null;
}
const docByTitle = async (title: string) =>
  (await q<DocRow>('SELECT * FROM documents WHERE title=$1', [title]))[0];
const waitDoc = async (title: string) =>
  (await waitFor(
    `document ${title}`,
    () => docByTitle(title),
    (d) => !!d,
    180_000,
  )) as DocRow;

async function createCard(title: string, mock: Record<string, string[]>): Promise<string> {
  const res = await api.post('/api/cards', {
    data: { projectId, title, cardType: 'feature', repoId, fields: { ...SPEC, mock }, specify: true },
  });
  expect(res.status(), await res.text()).toBe(201);
  return (await res.json()).card.ref as string;
}

test.beforeAll(async ({ browser }) => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  await inviteAndAccept(admin, DOCFILER);
  api = await apiAs(DOCFILER.email, DOCFILER.password);
  page = await (await browser.newContext({ storageState: await api.storageState() })).newPage();
});

test('setup: a paired mock runner, project DOC and the team', async () => {
  const code = (await (await api.post('/api/workstations/pairing-codes', { data: {} })).json())
    .code as string;
  pairRunner(BASE_URL, code, 'Doc Box', HOME);
  addRepoRoot(paths.repoRoot, HOME);
  startRunner({ AOM_MOCK_STEP_MS: '200' }, HOME);
  const ws = await waitFor(
    'runner connected',
    async () => (await (await api.get('/api/workstations')).json()).workstations as any[],
    (w) => w[0]?.connected === true,
    30_000,
  );
  const workstationId = ws[0].id as string;
  const proj = await api.post('/api/projects', { data: { key: 'DOC', name: 'Doc project' } });
  expect(proj.status(), await proj.text()).toBe(201);
  projectId = (await proj.json()).project.id;
  expect(
    (
      await api.put(`/api/projects/${projectId}/integration-tests`, { data: { settings: { mode: 'local' } } })
    ).status(),
  ).toBe(200);
  expect((await api.put(`/api/projects/${projectId}/manual-qa`, { data: { enabled: false } })).status()).toBe(
    200,
  );
  const add = await api.post(`/api/projects/${projectId}/repos`, {
    data: { name: 'toy', remoteUrl: paths.origin, workingBranch: 'main' },
  });
  expect(add.status()).toBe(201);
  repoId = (await add.json()).repos[0].id;
  await waitFor(
    'the workstation holds the toy repo',
    async () => (await (await api.get('/api/workstations')).json()).workstations[0].repos.length,
    (n) => n === 1,
    30_000,
  );
  for (const [name, roleKey, seniority] of [
    ['Bo', 'builder', 'junior'],
    ['Rae', 'reviewer', 'senior'],
    ['Tess', 'tester', 'junior'],
    ['Ben', 'ba', 'senior'],
    ['Aria', 'architect', 'senior'],
  ] as const) {
    const hire = await api.post('/api/agents', {
      data: { name, roleKey, seniority, workstationId, projectId, runtime: 'mock' },
    });
    expect(hire.status(), `${name}: ${await hire.text()}`).toBe(201);
  }
  await page.goto(`/projects/${projectId}/settings#architect`);
  await page.getByTestId('design-step-toggle').check();
  await page.getByTestId('architect-save').click();
  await waitFor(
    'design step saved',
    async () =>
      (await q<{ design_step: boolean }>('SELECT design_step FROM projects WHERE key=$1', ['DOC']))[0],
    (p) => p?.design_step === true,
    15_000,
  );
});

test('a build shift files Markdown and a design shift files HTML: both wait for approval, neither is in the vault', async () => {
  const ref = await createCard('File two documents', { investigate: ['doc_file'], build: ['doc_file'] });
  const md = await waitDoc(`${ref} build notes`);
  const html = await waitDoc(`${ref} investigate notes`);
  for (const d of [md, html]) {
    expect(d.approval).toBe('awaiting');
    expect(d.status).toBe('in_review');
    expect(d.card_ref).toBe(ref);
    expect(d.filed_by_agent_name).toBeTruthy();
    expect(d.tags).toContain('mock');
  }
  // nothing reaches the vault before approval
  await new Promise((r) => setTimeout(r, 5_000));
  expect(inVault('/projects/doc/docs/*')).toEqual([]);

  await page.goto('/documents');
  await expect(page.getByTestId('document-approval-badge').first()).toHaveText('Awaiting approval');
  await page.getByTestId('documents-filter-awaiting').click();
  await expect(page.getByTestId('document-row')).toHaveCount(2);
  await page.screenshot({ path: `${paths.vaults}/doc-filing-awaiting.png` });

  // the card thread links the document
  const thread = await q<{ n: string }>(
    `SELECT count(*)::text AS n FROM events WHERE payload::text ILIKE $1`,
    [`%${md.id}%`],
  );
  expect(Number(thread[0]?.n)).toBeGreaterThan(0);
});

test('the owner approves the Markdown document: provenance shows and the file reaches projects/doc/docs/', async () => {
  const md = (await q<DocRow>(`SELECT * FROM documents WHERE title LIKE '%build notes'`))[0] as DocRow;
  await page.goto('/documents');
  await page.getByTestId('document-row').filter({ hasText: 'build notes' }).first().click();
  await expect(page.getByTestId('document-provenance')).toContainText(md.card_ref as string);
  await page.getByTestId('document-approve').click();
  await waitFor(
    'approved',
    async () => (await q<DocRow>('SELECT * FROM documents WHERE id=$1', [md.id]))[0],
    (d) => d?.approval === 'approved',
    30_000,
  );
  await expect(page.getByTestId('document-provenance')).toContainText(/Approved by/);
  await page.screenshot({ path: `${paths.vaults}/doc-filing-approved.png` });
  const ref = (md.card_ref as string).toLowerCase();
  const found = await waitFor(
    'the document file in the vault folder',
    async () => inVault(`/docs/${ref}-build-notes.md`),
    (f) => f.length === 1,
    60_000,
  );
  expect(readFileSync(found[0] as string, 'utf8')).toContain('Filed from the build shift');
  expect(found[0]).toContain('/projects/doc/docs/');
});

test('the owner rejects the HTML document with a reason: nothing is written and the reason stays visible', async () => {
  const html = (
    await q<DocRow>(`SELECT * FROM documents WHERE title LIKE '%investigate notes'`)
  )[0] as DocRow;
  await page.goto('/documents');
  await page.getByTestId('document-row').filter({ hasText: 'investigate notes' }).first().click();
  await page.getByTestId('document-reject').click();
  await page.getByTestId('document-reject-reason').fill('Not needed in the vault');
  await page.getByRole('dialog').getByRole('button', { name: 'Reject' }).click();
  await waitFor(
    'rejected',
    async () => (await q<DocRow>('SELECT * FROM documents WHERE id=$1', [html.id]))[0],
    (d) => d?.approval === 'rejected',
    30_000,
  );
  await expect(page.getByText('Not needed in the vault').first()).toBeVisible();
  await new Promise((r) => setTimeout(r, 5_000));
  const ref = (html.card_ref as string).toLowerCase();
  expect(inVault(`/docs/files/${ref}-investigate-notes.html`)).toEqual([]);
  expect(inVault(`/docs/${ref}-investigate-notes.md`)).toEqual([]);
});
