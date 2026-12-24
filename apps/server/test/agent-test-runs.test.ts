import { AGENT_TEST_RUN_CAPABILITY, type AgentTestRunCommandResult } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AGENT_TEST_RUN_STALE_MS,
  agentTestRunsOf,
  applyAgentTestRunProgress,
  applyAgentTestRunResult,
  finalizeGapTestProblems,
} from '../src/commands/agent-test-runs.ts';
import { closeAdminPool, q as rawQ } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { hireLeanTeam, leanPipeline, resetLean, rpcOf } from './helpers/lean.ts';
import { freshState } from './helpers/shifts.ts';
import { createWorld, type World } from './helpers/world.ts';

const q = async (sql: string, params?: unknown[]): Promise<any[]> => (await rawQ(sql, params)) as any[];

let w: World;
let r: FakeRunner;
let p: ReturnType<typeof leanPipeline>;
let rpc: ReturnType<typeof rpcOf>;
beforeAll(async () => {
  w = await createWorld({
    env: { AOM_FIRST_RUN_HIRE_CAP: 'false' },
    project: { workflowKey: 'code' },
    lean: true,
    integrationTests: 'off',
  });
  r = await w.connectRunner();
  p = leanPipeline(w, r);
  rpc = rpcOf(r);
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

const ctx = () => w.t.app.ctx;
const HEAD = 'c'.repeat(40);
const suite = (name: string, cwd: string, handoff = true) => ({
  name,
  repoId: w.repoId,
  cwd,
  cmd: ['vitest', 'run'],
  ...(handoff ? { handoffCmd: ['vitest', 'run', '{files}'] } : {}),
  kind: 'unit',
  timeoutMin: 20,
  destructive: false,
  confirmed: true,
});

async function setup(capable = true) {
  await freshState();
  await resetLean();
  w.t.app.ctx.services.dispatcher.cooldown.clear();
  await hireLeanTeam(w);
  await q('DELETE FROM card_test_runs');
  await q(
    `UPDATE projects SET integration_tests = jsonb_set(COALESCE(integration_tests, '{}'::jsonb), '{suites}', $2::jsonb)
      WHERE id=$1`,
    [w.projectId, JSON.stringify([suite('root', '.', false), suite('runner', 'apps/runner')])],
  );
  await q(
    `UPDATE workstation_capabilities SET capabilities = array_remove(capabilities, $2) || (CASE WHEN $3 THEN ARRAY[$2] ELSE ARRAY[]::text[] END)
      WHERE workstation_id=$1`,
    [w.workstationId, AGENT_TEST_RUN_CAPABILITY, capable],
  );
  const card = await w.card({ title: 'Test runs' });
  await q(`UPDATE cards SET repo_id=$2, branch_name='gwp-x' WHERE id=$1`, [card.id, w.repoId]);
  const start = await p.next('Pia');
  await p.startShift(r, start);
  return { card, sid: start.shiftId as string };
}

const finished = (runId: string, outcome: 'passed' | 'failed'): AgentTestRunCommandResult => ({
  result: {
    jobId: runId,
    status: 'done',
    reason: null,
    reasonKind: null,
    tested: {
      base: 'b'.repeat(40),
      merges: [{ ref: 'GWP-1', commit: HEAD }],
      commit: 'd'.repeat(40),
      tree: 'e'.repeat(40),
    },
    conflict: null,
    suites: [
      {
        name: 'runner',
        outcome,
        reason: null,
        passed: 3,
        failed: outcome === 'failed' ? 1 : 0,
        skipped: 0,
        durationMs: 900,
        failing:
          outcome === 'failed' ? [{ file: 'test/a.test.ts', name: 'adds', message: 'expected 2' }] : [],
        outputTail: null,
        log: 'runner.log',
        files: ['test/a.test.ts'],
      },
    ],
    attempts: 1,
    startedAt: 0,
    finishedAt: 1000,
    durationMs: 1000,
  },
  logs: [{ suite: 'runner', text: 'the full log' }],
  queuedMs: 500,
});

describe('test.files (aom test run)', () => {
  it('sends suite + files relative to it to the shift workstation, and the result lands on the card as proof', async () => {
    const { card, sid } = await setup();
    const from = r.received.length;
    const res = await rpc(sid, 'test.files', { files: ['apps/runner/test/a.test.ts'], headSha: HEAD });
    expect(res.ok).toBe(true);
    const runId = (res.result as { runId: string }).runId;
    const cmd = (await r.waitFor('command', (f) => f.command === 'testrun.request', 5000, from)) as any;
    expect(cmd.payload).toMatchObject({
      runId,
      card: { ref: card.ref, branch: 'gwp-x', commit: HEAD },
      tests: [{ suite: { name: 'runner' }, files: ['test/a.test.ts'] }],
      jobMinutes: 20,
    });
    // the command carries no command line of the agent: only the confirmed suite and the files
    expect(JSON.stringify(cmd.payload)).not.toContain('"argv"');

    // a second request while one is open is refused
    const again = await rpc(sid, 'test.files', { files: ['apps/runner/test/a.test.ts'], headSha: HEAD });
    expect(again.ok).toBe(false);
    expect(again.error).toMatch(/still open/);

    await applyAgentTestRunProgress(ctx(), w.workstationId, { runId, state: 'queued', position: 1 });
    expect((await agentTestRunsOf(ctx().pool, card.id))[0]).toMatchObject({ status: 'queued', place: 1 });

    await applyAgentTestRunResult(
      ctx(),
      w.workstationId,
      cmd.commandId,
      cmd.payload,
      true,
      finished(runId, 'failed'),
    );
    const [run] = await agentTestRunsOf(ctx().pool, card.id);
    expect(run).toMatchObject({
      runId,
      status: 'failed',
      files: ['apps/runner/test/a.test.ts'],
      durationMs: 1000,
      tested: { base: 'b'.repeat(40), commit: 'd'.repeat(40) },
    });
    expect(run?.suites[0]?.failing[0]?.name).toBe('adds');
    expect(run?.logAttachmentIds.runner).toBeTruthy();
    const thread = await q('SELECT body FROM thread_messages WHERE thread_id=$1', [card.id]);
    expect(thread.some((m) => /Test run T-.*: FAILED/.test(m.body))).toBe(true);

    const status = await rpc(sid, 'test.files.status', { runId });
    expect(status.ok).toBe(true);
    expect((status.result as { runs: Array<{ status: string }> }).runs[0]?.status).toBe('failed');
  });

  it('refuses extra keys, files no confirmed suite with {files} runs, and runs of another card', async () => {
    const { sid } = await setup();
    expect((await rpc(sid, 'test.files', { files: ['x.test.ts'], headSha: HEAD, card: 'GWP-9' })).ok).toBe(
      false,
    );
    expect((await rpc(sid, 'test.files', { files: ['x.test.ts'], headSha: HEAD, cmd: ['sh'] })).ok).toBe(
      false,
    );
    const e2e = await rpc(sid, 'test.files', { files: ['e2e/a.spec.ts'], headSha: HEAD });
    expect(e2e.ok).toBe(false);
    expect(e2e.error).toMatch(/no confirmed suite can run e2e\/a.spec.ts/);
    const src = await rpc(sid, 'test.files', { files: ['apps/runner/src/a.ts'], headSha: HEAD });
    expect(src.ok).toBe(false);
    const other = await rpc(sid, 'test.files.status', { runId: '018f0000-0000-7000-8000-000000000001' });
    expect(other).toMatchObject({ ok: false, error: 'unknown run' });
    expect(await q('SELECT 1 FROM card_test_runs')).toHaveLength(0);
  });

  it('finalize: an unmet item naming a runnable test asks for the run; an e2e spec or no service keeps the Desk gap', async () => {
    const { card } = await setup();
    await q('UPDATE cards SET home_workstation_id=$2 WHERE id=$1', [card.id, w.workstationId]);
    const row = (await q('SELECT * FROM cards WHERE id=$1', [card.id]))[0];
    const item = (text: string) => ({ text, reason: 'never ran' });
    expect(
      (
        await finalizeGapTestProblems(ctx().pool, row, [
          item('apps/runner/test/box.test.ts refuses a symlink'),
        ])
      )[0],
    ).toContain('aom test run apps/runner/test/box.test.ts');
    expect(await finalizeGapTestProblems(ctx().pool, row, [item('e2e/login.spec.ts passes')])).toEqual([]);
    await q('UPDATE cards SET home_workstation_id=NULL WHERE id=$1', [card.id]);
    const noWs = (await q('SELECT * FROM cards WHERE id=$1', [card.id]))[0];
    expect(await finalizeGapTestProblems(ctx().pool, noWs, [item('apps/runner/test/box.test.ts')])).toEqual(
      [],
    );
  });

  it('refuses when the workstation has no test service', async () => {
    const { sid } = await setup(false);
    const res = await rpc(sid, 'test.files', { files: ['apps/runner/test/a.test.ts'], headSha: HEAD });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/test service is not available/);
  });

  it('closes an open run that never got an answer, so the card can run its tests again', async () => {
    const { card, sid } = await setup();
    const from = r.received.length;
    const first = await rpc(sid, 'test.files', { files: ['apps/runner/test/a.test.ts'], headSha: HEAD });
    const runId = (first.result as { runId: string }).runId;
    const cmd = (await r.waitFor('command', (f) => f.command === 'testrun.request', 5000, from)) as any;

    // not stale yet: still the one open run of the card
    const early = await rpc(sid, 'test.files', { files: ['apps/runner/test/a.test.ts'], headSha: HEAD });
    expect(early.error).toMatch(/still open/);

    // the workstation never answers (offline past the delivery window, or the runner died)
    const old = new Date(ctx().clock.now().getTime() - AGENT_TEST_RUN_STALE_MS - 60_000);
    await q(`UPDATE card_test_runs SET requested_at=$2 WHERE id=$1`, [runId, old]);
    // the card page shows it as an error before anything closes it
    expect((await agentTestRunsOf(ctx().pool, card.id, undefined, ctx().clock.now()))[0]).toMatchObject({
      runId,
      status: 'error',
    });

    const status = await rpc(sid, 'test.files.status', { runId });
    expect((status.result as { runs: Array<{ status: string; reason: string }> }).runs[0]).toMatchObject({
      status: 'error',
      reason: expect.stringMatching(/no answer from the workstation/),
    });
    const thread = await q('SELECT body FROM thread_messages WHERE thread_id=$1', [card.id]);
    expect(thread.some((m) => /Test run T-.*: ERROR, no answer/.test(m.body))).toBe(true);
    // the workstation is told to stop the job, should it still hold it
    const cancels = await q(
      `SELECT workstation_id, payload FROM runner_commands WHERE type='testrun.cancel' AND payload->>'runId'=$1`,
      [runId],
    );
    expect(cancels).toEqual([{ workstation_id: w.workstationId, payload: { runId } }]);

    const again = await rpc(sid, 'test.files', { files: ['apps/runner/test/a.test.ts'], headSha: HEAD });
    expect(again.ok).toBe(true);

    // a late answer for the closed run changes nothing
    await applyAgentTestRunResult(
      ctx(),
      w.workstationId,
      cmd.commandId,
      cmd.payload,
      true,
      finished(runId, 'passed'),
    );
    const [closed] = await q('SELECT status FROM card_test_runs WHERE id=$1', [runId]);
    expect(closed.status).toBe('error');
  });

  it('finishes the run as error when the workstation could not take it', async () => {
    const { card, sid } = await setup();
    const from = r.received.length;
    const res = await rpc(sid, 'test.files', { files: ['apps/runner/test/a.test.ts'], headSha: HEAD });
    const cmd = (await r.waitFor('command', (f) => f.command === 'testrun.request', 5000, from)) as any;
    await applyAgentTestRunResult(ctx(), w.workstationId, cmd.commandId, cmd.payload, false, null, 'busy');
    const [run] = await agentTestRunsOf(ctx().pool, card.id);
    expect(run).toMatchObject({ runId: (res.result as { runId: string }).runId, status: 'error' });
    expect(run?.reason).toMatch(/could not run it: busy/);
  });
});
