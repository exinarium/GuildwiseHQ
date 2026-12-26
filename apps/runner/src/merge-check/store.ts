import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  type MergeCheckJob,
  MergeCheckJobSchema,
  type MergeCheckJobView,
  type MergeCheckResult,
  MergeCheckResultSchema,
} from '@aom/shared';
import { UUID_RE } from '../checks/left-checkouts.ts';

/**
 * The merge-check service's persisted queue under `<data>/merge-check/jobs/<jobId>/`: `job.json` (written once),
 * `state.json` (`queued`/`running`, attempts) and `result.json` (written once, at the very end; its presence means done).
 * Every write is atomic (tmp file, fsync, rename). Nothing about suites is stored before `result.json`, so a run cut by a
 * stop is never mistaken for a green one: on start a `running` job is queued again with one more attempt and runs from
 * the start; after `MERGE_CHECK_MAX_ATTEMPTS` it ends `not_run` / `interrupted`.
 */

export const MERGE_CHECK_MAX_ATTEMPTS = 3;
export const MERGE_CHECK_KEEP_DAYS = 14;
export const MERGE_CHECK_KEEP_JOBS = 500;

interface Stored {
  job: MergeCheckJob;
  seq: number;
  acceptedAt: number;
  state: 'queued' | 'running' | 'done';
  attempts: number;
  startedAt: number | null;
  result: MergeCheckResult | null;
}

/** tmp + fsync + rename in the same folder. */
export function writeAtomic(file: string, data: string): void {
  const tmp = `${file}.tmp-${process.pid}`;
  const fd = openSync(tmp, 'w', 0o600);
  try {
    writeSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, file);
}

const readJson = (file: string): unknown => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
};

/**
 * The queue order: merge and baseline jobs (class 0) start before an agent's request job (class 1), so a request never
 * jumps the merge queue; inside a class, order of acceptance.
 */
export function queueOrder(
  a: { job: Pick<MergeCheckJob, 'purpose'>; seq: number },
  b: { job: Pick<MergeCheckJob, 'purpose'>; seq: number },
): number {
  const cls = (s: { job: Pick<MergeCheckJob, 'purpose'> }) => (s.job.purpose === 'request' ? 1 : 0);
  return cls(a) - cls(b) || a.seq - b.seq;
}

/** Same job content (the job id repeats a submit). */
const sameJob = (a: MergeCheckJob, b: MergeCheckJob) => JSON.stringify(a) === JSON.stringify(b);

export class JobStore {
  private readonly jobs = new Map<string, Stored>();
  private seq = 0;

  constructor(
    readonly root: string,
    private readonly now: () => number = Date.now,
  ) {}

  dir(jobId: string): string {
    if (!UUID_RE.test(jobId)) throw new Error('bad job id');
    return join(this.root, 'jobs', jobId);
  }

  /**
   * Reads every job folder. Returns the ids of jobs that were `running` when the service stopped (re-queued with
   * attempts + 1) and of those that reached the attempt limit (now done, `interrupted`): the caller cleans their
   * checkout, box folder and cgroup.
   */
  load(): { requeued: string[]; gaveUp: string[] } {
    const requeued: string[] = [];
    const gaveUp: string[] = [];
    let names: string[] = [];
    try {
      names = readdirSync(join(this.root, 'jobs'));
    } catch {
      return { requeued, gaveUp };
    }
    for (const id of names) {
      if (!UUID_RE.test(id)) continue;
      const d = join(this.root, 'jobs', id);
      const j = readJson(join(d, 'job.json')) as
        | { job?: unknown; seq?: unknown; acceptedAt?: unknown }
        | undefined;
      const parsed = MergeCheckJobSchema.safeParse(j?.job);
      if (!parsed.success || parsed.data.jobId !== id) continue;
      const seq = typeof j?.seq === 'number' ? j.seq : 0;
      this.seq = Math.max(this.seq, seq);
      const acceptedAt = typeof j?.acceptedAt === 'number' ? j.acceptedAt : 0;
      const res = MergeCheckResultSchema.safeParse(readJson(join(d, 'result.json')));
      const st = readJson(join(d, 'state.json')) as
        | { state?: unknown; attempts?: unknown; startedAt?: unknown }
        | undefined;
      const attempts = typeof st?.attempts === 'number' ? st.attempts : 0;
      const base = { job: parsed.data, seq, acceptedAt, attempts, startedAt: null };
      if (res.success) {
        this.jobs.set(id, { ...base, state: 'done', result: res.data, startedAt: res.data.startedAt });
        continue;
      }
      // an unreadable result.json is no result: run again
      if (st?.state === 'running' || existsSync(join(d, 'result.json'))) {
        if (attempts >= MERGE_CHECK_MAX_ATTEMPTS) {
          const at = this.now();
          const result: MergeCheckResult = {
            jobId: id,
            status: 'not_run',
            reason: `the service stopped during this job ${attempts} times`,
            reasonKind: 'interrupted',
            tested: null,
            conflict: null,
            suites: [],
            attempts,
            startedAt: typeof st?.startedAt === 'number' ? st.startedAt : at,
            finishedAt: at,
            durationMs: 0,
          };
          this.jobs.set(id, { ...base, state: 'done', result });
          this.writeResult(id, result);
          gaveUp.push(id);
          continue;
        }
        this.jobs.set(id, { ...base, state: 'queued', result: null });
        this.writeState(id, 'queued', attempts, null);
        requeued.push(id);
        continue;
      }
      this.jobs.set(id, { ...base, state: 'queued', result: null });
    }
    return { requeued, gaveUp };
  }

