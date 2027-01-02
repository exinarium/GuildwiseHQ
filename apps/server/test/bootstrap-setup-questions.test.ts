import { randomUUID } from 'node:crypto';
import {
  BOOTSTRAP_CAPABILITY,
  BOOTSTRAP_STEPS,
  BOOTSTRAP_WORDS,
  type BootstrapJobDto,
  completePlan,
  PROJECT_PLAN_CAPABILITY,
  type ProjectPlan,
  type ProjectPlanPayload,
} from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { bootstrapPass } from '../src/bootstrap/pass.ts';
import { syncWorkstationHolds } from '../src/commands/workstation-holds.ts';
import { setupAttentionPass } from '../src/push/notifier.ts';
import { uniqueEmail } from './helpers/app.ts';
import { appoint } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, type Session, until, type World } from './helpers/world.ts';

/**
 * The questions a project setup waits on are the real Desk items: the same answer route and rights as on the Desk, in
 * every step, quiet on Home and in pushes only while that person has the setup page open.
 */

const send = vi.hoisted(() => vi.fn());
vi.mock('web-push', () => ({ default: { sendNotification: send, generateVAPIDKeys: () => ({}) } }));

let w: World;
let r: FakeRunner;
let outsider: Session;
let member: Session;
const qa = (sql: string, params?: unknown[]) => q(sql, params) as unknown as Promise<any[]>;
const as = (s: Session, method: string, url: string, body?: unknown) =>
  w.t.req(method, url, { cookie: s.cookie, body });
const owner = (method: string, url: string, body?: unknown) => as(w.owner, method, url, body);
const ctx = () => w.t.app.ctx;

beforeAll(async () => {
  w = await createWorld({
    env: {
      AOM_FIRST_RUN_HIRE_CAP: 'false',
      AOM_VAPID_PUBLIC_KEY: 'BPublicKeyForTests',
      AOM_VAPID_PRIVATE_KEY: 'privateKeyForTests',
      AOM_VAPID_SUBJECT: 'mailto:ops@example.com',
      AOM_PUSH_OFFLINE_GRACE_SECONDS: '0',
      AOM_PUSH_ADVICE_WAIT_SECONDS: '0',
    },
  });
  r = await w.connectRunner({
    capabilities: [PROJECT_PLAN_CAPABILITY, BOOTSTRAP_CAPABILITY, 'runs:1', 'runs:2'],
  });
  await appoint(w);
  outsider = await w.t.userSession(uniqueEmail('outsider'));
  member = await w.t.userSession(uniqueEmail('setup-member'));
  const [{ org_id: orgId }] = await qa('SELECT org_id FROM projects WHERE id=$1', [w.projectId]);
  await w.t.addOrgMember(orgId, member.id, 'member');
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});
beforeEach(() => {
  send.mockReset();
  send.mockResolvedValue({ statusCode: 201 });
});

async function startJob(key: string): Promise<{ jobId: string; projectId: string; orgId: string }> {
  await owner('DELETE', '/api/project-plan');
  const from = r.received.length;
  const res = await owner('POST', '/api/project-plan', {
    source: { kind: 'sentence', text: 'A booking site for my salon with reminders and a deposit.' },
  });
  expect(res.status).toBe(201);
  const cmd = (await r.waitFor('command', (c) => c.command === 'project.plan', 5000, from)) as unknown as {
    commandId: string;
    payload: ProjectPlanPayload;
  };
  const made = completePlan(
    {
      kind: 'plan',
      name: 'Salon bookings',
      key,
      builtWith: {
        pick: { id: 'nextjs', reason: 'Pages, sign-in and payments.' },
        alternatives: [
          { id: 'astro', reason: 'Mostly pages.' },
          { id: 'django', reason: 'Python.' },
        ],
      },
      repository: 'new',
      crew: { preset: 'solo', reason: 'Small.' },
      firstCards: [
        { title: 'Book a slot', description: 'Service, time.' },
        { title: 'Reminders', description: 'Text the day before.' },
      ],
    },
    cmd.payload.facts,
  );
  if (!made.ok) throw new Error(made.reason);
  const plan: ProjectPlan = made.plan;
  r.send('command.result', {
    commandId: cmd.commandId,
    ok: true,
    result: { outcome: 'plan', requestId: cmd.payload.requestId, plan },
  });
  await r.barrier();
  const d = (await owner('GET', '/api/project-plan')).body;
  const start = await owner('POST', '/api/project-plan/start', { version: d.version });
  expect(start.status, JSON.stringify(start.body)).toBe(201);
  const [{ org_id: orgId }] = await qa('SELECT org_id FROM bootstrap_jobs WHERE id=$1', [start.body.jobId]);
  return { ...start.body, orgId };
}

