import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { IntegrationSuiteSchema, type MachineLoad } from '@aom/shared';
import { describe, expect, it, vi } from 'vitest';
import {
  type CheckLaunch,
  type RunChecksInput,
  runHandoffChecks,
  type TimeoutRetryStart,
  type TimeoutRetryWait,
} from '../src/checks/run.ts';
import { cleanupTmp, tmp } from './helpers.ts';

/**
 * GWP-744: a handoff check timeout records the machine load; an overloaded one is "the machine was overloaded" and waits
 * for the load to drop inside the one GWP-454 retry. One minute is 200 ms here, so a 5-minute limit is 1 s.
 */

cleanupTmp();

const MINUTE = 200;
const REPO = '019e3f6a-7b1c-7a2d-8c3e-0123456789a1';
const check = (name: string, script: string, timeoutMin = 5) =>
  IntegrationSuiteSchema.parse({ name, repoId: REPO, kind: 'check', cmd: ['sh', '-c', script], timeoutMin });
const unit = (name: string, script: string) =>
  IntegrationSuiteSchema.parse({
    name,
    repoId: REPO,
    kind: 'unit',
    cwd: `p-${name}`,
    cmd: ['sh', '-c', 'exit 0'],
    handoffCmd: ['sh', '-c', `${script} #`, '{files}'],
    handoffTimeoutMin: 5,
  });
const plain = async (argv: string[]): Promise<CheckLaunch> => ({
  cmd: argv[0] as string,
  args: argv.slice(1),
  env: { PATH: process.env.PATH ?? '' },
});

const snap = (load1: number, over: boolean): MachineLoad => ({
  at: '2026-12-26T08:00:00.000Z',
  load1,
  load5: load1,
  load15: load1,
  cores: 16,
  threshold: 24,
  overloaded: over,
  busiest: [
    { label: 'GWP-739 tester', cardRef: 'GWP-739', role: 'tester', cpuPct: 85, procs: 112 },
    { label: 'other', cpuPct: 3, procs: 40 },
  ],
});

/** A fake load: each snapshot takes the next entry (the last one repeats); the wait reports `waited`. */
const fakeLoad = (
  snaps: MachineLoad[],
  waited = { waitedMs: 3 * MINUTE, dropped: true },
  maxWaitMs = 5 * MINUTE,
) => {
  let k = 0;
  const snapshot = vi.fn(async () => snaps[Math.min(k++, snaps.length - 1)]);
  const waitForDrop = vi.fn(async (_t: number, maxMs: number) => ({
    ...waited,
    waitedMs: Math.min(waited.waitedMs, maxMs),
  }));
  return { snapshot, waitForDrop, maxWaitMs };
};

const run = (o: Partial<RunChecksInput> & { suites: RunChecksInput['suites'] }, allowanceMs = 60_000) => {
  const worktree = tmp('aom-ol-wt-');
  for (const d of ['src', 'p-u1', 'p-u2']) {
    mkdirSync(join(worktree, d), { recursive: true });
    writeFileSync(join(worktree, d, 'a.ts'), 'x\n');
  }
  const onRetry = vi.fn<(r: TimeoutRetryStart) => void>();
  const onWait = vi.fn<(w: TimeoutRetryWait) => void>();
  const launches: string[] = [];
  const result = runHandoffChecks({
    worktree,
    logDir: join(tmp('aom-ol-log-'), 'checks'),
    changedPaths: ['src/a.ts'],
    headSha: 'abcdef1234567890',
    launch: async (argv, key) => {
      launches.push(key);
      return plain(argv);
    },
    minuteMs: MINUTE,
    totalBudgetMs: 60_000,
    handoffBudgetMs: 60_000,
    timeoutRetry: { allowanceMs, onRetry, onWait },
    ...o,
  });
  return { result, onRetry, onWait, launches };
};

