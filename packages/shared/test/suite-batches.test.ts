import { describe, expect, it } from 'vitest';
import {
  classifyPlaywrightReport,
  type PlaywrightReportTest,
  planSuiteBatches,
  type SuiteListing,
} from '../src/testing/suite-batches.ts';
import { type countSuiteTests, suiteJobVerdict } from '../src/testing/suite-job.ts';

const tests = (project: string, n: number) =>
  Array.from({ length: n }, (_, i) => ({ project, file: `${project}.spec.ts`, title: `t${i}` }));

const listing: SuiteListing = {
  projects: [
    { name: 'a' },
    { name: 'b', dependencies: ['a'] },
    { name: 'c', dependencies: ['b'] },
    { name: 'solo' },
    { name: 'dock', teardown: 'dock-down' },
    { name: 'dock-down' },
    { name: 'after-dock', dependencies: ['dock'] },
  ],
  tests: [
    ...tests('a', 10),
    ...tests('b', 10),
    ...tests('c', 10),
    ...tests('solo', 5),
    ...tests('dock', 3),
    ...tests('dock-down', 1),
    ...tests('after-dock', 2),
  ],
};

describe('planSuiteBatches', () => {
  it('makes every project a target exactly once and never targets a teardown', () => {
    const plan = planSuiteBatches(listing, { batchTargetMin: 5, dockerProjects: ['dock'] });
    const targets = plan.batches.flatMap((b) => b.targets).sort();
    expect(targets).toEqual(['a', 'after-dock', 'b', 'c', 'dock', 'solo']);
    expect(new Set(targets).size).toBe(targets.length);
  });

  it('keeps a project with its dependency closure and the teardown in one batch', () => {
    const plan = planSuiteBatches(listing, { batchTargetMin: 1, dockerProjects: ['dock'] });
    for (const b of plan.batches) {
      for (const t of b.targets) {
        const deps = t === 'c' ? ['b', 'a'] : t === 'b' ? ['a'] : t === 'dock' ? ['dock-down'] : [];
        for (const d of deps) expect(b.runProjects).toContain(d);
      }
    }
    const dock = plan.batches.find((b) => b.targets.includes('dock'));
    expect(dock?.runProjects).toContain('dock-down');
    expect(dock?.runsIn).toBe('docker');
    expect(plan.batches.find((b) => b.targets.includes('solo'))?.runsIn).toBe('sandbox');
  });

  it('flags an over-budget closure and still runs it', () => {
    const plan = planSuiteBatches(listing, { batchTargetMin: 1 });
    const c = plan.batches.find((b) => b.targets.includes('c'));
    expect(c?.overBudget).toBe(true);
  });

  it('packs small projects together under a large target', () => {
    const plan = planSuiteBatches(listing, { batchTargetMin: 600, dockerProjects: ['dock'] });
    expect(plan.batches.filter((b) => b.runsIn === 'sandbox')).toHaveLength(1);
    expect(plan.batches.filter((b) => b.runsIn === 'docker')).toHaveLength(1);
  });

  it('is deterministic', () => {
    const o = { batchTargetMin: 3, dockerProjects: ['dock'] };
    expect(planSuiteBatches(listing, o)).toEqual(planSuiteBatches(listing, o));
  });

  it('falls back to one batch on an unknown dependency or a cycle', () => {
    const bad = planSuiteBatches(
      { projects: [{ name: 'x', dependencies: ['nope'] }, { name: 'y' }], tests: tests('x', 1) },
      { batchTargetMin: 5 },
    );
    expect(bad.batches).toHaveLength(1);
    expect(bad.batches[0]?.targets).toEqual(['x', 'y']);
    expect(bad.notes[0]).toMatch(/unknown project/);
    const cyc = planSuiteBatches(
      {
        projects: [
          { name: 'x', dependencies: ['y'] },
          { name: 'y', dependencies: ['x'] },
        ],
        tests: [],
      },
      { batchTargetMin: 5 },
    );
    expect(cyc.batches).toHaveLength(1);
    expect(cyc.notes[0]).toMatch(/cycle/);
  });

  it('restricts the targets to the selected projects', () => {
    const plan = planSuiteBatches(listing, { batchTargetMin: 600, projects: ['solo'] });
    expect(plan.batches.flatMap((b) => b.targets)).toEqual(['solo']);
  });
});