const stepCommand = async (from: number, step: string, attempt = 1) =>
  (await r.waitFor(
    'command',
    (c) =>
      c.command === 'bootstrap.step' &&
      (c.payload as { step: string; attempt: number }).step === step &&
      (c.payload as { attempt: number }).attempt === attempt,
    5000,
    from,
  )) as unknown as { commandId: string };

async function answer(cmd: { commandId: string }, ok: boolean, result: unknown) {
  r.send('command.result', { commandId: cmd.commandId, ok, result });
  await r.barrier();
}
const job = async (id: string, s: Session = w.owner) =>
  (await as(s, 'GET', `/api/bootstrap-jobs/${id}`)).body as BootstrapJobDto;
const stepOf = async (id: string, k: string) => (await job(id)).steps.find((s) => s.key === k)!;

/** The computer asks for a tool for `projectId` (the real `tool.request`, so the Desk item is created by its event). */
async function toolRequest(projectId: string, orgId: string, over: Record<string, unknown> = {}) {
  const requestId = randomUUID();
  r.send('tool.request', {
    requestId,
    projectId,
    orgId,
    toolId: 'node',
    label: 'Node.js',
    version: '22.23.5',
    sizeBytes: 0,
    onList: true,
    needsPasskey: false,
    ...over,
  });
  const itemId = await until(
    async () =>
      (await qa(`SELECT id FROM desk_items WHERE kind='tool' AND data->>'requestId'=$1`, [requestId]))[0]?.id,
    5000,
    'tool item',
  );
  await ctx().services.push?.flush();
  return itemId as string;
}

const subscribe = async (s: Session) =>
  expect(
    (
      await as(s, 'POST', '/api/push/subscriptions', {
        endpoint: `https://push.example.com/send/${randomUUID()}`,
        keys: { p256dh: 'p256dh-key', auth: 'auth-secret' },
      })
    ).status,
  ).toBe(201);
/** The pushes sent for a computer's hold (their tag names the hold's row). */
async function pushedFor(holdId: string) {
  const [row] = await qa('SELECT id FROM workstation_holds WHERE hold_id=$1', [holdId]);
  if (!row) return [];
  return send.mock.calls
    .map((c) => JSON.parse(c[1] as string) as { url: string; tag: string })
    .filter((p) => p.tag.includes(row.id as string));
}
const pushed = async (holdId: string) => (await pushedFor(holdId)).length > 0;
const openCount = async () => (await owner('GET', '/api/desk?status=open')).body.counts.open as number;
const deskItem = async (s: Session, id: string) =>
  ((await as(s, 'GET', '/api/desk?status=open')).body.items as any[]).find((i) => i.id === id);

