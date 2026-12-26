import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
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
  for (const p of o.changedPaths ?? []) {
    mkdirSync(dirname(join(worktree, p)), { recursive: true });
    writeFileSync(join(worktree, p), 'x\n');
  }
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

describe('unit runs in parallel share the timeout retry allowance', () => {
  const TIMES_OUT = `printf ' ✓ test/a.test.ts (2 tests) 5ms\\n'; sleep 30`;
  const PASSES = `printf ' ✓ test/a.test.ts (2 tests) 5ms\\n'; exit 0`;
  /**
   * One unit per package folder (`p-<name>`, one changed file each), so each is its own run, all at once. Retry
   * launches wait a moment, so every run that timed out decides on its retry before any retry has started; a retry of
   * a run whose command holds `throwFor` cannot start.
   */
  const parallel = (
    specs: { name: string; script: string; limitMin?: number }[],
    allowanceMs: number,
    throwFor?: string,
  ) => {
    const launches: string[] = [];
    const out = run(
      {
        suites: [],
        units: specs.map((u) =>
          IntegrationSuiteSchema.parse({
            name: u.name,
            repoId: REPO,
            kind: 'unit',
            cwd: `p-${u.name}`,
            cmd: ['sh', '-c', 'exit 0'],
            handoffCmd: ['sh', '-c', `${u.script} #`, '{files}'],
            handoffTimeoutMin: u.limitMin ?? 5,
          }),
        ),
        changedPaths: specs.map((u) => `p-${u.name}/a.ts`),
        concurrency: specs.length,
        launch: async (argv, key) => {
          launches.push(key);
          if (/r-/.test(key)) {
            if (throwFor && argv.join(' ').includes(throwFor)) throw new Error('no sandbox here');
            await new Promise((r) => setTimeout(r, 400));
          }
          return plain(argv);
        },
      },
      allowanceMs,
    );
    return { ...out, launches };
  };

  it('three units that time out together get retries only within the allowance; the one left out says "not retried"', async () => {
    // limit 5 minutes = 1 s, retry 10 minutes = 2 s; the allowance holds one full retry and one of 5 minutes
    const { result, onRetry, launches } = parallel(
      ['u1', 'u2', 'u3'].map((name) => ({ name, script: TIMES_OUT })),
      3000,
    );
    const r = await result;
    expect(launches.filter((k) => !/r-/.test(k))).toHaveLength(3);
    const granted = onRetry.mock.calls.map((c) => c[0].retryMs);
    expect(granted.sort((a, b) => b - a)).toEqual([2000, 1000]);
    expect(granted.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(3000);
    // no retry started without a share: one retry launch per granted share
    expect(launches.filter((k) => /r-/.test(k))).toHaveLength(onRetry.mock.calls.length);

    const retried = new Set(onRetry.mock.calls.map((c) => c[0].name));
    const units = r.evidence.filter((e) => e.kind === 'unit');
    expect(units).toHaveLength(3);
    const left = units.filter((e) => !retried.has(e.name));
    expect(left).toHaveLength(1);
    const denied = left[0];
    expect(denied?.status).toBe('timeout');
    expect(denied?.timeoutRetry).toMatchObject({ firstLimitMin: 5 });
    expect(denied?.timeoutRetry?.retryLimitMin).toBeUndefined();
    expect(denied?.summary).toContain('not retried: the timeout retries of this handoff already added');
    expect(denied?.summary).not.toContain('retried with');
    for (const e of units.filter((x) => retried.has(x.name))) {
      expect(e.timeoutRetry?.retryLimitMin).toBeGreaterThanOrEqual(5);
      expect(e.summary).toContain('retried with');
    }
    // the handoff text mentions a retry only where one ran
    expect(r.summary).toContain(`unit tests "${denied?.name}" timed out (no failures), not retried`);
    expect(r.summary.match(/not retried/g)).toHaveLength(1);
    for (const n of retried) expect(r.summary).toContain(`unit tests "${n}" not finished (no failures)`);
    expect(r.summary).toContain('Timeout retries added up to 1 min');
  });

  it('a single unit that times out among parallel runs still gets its one retry', async () => {
    const { result, onRetry, launches } = parallel(
      [
        { name: 'u1', script: TIMES_OUT },
        { name: 'u2', script: PASSES },
        { name: 'u3', script: PASSES },
      ],
      3000,
    );
    const r = await result;
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onRetry.mock.calls[0]?.[0]).toMatchObject({ name: 'u1', retryLimitMin: 10, retryMs: 2000 });
    expect(launches.filter((k) => /r-/.test(k))).toHaveLength(1);
    expect(r.evidence.find((e) => e.name === 'u1')?.timeoutRetry).toMatchObject({
      firstLimitMin: 5,
      retryLimitMin: 10,
    });
    expect(r.summary).not.toContain('not retried');
  });

  it('a retry that cannot start gives its share back to the runs after it', async () => {
    // u1 times out first (1 s) and claims the whole allowance, but its retry cannot start; u2 times out later (1.6 s)
    const { result, onRetry } = parallel(
      [
        { name: 'u1', script: `: FIRST; ${TIMES_OUT}` },
        { name: 'u2', script: TIMES_OUT, limitMin: 8 },
      ],
      2000,
      'FIRST',
    );
    const r = await result;
    expect(r.evidence.find((e) => e.name === 'u1')).toMatchObject({ status: 'error' });
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onRetry.mock.calls[0]?.[0]).toMatchObject({ name: 'u2', retryMs: 2000 });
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
