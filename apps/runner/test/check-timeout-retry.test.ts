import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { IntegrationSuiteSchema } from '@aom/shared';
import { describe, expect, it, vi } from 'vitest';
import { type CheckLaunch, reapGroup, runHandoffChecks, type TimeoutRetryStart } from '../src/checks/run.ts';
import { cleanupTmp, tmp } from './helpers.ts';

/**
 * GWP-454: a handoff run stopped at its own limit runs once more with min(2 x limit, 10 minutes) before it counts. One
 * minute is 200 ms here (`minuteMs`), so a 5-minute limit is 1 s and the 10-minute cap is 2 s.
 */

cleanupTmp();

const MINUTE = 200;
const REPO = '019e3f6a-7b1c-7a2d-8c3e-0123456789a1';
const check = (name: string, script: string, timeoutMin = 5) =>
  IntegrationSuiteSchema.parse({ name, repoId: REPO, kind: 'check', cmd: ['sh', '-c', script], timeoutMin });
const unit = (name: string, script: string, handoffTimeoutMin = 5) =>
  IntegrationSuiteSchema.parse({
    name,
    repoId: REPO,
    kind: 'unit',
    cmd: ['sh', '-c', 'exit 0'],
    handoffCmd: ['sh', '-c', `${script} #`, '{files}'],
    handoffTimeoutMin,
  });
const plain = async (argv: string[]): Promise<CheckLaunch> => ({
  cmd: argv[0] as string,
  args: argv.slice(1),
  env: { PATH: process.env.PATH ?? '' },
});

const run = (
  o: Partial<Parameters<typeof runHandoffChecks>[0]> & { suites: ReturnType<typeof check>[] },
  retry: boolean | number = true,
) => {
  const worktree = tmp('aom-tr-wt-');
  mkdirSync(join(worktree, 'src'), { recursive: true });
  writeFileSync(join(worktree, 'src', 'a.ts'), 'x\n');
  writeFileSync(join(worktree, 'a.ts'), 'x\n');
  const onRetry = vi.fn<(r: TimeoutRetryStart) => void>();
  const launches: string[] = [];
  const result = runHandoffChecks({
    worktree,
    logDir: join(tmp('aom-tr-log-'), 'checks'),
    changedPaths: ['src/a.ts', 'a.ts'],
    headSha: 'abcdef1234567890',
    launch: async (argv, key) => {
      launches.push(key);
      return plain(argv);
    },
    minuteMs: MINUTE,
    totalBudgetMs: 60_000,
    handoffBudgetMs: 60_000,
    ...(retry !== false ? { timeoutRetry: { allowanceMs: retry === true ? 60_000 : retry, onRetry } } : {}),
    ...o,
  });
  return { result, onRetry, launches };
};

