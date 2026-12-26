import { randomUUID } from 'node:crypto';
import { SUITE_JOB_CAPABILITY } from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  cancelSuiteJobsOfClosedCards,
  suiteJobPass,
  suiteJobsOf,
  sweepStaleSuiteJobs,
} from '../src/commands/suite-jobs.ts';
import { suiteJobBrief } from '../src/runner-gateway/brief.ts';
import { closeAdminPool, q as rawQ } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { freshState } from './helpers/shifts.ts';
import { createWorld, until, type World } from './helpers/world.ts';

const q = async (sql: string, params?: unknown[]): Promise<any[]> => (await rawQ(sql, params)) as any[];

let w: World;
let r: FakeRunner;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  r = await w.connectRunner({ capabilities: ['runs:1', SUITE_JOB_CAPABILITY] });
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

const ctx = () => w.t.app.ctx;
const jobs = () => q('SELECT * FROM suite_jobs WHERE project_id=$1 ORDER BY queued_at', [w.projectId]);
const suiteCommands = () => r.of('command').filter((f) => f.command === 'suite.run');

const counts = (o: Partial<Record<'passed' | 'failed' | 'notRun' | 'timedOut' | 'skipped', number>>) => {
  const c = { passed: 0, failed: 0, skipped: 0, notRun: 0, timedOut: 0, ...o };
  return { ...c, total: c.passed + c.failed + c.skipped + c.notRun + c.timedOut };
};
const summary = (
  jobId: string,
  status: 'done' | 'timed_out',
  c: ReturnType<typeof counts>,
  verdict = 'passed',
) => ({
  jobId,
  commit: 'abc',
  branch: 'development',
  status,
  verdict,
  wallMs: 10,
  startedAt: 1,
  finishedAt: 2,
  counts: c,
  batches: [],
  notRun: [],
  excluded: [],
  docker: { available: true, reason: null },
  prepare: [],
});

async function suiteCard(): Promise<string> {
  const card = await w.card({ title: `Regression ${randomUUID().slice(0, 4)}` });
  await q(
    `UPDATE cards SET card_type='regression', origin='full_suite', stage='test', status='queued', claim_id=NULL
      WHERE id=$1`,
    [card.id],
  );
  return card.id;
}

beforeEach(async () => {
  await freshState();
  await q('DELETE FROM suite_jobs');
});