  /** Accepts a job; the same id with the same body returns the stored view, with another body `conflict`. */
  submit(job: MergeCheckJob): { view: MergeCheckJobView } | { conflict: true } {
    const had = this.jobs.get(job.jobId);
    if (had)
      return sameJob(had.job, job) ? { view: this.view(job.jobId) as MergeCheckJobView } : { conflict: true };
    const d = this.dir(job.jobId);
    mkdirSync(d, { recursive: true, mode: 0o700 });
    const seq = ++this.seq;
    const acceptedAt = this.now();
    writeAtomic(join(d, 'job.json'), JSON.stringify({ job, seq, acceptedAt }));
    this.writeState(job.jobId, 'queued', 0, null);
    this.jobs.set(job.jobId, {
      job,
      seq,
      acceptedAt,
      state: 'queued',
      attempts: 0,
      startedAt: null,
      result: null,
    });
    return { view: this.view(job.jobId) as MergeCheckJobView };
  }

  /** Queued jobs in the order they start (`queueOrder`). */
  queued(): MergeCheckJob[] {
    return [...this.jobs.values()]
      .filter((s) => s.state === 'queued')
      .sort(queueOrder)
      .map((s) => s.job);
  }

  running(): MergeCheckJob[] {
    return [...this.jobs.values()].filter((s) => s.state === 'running').map((s) => s.job);
  }

  /** Marks a queued job running (one more attempt); persisted before anything runs. */
  start(jobId: string): number {
    const s = this.need(jobId);
    s.state = 'running';
    s.attempts += 1;
    s.startedAt = this.now();
    this.writeState(jobId, 'running', s.attempts, s.startedAt);
    return s.attempts;
  }

  /** Back to the queue (the service stops during it); the next start counts another attempt. */
  requeue(jobId: string): void {
    const s = this.need(jobId);
    if (s.state === 'done') return;
    s.state = 'queued';
    this.writeState(jobId, 'queued', s.attempts, null);
  }

  /** The end: result.json, written once. */
  finish(jobId: string, result: MergeCheckResult): void {
    const s = this.need(jobId);
    this.writeResult(jobId, result);
    s.state = 'done';
    s.result = result;
  }

  /** Drops a queued job (cancel before it ran) with a `cancelled` result. */
  cancelQueued(jobId: string): boolean {
    const s = this.jobs.get(jobId);
    if (!s || s.state !== 'queued') return false;
    const at = this.now();
    this.finish(jobId, {
      jobId,
      status: 'cancelled',
      reason: 'cancelled before it ran',
      reasonKind: null,
      tested: null,
      conflict: null,
      suites: [],
      attempts: Math.max(1, s.attempts),
      startedAt: at,
      finishedAt: at,
      durationMs: 0,
    });
    return true;
  }

  get(jobId: string): MergeCheckJob | undefined {
    return this.jobs.get(jobId)?.job;
  }

  attempts(jobId: string): number {
    return this.jobs.get(jobId)?.attempts ?? 0;
  }

  view(jobId: string): MergeCheckJobView | undefined {
    const s = this.jobs.get(jobId);
    if (!s) return undefined;
    const position = s.state === 'queued' ? this.queued().findIndex((j) => j.jobId === jobId) : null;
    return {
      jobId,
      state: s.state,
      position,
      acceptedAt: s.acceptedAt,
      startedAt: s.startedAt,
      attempts: s.attempts,
      result: s.result,
    };
  }

  /** Running first, then the queue in order. */
  list(): MergeCheckJobView[] {
    return [...this.running(), ...this.queued()]
      .map((j) => this.view(j.jobId))
      .filter((v): v is MergeCheckJobView => !!v);
  }

  /** Done jobs older than the keep time or beyond the last `keep`: their folders go; returns their ids. */
  prune(keepDays = MERGE_CHECK_KEEP_DAYS, keep = MERGE_CHECK_KEEP_JOBS): string[] {
    return this.pruneJobs(keepDays, keep).map((j) => j.jobId);
  }

  /** As `prune`, returning the pruned jobs (their repository is needed to drop the tested-commit pin). */
  pruneJobs(keepDays = MERGE_CHECK_KEEP_DAYS, keep = MERGE_CHECK_KEEP_JOBS): MergeCheckJob[] {
    const done = [...this.jobs.values()].filter((s) => s.state === 'done').sort((a, b) => b.seq - a.seq);
    const cut = this.now() - keepDays * 86_400_000;
    const gone: MergeCheckJob[] = [];
    done.forEach((s, i) => {
      const at = s.result?.finishedAt ?? s.acceptedAt;
      if (i < keep && at >= cut) return;
      rmSync(this.dir(s.job.jobId), { recursive: true, force: true });
      this.jobs.delete(s.job.jobId);
      gone.push(s.job);
    });
    return gone;
  }

  private need(jobId: string): Stored {
    const s = this.jobs.get(jobId);
    if (!s) throw new Error(`no merge-check job ${jobId}`);
    return s;
  }

  private writeState(jobId: string, state: string, attempts: number, startedAt: number | null): void {
    writeAtomic(join(this.dir(jobId), 'state.json'), JSON.stringify({ state, attempts, startedAt }));
  }

  private writeResult(jobId: string, r: MergeCheckResult): void {
    writeAtomic(join(this.dir(jobId), 'result.json'), JSON.stringify(r));
  }
}
