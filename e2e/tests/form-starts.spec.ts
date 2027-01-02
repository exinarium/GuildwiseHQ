import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { type APIRequestContext, type Browser, expect, type Page, request, test } from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { pool, q, waitFor } from '../support/db.ts';
import { ADMIN, BASE_URL, DATABASE_URL, E2E_DIR, paths, ROOT, runEmail } from '../support/env.ts';
import { deleteMailFor, waitForMail } from '../support/mail.ts';
import { killRunner, pairRunner, startRunner } from '../support/runner.ts';

// "When someone fills in this form": a public submission starts one journey run or one workflow card. The leave example is
// described, made live and filled in by a visitor who is not signed in (one run, waiting at the first approval, no Desk
// task to send a link). Also: the same submission sent twice, a submission that arrives late through the secure link
// after the computer was offline, a personal link that starts nothing, the hourly limit, a setter who is no longer
// allowed, the workflow choice that makes one card, who may set the link, and what the journey page, the form page and
// the run show. Standalone: its own owner, organization, project, runner and storage connection.
test.describe.configure({ mode: 'serial' });

const RUN = randomUUID().slice(0, 8);
const OWNER = {
  email: runEmail(`fstarts${RUN}`),
  name: `E2E Starter ${RUN}`,
  password: 'starter-password-12345',
};
const MEM = { email: runEmail(`fsmem${RUN}`), name: 'E2E Starts Member', password: 'fsmem-password-12345' };
const HOME = paths.runnerHome('form-starts');
const COMPUTER = 'Starts Box';
const FOLDER = join(E2E_DIR, 'form-starts-local');
const MARKER = `ZEBRA-${RUN}`;
const LEAVE =
  'Staff ask for leave in a form. Their manager approves. If it is longer than 5 days, HR must also approve. Then update the team calendar and tell the team.';

let api: APIRequestContext;
let page: Page;
let orgId = '';
let projectId = '';
let cardProjectId = '';
let workstationId = '';
let storageId = '';
let leaveLive: { formId: string; journeyId: string; publicUrl: string | null };

const publicIdOf = (url: string) => new URL(url).pathname.split('/').pop() as string;
const newPage = async (browser: Browser, who = api) =>
  (
    await browser.newContext({
      storageState: await who.storageState(),
      viewport: { width: 1280, height: 900 },
    })
  ).newPage();
const runnerConnected = async () =>
  ((await (await api.get('/api/workstations')).json()).workstations as any[]).find(
    (w) => w.id === workstationId,
  )?.connected as boolean;

const instancesOf = async (journeyId: string) =>
  (await q('SELECT * FROM journey_instances WHERE journey_id=$1', [journeyId])) as any[];
const startsOf = async (formId: string) =>
  (await q('SELECT * FROM form_starts WHERE form_id=$1 ORDER BY created_at', [formId])) as any[];
/** The start runs right after the submission is stored; wait until the row left `pending`. */
const settled = (sid: string) =>
  waitFor(
    `form start ${sid}`,
    async () => (await q('SELECT status FROM form_starts WHERE submission_id=$1', [sid]))[0] as any,
    (r) => !!r && r.status !== 'pending',
    20_000,
  );
const openNotices = async (formId: string, cause: string) =>
  (await q(`SELECT * FROM desk_items WHERE subject_key=$1 AND status='open'`, [
    `form-start:${formId}:${cause}`,
  ])) as any[];
/** The notice of a held start is raised just after the hold is committed: wait for it, then count. */
const expectOneNotice = (formId: string, cause: string) =>
  expect.poll(async () => (await openNotices(formId, cause)).length, { timeout: 15_000 }).toBe(1);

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

/** Waits as long as the server's retry-after header says (2 s when it has none) before a call is tried again after a 429. */
async function waitRetryAfter(res: { headers(): Record<string, string> }) {
  const secs = Number(res.headers()['retry-after']);
  await new Promise((x) => setTimeout(x, (Number.isFinite(secs) && secs > 0 ? secs : 2) * 1000));
}

