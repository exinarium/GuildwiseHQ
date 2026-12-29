import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { type APIRequestContext, expect, type Page, request, test } from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { pool, q, waitFor } from '../support/db.ts';
import { ADMIN, BASE_URL, DATABASE_URL, paths, ROOT, runEmail } from '../support/env.ts';
import { deleteMailFor, waitForMail } from '../support/mail.ts';
import { pairRunner } from '../support/runner.ts';

// Refusals the server sends to the web app name the organization's CEO by its configured name, and only to members:
// the DevOps chat refusal (409 devops_via_ceo), the full-power refusal for a member who is not the Owner (403) and
// the reason an order the CEO created cannot carry full power. Someone outside the organization learns no name.
// The setup checklist step for the first machine says "Add a computer".
// Standalone: its own Owner (with a renamed CEO and a paired mock computer, so a DevOps engineer exists), an Admin
// invited by mail and an outsider with an organization of their own.
test.describe.configure({ mode: 'serial' });

const OWNER = {
  email: 'ceoname-owner@e2e.test',
  name: 'E2E NameOwner',
  password: 'nameowner-password-12345',
};
const MEM = { email: runEmail('ceonamemem'), name: 'E2E NameMember', password: 'namemember-password-12345' };
const OUT = {
  email: 'ceoname-outsider@e2e.test',
  name: 'E2E NameOutsider',
  password: 'nameout-password-12345',
};
const CEO = 'Morgana';
const OLD_WORDS = /\b(workstations?|runners?|sandbox(es)?|Agents|the CEO)\b/;
const HOME = paths.runnerHome('ceo-name-refusals');

let owner: APIRequestContext;
let member: APIRequestContext;
let outsider: APIRequestContext;
let devopsAgentId: string;
let workstationId: string;
let ceoId: string;
let page: Page;

type ApiError = { error: { code: string; message: string } };
const errorOf = async (res: { json(): Promise<unknown> }) => ((await res.json()) as ApiError).error;

const versionHash = (title: string, body: string) =>
  createHash('sha256').update(`${title}\n${body}`).digest('hex');

async function addOrder(title: string, body: string): Promise<string> {
  const res = await owner.post('/api/ledger', { data: { scope: 'standing_order', title, body } });
  expect(res.status(), await res.text()).toBe(201);
  return (await res.json()).entry.id as string;
}

const authorize = (as: APIRequestContext, id: string, title: string, body: string) =>
  as.post(`/api/ledger/${id}/authorize`, { data: { versionHash: versionHash(title, body) } });

test.afterAll(async () => {
  await pool.end();
});

test('setup: an Owner with a renamed CEO and a paired computer, an Admin and an outsider', async ({
  browser,
}) => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  await inviteAndAccept(admin, OWNER);
  await inviteAndAccept(admin, OUT);
  // the built-in CEO of an organization created by admin:create (see ceo-chat.spec)
  execFileSync('pnpm', ['--filter', '@aom/server', 'exec', 'tsx', `${ROOT}/e2e/support/provision-ceo.ts`], {
    cwd: ROOT,
    env: { ...process.env, DATABASE_URL, AOM_NO_LEAN_TEAM: 'true' },
    stdio: 'pipe',
  });
  owner = await apiAs(OWNER.email, OWNER.password);
  outsider = await apiAs(OUT.email, OUT.password);

  const ceo = ((await (await owner.get('/api/agents')).json()).agents as any[]).find(
    (a) => a.roleKey === 'ceo',
  );
  expect(ceo, 'the organization has its CEO').toBeTruthy();
  // There is no rename in the API (the CEO gets a suggested name at provisioning, often the default Ada); give this
  // organization's CEO a name that is not the fallback, so the refusals show the configured name and not Ada.
  await q('UPDATE agents SET name=$2 WHERE id=$1', [ceo.id, CEO]);
  expect(
    (await q<{ n: number }>('SELECT count(*)::int AS n FROM ceo_settings WHERE agent_id=$1', [ceo.id]))[0]?.n,
    'the CEO is the configured CEO of the organization',
  ).toBe(1);

  // a paired computer hires its DevOps engineer in the same step; the runner process is not needed here
  const code = (await (await owner.post('/api/workstations/pairing-codes', { data: {} })).json())
    .code as string;
  pairRunner(BASE_URL, code, 'Name Box', HOME);
  const ops = await waitFor(
    'the DevOps engineer of the paired computer',
    async () => ((await (await owner.get('/api/agents')).json()).agents as any[]).filter((a) => a.isDevops),
    (r) => r.length === 1,
    30_000,
  );
  devopsAgentId = ops[0].id;
  workstationId = ops[0].workstationId;
  ceoId = ceo.id;

  await deleteMailFor(MEM.email);
  const inv = await owner.post('/api/org/invitations', { data: { email: MEM.email, role: 'admin' } });
  expect(inv.ok(), await inv.text()).toBeTruthy();
  const mail = await waitForMail(MEM.email);
  const token = /\/invite\/([A-Za-z0-9_-]+)/.exec(mail.text)?.[1] as string;
  expect(token).toBeTruthy();
  member = await request.newContext({ baseURL: BASE_URL, extraHTTPHeaders: { Origin: BASE_URL } });
  const acc = await member.post(`/api/invitations/${token}/accept`, {
    data: { displayName: MEM.name, password: MEM.password },
  });
  expect(acc.status(), await acc.text()).toBe(201);

  page = await (
    await browser.newContext({
      storageState: await owner.storageState(),
      viewport: { width: 1280, height: 800 },
    })
  ).newPage();
});

