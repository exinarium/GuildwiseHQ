import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type CheckEvidence, IntegrationSuiteSchema } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { type CheckLaunch, runHandoffChecks } from '../src/checks/run.ts';
import { handoffConcurrency, runScheduled } from '../src/checks/schedule.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

const REPO = '019e3f6a-7b1c-7a2d-8c3e-0123456789a1';
const plain = async (argv: string[]): Promise<CheckLaunch> => ({
  cmd: argv[0] as string,
  args: argv.slice(1),
  env: { PATH: process.env.PATH ?? '' },
});

describe('handoffConcurrency', () => {
  const base = { isolated: true, jobs: 8 };
  it('one on 2 CPUs or fewer, half the CPUs above', () => {
    expect([1, 2, 3].map((cpus) => handoffConcurrency({ ...base, cpus }))).toEqual([1, 1, 1]);
    expect(handoffConcurrency({ ...base, cpus: 4 })).toBe(2);
    expect(handoffConcurrency({ ...base, cpus: 8 })).toBe(4);
  });
  it('one when the checks have no isolation of their own, or there is one run', () => {
    expect(handoffConcurrency({ ...base, cpus: 16, isolated: false })).toBe(1);
    expect(handoffConcurrency({ ...base, cpus: 16, jobs: 1 })).toBe(1);
    expect(handoffConcurrency({ ...base, cpus: 16, jobs: 0 })).toBe(1);
  });
  it('the config override replaces half the CPUs but never beats isolation or the job count', () => {
    expect(handoffConcurrency({ ...base, cpus: 2, override: 3 })).toBe(3);
    expect(handoffConcurrency({ ...base, cpus: 8, override: 1 })).toBe(1);
    expect(handoffConcurrency({ ...base, cpus: 2, override: 3, isolated: false })).toBe(1);
    expect(handoffConcurrency({ ...base, cpus: 64, jobs: 2 })).toBe(2);
    expect(handoffConcurrency({ ...base, cpus: 64, jobs: 100, override: 16 })).toBe(16);
  });
  it('handoffs running their checks at the same time share the limit', () => {
    expect(handoffConcurrency({ ...base, cpus: 8, busy: 2 })).toBe(2);
    expect(handoffConcurrency({ ...base, cpus: 8, busy: 4 })).toBe(1);
    expect(handoffConcurrency({ ...base, cpus: 8, busy: 9 })).toBe(1);
  });
});

describe('runScheduled', () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  it('returns the results by index whatever the finishing order', async () => {
    const r = await runScheduled(
      [30, 1, 10],
      3,
      () => [],
      async (ms, ix) => {
        await sleep(ms);
        return ix;
      },
      () => -1,
    );
    expect(r).toEqual([0, 1, 2]);
  });
  it('never more than the limit at once, started in index order', async () => {
    let now = 0;
    let peak = 0;
    const started: number[] = [];
    await runScheduled(
      [0, 1, 2, 3, 4],
      2,
      () => [],
      async (_j, ix) => {
        started.push(ix);
        peak = Math.max(peak, ++now);
        await sleep(10);
        now--;
      },
      () => undefined,
    );
    expect(peak).toBe(2);
    expect(started).toEqual([0, 1, 2, 3, 4]);
  });
  it('a job waits for a key another running job holds (case-insensitive); a free one passes it', async () => {
    const log: string[] = [];
    const keys = [['PG'], ['pg'], []];
    await runScheduled(
      keys,
      3,
      (k) => k,
      async (_k, ix) => {
        log.push(`s${ix}`);
        await sleep(30);
        log.push(`e${ix}`);
      },
      () => undefined,
    );
    expect(log.indexOf('s1')).toBeGreaterThan(log.indexOf('e0'));
    expect(log.indexOf('s2')).toBeLessThan(log.indexOf('e0'));
  });
  it('a throw becomes a result and never hangs the others', async () => {
    const r = await runScheduled(
      [0, 1, 2],
      2,
      () => ['x'],
      async (_j, ix) => {
        if (ix === 0) throw new Error('boom');
        if (ix === 1) return 'one';
        return 'two';
      },
      (_j, ix, err) => `threw ${ix}: ${(err as Error).message}`,
    );
    expect(r).toEqual(['threw 0: boom', 'one', 'two']);
  });
  it('no jobs resolve at once', async () => {
    expect(
      await runScheduled(
        [],
        4,
        () => [],
        async () => 1,
        () => 0,
      ),
    ).toEqual([]);
  });
});

