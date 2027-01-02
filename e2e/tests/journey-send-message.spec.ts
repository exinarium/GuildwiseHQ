import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { type APIRequestContext, type Browser, expect, type Page, request, test } from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { pool, q, waitFor } from '../support/db.ts';
import { ADMIN, BASE_URL, DATABASE_URL, E2E_DIR, paths, ROOT, runEmail } from '../support/env.ts';
import { runMailDetail, waitForMail } from '../support/mail.ts';
import { killRunner, pairRunner, startRunner } from '../support/runner.ts';

// APP-6, the "Send a message" journey step: one e-mail to the person who filled in the public form that started the run.
// The owner sets and confirms the reply address; a visitor fills in the form; a reviewer approves on the Desk (or the step
// is automatic); the message lands in the test mailbox with the organization's name, the Reply-To, the one link and the
// answers as plain text. Also: approving twice sends once, a stopped message sends nothing, the step has no recipient key,
// the link is https only, the address is encrypted on the run and gone when the run ends, and the history shows it masked.
test.describe.configure({ mode: 'default' });

const RUN = randomUUID().slice(0, 8);
const OWNER = {
  email: runEmail(`msgown${RUN}`),
  name: `E2E Sender ${RUN}`,
  password: 'sender-password-12345',
};
const REPLY = runEmail(`firmreply${RUN}`);
// per run: a worker restarted after a failure makes a new owner, whose pairing code a home linked to the old one refuses
const HOME = paths.runnerHome(`journey-send-message-${RUN}`);
const FOLDER = join(E2E_DIR, 'journey-send-message-local');
const LINK = 'https://cal.example.com/firm/interview';
// answers that try to add headers, links and HTML
const EVIL_NAME = `Jane${RUN}\r\nBcc: attacker@evil.test <b>bold</b> http://evil.test/x`;

let api: APIRequestContext;
let page: Page;
let storageId = '';
let projectId = '';
let formId = '';
let publicId = '';
let orgName = '';

const newPage = async (browser: Browser) =>
  (
    await browser.newContext({
      storageState: await api.storageState(),
      viewport: { width: 1280, height: 900 },
    })
  ).newPage();

const sendStep = (extra: Record<string, unknown> = {}) => ({
  kind: 'send_message',
  id: 'thanks',
  label: 'Thank the applicant',
  formId,
  emailField: 'email_addr',
  fields: ['full_name', 'notes'],
  subject: 'Thanks {answer.full_name}',
  body: 'Dear {answer.full_name},\n\nYou wrote: {answer.notes}\n\n{org.name}',
  link: { url: LINK, label: 'Book a time' },
  ...extra,
});
const journeyWith = async (name: string, extra: Record<string, unknown> = {}) => {
  const r = await api.post('/api/journeys', {
    data: {
      projectId,
      definition: {
        name,
        recordType: 'client',
        firstStepId: 'thanks',
        steps: [sendStep(extra), { kind: 'wait', id: 'done', label: 'Decide' }],
        handoffs: [{ id: 'h1', from: 'thanks', to: 'done' }],
      },
    },
  });
  expect(r.status(), await r.text()).toBe(201);
  return (await r.json()).id as string;
};
const point = async (journeyId: string) =>
  expect(
    (await api.put(`/api/forms/${formId}/start-target`, { data: { kind: 'journey', journeyId } })).status(),
  ).toBe(200);
const codes = async (journeyId: string) =>
  ((await (await api.get(`/api/journeys/${journeyId}`)).json()).validation.errors as any[]).map(
    (e) => e.code,
  );

let replyConfirmed = false;
/** The owner sets the reply address and confirms it from the mailed link. */
async function confirmReplyAddress(whilePending: () => Promise<void> = async () => {}) {
  const put = await api.put('/api/org/reply-address', { data: { address: REPLY } });
  expect(put.status(), await put.text()).toBe(200);
  await whilePending();
  const mail = await waitForMail(REPLY, 30_000);
  const token = new URL(
    /https?:\/\/\S+confirm-reply-address\?\S+/.exec(mail.text)?.[0] as string,
  ).searchParams.get('token');
  expect(token).toBeTruthy();
  const ok = await (await request.newContext({ baseURL: BASE_URL })).post(
    '/api/public/reply-address/confirm',
    {
      headers: { origin: BASE_URL },
      data: { token },
    },
  );
  expect(ok.status(), await ok.text()).toBe(200);
  replyConfirmed = true;
}
/** Later tests need the confirmed address also when a worker restarted after a failure made a new owner. */
const ensureReplyAddress = async () => {
  if (!replyConfirmed) await confirmReplyAddress();
};

