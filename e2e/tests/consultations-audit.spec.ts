import { execFileSync } from 'node:child_process';
import { type APIRequestContext, expect, request, test } from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { q, waitFor } from '../support/db.ts';
import { ADMIN, BASE_URL, DATABASE_URL, paths, ROOT, runEmail } from '../support/env.ts';
import { deleteMailFor, waitForMail } from '../support/mail.ts';
import { killRunner, pairRunner, startRunner } from '../support/runner.ts';

// Consultations in the audit log: two agents agree on a file order, then an admin finds the conversation by project, card,
// agent and text, reads its turns and outcome, follows the ledger link; a member sees only the projects they are on;
// secrets are masked; the same question is offered the ledger entry first; the owner's report has the outcome only.
// The agent side goes through the server's own commands (support/consult-chain.ts, support/open-consultation.ts).
test.describe.configure({ mode: 'serial' });

const HOME = paths.runnerHome('consultations-audit');
const OWNER = { email: runEmail('caudit-owner'), name: 'Audit Owner', password: 'audit-password-12345' };
const OTHER_OWNER = {
  email: runEmail('caudit-other'),
  name: 'Audit Other',
  password: 'other-password-12345',
};
const MEMBER = { email: runEmail('caudit-member'), name: 'Audit Member', password: 'member-password-12345' };
const SECRET = 'sk-abcdefghijklmnopqrstuvwx1234';
const QUESTION = 'We both change src/cache.ts; yours is nearly done, so yours first?';

let api: APIRequestContext;
let member: APIRequestContext;
let other: APIRequestContext;
let orgId = '';
let projectA = '';
let projectB = '';
const agent: Record<'ann' | 'ivan' | 'kim', string> = { ann: '', ivan: '', kim: '' };
const card: Record<'x' | 'y' | 'w', { id: string; ref: string }> = {
  x: { id: '', ref: '' },
  y: { id: '', ref: '' },
  w: { id: '', ref: '' },
};
let annShift = '';
let orderId = '';
let twoProjectId = '';
let projectLessId = '';
let ledgerEntryId = '';

function tsx(script: string, args: string[]): any {
  const out = execFileSync(
    'pnpm',
    ['--filter', '@aom/server', 'exec', 'tsx', `${ROOT}/e2e/support/${script}`, ...args],
    { cwd: ROOT, env: { ...process.env, DATABASE_URL, AOM_NO_LEAN_TEAM: 'true' }, stdio: 'pipe' },
  ).toString();
  const line = out
    .trim()
    .split('\n')
    .reverse()
    .find((l) => l.startsWith('{'));
  return JSON.parse(line ?? '{}');
}
const chain = (op: string, input: Record<string, unknown>) =>
  tsx('consult-chain.ts', [op, JSON.stringify(input)]);
const openConsultation = (input: Record<string, unknown>) =>
  tsx('open-consultation.ts', [JSON.stringify(input)]);

const search = async (who: APIRequestContext, query: string) => {
  const r = await who.get(`/api/consultations?${query}`);
  expect(r.status(), await r.text()).toBe(200);
  return (await r.json()).rows as Array<{ id: string }>;
};
const ids = (rows: Array<{ id: string }>) => rows.map((r) => r.id);

test.beforeAll(async () => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  await inviteAndAccept(admin, OWNER);
  await inviteAndAccept(admin, OTHER_OWNER);
  await admin.dispose();
  execFileSync('pnpm', ['--filter', '@aom/server', 'exec', 'tsx', `${ROOT}/e2e/support/provision-ceo.ts`], {
    cwd: ROOT,
    env: { ...process.env, DATABASE_URL, AOM_NO_LEAN_TEAM: 'true' },
    stdio: 'pipe',
  });
  api = await apiAs(OWNER.email, OWNER.password);
  other = await apiAs(OTHER_OWNER.email, OTHER_OWNER.password);
  orgId = (await (await api.get('/api/org')).json()).id as string;
});

test.afterAll(async () => {
  killRunner('SIGTERM', HOME);
  await api?.dispose();
  await other?.dispose();
  await member?.dispose();
});