/** Three unit suites in three folders, each with a changed file. Each run stamps its start and end. */
function setup(names = ['pa', 'pb', 'pc']) {
  const wt = tmp('aom-par-wt-');
  const stamps = join(tmp('aom-par-st-'), 'stamps');
  writeFileSync(stamps, '');
  for (const n of names) {
    mkdirSync(join(wt, n), { recursive: true });
    writeFileSync(join(wt, n, 'x.ts'), 'x\n');
  }
  return { wt, stamps, logDir: join(tmp('aom-par-log-'), 'checks'), changed: names.map((n) => `${n}/x.ts`) };
}
const unit = (name: string, body: string, stamps: string, o: Record<string, unknown> = {}) =>
  IntegrationSuiteSchema.parse({
    name,
    repoId: REPO,
    kind: 'unit',
    cwd: name,
    cmd: ['sh', '-c', 'exit 0'],
    handoffCmd: [
      'sh',
      '-c',
      `echo "s ${name} $(date +%s%N)" >> ${stamps}; ${body}; rc=$?; echo "e ${name} $(date +%s%N)" >> ${stamps}; exit $rc #`,
      '{files}',
    ],
    ...o,
  });
/** The [start, end] of each suite, in milliseconds. */
const spans = (stamps: string) => {
  const m = new Map<string, { s: number; e: number }>();
  for (const line of readFileSync(stamps, 'utf8').trim().split('\n')) {
    const [k, n, t] = line.split(' ') as [string, string, string];
    const cur = m.get(n) ?? { s: 0, e: 0 };
    cur[k as 's' | 'e'] = Number(BigInt(t) / 1_000_000n);
    m.set(n, cur);
  }
  return m;
};
const overlap = (a: { s: number; e: number }, b: { s: number; e: number }) => a.s < b.e && b.s < a.e;
const stripTimes = (e: CheckEvidence[]) => e.map(({ durationMs: _d, ...rest }) => rest);

