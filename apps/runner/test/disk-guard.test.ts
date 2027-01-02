import type { DiskBreakdown, DiskStatusPayload } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import type { DockerCli } from '../src/checks/post-merge-images.ts';
import {
  DEFAULT_DISK_STOP_BYTES,
  DEFAULT_DISK_WARN_BYTES,
  type DiskExec,
  diskProblem,
  measureDiskUsage,
  nextDiskLevel,
  parseDockerSize,
  readFreeBytes,
  validateDiskLimits,
} from '../src/health/disk.ts';
import { DiskGuard, type ResolvedDiskLimits } from '../src/health/disk-guard.ts';

const GB = 1024 ** 3;
const limits: ResolvedDiskLimits = { warnBytes: 15 * GB, stopBytes: 5 * GB, source: 'default' };

function harness(opts: { measure?: () => Promise<DiskBreakdown>; limits?: () => ResolvedDiskLimits } = {}) {
  let free: number | Error = 100 * GB;
  let now = 1_000_000;
  const sent: DiskStatusPayload[] = [];
  const warns: string[] = [];
  let measured = 0;
  const guard = new DiskGuard({
    root: '/data',
    limits: opts.limits ?? (() => limits),
    read: async () => {
      if (free instanceof Error) throw free;
      return { free, total: 200 * GB };
    },
    measure:
      opts.measure ??
      (async () => {
        measured++;
        return {
          state: 'complete',
          items: [
            { category: 'card_folders', bytes: 20 * GB },
            { category: 'caches', bytes: 5 * GB },
          ],
        };
      }),
    now: () => now,
    log: { info() {}, warn: (m: string) => warns.push(m), error() {} },
    onStatus: (s) => sent.push(s),
  });
  return {
    guard,
    sent,
    warns,
    measured: () => measured,
    setFree: (n: number | Error) => {
      free = n;
    },
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe('nextDiskLevel', () => {
  it('goes down at each limit and back up only above the limit plus its margin', () => {
    expect(nextDiskLevel('ok', 20 * GB, limits)).toBe('ok');
    expect(nextDiskLevel('ok', 14.9 * GB, limits)).toBe('warning');
    expect(nextDiskLevel('ok', 4.9 * GB, limits)).toBe('stop');
    // stop: resume only above 6 GB
    expect(nextDiskLevel('stop', 5.5 * GB, limits)).toBe('stop');
    expect(nextDiskLevel('stop', 6.1 * GB, limits)).toBe('warning');
    // warning: clears only above 17 GB
    expect(nextDiskLevel('warning', 16 * GB, limits)).toBe('warning');
    expect(nextDiskLevel('warning', 17.1 * GB, limits)).toBe('ok');
    expect(nextDiskLevel('stop', 30 * GB, limits)).toBe('ok');
  });

  it('does not flap when the free space oscillates around a limit', () => {
    let level = nextDiskLevel('ok', 4.9 * GB, limits);
    const seen = new Set<string>();
    for (const f of [5.1, 4.95, 5.4, 5.9, 5.05]) {
      level = nextDiskLevel(level, f * GB, limits);
      seen.add(level);
    }
    expect([...seen]).toEqual(['stop']);
    level = nextDiskLevel('ok', 14.9 * GB, limits);
    for (const f of [15.1, 14.95, 16.5, 16.9]) {
      level = nextDiskLevel(level, f * GB, limits);
      expect(level).toBe('warning');
    }
  });
});

describe('validateDiskLimits', () => {
  it('accepts the defaults and rejects stop at or above warn, negative and non-numeric values', () => {
    expect(validateDiskLimits(DEFAULT_DISK_WARN_BYTES, DEFAULT_DISK_STOP_BYTES)).toBeNull();
    expect(DEFAULT_DISK_WARN_BYTES).toBe(15 * GB);
    expect(DEFAULT_DISK_STOP_BYTES).toBe(5 * GB);
    expect(validateDiskLimits(10 * GB, 10 * GB)).toMatch(/must be lower than the warning limit/);
    expect(validateDiskLimits(10 * GB, 20 * GB)).toMatch(
      /stop limit \(20 GB\) must be lower than the warning limit \(10 GB\)/,
    );
    expect(validateDiskLimits(-1 * GB, 5 * GB)).toMatch(/at least 1 GB/);
    expect(validateDiskLimits(Number.NaN, 5 * GB)).toMatch(/numbers/);
  });
});

describe('readFreeBytes', () => {
  it('reads free and total space', async () => {
    const r = await readFreeBytes('/x', { statfs: async () => ({ bavail: 10n, bsize: 4096, blocks: 100 }) });
    expect(r).toEqual({ free: 40960, total: 409600 });
  });

  it('times out on a hung filesystem', async () => {
    await expect(
      readFreeBytes('/x', { timeoutMs: 10, statfs: () => new Promise(() => undefined) }),
    ).rejects.toThrow(/timed out/);
  });
});

describe('DiskGuard', () => {
  it('above both limits: no hold, no breakdown, level ok', async () => {
    const h = harness();
    await h.guard.tick();
    expect(await h.guard.startHold()).toBeNull();
    expect(h.measured()).toBe(0);
    expect(h.sent.at(-1)).toMatchObject({ level: 'ok', hold: false, freeBytes: 100 * GB });
  });

  it('below the warning limit only: reported once with the breakdown, starts are not held', async () => {
    const h = harness();
    h.setFree(10 * GB);
    await h.guard.tick();
    await h.guard.idle();
    expect(await h.guard.startHold()).toBeNull();
    await h.guard.tick();
    await h.guard.tick();
    const warnings = h.sent.filter((s) => s.level === 'warning');
    // the level change (breakdown pending) and the finished breakdown; repeated readings send nothing new
    expect(warnings.map((s) => s.breakdown?.state)).toEqual(['pending', 'complete']);
    expect(warnings.at(-1)?.breakdown?.items[0]).toEqual({ category: 'card_folders', bytes: 20 * GB });
    expect(h.measured()).toBe(1);
  });

  it('below the stop limit: a new start is held with the low-disk reason, and resumes by itself above stop + margin', async () => {
    const h = harness();
    h.setFree(3.5 * GB);
    const hold = await h.guard.startHold();
    expect(hold).toMatch(/^disk_low: \/data has 3\.5 GB free, under the stop limit of 5 GB/);
    expect(hold).toMatch(/once 6 GB is free/);
    expect(h.sent.at(-1)).toMatchObject({ level: 'stop', hold: true, resumeBytes: 6 * GB });
    h.setFree(5.5 * GB);
    expect(await h.guard.startHold()).not.toBeNull(); // inside the margin
    h.setFree(6.5 * GB);
    expect(await h.guard.startHold()).toBeNull();
    expect(h.sent.at(-1)).toMatchObject({ level: 'warning', hold: false });
    h.setFree(18 * GB);
    await h.guard.tick();
    expect(h.sent.at(-1)).toMatchObject({ level: 'ok', hold: false });
    expect(h.sent.at(-1)?.breakdown).toBeUndefined();
  });

  it('a failed reading without a recent good one never holds a start, and is logged once', async () => {
    const h = harness();
    h.setFree(new Error('EIO'));
    expect(await h.guard.startHold()).toBeNull();
    expect(await h.guard.startHold()).toBeNull();
    expect(h.warns.filter((w) => w.includes('could not read'))).toHaveLength(1);
    expect(h.sent.at(-1)).toMatchObject({ level: 'unknown', hold: false, readingError: 'EIO' });
  });

  it('a failed reading uses the last good reading while it is recent, then lets shifts start', async () => {
    const h = harness();
    h.setFree(3 * GB);
    expect(await h.guard.startHold()).not.toBeNull();
    h.setFree(new Error('timed out'));
    h.advance(60_000);
    expect(await h.guard.startHold()).not.toBeNull();
    h.advance(5 * 60_000);
    expect(await h.guard.startHold()).toBeNull();
  });

  it('applies changed limits at once', async () => {
    let l = limits;
    const h = harness({ limits: () => l });
    h.setFree(8 * GB);
    await h.guard.tick();
    expect(h.guard.holding()).toBe(false);
    l = { warnBytes: 20 * GB, stopBytes: 10 * GB, source: 'workstation_setting' };
    h.guard.limitsChanged();
    expect(h.guard.holding()).toBe(true);
    expect(h.sent.at(-1)).toMatchObject({
      hold: true,
      stopBytes: 10 * GB,
      limitSource: 'workstation_setting',
    });
  });

  it('a breakdown that throws still leaves the warning with a failed breakdown and a note', async () => {
    const h = harness({
      measure: async () => {
        throw new Error('boom');
      },
    });
    h.setFree(10 * GB);
    await h.guard.tick();
    await h.guard.idle();
    expect(h.sent.at(-1)).toMatchObject({
      level: 'warning',
      breakdown: { state: 'failed', note: 'measuring failed: boom' },
    });
  });

  it('measures the breakdown at most every 30 minutes while low', async () => {
    const h = harness();
    h.setFree(10 * GB);
    await h.guard.tick();
    await h.guard.idle();
    h.advance(10 * 60_000);
    await h.guard.tick();
    expect(h.measured()).toBe(1);
    h.advance(25 * 60_000);
    await h.guard.tick();
    await h.guard.idle();
    expect(h.measured()).toBe(2);
  });
});

describe('measureDiskUsage', () => {
  const du: DiskExec = async () => ({
    stdout: [
      '1048576\t/data/worktrees',
      '524288\t/data/agents',
      '2097152\t/data/cache',
      '1024\t/data/logs',
      '4000000\t/data',
      '3145728\t/tools',
    ].join('\n'),
    exitCode: 1,
    timedOut: false,
  });
  const dockerOk: DockerCli = {
    run: async (argv) =>
      argv[0] === 'system'
        ? {
            output:
              '{"Type":"Images","Size":"2GB"}\n{"Type":"Containers","Size":"500MB"}\n{"Type":"Build Cache","Size":"0B"}',
            capped: false,
            exitCode: 0,
            timedOut: false,
            aborted: false,
          }
        : { output: '/var/lib/docker\n', capped: false, exitCode: 0, timedOut: false, aborted: false },
  };

  it('maps folders to categories, largest first, Docker on the same drive', async () => {
    const r = await measureDiskUsage('/data', {
      exec: du,
      docker: dockerOk,
      toolRoot: '/tools',
      deviceOf: () => 1,
      platform: 'linux',
    });
    expect(r.state).toBe('complete');
    expect(r.items).toEqual([
      { category: 'caches', bytes: (2097152 + 3145728) * 1024 },
      { category: 'docker', bytes: 2_500_000_000 },
      { category: 'card_folders', bytes: 1048576 * 1024 },
      { category: 'agent_folders', bytes: 524288 * 1024 },
      { category: 'other_runner_data', bytes: 1024 * 1024 },
    ]);
  });

  it('marks Docker on another drive', async () => {
    const r = await measureDiskUsage('/data', {
      exec: du,
      docker: dockerOk,
      deviceOf: (p) => (p.startsWith('/var') ? 2 : 1),
      platform: 'linux',
    });
    expect(r.items.find((i) => i.category === 'docker')).toEqual({
      category: 'docker',
      bytes: 2_500_000_000,
      elsewhere: true,
    });
  });

  it('Docker not installed: partial with a note', async () => {
    const r = await measureDiskUsage('/data', {
      exec: du,
      docker: {
        run: async () => ({
          output: '',
          capped: false,
          exitCode: null,
          timedOut: false,
          aborted: false,
          spawnError: 'ENOENT',
        }),
      },
      deviceOf: () => 1,
      platform: 'linux',
    });
    expect(r.state).toBe('partial');
    expect(r.note).toBe('Docker is not installed');
    expect(r.items.some((i) => i.category === 'docker')).toBe(false);
  });

  it('nothing measurable: failed with a note, never throws', async () => {
    const r = await measureDiskUsage('/data', {
      exec: async () => ({ stdout: '', exitCode: null, timedOut: true }),
      docker: {
        run: async () => ({ output: '', capped: false, exitCode: null, timedOut: true, aborted: false }),
      },
      deviceOf: () => {
        throw new Error('nope');
      },
      platform: 'linux',
      timeoutMs: 120_000,
    });
    expect(r.state).toBe('failed');
    expect(r.note).toBe('du timed out after 120 s; Docker did not answer');
  });

  it('parses Docker sizes', () => {
    expect(parseDockerSize('1.5GB')).toBe(1_500_000_000);
    expect(parseDockerSize('0B')).toBe(0);
    expect(parseDockerSize('12kB')).toBe(12_000);
    expect(parseDockerSize('n/a')).toBeNull();
  });
});

describe('existing hard floor', () => {
  it('diskProblem is unchanged by the new limits', () => {
    expect(diskProblem('/data', { free: () => 2 * GB, tmpDir: '/tmp' })).toBeNull();
    expect(diskProblem('/data', { free: () => 0.5 * GB, tmpDir: '/tmp' })).toMatch(/^disk_full:/);
  });
});