test('a DevOps chat is refused with the configured CEO name for members, and as an unknown agent for an outsider', async () => {
  for (const as of [member, owner]) {
    const res = await as.post('/api/chats', { data: { agentId: devopsAgentId } });
    expect(res.status(), await res.text()).toBe(409);
    const err = await errorOf(res);
    expect(err.code).toBe('devops_via_ceo');
    expect(err.message).toBe(`DevOps works through ${CEO} now: ask ${CEO}, who passes it on to DevOps`);
    expect(err.message).not.toMatch(OLD_WORDS);
  }

  const res = await outsider.post('/api/chats', { data: { agentId: devopsAgentId } });
  expect(res.status(), await res.text()).toBe(404);
  const err = await errorOf(res);
  expect(err).toMatchObject({ code: 'not_found', message: 'agent not found' });
  expect(JSON.stringify(err)).not.toContain(CEO);
});

test('full power on an order: a member who is not the Owner gets the CEO name, an outsider gets no name', async () => {
  const title = 'Ship on Fridays only after the checks pass';
  const body = 'Nothing goes live on a Friday unless every check is green.';
  const id = await addOrder(title, body);

  const m = await authorize(member, id, title, body);
  expect(m.status(), await m.text()).toBe(403);
  const mErr = await errorOf(m);
  expect(mErr).toMatchObject({
    code: 'forbidden',
    message: `only the organization Owner can give ${CEO} full power on an order`,
  });

  const o = await authorize(outsider, id, title, body);
  expect(o.status(), await o.text()).toBe(403);
  const oErr = await errorOf(o);
  expect(oErr).toMatchObject({
    code: 'forbidden',
    message: 'only the organization Owner can give full power on an order',
  });
  expect(JSON.stringify(oErr)).not.toContain(CEO);

  // nothing was authorized by either refusal
  expect(
    await q('SELECT 1 FROM standing_order_authority WHERE entry_id=$1 AND version_hash IS NOT NULL', [id]),
  ).toHaveLength(0);
});

test('an order the CEO created names the configured CEO as the reason it cannot carry full power, in the API and on the Ledger page', async () => {
  const title = 'Answer support mail within a day';
  const body = 'Every support mail gets a first answer within one working day.';
  const id = await addOrder(title, body);
  // What a CEO-written order looks like in the event store: a CEO action stands behind a LedgerEntryAdded of its
  // stream. The store is append-only, so append a caused copy of the creation event. Its payload names a fresh entry
  // id, so a later projection rebuild adds a separate row instead of failing on a duplicate.
  await q(
    `INSERT INTO events (stream_id, stream_version, type, schema_version, payload, actor_kind, actor_id, org_id,
                         project_id, audience, correlation_id, causation_id, created_at)
     SELECT e.stream_id, e.stream_version + 1000, e.type, e.schema_version,
            jsonb_set(e.payload, '{entryId}', to_jsonb(uuidv7()::text)), e.actor_kind, e.actor_id, e.org_id,
            e.project_id, e.audience, e.correlation_id, e.id, e.created_at
       FROM events e WHERE e.stream_id=$1 AND e.type='LedgerEntryAdded'`,
    [`ledger-${id}`],
  );
  const reason = `${CEO} created this order: approve it on the desk first, then mark it`;

  const res = await authorize(owner, id, title, body);
  expect(res.status(), await res.text()).toBe(409);
  expect(await errorOf(res)).toMatchObject({ code: 'not_eligible', message: reason });

  const entries = (await (await owner.get('/api/ledger?scope=standing_order')).json()).entries as any[];
  expect(entries.find((e) => e.id === id)?.fullPower?.ineligibleReason).toBe(reason);

  await page.goto('/ledger');
  const row = page.getByTestId('ledger-entry').filter({ hasText: title });
  await expect(row.getByTestId('fp-ineligible')).toHaveText(`Not eligible for full power: ${reason}`);
});

test('fire, pause and move refusals for the CEO name the CEO and keep their codes', async () => {
  const fire = await owner.post(`/api/agents/${ceoId}/fire`, { data: {} });
  expect(fire.status(), await fire.text()).toBe(409);
  expect(await errorOf(fire)).toMatchObject({
    code: 'builtin_agent',
    message: `${CEO} is your built-in CEO and cannot be fired: pause ${CEO} on ${CEO}'s page`,
  });

  const pause = await owner.post(`/api/agents/${ceoId}/pause`, { data: {} });
  expect(pause.status(), await pause.text()).toBe(400);
  expect(await errorOf(pause)).toMatchObject({ code: 'ceo_fixed', message: `pause ${CEO} on ${CEO}'s page` });

  const move = await owner.post(`/api/agents/${ceoId}/rehome`, {
    data: { workstationId, runtime: 'mock', model: 'mock' },
  });
  expect(move.status(), await move.text()).toBe(409);
  expect(await errorOf(move)).toMatchObject({
    code: 'builtin_agent',
    message: `${CEO} moves on ${CEO}'s page`,
  });

  // nothing changed: the CEO is still active and unpaused
  const ceo = ((await (await owner.get('/api/agents')).json()).agents as any[]).find((a) => a.id === ceoId);
  expect(ceo).toMatchObject({ status: 'active', name: CEO });
});

test('the setup checklist step for the first machine says "Add a computer"', async () => {
  for (const as of [owner, member]) {
    const res = await as.get('/api/setup-checklist');
    expect(res.status(), await res.text()).toBe(200);
    const steps = (await res.json()).steps as Array<{ id: string; title: string }>;
    const step = steps.find((s) => s.id === 'workstation');
    expect(step?.title).toBe('Add a computer');
    for (const s of steps) expect(s.title).not.toMatch(OLD_WORDS);
  }
});