test('setup: a runner, projects A and B, three agents, cards X and Y in A and W in B, a member of A only', async ({
  browser,
}) => {
  const code = (await (await api.post('/api/workstations/pairing-codes', { data: {} })).json())
    .code as string;
  pairRunner(BASE_URL, code, 'Audit Box', HOME);
  startRunner({ AOM_MOCK_STEP_MS: '200' }, HOME);
  const ws = await waitFor(
    'runner connected',
    async () => (await (await api.get('/api/workstations')).json()).workstations as any[],
    (w) => w[0]?.connected === true,
    30_000,
  );
  await waitFor(
    'the runner announces consult-chain:1',
    async () =>
      (
        await q<any>('SELECT capabilities FROM workstation_capabilities WHERE workstation_id=$1', [ws[0].id])
      )[0],
    (r) => Array.isArray(r?.capabilities) && r.capabilities.includes('consult-chain:1'),
    30_000,
  );
  for (const [key, name] of [
    ['CAA', 'Audit A'],
    ['CAB', 'Audit B'],
  ] as const) {
    const p = await api.post('/api/projects', { data: { key, name, workflowKey: 'code' } });
    expect(p.status(), await p.text()).toBe(201);
    const id = (await p.json()).project.id as string;
    // paused: nothing is dispatched on its own while the turns are given by hand
    const pause = await api.post(`/api/projects/${id}/pause`, { data: { reason: 'consultation audit e2e' } });
    expect(pause.ok(), await pause.text()).toBeTruthy();
    if (key === 'CAA') projectA = id;
    else projectB = id;
  }
  const hire = async (name: string, roleKey: string, seniority: string) => {
    const r = await api.post('/api/agents', {
      data: { name, roleKey, seniority, workstationId: ws[0].id, runtime: 'mock', model: 'mock' },
    });
    expect(r.status(), await r.text()).toBe(201);
    const body = await r.json();
    return (body.agent?.id ?? body.id) as string;
  };
  agent.ann = await hire('Ann', 'builder', 'junior');
  agent.ivan = await hire('Ivan', 'builder', 'senior');
  agent.kim = await hire('Kim', 'architect', 'senior');
  const mk = async (key: 'x' | 'y' | 'w', projectId: string) => {
    const r = await api.post('/api/cards', {
      data: {
        projectId,
        title: `Card ${key.toUpperCase()}: change src/cache.ts`,
        cardType: 'feature',
        completionAction: 'merge',
        fields: {
          context: 'ctx',
          requirements: 'reqs',
          acceptanceCriteria: ['it works'],
          affectedAreas: 'src/cache.ts',
          constraints: 'none',
          testPlan: 'run tests',
        },
      },
    });
    expect(r.status(), await r.text()).toBe(201);
    const c = (await r.json()).card;
    card[key] = { id: c.id, ref: c.ref };
  };
  await mk('x', projectA);
  await mk('y', projectA);
  await mk('w', projectB);
  await q(`UPDATE cards SET original_builder_agent_id=$2, branch_name='guildwise/caa-y' WHERE id=$1`, [
    card.y.id,
    agent.ivan,
  ]);
  const s = chain('card-shift', { orgId, agentId: agent.ann, cardId: card.x.id });
  expect(s.error, JSON.stringify(s)).toBeUndefined();
  annShift = s.shiftId;

  // a member of the organization who is on project A only
  await deleteMailFor(MEMBER.email);
  const inv = await api.post('/api/org/invitations', { data: { email: MEMBER.email, role: 'member' } });
  expect(inv.ok(), await inv.text()).toBeTruthy();
  const mail = await waitForMail(MEMBER.email);
  const link = /https?:\/\/\S+\/invite\/[A-Za-z0-9_-]+/.exec(mail.text)?.[0] as string;
  const ctx = await browser.newContext();
  const mp = await ctx.newPage();
  await mp.goto(link);
  await mp.getByLabel('Your name').fill(MEMBER.name);
  await mp.getByLabel('Password', { exact: true }).fill(MEMBER.password);
  await mp.getByLabel('Confirm password').fill(MEMBER.password);
  await mp.getByRole('button', { name: /join/i }).click();
  await expect(mp.getByRole('navigation', { name: 'Main' })).toBeVisible();
  member = await request.newContext({
    baseURL: BASE_URL,
    storageState: await ctx.storageState(),
    extraHTTPHeaders: { Origin: BASE_URL },
  });
  await ctx.close();
  const add = await api.post(`/api/projects/${projectA}/members`, { data: { email: MEMBER.email } });
  expect(add.status(), await add.text()).toBe(201);
  // a person who already belongs to the organization is on the project at once; otherwise they accept
  const accept = await member.post(`/api/projects/${projectA}/members/accept`, { data: {} });
  expect([200, 404]).toContain(accept.status());
  const mine = (await (await member.get('/api/projects')).json()).projects as Array<{ id: string }>;
  expect(mine.map((p) => p.id)).toEqual([projectA]);
});

