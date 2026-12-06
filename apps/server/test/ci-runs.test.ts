import { randomUUID } from 'node:crypto';
import {
  CI_CHECKS_CAPABILITY,
  CI_RUN_CAPABILITY,
  CI_RUN_STARTED_CAPABILITY,
  type CiDefinition,
  type CiInspectResult,
  type CiJobResult,
  ciFileHash,
  ciFilePath,
  serializeCiDefinition,
} from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { observeCi } from '../src/delivery/ci-checks.ts';
import {
  applyCiRunProgress,
  applyCiRunResult,
  CI_RUN_DELIVERY_MS,
  CI_RUN_QUEUE_MS,
  CI_RUN_SLACK_MS,
  latestCiResult,
  requestCiRun,
  requestCiRuns,
  sweepStaleCiRuns,
} from '../src/delivery/ci-runs.ts';
import { keepOnline } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { type DeliveryWorld, deliveryWorld } from './helpers/delivery.ts';
import type { Session } from './helpers/world.ts';

/** CI runs: request (reuse by commit + approved hash), the workstation's answer, the sweep and 'Run CI now'. */
let d: DeliveryWorld;
let admin: Session;
let member: Session;
let coreId: string;
let coreName: string;
let hostId: string;
let otherId: string;
const hostName = 'acme/hosting';
const otherName = 'acme/other';
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);

beforeAll(async () => {
  d = await deliveryWorld();
  await keepOnline(d.w);
  await q(`UPDATE workstation_capabilities SET capabilities=$2::text[] WHERE workstation_id=$1`, [
    d.w.workstationId,
    ['ceo:1', 'delivery:1', CI_CHECKS_CAPABILITY, CI_RUN_CAPABILITY],
  ]);
  coreId = d.w.repoId;
  coreName = (await q('SELECT name FROM project_repos WHERE id=$1', [coreId]))[0]!.name as string;
  hostId = randomUUID();
  otherId = randomUUID();
  for (const [id, name] of [
    [hostId, hostName],
    [otherId, otherName],
  ] as const)
    await q(
      `INSERT INTO project_repos (id, project_id, name, remote_url, remote_url_normalized, working_branch, forge_kind)
       VALUES ($1,$2,$3,$4,$5,'main','github')`,
      [id, d.w.projectId, name, `git@github.com:${name}.git`, `github.com/${name}`],
    );
  admin = await d.admin();
  member = await d.member();
});
afterAll(async () => {
  await d.w.t.close();
  await closeAdminPool();
});

const ctx = () => d.w.t.app.ctx;
const req = (method: string, url: string, body?: unknown, cookie = d.w.owner.cookie) =>
  d.w.t.req(method, url, { cookie, ...(body === undefined ? {} : { body }) });
const base = () => `/api/projects/${d.w.projectId}/ci-checks`;

const definition = (repo: string, run = 'pnpm test', secrets: string[] = []): CiDefinition => ({
  version: 1,
  repo,
  jobs: [
    { name: 'test', services: [], secrets, steps: [{ name: 'Unit tests', run }] },
    { name: 'lint', services: [], secrets: [], steps: [{ name: 'Lint', run: 'pnpm lint' }] },
  ],
});

/** The workstation observed these files; the Owner approves the ones in `approveRepos`. Returns the hashes. */
async function observeAndApprove(
  files: Array<{ repo: string; def: CiDefinition }>,
  approveRepos: Array<{ repo: string; id: string }>,
): Promise<Record<string, string>> {
  const hashes: Record<string, string> = {};
  const result: CiInspectResult = {
    ok: true,
    vaultCommit: null,
    files: files.map((f) => {
      const text = serializeCiDefinition(f.def);
      hashes[f.repo] = ciFileHash(text);
      return { path: ciFilePath(f.repo), sha256: hashes[f.repo]!, definition: f.def, secret: null };
    }),
  };
  await observeCi(ctx(), d.w.projectId, result, d.w.workstationId);
  for (const a of approveRepos) {
    const r = await req('POST', `${base()}/${a.id}/approve`, { sha256: hashes[a.repo] });
    expect(r.status).toBeLessThan(300);
  }
  return hashes;
}

