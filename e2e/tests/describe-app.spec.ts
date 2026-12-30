import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type APIRequestContext, type Browser, expect, type Page, request, test } from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { pool, q, waitFor } from '../support/db.ts';
import { ADMIN, BASE_URL, DATABASE_URL, paths, ROOT, runEmail } from '../support/env.ts';
import { deleteMailFor, waitForMail } from '../support/mail.ts';
import { killRunner, pairRunner, startRunner } from '../support/runner.ts';

// Describe an app: one description gives a draft form and journey, drafted by Ada on the owner's own computer (a paired
// mock runner, the fake runtime). The leave request example and the three examples each give a draft that is answered,
// opened in both designers, made live (twice: one set) and run once. Also: who sees the button and who the server refuses,
// secrets refused, the drafting, offline, signed-out and failed states with Try again, a draft reopened later, Tweak
// keeping answers, the "cannot do this part yet" notes, phone width, the page help and the user guide. Standalone: its own
// owner, organization, project, runner and storage connection.
test.describe.configure({ mode: 'serial' });

const RUN = randomUUID().slice(0, 8);
const OWNER = {
  email: runEmail(`describer${RUN}`),
  name: `E2E Describer ${RUN}`,
  password: 'describer-password-12345',
};
const MEM = { email: runEmail(`descmem${RUN}`), name: 'E2E Desc Member', password: 'descmem-password-12345' };
const ADM = { email: runEmail(`descadm${RUN}`), name: 'E2E Desc Admin', password: 'descadm-password-12345' };
const HOME = paths.runnerHome('describe-app');
const COMPUTER = 'Describe Box';
const SECRET_MESSAGE = 'Remove the password or key from the text.';

const LEAVE =
  'Staff ask for leave in a form. Their manager approves. If it is longer than 5 days, HR must also approve. Then update the team calendar and tell the team.';
const EXAMPLES = [
  {
    id: 'quote',
    label: 'Quote a freelance job',
    name: 'Quote requests',
    formTitle: 'Quote request',
    recordType: 'deal',
    steps: 2,
    from: '/forms',
  },
  {
    id: 'onboard',
    label: 'Onboard a client',
    name: 'Client onboarding',
    formTitle: 'Client intake',
    recordType: 'client',
    steps: 4,
    from: '/journeys',
  },
  {
    id: 'triage',
    label: 'Triage support tickets',
    name: 'Support triage',
    formTitle: 'Report a problem',
    recordType: 'client',
    steps: 3,
    from: '/forms',
  },
] as const;

let api: APIRequestContext;
let page: Page;
let orgId = '';
let projectId = '';
let workstationId = '';
let storageId = '';

type Dto = {
  id: string;
  version: number;
  state: string;
  failure: string | null;
  tweaks: string[];
  draft: { name: string; questions: { key: string; kind: string }[]; journey: any; form: any } | null;
  answers: Record<string, any>;
  open: { key: string; kind: string }[];
  opened: { formId: string | null; journeyId: string | null };
  live: { formId: string; journeyId: string; publicUrl: string | null } | null;
};

const getDraft = async (id: string, who = api): Promise<Dto> => {
  const r = await who.get(`/api/app-drafts/${id}`);
  expect(r.ok(), await r.text()).toBeTruthy();
  return r.json();
};
const draftIn = (id: string, state: string) =>
  waitFor(
    `draft ${id} ${state}`,
    () => getDraft(id),
    (d) => d.state === state,
    60_000,
  );
const draftIdFromUrl = (p: Page) => new URL(p.url()).pathname.split('/').pop() as string;
const formsOf = async () =>
  Number((await q<{ n: string }>('SELECT count(*) n FROM forms WHERE org_id=$1', [orgId]))[0]?.n);
const journeysOf = async () =>
  Number((await q<{ n: string }>('SELECT count(*) n FROM journeys WHERE org_id=$1', [orgId]))[0]?.n);
const formRows = async (id: string) =>
  Number((await q<{ n: string }>('SELECT count(*) n FROM forms WHERE id=$1', [id]))[0]?.n);
const journeyRows = async (id: string) =>
  Number((await q<{ n: string }>('SELECT count(*) n FROM journeys WHERE id=$1', [id]))[0]?.n);
const published = async (formId: string) =>
  (await q<{ status: string }>('SELECT status FROM form_publications WHERE form_id=$1', [formId]))[0]
    ?.status ?? null;

/** Types a description on "What should the app do?" and presses Draft the app; returns the draft id. */
const describeIt = async (p: Page, text: string): Promise<string> => {
  await p.goto('/apps/describe');
  await p.getByTestId('idea').fill(text);
  await p.getByTestId('draft-the-app').click();
  await expect(p).toHaveURL(/\/apps\/describe\/[0-9a-f-]{36}$/);
  return draftIdFromUrl(p);
};

