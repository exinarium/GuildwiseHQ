import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { cardRow, eventsOfType, hireTeam, pipeline } from './helpers/pipeline.ts';
import { freshState } from './helpers/shifts.ts';
import { createWorld, ok, until, type World } from './helpers/world.ts';

let w: World;
let r: FakeRunner;
let p: ReturnType<typeof pipeline>;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  r = await w.connectRunner();
  p = pipeline(w, r);
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

const SHA = 'c'.repeat(40);
const url = 'https://github.com/o/r/actions/runs/1/job/2';
const hosted = (files: unknown[], commit = SHA) => ({
  source: 'hosted',
  state: 'result',
  commit,
  jobs: [{ name: 'Server tests', status: 'passed', url, filesComplete: true, files }],
});
const file = (path: string, status = 'passed', failed = 0) => ({
  path,
  status,
  tests: 4,
  failed,
  skipped: 0,
});

/** Runs a regression whose tester fails with `note` at the full commit SHA, and returns the run card. */
async function failedRun(note: string, hostedCi: unknown) {
  await freshState();
  await q('TRUNCATE suite_run_bugs');
  await hireTeam(w);
  const run = (
    await ok<any>(
      w.t.req('POST', `/api/projects/${w.projectId}/regression`, {
        cookie: w.owner.cookie,
        body: { platform: 'web' },
      }),
      201,
    )
  ).cards[0];
  const start = await p.next('Tess');
  await r.barrier();
  const h = (await import('./helpers/shifts.ts')).shiftHelpers(w);
  await h.startShift(r, start, SHA);
  await h.report(r, start.shiftId, {
    kind: 'outcome',
    outcomeId: 'fail',
    note,
    data: {
      summary: 'unit failed',
      commands: [],
      outputExcerpt: '',
      title: 'Unit failures',
      ...(hostedCi ? { hostedCi } : {}),
    },
  });
  r.ended(start.shiftId, 'reported');
  await until(
    async () => (await q('SELECT 1 FROM shifts WHERE id=$1 AND status=$2', [start.shiftId, 'ended']))[0],
    3000,
    'shift ended',
  );
  return run;
}
const bugsOf = (runId: string) =>
  q(`SELECT * FROM cards WHERE card_type='bug' AND parent_card_id=$1 ORDER BY number`, [runId]);

const NOTE = [
  'Bug: Unit tests fail in a.test.ts (server)',
  'Test: unit:server:apps/server/test/a.test.ts',
  'boom a',
  '',
  'Bug: Unit tests fail in b.test.ts (server)',
  'Test: unit:server:apps/server/test/b.test.ts',
  'boom b',
].join('\n');

describe('regression failures compared with CI on the same commit (GWP-385)', () => {
  it('a failure CI passed is sandbox only: no card, no bug event; the other is filed and says which case applied', async () => {
    const run = await failedRun(NOTE, hosted([file('apps/server/test/a.test.ts')]));
    const bugs = await bugsOf(run.id);
    expect(bugs.map((b) => b.title)).toEqual(['Unit tests fail in b.test.ts (server)']);
    expect(bugs[0]!.fields.context).toContain('CI on cccccccccccc: CI does not run this test');
    const reported = (await eventsOfType('BugReported')).filter((e) => e.regressionCardId === run.id);
    expect(reported.map((e) => e.ciCase)).toEqual(['ci_not_run']);
    const [failed] = (await eventsOfType('FullSuiteFailed')).filter((e) => e.suiteCardId === run.id);
    expect(failed!.ciComparison).toMatchObject({
      commit: SHA,
      counts: { filed: 1, sandboxOnly: 1, alreadyOpen: 0, overLimit: 0 },
      sandboxOnly: [{ test: 'apps/server/test/a.test.ts', suite: 'server', job: 'Server tests', url }],
    });
    const stored = await q('SELECT ci_comparison FROM test_runs WHERE card_id=$1', [run.id]);
    expect(stored[0]!.ci_comparison.counts.sandboxOnly).toBe(1);
    const msg = await q(`SELECT body FROM thread_messages WHERE thread_id=$1 AND body LIKE 'Suite failed%'`, [
      run.id,
    ]);
    expect(msg[0]!.body).toContain('Only on the computer: 1 ·');
    expect(msg[0]!.body).not.toContain('Sandbox only');
    expect(msg[0]!.body).toContain(`(CI passed: Server tests, ${url})`);
  });

  it('a failure CI also failed is filed as "CI also failed"', async () => {
    const run = await failedRun(
      NOTE,
      hosted([file('apps/server/test/a.test.ts', 'failed', 1), file('apps/server/test/b.test.ts')]),
    );
    const bugs = await bugsOf(run.id);
    expect(bugs).toHaveLength(1);
    expect(bugs[0]!.fields.context).toContain('CI also failed');
    expect(bugs[0]!.fields.context).toContain(url);
  });

  it('evidence for another commit is never used: both are filed with "no CI result"', async () => {
    const run = await failedRun(NOTE, hosted([file('apps/server/test/a.test.ts')], 'd'.repeat(40)));
    const bugs = await bugsOf(run.id);
    expect(bugs).toHaveLength(2);
    expect(bugs.every((b) => b.fields.context.includes('no CI result for this commit'))).toBe(true);
  });

  it('sandbox-only failures past the bug limit are still listed, and real failures are never folded away', async () => {
    const n = 30;
    const names = Array.from({ length: n }, (_, i) => `apps/server/test/f${i}.test.ts`);
    const note = names
      .map((f, i) => `Bug: Unit tests fail in f${i}.test.ts (server)\nTest: unit:server:${f}\nboom ${i}`)
      .join('\n\n');
    // f0..f9 and f20..f29 passed in CI; f10..f19 did not run there
    const passed = names.filter((_, i) => i < 10 || i >= 20);
    const run = await failedRun(note, hosted(passed.map((f) => file(f))));
    const bugs = await bugsOf(run.id);
    expect(bugs.map((b) => b.title)).toEqual(
      names.slice(10, 20).map((f) => `Unit tests fail in ${f.split('/').pop()} (server)`),
    );
    const [failed] = (await eventsOfType('FullSuiteFailed')).filter((e) => e.suiteCardId === run.id);
    expect(failed!.ciComparison.counts).toMatchObject({ filed: 10, sandboxOnly: 20, overLimit: 0 });
  });

  it('every failure sandbox only: no card, no Desk item, no regression loop, the run stays failed', async () => {
    const run = await failedRun(
      NOTE,
      hosted([file('apps/server/test/a.test.ts'), file('apps/server/test/b.test.ts')]),
    );
    expect(await bugsOf(run.id)).toHaveLength(0);
    expect(await cardRow(run.id)).toMatchObject({ stage: 'done', status: 'done' });
    const runs = await q('SELECT result FROM test_runs WHERE card_id=$1', [run.id]);
    expect(runs).toEqual([{ result: 'failed' }]);
    const msg = await q(`SELECT body FROM thread_messages WHERE thread_id=$1 AND body LIKE 'Suite failed%'`, [
      run.id,
    ]);
    expect(msg[0]!.body).toContain('Suite failed only on the computer: 2 failures passed in CI');
  });
});
