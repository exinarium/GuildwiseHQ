import { randomUUID } from 'node:crypto';
import {
  POST_MERGE_PROGRESS_FEATURE,
  POST_MERGE_QUEUE_MS,
  POST_MERGE_UNITS_CAPABILITY,
  type PostMergeRunResult,
} from '@aom/shared';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  applyPostMergeRunProgress,
  applyPostMergeRunResult,
  postMergeDeadline,
  queuePostMergeRun,
  sweepStalePostMergeRuns,
} from '../src/commands/post-merge-suites.ts';
import { closeAdminPool, q as rawQ } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { eventsOfType } from './helpers/pipeline.ts';
import { freshState } from './helpers/shifts.ts';
import { createWorld, until, type World } from './helpers/world.ts';

const q = async (sql: string, params?: unknown[]): Promise<any[]> => (await rawQ(sql, params)) as any[];

let w: World;
let r: FakeRunner;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  r = await w.connectRunner({ capabilities: ['runs:1', POST_MERGE_UNITS_CAPABILITY] });
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

const ctx = () => w.t.app.ctx;
const MIN = 60_000;
const unit = (name: string, timeoutMin: number) => ({
  name,
  repoId: w.repoId,
  cwd: '.',
  cmd: ['pnpm', 'test', name],
  kind: 'unit',
  timeoutMin,
  destructive: false,
  confirmed: true,
});
/** Moves the server clock so that `now()` is `ms`. */
const setNow = (ms: number) => ctx().clock.setOffset(ms - Date.now());
const runRow = async (id: string) => (await q('SELECT * FROM post_merge_runs WHERE id=$1', [id]))[0];
const ms = (d: Date | string | null) => (d ? new Date(d).getTime() : null);
const progress = (runId: string, phase: string, workstationId = w.workstationId) =>
  applyPostMergeRunProgress(ctx(), workstationId, { runId, phase });

beforeEach(async () => {
  await freshState();
  await q('DELETE FROM post_merge_runs');
  await q(
    `UPDATE projects SET integration_tests = jsonb_set(COALESCE(integration_tests, '{}'::jsonb), '{suites}', $2::jsonb),
            post_merge_units=true
      WHERE id=$1`,
    [w.projectId, JSON.stringify([unit('one', 10), unit('two', 20)])],
  );
});
afterEach(() => ctx().clock.setOffset(0));

/** Queues a run, waits for its command and (unless `start` is false) sends `started`. */
async function dispatched(start = true) {
  const from = r.received.length;
  await queuePostMergeRun(ctx(), {
    orgId: (await q('SELECT org_id FROM projects WHERE id=$1', [w.projectId]))[0].org_id,
    projectId: w.projectId,
    repoId: w.repoId,
    branch: 'development',
    cardId: randomUUID(),
    commit: 'abcd1234',
    workstationId: w.workstationId,
  });
  const cmd = (await r.waitFor('command', (f) => f.command === 'postmerge.run', 3000, from)) as any;
  const runId = cmd.payload.runId as string;
  if (start) await progress(runId, 'started');
  const row = await runRow(runId);
  return {
    cmd,
    runId,
    budget: Number(row.run_budget_ms),
    startedAt: ms(row.started_at) as number,
  };
}

const result = (runId: string): PostMergeRunResult => ({
  runId,
  status: 'done',
  commit: 'abcd1234',
  reason: null,
  reasonKind: null,
  durationMs: 1000,
  images: [],
  suites: ['one', 'two'].map((name) => ({
    name,
    outcome: 'passed' as const,
    reason: null,
    passed: 3,
    failed: 0,
    skipped: 0,
    durationMs: 400,
    failing: [],
    outputTail: null,
  })),
});

describe('postMergeDeadline', () => {
  const started = 1_000_000;
  const budget = 45 * MIN;
  const cap = started + budget + POST_MERGE_QUEUE_MS;
  it('waiting moves the deadline to the cap', () => {
    expect(postMergeDeadline('waiting', started + 5 * MIN, started, budget)).toBe(cap);
    expect(postMergeDeadline('waiting', cap + 10 * MIN, started, budget)).toBe(cap);
  });
  it('resumed gives the whole budget from now, never past the cap', () => {
    expect(postMergeDeadline('resumed', started + 30 * MIN, started, budget)).toBe(
      started + 30 * MIN + budget,
    );
    expect(postMergeDeadline('resumed', started + POST_MERGE_QUEUE_MS + MIN, started, budget)).toBe(cap);
    expect(postMergeDeadline('resumed', cap + 60 * MIN, started, budget)).toBe(cap);
  });
});