describe('regression suite job', () => {
  it('queues a job for a suite card, sends suite.run and holds the card until the job ends', async () => {
    const cardId = await suiteCard();
    const from = r.received.length;
    expect(await suiteJobPass(ctx())).toBe(1);
    const [job] = await jobs();
    expect(job).toMatchObject({ card_id: cardId, status: 'running', attempt: 1 });
    const cmd = await r.waitFor('command', (f) => f.command === 'suite.run', 5000, from);
    expect(cmd.payload).toMatchObject({ jobId: job.id, resume: false, jobTimeoutMin: 240 });
    // one job per card
    expect(await suiteJobPass(ctx())).toBe(0);
    expect(
      (await q('SELECT home_workstation_id FROM cards WHERE id=$1', [cardId]))[0].home_workstation_id,
    ).toBe(w.workstationId);
    // progress is stored for the owner
    r.send('suite.progress', {
      jobId: job.id,
      phase: 'batch_started',
      batch: { seq: 1, of: 4, targets: ['a'] },
      counts: counts({ passed: 3 }),
    });
    await until(async () => (await jobs())[0].progress?.phase === 'batch_started', 3000, 'progress stored');
    const view = await suiteJobsOf(ctx().pool, w.projectId);
    expect(view.runs[0]).toMatchObject({ status: 'running', cardRef: expect.any(String) });
  });

  it('reads the verdict itself: a finished run with tests not run is incomplete, never passed', async () => {
    await suiteCard();
    const from = r.received.length;
    await suiteJobPass(ctx());
    const cmd = await r.waitFor('command', (f) => f.command === 'suite.run', 5000, from);
    const jobId = cmd.payload.jobId as string;
    r.send('command.result', {
      commandId: cmd.commandId,
      ok: true,
      result: {
        jobId,
        status: 'done',
        commit: 'abc',
        reason: null,
        reasonKind: null,
        summary: summary(jobId, 'done', counts({ passed: 5, notRun: 2 }), 'passed'),
        tests: [],
        resultsSha256: null,
      },
    });
    await until(async () => (await jobs())[0].status === 'done', 3000, 'job finished');
    expect((await jobs())[0].verdict).toBe('incomplete');
  });

  it('a run in which every selected part was unavailable is incomplete, with the reason naming the parts', async () => {
    await suiteCard();
    const from = r.received.length;
    await suiteJobPass(ctx());
    const cmd = await r.waitFor('command', (f) => f.command === 'suite.run', 5000, from);
    const jobId = cmd.payload.jobId as string;
    r.send('command.result', {
      commandId: cmd.commandId,
      ok: true,
      result: {
        jobId,
        status: 'done',
        commit: 'abc',
        reason: null,
        reasonKind: null,
        summary: {
          ...summary(jobId, 'done', counts({}), 'passed'),
          scopeReport: {
            scope: { e2e: false, e2eAreasOff: [], docker: false, hosted: true, units: false, desktop: false },
            ran: [],
            ranAsSetup: [],
            excluded: [
              {
                part: 'hosted',
                name: 'hosted-x',
                reason: 'not_available',
                selected: true,
                detail: 'curl not installed',
              },
            ],
          },
        },
        tests: [],
        resultsSha256: null,
      },
    });
    await until(async () => (await jobs())[0].status === 'done', 3000, 'job finished');
    const job = (await jobs())[0];
    expect(job.verdict).toBe('incomplete');
    expect(job.reason).toMatch(/nothing could run/);
    expect(job.reason).toMatch(/hosted-x/);
  });

  it('a run whose only not-run tests are the no-Docker ones is passed; another not-run keeps it incomplete', async () => {
    const dockerBatch = (notRun: number) => ({
      seq: 1,
      suite: 'e2e',
      targets: ['dock'],
      runProjects: ['dock'],
      runsIn: 'docker' as const,
      status: 'not_run' as const,
      reason: 'not run: no Docker',
      startedAt: null,
      durationMs: 0,
      counts: counts({ notRun }),
      logTail: [],
    });
    for (const [extraNotRun, expected] of [
      [0, 'passed'],
      [1, 'incomplete'],
    ] as const) {
      await q('DELETE FROM suite_jobs');
      await suiteCard();
      const from = r.received.length;
      await suiteJobPass(ctx());
      const cmd = await r.waitFor('command', (f) => f.command === 'suite.run', 5000, from);
      const jobId = cmd.payload.jobId as string;
      const s = summary(jobId, 'done', counts({ passed: 5, notRun: 2 + extraNotRun }), 'passed');
      r.send('command.result', {
        commandId: cmd.commandId,
        ok: true,
        result: {
          jobId,
          status: 'done',
          commit: 'abc',
          reason: null,
          reasonKind: null,
          summary: {
            ...s,
            batches: [dockerBatch(2)],
            docker: { available: false, reason: 'not run: no Docker' },
          },
          tests: [],
          resultsSha256: null,
        },
      });
      await until(async () => (await jobs())[0].status === 'done', 3000, 'job finished');
      expect((await jobs())[0].verdict).toBe(expected);
    }
  });

  it('a timed out job keeps its partial results and is never passed', async () => {
    await suiteCard();
    const from = r.received.length;
    await suiteJobPass(ctx());
    const cmd = await r.waitFor('command', (f) => f.command === 'suite.run', 5000, from);
    const jobId = cmd.payload.jobId as string;
    r.send('command.result', {
      commandId: cmd.commandId,
      ok: true,
      result: {
        jobId,
        status: 'timed_out',
        commit: 'abc',
        reason: 'the job timed out after 240 min',
        reasonKind: null,
        summary: summary(jobId, 'timed_out', counts({ passed: 5 }), 'passed'),
        tests: [],
        resultsSha256: null,
      },
    });
    await until(async () => (await jobs())[0].status === 'timed_out', 3000, 'job finished');
    const [j] = await jobs();
    expect(j.verdict).toBe('incomplete');
    expect(j.summary.counts.passed).toBe(5);
  });

  it('sends an interrupted job again with resume, and after three attempts ends it lost', async () => {
    await suiteCard();
    let from = r.received.length;
    await suiteJobPass(ctx());
    for (let attempt = 1; attempt <= 3; attempt++) {
      const cmd = await r.waitFor('command', (f) => f.command === 'suite.run', 5000, from);
      expect(cmd.payload).toMatchObject({ attempt, resume: attempt > 1 });
      from = r.received.length;
      r.send('command.result', {
        commandId: cmd.commandId,
        ok: true,
        result: {
          jobId: cmd.payload.jobId,
          status: 'not_run',
          commit: null,
          reason: 'the workstation restarted during the run',
          reasonKind: 'interrupted',
          summary: null,
          tests: [],
          resultsSha256: null,
        },
      });
      if (attempt < 3) await until(async () => (await jobs())[0].attempt === attempt + 1, 3000, 'requeued');
    }
    await until(async () => (await jobs())[0].status === 'lost', 3000, 'lost');
    expect((await jobs())[0].verdict).toBe('incomplete');
    expect(suiteCommands().length).toBeGreaterThanOrEqual(3);
  });

  it('the sweep resumes a job past its deadline', async () => {
    await suiteCard();
    await suiteJobPass(ctx());
    await q(`UPDATE suite_jobs SET deadline_at = now() - interval '1 minute'`);
    expect(await sweepStaleSuiteJobs(ctx())).toBe(1);
    await until(async () => (await jobs())[0].attempt === 2, 3000, 'requeued');
  });

  it('ends the job of a cancelled card and tells the workstation to stop', async () => {
    const cardId = await suiteCard();
    const from = r.received.length;
    await suiteJobPass(ctx());
    await r.waitFor('command', (f) => f.command === 'suite.run', 5000, from);
    await q(`UPDATE cards SET status='cancelled' WHERE id=$1`, [cardId]);
    expect(await cancelSuiteJobsOfClosedCards(ctx())).toBe(1);
    const [job] = await jobs();
    expect(job).toMatchObject({ status: 'cancelled', verdict: 'incomplete' });
    await r.waitFor('command', (f) => f.command === 'suite.cancel', 5000, from);
  });

  it('gives the tester the finished job in the brief, and nothing before it ends', async () => {
    const cardId = await suiteCard();
    const from = r.received.length;
    await suiteJobPass(ctx());
    const cmd = await r.waitFor('command', (f) => f.command === 'suite.run', 5000, from);
    const jobId = cmd.payload.jobId as string;
    const card = (await q('SELECT * FROM cards WHERE id=$1', [cardId]))[0];
    const tester = { role_key: 'tester', is_devops: false };
    expect(await suiteJobBrief(ctx(), card, tester)).toEqual({});
    r.send('command.result', {
      commandId: cmd.commandId,
      ok: true,
      result: {
        jobId,
        status: 'done',
        commit: 'abc',
        reason: null,
        reasonKind: null,
        summary: summary(jobId, 'done', counts({ passed: 4, failed: 1 }), 'failed'),
        tests: [],
        resultsSha256: null,
      },
    });
    await until(async () => (await jobs())[0].status === 'done', 3000, 'job finished');
    const brief = await suiteJobBrief(ctx(), card, tester);
    expect(brief.suiteJob).toMatchObject({ jobId, verdict: 'failed', commit: 'abc' });
    expect(brief.suiteJob?.counts.failed).toBe(1);
    // only a tester gets it
    expect(await suiteJobBrief(ctx(), card, { role_key: 'builder', is_devops: false })).toEqual({});
  });
});