describe('same item, same route, same rights', () => {
  it('the question on the job is the Desk item, and answering it follows the Desk rules for everyone', async () => {
    const { jobId, projectId, orgId } = await startJob('QRGHT');
    const routine = await toolRequest(projectId, orgId, { toolId: 'node', label: 'Node.js' });
    const passkey = await toolRequest(projectId, orgId, {
      toolId: 'go',
      label: 'Go',
      version: '1.25',
      onList: false,
      needsPasskey: true,
    });
    const j = await job(jobId);
    expect(j.questions?.map((x) => x.id).sort()).toEqual([routine, passkey].sort());
    // the same DTO as the Desk shows, with the same answer rights
    for (const id of [routine, passkey]) {
      const onDesk = await deskItem(w.owner, id);
      const onJob = j.questions!.find((x) => x.id === id)!;
      expect(onJob.canAnswer).toBe(onDesk.canAnswer);
      expect(onJob.kind).toBe(onDesk.kind);
      expect(onDesk.setupJobId).toBe(jobId);
    }

    // a person outside the organization: no setup page, and the answer route refuses as on the Desk
    expect((await as(outsider, 'GET', `/api/bootstrap-jobs/${jobId}`)).status).toBe(404);
    const refused = await as(outsider, 'POST', `/api/desk/${routine}/resolve`, { resolution: 'approved' });
    expect(refused.status).toBeGreaterThanOrEqual(403);
    // a member who may not answer on the Desk is refused by the same route
    const memberView = await deskItem(member, routine);
    if (!memberView?.canAnswer) {
      const m = await as(member, 'POST', `/api/desk/${routine}/resolve`, { resolution: 'approved' });
      expect(m.status).toBeGreaterThanOrEqual(403);
    }
    const [{ status: still }] = await qa('SELECT status FROM desk_items WHERE id=$1', [routine]);
    expect(still).toBe('open');

    // a passkey answer without the passkey is refused, exactly as before; the question stays open
    const noKey = await owner('POST', `/api/desk/${passkey}/resolve`, { resolution: 'approved' });
    expect(noKey.status).toBe(409);
    expect(JSON.stringify(noKey.body)).toMatch(/needs_passkey/);
    expect((await job(jobId)).questions?.map((x) => x.id)).toContain(passkey);

    // the owner answers the routine one: closed on the Desk and on the job, one answer event
    expect((await owner('POST', `/api/desk/${routine}/resolve`, { resolution: 'approved' })).status).toBe(
      200,
    );
    expect(await deskItem(w.owner, routine)).toBeUndefined();
    expect((await job(jobId)).questions?.map((x) => x.id)).not.toContain(routine);
    const [{ n }] = await qa(
      `SELECT count(*)::int AS n FROM events WHERE type='DeskItemResolved' AND payload->>'deskItemId' = $1`,
      [routine],
    );
    expect(n).toBe(1);
    // a second answer (the other place) changes nothing
    expect(
      (await owner('POST', `/api/desk/${routine}/resolve`, { resolution: 'rejected' })).status,
    ).toBeGreaterThanOrEqual(400);
    await owner('POST', `/api/desk/${passkey}/resolve`, { resolution: 'rejected' });
  });
});

describe('every step can show the question it waits on', () => {
  it.each(BOOTSTRAP_STEPS.map((k) => [k]))('the %s step carries the open question', async (key) => {
    const { jobId, projectId, orgId } = await startJob(`Q${key.slice(0, 4).toUpperCase()}`);
    const at = BOOTSTRAP_STEPS.indexOf(key);
    // this step is the current one: the ones before it are done, the ones after it wait
    for (const [i, k] of BOOTSTRAP_STEPS.entries())
      await qa(`UPDATE bootstrap_steps SET state=$3 WHERE job_id=$1 AND step=$2`, [
        jobId,
        k,
        i < at ? 'done' : i === at ? 'running' : 'waiting',
      ]);
    const [{ workstation_id: wsId }] = await qa('SELECT workstation_id FROM bootstrap_jobs WHERE id=$1', [
      jobId,
    ]);
    const [{ id: itemId }] = await qa(
      `INSERT INTO desk_items (id, org_id, project_id, kind, subkind, title, data, created_at, updated_at)
       VALUES (gen_random_uuid(), $1, $2, 'tool', 'on_list', 'Install Node.js', $3, now(), now()) RETURNING id`,
      [orgId, projectId, JSON.stringify({ workstationId: wsId, requestId: randomUUID(), toolId: 'node' })],
    );
    const j = await job(jobId);
    expect(j.steps.find((s) => s.key === key)?.questionIds).toEqual([itemId]);
    expect(j.steps.filter((s) => s.key !== key).every((s) => !s.questionIds?.length)).toBe(true);
    await qa(`UPDATE desk_items SET status='answered', answer_option='rejected' WHERE id=$1`, [itemId]);
    await qa(`UPDATE bootstrap_jobs SET state='failed' WHERE id=$1`, [jobId]);
  });
});