const runCommands = () =>
  q(`SELECT id, payload FROM runner_commands WHERE type='ci.run' ORDER BY created_at`) as Promise<any[]>;
const ask = (repoId: string, commit: string, force = false) =>
  requestCiRun(ctx(), {
    projectId: d.w.projectId,
    repoId,
    commit,
    trigger: 'manual',
    by: d.w.owner.id,
    ...(force ? { force } : {}),
  });

const job = (name: string, status: CiJobResult['status']): CiJobResult => ({
  name,
  status,
  durationMs: 1200,
  summary: status === 'passed' ? 'passed' : 'step 1 "Unit tests" failed (exit 1)',
  failingStep: status === 'failed' ? { index: 0, name: 'Unit tests', command: 'pnpm test' } : null,
  steps: [
    {
      name: 'Unit tests',
      status: status === 'passed' ? 'passed' : 'failed',
      exitCode: status === 'passed' ? 0 : 1,
      durationMs: 1200,
    },
  ],
  logTail: ['FAIL src/a.test.ts'],
  logPath: '/logs/ci/x/0-test.log',
  services: [],
  secrets: [],
});

async function answer(cmd: any, outcome: 'passed' | 'failed' | 'error', jobs: CiJobResult[]) {
  await applyCiRunResult(ctx(), d.w.workstationId, cmd.id, cmd.payload, true, {
    runId: cmd.payload.runId,
    outcome,
    error: null,
    commit: cmd.payload.commit,
    sha256: cmd.payload.sha256,
    jobs,
    durationMs: 2500,
  });
}

