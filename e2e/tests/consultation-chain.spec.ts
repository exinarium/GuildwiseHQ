import { execFileSync } from 'node:child_process';
import { type APIRequestContext, expect, test } from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { q, waitFor } from '../support/db.ts';
import { ADMIN, BASE_URL, DATABASE_URL, paths, ROOT, runEmail } from '../support/env.ts';
import { killRunner, pairRunner, startRunner } from '../support/runner.ts';

// Agents ask each other: routing to the colleague who knows most, the chain colleague → Ada → owner, a file order two
// cards agree on, a group Ada opens and owner-only decisions. One owner with Ada, a paired mock runner (it announces the
// consultation chain), one project and four agents. The agent side (`aom consult ask`, `aom question`, a consult turn's
// report) goes through the server's own commands (support/consult-chain.ts); routing, dispatch and the chain are the
// running server's. The project is paused while turns are given by hand, so the live dispatcher does not take them;
// the last test resumes it and lets the real runner take the colleague step.
test.describe.configure({ mode: 'serial' });

const HOME = paths.runnerHome('consultation-chain');
const OWNER = { email: runEmail('chain-owner'), name: 'Chain Owner', password: 'chain-password-12345' };

let api: APIRequestContext;
let orgId = '';
let adaId = '';
let projectId = '';
let workstationId = '';
const agent: Record<'ann' | 'ivan' | 'kim' | 'tess', string> = { ann: '', ivan: '', kim: '', tess: '' };
const card: Record<'x' | 'y' | 'z', { id: string; ref: string }> = {
  x: { id: '', ref: '' },
  y: { id: '', ref: '' },
  z: { id: '', ref: '' },
};
let annShift = '';