/** Answers every open question on the draft page with the first sensible choice (Owner, a workflow, the storage). */
const answerAll = async (p: Page, id: string) => {
  for (let i = 0; i < 6; i++) {
    const d = await getDraft(id);
    const next = d.open[0];
    if (!next) return;
    const box = p.getByTestId(`question-${next.key}`).getByRole('combobox');
    if (next.kind === 'approver') await box.selectOption('owner');
    else if (next.kind === 'storage') await box.selectOption(storageId);
    else if (next.kind === 'workflow') await box.selectOption({ index: 1 });
    else throw new Error(`unexpected question ${next.kind}`);
    await expect(p.getByTestId(`question-${next.key}`)).toHaveCount(0);
  }
  throw new Error('questions never closed');
};

const discardViaApi = async (id: string) => {
  const r = await api.delete(`/api/app-drafts/${id}`);
  expect(r.status(), await r.text()).toBe(204);
};

const newPage = async (browser: Browser, viewport = { width: 1280, height: 900 }, who = api) =>
  (await browser.newContext({ storageState: await who.storageState(), viewport })).newPage();

test.beforeAll(async ({ browser }) => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  await inviteAndAccept(admin, OWNER);
  // the organization's built-in CEO (Ada), made by a data migration that ran before the role catalogue existed
  execFileSync('pnpm', ['--filter', '@aom/server', 'exec', 'tsx', `${ROOT}/e2e/support/provision-ceo.ts`], {
    cwd: ROOT,
    env: { ...process.env, DATABASE_URL, AOM_NO_LEAN_TEAM: 'true' },
    stdio: 'pipe',
  });
  api = await apiAs(OWNER.email, OWNER.password);
  orgId = (await (await api.get('/api/org')).json()).id as string;
  const proj = await api.post('/api/projects', { data: { key: 'LVE', name: 'People ops' } });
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
  // where form answers are kept: a storage connection on the owner's computer (never guessed by the draft)
  const conn = await api.post('/api/org/storage/connections', {
    data: { kind: 'local', label: 'Office folder', workstationId },
  });
  expect(conn.status(), await conn.text()).toBe(201);
  storageId = (await conn.json()).connection.id;
  page = await newPage(browser);
});

test.afterAll(async () => {
  killRunner('SIGTERM', HOME);
  await page?.context().close();
  await pool.end();
});

test('the owner sees Describe an app in the header of Journeys and of Apps & forms', async () => {
  await page.goto('/journeys');
  await expect(page.getByRole('heading', { name: 'Journeys', level: 1 })).toBeVisible();
  await expect(page.getByTestId('describe-app')).toHaveText('Describe an app');
  await page.goto('/forms');
  await expect(page.getByRole('heading', { name: 'Forms', level: 1 })).toBeVisible();
  await page.getByTestId('describe-app').click();
  await expect(page).toHaveURL(/\/apps\/describe(\?|$)/);
  await expect(page.getByRole('heading', { name: 'What should the app do?' })).toBeVisible();
});