describe('CI runs', () => {
  it('a repository without CI checks is not run and says not checked', async () => {
    const a = await ask(coreId, SHA_A);
    expect(a).toMatchObject({ kind: 'not_checked' });
    expect(await runCommands()).toHaveLength(0);
    expect(await latestCiResult(ctx().pool, d.w.projectId, coreId, SHA_A)).toEqual({ state: 'not_checked' });
  });

  it('unapproved CI checks are not run and say not approved', async () => {
    await observeAndApprove([{ repo: otherName, def: definition(otherName) }], []);
    const a = await ask(otherId, SHA_A);
    expect(a.kind).toBe('not_approved');
    expect((a as { message: string }).message).toContain('approval');
    expect(await runCommands()).toHaveLength(0);
  });

  it('approved: one ci.run with the full sha, the approved hash and granted secrets, and a CiRunRequested', async () => {
    const h = await observeAndApprove(
      [
        { repo: hostName, def: definition(hostName) },
        { repo: coreName, def: definition(coreName) },
      ],
      [
        { repo: hostName, id: hostId },
        { repo: coreName, id: coreId },
      ],
    );
    const a = await ask(hostId, SHA_A);
    expect(a.kind).toBe('started');
    const cmds = await runCommands();
    expect(cmds).toHaveLength(1);
    expect(cmds[0].payload).toMatchObject({
      commit: SHA_A,
      sha256: h[hostName],
      path: ciFilePath(hostName),
      grants: [],
      repo: { id: hostId, name: hostName, remoteUrlNormalized: 'github.com/acme/hosting' },
    });
    expect(await q(`SELECT 1 FROM events WHERE type='CiRunRequested'`)).toHaveLength(1);
    const state = await latestCiResult(ctx().pool, d.w.projectId, hostId, SHA_A);
    expect(state.state).toBe('running');
  });

  it('a running key answers in_flight and sends nothing new', async () => {
    const a = await ask(hostId, SHA_A);
    expect(a.kind).toBe('in_flight');
    expect(await runCommands()).toHaveLength(1);
  });

  it('records the per-job answer, and the same commit and hash is reused without a new run', async () => {
    const [cmd] = await runCommands();
    await answer(cmd, 'failed', [job('test', 'failed'), job('lint', 'passed')]);
    const state = await latestCiResult(ctx().pool, d.w.projectId, hostId, SHA_A);
    expect(state.state).toBe('failed');
    const run = (state as { run: any }).run;
    expect(run.jobs.map((j: CiJobResult) => [j.name, j.status])).toEqual([
      ['test', 'failed'],
      ['lint', 'passed'],
    ]);
    expect(run.jobs[0].failingStep.name).toBe('Unit tests');
    expect(run.durationMs).toBe(2500);
    expect(run.current).toBe(true);
    const again = await ask(hostId, SHA_A);
    expect(again.kind).toBe('reused');
    expect(await runCommands()).toHaveLength(1);
  });

  it('a second answer for a finished run is ignored (the first wins)', async () => {
    const [cmd] = await runCommands();
    await answer(cmd, 'passed', [job('test', 'passed')]);
    const state = await latestCiResult(ctx().pool, d.w.projectId, hostId, SHA_A);
    expect(state.state).toBe('failed');
  });

  it('force runs again', async () => {
    const a = await ask(hostId, SHA_A, true);
    expect(a.kind).toBe('started');
    const cmds = await runCommands();
    expect(cmds).toHaveLength(2);
    await answer(cmds[1], 'error', []);
  });

  it('an error result is never reused', async () => {
    // the newest run of the key is an error; the passed/failed one before it would be reused, so check via a new commit
    const a = await ask(hostId, SHA_B);
    expect(a.kind).toBe('started');
    const cmds = await runCommands();
    await answer(cmds[2], 'error', []);
    const b = await ask(hostId, SHA_B);
    expect(b.kind).toBe('started');
    const all = await runCommands();
    await answer(all[3], 'passed', [job('test', 'passed'), job('lint', 'passed')]);
  });

  it('a malformed answer is stored as error', async () => {
    const a = await ask(coreId, SHA_A);
    expect(a.kind).toBe('started');
    const cmds = await runCommands();
    const cmd = cmds.at(-1);
    await applyCiRunResult(ctx(), d.w.workstationId, cmd.id, cmd.payload, true, { nonsense: true });
    const state = await latestCiResult(ctx().pool, d.w.projectId, coreId, SHA_A);
    expect(state.state).toBe('error');
    expect((state as { run: any }).run.error).toBe("the workstation's answer could not be read");
  });

  it('a new approved hash gives a new run and the old result no longer counts', async () => {
    await observeAndApprove(
      [
        { repo: hostName, def: definition(hostName, 'pnpm test --run') },
        { repo: coreName, def: definition(coreName) },
      ],
      [{ repo: hostName, id: hostId }],
    );
    expect((await latestCiResult(ctx().pool, d.w.projectId, hostId, SHA_B)).state).toBe('none');
    const a = await ask(hostId, SHA_B);
    expect(a.kind).toBe('started');
  });

  it('two repositories in one call give two commands and two rows', async () => {
    const before = (await runCommands()).length;
    const answers = await requestCiRuns(ctx(), [
      { projectId: d.w.projectId, repoId: hostId, commit: 'c'.repeat(40), trigger: 'auto', by: null },
      { projectId: d.w.projectId, repoId: coreId, commit: 'c'.repeat(40), trigger: 'auto', by: null },
    ]);
    expect(answers.map((a) => a.kind)).toEqual(['started', 'started']);
    const cmds = (await runCommands()).slice(before);
    expect(cmds.map((c) => c.payload.repo.name).sort()).toEqual([coreName, hostName].sort());
    const rowsNow = await q(`SELECT repo_name FROM ci_runs WHERE commit=$1`, ['c'.repeat(40)]);
    expect(rowsNow).toHaveLength(2);
    // a mock runner answers both: each is recorded on its own row
    await answer(cmds[0], 'passed', [job('test', 'passed')]);
    await answer(cmds[1], 'failed', [job('test', 'failed')]);
    const statuses = await q(`SELECT repo_name, status FROM ci_runs WHERE commit=$1 ORDER BY repo_name`, [
      'c'.repeat(40),
    ]);
    expect(statuses.map((s: any) => s.status).sort()).toEqual(['failed', 'passed']);
  });

  it('the sweep closes an overdue run as error with the reason', async () => {
    await q(`UPDATE ci_runs SET deadline_at = now() - interval '1 minute' WHERE status='running'`);
    const n = await sweepStaleCiRuns(ctx());
    expect(n).toBeGreaterThan(0);
    const left = await q(`SELECT status, error FROM ci_runs WHERE status='running'`);
    expect(left).toHaveLength(0);
    const errs = await q(
      `SELECT error FROM ci_runs WHERE error LIKE '%in time' OR error LIKE '%never picked it up'`,
    );
    expect(errs.length).toBeGreaterThan(0);
  });
});

