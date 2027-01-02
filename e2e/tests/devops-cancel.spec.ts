import { existsSync, readFileSync } from 'node:fs';
import {
  type APIRequestContext,
  type Browser,
  expect,
  type Locator,
  type Page,
  request,
  test,
} from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { q, waitFor } from '../support/db.ts';
import { ADMIN, BASE_URL, IN_AGENT_SESSION, LOCAL_APPROVAL_REASON, paths, runEmail } from '../support/env.ts';
import { deleteMailFor, waitForMail } from '../support/mail.ts';
import {
  addRepoRoot,
  denyHeld,
  grantDevops,
  killRunner,
  pairRunner,
  startRunner,
} from '../support/runner.ts';
import { stepUp } from '../support/step-up.ts';
import { expandWorkstation, expectNotOnDesk, openDeskItem } from '../support/ui.ts';

// Cancel and Retry of a DevOps request. Each request here asks to "delete ..." something, which needs a yes: it never
// runs on its own. It waits either for an approval (needs_approval, with a Desk item) or, on a workstation where DevOps
// is not granted yet, in the queue while every dispatch is refused (a stuck request). Both are open, so Cancel applies.
// An authorised user cancels it (Desk, card page, DevOps requests list, approvals page): the request is `cancelled` with
// who/when/where, its Desk items close, it is never dispatched again and the workstation takes the durable
// `devops.cancel` on its next poll. Retry runs the same request again as a new attempt in a new shift that approves
// nothing. A Member without the right gets 403, an outsider 404.
// Standalone: its own Owner, a paired mock workstation with a runner process, a Member invited by mail.
// The tests tagged @ui need the browser; the others use the API, the database and the runner log only.
test.describe.configure({ mode: 'serial' });

const OWNER = { email: 'canceller@e2e.test', name: 'E2E Canceller', password: 'canceller-password-12345' };
const MEM = { email: runEmail('cancelmem'), name: 'E2E CancelMem', password: 'cancelmem-password-12345' };
const HOME = paths.runnerHome('devops-cancel');
const WS = 'Cancel Box';
const SPEC = {
  context: 'The toy project needs a feature.',
  requirements: 'Add the thing.',
  acceptanceCriteria: ['It works'],
  affectedAreas: 'index.js',
  constraints: 'None',
  testPlan: 'Run the tests',
};
const TAIL = 'Nothing more runs for this request; Retry asks again.';

let api: APIRequestContext;
let member: APIRequestContext;
let workstationId: string;
let cardId: string;
let cardRef: string;

interface RequestRow {
  id: string;
  status: string;
  attempt: number;
  cancelled_by_name: string | null;
  cancelled_by_kind: string | null;
  cancel_source: string | null;
  cancelled_at: Date | null;
  shift_id: string | null;
  approval: { deskItemId?: string; resolution?: string | null } | null;
}
const requestById = async (id: string) =>
  (
    await q<RequestRow>(
      `SELECT id, status, attempt, cancelled_by_name, cancelled_by_kind, cancel_source, cancelled_at, shift_id, approval
         FROM devops_requests WHERE id=$1`,
      [id],
    )
  )[0] as RequestRow;

/** Bodies of the messages posted on a thread (a request thread or a card's thread), oldest first. */
const threadBodies = async (threadId: string) =>
  (
    await q<{ body: string }>(
      `SELECT payload->>'body' AS body FROM events
        WHERE type='ThreadMessagePosted' AND payload->>'threadId'=$1 ORDER BY seq`,
      [threadId],
    )
  ).map((m) => m.body);
const requestThread = async (id: string) =>
  (await q<{ thread_id: string }>('SELECT thread_id FROM devops_requests WHERE id=$1', [id]))[0]
    ?.thread_id as string;

/** The shifts dispatched for a request, oldest first. */
const dispatchedShifts = async (id: string) =>
  q<{ shift_id: string }>(
    `SELECT payload->>'shiftId' AS shift_id FROM events
      WHERE type='DevOpsShiftDispatched' AND payload->>'requestId'=$1 ORDER BY seq`,
    [id],
  );
const openDeskItems = (id: string) =>
  q(`SELECT 1 FROM desk_items WHERE status='open' AND data->>'devopsRequestId'=$1`, [id]);

/**
 * DevOps on the workstation is parked: a dispatch was refused there (DevOps not granted yet) and the server holds its
 * DevOps work until the grant or the next probe (minutes later).
 */
const parked = async () =>
  (await q('SELECT 1 FROM devops_parks WHERE workstation_id=$1 AND resumed_at IS NULL', [workstationId]))
    .length > 0;

/**
 * The request waits for a yes after `n` dispatches: it asks for an approval, or its dispatch was refused on the
 * workstation and it stays in the queue (on a parked workstation it waits there without a new dispatch). It never runs
 * on its own.
 */
async function waitsForYes(id: string, attempt: number, n = 1): Promise<RequestRow> {
  return waitFor(
    `request ${id.slice(0, 8)} attempt ${attempt} waits for a yes`,
    async () => ({
      r: await requestById(id),
      shifts: (await dispatchedShifts(id)).length,
      parked: await parked(),
    }),
    ({ r, shifts, parked }) =>
      r.attempt === attempt &&
      (shifts >= n || parked) &&
      (r.status === 'needs_approval' || (r.status === 'queued' && r.shift_id === null)),
    90_000,
  ).then((x) => {
    expect(['done', 'running']).not.toContain(x.r.status);
    return x.r;
  });
}

async function askDevops(summary: string, card?: string): Promise<string> {
  const res = await api.post('/api/devops/requests', {
    data: { workstationId, summary, ...(card ? { cardId: card } : {}) },
  });
  expect(res.status(), await res.text()).toBe(201);
  return (await res.json()).request.id as string;
}