describe('handoff check timeout retry (GWP-454)', () => {
  it('a check that times out and passes on the retry is passed, with no refusal', async () => {
    const dir = tmp('aom-tr-m-');
    const m = join(dir, 'marker');
    const { result, onRetry, launches } = run({
      suites: [check('typecheck', `if [ -f ${m} ]; then exit 0; fi; touch ${m}; sleep 30`)],
    });
    const r = await result;
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onRetry.mock.calls[0]?.[0]).toMatchObject({
      name: 'typecheck',
      kind: 'check',
      firstLimitMin: 5,
      retryLimitMin: 10,
      retryMs: 10 * MINUTE,
    });
    expect(launches).toEqual(['c0-abcdef12', 'c0r-abcdef12']);
    const ev = r.evidence[0];
    expect(ev?.status).toBe('passed');
    expect(ev?.timeoutRetry).toMatchObject({ firstLimitMin: 5, retryLimitMin: 10 });
    expect(ev?.summary).toContain(
      'the first run timed out after 5 minutes, passed on retry (limit 10 minutes)',
    );
    expect(r.blocking).toEqual([]);
    expect(r.refusal).toBe('');
    expect(r.couldNotRun).toEqual([]);
    expect(r.summary).toContain(
      'typecheck passed on retry (the first run timed out at its 5-min limit; retry limit 10 min)',
    );
    expect(r.summary).toContain('Timeout retries added up to');
  });

  it('a check that times out twice is retried once, then refuses naming both limits and the limit field', async () => {
    const dir = tmp('aom-tr-c-');
    const count = join(dir, 'count');
    const { result, onRetry } = run({ suites: [check('typecheck', `echo x >> ${count}; sleep 30`)] });
    const r = await result;
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(readFileSync(count, 'utf8').trim().split('\n')).toHaveLength(2);
    const ev = r.evidence[0];
    expect(ev?.status).toBe('timeout');
    expect(ev?.summary).toBe('timed out after 5 minutes, retried with 10 minutes, timed out again');
    expect(r.couldNotRun.map((c) => c.name)).toEqual(['typecheck']);
    expect(r.refusal).toContain('timed out after 5 minutes, retried with 10 minutes, timed out again');
    expect(r.refusal).toContain('Tests and settings > Checks');
    expect(r.refusal).toContain('Longest run (minutes)');
  });

  it('a unit run that times out twice with no failures stays "not finished, no failures" (GWP-118)', async () => {
    const { result, onRetry } = run({
      suites: [],
      units: [unit('u1', `printf ' ✓ test/a.test.ts (2 tests) 5ms\\n'; sleep 30`)],
    });
    const r = await result;
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onRetry.mock.calls[0]?.[0]).toMatchObject({ kind: 'unit', firstLimitMin: 5, retryLimitMin: 10 });
    const ev = r.evidence.find((e) => e.name === 'u1');
    expect(ev?.status).toBe('timeout');
    expect(ev?.unfinished).toBe('timed_out');
    expect(ev?.summary).toBe(
      'not finished, no failures: timed out after 5 minutes, retried with 10 minutes, timed out again',
    );
  });

  it('a check at the 10-minute cap is retried at 10 minutes', async () => {
    const dir = tmp('aom-tr-cap-');
    const m = join(dir, 'marker');
    const { result, onRetry } = run({
      suites: [check('typecheck', `if [ -f ${m} ]; then exit 0; fi; touch ${m}; sleep 30`, 10)],
    });
    const r = await result;
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onRetry.mock.calls[0]?.[0]).toMatchObject({
      firstLimitMin: 10,
      retryLimitMin: 10,
      retryMs: 10 * MINUTE,
    });
    expect(r.evidence[0]?.status).toBe('passed');
    expect(r.evidence[0]?.timeoutRetry).toMatchObject({ firstLimitMin: 10, retryLimitMin: 10 });
  });

  it('a check with findings is not retried and refuses as today', async () => {
    const { result, onRetry, launches } = run({
      suites: [check('lint', 'echo "src/a.ts:1:1 error bad"; exit 1')],
    });
    const r = await result;
    expect(onRetry).not.toHaveBeenCalled();
    expect(launches).toHaveLength(1);
    expect(r.evidence[0]?.status).toBe('failed');
    expect(r.evidence[0]?.timeoutRetry).toBeUndefined();
    expect(r.refusal).not.toContain('Longest run');
  });

  it('a unit run with a failure seen before the cut is failed, not retried', async () => {
    const { result, onRetry } = run({
      suites: [],
      units: [unit('u1', `printf ' ❯ test/c.test.ts (4 tests | 1 failed) 90ms\\n'; sleep 30`)],
    });
    const r = await result;
    expect(onRetry).not.toHaveBeenCalled();
    expect(r.evidence.find((e) => e.name === 'u1')?.status).toBe('failed');
  });

  it('a check that cannot start is not retried', async () => {
    const missing = run({
      suites: [check('lint', 'x')],
      launch: async () => plain(['definitely-not-a-tool-xyz']),
    });
    const r1 = await missing.result;
    expect(missing.onRetry).not.toHaveBeenCalled();
    expect(r1.evidence[0]?.summary).toMatch(/^missing tool/);
    const throws = run({
      suites: [check('lint', 'x')],
      launch: async () => {
        throw new Error('no sandbox here');
      },
    });
    const r2 = await throws.result;
    expect(throws.onRetry).not.toHaveBeenCalled();
    expect(r2.evidence[0]).toMatchObject({ status: 'error', summary: 'no sandbox here' });
  });

  it("the first run's process group is gone before the retry starts", async () => {
    const dir = tmp('aom-tr-g-');
    const pidfile = join(dir, 'pid');
    const m = join(dir, 'marker');
    // first run: a grandchild that ignores SIGTERM and closes its pipes; retry: passes only if it is gone
    const script = `if [ -f ${m} ]; then ! kill -0 "$(cat ${pidfile})" 2>/dev/null; exit $?; fi; touch ${m}; (trap "" TERM; exec sleep 30) >/dev/null 2>&1 & echo $! > ${pidfile}; sleep 30`;
    const { result, onRetry } = run({ suites: [check('typecheck', script)] });
    const r = await result;
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(r.evidence[0]?.status).toBe('passed');
  });

  it('without the option (conflict pre-move, other paths) a timeout is not retried', async () => {
    const dir = tmp('aom-tr-n-');
    const count = join(dir, 'count');
    const { result } = run({ suites: [check('typecheck', `echo x >> ${count}; sleep 30`)] }, false);
    const r = await result;
    expect(readFileSync(count, 'utf8').trim().split('\n')).toHaveLength(1);
    expect(r.evidence[0]).toMatchObject({ status: 'timeout', summary: 'timed out after 5 minutes' });
    expect(r.evidence[0]?.timeoutRetry).toBeUndefined();
    expect(r.refusal).not.toContain('Longest run');
  });

  it('a run cut by the handoff budget is not retried', async () => {
    // own limit 10 minutes (2 s) but only 1.5 s of budget
    const { result, onRetry } = run({ suites: [check('typecheck', 'sleep 30', 10)], budgetMs: 1500 });
    const r = await result;
    expect(onRetry).not.toHaveBeenCalled();
    expect(r.evidence[0]?.summary).toMatch(/budget ran out/);
  });

  it('no retry when the retries of this handoff have no allowance left', async () => {
    const { result, onRetry } = run({ suites: [check('typecheck', 'sleep 30')] }, 500);
    const r = await result;
    expect(onRetry).not.toHaveBeenCalled();
    expect(r.evidence[0]?.status).toBe('timeout');
    expect(r.evidence[0]?.summary).toContain(
      'not retried: the timeout retries of this handoff already added',
    );
    expect(r.evidence[0]?.timeoutRetry).toMatchObject({ firstLimitMin: 5 });
    expect(r.evidence[0]?.timeoutRetry?.retryLimitMin).toBeUndefined();
    expect(r.refusal).toContain('Longest run (minutes)');
  });
});

describe('reapGroup', () => {
  it('kills a process group and waits until it is gone', async () => {
    const child = spawn('sh', ['-c', 'trap "" TERM; sleep 30'], { detached: true, stdio: 'ignore' });
    const pid = child.pid as number;
    expect(await reapGroup(pid)).toBe(true);
    expect(() => process.kill(-pid, 0)).toThrow();
  });

  it('is true for a group that is already gone or no pid', async () => {
    expect(await reapGroup(undefined)).toBe(true);
    expect(await reapGroup(2 ** 22 - 3)).toBe(true);
  });
});