describe('the routes', () => {
  it('the CI checks block shows the last run and who may run', async () => {
    const s = (await req('GET', base())).body as any;
    const host = s.repos.find((r: any) => r.repoName === hostName);
    expect(host.lastRun).toBeTruthy();
    expect(host.canRun).toBe(true);
    const other = s.repos.find((r: any) => r.repoName === otherName);
    expect(other.canRun).toBe(false);
  });

  it('Run CI now with a commit; 409 for unapproved; a member is refused', async () => {
    const ok = await req('POST', `${base()}/${hostId}/run`, { commit: 'd'.repeat(40) });
    expect(ok.status).toBe(202);
    expect(ok.body.kind).toBe('started');
    const no = await req('POST', `${base()}/${otherId}/run`, { commit: 'd'.repeat(40) });
    expect(no.status).toBe(409);
    // the later observations no longer list acme/other's file, which was never approved: it is not checked now
    expect(no.body.error?.code ?? no.body.code).toBe('ci_not_checked');
    const none = await req('POST', `${base()}/${otherId}/run`, {});
    expect(none.status).toBe(409);
    const m = await req('POST', `${base()}/${hostId}/run`, { commit: 'd'.repeat(40) }, member.cookie);
    expect(m.status).toBeGreaterThanOrEqual(403);
    const short = await req('POST', `${base()}/${hostId}/run`, { commit: 'abc1234' });
    expect(short.status).toBe(400);
    void admin;
  });

  it('lists the run history newest first', async () => {
    const r = await req('GET', `/api/projects/${d.w.projectId}/ci-runs?repoId=${hostId}&limit=3`);
    expect(r.status).toBe(200);
    expect(r.body.length).toBe(3);
    expect(r.body[0].commit).toBe('d'.repeat(40));
  });
});