describe('the post-merge run deadline across idle waits between suites', () => {
  it('announces post-merge-progress:2 in welcome', () => {
    const welcome = r.received.find((f) => f.type === 'welcome') as any;
    expect(welcome.features).toContain(POST_MERGE_PROGRESS_FEATURE);
  });

  it('a long idle wait between suites past the old deadline does not time the run out; the late result is applied', async () => {
    const { cmd, runId, budget, startedAt } = await dispatched();
    expect(budget).toBe(45 * MIN); // 10 + 20 min suites + 15 min slack
    expect(ms((await runRow(runId)).deadline_at)).toBe(startedAt + budget);

    // the first suite took 8 minutes; then the workstation stays busy for 3 hours
    setNow(startedAt + 8 * MIN);
    await progress(runId, 'waiting');
    expect(ms((await runRow(runId)).deadline_at)).toBe(startedAt + budget + POST_MERGE_QUEUE_MS);
    setNow(startedAt + 3 * 60 * MIN);
    await sweepStalePostMergeRuns(ctx());
    expect((await runRow(runId)).status).toBe('running');

    await progress(runId, 'resumed');
    // the offset clock keeps ticking in real time: a few milliseconds later than the moment set
    const resumedDeadline = ms((await runRow(runId)).deadline_at) as number;
    expect(resumedDeadline - (startedAt + 3 * 60 * MIN + budget)).toBeGreaterThanOrEqual(0);
    expect(resumedDeadline - (startedAt + 3 * 60 * MIN + budget)).toBeLessThan(5_000);
    setNow(startedAt + 3 * 60 * MIN + 15 * MIN);
    await sweepStalePostMergeRuns(ctx());
    expect((await runRow(runId)).status).toBe('running');

    await applyPostMergeRunResult(ctx(), w.workstationId, cmd.commandId, cmd.payload, true, result(runId));
    const row = await runRow(runId);
    expect(row.status).toBe('done');
    expect(row.suites.map((s: any) => s.name)).toEqual(['one', 'two']);
    const moved = (await eventsOfType('PostMergeRunDeadlineMoved')).filter((e: any) => e.runId === runId);
    expect(moved.map((e: any) => e.phase)).toEqual(['waiting', 'resumed']);
  });

  it('a suite that hangs after resumed is swept as timed out once its budget from resumed is gone', async () => {
    const { runId, budget, startedAt } = await dispatched();
    setNow(startedAt + 5 * MIN);
    await progress(runId, 'waiting');
    const resumedAt = startedAt + 2 * 60 * MIN;
    setNow(resumedAt);
    await progress(runId, 'resumed');
    setNow(resumedAt + budget - MIN);
    await sweepStalePostMergeRuns(ctx());
    expect((await runRow(runId)).status).toBe('running');
    setNow(resumedAt + budget + MIN);
    await sweepStalePostMergeRuns(ctx());
    expect(await runRow(runId)).toMatchObject({ status: 'not_run', reason_kind: 'timed_out' });
  });

  it('a runner that goes silent during a wait is swept at the cap (started + budget + queue)', async () => {
    const { runId, budget, startedAt } = await dispatched();
    const cap = startedAt + budget + POST_MERGE_QUEUE_MS;
    setNow(startedAt + MIN);
    await progress(runId, 'waiting');
    setNow(cap - MIN);
    await sweepStalePostMergeRuns(ctx());
    expect((await runRow(runId)).status).toBe('running');
    setNow(cap + MIN);
    await sweepStalePostMergeRuns(ctx());
    expect(await runRow(runId)).toMatchObject({ status: 'not_run', reason_kind: 'timed_out' });
  });

  it('no message moves the deadline past the cap', async () => {
    const { runId, budget, startedAt } = await dispatched();
    const cap = startedAt + budget + POST_MERGE_QUEUE_MS;
    setNow(cap - 10 * MIN);
    await progress(runId, 'resumed');
    expect(ms((await runRow(runId)).deadline_at)).toBe(cap);
    await progress(runId, 'waiting');
    expect(ms((await runRow(runId)).deadline_at)).toBe(cap);
  });

  it('an old runner that sends only started keeps the deadline at started + budget, and is swept after it', async () => {
    const { runId, budget, startedAt } = await dispatched();
    expect(ms((await runRow(runId)).deadline_at)).toBe(startedAt + budget);
    setNow(startedAt + budget + MIN);
    await sweepStalePostMergeRuns(ctx());
    expect(await runRow(runId)).toMatchObject({ status: 'not_run', reason_kind: 'timed_out' });
  });

  it('a second started does not move the start or the deadline', async () => {
    const { runId, startedAt } = await dispatched();
    const before = await runRow(runId);
    setNow(startedAt + 30 * MIN);
    await progress(runId, 'started');
    const after = await runRow(runId);
    expect(ms(after.started_at)).toBe(startedAt);
    expect(ms(after.deadline_at)).toBe(ms(before.deadline_at));
  });

  describe('waiting and resumed change nothing for', () => {
    const noMove = async (runId: string, workstationId = w.workstationId) => {
      const before = (await runRow(runId))?.deadline_at ?? null;
      const events = (await eventsOfType('PostMergeRunDeadlineMoved')).length;
      await progress(runId, 'waiting', workstationId);
      await progress(runId, 'resumed', workstationId);
      expect((await eventsOfType('PostMergeRunDeadlineMoved')).length).toBe(events);
      expect((await runRow(runId))?.deadline_at ?? null).toEqual(before);
    };

    it('an unknown run', async () => {
      await noMove(randomUUID());
    });

    it('a finished run', async () => {
      const { cmd, runId } = await dispatched();
      await applyPostMergeRunResult(ctx(), w.workstationId, cmd.commandId, cmd.payload, true, result(runId));
      await noMove(runId);
      expect((await runRow(runId)).status).toBe('done');
    });

    it('a run already swept as timed out', async () => {
      const { runId, budget, startedAt } = await dispatched();
      setNow(startedAt + budget + MIN);
      await sweepStalePostMergeRuns(ctx());
      await noMove(runId);
      expect(await runRow(runId)).toMatchObject({ status: 'not_run', reason_kind: 'timed_out' });
    });

    it('a run on another workstation', async () => {
      const { runId } = await dispatched();
      await noMove(runId, randomUUID());
    });

    it('a run whose started never arrived', async () => {
      const { runId } = await dispatched(false);
      expect((await runRow(runId)).started_at).toBeNull();
      await noMove(runId);
    });
  });

  it('the runner message postmerge.progress waiting moves the deadline through the gateway', async () => {
    const { runId, budget, startedAt } = await dispatched();
    r.send('postmerge.progress', { runId, phase: 'waiting' });
    await until(
      async () => ms((await runRow(runId)).deadline_at) === startedAt + budget + POST_MERGE_QUEUE_MS,
      3000,
      'the deadline moved to the cap',
    );
  });
});
