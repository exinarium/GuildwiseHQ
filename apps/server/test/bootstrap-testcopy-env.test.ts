import {
  BOOTSTRAP_CAPABILITY,
  type BootstrapJobDto,
  completePlan,
  HELD_DENIED_REASON,
  PROJECT_PLAN_CAPABILITY,
  type ProjectPlan,
  type ProjectPlanPayload,
} from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { splitOutput } from '../src/bootstrap/dto.ts';
import { bootstrapPass } from '../src/bootstrap/pass.ts';
import { hygieneReportEvents } from '../src/commands/hygiene.ts';
import { appoint } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, until, type World } from './helpers/world.ts';

/** The setup's test copy waits for the environment check of its computer, and for the tool question on the Desk. */

let w: World;
let r: FakeRunner;
const qa = (sql: string, params?: unknown[]) => q(sql, params) as unknown as Promise<any[]>;
const owner = (method: string, url: string, body?: unknown) =>
  w.t.req(method, url, { cookie: w.owner.cookie, body });

beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  r = await w.connectRunner({
    capabilities: [PROJECT_PLAN_CAPABILITY, BOOTSTRAP_CAPABILITY, 'runs:1', 'runs:2'],
  });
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

const ENV_REPORT = (state: string) => ({ state, stacks: [], tools: [], summary: 'checked', logTail: [] });
const commandsOf = (from: number, name: string) =>
  r.received.slice(from).filter((c: any) => c.type === 'command' && c.command === name) as any[];
const testcopy = async (id: string) => (await job(id)).steps.find((s) => s.key === 'testcopy')!;

/** Runs a job up to its saved first version, with the clone reported and a runner that can do the environment check. */
async function upToCommit(key: string) {
  const from = r.received.length;
  const started = await startJob(key);
  await answer(await stepCommand(from, 'repository'), true, {
    ok: true,
    facts: {},
    remoteUrl: `https://github.com/acme/${key.toLowerCase()}`,
  });
  const [{ workstation_id: wsId, org_id: orgId }] = await qa(
    'SELECT workstation_id, org_id FROM bootstrap_jobs WHERE id=$1',
    [started.jobId],
  );
  const [{ id: repoId }] = await qa('SELECT id FROM project_repos WHERE project_id=$1', [started.projectId]);
  await qa(
    `INSERT INTO workstation_keys (workstation_id, key_id, public_key, updated_at) VALUES ($1,'k1','pk',now())
     ON CONFLICT (workstation_id) DO NOTHING`,
    [wsId],
  );
  await qa(
    `INSERT INTO workstation_repos (workstation_id, project_repo_id, local_path, reported_at) VALUES ($1,$2,'/tmp/x',now())
     ON CONFLICT DO NOTHING`,
    [wsId, repoId],
  );
  await answer(await stepCommand(from, 'tools'), true, { ok: true, facts: { toolsDone: 1, toolsTotal: 1 } });
  await answer(await stepCommand(from, 'starter'), true, { ok: true, facts: {} });
  const beforeCommit = r.received.length;
  await answer(await stepCommand(from, 'commit'), true, { ok: true, facts: { sha: 'abcdef1234' } });
  return { ...started, wsId, orgId, from: beforeCommit };
}

async function envCheck(from: number, n = 1) {
  await until(async () => commandsOf(from, 'env.ensure').length >= n, 5000, 'env.ensure');
  return commandsOf(from, 'env.ensure')[n - 1] as { commandId: string; payload: { requestId: string } };
}

async function toolItem(orgId: string, projectId: string, wsId: string) {
  const [{ id }] = await qa(
    `INSERT INTO desk_items (id, org_id, project_id, kind, subkind, title, data, created_at, updated_at)
     VALUES (gen_random_uuid(), $1, $2, 'tool', 'on_list', 'Install Node.js', $3, now(), now()) RETURNING id`,
    [
      orgId,
      projectId,
      JSON.stringify({
        workstationId: wsId,
        requestId: crypto.randomUUID(),
        toolId: 'node',
        toolLabel: 'node',
        toolVersion: '22.23.5',
      }),
    ],
  );
  return id as string;
}

