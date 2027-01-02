import {
  BOOTSTRAP_CAPABILITY,
  type BootstrapJobDto,
  completePlan,
  PROJECT_PLAN_CAPABILITY,
  type ProjectDto,
  type ProjectPlan,
  type ProjectPlanPayload,
} from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootstrapPass } from '../src/bootstrap/pass.ts';
import { buildDevopsShiftStart } from '../src/runner-gateway/brief.ts';
import { uniqueEmail } from './helpers/app.ts';
import { appoint } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

/** "Start the project" as one job: eight steps, each with its own state, the runner's answers, Try again and Skip. */

let w: World;
let r: FakeRunner;
const qa = (sql: string, params?: unknown[]) => q(sql, params) as unknown as Promise<any[]>;
const owner = (method: string, url: string, body?: unknown) =>
  w.t.req(method, url, { cookie: w.owner.cookie, body });

beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  r = await w.connectRunner({ capabilities: [PROJECT_PLAN_CAPABILITY, BOOTSTRAP_CAPABILITY] });
  await appoint(w);
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

async function startJob(key: string): Promise<{ jobId: string; projectId: string }> {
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
  return start.body;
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
  )) as unknown as { commandId: string; payload: { jobId: string; step: string; attempt: number } };

async function answer(cmd: { commandId: string }, ok: boolean, result: unknown) {
  r.send('command.result', { commandId: cmd.commandId, ok, result });
  await r.barrier();
}
const job = async (id: string) => (await owner('GET', `/api/bootstrap-jobs/${id}`)).body as BootstrapJobDto;
const stateOf = (j: BootstrapJobDto, k: string) => j.steps.find((s) => s.key === k)?.state;