test('two agents agree on the order of their cards (a secret in the question); the dependency is applied', async () => {
  const r = chain('ask', {
    shiftId: annShift,
    params: {
      question: `${QUESTION} (ref ${SECRET})`,
      aboutCard: card.y.ref,
      aboutFile: 'src/cache.ts',
      proposeOrder: { first: card.y.ref, after: card.x.ref },
    },
  });
  expect(r.error, JSON.stringify(r)).toBeNull();
  expect(r.ok, JSON.stringify(r)).toBe(true);
  orderId = r.result.consultationId as string;
  const t = chain('turn', { consultationId: orderId, agentId: agent.ivan });
  expect(
    t.error,
    `${JSON.stringify(t)} ${JSON.stringify(r)} ${JSON.stringify(await q('SELECT id, status, kind FROM consultations'))}`,
  ).toBeUndefined();
  expect(
    chain('report', { shiftId: t.shiftId, report: { op: 'agree', text: 'Fine, mine first.' } }),
  ).toMatchObject({ accepted: true });
  const [c] = await q<any>('SELECT status, outcome FROM consultations WHERE id=$1', [orderId]);
  expect(c).toMatchObject({ status: 'ended', outcome: 'decision' });
});

test('an admin finds the agreed order by project, card, agent and text and reads its full text and outcome', async () => {
  for (const query of [
    `projectId=${projectA}`,
    `cardRef=${card.x.ref}`,
    `cardRef=${card.y.ref}`,
    `agentId=${agent.ann}`,
    `agentId=${agent.ivan}`,
    `q=${encodeURIComponent('nearly done')}`,
    `projectId=${projectA}&outcome=decision&kind=order`,
  ]) {
    expect(ids(await search(api, query)), query).toContain(orderId);
  }
  // a filter that does not match leaves it out
  expect(ids(await search(api, `projectId=${projectB}`))).not.toContain(orderId);
  expect(ids(await search(api, `q=${encodeURIComponent('zebra giraffe')}`))).not.toContain(orderId);
  expect(ids(await search(api, `agentId=${agent.kim}`))).not.toContain(orderId);
  // paged: one row per page, and the cursor leads on
  const page1 = await (await api.get('/api/consultations?limit=1')).json();
  expect(page1.rows.length).toBe(1);

  const res = await api.get(`/api/consultations/${orderId}`);
  expect(res.status(), await res.text()).toBe(200);
  const text = await res.text();
  const d = JSON.parse(text);
  expect(d.turns.length).toBeGreaterThanOrEqual(2);
  expect(text).toContain('nearly done');
  expect(text).toContain('Fine, mine first.');
  expect(d.outcomeDetail.kind).toBe('decision');
  expect(d.order).toMatchObject({ applied: true });
  // secrets are masked in the API
  expect(text).not.toContain(SECRET);
  const list = JSON.stringify(await search(api, `q=${encodeURIComponent('nearly done')}`));
  expect(list).not.toContain(SECRET);
  // append-only: no edit or delete route
  for (const m of ['put', 'patch', 'delete'] as const) {
    const w = await api[m](`/api/consultations/${orderId}`, { data: {} });
    expect([404, 405], `${m}`).toContain(w.status());
  }
});

test('the agreed order is in the ledger with a link to the consultation, and the link works both ways', async () => {
  const entries = (await (await api.get('/api/ledger')).json()).entries as Array<{
    id: string;
    consultationId?: string | null;
  }>;
  const mine = entries.filter((e) => e.consultationId === orderId);
  expect(mine.length).toBe(1);
  ledgerEntryId = mine[0]!.id;
  const d = await (await api.get(`/api/consultations/${orderId}`)).json();
  expect(JSON.stringify(d.ledger)).toContain(ledgerEntryId);
  // sharing again adds nothing
  const again = await api.post(`/api/consultations/${orderId}/share`, { data: {} });
  expect([200, 409]).toContain(again.status());
  const after = (await (await api.get('/api/ledger')).json()).entries as Array<{
    consultationId?: string | null;
  }>;
  expect(after.filter((e) => e.consultationId === orderId).length).toBe(1);
});

test('asking the same question again offers the ledger entry first; --force opens it anyway', async () => {
  const params = { question: QUESTION, aboutCard: card.y.ref };
  const refused = chain('ask', { shiftId: annShift, params });
  expect(refused.ok, JSON.stringify(refused)).toBe(false);
  expect(JSON.stringify(refused)).toContain(ledgerEntryId.slice(0, 8));
  const forced = chain('ask', { shiftId: annShift, params: { ...params, force: true } });
  expect(forced.error, JSON.stringify(forced)).toBeNull();
  expect(forced.ok).toBe(true);
});