/** What a visitor's browser sends for a form with no files: load, start, complete. The wait is the page's minimum fill time. */
async function visitorLoad(pub: APIRequestContext, publicId: string, link?: string) {
  const get = () =>
    pub.get(`/api/public/forms/${publicId}`, link ? { headers: { 'x-form-link': link } } : {});
  let r = await get();
  for (let i = 0; i < 10 && r.status() === 429; i++) {
    await waitRetryAfter(r);
    r = await get();
  }
  expect(r.status(), await r.text()).toBe(200);
  return (await r.json()) as { session: string; powBits?: number; minFillMs?: number };
}
async function visitorSend(
  pub: APIRequestContext,
  publicId: string,
  dto: { session: string; powBits?: number },
  answers: Record<string, unknown>,
  link?: string,
) {
  const nonce = solvePow(dto.session, Number(dto.powBits ?? 0));
  let start = await pub.post(`/api/public/forms/${publicId}/submissions`, {
    headers: { origin: BASE_URL },
    data: { session: dto.session, nonce, website: '', answers, files: [], ...(link ? { link } : {}) },
  });
  for (let i = 0; i < 5 && start.status() === 429; i++) {
    await waitRetryAfter(start);
    start = await pub.post(`/api/public/forms/${publicId}/submissions`, {
      headers: { origin: BASE_URL },
      data: { session: dto.session, nonce, website: '', answers, files: [], ...(link ? { link } : {}) },
    });
  }
  expect(start.status(), await start.text()).toBe(201);
  const { submissionId: sid, uploadToken: token } = (await start.json()) as {
    submissionId: string;
    uploadToken: string;
  };
  const complete = () =>
    pub.post(`/api/public/forms/${publicId}/submissions/${sid}/complete`, {
      headers: { origin: BASE_URL, 'x-upload-token': token },
      data: { answers },
    });
  let done = await complete();
  for (let i = 0; i < 10 && done.status() === 429; i++) {
    await waitRetryAfter(done);
    done = await complete();
  }
  expect(done.status(), await done.text()).toBe(200);
  return { sid, token, complete };
}
const LEAVE_ANSWERS = { leave_type: 'Annual', start_date: '2027-02-01', days: 3, reason: MARKER };

const newForm = async (title: string, fieldId = 'who'): Promise<{ formId: string; publicId: string }> => {
  const def = {
    schemaVersion: 1,
    settings: {
      title,
      description: '',
      logo: null,
      answersDestination: { connectionId: storageId, folder: 'Forms/{form}', name: '{date}-{submission}' },
      confirmationText: 'Thanks.',
    },
    fields: [{ type: 'short_text', id: fieldId, label: 'Name', required: true }],
  };
  const made = await api.post('/api/forms', { data: { definition: def } });
  expect(made.status(), await made.text()).toBe(201);
  const formId = (await made.json()).id as string;
  const pub = await api.post(`/api/forms/${formId}/publish`);
  expect(pub.ok(), await pub.text()).toBeTruthy();
  return { formId, publicId: (await pub.json()).publicId as string };
};
const manualJourney = async (name: string, project = projectId, who = api) => {
  const r = await who.post('/api/journeys', {
    data: {
      projectId: project,
      definition: {
        name,
        recordType: 'client',
        firstStepId: 'a',
        steps: [{ kind: 'wait', id: 'a', label: 'Look at it' }],
        handoffs: [],
      },
    },
  });
  expect(r.status(), await r.text()).toBe(201);
  return (await r.json()).id as string;
};
const setTarget = (formId: string, body: unknown, who = api) =>
  who.put(`/api/forms/${formId}/start-target`, { data: body });
/** A fresh anonymous visitor (no cookies). */
const visitor = () => request.newContext({ baseURL: BASE_URL });
const fill = async (
  pub: APIRequestContext,
  publicId: string,
  answers: Record<string, unknown> = { who: 'Pat' },
) => {
  const dto = await visitorLoad(pub, publicId);
  await new Promise((r) => setTimeout(r, Number(dto.minFillMs ?? 3000) + 300));
  return visitorSend(pub, publicId, dto, answers);
};

