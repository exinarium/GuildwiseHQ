import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { type APIRequestContext, type Browser, expect, type Page, request, test } from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { pool, q, waitFor } from '../support/db.ts';
import { ADMIN, BASE_URL, DATABASE_URL, E2E_DIR, paths, ROOT, runEmail } from '../support/env.ts';
import { killRunner, pairRunner, startRunner } from '../support/runner.ts';

// Read a submitted form at a journey approval: a visitor who is not signed in fills in a public form with a PDF, the
// submission starts a journey, and the approver sees the answers and the PDF in the page next to Approve and Reject.
// Also: a member who is not the approver gets the same 404 as a missing file, the opening is in the history, and the
// computer being off gives a plain message while the decision still works. Standalone: its own owner, project, runner
// and storage connection.
test.describe.configure({ mode: 'serial' });

const RUN = randomUUID().slice(0, 8);
const OWNER = { email: runEmail(`fsv${RUN}`), name: `E2E View ${RUN}`, password: 'view-password-12345' };
const MEM = { email: runEmail(`fsvm${RUN}`), name: 'E2E View Member', password: 'fsvmem-password-12345' };
const HOME = paths.runnerHome('form-submission-view');
const COMPUTER = 'View Box';
const FOLDER = join(E2E_DIR, 'form-submission-view-local');
const MARKER = `KIWI-${RUN}`;

let api: APIRequestContext;
let page: Page;
let projectId = '';
let workstationId = '';
let storageId = '';
let publicId = '';
let journeyId = '';
let instanceId = '';
let waitId = '';

const solvePow = (session: string, bits: number): string => {
  for (let n = 0; ; n++) {
    const h = createHash('sha256').update(`${session}:${n}`).digest();
    let left = bits;
    let ok = true;
    for (const byte of h) {
      if (left <= 0) break;
      if (left >= 8) {
        if (byte !== 0) ok = false;
        left -= 8;
      } else {
        if (byte >> (8 - left) !== 0) ok = false;
        left = 0;
      }
      if (!ok) break;
    }
    if (ok) return String(n);
  }
};