/** A visitor fills the published form in a browser. */
async function visit(browser: Browser, address: string, name: string, notes = 'Hello there') {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const v = await ctx.newPage();
  await v.goto(`/f/${publicId}`);
  await expect(v.getByTestId('form-submit')).toBeVisible();
  await v.getByLabel('Your name').fill(name);
  await v.getByLabel('Your e-mail').fill(address);
  await v.getByLabel('Notes').fill(notes);
  await v.waitForTimeout(3500); // the form's minimum fill time
  await v.getByTestId('form-submit').click();
  await expect(v.getByTestId('form-confirmation')).toBeVisible({ timeout: 30_000 });
  await ctx.close();
}
const messageFor = (journeyId: string, status?: string) =>
  waitFor(
    'journey message',
    async () =>
      (await q(
        `SELECT m.* FROM journey_messages m JOIN journey_instances i ON i.id=m.instance_id WHERE i.journey_id=$1 ${status ? 'AND m.status=$2' : ''} ORDER BY m.created_at`,
        status ? [journeyId, status] : [journeyId],
      )) as any[],
    (r) => r.length > 0,
    60_000,
  ).then((r) => r[0]);

test.beforeAll(async ({ browser }) => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  await inviteAndAccept(admin, OWNER);
  execFileSync('pnpm', ['--filter', '@aom/server', 'exec', 'tsx', `${ROOT}/e2e/support/provision-ceo.ts`], {
    cwd: ROOT,
    env: { ...process.env, DATABASE_URL, AOM_NO_LEAN_TEAM: 'true' },
    stdio: 'pipe',
  });
  api = await apiAs(OWNER.email, OWNER.password);
  orgName = (await (await api.get('/api/org')).json()).name as string;
  const proj = await api.post('/api/projects', { data: { key: 'MSG', name: 'Hiring' } });
  expect(proj.status(), await proj.text()).toBe(201);
  projectId = (await proj.json()).project.id;

  const code = (await (await api.post('/api/workstations/pairing-codes', { data: {} })).json())
    .code as string;
  pairRunner(BASE_URL, code, 'Message Box', HOME);
  startRunner({}, HOME);
  const ws = await waitFor(
    'runner connected',
    async () => (await (await api.get('/api/workstations')).json()).workstations as any[],
    (w) => w[0]?.connected === true,
    30_000,
  );
  const workstationId = ws[0].id as string;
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

  const def = {
    schemaVersion: 1,
    settings: {
      title: 'Apply',
      description: '',
      logo: null,
      answersDestination: { connectionId: storageId, folder: 'Forms/{form}', name: '{date}-{submission}' },
      confirmationText: 'Thanks.',
    },
    fields: [
      { type: 'short_text', id: 'full_name', label: 'Your name', required: true },
      { type: 'email', id: 'email_addr', label: 'Your e-mail', required: true },
      { type: 'short_text', id: 'notes', label: 'Notes', required: false },
    ],
  };
  const made = await api.post('/api/forms', { data: { definition: def } });
  expect(made.status(), await made.text()).toBe(201);
  formId = (await made.json()).id as string;
  const pub = await api.post(`/api/forms/${formId}/publish`);
  expect(pub.ok(), await pub.text()).toBeTruthy();
  publicId = (await pub.json()).publicId as string;
});

test.afterAll(async () => {
  killRunner('SIGTERM', HOME);
  await page?.context().close();
  await pool.end();
});

test('the step has no recipient, takes only one https link and refuses text with a web address', async () => {
  const bad = async (extra: Record<string, unknown>) => {
    const r = await api.post('/api/journeys', {
      data: {
        projectId,
        definition: {
          name: 'Refused',
          recordType: 'client',
          firstStepId: 'thanks',
          steps: [sendStep(extra)],
          handoffs: [],
        },
      },
    });
    expect(r.status(), JSON.stringify(extra)).toBe(400);
  };
  await bad({ to: 'attacker@evil.test' });
  await bad({ recipient: 'attacker@evil.test' });
  await bad({ link: { url: 'http://cal.example.com/x', label: '' } });
  await bad({ link: { url: 'javascript:alert(1)', label: '' } });
  await bad({ link: { url: 'https://cal.example.com/{answer.full_name}', label: '' } });
  await bad({ body: 'Book at https://evil.test/x' });
  await bad({ body: 'Hi {answer.other}' });
});

test('go-live needs a confirmed reply address: it is requested, confirmed from the mailed link, and the designer reason goes away', async () => {
  const j = await journeyWith('Reply gate');
  expect(await codes(j)).toContain('no_reply_address');
  await confirmReplyAddress(async () => {
    expect(await codes(j)).toContain('no_reply_address'); // pending is not enough
  });
  expect(await codes(j)).not.toContain('no_reply_address');
  expect(await codes(j)).not.toContain('mail_not_configured');
  const state = await (await api.get('/api/org/reply-address')).json();
  expect(state).toMatchObject({ address: REPLY, verified: true });
});