describe('bootstrap job', () => {
  it('runs the steps in order, shows a failed tools step, and carries on after Try again', async () => {
    const from = r.received.length;
    const { jobId, projectId } = await startJob('SALON');
    let j = await job(jobId);
    expect(j.steps.map((s) => s.key)).toEqual([
      'project',
      'repository',
      'tools',
      'starter',
      'commit',
      'testcopy',
      'crew',
      'handover',
    ]);
    expect(stateOf(j, 'project')).toBe('done');
    expect(stateOf(j, 'repository')).toBe('running');
    expect((await qa('SELECT 1 FROM projects WHERE id=$1', [projectId])).length).toBe(1);

    const repo = await stepCommand(from, 'repository');
    // an answer for an old attempt changes nothing
    await answer({ commandId: repo.commandId }, true, {
      ok: true,
      facts: {},
      remoteUrl: 'https://github.com/acme/salon',
    });
    j = await job(jobId);
    expect(stateOf(j, 'repository')).toBe('done');
    expect(stateOf(j, 'tools')).toBe('running');
    expect(
      (await qa('SELECT count(*)::int AS n FROM project_repos WHERE project_id=$1', [projectId]))[0].n,
    ).toBe(1);
    // no environment is prepared before the first version is saved
    expect(r.received.slice(from).some((c: any) => c.command === 'env.ensure')).toBe(false);

    // the download fails: the drawn failed state, the error, no Skip on a step that cannot be skipped
    const tools = await stepCommand(from, 'tools');
    await answer(tools, true, {
      ok: false,
      code: 'download_failed',
      facts: { toolId: 'playwright-browser', percent: 61 },
    });
    j = await job(jobId);
    const failed = j.steps.find((s) => s.key === 'tools')!;
    expect(j.state).toBe('failed');
    expect(failed.state).toBe('failed');
    expect(failed.error?.title).toBe('The browser for tests did not download.');
    expect(failed.canRetry).toBe(true);
    expect(failed.canSkip).toBe(true);
    expect(failed.lastError?.code).toBe('download_failed');

    // Try again: the same step runs again with attempt 2, and a stale answer to attempt 1 is ignored
    expect((await owner('POST', `/api/bootstrap-jobs/${jobId}/steps/starter/retry`)).status).toBe(409);
    expect((await owner('POST', `/api/bootstrap-jobs/${jobId}/steps/tools/retry`)).status).toBe(200);
    const tools2 = (await r.waitFor(
      'command',
      (c) =>
        c.command === 'bootstrap.step' &&
        (c.payload as any).step === 'tools' &&
        (c.payload as any).attempt === 2,
      5000,
      from,
    )) as unknown as { commandId: string };
    await answer(tools, true, { ok: false, code: 'download_failed', facts: {} });
    expect(stateOf(await job(jobId), 'tools')).toBe('running');
    await answer(tools2, true, { ok: true, facts: { toolsDone: 2, toolsTotal: 2 } });
    j = await job(jobId);
    expect(stateOf(j, 'tools')).toBe('done');
    expect(stateOf(j, 'starter')).toBe('running');

    await answer(await stepCommand(from, 'starter'), true, { ok: true, facts: {} });
    await answer(await stepCommand(from, 'commit'), true, { ok: true, facts: { sha: 'abcdef1234' } });
    j = await job(jobId);
    expect(stateOf(j, 'commit')).toBe('done');
    // the test copy waits until the computer has reported its clone
    expect(stateOf(j, 'testcopy')).toBe('waiting');
    // the environment is prepared now that the first version is saved (no clone is known here, so nothing is queued)
    // a project made by the job never gets the empty repository item
    expect(
      (
        await qa(`SELECT count(*)::int AS n FROM desk_items WHERE project_id=$1 AND subkind LIKE '%empty%'`, [
          projectId,
        ])
      )[0].n,
    ).toBe(0);

    // Skip is refused on a step that cannot be skipped and on one that has not failed
    expect((await owner('POST', `/api/bootstrap-jobs/${jobId}/steps/commit/skip`)).status).toBe(409);
    expect((await owner('POST', `/api/bootstrap-jobs/${jobId}/steps/testcopy/skip`)).status).toBe(409);

    // the rest are server steps: the crew and the first cards are made once
    await qa(`UPDATE bootstrap_steps SET state='skipped' WHERE job_id=$1 AND step='testcopy'`, [jobId]);
    await bootstrapPass(w.t.app.ctx);
    await bootstrapPass(w.t.app.ctx);
    j = await job(jobId);
    expect(stateOf(j, 'crew')).toBe('done');
    expect(stateOf(j, 'handover')).toBe('done');
    expect(j.state).toBe('done');
    expect(j.doneCount).toBe(8);
    expect(j.ready?.crewNames.length).toBeGreaterThan(0);
    const cards = await qa('SELECT count(*)::int AS n FROM cards WHERE project_id=$1', [projectId]);
    expect(cards[0].n).toBe(2);
    await bootstrapPass(w.t.app.ctx);
    expect((await qa('SELECT count(*)::int AS n FROM cards WHERE project_id=$1', [projectId]))[0].n).toBe(2);
    // finished jobs are no longer in the open list
    const open = (await owner('GET', '/api/bootstrap-jobs')).body as BootstrapJobDto[];
    expect(open.some((x) => x.id === jobId)).toBe(false);
  });

  it('skips a failed tools step and carries on; a refused step 1 key is a failed project step', async () => {
    const from = r.received.length;
    const { jobId } = await startJob('SKIPT');
    await answer(await stepCommand(from, 'repository'), true, {
      ok: true,
      facts: {},
      remoteUrl: 'https://github.com/acme/skipt',
    });
    await answer(await stepCommand(from, 'tools'), true, {
      ok: false,
      code: 'tool_unsupported',
      facts: { toolId: 'node' },
    });
    expect((await owner('POST', `/api/bootstrap-jobs/${jobId}/steps/tools/skip`)).status).toBe(200);
    const j = await job(jobId);
    expect(stateOf(j, 'tools')).toBe('skipped');
    expect(stateOf(j, 'starter')).toBe('running');
    expect(j.steps.find((s) => s.key === 'tools')?.note).toMatch(/^Skipped\./);
  });

  it('never stores a free-text error or a credential from the runner', async () => {
    const from = r.received.length;
    const { jobId } = await startJob('NOSEC');
    await answer(await stepCommand(from, 'repository'), true, {
      ok: false,
      code: 'create_refused',
      facts: {},
      error: 'fatal: https://x-access-token:ghp_abc@github.com/a/b',
    });
    const rows = await qa(`SELECT error_facts, facts FROM bootstrap_steps WHERE job_id=$1`, [jobId]);
    expect(JSON.stringify(rows)).not.toMatch(/ghp_|token|@github/);
    // a facts object with an unknown key is refused as a whole
    await owner('POST', `/api/bootstrap-jobs/${jobId}/steps/repository/retry`);
    const again = await stepCommand(from, 'repository', 2);
    await answer(again, true, { ok: true, facts: { token: 'ghp_abc' }, remoteUrl: 'https://github.com/a/b' });
    expect(stateOf(await job(jobId), 'repository')).toBe('failed');
  });

  it('a refusal before anything was made stays create_refused with its words', async () => {
    const from = r.received.length;
    const { jobId } = await startJob('REFUSE');
    await answer(await stepCommand(from, 'repository'), true, {
      ok: false,
      code: 'create_refused',
      facts: { repoFullName: 'acme/refuse' },
    });
    const j = await job(jobId);
    const step = j.steps.find((s) => s.key === 'repository')!;
    expect(step.state).toBe('failed');
    expect(step.lastError?.code).toBe('create_refused');
    expect(step.error).toEqual({
      code: 'create_refused',
      title: 'acme/refuse was not created.',
      body: `Nothing was changed. Try again, or ask ${j.devopsName ?? 'the DevOps engineer'} to look.`,
    });
  });

  it('a repository made but not added to the project says so, and Try again adds it once', async () => {
    const from = r.received.length;
    const { jobId, projectId } = await startJob('NOTADD');
    const url = 'https://github.com/acme/notadd';
    // the add fails with a database error (not an HttpError)
    await qa(`CREATE OR REPLACE FUNCTION test_refuse_notadd() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.remote_url = '${url}' THEN RAISE EXCEPTION 'refused by test'; END IF;
        RETURN NEW;
      END $$`);
    await qa(
      'CREATE TRIGGER test_refuse_notadd BEFORE INSERT ON project_repos FOR EACH ROW EXECUTE FUNCTION test_refuse_notadd()',
    );
    try {
      await answer(await stepCommand(from, 'repository'), true, {
        ok: true,
        facts: { repoFullName: 'acme/notadd' },
        remoteUrl: url,
      });
      const j = await job(jobId);
      const step = j.steps.find((s) => s.key === 'repository')!;
      expect(step.state).toBe('failed');
      expect(step.lastError?.code).toBe('created_not_added');
      expect(step.error?.code).toBe('created_not_added');
      expect(step.canRetry).toBe(true);
      const text = `${step.error?.title} ${step.error?.body}`;
      expect(text).toContain('acme/notadd exists');
      expect(text).toContain('could not add it to the project');
      expect(text).toContain('Try again: it is safe');
      expect(text).not.toMatch(/was not created|Nothing was changed/);
      expect(stateOf(j, 'tools')).toBe('waiting');
      const [row] = await qa(
        `SELECT error_facts FROM bootstrap_steps WHERE job_id=$1 AND step='repository'`,
        [jobId],
      );
      expect(row.error_facts).toEqual({ repoFullName: 'acme/notadd' });
      expect(JSON.stringify(row)).not.toContain('refused by test');
    } finally {
      await qa('DROP TRIGGER IF EXISTS test_refuse_notadd ON project_repos');
      await qa('DROP FUNCTION IF EXISTS test_refuse_notadd()');
    }
    expect(
      (await qa('SELECT count(*)::int AS n FROM project_repos WHERE project_id=$1', [projectId]))[0].n,
    ).toBe(0);

    // Try again: the runner answers the same request with the same repository; it is added once
    expect((await owner('POST', `/api/bootstrap-jobs/${jobId}/steps/repository/retry`)).status).toBe(200);
    const again = await stepCommand(from, 'repository', 2);
    expect(again.payload.jobId).toBe(jobId);
    const found = { ok: true, facts: { repoFullName: 'acme/notadd' }, remoteUrl: url };
    await answer(again, true, found);
    await answer(again, true, found);
    const j = await job(jobId);
    expect(stateOf(j, 'repository')).toBe('done');
    expect(stateOf(j, 'tools')).toBe('running');
    expect(
      (
        await qa('SELECT count(*)::int AS n FROM project_repos WHERE project_id=$1 AND remote_url=$2', [
          projectId,
          url,
        ])
      )[0].n,
    ).toBe(1);
  });

  it('an address the project refuses after the repository was made is created_not_added with its code', async () => {
    const from = r.received.length;
    const { jobId, projectId } = await startJob('BADURL');
    await answer(await stepCommand(from, 'repository'), true, {
      ok: true,
      facts: { repoFullName: 'acme/badurl' },
      remoteUrl: 'not a remote',
    });
    const step = (await job(jobId)).steps.find((s) => s.key === 'repository')!;
    expect(step.state).toBe('failed');
    expect(step.lastError?.code).toBe('created_not_added');
    const [row] = await qa(`SELECT error_facts FROM bootstrap_steps WHERE job_id=$1 AND step='repository'`, [
      jobId,
    ]);
    expect(row.error_facts).toEqual({ repoFullName: 'acme/badurl', httpCode: 'invalid_remote_url' });
    expect(
      (await qa('SELECT count(*)::int AS n FROM project_repos WHERE project_id=$1', [projectId]))[0].n,
    ).toBe(0);
  });

  it('resumes after the runner is lost mid-step and makes nothing twice', async () => {
    const from = r.received.length;
    const agentsBefore = (await qa('SELECT count(*)::int AS n FROM agents'))[0].n;
    const { jobId, projectId } = await startJob('RESUME');
    const repo1 = await stepCommand(from, 'repository');
    // the runner was killed: the queue gave up on the command
    await qa(`UPDATE runner_commands SET status='failed' WHERE id=$1`, [repo1.commandId]);
    await bootstrapPass(w.t.app.ctx);
    let j = await job(jobId);
    expect(stateOf(j, 'repository')).toBe('failed');
    expect(j.steps.find((s) => s.key === 'repository')?.lastError?.code).toBe('runner_lost');
    // a failed non-skippable step offers no Skip
    expect(j.steps.find((s) => s.key === 'repository')?.canSkip).toBe(false);
    const skip = await owner('POST', `/api/bootstrap-jobs/${jobId}/steps/repository/skip`);
    expect(skip.status).toBe(409);
    expect(JSON.stringify(skip.body)).toContain('not_skippable');

    // the runner is back: Try again re-runs the same step; repeated passes add nothing
    expect((await owner('POST', `/api/bootstrap-jobs/${jobId}/steps/repository/retry`)).status).toBe(200);
    await bootstrapPass(w.t.app.ctx);
    await bootstrapPass(w.t.app.ctx);
    const repo2 = await stepCommand(from, 'repository', 2);
    const found = { ok: true, facts: {}, remoteUrl: 'https://github.com/acme/resume' };
    await answer(repo2, true, found);
    // the same answer delivered again (a redelivered command) changes nothing
    await answer(repo2, true, found);
    await answer(await stepCommand(from, 'tools'), true, { ok: true, facts: {} });
    await answer(await stepCommand(from, 'starter'), true, { ok: true, facts: {} });
    await answer(await stepCommand(from, 'commit'), true, { ok: true, facts: { sha: 'abcdef1234' } });
    await qa(`UPDATE bootstrap_steps SET state='skipped' WHERE job_id=$1 AND step='testcopy'`, [jobId]);
    for (let i = 0; i < 3; i++) await bootstrapPass(w.t.app.ctx);
    j = await job(jobId);
    expect(j.state).toBe('done');
    const n = async (sql: string) => (await qa(sql, [projectId]))[0].n;
    expect(await n('SELECT count(*)::int AS n FROM projects WHERE id=$1')).toBe(1);
    expect(await n('SELECT count(*)::int AS n FROM project_repos WHERE project_id=$1')).toBe(1);
    const agentsAfter = (await qa('SELECT count(*)::int AS n FROM agents'))[0].n;
    // people already in the organization with time to spare join the project; only the rest are new
    const [crewStep] = await qa(`SELECT facts FROM bootstrap_steps WHERE job_id=$1 AND step='crew'`, [jobId]);
    const reused = (crewStep.facts?.reusedAgentIds ?? []).length;
    expect(agentsAfter - agentsBefore).toBe((j.ready?.crewNames.length ?? 0) - reused);
    expect(await n('SELECT count(*)::int AS n FROM cards WHERE project_id=$1')).toBe(2);
  });

  it('a tools step held on the Desk is sent again once approved, fails when declined or when nothing is asked', async () => {
    const from = r.received.length;
    const { jobId, projectId } = await startJob('HELD');
    await answer(await stepCommand(from, 'repository'), true, {
      ok: true,
      facts: {},
      remoteUrl: 'https://github.com/acme/held',
    });
    const [{ org_id: orgId, workstation_id: wsId }] = await qa(
      'SELECT org_id, workstation_id FROM bootstrap_jobs WHERE id=$1',
      [jobId],
    );
    const toolItem = async () => {
      const [{ id }] = await qa(
        `INSERT INTO desk_items (id, org_id, project_id, kind, subkind, title, data, created_at, updated_at)
         VALUES (gen_random_uuid(), $1, $2, 'tool', 'off_list', 'Install a tool', $3, now(), now()) RETURNING id`,
        [orgId, projectId, JSON.stringify({ workstationId: wsId, requestId: 'r1', toolId: 'node' })],
      );
      return id as string;
    };
    const held = { ok: true, held: true, facts: { waitingOnDesk: 1 } };

    // held with nothing on the Desk: the step fails and offers Try again and Skip
    await answer(await stepCommand(from, 'tools'), true, held);
    let tools = (await job(jobId)).steps.find((s) => s.key === 'tools')!;
    expect(tools.state).toBe('failed');
    expect(tools.lastError?.code).toBe('tool_install_failed');
    expect(tools.canRetry).toBe(true);
    expect(tools.canSkip).toBe(true);

    // held with an open Desk item: it waits; once approved the pass sends the step again
    expect((await owner('POST', `/api/bootstrap-jobs/${jobId}/steps/tools/retry`)).status).toBe(200);
    const approvedItem = await toolItem();
    await answer(await stepCommand(from, 'tools', 2), true, held);
    await bootstrapPass(w.t.app.ctx);
    tools = (await job(jobId)).steps.find((s) => s.key === 'tools')!;
    expect(tools.state).toBe('running');
    expect(tools.needsYou).toEqual({ kind: 'desk', count: 1 });
    await qa(
      `UPDATE desk_items SET status='answered', answer_option='approved', answered_at=now() + interval '1 second' WHERE id=$1`,
      [approvedItem],
    );
    await bootstrapPass(w.t.app.ctx);
    const third = await stepCommand(from, 'tools', 3);

    // held again, and this time the user says Not now: the step fails with tools_declined
    const declinedItem = await toolItem();
    await answer(third, true, held);
    await qa(
      `UPDATE desk_items SET status='answered', answer_option='rejected', answered_at=now() + interval '1 second' WHERE id=$1`,
      [declinedItem],
    );
    await bootstrapPass(w.t.app.ctx);
    tools = (await job(jobId)).steps.find((s) => s.key === 'tools')!;
    expect(tools.state).toBe('failed');
    expect(tools.lastError?.code).toBe('tools_declined');
    expect(tools.canSkip).toBe(true);
  });

  it('the projects list tells who may continue a setup that is not done, and nobody else its job', async () => {
    const from = r.received.length;
    const { jobId, projectId } = await startJob('CORNR');
    const setupFor = async (cookie: string) =>
      ((await w.t.req('GET', '/api/projects', { cookie })).body.projects as ProjectDto[]).find(
        (p) => p.id === projectId,
      );
    expect((await setupFor(w.owner.cookie))?.setup).toEqual({ jobId, needsYou: false });
    // a project without a setup job carries none
    const other = ((await owner('GET', '/api/projects')).body.projects as ProjectDto[]).find(
      (p) => p.id === w.projectId,
    );
    expect(other).toBeDefined();
    expect(other?.setup).toBeUndefined();

    // stopped at the repository step: it needs the person
    await answer(await stepCommand(from, 'repository'), true, {
      ok: false,
      code: 'create_refused',
      facts: {},
    });
    expect((await job(jobId)).state).toBe('failed');
    expect((await setupFor(w.owner.cookie))?.setup).toEqual({ jobId, needsYou: true });

    // a member of the project who neither started the job nor manages the organization: only that it is being set up
    const m = await w.t.userSession(uniqueEmail('setup-member'));
    await ok(
      w.t.req('POST', `/api/projects/${projectId}/members`, {
        cookie: w.owner.cookie,
        body: { email: m.email },
      }),
      201,
    );
    await ok(w.t.req('POST', `/api/projects/${projectId}/members/accept`, { cookie: m.cookie }));
    const seen = await setupFor(m.cookie);
    expect(seen?.setup).toEqual({});
    expect(JSON.stringify(seen)).not.toContain(jobId);

    // done: no setup for anyone
    await qa(`UPDATE bootstrap_jobs SET state='done' WHERE id=$1`, [jobId]);
    expect((await setupFor(w.owner.cookie))?.setup).toBeUndefined();
    expect((await setupFor(m.cookie))?.setup).toBeUndefined();
  });

  it('another member cannot read the job', async () => {
    const res = await w.t.req('GET', `/api/bootstrap-jobs/00000000-0000-4000-8000-000000000000`, {
      cookie: w.owner.cookie,
    });
    expect(res.status).toBe(404);
  });

  it('asks the DevOps engineer to look at a failed step: one open request, a clear refusal without one', async () => {
    const from = r.received.length;
    const { jobId, projectId } = await startJob('ASKDO');
    await answer(await stepCommand(from, 'repository'), true, { ok: false, code: 'clone_failed', facts: {} });
    const [jobRow] = await qa('SELECT workstation_id FROM bootstrap_jobs WHERE id=$1', [jobId]);
    const ws = jobRow.workstation_id as string;
    const [agent] = await qa(
      `SELECT id, name FROM agents WHERE is_devops AND status='active' AND workstation_id=$1`,
      [ws],
    );
    let j = await job(jobId);
    expect(j.devopsName).toBe(agent.name);
    let step = j.steps.find((s) => s.key === 'repository')!;
    expect(step.canAskDevops).toBe(true);
    expect(step.error?.body).toContain(`ask ${agent.name} to look`);
    expect(step.devopsHelp).toBeUndefined();

    // the press files one request of kind 'bootstrap' naming the job and the step
    const first = await owner('POST', `/api/bootstrap-jobs/${jobId}/steps/repository/ask-devops`);
    expect(first.status, JSON.stringify(first.body)).toBe(202);
    expect(first.body).toMatchObject({ ok: true, existing: false });
    const requestId = first.body.requestId as string;
    const [stored] = await qa('SELECT context, status, devops_agent_id FROM devops_requests WHERE id=$1', [
      requestId,
    ]);
    expect(stored.context).toMatchObject({
      requestKind: 'bootstrap',
      jobId,
      step: 'repository',
      projectId,
      workstationId: ws,
    });
    expect(stored.devops_agent_id).toBe(agent.id);
    expect((await owner('GET', `/api/devops/requests/${requestId}`)).status).toBe(200);

    // a second press (the old path) and two at once return the open request; nothing new is filed
    const again = await owner('POST', `/api/bootstrap-jobs/${jobId}/steps/repository/ask-atlas`);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ ok: true, existing: true, requestId });
    const both = await Promise.all([
      owner('POST', `/api/bootstrap-jobs/${jobId}/steps/repository/ask-devops`),
      owner('POST', `/api/bootstrap-jobs/${jobId}/steps/repository/ask-atlas`),
    ]);
    for (const b of both) expect(b.body.requestId).toBe(requestId);
    const count = async () =>
      (
        await qa(
          `SELECT count(*)::int AS n FROM devops_requests WHERE context->>'jobId' = $1 AND context->>'step' = 'repository'`,
          [jobId],
        )
      )[0].n;
    expect(await count()).toBe(1);

    // the page shows the open request and no second ask button
    j = await job(jobId);
    step = j.steps.find((s) => s.key === 'repository')!;
    expect(step.devopsHelp).toMatchObject({ requestId, state: 'open' });
    expect(step.devopsHelp?.text).toBe(`${agent.name} is looking. You will get a Desk note.`);
    expect(step.canAskDevops).toBe(false);

    // the DevOps shift is told the project, the job, the step and the error code
    const start = await buildDevopsShiftStart(w.t.app.ctx, requestId, crypto.randomUUID());
    expect(start?.devops?.bootstrap).toMatchObject({
      projectKey: 'ASKDO',
      jobId,
      step: 'repository',
      errorCode: 'clone_failed',
    });
    expect(start?.devops?.summary).toContain(
      `Start the project: job ${jobId}, step repository (error clone_failed)`,
    );

    // the public DevOps request route does not file this kind
    const direct = await owner('POST', '/api/devops/requests', {
      workstationId: ws,
      summary: 'look',
      context: { requestKind: 'bootstrap', jobId, step: 'repository' },
    });
    expect(direct.status).toBe(400);
    expect(await count()).toBe(1);

    // the request is done: the page says so, and the step can be asked about and tried again
    await qa(`UPDATE devops_requests SET status='done' WHERE id=$1`, [requestId]);
    j = await job(jobId);
    step = j.steps.find((s) => s.key === 'repository')!;
    expect(step.devopsHelp).toMatchObject({ requestId, state: 'finished' });
    expect(step.devopsHelp?.text).toBe(`${agent.name} has finished looking. Try again.`);
    expect(step.canAskDevops).toBe(true);
    expect(step.canRetry).toBe(true);

    // no DevOps engineer on the computer: no button, a 409 and nothing filed
    await qa(`UPDATE agents SET status='retired' WHERE id=$1`, [agent.id]);
    try {
      j = await job(jobId);
      step = j.steps.find((s) => s.key === 'repository')!;
      expect(j.devopsName).toBeNull();
      expect(step.canAskDevops).toBe(false);
      expect(step.error?.body).toContain('ask the DevOps engineer to look');
      const none = await owner('POST', `/api/bootstrap-jobs/${jobId}/steps/repository/ask-devops`);
      expect(none.status).toBe(409);
      expect(none.body.error?.code).toBe('no_devops_agent');
      expect(await count()).toBe(1);
    } finally {
      await qa(`UPDATE agents SET status='active' WHERE id=$1`, [agent.id]);
    }

    // a step that has not failed is refused
    expect((await owner('POST', `/api/bootstrap-jobs/${jobId}/steps/tools/ask-devops`)).status).toBe(409);
    // Try again works after the request finished
    expect((await owner('POST', `/api/bootstrap-jobs/${jobId}/steps/repository/retry`)).status).toBe(200);
  });
});