describe('the test copy waits for its environment', () => {
  it('sends one check, waits on the Desk item, and starts by itself after the yes and ready', async () => {
    const { jobId, projectId, wsId, orgId, from } = await upToCommit('WAITA');
    // exactly one environment check after the first version, and no run.start before it ended ready
    const first = await envCheck(from);
    expect(commandsOf(from, 'run.start')).toHaveLength(0);
    let step = await testcopy(jobId);
    expect(step.state).toBe('running');
    expect(step.note).toMatch(
      /^Checking the tools on .+ first\. The test copy starts when they are ready\.$/,
    );

    // the check needs a yes: the step waits on that exact Desk item, it does not fail
    const itemId = await toolItem(orgId, projectId, wsId);
    await answer(first, true, ENV_REPORT('needs_access'));
    step = await testcopy(jobId);
    const j = await job(jobId);
    expect(step.state).toBe('running');
    expect(step.needsYou).toEqual({
      kind: 'desk',
      count: 1,
      deskItemId: itemId,
      text: `Waiting for your yes: install Node.js 22.23.5 on ${j.computer}`,
    });
    expect(commandsOf(from, 'run.start')).toHaveLength(0);
    // the pass changes nothing while the item is open
    await bootstrapPass(w.t.app.ctx);
    expect((await testcopy(jobId)).state).toBe('running');

    // a yes: the check runs again and becomes the one the step waits for; ready then starts the copy with no click
    await owner('POST', `/api/desk/${itemId}/resolve`, { resolution: 'approved' });
    const second = await envCheck(from, 2);
    const [row] = await qa(`SELECT env_check_id FROM bootstrap_steps WHERE job_id=$1 AND step='testcopy'`, [
      jobId,
    ]);
    expect(row.env_check_id).toBe(second.payload.requestId);
    expect(commandsOf(from, 'run.start')).toHaveLength(0);
    // a stale answer to the first check is ignored
    await answer(first, true, ENV_REPORT('ready'));
    expect(commandsOf(from, 'run.start')).toHaveLength(0);
    await answer(second, true, ENV_REPORT('ready'));
    await until(async () => commandsOf(from, 'run.start').length === 1, 5000, 'run.start');
    const startIdx = r.received.findIndex((c: any) => c === commandsOf(from, 'run.start')[0]);
    const envIdx = r.received.findIndex((c: any) => c === second);
    expect(startIdx).toBeGreaterThan(envIdx);
    step = await testcopy(jobId);
    expect(step.state).toBe('running');
    expect(step.needsYou).toBeUndefined();

    // the copy fails: the page shows the failing step and its last lines
    const [{ env_id: envId }] = await qa(
      `SELECT env_id FROM bootstrap_steps WHERE job_id=$1 AND step='testcopy'`,
      [jobId],
    );
    expect(envId).toBeTruthy();
    await qa(`UPDATE run_environments SET state='failed', last_error=$2 WHERE id=$1`, [
      envId,
      'step "install" failed (exit 127)\n\nLast output:\nnpm install\nsh: npm: command not found\n',
    ]);
    await bootstrapPass(w.t.app.ctx);
    step = await testcopy(jobId);
    expect(step.state).toBe('failed');
    expect(step.error?.title).toBe('The test copy did not start.');
    expect(step.error?.output).toEqual({
      reason: 'step "install" failed (exit 127)',
      lines: ['npm install', 'sh: npm: command not found'],
    });

    // Try again sends the check first, never run.start alone
    const beforeRetry = r.received.length;
    expect((await owner('POST', `/api/bootstrap-jobs/${jobId}/steps/testcopy/retry`)).status).toBe(200);
    const third = await envCheck(beforeRetry);
    expect(commandsOf(beforeRetry, 'run.start')).toHaveLength(0);
    // needs_access again: it waits instead of failing
    const again = await toolItem(orgId, projectId, wsId);
    await answer(third, true, ENV_REPORT('needs_access'));
    step = await testcopy(jobId);
    expect(step.state).toBe('running');
    expect(step.needsYou).toMatchObject({ kind: 'desk', deskItemId: again });
    expect(commandsOf(beforeRetry, 'run.start')).toHaveLength(0);
  });

  it('shows the Desk item on the job, and a no in its place skips the test copy and names what is missing', async () => {
    const { jobId, projectId, wsId, orgId, from } = await upToCommit('WAITB');
    const check = await envCheck(from);
    const itemId = await toolItem(orgId, projectId, wsId);
    await answer(check, true, ENV_REPORT('needs_access'));
    expect((await testcopy(jobId)).needsYou).toMatchObject({ deskItemId: itemId });
    // the same Desk item, on the job and in the step it waits in, and on the Desk with the way back to the setup
    let j = await job(jobId);
    expect(j.questions?.map((x) => x.id)).toEqual([itemId]);
    expect((await testcopy(jobId)).questionIds).toEqual([itemId]);
    expect(j.steps.filter((s) => s.key !== 'testcopy').every((s) => !s.questionIds?.length)).toBe(true);
    const desk = (await owner('GET', '/api/desk?status=open')).body.items.find((i: any) => i.id === itemId);
    expect(desk?.setupJobId).toBe(jobId);
    // "Before we start" names the environment line
    expect(j.upFront?.lines.find((l) => l.key === 'environment')?.state).toBe('asking');

    // the page is open: the question raises no Home attention; after it closes the count is back
    const before = (await owner('GET', '/api/desk?status=open')).body.counts.open as number;
    expect((await owner('PUT', `/api/bootstrap-jobs/${jobId}/page-open`)).status).toBe(204);
    const [mark] = await qa('SELECT expires_at FROM bootstrap_page_open WHERE job_id=$1', [jobId]);
    expect(mark).toBeTruthy();
    expect((await owner('DELETE', `/api/bootstrap-jobs/${jobId}/page-open`)).status).toBe(204);
    expect((await owner('GET', '/api/desk?status=open')).body.counts.open).toBe(before);

    await owner('POST', `/api/desk/${itemId}/resolve`, { resolution: 'rejected' });
    const [{ n }] = await qa(
      `SELECT count(*)::int AS n FROM events WHERE type='DeskItemResolved' AND payload->>'deskItemId' = $1`,
      [itemId],
    );
    expect(n).toBe(1);
    await until(async () => (await testcopy(jobId)).state === 'skipped', 5000, 'testcopy skipped');
    j = await job(jobId);
    expect(j.questions ?? []).toEqual([]);
    const step = await testcopy(jobId);
    expect(step.without).toEqual(['Node.js', 'the test copy']);
    expect(commandsOf(from, 'run.start')).toHaveLength(0);
  });

  it('a refused environment approval skips the test copy instead of starting it', async () => {
    const { jobId, from } = await upToCommit('WAITE');
    const check = await envCheck(from);
    r.send('command.result', { commandId: check.commandId, ok: false, error: HELD_DENIED_REASON });
    await r.barrier();
    await until(async () => (await testcopy(jobId)).state === 'skipped', 5000, 'testcopy skipped');
    expect(commandsOf(from, 'run.start')).toHaveLength(0);
    const j = await job(jobId);
    expect(j.upFront?.lines.find((l) => l.key === 'environment')?.state).toBe('refused');
  });

  it('a failed check fails the step as not ready', async () => {
    const { jobId, from } = await upToCommit('WAITC');
    await answer(await envCheck(from), true, ENV_REPORT('failed'));
    const step = await testcopy(jobId);
    expect(step.state).toBe('failed');
    expect(step.error?.code).toBe('env_not_ready');
    expect(commandsOf(from, 'run.start')).toHaveLength(0);
  });

  it('a needs_access answer with nothing on the Desk is not ready, never a silent wait', async () => {
    const { jobId, from } = await upToCommit('WAITD');
    await answer(await envCheck(from), true, ENV_REPORT('needs_access'));
    expect((await testcopy(jobId)).error?.code).toBe('env_not_ready');
  });
});

