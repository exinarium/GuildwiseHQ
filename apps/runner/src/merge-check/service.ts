import { chmodSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { join, resolve } from 'node:path';
import { type MergeCheckJob, MergeCheckJobSchema, type MergeCheckResult } from '@aom/shared';
import { suiteLogName } from '../checks/suite-run.ts';
import { type Logger, nullLogger } from '../log.ts';
import { type MergeCheckProbes, type ProgramHealth, probesLine } from './probe.ts';
import { JobStore } from './store.ts';

/**
 * `aom-runner merge-check serve`: the merge-check service, a process of its own next to the runner (its own systemd unit,
 * its own limits). It keeps a persisted queue (`store.ts`), runs one job at a time (`job.ts`) and answers on a Unix
 * socket in the runner data dir (`<data>/merge-check/sock/service.sock`, folder 0700, socket 0600), which no agent
 * sandbox can see. After a restart the queue resumes and a job that was running runs again from the start. When the
 * runner's `current` link moves to another version it stops the running job (queued again) and exits 0, so systemd
 * starts the new version. Without job limits (no delegated cgroup) every job is answered `not_run` / `unavailable`.
 */

export const MERGE_CHECK_WATCH_MS = 30_000;
export const MERGE_CHECK_WAIT_MAX_MS = 30_000;

export const mergeCheckDir = (dataDir: string) => join(dataDir, 'merge-check');
export const mergeCheckSocket = (dataDir: string) => join(mergeCheckDir(dataDir), 'sock', 'service.sock');

export interface MergeCheckHealth {
  version: string;
  packageDir: string;
  /** Null when jobs can run; else why not. */
  unavailable: string | null;
  limits: Record<string, number>;
  capabilities: Record<string, unknown>;
  queue: number;
  /** Each approved program: available in the box, or left out with the reason. */
  programs?: ProgramHealth[];
  /** The start-up probes (`probedAt` null while they run). */
  probes?: MergeCheckProbes;
}

export interface MergeCheckServiceDeps {
  dataDir: string;
  logsDir: string;
  version: string;
  /** The package dir this process runs from. */
  packageDir: string;
  /** `<runnerRoot>/current`; absent: no update watch. */
  currentLink?: string;
  /** Runs one job (job.ts with its deps); `signal` stops it. */
  run(job: MergeCheckJob, o: { attempts: number; signal: AbortSignal }): Promise<MergeCheckResult>;
  /** Kills and removes what a cut job left: checkout, box folder, cgroup. */
  cleanupLeft(jobId: string, job: MergeCheckJob): Promise<void>;
  /** Drops what a pruned job keeps in the clone (its `refs/merge-check/<jobId>` pin). */
  pruned?(jobs: MergeCheckJob[]): Promise<void>;
  /** Why jobs cannot run here (no delegated cgroup, not Linux); null: they can. */
  unavailable(): string | null;
  health(): Omit<MergeCheckHealth, 'version' | 'packageDir' | 'unavailable' | 'queue'>;
  /** The start-up probes (programs, versions, bubblewrap, job limits); `health()` shows their latest result. */
  probe?(): Promise<MergeCheckProbes>;
  log?: Logger;
  now?: () => number;
  /** Called when the service decides to exit (update); default process.exit. */
  exit?: (code: number) => void;
}

export class MergeCheckService {
  readonly store: JobStore;
  private readonly log: Logger;
  private server: Server | undefined;
  private current: { jobId: string; ctl: AbortController; why?: 'cancel' | 'stop' } | undefined;
  private working = false;
  private stopped = false;
  private watch: NodeJS.Timeout | undefined;
  private readonly waiters = new Set<() => void>();
  private probing: Promise<void> | undefined;

  constructor(private readonly deps: MergeCheckServiceDeps) {
    this.log = deps.log ?? nullLogger;
    this.store = new JobStore(mergeCheckDir(deps.dataDir), deps.now);
  }

  /** Loads the queue (re-queueing a cut job after cleaning up after it) and starts the worker. */
  async recover(): Promise<void> {
    const { requeued, gaveUp } = this.store.load();
    for (const id of [...requeued, ...gaveUp]) {
      const job = this.store.get(id);
      if (job)
        await this.deps
          .cleanupLeft(id, job)
          .catch((err) => this.log.warn(`merge-check ${id}: cleanup: ${String(err)}`));
    }
    if (requeued.length)
      this.log.info(`merge-check: ${requeued.length} job(s) cut by a stop run again from the start`);
    this.kick();
  }

  /** Accepts a job (idempotent by id). */
  submit(raw: unknown): { status: number; body: unknown } {
    const p = MergeCheckJobSchema.safeParse(raw);
    if (!p.success)
      return { status: 400, body: { error: 'invalid job', issues: p.error.issues.slice(0, 5) } };
    const r = this.store.submit(p.data);
    if ('conflict' in r)
      return { status: 409, body: { error: 'a job with this id and another content exists' } };
    this.kick();
    return { status: 202, body: r.view };
  }

  cancel(jobId: string): boolean {
    if (this.store.cancelQueued(jobId)) {
      this.notify();
      return true;
    }
    if (this.current?.jobId === jobId) {
      this.current.why = 'cancel';
      this.current.ctl.abort();
      return true;
    }
    return false;
  }

  /** Starts the next queued job when idle. */
  kick(): void {
    if (this.working || this.stopped) return;
    const next = this.store.queued()[0];
    if (!next) return;
    this.working = true;
    void this.work(next).finally(() => {
      this.working = false;
      this.kick();
    });
  }

  private async work(job: MergeCheckJob): Promise<void> {
    const at = this.deps.now?.() ?? Date.now();
    const why = this.deps.unavailable();
    if (why) {
      this.store.finish(job.jobId, {
        jobId: job.jobId,
        status: 'not_run',
        reason: why.slice(0, 500),
        reasonKind: 'unavailable',
        tested: null,
        conflict: null,
        suites: [],
        attempts: Math.max(1, this.store.attempts(job.jobId)),
        startedAt: at,
        finishedAt: at,
        durationMs: 0,
      });
      this.notify();
      return;
    }
    const attempts = this.store.start(job.jobId);
    const ctl = new AbortController();
    this.current = { jobId: job.jobId, ctl };
    this.notify();
    try {
      const result = await this.deps.run(job, { attempts, signal: ctl.signal });
      if (this.current.why === 'stop') {
        // the service is stopping (an update): never a half result; run again after the restart
        this.store.requeue(job.jobId);
        return;
      }
      this.store.finish(
        job.jobId,
        this.current.why === 'cancel' ? { ...result, status: 'cancelled' } : result,
      );
      const gone = this.store.pruneJobs();
      if (gone.length && this.deps.pruned)
        await this.deps
          .pruned(gone)
          .catch((err) => this.log.warn(`merge-check: dropping pruned pins: ${String(err)}`));
    } catch (err) {
      this.log.warn(`merge-check ${job.jobId}: ${String(err)}`);
      if (this.current.why === 'stop') this.store.requeue(job.jobId);
      else {
        const end = this.deps.now?.() ?? Date.now();
        this.store.finish(job.jobId, {
          jobId: job.jobId,
          status: 'not_run',
          reason: String(err).slice(0, 500),
          reasonKind: 'runner_error',
          tested: null,
          conflict: null,
          suites: [],
          attempts,
          startedAt: at,
          finishedAt: end,
          durationMs: Math.max(0, end - at),
        });
      }
    } finally {
      this.current = undefined;
      this.notify();
    }
  }

  /** Stops the running job (it goes back to the queue) and takes no new one. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.watch) clearInterval(this.watch);
    if (this.current) {
      this.current.why = 'stop';
      this.current.ctl.abort();
    }
    const deadline = Date.now() + 60_000;
    while (this.working && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
  }

  /** True when `current` no longer points at this process's package dir. */
  updated(): boolean {
    if (!this.deps.currentLink) return false;
    try {
      return resolve(realpathSync(this.deps.currentLink)) !== resolve(realpathSync(this.deps.packageDir));
    } catch {
      return false;
    }
  }

  /** Every 30 s: after an update, stop and exit 0 (systemd starts the new version). */
  watchUpdates(everyMs = MERGE_CHECK_WATCH_MS): void {
    if (!this.deps.currentLink) return;
    this.watch = setInterval(() => {
      if (!this.updated()) return;
      this.log.info('merge-check: the runner was updated; restarting on the new version');
      void this.stop().then(() => (this.deps.exit ?? process.exit)(0));
    }, everyMs);
    this.watch.unref?.();
  }

  /**
   * Runs the start-up probes once (a second call returns the same promise), after the socket listens: health shows the
   * program states at once and the versions and bubblewrap when they are done. Logs one line; never throws.
   */
  runProbes(): Promise<void> {
    this.probing ??= (async () => {
      if (!this.deps.probe) return;
      try {
        this.log.info(probesLine(await this.deps.probe()));
      } catch (err) {
        this.log.warn(`merge-check probes failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    })();
    return this.probing;
  }

  healthView(): MergeCheckHealth {
    return {
      version: this.deps.version,
      packageDir: this.deps.packageDir,
      unavailable: this.deps.unavailable(),
      queue: this.store.queued().length,
      ...this.deps.health(),
    };
  }

  private notify(): void {
    for (const w of [...this.waiters]) w();
  }

  private waitChange(ms: number): Promise<void> {
    return new Promise((r) => {
      const done = () => {
        clearTimeout(t);
        this.waiters.delete(done);
        r();
      };
      const t = setTimeout(done, ms);
      this.waiters.add(done);
    });
  }

  /** The HTTP handler (exported for tests: no socket needed). */
  async handle(
    method: string,
    url: string,
    body: unknown,
  ): Promise<{ status: number; body: unknown; text?: string }> {
    const u = new URL(url, 'http://merge-check');
    const parts = u.pathname.split('/').filter(Boolean);
    if (parts[0] !== 'v1') return { status: 404, body: { error: 'not found' } };
    if (method === 'GET' && parts[1] === 'health' && parts.length === 2)
      return { status: 200, body: this.healthView() };
    if (parts[1] !== 'jobs') return { status: 404, body: { error: 'not found' } };
    if (parts.length === 2) {
      if (method === 'POST') return this.submit(body);
      if (method === 'GET') return { status: 200, body: this.store.list() };
    }
    const id = parts[2] ?? '';
    if (!/^[0-9a-f-]{36}$/i.test(id)) return { status: 400, body: { error: 'bad job id' } };
    if (parts.length === 3 && method === 'GET') {
      const before = JSON.stringify(this.store.view(id));
      const waitMs = Math.min(Number(u.searchParams.get('waitMs') ?? 0) || 0, MERGE_CHECK_WAIT_MAX_MS);
      if (before === undefined) return { status: 404, body: { error: 'no such job' } };
      const until = Date.now() + waitMs;
      while (waitMs > 0 && Date.now() < until && JSON.stringify(this.store.view(id)) === before)
        await this.waitChange(until - Date.now());
      return { status: 200, body: this.store.view(id) };
    }
    if (parts.length === 3 && method === 'DELETE')
      return this.cancel(id)
        ? { status: 202, body: { ok: true } }
        : { status: 404, body: { error: 'nothing to cancel' } };
    if (parts.length === 5 && parts[3] === 'logs' && method === 'GET') {
      const job = this.store.get(id);
      const name = parts[4] ?? '';
      const known = job?.tests.some((t) => suiteLogName(t.suite.name) === name);
      if (!known) return { status: 404, body: { error: 'no such log' } };
      try {
        return {
          status: 200,
          body: null,
          text: readFileSync(join(this.deps.logsDir, 'merge-check', id, name), 'utf8'),
        };
      } catch {
        return { status: 404, body: { error: 'no such log' } };
      }
    }
    return { status: 404, body: { error: 'not found' } };
  }

  /** Listens on the socket (folder 0700, socket 0600). */
  async listen(socket = mergeCheckSocket(this.deps.dataDir)): Promise<void> {
    const dir = join(socket, '..');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    rmSync(socket, { force: true });
    this.server = createServer((req, res) => void this.serve(req, res));
    await new Promise<void>((r, j) => {
      this.server?.once('error', j);
      this.server?.listen(socket, () => r());
    });
    chmodSync(socket, 0o600);
  }

  private async serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req) {
      size += (c as Buffer).length;
      if (size > 1_000_000) {
        res.writeHead(413).end();
        return;
      }
      chunks.push(c as Buffer);
    }
    let body: unknown;
    try {
      body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
    } catch {
      res.writeHead(400, { 'content-type': 'application/json' }).end('{"error":"bad json"}');
      return;
    }
    const r = await this.handle(req.method ?? 'GET', req.url ?? '/', body).catch((err) => ({
      status: 500,
      body: { error: String(err) },
      text: undefined,
    }));
    if (r.text !== undefined)
      res.writeHead(r.status, { 'content-type': 'text/plain; charset=utf-8' }).end(r.text);
    else res.writeHead(r.status, { 'content-type': 'application/json' }).end(JSON.stringify(r.body));
  }
}