test.beforeAll(async ({ browser }) => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  await inviteAndAccept(admin, OWNER);
  execFileSync('pnpm', ['--filter', '@aom/server', 'exec', 'tsx', `${ROOT}/e2e/support/provision-ceo.ts`], {
    cwd: ROOT,
    env: { ...process.env, DATABASE_URL, AOM_NO_LEAN_TEAM: 'true' },
    stdio: 'pipe',
  });
  api = await apiAs(OWNER.email, OWNER.password);
  orgId = (await (await api.get('/api/org')).json()).id as string;
  const proj = await api.post('/api/projects', { data: { key: 'FST', name: 'Starts people ops' } });
  expect(proj.status(), await proj.text()).toBe(201);
  projectId = (await proj.json()).project.id;
  const cards = await api.post('/api/projects', { data: { key: 'FSC', name: 'Starts requests' } });
  expect(cards.status(), await cards.text()).toBe(201);
  cardProjectId = (await cards.json()).project.id;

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
  await waitFor(
    'the computer announced app drafting',
    () =>
      q<{ capabilities: string[] }>(
        'SELECT capabilities FROM workstation_capabilities WHERE workstation_id=$1',
        [workstationId],
      ),
    (r) => r.some((x) => x.capabilities.some((c) => c.startsWith('app'))),
    30_000,
  );
  const agents = (await (await api.get('/api/agents')).json()).agents as any[];
  const ada = agents.find((a) => a.roleKey === 'ceo' || a.isCeo || a.role === 'ceo');
  expect(ada, 'the organization has its CEO').toBeTruthy();
  const res = await api.patch(`/api/agents/${ada.id}`, { data: { runtime: 'mock', model: 'mock' } });
  expect(res.ok(), await res.text()).toBeTruthy();
  // where the answers are kept: a folder on the owner's computer (sealed through the settings dialog, as a person does)
  mkdirSync(FOLDER, { recursive: true });
  page = await newPage(browser);
  // seal with the real time (global setup may pin the server's test clock ahead; the runner checks the real clock)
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
});

test.afterAll(async () => {
  killRunner('SIGTERM', HOME);
  await page?.context().close();
  await pool.end();
});