describe('the deadline counts from when the workstation starts the run', () => {
  const MIN = 60_000;
  // the hosting definition: two jobs at the 30-minute default, plus 10 minutes of start-up
  const BUDGET = 2 * 30 * MIN + CI_RUN_SLACK_MS;
  const clock = () => d.w.t.clock;
  const setCaps = (caps: string[]) =>
    q(`UPDATE workstation_capabilities SET capabilities=$2::text[] WHERE workstation_id=$1`, [
      d.w.workstationId,
      ['ceo:1', 'delivery:1', CI_CHECKS_CAPABILITY, CI_RUN_CAPABILITY, ...caps],
    ]);
  /** The test clock runs in real time (with an offset): times agree to within a few seconds. */
  const near = (at: unknown, ms: number) =>
    expect(Math.abs(new Date(at as string).getTime() - ms)).toBeLessThan(5_000);
  const runRow = async (id: string) => (await q('SELECT * FROM ci_runs WHERE id=$1', [id]))[0] as any;
  const start = async (commit: string, cmdStatus: 'sent' | 'pending' = 'sent') => {
    const a = await ask(hostId, commit, true);
    expect(a.kind).toBe('started');
    const id = (a as { run: { id: string } }).run.id;
    await q(`UPDATE runner_commands SET status=$2 WHERE id=(SELECT command_id FROM ci_runs WHERE id=$1)`, [
      id,
      cmdStatus,
    ]);
    return id;
  };

  afterAll(async () => {
    clock().setOffset(0);
    await setCaps([]);
  });

  it('a run that waited in the queue past the old deadline is not timed out; one past start + budget is', async () => {
    await setCaps([CI_RUN_STARTED_CAPABILITY]);
    const t0 = clock().now().getTime();
    const id = await start('e'.repeat(40));
    const r0 = await runRow(id);
    expect(Number(r0.run_budget_ms)).toBe(BUDGET);
    expect(r0.started_at).toBeNull();
    near(r0.deadline_at, t0 + CI_RUN_DELIVERY_MS + BUDGET + CI_RUN_QUEUE_MS);
    // waiting in the runner's CI queue longer than the old deadline (delivery + budget)
    clock().advance(CI_RUN_DELIVERY_MS + BUDGET + MIN);
    await sweepStaleCiRuns(ctx());
    expect((await runRow(id)).status).toBe('running');
    // the runner takes it out of its queue: the deadline is now start + budget, on the server clock
    const started = clock().now().getTime();
    await applyCiRunProgress(ctx(), d.w.workstationId, { runId: id, phase: 'started' });
    const r1 = await runRow(id);
    near(r1.started_at, started);
    near(r1.deadline_at, started + BUDGET);
    const deadline = new Date(r1.deadline_at).getTime();
    // a second report does not move it again
    clock().advance(5 * MIN);
    await applyCiRunProgress(ctx(), d.w.workstationId, { runId: id, phase: 'started' });
    expect(new Date((await runRow(id)).deadline_at).getTime()).toBe(deadline);
    // within the budget after the start: still running
    clock().advance(BUDGET - 6 * MIN);
    await sweepStaleCiRuns(ctx());
    expect((await runRow(id)).status).toBe('running');
    // past it: closed
    clock().advance(2 * MIN);
    await sweepStaleCiRuns(ctx());
    const r2 = await runRow(id);
    expect(r2.status).toBe('error');
    expect(r2.error).toMatch(/^no answer from .* in time$/);
  });

  it('a picked-up run that never leaves the queue is closed after the queue deadline', async () => {
    const id = await start('f'.repeat(40));
    clock().advance(CI_RUN_DELIVERY_MS + BUDGET + CI_RUN_QUEUE_MS - MIN);
    await sweepStaleCiRuns(ctx());
    expect((await runRow(id)).status).toBe('running');
    clock().advance(2 * MIN);
    await sweepStaleCiRuns(ctx());
    const r = await runRow(id);
    expect(r.status).toBe('error');
    expect(r.error).toMatch(/did not start it in time/);
  });

  it('a command nobody picks up still closes when it expires', async () => {
    const id = await start('1'.repeat(40), 'pending');
    clock().advance(CI_RUN_DELIVERY_MS + MIN);
    await sweepStaleCiRuns(ctx());
    const r = await runRow(id);
    expect(r.status).toBe('error');
    expect(r.error).toMatch(/never picked it up$/);
  });

  it.each([
    ['a runner that reports its start', [CI_RUN_STARTED_CAPABILITY]],
    ['an old runner', []],
  ])(
    'a sent command requeued by a reconnect after it expired does not close the run early (%s)',
    async (_n, caps) => {
      await setCaps(caps as string[]);
      const id = await start((caps as string[]).length ? '3'.repeat(40) : '4'.repeat(40), 'pending');
      await q(
        `UPDATE runner_commands SET attempts = 1 WHERE id=(SELECT command_id FROM ci_runs WHERE id=$1)`,
        [id],
      );
      clock().advance(CI_RUN_DELIVERY_MS + MIN);
      await sweepStaleCiRuns(ctx());
      expect((await runRow(id)).status).toBe('running');
    },
  );

  it('a runner that does not report its start keeps the deadline counted from the request', async () => {
    await setCaps([]);
    const t0 = clock().now().getTime();
    const id = await start('2'.repeat(40));
    near((await runRow(id)).deadline_at, t0 + CI_RUN_DELIVERY_MS + BUDGET);
    clock().advance(CI_RUN_DELIVERY_MS + BUDGET + MIN);
    await sweepStaleCiRuns(ctx());
    const r = await runRow(id);
    expect(r.status).toBe('error');
    expect(r.error).toMatch(/^no answer from .* in time$/);
  });
});