const cancel = (as: APIRequestContext, id: string, source = 'desk') =>
  as.post(`/api/devops/requests/${id}/cancel`, { data: { source } });
const retry = (as: APIRequestContext, id: string, source = 'list') =>
  as.post(`/api/devops/requests/${id}/retry`, { data: { source } });
const actionsOf = async (as: APIRequestContext, id: string) =>
  (await (await as.get(`/api/devops/requests/${id}`)).json()).request.actions;

/** The workstation acknowledged the durable `devops.cancel` of this attempt: it ran on the runner's poll. */
const runnerTookCancel = (requestId: string, attempt: number) =>
  waitFor(
    `the workstation took the cancel of ${requestId.slice(0, 8)} (attempt ${attempt})`,
    () =>
      q<{ status: string; payload: { by: string } }>(
        `SELECT status, payload FROM runner_commands
          WHERE workstation_id=$1 AND type='devops.cancel' AND payload->>'requestId'=$2
            AND (payload->>'attempt')::int=$3`,
        [workstationId, requestId, attempt],
      ),
    (r) => r.length === 1 && r[0]?.status === 'done',
    30_000,
  );

const runnerLog = () => (existsSync(`${HOME}.out.log`) ? readFileSync(`${HOME}.out.log`, 'utf8') : '');
const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));

test.afterAll(() => killRunner('SIGTERM', HOME));

test('setup: an Owner with a paired mock workstation, its DevOps engineer and a card', async () => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  await inviteAndAccept(admin, OWNER);
  api = await apiAs(OWNER.email, OWNER.password);
  const code = (await (await api.post('/api/workstations/pairing-codes', { data: {} })).json())
    .code as string;
  pairRunner(BASE_URL, code, WS, HOME);
  startRunner({}, HOME);
  const ws = await waitFor(
    'the workstation is paired',
    async () =>
      (
        (await (await api.get('/api/workstations')).json()).workstations as Array<{
          id: string;
          name: string;
        }>
      ).find((w) => w.name === WS),
    (w) => !!w,
    30_000,
  );
  workstationId = ws?.id as string;
  await waitFor(
    'the DevOps engineer uses the mock runtime',
    async () =>
      (
        (await (await api.get('/api/agents')).json()).agents as Array<{
          isDevops: boolean;
          workstationId: string;
          runtime: string;
        }>
      ).find((a) => a.isDevops && a.workstationId === workstationId),
    (a) => a?.runtime === 'mock',
    30_000,
  );
  const proj = await api.post('/api/projects', { data: { key: 'DVC', name: 'DevOps cancel project' } });
  expect(proj.status(), await proj.text()).toBe(201);
  const projectId = (await proj.json()).project.id as string;
  const add = await api.post(`/api/projects/${projectId}/repos`, {
    data: { name: 'toy', remoteUrl: paths.origin, workingBranch: 'main' },
  });
  expect(add.status(), await add.text()).toBe(201);
  const repoId = (await add.json()).repos[0].id as string;
  const card = await api.post('/api/cards', {
    data: {
      projectId,
      repoId,
      title: 'Card with a DevOps request to cancel',
      cardType: 'feature',
      completionAction: 'merge',
      fields: SPEC,
      specify: true,
    },
  });
  expect(card.status(), await card.text()).toBe(201);
  cardRef = (await card.json()).card.ref as string;
  cardId = (await q<{ id: string }>('SELECT id FROM cards WHERE ref=$1', [cardRef]))[0]?.id as string;
});

let first: string; // cancelled, then retried, then cancelled again

test('AC1/AC6: cancelling a waiting request records who, when and where, closes its Desk items, the workstation takes it within one poll and it is never dispatched again; a second cancel is a no-op', async () => {
  const id = await askDevops('delete the stale build cache folder');
  first = id;
  await waitsForYes(id, 1);
  expect(await actionsOf(api, id)).toMatchObject({ cancel: true, retry: false });

  const res = await cancel(api, id, 'desk');
  expect(res.status(), await res.text()).toBe(200);
  const body = await res.json();
  expect(body).toMatchObject({ changed: true, request: { status: 'cancelled' } });
  expect(body.request.actions).toMatchObject({ cancel: false, retry: true });
  expect(body.request.cancelled.byName).toBe(OWNER.name);

  const r = await requestById(id);
  expect(r).toMatchObject({
    status: 'cancelled',
    cancelled_by_name: OWNER.name,
    cancelled_by_kind: 'user',
    cancel_source: 'desk',
    attempt: 1,
    shift_id: null,
  });
  expect(r.cancelled_at).not.toBeNull();
  if (r.approval) expect(r.approval.resolution).toBe('cancelled');
  expect(await openDeskItems(id)).toHaveLength(0);
  const ev = await q<{ payload: { source: string; by: { name: string; kind: string } } }>(
    `SELECT payload FROM events WHERE type='DevOpsRequestCancelled' AND payload->>'requestId'=$1`,
    [id],
  );
  expect(ev).toHaveLength(1);
  expect(ev[0]?.payload).toMatchObject({ source: 'desk', by: { name: OWNER.name, kind: 'user' } });
  expect(await threadBodies(await requestThread(id))).toContain(
    `Cancelled by ${OWNER.name} (from the Desk). ${TAIL}`,
  );

  // the workstation takes the cancel within one poll
  const cmd = await runnerTookCancel(id, 1);
  expect(cmd[0]?.payload.by).toBe(OWNER.name);
  // and nothing asks about the request again: no new dispatch, no "still waits for your yes"
  const shifts = (await dispatchedShifts(id)).length;
  const log = runnerLog().length;
  await sleep(10_000);
  expect((await dispatchedShifts(id)).length).toBe(shifts);
  expect(runnerLog().slice(log)).not.toContain('still waits for your yes');
  expect((await requestById(id)).status).toBe('cancelled');

  // a second cancel is a clear no-op, not an error
  const again = await cancel(api, id, 'list');
  expect(again.status(), await again.text()).toBe(200);
  const second = await again.json();
  expect(second.changed).toBe(false);
  expect(second.message).toBe(`This request is already cancelled (by ${OWNER.name}).`);
  expect(
    await q(`SELECT 1 FROM events WHERE type='DevOpsRequestCancelled' AND payload->>'requestId'=$1`, [id]),
  ).toHaveLength(1);
  expect(
    await q(
      `SELECT 1 FROM runner_commands WHERE workstation_id=$1 AND type='devops.cancel' AND payload->>'requestId'=$2`,
      [workstationId, id],
    ),
  ).toHaveLength(1);
});