test('review mode: the reviewer approves on the Desk and the message reaches the mailbox; a second approval sends nothing', async ({
  browser,
}) => {
  test.setTimeout(240_000);
  await ensureReplyAddress();
  const j = await journeyWith('Review journey');
  await point(j);
  const to = runEmail(`cand${RUN}`);
  await visit(browser, to, EVIL_NAME, 'I like <i>cats</i> at https://cats.example.org');
  const msg = await messageFor(j, 'review');
  expect(await runMailDetail(to)).toHaveLength(0); // nothing is sent before a person decides

  // the address is encrypted on the run and absent from the rows of the message, the events and the Desk
  const contact = (await q('SELECT c::text AS x FROM journey_run_contacts c WHERE instance_id=$1', [
    msg.instance_id,
  ])) as any[];
  expect(contact).toHaveLength(1);
  expect(contact[0].x).not.toContain(to);
  for (const table of ['journey_messages', 'events', 'desk_items', 'form_starts']) {
    const dump = await q(`SELECT t::text AS x FROM ${table} t`);
    expect(dump.map((r: any) => r.x).join('\n'), table).not.toContain(to);
  }

  // the Desk item shows the finished text with the masked address
  expect(msg.desk_item_id, 'the review waits on the Desk').toBeTruthy();
  await page.goto('/desk');
  const row = page.getByTestId(`desk-card-${msg.desk_item_id}`);
  await row.click();
  await expect(row).toHaveAttribute('aria-current', 'true');
  const item = page.getByTestId('desk-item-pane').getByTestId('journey-message-desk-item');
  await expect(item, 'the Desk item shows the message to read').toBeVisible({ timeout: 15_000 });
  const view = await (await api.get(`/api/journey-messages/${msg.id}`)).json();
  const hash = view.preview.contentHash as string;
  await expect(item.getByTestId('journey-message-to')).toHaveText(/\*\*\*@/);
  await expect(item.getByTestId('journey-message-to')).not.toContainText(to);
  await expect(item.getByTestId('journey-message-reply-to')).toHaveText(REPLY);
  await expect(item.getByTestId('journey-message-from')).toContainText(orgName);
  await expect(item.getByTestId('journey-message-subject')).toContainText(`Thanks Jane${RUN}`);
  await expect(item.getByTestId('journey-message-text')).toContainText(`Dear Jane${RUN}`);
  // the answers are shown as text, never as markup or a link
  await expect(item.getByTestId('journey-message-text')).toContainText('<i>cats</i>');
  await expect(item.locator('i, b')).toHaveCount(0);
  // the one link is shown as plain text "label: url", not as something to click
  await expect(item.getByTestId('journey-message-link')).toHaveText(`Book a time: ${LINK}`);
  await expect(item.getByTestId('journey-message-link-url')).toHaveText(LINK);
  await expect(item.locator('a[href^="https://cal.example.com"]')).toHaveCount(0);
  await item.getByTestId('journey-message-send').click();
  const mail = await waitForMail(to, 60_000);
  expect(mail.subject).toContain('Thanks Jane');
  // once decided, the pane offers no second Send
  await expect(item.getByTestId('journey-message-send')).toHaveCount(0, { timeout: 15_000 });
  const again = await api.post(`/api/journey-messages/${msg.id}/send`, { data: { contentHash: hash } });
  expect(again.status(), await again.text()).toBeLessThan(500);
  await new Promise((r) => setTimeout(r, 4000));
  const all = await runMailDetail(to);
  expect(all).toHaveLength(1);
  const m = all[0] as (typeof all)[number];
  expect(m.fromName).toContain(orgName);
  expect(m.replyTo).toEqual([REPLY]);
  // the placeholders are filled from the picked answers and the organization
  expect(m.text).toContain(`Dear Jane${RUN}`);
  expect(m.text).toContain('You wrote: I like');
  expect(m.text).toContain(orgName);
  expect(m.text).toContain(LINK);
  expect(m.text.match(/https:\/\/cal\.example\.com/g)).toHaveLength(1);
  // the answers are plain text: no mail header was added, no second link, no markup
  expect(m.raw.split(/\r?\n\r?\n/)[0]).not.toMatch(/^bcc:/im);
  expect(m.raw).not.toContain('attacker@evil.test\r\n');
  expect(m.html).not.toContain('<b>bold</b>');
  expect(m.html).not.toContain('<i>cats</i>');
  expect(m.html).not.toMatch(/href="https?:\/\/(evil|cats)\./);
  expect(m.text).not.toMatch(/https?:\/\/(evil|cats)\.[a-z.]+\/?/);

  // the history: sent and accepted, masked address only
  await waitFor(
    'accepted',
    async () => (await q('SELECT status FROM journey_messages WHERE id=$1', [msg.id]))[0] as any,
    (r) => r.status === 'accepted',
    30_000,
  );
  await page.goto(`/journeys/instances/${msg.instance_id}`);
  const line = page.getByTestId('journey-history-message');
  await expect(line).toContainText('accepted by the mail server');
  await expect(line).toContainText('Review first');
  await expect(line).toContainText('approved by');
  await expect(line).toContainText('***@');
  await expect(page.locator('body')).not.toContainText(to);
});

test('automatic mode: the message goes out once by itself, and the address is deleted when the run is cancelled', async ({
  browser,
}) => {
  test.setTimeout(240_000);
  await ensureReplyAddress();
  const j = await journeyWith('Automatic journey', { mode: 'automatic' });
  await point(j);
  const to = runEmail(`auto${RUN}`);
  await visit(browser, to, 'Robin');
  const mail = await waitForMail(to, 90_000);
  expect(mail.subject).toBe('Thanks Robin');
  await new Promise((r) => setTimeout(r, 4000));
  expect(await runMailDetail(to)).toHaveLength(1);
  const msg = await messageFor(j);
  expect(msg.mode).toBe('automatic');

  const inst = msg.instance_id as string;
  expect((await q('SELECT 1 FROM journey_run_contacts WHERE instance_id=$1', [inst])).length).toBe(1);
  const cancel = await api.post(`/api/journey-instances/${inst}/cancel`);
  expect(cancel.ok(), await cancel.text()).toBeTruthy();
  await waitFor(
    'contact deleted',
    async () => (await q('SELECT 1 FROM journey_run_contacts WHERE instance_id=$1', [inst])) as any[],
    (r) => r.length === 0,
    30_000,
  );
});

test('review mode: stopping a message sends nothing and the history says so', async ({ browser }) => {
  test.setTimeout(240_000);
  await ensureReplyAddress();
  const j = await journeyWith('Stop journey');
  await point(j);
  const to = runEmail(`stop${RUN}`);
  await visit(browser, to, 'Sam');
  const msg = await messageFor(j, 'review');
  const stop = await api.post(`/api/journey-messages/${msg.id}/stop`, { data: {} });
  expect(stop.status(), await stop.text()).toBe(200);
  await new Promise((r) => setTimeout(r, 4000));
  expect(await runMailDetail(to)).toHaveLength(0);
  expect((await q('SELECT status FROM journey_messages WHERE id=$1', [msg.id]))[0]).toMatchObject({
    status: 'stopped',
  });
  await page.goto(`/journeys/instances/${msg.instance_id}`);
  await expect(page.getByTestId('journey-history-message')).toContainText('Stopped, not sent');
});

test('review mode without a link: the Desk pane shows no link, and Stop on the Desk sends nothing', async ({
  browser,
}) => {
  test.setTimeout(240_000);
  await ensureReplyAddress();
  const j = await journeyWith('No link journey', { link: null });
  await point(j);
  const to = runEmail(`nolink${RUN}`);
  await visit(browser, to, 'Kim');
  const msg = await messageFor(j, 'review');
  expect(msg.desk_item_id, 'the review waits on the Desk').toBeTruthy();
  await page.goto('/desk');
  const row = page.getByTestId(`desk-card-${msg.desk_item_id}`);
  await row.click();
  await expect(row).toHaveAttribute('aria-current', 'true');
  const item = page.getByTestId('desk-item-pane').getByTestId('journey-message-desk-item');
  await expect(item).toBeVisible({ timeout: 15_000 });
  await expect(item.getByTestId('journey-message-subject')).toHaveText('Thanks Kim');
  await expect(item.getByTestId('journey-message-to')).toHaveText(/\*\*\*@/);
  await expect(item.getByTestId('journey-message-link')).toHaveCount(0);
  await expect(item.getByTestId('journey-message-send')).toBeEnabled();
  await item.getByTestId('journey-message-stop').click();
  // the decision resolves the Desk item: it leaves the list
  await expect(row).toHaveCount(0, { timeout: 15_000 });
  await waitFor(
    'stopped',
    async () => (await q('SELECT status FROM journey_messages WHERE id=$1', [msg.id]))[0] as any,
    (r) => r.status === 'stopped',
    30_000,
  );
  await new Promise((r) => setTimeout(r, 4000));
  expect(await runMailDetail(to)).toHaveLength(0);
  await page.goto(`/journeys/instances/${msg.instance_id}`);
  await expect(page.getByTestId('journey-history-message')).toContainText('Stopped, not sent');
});