describe('after a yes the setup goes on by itself', () => {
  it('the tools step waits on the question, shows the install, and the next step starts with no Try again', async () => {
    const from = r.received.length;
    const { jobId, projectId, orgId } = await startJob('QRSME');
    await answer(await stepCommand(from, 'repository'), true, {
      ok: true,
      facts: {},
      remoteUrl: 'https://github.com/acme/qrsme',
    });
    const itemId = await toolRequest(projectId, orgId);
    await answer(await stepCommand(from, 'tools'), true, {
      ok: true,
      held: true,
      facts: { waitingOnDesk: 1 },
    });
    await bootstrapPass(ctx());
    let tools = await stepOf(jobId, 'tools');
    expect(tools.state).toBe('running');
    expect(tools.questionIds).toEqual([itemId]);

    // Try again exists only on a failed step: the step never fails, so nobody could press it
    const retryCalls = () =>
      qa(
        `SELECT count(*)::int AS n FROM events
          WHERE type='BootstrapStepFailed' AND payload->>'step' = 'tools' AND payload->>'jobId' = $1`,
        [jobId],
      );
    const [{ n: retriesBefore }] = await retryCalls();
    expect((await owner('POST', `/api/desk/${itemId}/resolve`, { resolution: 'approved' })).status).toBe(200);
    // the step is sent again by itself: the answer triggers the dispatcher, whose pass this is
    await bootstrapPass(ctx());
    const again = await stepCommand(from, 'tools', 2);
    tools = await stepOf(jobId, 'tools');
    expect(tools.state).toBe('running');
    expect(tools.questionIds ?? []).toEqual([]);
    expect(tools.progress).toMatch(/^Installing Node\.js on .+\.\.\.$/);
    await answer(again, true, { ok: true, facts: { toolsDone: 1, toolsTotal: 1 } });
    await stepCommand(from, 'starter');
    expect((await stepOf(jobId, 'tools')).state).toBe('done');
    expect((await stepOf(jobId, 'starter')).state).toBe('running');
    const [{ n: retriesAfter }] = await retryCalls();
    expect(retriesBefore).toBe(0);
    expect(retriesAfter).toBe(0);
  }, 60_000);
});