describe('classifyPlaywrightReport', () => {
  const mask = (s: string) => s.replaceAll('SECRET', '***');
  const listed = tests('a', 3);
  const rep = (title: string, status: PlaywrightReportTest['status'], extra = {}): PlaywrightReportTest => ({
    project: 'a',
    file: 'a.spec.ts',
    title,
    status,
    durationMs: 10,
    ...extra,
  });
  const base = {
    suite: 'e2e',
    commit: 'abc',
    batch: 0,
    targets: ['a'],
    listed,
    batchTimedOut: false,
    noReportReason: 'the batch crashed',
    mask,
  };

  it('maps statuses and masks messages', () => {
    const rows = classifyPlaywrightReport({
      ...base,
      report: [rep('t0', 'passed'), rep('t1', 'failed', { message: 'boom SECRET' }), rep('t2', 'skipped')],
    });
    expect(rows.map((r) => r.status)).toEqual(['passed', 'failed', 'skipped']);
    expect(rows[1]?.message).toBe('boom ***');
  });

  it('marks tests with no report as not run with the reason', () => {
    const rows = classifyPlaywrightReport({ ...base, report: null });
    expect(rows.every((r) => r.status === 'not_run' && r.notRunReason === 'the batch crashed')).toBe(true);
    expect(rows).toHaveLength(3);
  });

  it('names a failed dependency and a timeout', () => {
    const closureOf = () => ['a', 'dep'];
    const rows = classifyPlaywrightReport({
      ...base,
      report: [{ ...rep('x', 'failed'), project: 'dep' }, rep('t0', 'passed')],
      closureOf,
    });
    expect(rows.find((r) => r.title === 't1')?.notRunReason).toMatch(/dependency failed \(dep\)/);
    const timed = classifyPlaywrightReport({ ...base, report: [rep('t0', 'passed')], batchTimedOut: true });
    expect(timed.filter((r) => r.status === 'timed_out')).toHaveLength(2);
  });

  it('adds unlisted tests the report holds', () => {
    const rows = classifyPlaywrightReport({ ...base, report: [rep('extra', 'passed')] });
    expect(rows.some((r) => r.title === 'extra' && r.status === 'passed')).toBe(true);
  });
});

describe('suiteJobVerdict', () => {
  const sum = (
    status: 'done' | 'timed_out',
    c: Partial<ReturnType<typeof countSuiteTests>>,
    batches = [],
  ) => ({
    status,
    counts: { passed: 0, failed: 0, skipped: 0, notRun: 0, timedOut: 0, total: 0, ...c },
    batches,
  });
  it('is passed only for a finished run with nothing failed or not run', () => {
    expect(suiteJobVerdict(sum('done', { passed: 5, skipped: 1, total: 6 }))).toBe('passed');
    expect(suiteJobVerdict(sum('done', { passed: 5, notRun: 1, total: 6 }))).toBe('incomplete');
    expect(suiteJobVerdict(sum('done', { passed: 5, failed: 1, total: 6 }))).toBe('failed');
    expect(suiteJobVerdict(sum('timed_out', { passed: 5, total: 5 }))).toBe('incomplete');
    expect(suiteJobVerdict(null)).toBe('incomplete');
    expect(suiteJobVerdict(sum('done', {}), { noSuite: true })).toBe('no_suite');
  });
  it('accepts the not-run tests of Docker batches skipped for lack of Docker, and nothing else', () => {
    const z = { passed: 0, failed: 0, skipped: 0, notRun: 0, timedOut: 0, total: 0 };
    const dock = {
      seq: 1,
      suite: 'e2e',
      targets: ['d'],
      runProjects: ['d'],
      runsIn: 'docker' as const,
      status: 'not_run' as const,
      reason: 'not run: no Docker',
      startedAt: null,
      durationMs: 0,
      counts: { ...z, notRun: 2, total: 2 },
      logTail: [],
    };
    const base = { status: 'done' as const, batches: [dock] };
    const noDocker = { available: false };
    expect(
      suiteJobVerdict({
        ...base,
        counts: { ...z, passed: 5, notRun: 2, total: 7 },
        docker: noDocker,
      }),
    ).toBe('passed');
    expect(
      suiteJobVerdict({
        ...base,
        counts: { ...z, passed: 5, notRun: 3, total: 8 },
        docker: noDocker,
      }),
    ).toBe('incomplete');
    // Docker was available: a not-run Docker batch is not excused
    expect(
      suiteJobVerdict({
        ...base,
        counts: { ...z, passed: 5, notRun: 2, total: 7 },
        docker: { available: true },
      }),
    ).toBe('incomplete');
  });
});