test('AC4/AC5: Retry runs the same request as attempt 2 in a new shift, approves nothing and keeps the history', async () => {
  const id = first;
  const before = await dispatchedShifts(id);
  const res = await retry(api, id, 'list');
  expect(res.status(), await res.text()).toBe(200);
  expect((await res.json()).message).toBe('Retrying: a new DevOps shift starts for this request.');

  const r = await waitsForYes(id, 2, before.length + 1);
  // the same request row, a new shift; nothing approved by the retry
  expect(r.approval?.resolution ?? null).toBeNull();
  expect(await q(`SELECT 1 FROM devops_requests WHERE thread_id=$1`, [await requestThread(id)])).toHaveLength(
    1,
  );
  const after = await dispatchedShifts(id);
  expect(new Set(after.map((s) => s.shift_id)).size).toBe(after.length); // never the old shift again
  // a new shift for attempt 2, unless the workstation's DevOps is parked (then it waits in the queue for the probe)
  if (!(await parked())) {
    expect(after.length).toBeGreaterThan(before.length);
    expect(before.map((s) => s.shift_id)).not.toContain(after[after.length - 1]?.shift_id);
  } else expect(r.status).toBe('queued');
  expect(
    await q(
      `SELECT 1 FROM events WHERE type='DevOpsApprovalResolved' AND payload->>'requestId'=$1 AND payload->>'resolution'='approved'`,
      [id],
    ),
  ).toHaveLength(0);
  const retried = await q<{ payload: { attempt: number; source: string; byName: string } }>(
    `SELECT payload FROM events WHERE type='DevOpsRequestRetried' AND payload->>'requestId'=$1`,
    [id],
  );
  expect(retried).toHaveLength(1);
  expect(retried[0]?.payload).toMatchObject({ attempt: 2, source: 'list', byName: OWNER.name });
  // the thread keeps its history: the cancel, then the retry
  const bodies = await threadBodies(await requestThread(id));
  const cancelledAt = bodies.indexOf(`Cancelled by ${OWNER.name} (from the Desk). ${TAIL}`);
  const retriedAt = bodies.findIndex((b) =>
    b.startsWith(`Retried by ${OWNER.name} (from the DevOps requests list): attempt 2.`),
  );
  expect(cancelledAt).toBeGreaterThanOrEqual(0);
  expect(retriedAt).toBeGreaterThan(cancelledAt);
  // an open request cannot be retried; it can be cancelled
  expect((await retry(api, id, 'list')).status()).toBe(409);
  expect(await actionsOf(api, id)).toMatchObject({ cancel: true, retry: false });

  // cancelling attempt 2 sends the cancel for attempt 2
  const c = await cancel(api, id, 'list');
  expect(c.status(), await c.text()).toBe(200);
  expect(await requestById(id)).toMatchObject({ status: 'cancelled', attempt: 2, cancel_source: 'list' });
  await runnerTookCancel(id, 2);
  expect(await openDeskItems(id)).toHaveLength(0);
});

test('AC2/AC3: a request of a card: the card thread says who cancelled it and that it was retried, from each place', async () => {
  const summary = 'delete the old fixture files of the card';
  const id = await askDevops(summary, cardId);
  await waitsForYes(id, 1);
  const listed = (await (await api.get(`/api/devops/requests?cardId=${cardId}`)).json()).requests as Array<{
    id: string;
  }>;
  expect(listed.map((x) => x.id)).toEqual([id]);
  expect((await cancel(api, id, 'card')).status()).toBe(200);
  expect(await requestById(id)).toMatchObject({ status: 'cancelled', cancel_source: 'card' });
  await runnerTookCancel(id, 1);
  expect(await threadBodies(cardId)).toContain(
    `DevOps request "${summary}": Cancelled by ${OWNER.name} (from the card page). ${TAIL}`,
  );
  expect((await retry(api, id, 'card')).status()).toBe(200);
  await waitsForYes(id, 2, 2);
  expect(
    (await threadBodies(cardId)).some((b) =>
      b.startsWith(`DevOps request "${summary}": Retried by ${OWNER.name} (from the card page): attempt 2.`),
    ),
  ).toBe(true);
  // the approvals page cancels the same way
  expect((await cancel(api, id, 'approvals')).status()).toBe(200);
  expect(await requestById(id)).toMatchObject({
    status: 'cancelled',
    cancel_source: 'approvals',
    attempt: 2,
  });
  expect(await threadBodies(cardId)).toContain(
    `DevOps request "${summary}": Cancelled by ${OWNER.name} (from the Approvals page). ${TAIL}`,
  );
  await runnerTookCancel(id, 2);
});

let openForRights: string;