function tsx(script: string, args: string[]): any {
  const out = execFileSync(
    'pnpm',
    ['--filter', '@aom/server', 'exec', 'tsx', `${ROOT}/e2e/support/${script}`, ...args],
    {
      cwd: ROOT,
      env: { ...process.env, DATABASE_URL, AOM_NO_LEAN_TEAM: 'true' },
      stdio: 'pipe',
    },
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

/** Gives `agentId` the next turn of the consultation and sends its report; returns the report's result. */
function turn(consultationId: string, agentId: string, report: Record<string, unknown>): any {
  const t = chain('turn', { consultationId, agentId });
  expect(t.error, JSON.stringify(t)).toBeUndefined();
  return chain('report', { shiftId: t.shiftId, report });
}

const ownerItemCount = async () =>
  (
    await q<{ n: number }>(
      `SELECT count(*)::int AS n FROM desk_items d JOIN projects p ON p.id = d.project_id
        WHERE p.org_id=$1 AND d.routed_to='manager'`,
      [orgId],
    )
  )[0]!.n;
const consultation = async (id: string) => (await q<any>('SELECT * FROM consultations WHERE id=$1', [id]))[0];
const answerers = (id: string) =>
  q<any>(
    'SELECT agent_id, routing, stance FROM consultation_answerers WHERE consultation_id=$1 ORDER BY position',
    [id],
  );
const eventTypes = async (stream: string) =>
  (await q<{ type: string }>('SELECT type FROM events WHERE stream_id=$1 ORDER BY seq', [stream])).map(
    (e) => e.type,
  );
async function auditOf(type: string): Promise<unknown[]> {
  const res = await api.get(`/api/org/audit/export?format=json&type=${type}`);
  expect(res.status(), await res.text()).toBe(200);
  const parsed = JSON.parse(await res.text());
  return (Array.isArray(parsed) ? parsed : (parsed.rows ?? parsed.entries ?? [])) as unknown[];
}
const inAudit = async (type: string, id: string) =>
  (await auditOf(type)).some((e) => JSON.stringify(e).includes(id));
/** The items open on the owner's Desk (the default view). */
const ownerDeskIds = async () =>
  ((await (await api.get('/api/desk')).json()).items as Array<{ id: string }>).map((i) => i.id);

test.beforeAll(async () => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  await inviteAndAccept(admin, OWNER);
  await admin.dispose();
  execFileSync('pnpm', ['--filter', '@aom/server', 'exec', 'tsx', `${ROOT}/e2e/support/provision-ceo.ts`], {
    cwd: ROOT,
    env: { ...process.env, DATABASE_URL, AOM_NO_LEAN_TEAM: 'true' },
    stdio: 'pipe',
  });
  api = await apiAs(OWNER.email, OWNER.password);
  orgId = (await (await api.get('/api/org')).json()).id as string;
});

test.afterAll(async () => {
  killRunner('SIGTERM', HOME);
  await api?.dispose();
});

test('setup: the runner announces the consultation chain, Ada is reachable, four agents, cards X, Y and Z', async () => {
  const code = (await (await api.post('/api/workstations/pairing-codes', { data: {} })).json())
    .code as string;
  pairRunner(BASE_URL, code, 'Chain Box', HOME);
  startRunner({ AOM_MOCK_STEP_MS: '200' }, HOME);
  const ws = await waitFor(
    'runner connected',
    async () => (await (await api.get('/api/workstations')).json()).workstations as any[],
    (w) => w[0]?.connected === true,
    30_000,
  );
  workstationId = ws[0].id;
  // the runner of this branch announces consult-chain:1, so its agents can take a colleague step
  await waitFor(
    'the runner announces consult-chain:1',
    async () =>
      (
        await q<any>('SELECT capabilities FROM workstation_capabilities WHERE workstation_id=$1', [
          workstationId,
        ])
      )[0],
    (r) => Array.isArray(r?.capabilities) && r.capabilities.includes('consult-chain:1'),
    30_000,
  );
  const agents = (await (await api.get('/api/agents')).json()).agents as any[];
  const ada = agents.find((a) => a.roleKey === 'ceo' || a.isCeo || a.role === 'ceo');
  expect(ada, 'the organization has its CEO').toBeTruthy();
  adaId = ada.id;
  const patch = await api.patch(`/api/agents/${adaId}`, { data: { runtime: 'mock', model: 'mock' } });
  expect(patch.ok(), await patch.text()).toBeTruthy();
  await waitFor(
    'Ada reachable',
    async () => (await (await api.get('/api/ceo/status')).json()) as any,
    (s) => s?.state === 'active' && s?.offlineReason === null,
    30_000,
  );

  const p = await api.post('/api/projects', {
    data: { key: 'CCH', name: 'Consult chain', workflowKey: 'code' },
  });
  expect(p.status(), await p.text()).toBe(201);
  projectId = (await p.json()).project.id;
  // paused: nothing is dispatched on its own while the turns are given by hand
  const pause = await api.post(`/api/projects/${projectId}/pause`, {
    data: { reason: 'consultation chain e2e' },
  });
  expect(pause.ok(), await pause.text()).toBeTruthy();

  const hire = async (name: string, roleKey: string, seniority: string) => {
    const r = await api.post('/api/agents', {
      data: { name, roleKey, seniority, workstationId, runtime: 'mock', model: 'mock' },
    });
    expect(r.status(), await r.text()).toBe(201);
    const body = await r.json();
    return (body.agent?.id ?? body.id) as string;
  };
  agent.ann = await hire('Ann', 'builder', 'junior');
  agent.ivan = await hire('Ivan', 'builder', 'senior');
  agent.kim = await hire('Kim', 'architect', 'senior');
  agent.tess = await hire('Tess', 'tester', 'senior');

  for (const key of ['x', 'y', 'z'] as const) {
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
  }
  // card Y was built by Ivan on its own branch; Ann holds card X in a running build shift
  await q(`UPDATE cards SET original_builder_agent_id=$2, branch_name='guildwise/cch-y' WHERE id=$1`, [
    card.y.id,
    agent.ivan,
  ]);
  const s = chain('card-shift', { orgId, agentId: agent.ann, cardId: card.x.id });
  expect(s.error, JSON.stringify(s)).toBeUndefined();
  annShift = s.shiftId;
});

test('AC1: a builder on card X asks about card Y’s branch: routed to the agent who built Y, with the stored reason', async () => {
  const before = await ownerItemCount();
  const r = chain('ask', {
    shiftId: annShift,
    params: { question: 'Does your branch change the cache key format?', aboutBranch: 'guildwise/cch-y' },
  });
  expect(r.error, JSON.stringify(r)).toBeNull();
  expect(r.ok).toBe(true);
  expect(r.result.answerer).toBe('Ivan');
  const id = r.result.consultationId as string;
  const c = await consultation(id);
  expect(c).toMatchObject({
    asker_kind: 'agent',
    asker_agent_id: agent.ann,
    asker_card_id: card.x.id,
    branch: 'guildwise/cch-y',
  });
  const [a] = await answerers(id);
  expect(a.agent_id).toBe(agent.ivan);
  // the reason names card Y, found from its branch
  expect(a.routing).toMatchObject({ code: 'subject_builder', subjectCardId: card.y.id });
  expect(a.routing.text).toContain('Ivan');
  console.log(`AC1 routing: ${JSON.stringify(a.routing)}`);

  // Ivan answers: the consultation ends with his answer; nothing goes to Ada or the owner
  const out = turn(id, agent.ivan, { op: 'answer', text: 'No, the key format stays; only the TTL changes.' });
  expect(out).toMatchObject({ accepted: true });
  expect(await consultation(id)).toMatchObject({ status: 'ended', outcome: 'answer' });
  expect(await eventTypes(`consultation-${id}`)).not.toContain('ConsultationEscalated');
  expect(await ownerItemCount()).toBe(before);
});

test('AC2: a design question with no known author or reviewer goes to a senior of the fitting role', async () => {
  const r = chain('ask', {
    shiftId: annShift,
    params: { question: 'Should the cache layer be split into its own module?', topic: 'design' },
  });
  expect(r.error, JSON.stringify(r)).toBeNull();
  const id = r.result.consultationId as string;
  const [a] = await answerers(id);
  expect(a.agent_id).toBe(agent.kim);
  expect(a.routing).toMatchObject({ code: 'senior_of_role' });
  console.log(`AC2 routing: ${JSON.stringify(a.routing)}`);
  expect(turn(id, agent.kim, { op: 'answer', text: 'Not now; keep it in src/cache.ts.' })).toMatchObject({
    accepted: true,
  });
  expect((await consultation(id)).status).toBe('ended');
});

test('AC3: a card question a colleague answers becomes a read-only consultation and never reaches Ada or the owner', async () => {
  const before = await ownerItemCount();
  const r = chain('raise', {
    shiftId: annShift,
    text: 'Does the cache key in src/cache.ts include the tenant id?',
    topic: 'code',
  });
  expect(r.accepted, JSON.stringify(r)).toBe(true);
  const item = r.deskItemId as string;
  const [c] = await q<any>(`SELECT * FROM consultations WHERE desk_item_id=$1`, [item]);
  expect(c, 'a colleague consultation carries the question').toBeTruthy();
  expect(c).toMatchObject({ kind: 'question', asker_card_id: card.x.id, status: 'open' });
  const [a] = await answerers(c.id);
  expect(a.agent_id).toBe(agent.ivan);
  expect(a.routing?.code).toBeTruthy();
  const [d] = await q<any>('SELECT routed_to, routed_agent_id FROM desk_items WHERE id=$1', [item]);
  expect(d.routed_to).not.toBe('manager');

  expect(
    turn(c.id, agent.ivan, { op: 'answer', text: 'Yes, see tenantKey() in src/cache.ts.' }),
  ).toMatchObject({
    accepted: true,
  });
  expect(await consultation(c.id)).toMatchObject({ status: 'ended', outcome: 'answer' });
  const types = await eventTypes(`desk-${item}`);
  expect(types).toContain('QuestionAnswered');
  expect(types).not.toContain('QuestionEscalated');
  expect((await q<any>('SELECT status, routed_to FROM desk_items WHERE id=$1', [item]))[0].status).not.toBe(
    'open',
  );
  expect(await ownerItemCount()).toBe(before);
  expect(await ownerDeskIds()).not.toContain(item);
});

test('AC4: two cards that change the same file agree on an order without the owner; the dependency is recorded and enforced', async () => {
  const before = await ownerItemCount();
  // an order naming a third card is refused at the ask
  const foreign = chain('ask', {
    shiftId: annShift,
    params: {
      question: 'We both change src/cache.ts; who goes first?',
      aboutCard: card.y.ref,
      proposeOrder: { first: card.z.ref, after: card.x.ref },
    },
  });
  expect(foreign.ok).toBe(false);
  expect(foreign.error).toContain('may only name the two cards');

  const r = chain('ask', {
    shiftId: annShift,
    params: {
      question: 'We both change src/cache.ts; yours is nearly done, so yours first?',
      aboutCard: card.y.ref,
      aboutFile: 'src/cache.ts',
      proposeOrder: { first: card.y.ref, after: card.x.ref },
    },
  });
  expect(r.error, JSON.stringify(r)).toBeNull();
  expect(r.result.answerer).toBe('Ivan');
  const id = r.result.consultationId as string;
  expect(await consultation(id)).toMatchObject({
    kind: 'order',
    asker_card_id: card.x.id,
    card_id: card.y.id,
  });
  const list = await answerers(id);
  expect(list.map((x) => x.agent_id)).toEqual([agent.ivan, agent.ann]);
  expect(list[0].routing).toMatchObject({ code: 'subject_builder' });

  // at a turn, a foreign card is refused too (Ivan's turn stays his: he tries again in the same consult shift)
  const ivanTurn = chain('turn', { consultationId: id, agentId: agent.ivan });
  expect(ivanTurn.error, JSON.stringify(ivanTurn)).toBeUndefined();
  const bad = chain('report', {
    shiftId: ivanTurn.shiftId,
    report: { op: 'decision', text: 'Z first.', order: { first: card.z.ref, after: card.x.ref } },
  });
  expect(bad.accepted).toBe(false);
  expect(String(bad.error)).toContain('may only name the two cards');
  expect((await consultation(id)).status).not.toBe('ended');
  expect(
    (
      await q<any>('SELECT 1 FROM card_dependencies WHERE card_id=$1 AND depends_on_card_id=$2', [
        card.x.id,
        card.z.id,
      ])
    ).length,
  ).toBe(0);

  // Ivan agrees with the proposal
  expect(
    chain('report', { shiftId: ivanTurn.shiftId, report: { op: 'agree', text: 'Fine, mine first.' } }),
  ).toMatchObject({ accepted: true });
  expect(await consultation(id)).toMatchObject({ status: 'ended', outcome: 'decision' });
  const deps = await q<any>('SELECT depends_on_card_id FROM card_dependencies WHERE card_id=$1', [card.x.id]);
  expect(deps.map((d) => d.depends_on_card_id)).toContain(card.y.id);
  expect(
    (await q<any>('SELECT depends_on_card_id FROM card_dependencies WHERE card_id=$1', [card.y.id])).map(
      (d) => d.depends_on_card_id,
    ),
  ).not.toContain(card.x.id);
  // the owner sees it on card X as a dependency on Y (enforced by the dispatcher until Y lands)
  const detail = await (await api.get(`/api/cards/${card.x.id}`)).json();
  expect(JSON.stringify(detail.dependencies ?? detail.card?.dependencies ?? detail)).toContain(card.y.id);
  const [applied] = await q<any>(
    `SELECT payload FROM events WHERE stream_id=$1 AND type='ConsultationOrderApplied'`,
    [`consultation-${id}`],
  );
  expect(applied.payload).toMatchObject({ applied: true, firstCardId: card.y.id, thenCardId: card.x.id });
  expect(await ownerItemCount()).toBe(before);
  expect(await inAudit('ConsultationOrderApplied', id)).toBe(true);
});

test('AC5: Ada brings three agents into one group consultation; it ends with a single outcome within its limits', async () => {
  const opened = openConsultation({
    orgId,
    askerKind: 'ceo',
    askerAgentId: adaId,
    answererAgentIds: [agent.ivan, agent.kim, agent.tess],
    projectId,
    question: [
      { kind: 'text', text: 'How do we prove the cache change does not leak data between tenants?' },
    ],
    kind: 'group',
    rounds: 1,
  });
  expect(opened.error, JSON.stringify(opened)).toBeUndefined();
  const id = opened.consultationId as string;
  expect((await answerers(id)).map((a) => a.agent_id)).toEqual([agent.ivan, agent.kim, agent.tess]);
  expect(
    turn(id, agent.ivan, { op: 'decision', text: 'A test with two tenants that reads the other key.' }),
  ).toMatchObject({
    accepted: true,
  });
  expect((await consultation(id)).status).not.toBe('ended');
  expect(turn(id, agent.kim, { op: 'agree', text: 'Agreed.' })).toMatchObject({ accepted: true });
  expect((await consultation(id)).status).not.toBe('ended');
  expect(turn(id, agent.tess, { op: 'agree', text: 'Agreed; I will add it to the E2E.' })).toMatchObject({
    accepted: true,
  });
  const c = await consultation(id);
  expect(c).toMatchObject({ status: 'ended', outcome: 'decision', kind: 'group' });
  // within its limits: one round of each of the three participants at most
  expect(c.rounds_used).toBeLessThanOrEqual(3);
  const ended = (await eventTypes(`consultation-${id}`)).filter((t) => t === 'ConsultationEnded');
  expect(ended).toHaveLength(1);
  // a fourth turn after the end is refused
  const late = chain('turn', { consultationId: id, agentId: agent.ivan });
  expect(late.error?.code).toBe('consultation_state');
  console.log(
    `AC5 group: ${JSON.stringify({ rounds_used: c.rounds_used, max_rounds: c.max_rounds, outcome: c.outcome })}`,
  );
});

test('AC6: owner-only decisions (budget, approval) go straight to the owner and are never settled by agents', async () => {
  const consultCount = async () =>
    (await q<{ n: number }>('SELECT count(*)::int AS n FROM consultations WHERE org_id=$1', [orgId]))[0]!.n;
  const before = await consultCount();
  // a budget question through `aom consult ask`: no consultation, a Desk item for the owner
  const r = chain('ask', {
    shiftId: annShift,
    params: { question: 'May we raise the monthly budget for the test site?' },
  });
  expect(r.error, JSON.stringify(r)).toBeNull();
  expect(r.result.status).toBe('owner');
  const item = r.result.deskItemId as string;
  const [d] = await q<any>('SELECT routed_to, data FROM desk_items WHERE id=$1', [item]);
  expect(d.routed_to).toBe('manager');
  expect(d.data.ownerOnly).toEqual({ category: 'spending' });
  expect(await ownerDeskIds()).toContain(item);

  // approval questions through `aom question` (a production release, and one the agent marks --topic owner): straight
  // to the owner's Desk, never held for Ada or a colleague
  for (const [text, topic, category] of [
    ['Can we release to production tonight, before the review?', undefined, 'production_release'],
    ['Do you approve merging card X before the release review?', 'owner', 'members'],
  ] as const) {
    const q2 = chain('raise', {
      shiftId: annShift,
      text,
      options: ['Approve', 'Not now'],
      ...(topic ? { topic } : {}),
    });
    expect(q2.accepted, JSON.stringify(q2)).toBe(true);
    const [d2] = await q<any>('SELECT routed_to, routed_agent_id, data FROM desk_items WHERE id=$1', [
      q2.deskItemId,
    ]);
    console.log(`AC6 approval item (${text}): ${JSON.stringify(d2)}`);
    expect(d2.routed_to).toBe('manager');
    expect(d2.routed_agent_id).toBeNull();
    expect(d2.data?.ownerOnly?.category).toBe(category);
    expect(await q('SELECT id FROM consultations WHERE desk_item_id=$1', [q2.deskItemId])).toEqual([]);
    expect(await ownerDeskIds()).toContain(q2.deskItemId);
  }
  expect(await consultCount()).toBe(before);
});

test('AC3/AC7 live: the real runner takes the colleague step; with no answer it goes to Ada (not the owner) and everything is in the audit log', async () => {
  test.setTimeout(420_000);
  const r = chain('raise', {
    shiftId: annShift,
    text: 'Is the old import script in tools/ still used by anything?',
    topic: 'code',
  });
  expect(r.accepted, JSON.stringify(r)).toBe(true);
  const item = r.deskItemId as string;
  const [c] = await q<any>(`SELECT * FROM consultations WHERE desk_item_id=$1`, [item]);
  expect(c, 'a colleague consultation carries the question').toBeTruthy();
  expect((await answerers(c.id))[0].agent_id).toBe(agent.ivan);
  const ownerBefore = await ownerItemCount();

  // the consult shifts of the turns given by hand end as a real session does, so the workstation's consultation slot is
  // free again
  await q(
    `UPDATE shifts SET status='ended', ended_at=now() WHERE org_id=$1 AND kind='consult' AND status='running'`,
    [orgId],
  );
  // resume: the live dispatcher sends the colleague step to Ivan's workstation as a consult shift
  const resume = await api.post(`/api/projects/${projectId}/resume`, { data: {} });
  expect(resume.ok(), await resume.text()).toBeTruthy();
  const shift = await waitFor(
    'a consult shift for the colleague step',
    async () =>
      (await q<any>(`SELECT kind, card_id, agent_id FROM shifts WHERE consultation_id=$1`, [c.id]))[0],
    (s) => !!s,
    90_000,
  );
  expect(shift).toMatchObject({ kind: 'consult', card_id: null, agent_id: agent.ivan });
  // the mock colleague gives no answer: the step ends no_answer at its limit and goes up to Ada
  const ended = await waitFor(
    'the colleague step ends',
    async () => consultation(c.id),
    (x) => x?.status === 'ended',
    300_000,
  );
  expect(ended.outcome).toBe('no_answer');
  const [esc] = await q<any>(
    `SELECT payload FROM events WHERE stream_id=$1 AND type='ConsultationEscalated'`,
    [`consultation-${c.id}`],
  );
  console.log(`live colleague step: ${JSON.stringify({ end: ended.end_reason, escalated: esc?.payload })}`);
  expect(esc?.payload?.toStep).toBe('ada');
  const descTypes = await eventTypes(`desk-${item}`);
  expect(descTypes).toContain('QuestionEscalated');
  expect(descTypes).not.toContain('QuestionAnswered');
  // at this step the question is Ada's, not the owner's
  const [d] = await q<any>('SELECT routed_to, routed_agent_id, status FROM desk_items WHERE id=$1', [item]);
  console.log(`after the colleague step: ${JSON.stringify(d)}`);
  expect(d.routed_to).not.toBe('manager');
  expect(d.routed_agent_id).toBe(adaId);
  expect(await ownerItemCount()).toBe(ownerBefore);

  // AC7: agent-to-agent consultations are in the audit log like the ones Ada opens
  expect(await inAudit('ConsultationOpened', c.id)).toBe(true);
  expect(await inAudit('ConsultationEnded', c.id)).toBe(true);
  expect(await inAudit('ConsultationEscalated', c.id)).toBe(true);
  await api.post(`/api/projects/${projectId}/pause`, { data: { reason: 'done' } });
});