describe('handoff check timeouts and the machine load (GWP-744)', () => {
  it('a timeout below the threshold keeps the text, attaches the snapshot and retries at once', async () => {
    const load = fakeLoad([snap(9, false)]);
    const { result, onRetry, onWait, launches } = run({ suites: [check('typecheck', 'sleep 30')], load });
    const r = await result;
    expect(onWait).not.toHaveBeenCalled();
    expect(load.waitForDrop).not.toHaveBeenCalled();
    expect(onRetry.mock.calls[0]?.[0]).toMatchObject({ retryMs: 10 * MINUTE, waitedMs: 0 });
    expect(launches).toHaveLength(2);
    const ev = r.evidence[0];
    expect(ev?.status).toBe('timeout');
    expect(ev?.summary).toBe('timed out after 5 minutes, retried with 10 minutes, timed out again');
    expect(ev?.load?.first.load1).toBe(9);
    expect(ev?.load?.retry?.load1).toBe(9);
    expect(ev?.load?.waitedMs).toBeUndefined();
    expect(r.refusal).toContain('did not produce a verdict (timed out)');
    expect(r.refusal).toContain(
      'Machine load at the timeout: load 9 on 16 cores (5 min: 9). Busiest shifts: GWP-739 tester (85%, 112 processes), other (3%, 40 processes).',
    );
    expect(r.refusal).toContain('ask with `aom question --topic environment`');
  });

  it('an overloaded timeout waits for the load to drop, then runs once more and passes', async () => {
    const dir = tmp('aom-ol-m-');
    const m = join(dir, 'marker');
    const load = fakeLoad([snap(112, true)]);
    const { result, onRetry, onWait, launches } = run({
      suites: [check('typecheck', `if [ -f ${m} ]; then exit 0; fi; touch ${m}; sleep 30`)],
      load,
    });
    const r = await result;
    expect(onWait).toHaveBeenCalledTimes(1);
    expect(onWait.mock.calls[0]?.[0]).toMatchObject({ name: 'typecheck', maxWaitMs: 5 * MINUTE });
    expect(load.waitForDrop).toHaveBeenCalledWith(24, 5 * MINUTE, undefined);
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onRetry.mock.calls[0]?.[0]).toMatchObject({ waitedMs: 3 * MINUTE, retryMs: 13 * MINUTE });
    expect(onRetry.mock.calls[0]?.[0].overloaded?.load1).toBe(112);
    expect(launches).toEqual(['c0-abcdef12', 'c0r-abcdef12']);
    const ev = r.evidence[0];
    expect(ev?.status).toBe('passed');
    expect(ev?.load).toMatchObject({ first: { load1: 112 }, waitedMs: 3 * MINUTE });
    expect(ev?.load?.retry).toBeUndefined();
    expect(ev?.summary).toContain(
      'passed on retry; the first run timed out after 5 minutes because the machine was overloaded (load 112 on 16 cores (5 min: 112)), and the retry ran after the load dropped',
    );
    expect(r.refusal).toBe('');
    expect(r.summary).toContain(
      'typecheck passed on retry (the first run timed out at its 5-min limit while the machine was overloaded',
    );
  });

  it('a retry that times out again while overloaded is "the machine was overloaded" with both snapshots and no ask', async () => {
    const count = join(tmp('aom-ol-c-'), 'count');
    const load = fakeLoad([snap(112, true), snap(90, true)]);
    const { result, onRetry } = run({ suites: [check('typecheck', `echo x >> ${count}; sleep 30`)], load });
    const r = await result;
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(readFileSync(count, 'utf8').trim().split('\n')).toHaveLength(2);
    const ev = r.evidence[0];
    expect(ev?.status).toBe('timeout');
    expect(ev?.load?.first.load1).toBe(112);
    expect(ev?.load?.retry?.load1).toBe(90);
    expect(ev?.summary).toMatch(
      /^the machine was overloaded \(load 90 on 16 cores \(5 min: 90\); busiest: GWP-739 tester 85%, other 3%\): timed out after 5 minutes, retried with 10 minutes, timed out again; it waited 1 minute/,
    );
    expect(r.couldNotRun[0]?.reason).toContain('the machine was overloaded');
    expect(r.refusal).toContain('timed out because the machine was overloaded: load 90 on 16 cores');
    expect(r.refusal).toContain(
      'This is an environment problem on this workstation, not a failure in your code or in the check.',
    );
    expect(r.refusal).toContain(
      'It was run once more after waiting 1 minute for the load to drop, and timed out again.',
    );
    expect(r.refusal).toContain('Wait a few minutes and run `aom handoff` again');
    expect(r.refusal).not.toContain('aom question');
    expect(r.summary).toContain('typecheck timed out (the machine was overloaded)');
  });

  it('the last timeout decides: a retry that times out after the load dropped is a normal timeout with both snapshots', async () => {
    const load = fakeLoad([snap(112, true), snap(10, false)]);
    const { result } = run({ suites: [check('typecheck', 'sleep 30')], load });
    const ev = (await result).evidence[0];
    expect(ev?.status).toBe('timeout');
    expect(ev?.summary).toMatch(/^timed out after 5 minutes, retried with 10 minutes, timed out again/);
    expect(ev?.load?.first.overloaded).toBe(true);
    expect(ev?.load?.retry?.overloaded).toBe(false);
  });

  it('the maximum wait passes with the load still high: the retry runs anyway', async () => {
    const load = fakeLoad([snap(112, true)], { waitedMs: 5 * MINUTE, dropped: false });
    const { result, onRetry, launches } = run({ suites: [check('typecheck', 'sleep 30')], load });
    const r = await result;
    expect(launches).toHaveLength(2);
    expect(onRetry.mock.calls[0]?.[0]).toMatchObject({ waitedMs: 5 * MINUTE });
    expect(r.evidence[0]?.load?.waitedMs).toBe(5 * MINUTE);
  });

  it('a check is never retried twice; parallel overloaded timeouts never claim more than the allowance', async () => {
    const load = fakeLoad([snap(112, true)], { waitedMs: 5 * MINUTE, dropped: false });
    // room for one grant (10 min) and its 5-min wait, not for a second grant
    const { result, onRetry, launches } = run(
      {
        suites: [],
        units: [unit('u1', 'sleep 30'), unit('u2', 'sleep 30')],
        changedPaths: ['p-u1/a.ts', 'p-u2/a.ts'],
        concurrency: 2,
        load,
      },
      16 * MINUTE,
    );
    const r = await result;
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(launches.filter((k) => k.includes('r-'))).toHaveLength(1);
    const notRetried = r.evidence.find((e) => !e.timeoutRetry?.retryLimitMin);
    expect(notRetried?.summary).toContain('not retried');
    expect(notRetried?.summary).toMatch(/^the machine was overloaded/);
    for (const e of r.evidence) expect(e.status).toBe('timeout');
  });

  it('a snapshot that fails leaves the verdict and text unchanged, with no load', async () => {
    const load = {
      snapshot: vi.fn(() => Promise.reject(new Error('probe'))),
      waitForDrop: vi.fn(),
      maxWaitMs: 5 * MINUTE,
    };
    const { result } = run({ suites: [check('typecheck', 'sleep 30')], load });
    const ev = (await result).evidence[0];
    expect(ev?.status).toBe('timeout');
    expect(ev?.load).toBeUndefined();
    expect(ev?.summary).toBe('timed out after 5 minutes, retried with 10 minutes, timed out again');
    expect(load.waitForDrop).not.toHaveBeenCalled();
  });

  it('the shift stops during the wait: no retry', async () => {
    const ac = new AbortController();
    const load = {
      snapshot: async () => snap(112, true),
      waitForDrop: vi.fn(async () => {
        ac.abort();
        return { waitedMs: MINUTE, dropped: false };
      }),
      maxWaitMs: 5 * MINUTE,
    };
    const { result, onRetry, launches } = run({
      suites: [check('typecheck', 'sleep 30')],
      load,
      signal: ac.signal,
    });
    const r = await result;
    expect(load.waitForDrop).toHaveBeenCalledTimes(1);
    expect(onRetry).not.toHaveBeenCalled();
    expect(launches).toHaveLength(1);
    expect(r.aborted).toBe(true);
  });

  it('without a timeout retry (the conflict pre-move step) a timeout records the load and is not retried', async () => {
    const load = fakeLoad([snap(112, true)]);
    const { result, launches } = run({
      suites: [check('typecheck', 'sleep 30')],
      load,
      timeoutRetry: undefined,
    });
    const r = await result;
    expect(launches).toHaveLength(1);
    expect(load.waitForDrop).not.toHaveBeenCalled();
    expect(r.evidence[0]?.load?.first.load1).toBe(112);
    expect(r.couldNotRun[0]?.reason).toMatch(/^the machine was overloaded/);
  });

  it('a check that passes reads no load', async () => {
    const load = fakeLoad([snap(112, true)]);
    const { result } = run({ suites: [check('lint', 'exit 0')], load });
    const r = await result;
    expect(load.snapshot).not.toHaveBeenCalled();
    expect(r.evidence[0]?.load).toBeUndefined();
  });
});