/** A small valid one-page PDF with a line of text, built with correct offsets. */
function tinyPdf(text: string): Buffer {
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    (() => {
      const s = `BT /F1 18 Tf 20 100 Td (${text}) Tj ET`;
      return `<< /Length ${s.length} >>\nstream\n${s}\nendstream`;
    })(),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offs: number[] = [];
  objs.forEach((o, i) => {
    offs.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const x = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const o of offs) out += `${String(o).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${x}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

const newPage = async (browser: Browser, who = api) =>
  (
    await browser.newContext({
      storageState: await who.storageState(),
      viewport: { width: 1280, height: 900 },
    })
  ).newPage();

test.beforeAll(async ({ browser }) => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  await inviteAndAccept(admin, OWNER);
  execFileSync('pnpm', ['--filter', '@aom/server', 'exec', 'tsx', `${ROOT}/e2e/support/provision-ceo.ts`], {
    cwd: ROOT,
    env: { ...process.env, DATABASE_URL, AOM_NO_LEAN_TEAM: 'true' },
    stdio: 'pipe',
  });
  api = await apiAs(OWNER.email, OWNER.password);
  const proj = await api.post('/api/projects', { data: { key: 'FSV', name: 'View people ops' } });
  expect(proj.status(), await proj.text()).toBe(201);
  projectId = (await proj.json()).project.id;

  const code = (await (await api.post('/api/workstations/pairing-codes', { data: {} })).json())
    .code as string;
  pairRunner(BASE_URL, code, COMPUTER, HOME);
  startRunner({}, HOME);
  const ws = await waitFor(
    'runner connected',
    async () => (await (await api.get('/api/workstations')).json()).workstations as any[],
    (w) => w[0]?.connected === true,
    30_000,
  );
  workstationId = ws[0].id;

  mkdirSync(FOLDER, { recursive: true });
  page = await newPage(browser);
  await page.route('**/api/workstations/*/integrations', async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    if (typeof body?.serverTime === 'string') body.serverTime = new Date().toISOString();
    await route.fulfill({ response: res, json: body });
  });
  await page.goto('/settings/org?tab=storage');
  await page.getByTestId('storage-new').click();
  const add = page.getByTestId('storage-add-dialog');
  await add.getByLabel('Type').selectOption('local');
  await add.getByLabel('Display name').fill('Office folder');
  await expect(add.getByLabel('Computer')).toHaveValue(workstationId);
  await page.getByTestId('storage-add-next').click();
  const dialog = page.getByTestId('storage-connect-dialog');
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Folder on the computer').fill(FOLDER);
  await page.getByTestId('storage-seal-connect').click();
  await expect(dialog).toBeHidden({ timeout: 30_000 });
  const conns = (await (await api.get('/api/org/storage/connections')).json()).connections as Array<{
    id: string;
    label: string;
  }>;
  storageId = conns.find((c) => c.label === 'Office folder')?.id as string;
  expect(storageId).toBeTruthy();

  // the form (a name and a PDF), the journey (form, then an approval by the project owner) and the link between them
  const def = {
    schemaVersion: 1,
    settings: {
      title: 'Application form',
      description: '',
      logo: null,
      answersDestination: { connectionId: storageId, folder: 'Forms/{form}', name: '{date}-{submission}' },
      confirmationText: 'Thanks.',
    },
    fields: [
      { type: 'short_text', id: 'full_name', label: 'Full name', required: true },
      {
        type: 'file',
        id: 'cv',
        label: 'Document',
        required: true,
        allowedTypes: ['.pdf'],
        maxSizeBytes: 5 * 1024 * 1024,
        destination: {
          connectionId: storageId,
          folder: 'Forms/{form}/{submission}',
          name: '{field}-{original}',
        },
      },
    ],
  };
  const made = await api.post('/api/forms', { data: { definition: def } });
  expect(made.status(), await made.text()).toBe(201);
  const formId = (await made.json()).id as string;
  const pub = await api.post(`/api/forms/${formId}/publish`);
  expect(pub.ok(), await pub.text()).toBeTruthy();
  publicId = (await pub.json()).publicId as string;
  const j = await api.post('/api/journeys', {
    data: {
      projectId,
      definition: {
        name: 'Intake',
        recordType: 'client',
        firstStepId: 'apply',
        steps: [
          {
            kind: 'wait',
            id: 'apply',
            label: 'apply',
            waitFor: { kind: 'form', formId, purpose: 'answers', send: { via: 'desk' } },
            duration: { amount: 2, unit: 'days' },
            onTimeout: { action: 'escalate' },
          },
          {
            kind: 'gate',
            id: 'g',
            label: 'Decide',
            approver: { kind: 'project_owner' },
            question: 'Go ahead?',
          },
          { kind: 'wait', id: 'yes', label: 'yes' },
        ],
        handoffs: [
          { id: 'h1', from: 'apply', on: 'done', to: 'g' },
          { id: 'h2', from: 'g', on: 'approved', to: 'yes' },
          { id: 'h3', from: 'g', on: 'rejected', to: 'end' },
        ],
      },
    },
  });
  expect(j.status(), await j.text()).toBe(201);
  journeyId = (await j.json()).id as string;
  const t = await api.put(`/api/forms/${formId}/start-target`, { data: { kind: 'journey', journeyId } });
  expect(t.status(), await t.text()).toBe(200);

  await inviteAndAccept(api, MEM);
});

test.afterAll(async () => {
  killRunner('SIGTERM', HOME);
  await page?.context().close();
  await pool.end();
});

test('a visitor sends the form with a PDF; the approver sees the answers and the PDF next to the decision', async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const v = await ctx.newPage();
  await v.goto(`/f/${publicId}`);
  await expect(v.getByTestId('form-submit')).toBeVisible();
  await v.getByLabel('Full name').fill(MARKER);
  await v.locator('input[type="file"]').setInputFiles({
    name: 'candidate.pdf',
    mimeType: 'application/pdf',
    buffer: tinyPdf('Hello from the candidate'),
  });
  await v.getByTestId('form-submit').click();
  await v.getByTestId('form-confirmation').waitFor({ timeout: 60_000 });
  await ctx.close();

  const runs = await waitFor(
    'the run at the approval',
    () => q('SELECT id, current_step_id FROM journey_instances WHERE journey_id=$1', [journeyId]),
    (r: any[]) => r.length > 0 && r[0].current_step_id === 'g',
    30_000,
  );
  instanceId = (runs as any[])[0].id;
  waitId = (
    (await waitFor(
      'the approval wait',
      () => q(`SELECT id FROM journey_waits WHERE instance_id=$1 AND kind='gate'`, [instanceId]),
      (r: any[]) => r.length > 0,
      30_000,
    )) as any[]
  )[0].id;

  await page.goto(`/journeys/instances/${instanceId}`);
  const panel = page.getByTestId('submission-panel');
  await expect(panel).toBeVisible({ timeout: 30_000 });
  await expect(panel.getByTestId('submission-answers')).toContainText('Full name');
  await expect(panel.getByTestId('submission-answers')).toContainText(MARKER);
  await expect(panel.getByTestId('submission-file')).toContainText('application/pdf');
  await expect(panel.getByTestId('submission-file')).toContainText(/not checked for viruses/i);
  // the decision is on the same screen
  const waits = page.getByTestId('instance-waits');
  await expect(waits.getByRole('button', { name: 'Approve' })).toBeEnabled();
  await expect(waits.getByRole('button', { name: 'Reject' })).toBeVisible();

  // the PDF is drawn in the page
  await panel.getByTestId('submission-file-view').click();
  await expect(panel.getByTestId('pdf-view').locator('canvas').first()).toBeVisible({ timeout: 30_000 });
  await expect(panel.getByTestId('pdf-failed')).toHaveCount(0);

  // the file route's own headers
  const fileId = ((await (await api.get(`/api/journey-gates/${waitId}/submission`)).json()).files as any[])[0]
    .fileId as string;
  const file = await api.get(`/api/journey-gates/${waitId}/submission/files/${fileId}?mode=download`);
  expect(file.status()).toBe(200);
  expect(file.headers()['x-content-type-options']).toBe('nosniff');
  expect(file.headers()['content-security-policy']).toContain('sandbox');

  // the openings are in the history: ids only, no answer text
  const rows = (await q('SELECT * FROM form_submission_openings WHERE instance_id=$1', [
    instanceId,
  ])) as any[];
  expect(rows.some((r) => r.outcome === 'ok')).toBe(true);
  expect(JSON.stringify(rows)).not.toContain(MARKER);
  expect(JSON.stringify(rows)).not.toContain('candidate.pdf');
});

test('a member who is not the approver gets the same 404 for the submission and for a file, and no panel', async ({
  browser,
}) => {
  const mem = await apiAs(MEM.email, MEM.password);
  const missing = await mem.get(`/api/journey-gates/${randomUUID()}/submission`);
  const list = await mem.get(`/api/journey-gates/${waitId}/submission`);
  expect(missing.status()).toBe(404);
  expect(list.status()).toBe(404);
  expect(await list.text()).toBe(await missing.text());
  const file = await mem.get(`/api/journey-gates/${waitId}/submission/files/${'a'.repeat(32)}?mode=view`);
  expect(file.status()).toBe(404);
  const anon = await request.newContext({ baseURL: BASE_URL });
  const anonReal = await anon.get(`/api/journey-gates/${waitId}/submission`);
  const anonMissing = await anon.get(`/api/journey-gates/${randomUUID()}/submission`);
  expect(anonReal.status()).toBe(401);
  expect(anonMissing.status()).toBe(401);
  expect(await anonReal.text()).toBe(await anonMissing.text());
  await anon.dispose();

  const p = await newPage(browser, mem);
  await p.goto(`/journeys/instances/${instanceId}`);
  await expect(p.getByTestId('submission-panel')).toHaveCount(0);
  await p.context().close();
});

test('with the computer off the page says so and the decision still works', async () => {
  test.setTimeout(120_000);
  killRunner('SIGTERM', HOME);
  await waitFor(
    'runner disconnected',
    async () =>
      ((await (await api.get('/api/workstations')).json()).workstations as any[]).find(
        (w) => w.id === workstationId,
      )?.connected,
    (c) => c === false,
    30_000,
  );
  await page.goto(`/journeys/instances/${instanceId}`);
  await expect(page.getByTestId('submission-offline')).toContainText(/off/i, { timeout: 30_000 });
  await page.getByTestId('instance-waits').getByRole('button', { name: 'Approve' }).click();
  await waitFor(
    'the run to move on',
    () => q('SELECT current_step_id FROM journey_instances WHERE id=$1', [instanceId]),
    (r: any[]) => r[0]?.current_step_id === 'yes',
    30_000,
  );
});