test('"What should the app do?" has Your idea, three examples that fill it, templates, Draft the app and the note', async () => {
  await page.goto('/journeys');
  await page.getByTestId('describe-app').click();
  await expect(page.getByRole('heading', { name: 'What should the app do?' })).toBeVisible();
  const idea = page.getByLabel('Your idea');
  await expect(idea).toBeVisible();
  await expect(idea).toHaveValue('');
  await expect(page.getByTestId('draft-the-app')).toHaveText('Draft the app');
  await expect(page.getByTestId('draft-the-app')).toBeDisabled();
  for (const ex of EXAMPLES) {
    await page.getByTestId(`example-${ex.id}`).click();
    await expect(page.getByTestId(`example-${ex.id}`)).toHaveText(ex.label);
    await expect(idea).not.toHaveValue('');
  }
  await page.getByTestId('example-quote').click();
  await expect(idea).toHaveValue(/A client asks for a quote/);
  await expect(page.getByTestId('draft-the-app')).toBeEnabled();
  await expect(page.getByTestId('describe-note')).toHaveText(
    'Guildwise asks before it guesses, and it never gets more authority than it was given.',
  );
  await page.getByTestId('from-template').click();
  const dialog = page.getByRole('dialog', { name: 'Start from a template' });
  await expect(dialog.getByTestId('journey-templates')).toBeVisible();
  await expect(dialog.getByText('Rentals: lead to monthly rent')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  // looking is free: nothing was made
  expect(await formsOf()).toBe(0);
  expect(await journeysOf()).toBe(0);
});

test('a password or key in the description is refused with the project plan message and nothing is kept', async () => {
  await page.goto('/apps/describe');
  await page.getByTestId('idea').fill(`${LEAVE} Our key is sk-abcdefghijklmnopqrstuvwxyz123456`);
  await page.getByTestId('draft-the-app').click();
  await expect(page.getByText(SECRET_MESSAGE)).toBeVisible();
  await expect(page).toHaveURL(/\/apps\/describe$/);
  const rows = await q<{ n: string }>('SELECT count(*) n FROM app_drafts WHERE org_id=$1', [orgId]);
  expect(Number(rows[0]?.n)).toBe(0);
});

let leaveId = '';

test('Draft the app goes to the owner computer: the drafting state shows, then the leave draft with its panels', async () => {
  leaveId = await describeIt(page, `${LEAVE} [mock:slow]`);
  await expect(page.getByTestId('state-drafting')).toBeVisible();
  await expect(page.getByTestId('state-drafting')).toContainText(`Ada is drafting on ${COMPUTER}`);
  // the request went to the computer as a runner command; the server itself drafted nothing
  const cmds = await q<{ type: string; workstation_id: string }>(
    `SELECT type, workstation_id FROM runner_commands WHERE type='app.draft' AND workstation_id=$1`,
    [workstationId],
  );
  expect(cmds.length).toBeGreaterThanOrEqual(1);
  await expect(page.getByTestId('app-draft-page')).toHaveAttribute('data-state', 'ready', {
    timeout: 60_000,
  });
  await expect(page.getByRole('heading', { name: 'Draft: Leave requests' })).toBeVisible();
  await expect(page.getByText('Generated from your description. Nothing is live yet.')).toBeVisible();
  for (const id of ['tweak', 'open-journey', 'make-live']) await expect(page.getByTestId(id)).toBeVisible();
  await expect(page.getByTestId('tweak')).toHaveText('Tweak');
  await expect(page.getByTestId('open-journey')).toHaveText('Open in designer');
  await expect(page.getByTestId('make-live')).toHaveText('Make it live');
  const panels = page.getByTestId('panels');
  for (const t of ['Form: Leave request', 'Journey', 'Who does what', 'Cards and screens'])
    await expect(panels.getByText(t, { exact: true })).toBeVisible();
  // no panel for what does not exist
  await expect(panels.getByText(/data table/i)).toHaveCount(0);
  await expect(panels).toContainText('Number of days');
  await expect(panels).toContainText('Manager approves');
  await expect(panels).toContainText('HR approves');
});

test('the leave draft says honestly what journeys cannot do yet, with the nearest thing that works', async () => {
  const notes = page.getByTestId('cannot-do');
  await expect(notes.getByText('Guildwise cannot do this part yet')).toHaveCount(4);
  await expect(notes).toContainText('HR approves only when the leave is over 5 days');
  await expect(notes).toContainText(
    'Let every request go through the extra approval step, or let the approver decide.',
  );
  await expect(notes).toContainText('The manager of the person approves');
  await expect(notes).toContainText('Name one member, or use the Owner, the Admins or the project owner.');
  await expect(notes).toContainText('Update the team calendar');
  await expect(notes).toContainText(
    'Add a web hook step in the journey designer that calls your calendar tool.',
  );
  await expect(notes).toContainText('Tell the team');
  await expect(notes).toContainText('Add a web hook step in the journey designer that calls your chat tool.');
});

test('open questions are under Needs your answer; Make it live is disabled and the server refuses it too', async () => {
  const needs = page.getByTestId('needs-answer');
  await expect(needs.getByRole('heading', { name: 'Needs your answer' })).toBeVisible();
  for (const key of ['approver:s2', 'approver:s3', 'storage'])
    await expect(page.getByTestId(`question-${key}`)).toBeVisible();
  await expect(page.getByTestId('make-live')).toBeDisabled();
  const d = await getDraft(leaveId);
  // the draft names nobody: the approvers are questions, not guesses
  expect(
    d.draft?.journey.steps.filter((s: any) => s.kind === 'gate').map((s: any) => s.approver ?? null),
  ).toEqual([null, null]);
  expect(d.draft?.form.settings.answersDestination.connectionId).toBeNull();
  const refused = await api.post(`/api/app-drafts/${leaveId}/live`, { data: { version: d.version } });
  expect(refused.status()).toBe(409);
  expect(await refused.text()).toContain('questions_open');
  // before Make it live nothing exists outside the draft
  expect(await formRows(d.live?.formId ?? '00000000-0000-4000-8000-000000000000')).toBe(0);
  expect(await formsOf()).toBe(0);
  expect(await journeysOf()).toBe(0);
});

test('a draft left and reopened later keeps its state and the answers given', async ({ browser }) => {
  await page.getByTestId('question-approver:s2').getByRole('combobox').selectOption('owner');
  await expect(page.getByTestId('answered-approver:s2')).toContainText('Owner');
  const other = await newPage(browser);
  await other.goto('/apps/describe');
  const mine = other.getByTestId('your-drafts');
  await expect(mine).toContainText('Leave requests');
  await mine.getByRole('link', { name: 'Leave requests' }).click();
  await expect(other).toHaveURL(new RegExp(`/apps/describe/${leaveId}$`));
  await expect(other.getByRole('heading', { name: 'Draft: Leave requests' })).toBeVisible();
  await expect(other.getByTestId('answered-approver:s2')).toContainText('Owner');
  await expect(other.getByTestId('question-approver:s3')).toBeVisible();
  await other.context().close();
});

test('Tweak with one more sentence makes a new version of the same draft and keeps the answers that still apply', async () => {
  const before = await getDraft(leaveId);
  await page.getByTestId('tweak').click();
  const dialog = page.getByRole('dialog', { name: 'Tweak' });
  await expect(dialog.getByText('Change the draft with one more sentence.')).toBeVisible();
  // a key in a Tweak is refused as the project plan refuses it
  await dialog
    .getByLabel('One more sentence')
    .fill('Send it to our tool with token sk-abcdefghijklmnopqrstuvwxyz123456');
  await page.getByTestId('tweak-send').click();
  await expect(dialog.getByText(SECRET_MESSAGE)).toBeVisible();
  expect((await getDraft(leaveId)).tweaks).toEqual([]);
  await dialog.getByLabel('One more sentence').fill('Also ask for the reason of the leave.');
  await page.getByTestId('tweak-send').click();
  await expect(dialog).toBeHidden();
  const after = await draftIn(leaveId, 'ready');
  expect(after.id).toBe(before.id);
  expect(after.version).toBeGreaterThan(before.version);
  expect(after.tweaks).toEqual(['Also ask for the reason of the leave.']);
  expect(after.answers['approver:s2']).toEqual(before.answers['approver:s2']);
  await page.reload();
  await expect(page.getByTestId('answered-approver:s2')).toContainText('Owner');
  await expect(page.getByTestId('question-approver:s2')).toHaveCount(0);
});

test('a key in a text answer is refused; the answers are checked against the organization', async () => {
  const d = await getDraft(leaveId);
  const bad = await api.post(`/api/app-drafts/${leaveId}/answer`, {
    data: {
      version: d.version,
      key: 'approver:s3',
      answer: { kind: 'approver', approver: { kind: 'member', userId: randomUUID() } },
    },
  });
  expect(bad.status()).toBe(422);
  expect(await bad.text()).toContain('unknown_member');
  const wrongStorage = await api.post(`/api/app-drafts/${leaveId}/answer`, {
    data: { version: d.version, key: 'storage', answer: { kind: 'storage', connectionId: randomUUID() } },
  });
  expect(wrongStorage.status()).toBe(422);
  // nothing changed
  expect((await getDraft(leaveId)).open.map((o) => o.key).sort()).toEqual(['approver:s3', 'storage']);
});

let leaveLive: { formId: string; journeyId: string; publicUrl: string | null };

test('leave example: answer all, open in the form and journey designers, Make it live twice gives one set, one run starts', async () => {
  await page.goto(`/apps/describe/${leaveId}`);
  await answerAll(page, leaveId);
  await expect(page.getByTestId('make-live')).toBeEnabled();
  expect(await formsOf()).toBe(0);
  expect(await journeysOf()).toBe(0);

  // Open in designer: the form designer, as a normal unpublished draft
  await page.getByTestId('open-form').click();
  await expect(page).toHaveURL(/\/forms\/[0-9a-f-]{36}$/);
  const formId = draftIdFromUrl(page);
  await expect(page.getByTestId('form-builder')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Leave request', level: 1 })).toBeVisible();
  await expect(page.getByText('Something went wrong')).toHaveCount(0);
  expect(await formRows(formId)).toBe(1);
  expect(await published(formId)).toBeNull();
  expect(await journeysOf()).toBe(0);

  // and the journey designer
  await page.goto(`/apps/describe/${leaveId}`);
  await page.getByTestId('open-journey').click();
  await expect(page).toHaveURL(/\/journeys\/[0-9a-f-]{36}$/);
  const journeyId = draftIdFromUrl(page);
  await expect(page.getByRole('heading', { name: 'Leave requests', level: 1 })).toBeVisible();
  await expect(page.getByTestId('journey-steps').locator(':scope > li')).toHaveCount(3);
  await expect(page.getByText('Something went wrong')).toHaveCount(0);
  expect(await journeyRows(journeyId)).toBe(1);
  expect(await formsOf()).toBe(1); // the same reserved form, not a second one

  // Make it live
  await page.goto(`/apps/describe/${leaveId}`);
  await expect(page.getByTestId('make-live-note')).toBeVisible();
  await page.getByTestId('make-live').click();
  await expect(page.getByTestId('state-live')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('public-link')).toBeVisible();
  const d = await getDraft(leaveId);
  leaveLive = d.live as typeof leaveLive;
  expect(leaveLive.formId).toBe(formId);
  expect(leaveLive.journeyId).toBe(journeyId);
  expect(await published(formId)).toBe('published');

  // a second press returns the same set and makes nothing new
  const again = await api.post(`/api/app-drafts/${leaveId}/live`, { data: { version: d.version } });
  expect(again.status(), await again.text()).toBe(200);
  const set = await again.json();
  expect(set.formId).toBe(formId);
  expect(set.journeyId).toBe(journeyId);
  expect(await formsOf()).toBe(1);
  expect(await journeysOf()).toBe(1);

  // one real run
  await page.getByTestId('start-run').click();
  await expect(page).toHaveURL(new RegExp(`/journeys/${journeyId}$`));
  await page.getByRole('button', { name: 'Start on a matter' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Name').fill('Ann Leave');
  await dialog.getByRole('button', { name: 'Start journey' }).click();
  await expect(page).toHaveURL(/\/journeys\/instances\/[0-9a-f-]{36}$/);
  await expect(page.getByRole('heading', { name: 'Ann Leave' })).toBeVisible();
  const instanceId = draftIdFromUrl(page);
  const inst = await (await api.get(`/api/journey-instances/${instanceId}`)).json();
  expect(inst.status).not.toBe('failed');
});

for (const ex of EXAMPLES) {
  test(`example "${ex.label}": a draft that opens in both designers, goes live once and runs`, async () => {
    const formsBefore = await formsOf();
    const journeysBefore = await journeysOf();
    await page.goto(ex.from);
    await page.getByTestId('describe-app').click();
    await expect(page.getByRole('heading', { name: 'What should the app do?' })).toBeVisible();
    await page.getByTestId(`example-${ex.id}`).click();
    await page.getByTestId('draft-the-app').click();
    await expect(page).toHaveURL(/\/apps\/describe\/[0-9a-f-]{36}$/);
    const id = draftIdFromUrl(page);
    await expect(page.getByTestId('app-draft-page')).toHaveAttribute('data-state', 'ready', {
      timeout: 60_000,
    });
    await expect(page.getByRole('heading', { name: `Draft: ${ex.name}` })).toBeVisible();
    await expect(page.getByTestId('question-storage')).toBeVisible();
    await expect(page.getByTestId('make-live')).toBeDisabled();
    await answerAll(page, id);
    await expect(page.getByTestId('make-live')).toBeEnabled();
    expect(await formsOf()).toBe(formsBefore);
    expect(await journeysOf()).toBe(journeysBefore);

    await page.getByTestId('open-form').click();
    await expect(page).toHaveURL(/\/forms\/[0-9a-f-]{36}$/);
    await expect(page.getByTestId('form-builder')).toBeVisible();
    await expect(page.getByRole('heading', { name: ex.formTitle, level: 1 })).toBeVisible();
    await page.goto(`/apps/describe/${id}`);
    await page.getByTestId('open-journey').click();
    await expect(page).toHaveURL(/\/journeys\/[0-9a-f-]{36}$/);
    await expect(page.getByRole('heading', { name: ex.name, level: 1 })).toBeVisible();
    await expect(page.getByTestId('journey-steps').locator(':scope > li')).toHaveCount(ex.steps);
    await expect(page.getByText('Something went wrong')).toHaveCount(0);

    await page.goto(`/apps/describe/${id}`);
    await page.getByTestId('make-live').click();
    await expect(page.getByTestId('state-live')).toBeVisible({ timeout: 30_000 });
    const d = await getDraft(id);
    const again = await api.post(`/api/app-drafts/${id}/live`, { data: { version: d.version } });
    expect(again.status(), await again.text()).toBe(200);
    expect(await again.json()).toMatchObject({ formId: d.live?.formId, journeyId: d.live?.journeyId });
    expect(await formsOf()).toBe(formsBefore + 1);
    expect(await journeysOf()).toBe(journeysBefore + 1);
    expect(await published(d.live?.formId as string)).toBe('published');

    await page.getByTestId('start-run').click();
    await page.getByRole('button', { name: `Start on a ${ex.recordType}` }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Name').fill(`Run ${ex.id}`);
    await dialog.getByRole('button', { name: 'Start journey' }).click();
    await expect(page).toHaveURL(/\/journeys\/instances\/[0-9a-f-]{36}$/);
    await expect(page.getByRole('heading', { name: `Run ${ex.id}` })).toBeVisible();
  });
}

test('the triage draft asks which workflow; the onboarding draft keeps one form and says so', async () => {
  const triage = await q<{ draft: any; answers: any }>(
    "SELECT draft, answers FROM app_drafts WHERE org_id=$1 AND draft->>'name'='Support triage'",
    [orgId],
  );
  expect(triage[0]?.draft.questions.map((x: any) => x.key).sort()).toEqual([
    'approver:s2',
    'storage',
    'workflow:s3',
  ]);
  expect(triage[0]?.answers['workflow:s3']?.kind).toBe('workflow');
  const onboard = await q<{ draft: any }>(
    "SELECT draft FROM app_drafts WHERE org_id=$1 AND draft->>'name'='Client onboarding'",
    [orgId],
  );
  expect(onboard[0]?.draft.cannotDo[0]?.limit).toBe('other');
});

test('a person the organization does not have becomes a question, never a name in the draft', async () => {
  const id = await describeIt(
    page,
    `${EXAMPLES[0].label}: A client asks for a quote in a form with the job, the deadline and the budget. I review it and approve or turn it down. [mock:unknown-person]`,
  );
  const d = await draftIn(id, 'ready');
  expect(d.open.map((o) => o.key)).toContain('approver:s2');
  expect(JSON.stringify(d.draft)).not.toContain('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
  await page.reload();
  await expect(page.getByTestId('question-approver:s2')).toBeVisible();
  await discardViaApi(id);
});

for (const [hook, why] of [
  ['[mock:bad-json]', 'not JSON'],
  ['[mock:bad-shape]', 'the wrong shape'],
  ['[mock:bad-form]', 'a form the form validator refuses'],
  ['[mock:bad-journey]', 'a journey the journey validator refuses'],
  ['[mock:empty]', 'an empty answer'],
  ['[mock:secret]', 'a key in the draft'],
] as const) {
  test(`an answer that is ${why} shows the failed state with Try again and creates nothing`, async () => {
    const formsBefore = await formsOf();
    const journeysBefore = await journeysOf();
    const id = await describeIt(page, `${LEAVE} ${hook}`);
    const failed = page.getByTestId('state-failed-bad_output');
    await expect(failed).toBeVisible({ timeout: 60_000 });
    await expect(failed).toContainText('The answer could not be used. Nothing was created.');
    await expect(page.getByTestId('panels')).toHaveCount(0);
    await expect(page.getByTestId('make-live')).toBeDisabled();
    await page.getByTestId('try-again').click();
    // the scripted answer stays bad, so the retry fails the same way, again creating nothing
    await expect(page.getByTestId('app-draft-page')).toHaveAttribute('data-state', 'failed', {
      timeout: 60_000,
    });
    const d = await draftIn(id, 'failed');
    expect(d.failure).toBe('bad_output');
    expect(d.draft).toBeNull();
    expect(await formsOf()).toBe(formsBefore);
    expect(await journeysOf()).toBe(journeysBefore);
    await discardViaApi(id);
  });
}

test('no computer online: the offline state keeps the description; Try again drafts once the computer is back', async () => {
  killRunner('SIGTERM', HOME);
  await waitFor(
    'runner gone',
    async () => (await (await api.get('/api/workstations')).json()).workstations as any[],
    (w) => w[0]?.connected === false,
    30_000,
  );
  const id = await describeIt(page, LEAVE);
  const failed = page.getByTestId('state-failed-offline');
  await expect(failed).toBeVisible({ timeout: 30_000 });
  await expect(failed).toContainText(`${COMPUTER} is offline. Your description is saved.`);
  await expect(failed.getByRole('link', { name: 'Computers' })).toBeVisible();
  startRunner({}, HOME);
  await waitFor(
    'runner back',
    async () => (await (await api.get('/api/workstations')).json()).workstations as any[],
    (w) => w[0]?.connected === true,
    30_000,
  );
  await page.getByTestId('try-again').click();
  await expect(page.getByTestId('app-draft-page')).toHaveAttribute('data-state', 'ready', {
    timeout: 60_000,
  });
  await expect(page.getByRole('heading', { name: 'Draft: Leave requests' })).toBeVisible();
  await discardViaApi(id);
});

test('AI account needs sign-in: its own message with the AI sign-in link and Try again', async () => {
  const id = await describeIt(page, LEAVE);
  await draftIn(id, 'ready');
  // The fake runtime has no AI account to expire: the draft is put in the state a runner reports for a signed-out account.
  await q(
    "UPDATE app_drafts SET state='failed', failure='signed_out', phase=NULL, version=version+1, updated_at=now() WHERE id=$1",
    [id],
  );
  await page.reload();
  const failed = page.getByTestId('state-failed-signed_out');
  await expect(failed).toBeVisible();
  await expect(failed).toContainText(`The AI sign-in on ${COMPUTER} has expired.`);
  await expect(failed.getByRole('link', { name: 'AI sign-in' })).toHaveAttribute('href', '/settings/ai');
  await page.getByTestId('try-again').click();
  await expect(page.getByTestId('app-draft-page')).toHaveAttribute('data-state', 'ready', {
    timeout: 60_000,
  });
  await discardViaApi(id);
});

test.describe('on a phone', () => {
  test('the draft page stacks its panels and every button still works', async ({ browser }) => {
    const phone = await newPage(browser, { width: 390, height: 844 });
    const id = await describeIt(phone, LEAVE);
    await expect(phone.getByTestId('app-draft-page')).toHaveAttribute('data-state', 'ready', {
      timeout: 60_000,
    });
    const panels = phone.getByTestId('panels');
    for (const t of ['Form: Leave request', 'Journey', 'Who does what', 'Cards and screens'])
      await expect(panels.getByText(t, { exact: true })).toBeVisible();
    // stacked: one column, no sideways scrolling
    const xs = await panels
      .locator(':scope > *')
      .evaluateAll((els) => els.map((e) => e.getBoundingClientRect().x));
    expect(new Set(xs.map((x) => Math.round(x))).size).toBe(1);
    expect(await phone.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(
      true,
    );
    for (const b of ['discard', 'tweak', 'open-journey', 'make-live']) {
      const box = await phone.getByTestId(b).boundingBox();
      expect(box, b).not.toBeNull();
      expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(391);
    }
    // an answer, Tweak and the discard dialog all work at this width
    await phone.getByTestId('question-approver:s2').getByRole('combobox').selectOption('admin');
    await expect(phone.getByTestId('answered-approver:s2')).toContainText('Admins');
    await phone.getByTestId('tweak').click();
    await expect(phone.getByRole('dialog', { name: 'Tweak' })).toBeVisible();
    await phone.keyboard.press('Escape');
    await phone.getByTestId('discard').click();
    await phone.getByTestId('discard-confirm').click();
    await expect(phone).toHaveURL(/\/apps\/describe$/);
    const left = await q('SELECT 1 FROM app_drafts WHERE id=$1', [id]);
    expect(left).toHaveLength(0);
    await phone.context().close();
  });

  for (const width of [1280, 375]) {
    test(`both pages fit ${width} px: no sideways scroll, the buttons are reachable, screenshots`, async ({
      browser,
    }, testInfo) => {
      const view = await newPage(browser, { width, height: width === 375 ? 812 : 900 });
      const noSideways = () =>
        view.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
      await view.goto('/apps/describe');
      await expect(view.getByRole('heading', { name: 'What should the app do?' })).toBeVisible();
      await view.getByTestId('example-quote').click();
      expect(await noSideways()).toBe(true);
      for (const b of ['from-template', 'draft-the-app']) {
        const box = await view.getByTestId(b).boundingBox();
        expect(box, b).not.toBeNull();
        expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(width + 1);
      }
      await view.screenshot({ path: testInfo.outputPath(`first-page-${width}.png`), fullPage: true });
      const id = await describeIt(view, LEAVE);
      await expect(view.getByTestId('app-draft-page')).toHaveAttribute('data-state', 'ready', {
        timeout: 60_000,
      });
      expect(await noSideways()).toBe(true);
      for (const b of ['discard', 'tweak', 'open-journey', 'make-live']) {
        const box = await view.getByTestId(b).boundingBox();
        expect(box, b).not.toBeNull();
        expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(width + 1);
      }
      await view.screenshot({ path: testInfo.outputPath(`draft-page-${width}.png`), fullPage: true });
      await discardViaApi(id);
      await view.context().close();
    });
  }
});

test('the page help and the user guide describe the feature and its limits honestly', async () => {
  await page.goto('/apps/describe');
  await page.getByTestId('page-help-button').click();
  const panel = page.getByTestId('page-help');
  await expect(panel).toContainText('Describe an app');
  await expect(panel).toContainText('Nothing is live until you press Make it live.');
  await expect(panel).toContainText('A step cannot choose its path from a form answer.');
  await expect(panel).toContainText('never "the manager of this person"');
  await expect(panel).toContainText('There is no calendar step');
  await expect(panel).toContainText('Guildwise cannot do this part yet');
  await page.goto(`/apps/describe/${leaveId}`);
  await page.getByTestId('page-help-button').click();
  await expect(page.getByTestId('page-help')).toContainText('Describe an app');
  const guide = readFileSync(join(ROOT, 'docs/USER-GUIDE.md'), 'utf8');
  const at = guide.indexOf('### 4.33a Describe an app');
  expect(at).toBeGreaterThan(0);
  const section = guide.slice(at, guide.indexOf('\n### ', at + 10));
  expect(section).toContain('Make it live');
  expect(section).toContain('Guildwise cannot do this part yet');
  expect(section).toMatch(/manager of this person/);
  expect(section).toMatch(/calendar/);
});

test('a Member and an Admin who owns no project do not see the button; the server refuses them', async ({
  browser,
}) => {
  await deleteMailFor(MEM.email);
  await deleteMailFor(ADM.email);
  const people: { who: typeof MEM; role: string; ctx?: APIRequestContext }[] = [
    { who: MEM, role: 'member' },
    { who: ADM, role: 'admin' },
  ];
  for (const p of people) {
    const inv = await api.post('/api/org/invitations', { data: { email: p.who.email, role: p.role } });
    expect(inv.ok(), await inv.text()).toBeTruthy();
    const mail = await waitForMail(p.who.email);
    const token = /\/invite\/([A-Za-z0-9_-]+)/.exec(mail.text)?.[1] as string;
    expect(token).toBeTruthy();
    const ctx = await request.newContext({ baseURL: BASE_URL, extraHTTPHeaders: { Origin: BASE_URL } });
    const acc = await ctx.post(`/api/invitations/${token}/accept`, {
      data: { displayName: p.who.name, password: p.who.password },
    });
    expect(acc.status(), await acc.text()).toBe(201);
    p.ctx = await apiAs(p.who.email, p.who.password);
  }
  const [mem, adm] = people.map((p) => p.ctx as APIRequestContext) as [APIRequestContext, APIRequestContext];

  // An invited Admin joins the project as its owner, so they may describe an app; as a manager of the project only (an
  // Admin who owns no project) they may not.
  const admView = await newPage(browser, { width: 1280, height: 900 }, adm);
  await admView.goto('/journeys');
  await expect(admView.getByTestId('describe-app')).toBeVisible();
  await admView.context().close();
  const admUser = (await (await adm.get('/api/auth/me')).json()).user.id as string;
  const demoted = await q(
    "UPDATE project_members SET role='manager' WHERE project_id=$1 AND user_id=$2 AND role='owner' RETURNING 1",
    [projectId, admUser],
  );
  expect(demoted).toHaveLength(1);

  for (const who of [mem, adm]) {
    const view = await newPage(browser, { width: 1280, height: 900 }, who);
    await view.goto('/journeys');
    await expect(view.getByRole('heading', { name: 'Journeys', level: 1 })).toBeVisible();
    await expect(view.getByTestId('describe-app')).toHaveCount(0);
    await view.goto('/forms');
    await expect(view.getByRole('heading', { name: 'Forms', level: 1 })).toBeVisible();
    await expect(view.getByTestId('describe-app')).toHaveCount(0);
    await view.context().close();
  }

  // the Member is refused every draft action, including Make it live on the owner's draft
  expect((await mem.get('/api/app-drafts')).status()).toBe(403);
  expect((await mem.post('/api/app-drafts', { data: { description: LEAVE, projectId } })).status()).toBe(403);
  const leave = await getDraft(leaveId);
  expect(
    (await mem.post(`/api/app-drafts/${leaveId}/live`, { data: { version: leave.version } })).status(),
  ).toBe(403);
  // an Admin who does not own the project cannot draft into it
  const admStart = await adm.post('/api/app-drafts', { data: { description: LEAVE, projectId } });
  expect([403, 404]).toContain(admStart.status());
  // and nobody else's draft is visible to an Admin
  expect((await adm.get(`/api/app-drafts/${leaveId}`)).status()).toBe(404);
  const rows = await q<{ n: string }>(
    'SELECT count(*) n FROM app_drafts d JOIN users u ON u.id=d.user_id WHERE d.org_id=$1 AND lower(u.email) IN ($2,$3)',
    [orgId, MEM.email.toLowerCase(), ADM.email.toLowerCase()],
  );
  expect(Number(rows[0]?.n)).toBe(0);
});

test('the old paths still work: a form is created and published, and a journey is created, outside Describe an app', async () => {
  const def = {
    schemaVersion: (await (await api.get(`/api/forms/${leaveLive.formId}`)).json()).definition.schemaVersion,
    settings: {
      title: 'Plain intake',
      description: '',
      logo: null,
      answersDestination: { connectionId: storageId, folder: 'Forms/{form}', name: '{date}-{submission}' },
      confirmationText: 'Thanks.',
    },
    fields: [{ type: 'short_text', id: 'name', label: 'Name', required: true }],
  };
  const made = await api.post('/api/forms', { data: { definition: def } });
  expect(made.status(), await made.text()).toBe(201);
  const formId = (await made.json()).id as string;
  const pub = await api.post(`/api/forms/${formId}/publish`);
  expect(pub.ok(), await pub.text()).toBeTruthy();
  expect(await published(formId)).toBe('published');
  const list = (await (await api.get('/api/journey-templates')).json()).items as Array<{ id: string }>;
  const j = await api.post('/api/journeys', { data: { projectId, templateId: list[0]?.id } });
  expect(j.status(), await j.text()).toBe(201);
  expect(await journeyRows((await j.json()).id)).toBe(1);
});