describe('a missing working branch while the setup saves its first version', () => {
  it('is no finding before the commit step is done, and is reported as before after it', async () => {
    const from = r.received.length;
    const { jobId, projectId } = await startJob('HYGBR');
    await answer(await stepCommand(from, 'repository'), true, {
      ok: true,
      facts: {},
      remoteUrl: 'https://github.com/acme/hygbr',
    });
    const [{ workstation_id: wsId, org_id: orgId }] = await qa(
      'SELECT workstation_id, org_id FROM bootstrap_jobs WHERE id=$1',
      [jobId],
    );
    const [{ id: repoId }] = await qa('SELECT id FROM project_repos WHERE project_id=$1', [projectId]);
    const [commit] = await qa(`SELECT state FROM bootstrap_steps WHERE job_id=$1 AND step='commit'`, [jobId]);
    expect(commit.state).not.toMatch(/^(done|skipped)$/);

    const spec = {
      trigger: 'manual' as const,
      repos: [
        {
          repoId,
          projectId,
          projectKey: 'HYGBR',
          projectName: 'Salon bookings',
          name: 'hygbr',
          localPath: '/tmp/hygbr',
          remoteUrl: 'https://github.com/acme/hygbr',
          workingBranch: 'main',
          branchSource: 'repo' as const,
          branchPrefix: 'aom/',
          finishedBranches: [],
          finishedCards: [],
        },
      ],
    };
    const report = {
      repos: [
        {
          repoId,
          actions: [],
          problem: { kind: 'branch_missing' as const, detail: 'main is not on origin' },
          branches: [],
          uncommitted: [],
          pushed: false,
          removedBranches: [],
          cleaned: [],
        },
      ],
    };
    const ctx = w.t.app.ctx;
    const reportOnce = async () => {
      const events = await hygieneReportEvents(
        ctx,
        ctx.pool as never,
        { id: null, org_id: orgId, workstation_id: wsId, origin: null, hygiene: spec as never },
        null,
        report as never,
      );
      await ctx.store.append(events);
      return events;
    };
    const findings = () =>
      qa(`SELECT kind FROM hygiene_findings WHERE subject=$1 AND status='open'`, [repoId]);

    // the commit step is still pending: stored with no problem, no finding (no problem signal, no DevOps request)
    const held = await reportOnce();
    expect(held.map((e) => e.event.type)).toEqual(['HygieneRepoReported']);
    expect((held[0]!.event as any).payload.repos[0].problem).toBeNull();
    expect(await findings()).toEqual([]);

    // the commit step is done: a really missing working branch is reported as before
    await qa(`UPDATE bootstrap_steps SET state='done' WHERE job_id=$1 AND step='commit'`, [jobId]);
    const after = await reportOnce();
    expect((after[0]!.event as any).payload.repos[0].problem).toMatchObject({ kind: 'branch_missing' });
    expect(await findings()).toEqual([{ kind: 'branch_missing' }]);
  });
});

describe('splitOutput', () => {
  it('keeps the reason and the last 15 non-empty lines', () => {
    const tail = Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n');
    const out = splitOutput(`step "install" failed (exit 127)\n\nLast output:\n${tail}\n\n`);
    expect(out.reason).toBe('step "install" failed (exit 127)');
    expect(out.lines).toHaveLength(15);
    expect(out.lines[14]).toBe('line 19');
    expect(splitOutput('no output')).toEqual({ reason: 'no output', lines: [] });
  });
});