describe('parallel unit runs', () => {
  it('three independent suites at concurrency 3 take about the slowest, not the sum; each row keeps its duration', async () => {
    const s = setup();
    const units = ['pa', 'pb', 'pc'].map((n) => unit(n, 'sleep 0.8', s.stamps));
    const t0 = Date.now();
    const r = await runHandoffChecks({
      suites: [],
      units,
      worktree: s.wt,
      logDir: s.logDir,
      changedPaths: s.changed,
      headSha: 'abcdef1234567890',
      launch: plain,
      concurrency: 3,
    });
    const wall = Date.now() - t0;
    expect(r.evidence.map((e) => e.name)).toEqual(['pa', 'pb', 'pc']);
    expect(r.evidence.every((e) => e.status === 'passed' && e.durationMs >= 700)).toBe(true);
    expect(wall).toBeLessThan(2000);
    const sp = spans(s.stamps);
    expect(overlap(sp.get('pa') as never, sp.get('pb') as never)).toBe(true);
    expect(overlap(sp.get('pb') as never, sp.get('pc') as never)).toBe(true);
  }, 20_000);

  it('at concurrency 1 (a workstation of 2 CPUs) they run one after another, in order, as before', async () => {
    const s = setup();
    const units = ['pa', 'pb', 'pc'].map((n) => unit(n, 'sleep 0.3', s.stamps));
    const concurrency = handoffConcurrency({ cpus: 2, isolated: true, jobs: units.length });
    expect(concurrency).toBe(1);
    await runHandoffChecks({
      suites: [],
      units,
      worktree: s.wt,
      logDir: s.logDir,
      changedPaths: s.changed,
      headSha: 'abcdef1234567890',
      launch: plain,
      concurrency,
    });
    const sp = spans(s.stamps);
    expect(overlap(sp.get('pa') as never, sp.get('pb') as never)).toBe(false);
    expect(overlap(sp.get('pb') as never, sp.get('pc') as never)).toBe(false);
    expect((sp.get('pb') as { s: number }).s).toBeGreaterThanOrEqual((sp.get('pa') as { e: number }).e);
    expect((sp.get('pc') as { s: number }).s).toBeGreaterThanOrEqual((sp.get('pb') as { e: number }).e);
  }, 20_000);

  it('two suites declaring the same exclusive resource never overlap; an independent one runs next to them', async () => {
    const s = setup();
    const units = [
      unit('pa', 'sleep 0.5', s.stamps, { exclusive: ['pg'] }),
      unit('pb', 'sleep 0.5', s.stamps, { exclusive: ['PG'] }),
      unit('pc', 'sleep 0.5', s.stamps),
    ];
    await runHandoffChecks({
      suites: [],
      units,
      worktree: s.wt,
      logDir: s.logDir,
      changedPaths: s.changed,
      headSha: 'abcdef1234567890',
      launch: plain,
      concurrency: 3,
    });
    const sp = spans(s.stamps);
    const [a, b, c] = ['pa', 'pb', 'pc'].map((n) => sp.get(n) as { s: number; e: number });
    expect(overlap(a as never, b as never)).toBe(false);
    expect(overlap(a as never, c as never) || overlap(b as never, c as never)).toBe(true);
  }, 20_000);

  it('a failing suite refuses with the same text, summary and rows as a sequential run; the others are still reported', async () => {
    const s = setup();
    const run = async (concurrency: number) => {
      const units = [
        unit('pa', 'sleep 0.2', s.stamps),
        unit('pb', 'echo " FAIL  b.test.ts"; echo "Tests  1 failed | 2 passed (3)"; exit 1', s.stamps),
        unit('pc', 'sleep 0.1', s.stamps),
      ];
      return runHandoffChecks({
        suites: [],
        units,
        worktree: s.wt,
        logDir: s.logDir,
        changedPaths: s.changed,
        headSha: 'abcdef1234567890',
        launch: plain,
        concurrency,
      });
    };
    const seq = await run(1);
    const par = await run(3);
    expect(par.evidence.map((e) => [e.name, e.status])).toEqual([
      ['pa', 'passed'],
      ['pb', 'failed'],
      ['pc', 'passed'],
    ]);
    expect(par.blocking.map((e) => e.name)).toEqual(['pb']);
    expect(par.summary).toBe(seq.summary);
    expect(par.refusal.replace(/\/[^\s)]*\.log/g, 'LOG')).toBe(seq.refusal.replace(/\/[^\s)]*\.log/g, 'LOG'));
    expect(stripTimes(par.evidence)).toEqual(stripTimes(seq.evidence));
  }, 30_000);

  it('every run stops at the group deadline under concurrency, with the same budget text', async () => {
    const s = setup(['pa', 'pb']);
    const units = ['pa', 'pb'].map((n) => unit(n, 'sleep 20', s.stamps));
    const t0 = Date.now();
    const r = await runHandoffChecks({
      suites: [],
      units,
      worktree: s.wt,
      logDir: s.logDir,
      changedPaths: s.changed,
      headSha: 'abcdef1234567890',
      launch: plain,
      concurrency: 2,
      totalBudgetMs: 1500,
      handoffBudgetMs: 1500,
    });
    expect(Date.now() - t0).toBeLessThan(6000);
    expect(r.evidence.map((e) => e.status)).toEqual(['timeout', 'timeout']);
    expect(r.evidence.every((e) => e.unfinished)).toBe(true);
  }, 30_000);

  it('one after another, a run that waits out the deadline is not run, as before', async () => {
    const s = setup(['pa', 'pb']);
    const units = ['pa', 'pb'].map((n) => unit(n, 'sleep 20', s.stamps));
    const r = await runHandoffChecks({
      suites: [],
      units,
      worktree: s.wt,
      logDir: s.logDir,
      changedPaths: s.changed,
      headSha: 'abcdef1234567890',
      launch: plain,
      concurrency: 1,
      totalBudgetMs: 1500,
    });
    expect(r.evidence[0]).toMatchObject({ status: 'timeout' });
    expect(r.evidence[1]).toMatchObject({ status: 'timeout', unfinished: 'not_run' });
  }, 30_000);

  it('each run gets its own launch key, so its own tmp dir, HOME and service sockets', async () => {
    const s = setup();
    const keys: string[] = [];
    const units = ['pa', 'pb', 'pc'].map((n) => unit(n, 'true', s.stamps));
    await runHandoffChecks({
      suites: [],
      units,
      worktree: s.wt,
      logDir: s.logDir,
      changedPaths: s.changed,
      headSha: 'abcdef1234567890',
      launch: async (argv, key) => {
        keys.push(key);
        return plain(argv);
      },
      concurrency: 3,
    });
    expect(keys).toHaveLength(3);
    expect(new Set(keys.map((k) => `abcd1234-${k}`.replace(/[^A-Za-z0-9]/g, '-').slice(0, 16))).size).toBe(3);
    expect(keys.every((k) => k.startsWith('u'))).toBe(true);
  }, 20_000);
});