test('AC8: a Member without the right gets 403 for Cancel and Retry and is offered neither; an outsider gets 404', async () => {
  await deleteMailFor(MEM.email);
  const inv = await api.post('/api/org/invitations', { data: { email: MEM.email, role: 'member' } });
  expect(inv.ok(), await inv.text()).toBeTruthy();
  const mail = await waitForMail(MEM.email);
  const token = /\/invite\/([A-Za-z0-9_-]+)/.exec(mail.text)?.[1] as string;
  expect(token).toBeTruthy();
  member = await request.newContext({ baseURL: BASE_URL, extraHTTPHeaders: { Origin: BASE_URL } });
  const acc = await member.post(`/api/invitations/${token}/accept`, {
    data: { displayName: MEM.name, password: MEM.password },
  });
  expect(acc.status(), await acc.text()).toBe(201);

  const id = await askDevops('delete the temp downloads folder');
  openForRights = id;
  await waitsForYes(id, 1);
  const m1 = await cancel(member, id, 'desk');
  expect(m1.status(), await m1.text()).toBe(403);
  expect((await retry(member, first, 'list')).status()).toBe(403);
  const outsider = await apiAs(ADMIN.email, ADMIN.password);
  expect((await cancel(outsider, id, 'desk')).status()).toBe(404);
  expect((await retry(outsider, first, 'list')).status()).toBe(404);
  expect((await requestById(id)).status).not.toBe('cancelled'); // nothing changed
  expect((await requestById(first)).attempt).toBe(2);
  // whatever the member may see carries no Cancel or Retry
  const listed = await member.get(`/api/devops/requests?workstationId=${workstationId}`);
  if (listed.ok())
    for (const x of (await listed.json()).requests as Array<{
      actions?: { cancel: boolean; retry: boolean };
    }>)
      expect(x.actions ?? { cancel: false, retry: false }).toMatchObject({ cancel: false, retry: false });
  const detail = await member.get(`/api/devops/requests/${id}`);
  if (detail.ok())
    expect((await detail.json()).request.actions).toMatchObject({ cancel: false, retry: false });
  else expect(detail.status()).toBe(404);
});

// ------------------------------------------------------------------------------------------- the web app (@ui)

async function ownerPage(browser: Browser): Promise<Page> {
  const ctx = await browser.newContext({ storageState: await api.storageState() });
  return ctx.newPage();
}