describe('Not now to a tool', () => {
  /** Runs the job to the tools step held on a real tool question, and refuses it through the Desk route. */
  async function refuseTool(key: string, beforeTools?: (jobId: string) => Promise<void>) {
    const from = r.received.length;
    const { jobId, projectId, orgId } = await startJob(key);
    await answer(await stepCommand(from, 'repository'), true, {
      ok: true,
      facts: {},
      remoteUrl: `https://github.com/acme/${key.toLowerCase()}`,
    });
    await beforeTools?.(jobId);
    const itemId = await toolRequest(projectId, orgId);
    await answer(await stepCommand(from, 'tools'), true, {
      ok: true,
      held: true,
      facts: { waitingOnDesk: 1 },
    });
    await bootstrapPass(ctx());
    expect((await stepOf(jobId, 'tools')).questionIds).toEqual([itemId]);
    expect((await owner('POST', `/api/desk/${itemId}/resolve`, { resolution: 'rejected' })).status).toBe(200);
    return jobId;
  }

  it('a tool the starter needs: the job says so, the setup stops at tools and the callout offers Ask again', async () => {
    const jobId = await refuseTool('NOWRQ');
    const before = await job(jobId);
    const starter = before.toolsNeededBy;
    expect(starter).toBeTruthy();
    await bootstrapPass(ctx());
    const tools = await stepOf(jobId, 'tools');
    expect(tools.state).toBe('failed');
    expect(tools.error?.code).toBe('tools_declined');
    expect(tools.error?.body).toBe(BOOTSTRAP_WORDS.refusedToolRequired('Node.js', starter!));
    expect(tools.canRetry).toBe(true);
    expect((await stepOf(jobId, 'testcopy')).state).toBe('waiting');
  }, 60_000);

  it('a tool the plan can do without: tools and the test copy are skipped and Ready names what is missing', async () => {
    // code that already exists: no starter is made, so the setup can go on without the tool
    const jobId = await refuseTool('NOWOP', async (id) => {
      await qa(
        `UPDATE bootstrap_jobs
            SET spec = jsonb_set(spec, '{repository}', '{"kind":"existing","remote":"https://github.com/acme/nowop","name":"nowop"}'::jsonb)
          WHERE id=$1`,
        [id],
      );
      await qa(
        `UPDATE bootstrap_steps SET state='skipped', facts = '{"notApplicable":true}'::jsonb
          WHERE job_id=$1 AND step IN ('starter','commit')`,
        [id],
      );
    });
    expect((await job(jobId)).toolsNeededBy).toBeUndefined();
    for (let i = 0; i < 3; i++) await bootstrapPass(ctx());
    const j = await job(jobId);
    const tools = j.steps.find((s) => s.key === 'tools')!;
    const copy = j.steps.find((s) => s.key === 'testcopy')!;
    expect(tools.state).toBe('skipped');
    expect(tools.without).toEqual(['Node.js']);
    expect(copy.state).toBe('skipped');
    expect(j.steps.some((s) => s.state === 'failed')).toBe(false);
    expect(j.state).toBe('done');
    expect(j.ready?.missing).toEqual(expect.arrayContaining(['Node.js', BOOTSTRAP_WORDS.missingTestCopy]));
  }, 60_000);
});

/**
 * The computer holds a step of `projectId` (the approval to prepare the environment): the hold's command carries the
 * project, as env.ensure does. `open` is the computer's whole list (a hold left out of it is closed).
 */
async function holdList(open: { id: string; commandId?: string }[]) {
  const created = await syncWorkstationHolds(
    ctx(),
    { id: w.workstationId, userId: w.owner.id },
    open.map((h) => ({
      id: h.id,
      kind: 'env.ensure',
      ...(h.commandId ? { commandId: h.commandId } : {}),
      summary: 'prepare the environment for the project',
      commandHash: 'c'.repeat(64),
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    })),
  );
  await ctx().services.push?.flush();
  return created;
}
/** A runner command of the job that names its project (the command a hold of the setup holds). */
async function projectCommand(from: number, projectId: string): Promise<string> {
  const { commandId } = await stepCommand(from, 'repository');
  await qa(
    `UPDATE runner_commands SET payload = payload || jsonb_build_object('projectId', $2::text) WHERE id=$1`,
    [commandId, projectId],
  );
  return commandId;
}
const itemOfHold = async (holdId: string) =>
  (await qa('SELECT desk_item_id FROM workstation_holds WHERE hold_id=$1', [holdId]))[0]
    ?.desk_item_id as string;

