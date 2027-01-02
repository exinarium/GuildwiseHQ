import { describe, expect, it } from 'vitest';
import {
  type LoadSource,
  machineLoadOf,
  OTHER_LABEL,
  type ProcCpu,
  parseProcStat,
  parsePsE,
  parseTotalTicks,
  RUNNER_CHECKS_LABEL,
  realLoadSource,
  sharesFromSamples,
  takeSnapshot,
  waitForLoadDrop,
} from '../src/checks/machine-load.ts';

/** GWP-744: the machine load at a handoff check timeout (fake load source and process table). */

const S1 = '11111111-1111-4111-8111-111111111111';
const S2 = '22222222-2222-4222-8222-222222222222';
const labelOf = (id: string) =>
  id === S1
    ? { label: 'GWP-739 tester', cardRef: 'GWP-739', role: 'tester' }
    : id === S2
      ? { label: 'GWP-734 builder', cardRef: 'GWP-734', role: 'builder' }
      : { label: `session ${id.slice(0, 8)}` };
const base = { runnerPid: 10, factor: 1.5, labelOf, at: '2026-12-26T08:00:00.000Z' };

describe('machineLoadOf', () => {
  it('groups processes under their shift head by ppid, the runner descendants and the rest as other', () => {
    const procs: ProcCpu[] = [
      { pid: 1, ppid: 0, share: 0.01 },
      { pid: 10, ppid: 1, share: 0.01 },
      { pid: 11, ppid: 10, share: 0.02 }, // a handoff check of the runner
      { pid: 20, ppid: 10, share: 0.0, shiftId: S1 }, // the tester session head
      { pid: 21, ppid: 20, share: 0.4 },
      { pid: 22, ppid: 21, share: 0.45 },
      { pid: 30, ppid: 10, share: 0.0, shiftId: S2 },
      { pid: 31, ppid: 30, share: 0.04 },
      { pid: 40, ppid: 1, share: 0.03 },
    ];
    const m = machineLoadOf({ ...base, avg: [112, 98, 60], cores: 16, procs });
    expect(m.threshold).toBe(24);
    expect(m.overloaded).toBe(true);
    expect(m.busiest.map((b) => b.label)).toEqual([
      'GWP-739 tester',
      'GWP-734 builder',
      RUNNER_CHECKS_LABEL,
      OTHER_LABEL,
    ]);
    expect(m.busiest[0]).toMatchObject({ cardRef: 'GWP-739', role: 'tester', cpuPct: 85, procs: 3 });
    expect(m.busiest[2]).toMatchObject({ cpuPct: 3, procs: 2 });
    expect(m.busiest[3]).toMatchObject({ cpuPct: 4, procs: 2 });
  });

  it('a nearer shift head wins for its own subtree', () => {
    const procs: ProcCpu[] = [
      { pid: 20, ppid: 1, share: 0.1, shiftId: S1 },
      { pid: 21, ppid: 20, share: 0.1, shiftId: S2 },
      { pid: 22, ppid: 21, share: 0.5 },
    ];
    const m = machineLoadOf({ ...base, avg: [1, 1, 1], cores: 4, procs });
    expect(m.busiest[0]).toMatchObject({ label: 'GWP-734 builder', cpuPct: 60, procs: 2 });
    expect(m.busiest[1]).toMatchObject({ label: 'GWP-739 tester', cpuPct: 10 });
  });

  it('keeps the top 5 and folds the rest into other', () => {
    const procs: ProcCpu[] = Array.from({ length: 7 }, (_, k) => ({
      pid: 100 + k,
      ppid: 1,
      share: (7 - k) / 100,
      shiftId: `${k}0000000-0000-4000-8000-000000000000`,
    }));
    const m = machineLoadOf({ ...base, avg: [1, 1, 1], cores: 4, procs });
    expect(m.busiest).toHaveLength(6);
    expect(m.busiest[5]).toMatchObject({ label: OTHER_LABEL, cpuPct: 3, procs: 2 });
    expect(m.busiest[0]?.label).toBe('session 00000000');
  });

  it('classifies on max(load1, load5) against factor x cores', () => {
    expect(machineLoadOf({ ...base, avg: [10, 30, 5], cores: 16, procs: null }).overloaded).toBe(true);
    expect(machineLoadOf({ ...base, avg: [24, 20, 5], cores: 16, procs: null }).overloaded).toBe(false);
    expect(machineLoadOf({ ...base, avg: [9, 8, 5], cores: 16, procs: null, factor: 0.5 }).overloaded).toBe(
      true,
    );
    expect(machineLoadOf({ ...base, avg: [9, 8, 5], cores: 16, procs: null }).busiest).toEqual([]);
  });
});

