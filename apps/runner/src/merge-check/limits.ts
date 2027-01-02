import * as fs from 'node:fs';
import { cpus, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import type { MergeCheckConfig } from '../config.ts';

/**
 * Limits of the merge-check service. The totals live in the root-owned systemd unit (`CPUQuota`, `MemoryMax`), which the
 * runner user cannot raise; each job runs in a delegated cgroup below it with its own `cpu.max`, `memory.max`,
 * `memory.swap.max=0` and `pids.max`. By default a job may use all of the service's total (half of the cores, a quarter of
 * the memory, at least 4 GB) at a low weight, so shifts go first. A job over its time limit is killed with `cgroup.kill`
 * and answered `timed_out` with `reasonKind: 'limit'`: the limit was too small, never the card's fault.
 */

export interface MergeCheckTotals {
  /** CPUs (CPUQuota / 100%). */
  cpus: number;
  memoryMb: number;
}

export interface MergeCheckLimits {
  cpus: number;
  memoryMb: number;
  pids: number;
  jobMinutes: number;
  /** Size of the box's /dev/shm. */
  tmpfsMb: number;
  /** Jobs at a time. */
  concurrency: number;
}

export const MERGE_CHECK_DEFAULT_JOB_MINUTES = 120;
export const MERGE_CHECK_MAX_JOB_MINUTES = 24 * 60;
export const MERGE_CHECK_DEFAULT_PIDS = 4096;
export const MERGE_CHECK_DEFAULT_TMPFS_MB = 1024;
export const MERGE_CHECK_MIN_MEMORY_MB = 4096;
export const MERGE_CHECK_CONCURRENCY_MAX = 2;

/** The unit's default totals: half of the cores (at least one) and a quarter of the memory (at least 4 GB). */
export function defaultTotals(cores = cpus().length, memBytes = totalmem()): MergeCheckTotals {
  return {
    cpus: Math.max(1, Math.floor(cores / 2)),
    memoryMb: Math.max(MERGE_CHECK_MIN_MEMORY_MB, Math.floor(memBytes / 4 / 1024 / 1024)),
  };
}

const posInt = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : undefined;

/**
 * The per-job limits from the runner config `mergeCheck` block, clamped to the totals: a value above a total becomes the
 * total, a missing or bad value the default (the total for CPU and memory, 120 minutes for time).
 */
export function resolveLimits(raw: MergeCheckConfig | undefined, totals: MergeCheckTotals): MergeCheckLimits {
  const c: Record<string, unknown> = raw && typeof raw === 'object' ? { ...raw } : {};
  const clamp = (v: number | undefined, def: number, max: number) => Math.min(v ?? def, max);
  return {
    cpus: clamp(posInt(c.cpus), totals.cpus, totals.cpus),
    memoryMb: clamp(posInt(c.memoryMb), totals.memoryMb, totals.memoryMb),
    pids: clamp(posInt(c.pids), MERGE_CHECK_DEFAULT_PIDS, 32_768),
    jobMinutes: clamp(posInt(c.jobMinutes), MERGE_CHECK_DEFAULT_JOB_MINUTES, MERGE_CHECK_MAX_JOB_MINUTES),
    tmpfsMb: clamp(
      posInt(c.tmpfsMb),
      MERGE_CHECK_DEFAULT_TMPFS_MB,
      Math.max(64, Math.floor(totals.memoryMb / 2)),
    ),
    concurrency: clamp(posInt(c.concurrency), 1, MERGE_CHECK_CONCURRENCY_MAX),
  };
}

/** A job's own time: the job may ask for less than the service limit, never more. */
export function jobMinutesFor(limits: MergeCheckLimits, asked: number | undefined): number {
  return asked && asked > 0 ? Math.min(asked, limits.jobMinutes) : limits.jobMinutes;
}

/** `cpu.max` for a number of CPUs at a 100 ms period. */
export const cpuMax = (cpusN: number): string => `${Math.max(1, Math.round(cpusN * 100_000))} 100000`;

/** The file operations the cgroup code needs (tests swap them). */
export interface CgroupFs {
  readFileSync(path: string, enc: 'utf8'): string;
  writeFileSync(path: string, data: string): void;
  mkdirSync(path: string, o?: { recursive?: boolean }): unknown;
  rmdirSync(path: string): void;
  existsSync(path: string): boolean;
}

const realFs: CgroupFs = {
  readFileSync: (p, e) => fs.readFileSync(p, e),
  writeFileSync: (p, d) => fs.writeFileSync(p, d),
  mkdirSync: (p, o) => fs.mkdirSync(p, o),
  rmdirSync: (p) => fs.rmdirSync(p),
  existsSync: (p) => fs.existsSync(p),
};

const CONTROLLERS = ['cpu', 'memory', 'pids'] as const;

/** The cgroup v2 path of this process (`0::/system.slice/x.service`), or null. */
export function ownCgroup(procSelfCgroup: string): string | null {
  const line = procSelfCgroup.split('\n').find((l) => l.startsWith('0::'));
  return line ? line.slice(3).trim() || '/' : null;
}

/**
 * The delegated subtree of the service unit: moves the service process into `<unit>/service` (the kernel refuses
 * controllers on a cgroup that holds processes), enables cpu, memory and pids for the children, and hands out one
 * cgroup per job under `<unit>/jobs/<jobId>`.
 */
export class CgroupTree {
  readonly unitDir: string;
  constructor(
    unitDir: string,
    private readonly f: CgroupFs = realFs,
  ) {
    this.unitDir = resolve(unitDir);
  }

  /** From /proc/self/cgroup under /sys/fs/cgroup. Null where there is no cgroup v2 path. */
  static detect(f: CgroupFs = realFs, mount = '/sys/fs/cgroup'): CgroupTree | null {
    let own: string | null = null;
    try {
      own = ownCgroup(f.readFileSync('/proc/self/cgroup', 'utf8'));
    } catch {
      return null;
    }
    if (!own) return null;
    // already moved into <unit>/service by an earlier setup in this process
    const unit = own.endsWith('/service') ? own.slice(0, -'/service'.length) : own;
    return new CgroupTree(join(mount, unit), f);
  }

  /** Sets the tree up; throws with the reason when the unit is not delegated to this user. */
  setup(pid = process.pid): void {
    const svc = join(this.unitDir, 'service');
    const jobs = join(this.unitDir, 'jobs');
    this.f.mkdirSync(svc, { recursive: true });
    this.f.writeFileSync(join(svc, 'cgroup.procs'), String(pid));
    const enable = CONTROLLERS.map((c) => `+${c}`).join(' ');
    this.f.writeFileSync(join(this.unitDir, 'cgroup.subtree_control'), enable);
    this.f.mkdirSync(jobs, { recursive: true });
    this.f.writeFileSync(join(jobs, 'cgroup.subtree_control'), enable);
  }

  /** The job's cgroup, created with its limits. */
  job(jobId: string, limits: Pick<MergeCheckLimits, 'cpus' | 'memoryMb' | 'pids'>): JobCgroup {
    if (!/^[0-9a-f-]{36}$/i.test(jobId)) throw new Error('bad job id for a cgroup');
    const dir = join(this.unitDir, 'jobs', jobId);
    if (this.f.existsSync(dir)) new JobCgroup(dir, this.f).remove();
    this.f.mkdirSync(dir, { recursive: true });
    const g = new JobCgroup(dir, this.f);
    g.set('cpu.max', cpuMax(limits.cpus));
    g.set('memory.max', String(limits.memoryMb * 1024 * 1024));
    g.set('memory.swap.max', '0');
    g.set('pids.max', String(limits.pids));
    return g;
  }

  /** Kills and removes a job cgroup a stop left behind. */
  removeJob(jobId: string): void {
    if (!/^[0-9a-f-]{36}$/i.test(jobId)) return;
    const dir = join(this.unitDir, 'jobs', jobId);
    if (this.f.existsSync(dir)) new JobCgroup(dir, this.f).remove();
  }
}

export class JobCgroup {
  constructor(
    readonly dir: string,
    private readonly f: CgroupFs = realFs,
  ) {}

  set(file: string, value: string): void {
    this.f.writeFileSync(join(this.dir, file), value);
  }

  /** Kills every process of the job (a daemonised Postgres too). Never throws. */
  kill(): void {
    try {
      this.f.writeFileSync(join(this.dir, 'cgroup.kill'), '1');
    } catch {
      // already gone
    }
  }

  /** True when the job's memory limit killed a process (`memory.events` oom_kill > 0). */
  oomKilled(): boolean {
    try {
      const m = /^oom_kill (\d+)$/m.exec(this.f.readFileSync(join(this.dir, 'memory.events'), 'utf8'));
      return !!m && Number(m[1]) > 0;
    } catch {
      return false;
    }
  }

  /** Kill, then remove the folder (retried briefly while the kernel reaps). Never throws. */
  remove(): void {
    this.kill();
    for (let i = 0; i < 50; i++) {
      try {
        this.f.rmdirSync(this.dir);
        return;
      } catch {
        const until = Date.now() + 20;
        while (Date.now() < until) {
          // the kernel needs a moment to reap the killed processes
        }
      }
    }
  }

  /**
   * The argv that puts the process into this cgroup before it execs `argv` (so bwrap and everything below it is
   * counted and killed with the job).
   */
  wrap(argv: readonly string[]): string[] {
    return ['/bin/sh', '-c', 'echo $$ > "$0/cgroup.procs" && exec "$@"', this.dir, ...argv];
  }
}