describe('quiet while the setup page is open', () => {
  it('no push and no Home count for its questions while open; the held push comes once it closes', async () => {
    await subscribe(w.owner);
    const from = r.received.length;
    const { jobId, projectId } = await startJob('QQUIT');
    const cmd = await projectCommand(from, projectId);
    const list: { id: string; commandId?: string }[] = [];

    // page closed: the setup's hold pushes and counts as before
    list.push({ id: 'qquit-loud', commandId: cmd });
    await holdList(list);
    const loud = await itemOfHold('qquit-loud');
    expect((await job(jobId)).questions?.map((x) => x.id)).toContain(loud);
    await until(() => pushed('qquit-loud'), 5000, 'push while closed');
    const counted = await openCount();

    // page open: its questions stop counting, and a new one neither pushes nor counts
    expect((await owner('PUT', `/api/bootstrap-jobs/${jobId}/page-open`)).status).toBe(204);
    const whileOpen = await openCount();
    expect(whileOpen).toBe(counted - 1);
    list.push({ id: 'qquit-quiet', commandId: cmd });
    await holdList(list);
    const quiet = await itemOfHold('qquit-quiet');
    expect(await pushedFor('qquit-quiet')).toEqual([]);
    expect(await openCount()).toBe(whileOpen);
    const [held] = await qa('SELECT job_id, user_id FROM bootstrap_push_quieted WHERE desk_item_id=$1', [
      quiet,
    ]);
    expect(held).toEqual({ job_id: jobId, user_id: w.owner.id });

    // a hold that is not this setup's (no project): it still pushes and counts
    list.push({ id: 'qquit-other' });
    await holdList(list);
    await until(() => pushed('qquit-other'), 5000, 'other hold push');
    expect(await openCount()).toBe(whileOpen + 1);

    // a question answered while the page is open (decided on the computer) is not pushed later
    list.push({ id: 'qquit-answered', commandId: cmd });
    await holdList(list);
    const answered = await itemOfHold('qquit-answered');
    expect(await pushedFor('qquit-answered')).toEqual([]);
    list.pop();
    await holdList(list);
    const [{ status }] = await qa('SELECT status FROM desk_items WHERE id=$1', [answered]);
    expect(status).not.toBe('open');

    // the page closes: the counts are back and the held push goes out, pointing at the setup page
    expect((await owner('DELETE', `/api/bootstrap-jobs/${jobId}/page-open`)).status).toBe(204);
    expect(await openCount()).toBe(whileOpen + 3);
    // two passes at once (two dispatchers) still push it once
    await Promise.all([setupAttentionPass(ctx()), setupAttentionPass(ctx())]);
    await until(() => pushed('qquit-quiet'), 5000, 'held push');
    await ctx().services.push?.flush();
    expect(await pushedFor('qquit-quiet')).toHaveLength(1);
    expect((await pushedFor('qquit-quiet'))[0]?.url).toBe(`/new/${jobId}`);
    expect(await pushedFor('qquit-answered')).toEqual([]);
    expect(await qa('SELECT 1 FROM bootstrap_push_quieted WHERE job_id=$1', [jobId])).toEqual([]);
    await holdList([]);
  }, 60_000);

  it('a mark that runs out (the page was lost) brings attention back, only for that person', async () => {
    await subscribe(w.owner);
    const from = r.received.length;
    const { jobId, projectId } = await startJob('QEXPR');
    const cmd = await projectCommand(from, projectId);
    expect((await owner('PUT', `/api/bootstrap-jobs/${jobId}/page-open`)).status).toBe(204);
    const before = await openCount();
    await holdList([{ id: 'qexpr-quiet', commandId: cmd }]);
    expect(await pushedFor('qexpr-quiet')).toEqual([]);
    expect(await openCount()).toBe(before);
    // another person's mark on the same job changes nothing for the owner
    await qa(`INSERT INTO bootstrap_page_open (job_id, user_id, expires_at) VALUES ($1, $2, $3)`, [
      jobId,
      member.id,
      new Date(Date.now() + 60_000),
    ]);

    // the heartbeat stopped: the mark runs out after its 45 seconds
    await qa(`UPDATE bootstrap_page_open SET expires_at=$3 WHERE job_id=$1 AND user_id=$2`, [
      jobId,
      w.owner.id,
      new Date(Date.now() - 1000),
    ]);
    expect(await openCount()).toBe(before + 1);
    await setupAttentionPass(ctx());
    await until(() => pushed('qexpr-quiet'), 5000, 'held push after expiry');
    expect((await pushedFor('qexpr-quiet'))[0]?.url).toBe(`/new/${jobId}`);
    expect(
      await qa('SELECT 1 FROM bootstrap_page_open WHERE job_id=$1 AND user_id=$2', [jobId, w.owner.id]),
    ).toEqual([]);
    expect(
      await qa('SELECT 1 FROM bootstrap_page_open WHERE job_id=$1 AND user_id=$2', [jobId, member.id]),
    ).toHaveLength(1);
    await holdList([]);
  }, 60_000);
});