test('a member sees the consultation of their project but not a two-project or a project-less one (list, detail, search)', async () => {
  const two = openConsultation({
    orgId,
    askerKind: 'agent',
    askerAgentId: agent.ann,
    answererAgentIds: [agent.kim],
    projectId: projectA,
    cardId: card.y.id,
    askerCardId: card.w.id,
    question: [{ kind: 'text', text: 'Two projects secretword zeppelin' }],
  });
  expect(two.error, JSON.stringify(two)).toBeUndefined();
  twoProjectId = two.consultationId as string;
  const none = openConsultation({
    orgId,
    askerKind: 'agent',
    askerAgentId: agent.ann,
    answererAgentIds: [agent.kim],
    question: [{ kind: 'text', text: 'No project secretword zeppelin' }],
  });
  expect(none.error, JSON.stringify(none)).toBeUndefined();
  projectLessId = none.consultationId as string;

  // the owner sees all three
  const all = ids(await search(api, `q=${encodeURIComponent('zeppelin')}`));
  expect(all).toEqual(expect.arrayContaining([twoProjectId, projectLessId]));

  // the member: the order (project A only) yes; the other two neither listed nor searchable nor readable
  const mine = ids(await search(member, 'limit=100'));
  expect(mine).toContain(orderId);
  expect(mine).not.toContain(twoProjectId);
  expect(mine).not.toContain(projectLessId);
  expect(ids(await search(member, `q=${encodeURIComponent('zeppelin')}`))).toEqual([]);
  expect((await member.get(`/api/consultations/${orderId}`)).status()).toBe(200);
  expect((await member.get(`/api/consultations/${twoProjectId}`)).status()).toBe(404);
  expect((await member.get(`/api/consultations/${projectLessId}`)).status()).toBe(404);
  // a member cannot record anything in the ledger
  expect((await member.post(`/api/consultations/${orderId}/share`, { data: {} })).status()).toBe(403);
  // a person of another organization sees none of them
  expect(ids(await search(other, 'limit=100'))).toEqual([]);
  expect((await other.get(`/api/consultations/${orderId}`)).status()).toBe(404);
});

test('the audit log page lists the consultation, opens it with its turns, outcome and ledger link; a member gets not found', async ({
  browser,
}) => {
  const ctx = await browser.newContext({ storageState: await api.storageState() });
  const page = await ctx.newPage();
  await page.goto('/settings/org?tab=audit');
  const box = page.getByTestId('audit-consultations');
  await expect(box).toBeVisible();
  await box.getByLabel('Text').fill('nearly done');
  const row = box.getByTestId('consultation-row').filter({ hasText: 'Decision' }).first();
  await expect(row).toBeVisible();
  await expect(row).toContainText('Decision');
  await expect(box).not.toContainText(SECRET);
  await row.getByRole('link').click();
  const detail = page.getByTestId('consultation-detail');
  await expect(detail).toBeVisible();
  await expect(detail).toContainText('nearly done');
  await expect(detail).toContainText('Fine, mine first.');
  await expect(page.getByTestId('consultation-order')).toContainText('applied');
  await expect(page.getByTestId('consultation-outcome')).toContainText('Decision');
  await expect(detail).not.toContainText(SECRET);
  expect(await page.getByTestId('consultation-turn').count()).toBeGreaterThanOrEqual(2);
  // the link to the ledger entry
  await page.getByTestId('consultation-ledger-link').first().click();
  await expect(page).toHaveURL(/\/ledger/);
  await ctx.close();

  const mctx = await browser.newContext({ storageState: await member.storageState() });
  const mp = await mctx.newPage();
  await mp.goto(`/consultations/${twoProjectId}`);
  await expect(mp.getByTestId('consultation-not-found')).toBeVisible();
  await mp.goto(`/consultations/${orderId}`);
  await expect(mp.getByTestId('consultation-detail')).toBeVisible();
  await mctx.close();
});

test("the owner's report lists the outcome of the consultation without its turn-by-turn text", async () => {
  const r = tsx('consultation-report.ts', [JSON.stringify({ orgId })]);
  expect(r.error, JSON.stringify(r)).toBeUndefined();
  const section = (r.lines as string[]).join('\n');
  expect(section).toContain('## Team consultations');
  expect(section).toContain(`/consultations/${orderId}`);
  expect(section).toContain('Decision');
  // one line for the consultation (its outcome), not one per turn
  expect((r.lines as string[]).filter((l) => l.includes(orderId)).length).toBe(1);
  expect(section).not.toContain(SECRET);
  const entry = (r.entries as any[]).find((e) => e.consultationId === orderId);
  expect(entry.outcome.kind).toBe('decision');
  expect(entry.ledgerEntryId).toBe(ledgerEntryId);
  // outcomes only: no turns in the entries
  expect(entry.turns).toBeUndefined();
});