describe('Linux /proc parsers', () => {
  it('reads ppid and utime+stime after the last parenthesis, also with spaces and parentheses in comm', () => {
    const stat = '1234 (my (odd) proc) R 77 1234 1234 0 -1 4194304 100 0 0 0 250 50 0 0 20 0 1 0 100 0 0';
    expect(parseProcStat(stat)).toEqual({ ppid: 77, ticks: 300 });
    expect(parseProcStat('garbage')).toBeNull();
  });

  it('sums the first cpu line of /proc/stat', () => {
    expect(parseTotalTicks('cpu  10 0 20 70 0 0 0 0 0 0\ncpu0 5 0 10 35\n')).toBe(100);
    expect(parseTotalTicks('intr 1 2\n')).toBeNull();
  });

  it('shares are the process tick delta over the total delta; a new process counts all its time, a gone one is dropped', () => {
    const before = {
      total: 1000,
      procs: new Map([
        [1, { ppid: 0, ticks: 100 }],
        [2, { ppid: 1, ticks: 50 }],
      ]),
    };
    const after = {
      total: 2600,
      procs: new Map([
        [1, { ppid: 0, ticks: 900 }],
        [3, { ppid: 1, ticks: 160 }],
      ]),
    };
    expect(sharesFromSamples(before, after)).toEqual([
      { pid: 1, ppid: 0, share: 0.5 },
      { pid: 3, ppid: 1, share: 0.1 },
    ]);
  });
});

describe('macOS ps -E parser (recorded output)', () => {
  it('reads pid, ppid, %cpu and the shift id from the environment text', () => {
    const out = [
      '    1     0   0.3 /sbin/launchd',
      `  501     1  95.0 node /usr/local/bin/claude TERM=xterm AOM_SHIFT_ID=${S1} HOME=/Users/r`,
      '  502   501 160,5 node worker.js',
      'not a line',
    ].join('\n');
    const procs = parsePsE(out, 4);
    expect(procs).toHaveLength(3);
    expect(procs[1]).toMatchObject({ pid: 501, ppid: 1, shiftId: S1 });
    expect(procs[1]?.share).toBeCloseTo(0.2375);
    expect(procs[2]?.share).toBeCloseTo(0.40125);
    expect(procs[2]?.shiftId).toBeUndefined();
  });
});

describe('takeSnapshot', () => {
  const src = (o: Partial<LoadSource>): LoadSource => ({
    loadavg: () => [40, 30, 20],
    cores: () => 16,
    procs: async () => [{ pid: 50, ppid: 1, share: 0.8, shiftId: S1 }],
    runnerPid: 10,
    ...o,
  });

  it('takes the load, the cores and the busiest shifts', async () => {
    const m = await takeSnapshot(src({}), {
      factor: 1.5,
      labelOf,
      now: () => new Date('2026-12-26T08:00:00Z'),
    });
    expect(m).toMatchObject({
      load1: 40,
      cores: 16,
      threshold: 24,
      overloaded: true,
      at: '2026-12-26T08:00:00.000Z',
    });
    expect(m?.busiest[0]).toMatchObject({ label: 'GWP-739 tester', cpuPct: 80 });
  });

  it('never throws: a failing or hanging process table still gives the load, a failing loadavg gives nothing', async () => {
    const failing = await takeSnapshot(src({ procs: () => Promise.reject(new Error('x')) }), {
      factor: 1.5,
      labelOf,
    });
    expect(failing?.busiest).toEqual([]);
    const hanging = await takeSnapshot(src({ procs: () => new Promise(() => {}) }), {
      factor: 1.5,
      labelOf,
      capMs: 20,
    });
    expect(hanging?.load1).toBe(40);
    const broken = await takeSnapshot(
      src({
        loadavg: () => {
          throw new Error('no');
        },
      }),
      { factor: 1.5, labelOf },
    );
    expect(broken).toBeUndefined();
  });

  it('no load average and no process table (Windows): no snapshot', async () => {
    expect(
      await takeSnapshot(src({ loadavg: () => [0, 0, 0], procs: async () => null }), {
        factor: 1.5,
        labelOf,
      }),
    ).toBe(undefined);
  });

  it('the real source reads this machine without root', async () => {
    const real = realLoadSource();
    expect(real.cores()).toBeGreaterThan(0);
    expect(real.loadavg()).toHaveLength(3);
    const other = await realLoadSource('aix').procs();
    expect(other).toBeNull();
  });
});

describe('waitForLoadDrop', () => {
  const clock = () => {
    let t = 0;
    return {
      now: () => t,
      sleep: async (ms: number) => {
        t += ms;
      },
    };
  };

  it('polls load1 until it is below the threshold', async () => {
    const loads = [100, 80, 50, 20];
    let k = 0;
    const c = clock();
    const r = await waitForLoadDrop(
      { loadavg: () => [loads[Math.min(k++, 3)] as number, 0, 0] },
      24,
      300_000,
      {
        pollMs: 15_000,
        ...c,
      },
    );
    expect(r).toEqual({ waitedMs: 45_000, dropped: true });
  });

  it('stops at the maximum wait while the load stays high', async () => {
    const r = await waitForLoadDrop({ loadavg: () => [100, 100, 100] }, 24, 40_000, {
      pollMs: 15_000,
      ...clock(),
    });
    expect(r).toEqual({ waitedMs: 40_000, dropped: false });
  });

  it('stops when the shift stops', async () => {
    const ac = new AbortController();
    const c = clock();
    const r = await waitForLoadDrop({ loadavg: () => [100, 100, 100] }, 24, 300_000, {
      pollMs: 15_000,
      now: c.now,
      sleep: async (ms) => {
        await c.sleep(ms);
        ac.abort();
      },
      signal: ac.signal,
    });
    expect(r).toEqual({ waitedMs: 15_000, dropped: false });
  });

  it('the default sleep wakes at once on the stop signal', async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 20);
    const t0 = Date.now();
    const r = await waitForLoadDrop({ loadavg: () => [100, 100, 100] }, 24, 60_000, { signal: ac.signal });
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(r.dropped).toBe(false);
  });
});
