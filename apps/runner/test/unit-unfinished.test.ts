import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { IntegrationSuiteSchema } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { type CheckLaunch, judgeUnit, runHandoffChecks } from '../src/checks/run.ts';
import { failureSeen } from '../src/checks/units.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

const REPO = '019e3f6a-7b1c-7a2d-8c3e-0123456789a1';
const unit = (name: string, script: string, cwd = '.') =>
  IntegrationSuiteSchema.parse({
    name,
    repoId: REPO,
    kind: 'unit',
    cwd,
    cmd: ['sh', '-c', 'exit 0'],
    handoffCmd: ['sh', '-c', `${script} #`, '{files}'],
  });
const plain = async (argv: string[]): Promise<CheckLaunch> => ({
  cmd: argv[0] as string,
  args: argv.slice(1),
  env: { PATH: process.env.PATH ?? '' },
});
const input = () => {
  const wt = tmp('aom-unf-wt-');
  mkdirSync(join(wt, 'src'), { recursive: true });
  writeFileSync(join(wt, 'src/a.ts'), 'x\n');
  writeFileSync(join(wt, 'a.ts'), 'x\n');
  return {
    worktree: wt,
    logDir: join(tmp('aom-unf-log-'), 'checks'),
    changedPaths: ['src/a.ts', 'a.ts'],
    headSha: 'abcdef1234567890',
    launch: plain,
    suites: [],
  };
};
const cap = (output: string, timedOut = true) => ({
  output,
  exitCode: null,
  timedOut,
  aborted: false,
  capped: false,
});

// vitest (non-TTY) cut off before its final summary: only per-file lines
const CUT_PASSES = ' ✓ test/a.test.ts (12 tests) 40ms\n ✓ test/b.test.ts (3 tests) 10ms\n';
const CUT_FAILING =
  ' ✓ test/a.test.ts (12 tests) 40ms\n ❯ test/c.test.ts (4 tests | 1 failed) 90ms\n   × adds numbers 2ms\n';

describe('failureSeen', () => {
  it('reads the failures a cut-off vitest or jest output shows, and none in a clean one', () => {
    expect(failureSeen(CUT_PASSES)).toEqual({ seen: false, files: [] });
    expect(failureSeen(CUT_FAILING)).toEqual({ seen: true, files: ['test/c.test.ts'] });
    expect(failureSeen(' FAIL  test/x.test.ts > y\n').files).toEqual(['test/x.test.ts']);
    expect(failureSeen('  ✕ does a thing (3 ms)\n').seen).toBe(true);
    expect(failureSeen('Tests  2 failed | 5 passed (7)\n').seen).toBe(true);
    expect(failureSeen('Tests  0 failed | 5 passed\n').seen).toBe(false);
  });
});

describe('judgeUnit on a timeout', () => {
  it('no failure: timeout, not finished, no failures', () => {
    expect(judgeUnit(10, cap(CUT_PASSES), [])).toEqual({
      status: 'timeout',
      unfinished: 'timed_out',
      summary: 'not finished, no failures: timed out after 10 minutes',
    });
  });
  it('a failure seen before the cut: failed', () => {
    const v = judgeUnit(10, cap(CUT_FAILING), []);
    expect(v.status).toBe('failed');
    expect(v.unfinished).toBeUndefined();
    expect(v.summary).toContain('timed out before the run finished');
  });
  it('an error or a stopped run is not unfinished', () => {
    expect(judgeUnit(10, { ...cap('', false), aborted: true }, []).unfinished).toBeUndefined();
  });
});

describe('runHandoffChecks: unit runs that run out of time', () => {
  it('a budget cut with only passes is unfinished and keeps the prefix; the tail is attached', async () => {
    const r = await runHandoffChecks({
      ...input(),
      unitBudgetMs: 1500,
      units: [unit('u1', `printf ' ✓ test/a.test.ts (2 tests) 5ms\\n'; sleep 20`)],
    });
    expect(r.evidence[0]).toMatchObject({ kind: 'unit', status: 'timeout', unfinished: 'timed_out' });
    expect(r.evidence[0]?.summary).toContain('not finished, no failures: timed out');
    expect(r.blocking).toHaveLength(1);
    expect(r.summary).toContain('not finished (no failures)');
  }, 20_000);

  it('a failure printed before the cut makes it failed', async () => {
    const r = await runHandoffChecks({
      ...input(),
      unitBudgetMs: 1500,
      units: [unit('u1', `printf ' ❯ test/c.test.ts (4 tests | 1 failed) 90ms\\n'; sleep 20`)],
    });
    expect(r.evidence[0]).toMatchObject({ status: 'failed', introduced: ['FAIL test/c.test.ts'] });
    expect(r.evidence[0]?.unfinished).toBeUndefined();
  }, 20_000);

  it('a unit job the deadline never reached is not_run; a check that was not reached stays an error', async () => {
    const r = await runHandoffChecks({
      ...input(),
      unitBudgetMs: 1500,
      units: [unit('u1', 'sleep 20'), unit('u2', 'exit 0', 'src')],
    });
    expect(r.evidence.map((e) => [e.status, e.unfinished])).toEqual([
      ['timeout', 'timed_out'],
      ['timeout', 'not_run'],
    ]);
    expect(r.evidence[1]?.summary).toBe('not run: deadline reached');
    expect(r.summary).toContain('not run (deadline reached)');

    const chk = await runHandoffChecks({
      ...input(),
      totalBudgetMs: 500,
      suites: [
        IntegrationSuiteSchema.parse({
          name: 'lint',
          repoId: REPO,
          kind: 'check',
          cmd: ['sh', '-c', 'exit 0'],
        }),
      ],
    });
    expect(chk.evidence[0]).toMatchObject({ status: 'error' });
    expect(chk.evidence[0]?.unfinished).toBeUndefined();
  }, 20_000);

  it('a lint timeout is a plain timeout with no allowance', async () => {
    const r = await runHandoffChecks({
      ...input(),
      budgetMs: 1500,
      suites: [
        IntegrationSuiteSchema.parse({
          name: 'lint',
          repoId: REPO,
          kind: 'check',
          cmd: ['sh', '-c', 'sleep 20'],
        }),
      ],
    });
    expect(r.evidence[0]).toMatchObject({ status: 'timeout' });
    expect(r.evidence[0]?.unfinished).toBeUndefined();
  }, 20_000);
});