test('the leave example: described, made live, and a visitor who is not signed in starts one run that waits at the first approval', async ({
  browser,
}) => {
  test.setTimeout(240_000);
  await page.goto('/apps/describe');
  await page.getByTestId('idea').fill(LEAVE);
  await page.getByTestId('draft-the-app').click();
  await expect(page).toHaveURL(/\/apps\/describe\/[0-9a-f-]{36}$/);
  const draftId = new URL(page.url()).pathname.split('/').pop() as string;
  await expect(page.getByTestId('app-draft-page')).toHaveAttribute('data-state', 'ready', {
    timeout: 60_000,
  });
  for (let i = 0; i < 6; i++) {
    const d = await (await api.get(`/api/app-drafts/${draftId}`)).json();
    const next = d.open[0] as { key: string; kind: string } | undefined;
    if (!next) break;
    const box = page.getByTestId(`question-${next.key}`).getByRole('combobox');
    if (next.kind === 'approver') await box.selectOption('owner');
    else if (next.kind === 'storage') await box.selectOption(storageId);
    else await box.selectOption({ index: 1 });
    await expect(page.getByTestId(`question-${next.key}`)).toHaveCount(0);
  }
  await expect(page.getByTestId('make-live-note')).toContainText(/starts the journey/i);
  await page.getByTestId('make-live').click();
  await expect(page.getByTestId('state-live')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('state-live')).toContainText(/filled-in form starts one run of the journey/i);
  const d = await (await api.get(`/api/app-drafts/${draftId}`)).json();
  leaveLive = d.live;
  expect(leaveLive.publicUrl).toBeTruthy();

  // the link was set by Make it live itself
  const target = await (await api.get(`/api/forms/${leaveLive.formId}/start-target`)).json();
  expect(target.target).toMatchObject({ kind: 'journey', journeyId: leaveLive.journeyId });

  // a public visitor, no sign-in, fills the form in the browser
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const v = await ctx.newPage();
  const seen: string[] = [];
  v.on('response', async (r) => {
    if (r.url().includes('/api/public/'))
      seen.push(
        `${r.request().method()} ${new URL(r.url()).pathname} ${r.status()} ${(await r.text().catch(() => '')).slice(0, 300)}`,
      );
  });
  await v.goto(leaveLive.publicUrl as string);
  await expect(v.getByTestId('form-submit')).toBeVisible();
  await v.getByLabel('Type of leave').selectOption('Annual');
  await v.getByLabel('First day').fill('2027-02-01');
  await v.getByLabel('Number of days').fill('3');
  await v.getByLabel('Reason').fill(MARKER);
  await v.getByTestId('form-submit').click();
  await v
    .getByTestId('form-confirmation')
    .waitFor({ timeout: 60_000 })
    .catch(async (e) => {
      throw new Error(
        `no confirmation; the page says: ${await v.locator('body').innerText()}\n${seen.join('\n')}\n${e}`,
      );
    });
  await ctx.close();

  // one run, waiting at the first approval; the form wait is done with this submission; no Desk task to send a link
  const runs = await waitFor(
    'the run',
    () => instancesOf(leaveLive.journeyId),
    (r) => r.length > 0,
    20_000,
  );
  expect(runs).toHaveLength(1);
  const run = runs[0];
  expect(run.current_step_id).toBe('s2');
  const w = (await q('SELECT * FROM journey_waits WHERE instance_id=$1 AND visit=1', [run.id]))[0] as any;
  expect(w).toMatchObject({ kind: 'form', status: 'resolved', resolution: 'form_submitted' });
  expect(w.link_id ?? null).toBeNull();
  expect(
    await q(`SELECT 1 FROM desk_items WHERE subkind='journey_wait_link' AND data->>'instanceId'=$1`, [
      run.id,
    ]),
  ).toHaveLength(0);
  expect(await q('SELECT 1 FROM form_client_links WHERE form_id=$1', [leaveLive.formId])).toHaveLength(0);
  const sub = (await q('SELECT id FROM form_submissions WHERE form_id=$1', [leaveLive.formId]))[0] as any;
  const refs = await q(`SELECT ref FROM journey_record_refs WHERE record_id=$1 AND kind='form_submission'`, [
    run.record_id,
  ]);
  expect(refs.map((r: any) => r.ref)).toEqual([sub.id]);
  // the Desk asks the approver at the first approval
  await waitFor(
    'the first approval on the Desk',
    () => q(`SELECT 1 FROM desk_items WHERE data->>'instanceId'=$1 AND status='open'`, [run.id]),
    (r) => r.length > 0,
    20_000,
  );

  // the run shows the submission with a link to the answers and a name without answer values
  await page.goto(`/journeys/instances/${run.id}`);
  await expect(page.getByText('Manager approves').first()).toBeVisible();
  await expect(page.getByText(/Leave request #1/).first()).toBeVisible();
  await expect(page.getByText(MARKER)).toHaveCount(0);
  const rec = (await q('SELECT display_name FROM journey_records WHERE id=$1', [run.record_id]))[0] as any;
  expect(rec.display_name).toMatch(/^Leave request #1 · \d{4}-\d{2}-\d{2}$/);

  // the journey page names the form, the form page names the journey
  await page.goto(`/journeys/${leaveLive.journeyId}`);
  await expect(page.getByTestId('journey-started-by-forms')).toContainText('Leave request');
  await page.goto(`/forms/${leaveLive.formId}?tab=share`);
  await expect(page.getByTestId('form-start-summary')).toContainText('Starts the journey Leave requests');

  // no answer value was stored for this: not in the events, the starts, the records, the Desk or the target
  for (const table of ['events', 'form_starts', 'journey_records', 'desk_items', 'form_start_targets']) {
    const dump = await q(`SELECT t::text AS x FROM ${table} t`);
    expect(dump.map((r: any) => r.x).join('\n'), table).not.toContain(MARKER);
  }
});

test('the same submission sent twice (a browser retry) and a second send with the same page session give one run', async () => {
  const j = await manualJourney('Retry journey');
  const { formId, publicId } = await newForm('Retry form');
  expect((await setTarget(formId, { kind: 'journey', journeyId: j })).status()).toBe(200);
  const pub = await visitor();
  const dto = await visitorLoad(pub, publicId);
  await new Promise((r) => setTimeout(r, Number(dto.minFillMs ?? 3000) + 300));
  const s = await visitorSend(pub, publicId, dto, { who: 'Pat' });
  await settled(s.sid);
  expect((await s.complete()).status()).toBe(200);
  expect((await s.complete()).status()).toBe(200);
  // the same page session again is refused
  const again = await pub.post(`/api/public/forms/${publicId}/submissions`, {
    headers: { origin: BASE_URL },
    data: {
      session: dto.session,
      nonce: solvePow(dto.session, Number(dto.powBits ?? 0)),
      website: '',
      answers: { who: 'Pat' },
      files: [],
    },
  });
  expect(again.status()).toBe(409);
  await new Promise((r) => setTimeout(r, 1500));
  expect(await instancesOf(j)).toHaveLength(1);
  expect(await startsOf(formId)).toHaveLength(1);
  await pub.dispose();
});

test('a personal link, filled in, stores the answers and starts no run', async () => {
  const j = await manualJourney('Personal link journey');
  const { formId, publicId } = await newForm('Personal form');
  expect((await setTarget(formId, { kind: 'journey', journeyId: j })).status()).toBe(200);
  const made = await api.post(`/api/forms/${formId}/client-links`, { data: { reference: 'Client Co' } });
  expect(made.status(), await made.text()).toBe(201);
  const url = ((await made.json()) as { url: string }).url;
  const link = url.slice(url.indexOf('#c=') + 3);
  const pub = await visitor();
  const dto = await visitorLoad(pub, publicId, link);
  await new Promise((r) => setTimeout(r, Number(dto.minFillMs ?? 3000) + 300));
  const s = await visitorSend(pub, publicId, dto, { who: 'Client' }, link);
  expect((await s.complete()).status()).toBe(200);
  await new Promise((r) => setTimeout(r, 2000));
  expect((await q(`SELECT status FROM form_submissions WHERE id=$1`, [s.sid]))[0]).toMatchObject({
    status: 'complete',
  });
  expect(await startsOf(formId)).toHaveLength(0);
  expect(await instancesOf(j)).toHaveLength(0);
  // a public submission of the same form still starts its run
  const open = await fill(pub, publicId);
  expect((await settled(open.sid)).status).toBe('started');
  expect(await instancesOf(j)).toHaveLength(1);
  await pub.dispose();
});

test('only members who may write forms and own the project set the link; the server refuses everyone else', async ({
  browser,
}) => {
  const j = await manualJourney('Rights journey');
  const { formId } = await newForm('Rights form');
  await deleteMailFor(MEM.email);
  const inv = await api.post('/api/org/invitations', { data: { email: MEM.email, role: 'member' } });
  expect(inv.ok(), await inv.text()).toBeTruthy();
  const mail = await waitForMail(MEM.email);
  const token = /\/invite\/([A-Za-z0-9_-]+)/.exec(mail.text)?.[1] as string;
  const c = await request.newContext({ baseURL: BASE_URL, extraHTTPHeaders: { Origin: BASE_URL } });
  const acc = await c.post(`/api/invitations/${token}/accept`, {
    data: { displayName: MEM.name, password: MEM.password },
  });
  expect(acc.status(), await acc.text()).toBe(201);
  const mem = await apiAs(MEM.email, MEM.password);
  const refused = await setTarget(formId, { kind: 'journey', journeyId: j }, mem);
  expect(refused.status()).toBe(403);
  expect((await q('SELECT 1 FROM form_start_targets WHERE form_id=$1', [formId])).length).toBe(0);
  // the Share tab of the form: the owner sees the setting; the member can read but sees no way to change it
  const mp = await newPage(browser, mem);
  await mp.goto(`/forms/${formId}?tab=share`);
  await expect(mp.getByTestId('form-start-panel')).toBeVisible();
  await expect(mp.getByTestId('form-start-save')).toHaveCount(0);
  await mp.context().close();
  // an unknown journey and a workflow that does not exist are refused too
  expect((await setTarget(formId, { kind: 'journey', journeyId: randomUUID() })).status()).toBe(404);
  expect(
    (
      await setTarget(formId, { kind: 'workflow', projectId: cardProjectId, workflowKey: 'no-such-workflow' })
    ).status(),
  ).toBe(409);
  expect((await q('SELECT 1 FROM form_start_targets WHERE form_id=$1', [formId])).length).toBe(0);
  await c.dispose();
});

test('the Share tab: the owner chooses Start a journey, then Start a workflow, then Only keep the answers', async () => {
  const j = await manualJourney('Panel journey');
  const { formId } = await newForm('Panel form');
  await page.goto(`/forms/${formId}?tab=share`);
  await expect(page.getByTestId('form-start-panel')).toBeVisible();
  await expect(page.getByTestId('form-start-none')).toBeChecked();
  await expect(page.getByTestId('form-start-summary')).toContainText(
    /only keeps? the answers|keep the answers/i,
  );
  await page.getByTestId('form-start-journey').check();
  await page.getByTestId('form-start-journey-pick').selectOption(j);
  await page.getByTestId('form-start-save').click();
  await expect(page.getByTestId('form-start-summary')).toContainText('Starts the journey Panel journey');
  await page.getByTestId('form-start-workflow').check();
  await page.getByTestId('form-start-project-pick').selectOption(cardProjectId);
  await page.getByTestId('form-start-save').click();
  await expect(page.getByTestId('form-start-summary')).toContainText('Makes a card in Starts requests');
  await page.getByTestId('form-start-none').check();
  await page.getByTestId('form-start-save').click();
  await expect(page.getByTestId('form-start-summary')).not.toContainText('Makes a card');
  const t = await (await api.get(`/api/forms/${formId}/start-target`)).json();
  expect(t.target).toEqual({ kind: 'none' });
});

test('setting off: a submission is stored and nothing is started', async () => {
  const { formId, publicId } = await newForm('Plain form');
  const pub = await visitor();
  const s = await fill(pub, publicId);
  expect((await s.complete()).status()).toBe(200);
  await new Promise((r) => setTimeout(r, 1500));
  expect(await startsOf(formId)).toHaveLength(0);
  await pub.dispose();
});

test('the workflow choice makes exactly one card with a value-free name and a link to the answers', async () => {
  const { formId, publicId } = await newForm('Requests form');
  const project = (await q('SELECT workflow_key FROM projects WHERE id=$1', [cardProjectId]))[0] as any;
  const set = await setTarget(formId, {
    kind: 'workflow',
    projectId: cardProjectId,
    workflowKey: project.workflow_key,
  });
  expect(set.status(), await set.text()).toBe(200);
  const pub = await visitor();
  const s = await fill(pub, publicId, { who: MARKER });
  expect((await settled(s.sid)).status).toBe('started');
  expect((await s.complete()).status()).toBe(200);
  await new Promise((r) => setTimeout(r, 1500));
  const rows = await startsOf(formId);
  expect(rows).toHaveLength(1);
  const card = (await q('SELECT * FROM cards WHERE id=$1', [rows[0].card_id]))[0] as any;
  expect(card.origin).toBe('form');
  expect(card.project_id).toBe(cardProjectId);
  expect(card.title).toMatch(/^Requests form #1 · \d{4}-\d{2}-\d{2}$/);
  expect(JSON.stringify(card)).not.toContain(MARKER);
  expect(
    await q('SELECT 1 FROM cards WHERE project_id=$1 AND origin=$2', [cardProjectId, 'form']),
  ).toHaveLength(1);
  const detail = await (await api.get(`/api/cards/${rows[0].card_id}`)).json();
  expect(detail.formSubmission).toEqual({ formId, submissionId: s.sid, formTitle: 'Requests form' });
  await page.goto(`/cards/${rows[0].card_id}`);
  await expect(page.getByText(/Requests form #1/).first()).toBeVisible();
  await expect(page.getByRole('link', { name: /answers/i }).first()).toBeVisible();
  await expect(page.getByText(MARKER)).toHaveCount(0);
  // the form page names the target
  await page.goto(`/forms/${formId}?tab=share`);
  await expect(page.getByTestId('form-start-summary')).toContainText('Makes a card in Starts requests');
  for (const table of ['events', 'form_starts', 'desk_items', 'form_start_targets']) {
    const dump = await q(`SELECT t::text AS x FROM ${table} t`);
    expect(dump.map((r: any) => r.x).join('\n'), table).not.toContain(MARKER);
  }
  await pub.dispose();
});

test('the hourly limit: past it the answers are kept, nothing more starts, one Desk notice, and the owner starts them later', async () => {
  test.setTimeout(300_000);
  const j = await manualJourney('Busy journey');
  const { formId, publicId } = await newForm('Busy form');
  expect((await setTarget(formId, { kind: 'journey', journeyId: j })).status()).toBe(200);
  // the limit is read from the server's own answer
  const limit = Number((await (await api.get(`/api/forms/${formId}/start-target`)).json()).limitPerHour);
  expect(limit).toBeGreaterThan(0);
  const pub = await visitor();
  const total = limit + 2;
  const sessions = await Promise.all(Array.from({ length: total }, () => visitorLoad(pub, publicId)));
  await new Promise((r) => setTimeout(r, Number(3000) + 500));
  const sids: string[] = [];
  for (const dto of sessions) sids.push((await visitorSend(pub, publicId, dto, { who: 'Pat' })).sid);
  for (const sid of sids) await settled(sid);
  const rows = await startsOf(formId);
  expect(rows.filter((r) => r.status === 'started')).toHaveLength(limit);
  expect(rows.filter((r) => r.status === 'held' && r.hold_cause === 'limit')).toHaveLength(2);
  expect(await instancesOf(j)).toHaveLength(limit);
  // the answers of the held ones are kept
  const kept = await q(`SELECT status FROM form_submissions WHERE form_id=$1`, [formId]);
  expect(kept).toHaveLength(total);
  expect(kept.every((r: any) => r.status === 'complete')).toBe(true);
  await expectOneNotice(formId, 'limit');

  await page.goto(`/forms/${formId}?tab=share`);
  await expect(page.getByTestId('form-start-held')).toContainText('2 submissions are waiting');
  await page.getByTestId('form-start-held-start').click();
  await expect(page.getByTestId('form-start-held')).toHaveCount(0);
  expect(await instancesOf(j)).toHaveLength(total);
  expect(await openNotices(formId, 'limit')).toHaveLength(0);
  await pub.dispose();
});

test('the member who set the link may no longer: the answers are kept, nothing starts, one notice for many submissions', async () => {
  const j = await manualJourney('Left journey');
  const { formId, publicId } = await newForm('Left form');
  expect((await setTarget(formId, { kind: 'journey', journeyId: j })).status()).toBe(200);
  const me = (await (await api.get('/api/auth/me')).json()).user.id as string;
  await q(`UPDATE org_members SET role='member' WHERE org_id=$1 AND user_id=$2`, [orgId, me]);
  const pub = await visitor();
  try {
    for (let i = 0; i < 2; i++) {
      const s = await fill(pub, publicId, { who: `L${i}` });
      expect((await settled(s.sid)).status).toBe('held');
    }
  } finally {
    await q(`UPDATE org_members SET role='owner' WHERE org_id=$1 AND user_id=$2`, [orgId, me]);
  }
  expect((await startsOf(formId)).map((r) => r.hold_cause)).toEqual(['setter_left', 'setter_left']);
  expect(await instancesOf(j)).toHaveLength(0);
  await expectOneNotice(formId, 'setter_left');
  expect(
    (await q(`SELECT status FROM form_submissions WHERE form_id=$1`, [formId])).map((r: any) => r.status),
  ).toEqual(['complete', 'complete']);
  await pub.dispose();
});

test('a journey that is switched off: the answers are kept, nothing starts, one notice', async () => {
  const j = await manualJourney('Off journey');
  const { formId, publicId } = await newForm('Off form');
  expect((await setTarget(formId, { kind: 'journey', journeyId: j })).status()).toBe(200);
  await q(`UPDATE journeys SET status='archived' WHERE id=$1`, [j]);
  const pub = await visitor();
  const s = await fill(pub, publicId);
  expect((await settled(s.sid)).status).toBe('held');
  expect((await startsOf(formId))[0].hold_cause).toBe('target_off');
  expect(await instancesOf(j)).toHaveLength(0);
  await expectOneNotice(formId, 'target_off');
  await pub.dispose();
});

test('a submission that arrives late through the secure link after the computer was offline starts one run, never two', async ({
  browser,
}) => {
  test.setTimeout(300_000);
  const j = await manualJourney('Late journey');
  const { formId, publicId } = await newForm('Late form');
  expect((await setTarget(formId, { kind: 'journey', journeyId: j })).status()).toBe(200);
  killRunner('SIGTERM', HOME);
  await waitFor('runner offline', runnerConnected, (c) => c === false, 30_000);
  const email = runEmail(`fs-late-${Date.now()}`, 'client.example');
  await deleteMailFor(email);
  const ctx = await browser.newContext();
  const asked = await ctx.newPage();
  await asked.goto(`/f/${publicId}`);
  await expect(asked.getByTestId('public-offline')).toBeVisible();
  await asked.getByTestId('offline-email').fill(email);
  await asked.getByTestId('offline-send').click();
  await expect(asked.getByTestId('public-offline-sent')).toBeVisible({ timeout: 30_000 });
  expect(await instancesOf(j)).toHaveLength(0);
  // the computer comes back; the secure link is mailed
  startRunner({}, HOME);
  await waitFor('runner back', runnerConnected, (c) => c === true, 30_000);
  const mail = await waitForMail(email, 120_000);
  const link = /https?:\/\/\S+#c=[A-Za-z0-9._-]+/.exec(mail.text)?.[0] as string;
  expect(link).toBeTruthy();
  const v = await ctx.newPage();
  let sid = '';
  v.on('response', async (r) => {
    if (
      r.request().method() === 'POST' &&
      /\/api\/public\/forms\/[^/]+\/submissions$/.test(new URL(r.url()).pathname)
    )
      sid = ((await r.json().catch(() => ({}))) as { submissionId?: string }).submissionId ?? '';
  });
  await v.goto(`/f/${publicId}${link.slice(link.indexOf('#'))}`);
  await v.getByLabel('Name').fill('Late Pat');
  await v.getByTestId('form-submit').click();
  await expect(v.getByTestId('form-confirmation')).toBeVisible({ timeout: 90_000 });
  await ctx.close();
  expect(sid).toBeTruthy();
  expect((await settled(sid)).status).toBe('started');
  // the same submission delivered again is still one run
  await new Promise((r) => setTimeout(r, 2000));
  expect(await instancesOf(j)).toHaveLength(1);
  expect(await startsOf(formId)).toHaveLength(1);
});