async function confirmCancel(page: Page, scope: Locator, requestId: string) {
  await scope.getByTestId(`devops-cancel-${requestId}`).click();
  const dialog = page.getByRole('dialog', { name: 'Cancel this DevOps request?' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel request' }).click();
  await expect(dialog).toHaveCount(0);
}

test('@ui AC8: a Member sees no Cancel or Retry on the Desk or the Workstations page', async ({
  browser,
}) => {
  const mp = await (await browser.newContext({ storageState: await member.storageState() })).newPage();
  const deskItems = await q<{ id: string; title: string }>(
    `SELECT id, title FROM desk_items WHERE status='open' AND data->>'devopsRequestId'=$1`,
    [openForRights],
  );
  await mp.goto('/desk');
  await expect(mp.locator('main')).toBeVisible();
  await expect(mp.getByTestId('desk-list').or(mp.getByTestId('desk-empty'))).toBeVisible();
  const deskItem = deskItems[0];
  if (deskItem) {
    // the request has a Desk item: when the Member's Desk lists it, open it and look for the buttons inside it
    if ((await mp.getByTestId(`desk-card-${deskItem.id}`).count()) > 0) {
      const opened = await openDeskItem(mp, deskItem.title);
      await expect(opened.getByTestId(`devops-cancel-${openForRights}`)).toHaveCount(0);
      await expect(opened.getByTestId(`devops-retry-${openForRights}`)).toHaveCount(0);
    } else {
      await expectNotOnDesk(mp, deskItem.title);
    }
  }
  await expect(mp.getByTestId(`devops-cancel-${openForRights}`)).toHaveCount(0);
  await mp.goto('/workstations');
  await expect(mp.locator('main')).toBeVisible();
  await expect(mp.locator('[data-testid^="devops-cancel-"], [data-testid^="devops-retry-"]')).toHaveCount(0);
  await mp.context().close();
});

test('@ui AC2: Cancel and Retry on the DevOps requests list; the row shows who cancelled it', async ({
  browser,
}) => {
  const page = await ownerPage(browser);
  const id = openForRights;
  const summary = 'delete the temp downloads folder';
  await page.goto('/workstations');
  await expandWorkstation(page.getByTestId(`workstation-${WS}`));
  const row = page.getByTestId(`devops-request-${summary.slice(0, 40)}`);
  await expect(row.getByTestId(`devops-retry-${id}`)).toHaveCount(0);
  await confirmCancel(page, row, id);
  await expect(row).toHaveAttribute('data-status', 'cancelled');
  await expect(row.getByTestId('devops-cancelled-note')).toContainText(`Cancelled by ${OWNER.name}`);
  await expect(row.getByTestId(`devops-cancel-${id}`)).toHaveCount(0);
  expect(await requestById(id)).toMatchObject({ status: 'cancelled', cancel_source: 'list' });
  await runnerTookCancel(id, 1);

  await row.getByTestId(`devops-retry-${id}`).click();
  await expect(row.getByTestId(`devops-action-message-${id}`)).toContainText('Retrying');
  await waitsForYes(id, 2, 2);
  await expect(row.getByTestId(`devops-cancel-${id}`)).toBeVisible({ timeout: 30_000 });
  await page.context().close();
});

test('@ui AC1: Cancel on the Desk item of a request closes it', async ({ browser }) => {
  const page = await ownerPage(browser);
  const id = openForRights;
  const desk = await q<{ title: string }>(
    `SELECT title FROM desk_items WHERE status='open' AND data->>'devopsRequestId'=$1`,
    [id],
  );
  if (desk.length === 0) {
    // no Desk item for a request that waits in the queue (DevOps not granted on the workstation): cancel it on the list
    expect((await cancel(api, id, 'desk')).status()).toBe(200);
    await page.context().close();
    return;
  }
  await page.goto('/desk');
  const item = await openDeskItem(page, desk[0]?.title as string);
  await expect(item).toBeVisible();
  await expect(item.getByTestId(`devops-retry-${id}`)).toHaveCount(0);
  await confirmCancel(page, item, id);
  await expect(item).toHaveCount(0);
  expect(await requestById(id)).toMatchObject({ status: 'cancelled', cancel_source: 'desk' });
  expect(await openDeskItems(id)).toHaveLength(0);
  await page.context().close();
});

test('@ui AC2: Cancel and Retry on the card page', async ({ browser }) => {
  const page = await ownerPage(browser);
  const summary = 'delete the generated docs of the card';
  const id = await askDevops(summary, cardId);
  await waitsForYes(id, 1);
  await page.goto(`/cards/${cardRef}`);
  const entry = page.getByTestId('card-devops-requests').getByTestId(`card-devops-${id}`);
  await expect(entry).toContainText(summary);
  await confirmCancel(page, entry, id);
  await expect(entry).toContainText(`Cancelled by ${OWNER.name}`);
  expect(await requestById(id)).toMatchObject({ status: 'cancelled', cancel_source: 'card' });
  await entry.getByTestId(`devops-retry-${id}`).click();
  await waitsForYes(id, 2, 2);
  await expect(entry).toContainText('attempt 2');
  await expect(entry.getByTestId(`devops-cancel-${id}`)).toBeVisible();
  expect((await cancel(api, id, 'card')).status()).toBe(200); // leave nothing open
  await page.context().close();
});

// ------------------------------------------------------------- held on the workstation itself (local yes)

// The workstation grants DevOps locally; the mock runtime has no safety box, so every DevOps request is held on the
// workstation for a local yes (`held devops.task ...`). Its own policy folder keeps the grant out of other specs.
// The person at the workstation runs these commands in their own terminal, never inside an agent session: the runner
// refuses local settings writes from there, so these tests are skipped when the suite runs inside an agent session.
const connected = async () =>
  (
    (await (await api.get('/api/workstations')).json()).workstations as Array<{
      name: string;
      connected?: boolean;
    }>
  ).find((w) => w.name === WS)?.connected === true;

/** The open hold the workstation reported for a request (its id is what `guildwise-runner deny` takes). */
const heldOnWorkstation = (requestId: string) =>
  waitFor(
    `request ${requestId.slice(0, 8)} is held on the workstation`,
    () =>
      q<{ hold_id: string }>(
        `SELECT hold_id FROM workstation_holds
          WHERE workstation_id=$1 AND devops_request_id=$2 AND closed_at IS NULL`,
        [workstationId, requestId],
      ),
    (r) => r.length === 1 && runnerLog().includes(`held devops.task ${r[0]?.hold_id}`),
    60_000,
  ).then((r) => r[0]?.hold_id as string);

test('AC1/AC3/AC6/AC7: a request held on the workstation: a web Cancel withdraws it there within one poll and ends its shift; `guildwise-runner deny` gives the same server state', async () => {
  test.skip(IN_AGENT_SESSION, LOCAL_APPROVAL_REASON);
  // nothing earlier is left open (the @ui tests may not have run)
  for (const r of await q<{ id: string }>(
    `SELECT id FROM devops_requests WHERE workstation_id=$1 AND status NOT IN ('done','failed','cancelled')`,
    [workstationId],
  ))
    expect((await cancel(api, r.id, 'list')).status()).toBe(200);

  // grant DevOps on the workstation and restart its runner with that policy
  const agent = (
    await q<{ id: string; org_id: string }>(
      `SELECT id, org_id FROM agents WHERE workstation_id=$1 AND is_devops AND status='active'`,
      [workstationId],
    )
  )[0] as { id: string; org_id: string };
  killRunner('SIGTERM', HOME);
  await waitFor('the runner disconnected', connected, (c) => !c, 30_000);
  grantDevops(HOME, { orgId: agent.org_id, agentId: agent.id });
  startRunner({}, HOME);
  await waitFor('the runner reconnected', connected, (c) => c, 30_000);
  await waitFor('DevOps is no longer parked', parked, (p) => !p, 60_000);

  // (1) Cancel from the Desk: the workstation withdraws its held item and nothing asks about the request again
  const a = await askDevops('delete the old log archive');
  const holdA = await heldOnWorkstation(a);
  const holdLine = runnerLog()
    .split('\n')
    .find((l) => l.includes(`held devops.task ${holdA}:`));
  expect(holdLine, 'the hold line in the runner log').toBeTruthy();
  // AC7: the hold text names the web Cancel first, then the terminal command
  expect(holdLine).toContain('Press Cancel on the request in Guildwise');
  expect(holdLine).toContain(`deny ${holdA}`);
  const shiftA = (await requestById(a)).shift_id;
  expect(shiftA).not.toBeNull();

  const res = await cancel(api, a, 'desk');
  expect(res.status(), await res.text()).toBe(200);
  await runnerTookCancel(a, 1);
  // the held item is withdrawn (by the shift stop or by the cancel itself, whichever arrives first) and the runner logs
  // who cancelled the request
  await waitFor(
    'the runner withdrew the held item',
    async () => runnerLog(),
    (log) =>
      log.includes(`held devops.task ${holdA} withdrawn: `) &&
      log.includes(`DevOps request ${a.slice(0, 8)} cancelled by ${OWNER.name}`),
    15_000,
  );
  expect(await requestById(a)).toMatchObject({
    status: 'cancelled',
    cancel_source: 'desk',
    cancelled_by_name: OWNER.name,
    shift_id: null,
  });
  // AC3: the waiting shift is ended, not left running
  expect((await q<{ status: string }>('SELECT status FROM shifts WHERE id=$1', [shiftA]))[0]?.status).toBe(
    'ended',
  );
  expect(await openDeskItems(a)).toHaveLength(0);
  await waitFor(
    'the workstation hold closed',
    () => q(`SELECT 1 FROM workstation_holds WHERE devops_request_id=$1 AND closed_at IS NULL`, [a]),
    (r) => r.length === 0,
    30_000,
  );
  const mark = runnerLog().length;
  const shiftsA = (await dispatchedShifts(a)).length;
  await sleep(12_000);
  expect(runnerLog().slice(mark)).not.toContain(holdA);
  expect(runnerLog().slice(mark)).not.toContain('still waits for your yes');
  expect((await dispatchedShifts(a)).length).toBe(shiftsA);

  // (2) the terminal route: `guildwise-runner deny <id>` ends in the same server state, from the workstation
  const b = await askDevops('delete the old screenshot folder');
  const holdB = await heldOnWorkstation(b);
  expect(denyHeld(HOME, holdB)).toContain(`Denied ${holdB}`);
  const rb = await waitFor(
    `request ${b.slice(0, 8)} is cancelled after the terminal deny`,
    () => requestById(b),
    (r) => r.status === 'cancelled',
    30_000,
  );
  expect(rb).toMatchObject({ status: 'cancelled', cancel_source: 'workstation', attempt: 1, shift_id: null });
  expect(rb.cancelled_at).not.toBeNull();
  expect(rb.cancelled_by_name).toBeTruthy();
  expect(await openDeskItems(b)).toHaveLength(0);
  expect(
    await q(`SELECT 1 FROM events WHERE type='DevOpsRequestCancelled' AND payload->>'requestId'=$1`, [b]),
  ).toHaveLength(1);
  expect(
    (await threadBodies(await requestThread(b))).some((t) =>
      t.includes('(on the computer with the deny command of the Guildwise app)'),
    ),
  ).toBe(true);
  expect((await actionsOf(api, b)).retry).toBe(true);

  // (3) Retry after the deny: a new attempt that is held again (no remembered yes, no earlier refusal)
  expect((await retry(api, b, 'list')).status()).toBe(200);
  await waitFor(
    `request ${b.slice(0, 8)} attempt 2 is held on the workstation again`,
    async () => ({
      r: await requestById(b),
      holds: await q<{ hold_id: string }>(
        `SELECT hold_id FROM workstation_holds WHERE devops_request_id=$1 AND closed_at IS NULL`,
        [b],
      ),
    }),
    ({ r, holds }) => r.attempt === 2 && holds.length === 1 && holds[0]?.hold_id !== holdB,
    60_000,
  );
  expect(['done', 'failed']).not.toContain((await requestById(b)).status);
  expect((await cancel(api, b, 'list')).status()).toBe(200); // leave nothing open
  await runnerTookCancel(b, 2);
});

/** The open hold of a request on the workstation, or undefined. */
const openHold = async (requestId: string) =>
  (
    await q<{ hold_id: string }>(
      `SELECT hold_id FROM workstation_holds WHERE devops_request_id=$1 AND closed_at IS NULL`,
      [requestId],
    )
  )[0]?.hold_id;

test('a held request blocks only itself: a second request is held next to it, and cancelling or retrying one leaves the other held', async () => {
  test.skip(IN_AGENT_SESSION, LOCAL_APPROVAL_REASON);
  // (1) request A is held on the workstation and waits for a local yes
  const a = await askDevops('delete the old temporary exports');
  const holdA = await heldOnWorkstation(a);
  const statusA = (await requestById(a)).status;
  expect(['done', 'failed', 'cancelled']).not.toContain(statusA);

  // (2) with A still held, an unrelated request B of the same workstation is dispatched and held too: it does not
  // wait in the queue behind A
  const b = await askDevops('delete the old coverage reports');
  const holdB = await heldOnWorkstation(b);
  expect(holdB).not.toBe(holdA);
  expect(await openHold(a)).toBe(holdA);

  // (3) cancelling B (from the approvals page) withdraws only B on the workstation; A stays held and untouched
  const res = await cancel(api, b, 'approvals');
  expect(res.status(), await res.text()).toBe(200);
  await runnerTookCancel(b, 1);
  await waitFor(
    'the runner withdrew the held item of B',
    async () => runnerLog(),
    (log) => log.includes(`held devops.task ${holdB} withdrawn: `),
    15_000,
  );
  expect(await requestById(b)).toMatchObject({
    status: 'cancelled',
    cancel_source: 'approvals',
    shift_id: null,
  });
  expect(runnerLog()).not.toContain(`held devops.task ${holdA} withdrawn`);
  expect(await openHold(a)).toBe(holdA);
  const ra = await requestById(a);
  expect(ra.status).toBe(statusA);
  expect(ra.cancelled_at).toBeNull();
  expect(
    await q(`SELECT 1 FROM events WHERE type='DevOpsRequestCancelled' AND payload->>'requestId'=$1`, [a]),
  ).toHaveLength(0);
  expect((await actionsOf(api, a)).cancel).toBe(true);

  // (4) retrying B while A is still held: B attempt 2 is held again on its own (not queued behind A)
  expect((await retry(api, b, 'approvals')).status()).toBe(200);
  await waitFor(
    `request ${b.slice(0, 8)} attempt 2 is held next to A`,
    async () => ({ r: await requestById(b), hold: await openHold(b) }),
    ({ r, hold }) => r.attempt === 2 && !!hold && hold !== holdB,
    60_000,
  );
  expect(await openHold(a)).toBe(holdA);

  // leave nothing open
  expect((await cancel(api, a, 'card')).status()).toBe(200);
  expect((await cancel(api, b, 'card')).status()).toBe(200);
  await runnerTookCancel(a, 1);
  await runnerTookCancel(b, 2);
});

// ------------------------------------------------------------- a grouped approval (environment step + DevOps request)

interface HeldDto {
  id: string;
  kind: string;
  summary: string;
  requestId?: string;
  group?: { members: Array<{ id: string; kind: string; summary: string; requestId?: string }> };
}
/** What the approvals page shows as waiting on the workstation (the runner's last report). */
const approvalItems = async () =>
  ((await (await api.get(`/api/workstations/${workstationId}/approvals`)).json()).items ?? []) as HeldDto[];
const groupWith = (items: HeldDto[], requestId: string) =>
  items.find((i) => i.kind === 'group' && i.group?.members.some((m) => m.requestId === requestId));
const heldEnvEnsure = (items: HeldDto[]) => items.find((i) => i.kind === 'env.ensure');

/** The open Desk item of a workstation hold, as the Desk list sends it to the browser. */
const deskHoldItem = async (holdId: string) =>
  (
    (await (await api.get('/api/desk?status=open')).json()).items as Array<{
      title: string;
      data?: { devopsRequestIds?: string[] };
      hold?: { holdId: string; devopsRequestId?: string | null };
    }>
  ).find((x) => x.hold?.holdId === holdId);

// The approvals page row and the Desk item of a grouped hold render one Cancel per DevOps request named in the data
// below (group member requestId, Desk data.devopsRequestIds); the web component tests cover that rendering. This test
// drives the runner and the server through the same Cancel and Retry calls the buttons make.
test('a DevOps request grouped with an environment step of its card repo: Cancel from the approvals page and from the Desk drops only the request; the environment step stays held alone; Retry is grouped and asked again', async () => {
  test.skip(IN_AGENT_SESSION, LOCAL_APPROVAL_REASON);
  test.setTimeout(300_000);
  for (const r of await q<{ id: string }>(
    `SELECT id FROM devops_requests WHERE workstation_id=$1 AND status NOT IN ('done','failed','cancelled')`,
    [workstationId],
  ))
    expect((await cancel(api, r.id, 'list')).status()).toBe(200);
  const project = (await q<{ project_id: string }>('SELECT project_id FROM cards WHERE id=$1', [cardId]))[0]
    ?.project_id as string;
  // the toy repository of the card is found on the workstation (its folder of code repositories)
  killRunner('SIGTERM', HOME);
  await waitFor('the runner disconnected', connected, (c) => !c, 30_000);
  addRepoRoot(paths.repoRoot, HOME);
  startRunner({}, HOME);
  await waitFor('the runner reconnected', connected, (c) => c, 30_000);
  await waitFor(
    'the card repository is on the workstation',
    () =>
      q(
        `SELECT 1 FROM workstation_repos wr JOIN project_repos pr ON pr.id = wr.project_repo_id
          WHERE wr.workstation_id=$1 AND pr.project_id=$2`,
        [workstationId, project],
      ),
    (r) => r.length > 0,
    60_000,
  );

  // (1) an environment prepare with installs is held on the workstation (installs on from the website)
  await stepUp(api, { password: OWNER.password });
  const access = await api.patch(`/api/workstations/${workstationId}/devops-access`, {
    data: { allowInstall: true },
  });
  expect(access.status(), await access.text()).toBeLessThan(300);
  const check = await api.post(`/api/projects/${project}/environment/check`, { data: {} });
  expect(check.status(), await check.text()).toBeLessThan(300);
  const env = await waitFor(
    'the environment prepare is held',
    approvalItems,
    (items) => !!heldEnvEnsure(items),
    90_000,
  ).then((items) => heldEnvEnsure(items) as HeldDto);

  // (2) a DevOps request of the card joins it: one grouped approval with both steps (the postgres + chromium case)
  const id = await askDevops('delete the stale test database volume', cardId);
  const g1 = await waitFor(
    'the DevOps request waits in one group with the environment prepare',
    approvalItems,
    (items) => !!groupWith(items, id),
    90_000,
  ).then((items) => groupWith(items, id) as HeldDto);
  expect(g1.group?.members.map((m) => m.kind).sort()).toEqual(['devops.task', 'env.ensure']);
  const member1 = g1.group?.members.find((m) => m.requestId === id)?.id as string;
  expect(await actionsOf(api, id)).toMatchObject({ cancel: true, retry: false });

  // the Desk item of the grouped hold names the request too
  const d1 = await waitFor(
    'the grouped hold has a Desk item',
    () => deskHoldItem(g1.id),
    (x) => !!x,
    30_000,
  );
  expect(d1?.data?.devopsRequestIds).toEqual([id]);

  // (3) Cancel on the group row of the approvals page
  const c1 = await cancel(api, id, 'approvals');
  expect(c1.status(), await c1.text()).toBe(200);
  expect(await requestById(id)).toMatchObject({
    status: 'cancelled',
    cancel_source: 'approvals',
    cancelled_by_name: OWNER.name,
    attempt: 1,
    shift_id: null,
  });
  await runnerTookCancel(id, 1);
  await waitFor(
    'the runner withdrew the DevOps member of the group',
    async () => runnerLog(),
    (log) => log.includes(`held devops.task ${member1} withdrawn: `),
    15_000,
  );
  // the environment prepare keeps waiting alone (the group collapsed to the single item)
  const alone = await waitFor(
    'the environment prepare waits alone',
    approvalItems,
    (items) => !groupWith(items, id) && !!heldEnvEnsure(items),
    30_000,
  );
  expect(heldEnvEnsure(alone)?.id).toBe(env.id);
  expect(alone.some((i) => i.kind === 'group')).toBe(false);
  expect(heldEnvEnsure(alone)?.requestId).toBeUndefined();
  await waitFor(
    "the group's Desk item closed",
    () => deskHoldItem(g1.id),
    (x) => !x,
    30_000,
  );
  expect(await threadBodies(cardId)).toContain(
    `DevOps request "delete the stale test database volume": Cancelled by ${OWNER.name} (from the Approvals page). ${TAIL}`,
  );
  // nothing asks about the request again
  const mark = runnerLog().length;
  const shifts = (await dispatchedShifts(id)).length;
  await sleep(12_000);
  expect(runnerLog().slice(mark)).not.toContain('still waits for your yes');
  expect(runnerLog().slice(mark)).not.toContain(member1);
  expect((await dispatchedShifts(id)).length).toBe(shifts);
  expect((await requestById(id)).status).toBe('cancelled');

  // (4) Retry: attempt 2 is held again, grouped with the environment prepare that still waits (nothing approved)
  expect((await retry(api, id, 'approvals')).status()).toBe(200);
  const g2 = await waitFor(
    'attempt 2 waits in a group with the environment prepare again',
    async () => ({ r: await requestById(id), items: await approvalItems() }),
    ({ r, items }) => r.attempt === 2 && !!groupWith(items, id),
    90_000,
  ).then(({ items }) => groupWith(items, id) as HeldDto);
  const member2 = g2.group?.members.find((m) => m.requestId === id)?.id as string;
  expect(member2).not.toBe(member1);
  // held on the workstation (its shift waits there), never done and nothing approved
  expect(['done', 'failed', 'cancelled']).not.toContain((await requestById(id)).status);
  expect(
    await q(
      `SELECT 1 FROM events WHERE type='DevOpsApprovalResolved' AND payload->>'requestId'=$1 AND payload->>'resolution'='approved'`,
      [id],
    ),
  ).toHaveLength(0);

  // (5) Cancel on the Desk item of the grouped hold
  const d2 = await waitFor(
    'the new grouped hold has a Desk item naming the request',
    () => deskHoldItem(g2.id),
    (x) => !!x,
    30_000,
  );
  expect(d2?.data?.devopsRequestIds).toEqual([id]);
  const c2 = await cancel(api, id, 'desk');
  expect(c2.status(), await c2.text()).toBe(200);
  expect(await requestById(id)).toMatchObject({ status: 'cancelled', cancel_source: 'desk', attempt: 2 });
  await runnerTookCancel(id, 2);
  const after = await waitFor(
    'the environment prepare waits alone again',
    approvalItems,
    (items) => !groupWith(items, id) && !!heldEnvEnsure(items),
    30_000,
  );
  expect(heldEnvEnsure(after)?.id).toBe(env.id);
  const mark2 = runnerLog().length;
  await sleep(10_000);
  expect(runnerLog().slice(mark2)).not.toContain('still waits for your yes');
  expect(runnerLog().slice(mark2)).not.toContain(member2);
  expect((await requestById(id)).status).toBe('cancelled');

  // (6) cancelled while the workstation is offline: when it comes back it drops the grouped request again
  expect((await retry(api, id, 'list')).status()).toBe(200);
  const g3 = await waitFor(
    'attempt 3 waits in a group with the environment prepare',
    async () => ({ r: await requestById(id), items: await approvalItems() }),
    ({ r, items }) => r.attempt === 3 && !!groupWith(items, id),
    90_000,
  ).then(({ items }) => groupWith(items, id) as HeldDto);
  const member3 = g3.group?.members.find((m) => m.requestId === id)?.id as string;
  killRunner('SIGTERM', HOME);
  await waitFor('the runner disconnected', connected, (c) => !c, 30_000);
  const c3 = await cancel(api, id, 'list');
  expect(c3.status(), await c3.text()).toBe(200);
  expect(await requestById(id)).toMatchObject({ status: 'cancelled', cancel_source: 'list', attempt: 3 });
  startRunner({}, HOME);
  await waitFor('the runner reconnected', connected, (c) => c, 30_000);
  // the queued cancel, and the one the server sends again for a cancelled request the workstation still reports in a
  // group: every one of them is taken
  await waitFor(
    `the workstation took the cancel of ${id.slice(0, 8)} (attempt 3) after reconnecting`,
    () =>
      q<{ status: string }>(
        `SELECT status FROM runner_commands
          WHERE workstation_id=$1 AND type='devops.cancel' AND payload->>'requestId'=$2
            AND (payload->>'attempt')::int=3`,
        [workstationId, id],
      ),
    (r) => r.length >= 1 && r.every((x) => x.status === 'done'),
    30_000,
  );
  await waitFor(
    'the runner withdrew the grouped request after reconnecting',
    async () => runnerLog(),
    (log) => log.includes(`held devops.task ${member3} withdrawn: `),
    30_000,
  );
  const back = await waitFor(
    'the environment prepare waits alone after the reconnect',
    approvalItems,
    (items) => !groupWith(items, id) && !!heldEnvEnsure(items),
    30_000,
  );
  expect(heldEnvEnsure(back)?.id).toBe(env.id);
  const mark3 = runnerLog().length;
  await sleep(10_000);
  expect(runnerLog().slice(mark3)).not.toContain('still waits for your yes');
  expect(runnerLog().slice(mark3)).not.toContain(member3);
  expect((await requestById(id)).status).toBe('cancelled');

  // leave nothing held: deny the environment prepare on the workstation, installs off again
  expect(denyHeld(HOME, env.id)).toContain(`Denied ${env.id}`);
  const off = await api.patch(`/api/workstations/${workstationId}/devops-access`, {
    data: { allowInstall: false },
  });
  expect(off.status(), await off.text()).toBeLessThan(300);
});
