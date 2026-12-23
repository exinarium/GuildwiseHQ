import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { type APIRequestContext, expect, request, test } from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { q } from '../support/db.ts';
import { ADMIN, BASE_URL, DATABASE_URL, ROOT, runEmail } from '../support/env.ts';

/**
 * "Correct this" offers a way back for a decision that cannot be undone (GW2-07 4.3): a retirement offers hiring the agent
 * again. Accepting hires once (a second accept does nothing), declining records the correction and creates nothing, and a
 * decision that can be undone offers nothing. Decisions are seeded as the CEO's actions; the hire goes through the real
 * hire command.
 */
test.describe.configure({ mode: 'serial' });

const OWNER = {
  email: runEmail('compensation'),
  name: 'E2E Compensation Owner',
  password: 'compensation-password-12345',
};
const hdr = { Origin: BASE_URL };
let api: APIRequestContext;
let orgId: string;
let workstationId: string;
let projectId: string;

async function hireAndRetire(name: string): Promise<string> {
  const hired = await api.post('/api/agents', {
    data: {
      name,
      roleKey: 'builder',
      seniority: 'junior',
      workstationId,
      projectId,
      runtime: 'mock',
      model: 'sonnet',
    },
  });
  expect(hired.status(), await hired.text()).toBe(201);
  const id = (await hired.json()).id as string;
  const fired = await api.post(`/api/agents/${id}/fire`, { data: {}, headers: hdr });
  expect(fired.ok(), await fired.text()).toBeTruthy();
  return id;
}

async function seedAction(
  cls: string,
  result: Record<string, unknown>,
  inverse: unknown = null,
): Promise<string> {
  const id = randomUUID();
  await q(
    `INSERT INTO ceo_actions (id, org_id, class, action, mode, status, subject_kind, subject_id, reason, confidence, idem_key, result, inverse, created_at, event_seq)
     VALUES ($1,$2,$3,$3,'decided','done','agent','x','e2e',0.9,$4,$5::jsonb,$6::jsonb,now(),1)`,
    [
      id,
      orgId,
      cls,
      `e2e-comp-${id}`,
      JSON.stringify(result),
      inverse === null ? null : JSON.stringify(inverse),
    ],
  );
  return id;
}

// the hired-again agent gets a new name (retired names are kept), so count the active agents of the test computer
const agentCount = async () =>
  (
    await q(`SELECT 1 FROM agents WHERE org_id=$1 AND status<>'retired' AND workstation_id=$2`, [
      orgId,
      workstationId,
    ])
  ).length;
const rehireRows = (agentId: string) =>
  q(`SELECT * FROM ceo_compensations WHERE org_id=$1 AND key=$2`, [orgId, `rehire:${agentId}`]);

test('setup: an owner session, a paired workstation and a project', async () => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  await inviteAndAccept(admin, OWNER);
  await admin.dispose();
  // the built-in CEO (Ada) of the new organization
  execFileSync('pnpm', ['--filter', '@aom/server', 'exec', 'tsx', `${ROOT}/e2e/support/provision-ceo.ts`], {
    cwd: ROOT,
    env: { ...process.env, DATABASE_URL, AOM_NO_LEAN_TEAM: 'true' },
    stdio: 'pipe',
  });
  api = await apiAs(OWNER.email, OWNER.password);
  const code = (await (await api.post('/api/workstations/pairing-codes', { data: {} })).json())
    .code as string;
  const anon = await request.newContext({ baseURL: BASE_URL, extraHTTPHeaders: hdr });
  const paired = await anon.post('/api/runner/pair', {
    data: { code, name: 'Comp Box', platform: 'linux', hostname: 'comp-box', runnerVersion: '0.0.0-e2e' },
  });
  expect(paired.ok(), await paired.text()).toBeTruthy();
  workstationId = ((await paired.json()) as { workstationId: string }).workstationId;
  await anon.dispose();
  const proj = await api.post('/api/projects', { data: { key: 'CMP', name: 'Compensation project' } });
  expect(proj.status(), await proj.text()).toBe(201);
  projectId = (await proj.json()).project.id;
  orgId = (await q<{ org_id: string }>('SELECT org_id FROM projects WHERE id=$1', [projectId]))[0]!.org_id;
});

test('a retirement offers hire again; accepting hires once and a second accept is a no-op', async () => {
  const agentId = await hireAndRetire('Ivy');
  const actionId = await seedAction('agent.retire', { agentId });
  const offer = await api.get(`/api/ceo/corrections/offer?actionId=${actionId}`);
  expect(offer.ok(), await offer.text()).toBeTruthy();
  const o = (await offer.json()).offer;
  expect(o?.kind, 'hire again is on offer').toBe('hire_again');

  const before = await agentCount();
  const first = await api.post('/api/ceo/corrections', {
    headers: hdr,
    data: { actionId, text: 'Do not let her go.', remedy: 'none', compensate: true },
  });
  expect(first.ok(), await first.text()).toBeTruthy();
  const c1 = (await first.json()).compensation;
  expect(c1?.status, JSON.stringify(c1)).toBe('created');
  expect(await agentCount(), 'a new agent was hired').toBe(before + 1);
  expect(await rehireRows(agentId)).toHaveLength(1);

  const second = await api.post('/api/ceo/corrections', {
    headers: hdr,
    data: { actionId, text: 'Do not let her go (again).', remedy: 'none', compensate: true },
  });
  expect(second.ok(), await second.text()).toBeTruthy();
  expect((await second.json()).compensation?.status).toBe('already');
  expect(await agentCount(), 'still one new agent').toBe(before + 1);
  expect(await rehireRows(agentId)).toHaveLength(1);
});

test('declining records the correction and hires nobody', async () => {
  const agentId = await hireAndRetire('Moss');
  const before = await agentCount();
  const actionId = await seedAction('agent.retire', { agentId });
  const res = await api.post('/api/ceo/corrections', {
    headers: hdr,
    data: { actionId, text: 'Wrong call, but leave it.', remedy: 'none', compensate: false },
  });
  expect(res.ok(), await res.text()).toBeTruthy();
  expect((await res.json()).compensation ?? null).toBeNull();
  expect(await agentCount(), 'nobody was hired').toBe(before);
  expect(await rehireRows(agentId)).toHaveLength(0);
  const corrections = (await (await api.get('/api/ceo/corrections')).json()).corrections as any[];
  expect(
    corrections.some((c) => c.actionId === actionId),
    'the correction is recorded',
  ).toBeTruthy();
});

test('a retirement made through an HR fire recommendation (agentIds) also offers hire again', async () => {
  const agentId = await hireAndRetire('Fern');
  const actionId = await seedAction('agent.retire', { effect: 'fired', agentIds: [agentId] });
  const o = (await (await api.get(`/api/ceo/corrections/offer?actionId=${actionId}`)).json()).offer;
  expect(o?.kind).toBe('hire_again');
});

test('a decision that can be undone offers nothing and corrects as before', async () => {
  const actionId = await seedAction(
    'card.create',
    { cardId: randomUUID() },
    { action: 'card.cancel', params: {} },
  );
  const offer = await api.get(`/api/ceo/corrections/offer?actionId=${actionId}`);
  expect(offer.ok(), await offer.text()).toBeTruthy();
  expect((await offer.json()).offer ?? null).toBeNull();
  const res = await api.post('/api/ceo/corrections', {
    headers: hdr,
    data: { actionId, text: 'Not needed.', remedy: 'none', compensate: true },
  });
  expect(res.ok(), await res.text()).toBeTruthy();
  expect((await res.json()).compensation ?? null).toBeNull();
});
