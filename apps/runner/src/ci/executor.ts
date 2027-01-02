import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type CiDefinition,
  type CiJob,
  type CiJobResult,
  type CiRunPayload,
  type CiRunResult,
  ciRunOutcome,
  validateCiDefinition,
} from '@aom/shared';
import type { CheckLaunch } from '../checks/run.ts';
import { BundleError, readCiAtCommit, readCiFromDir } from '../delivery/bundle.ts';
import { type DetachedCheckout, detachedCheckout } from '../delivery/checkout.ts';
import type { DeployVaults } from '../delivery/exec.ts';
import { type Logger, nullLogger } from '../log.ts';
import { redactSecrets } from '../secrets/redact.ts';
import { type CiJobServices, type CiServiceForward, runCiJobs } from './run-jobs.ts';

/**
 * `ci.run`: one repository's approved CI checks on one exact commit. Re-reads the CI file from the vault and checks its
 * sha256 against the approved one, checks the commit out detached (submodules at their pins), and runs the jobs in the
 * sandbox only (bubblewrap on Linux, Seatbelt on macOS): without it the run is an `error` and nothing runs on the host. A queue of its own
 * (`maxConcurrentCiRuns`) keeps CI from taking shift slots. Whatever happens is an answer, never an exception.
 */

export const CI_NO_SANDBOX =
  'CI checks run only in the sandbox, and the sandbox (bubblewrap) is not available on this workstation. Nothing ran on the host';

/** The refusal when no run box can start: on Linux the text above, unchanged; elsewhere the launcher's reason (never bubblewrap). */
export function ciNoSandboxText(platform: NodeJS.Platform, reason?: string): string {
  if (platform === 'linux') return CI_NO_SANDBOX;
  const why = reason ?? `the private space is not available on ${platform}`;
  return `CI checks run only in the private space, and it cannot start on this workstation: ${why}. Nothing ran on the host`;
}
const KEEP_LOG_RUNS = 50;

export interface CiExecutorDeps {
  /** `<data>`: run dirs under `<root>/ci/<runId>`. */
  root: string;
  /** `<data>/logs`: logs under `<logs>/ci/<runId>`. */
  logsDir: string;
  vaults: DeployVaults;
  findRepo(remoteUrlNormalized: string): Promise<{ localPath: string } | undefined>;
  launcher: { sandboxAvailable(): Promise<boolean>; unavailableReason?(): Promise<string> };
  /** The platform the refusal text is for (test hook; default `process.platform`). */
  platform?: NodeJS.Platform;
  /** RunsManager.checkLaunch: the executor adds requireSandbox and no network. */
  checkLaunch(o: {
    key: string;
    worktree: string;
    argv: string[];
    network: 'none';
    extraEnv: Record<string, string>;
    services: CiServiceForward[];
    requireSandbox: true;
    minimalHostEnv: true;
  }): Promise<CheckLaunch>;
  /** The job's secrets (ci/secrets.ts with the payload's grants). */
  secretsFor(p: CiRunPayload, job: CiJob): ReturnType<Parameters<typeof runCiJobs>[0]['secretsFor']>;
  /** The job's services (ci/postgres.ts). */
  servicesUp(p: CiRunPayload, job: CiJob, ix: number): Promise<CiJobServices>;
  maxConcurrent: number;
  /** Best effort, not acked: `ci.progress started` when a run leaves the CI queue (the server's deadline counts from it). */
  send?(type: 'ci.progress', payload: { runId: string; phase: 'started' }): void;
  log?: Logger;
  signal?: AbortSignal;
  /** Tests swap these. */
  checkout?: typeof detachedCheckout;
  now?: () => number;
  /** At start: removes the CI services a crashed run left behind (resolves to how many containers went). */
  sweep?: () => Promise<number>;
  /** Cap on the sweep, so a hanging Docker daemon never holds CI runs back (default 30 s). */
  sweepTimeoutMs?: number;
}

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${Math.round(ms / 1000)} s`)), ms);
    timer.unref?.();
  });
  return Promise.race([p, limit]).finally(() => clearTimeout(timer));
}

export class CiExecutor {
  private readonly log: Logger;
  private readonly inflight = new Map<string, Promise<CiRunResult>>();
  private running = 0;
  private readonly waiting: Array<() => void> = [];
  private ready?: Promise<void>;
  /** Runs that left the queue (their start was reported). */
  private readonly started = new Set<string>();

  constructor(private readonly deps: CiExecutorDeps) {
    this.log = deps.log ?? nullLogger;
  }

  /** CI runs in this process (queued ones included): the runner does not restart while one is in flight. */
  inFlight(): number {
    return this.inflight.size;
  }

  /** Runs executing now (at most `maxConcurrent`). */
  active(): number {
    return this.running;
  }

  private dir(runId: string): string {
    return join(this.deps.root, 'ci', runId);
  }

  /** `ci.run`, idempotent per run id: a redelivery waits for, or reads, the first answer. */
  run(p: CiRunPayload): Promise<CiRunResult> {
    const prior = this.inflight.get(p.runId);
    if (prior) {
      // a redelivery (a reconnect): the start report may have gone with the old connection
      if (this.started.has(p.runId)) this.reportStarted(p.runId);
      return prior;
    }
    const resultFile = join(this.dir(p.runId), 'result.json');
    if (existsSync(resultFile)) {
      try {
        return Promise.resolve(JSON.parse(readFileSync(resultFile, 'utf8')) as CiRunResult);
      } catch {
        return Promise.resolve(this.runError(p, 'this CI run ran before; its result file is unreadable'));
      }
    }
    if (existsSync(join(this.dir(p.runId), 'started.json')))
      return Promise.resolve(
        this.save(p, this.runError(p, 'interrupted: the runner restarted while this CI run was running')),
      );
    const t = this.queued(() => this.execute(p))
      .catch((err) => this.runError(p, `the CI runner failed: ${errText(err)}`))
      .then((r) => this.save(p, r))
      .finally(() => {
        this.inflight.delete(p.runId);
        this.started.delete(p.runId);
      });
    this.inflight.set(p.runId, t);
    return t;
  }

  /** Runs the start-up sweep once; every run waits for it. A failure or a timeout is logged and runs go on. */
  prepare(): Promise<void> {
    this.ready ??= (async () => {
      const sweep = this.deps.sweep;
      if (!sweep) return;
      try {
        const n = await withTimeout(sweep(), this.deps.sweepTimeoutMs ?? 30_000);
        if (n) this.log.info(`CI sweep: removed ${n} container(s) a stopped CI run left behind`);
      } catch (err) {
        this.log.warn(`CI sweep failed: ${errText(err)}`);
      }
    })();
    return this.ready;
  }

  private async queued<T>(fn: () => Promise<T>): Promise<T> {
    // no run executes before the start-up sweep has settled
    await this.prepare();
    const max = Math.max(1, this.deps.maxConcurrent);
    if (this.running >= max) await new Promise<void>((r) => this.waiting.push(r));
    this.running++;
    try {
      return await fn();
    } finally {
      this.running--;
      this.waiting.shift()?.();
    }
  }

  private save(p: CiRunPayload, r: CiRunResult): CiRunResult {
    try {
      mkdirSync(this.dir(p.runId), { recursive: true, mode: 0o700 });
      writeFileSync(join(this.dir(p.runId), 'result.json'), JSON.stringify(r), { mode: 0o600 });
    } catch {
      // the answer still goes to the server
    }
    return r;
  }

  private runError(p: CiRunPayload, error: string, durationMs = 0): CiRunResult {
    return {
      runId: p.runId,
      outcome: 'error',
      error: redactSecrets(error).slice(0, 500),
      commit: p.commit,
      sha256: p.sha256,
      jobs: [],
      durationMs,
    };
  }

  private async definition(p: CiRunPayload): Promise<CiDefinition | string> {
    const read = () =>
      this.deps.vaults.exclusive(p.vault.vaultId, async (dir) => {
        if (p.vault.storage === 'local')
          return readCiFromDir(join(dir, ...p.vault.folder.split('/'), 'delivery'));
        if (!p.vaultCommit) throw new BundleError('no_commit', 'the approval names no vault commit');
        return readCiAtCommit(dir, p.vault.folder, p.vaultCommit);
      });
    let inspect: Awaited<ReturnType<typeof read>>;
    try {
      try {
        inspect = await read();
      } catch (err) {
        if (err instanceof BundleError && err.code === 'no_commit' && p.vault.storage === 'git') {
          await this.deps.vaults.syncNow(p.vault.vaultId).catch(() => undefined);
          inspect = await read();
        } else throw err;
      }
    } catch (err) {
      return `the CI checks could not be read from the vault: ${errText(err)}`;
    }
    if (!inspect.ok) return 'the CI checks could not be read from the vault';
    const file = inspect.files.find((f) => f.path === p.path);
    if (!file) return `the CI checks file ${p.path} is not in the vault`;
    if (file.sha256 !== p.sha256) return 'the CI checks in the vault are not the approved version';
    if (!file.definition) return `the CI checks file cannot be read: ${file.parseError ?? 'unknown error'}`;
    const v = validateCiDefinition(file.definition);
    return v.ok ? v.definition : `the CI checks file cannot be read: ${v.error}`;
  }

  private reportStarted(runId: string): void {
    try {
      this.deps.send?.('ci.progress', { runId, phase: 'started' });
    } catch {
      // best effort: the run's queue deadline still holds
    }
  }

  private async execute(p: CiRunPayload): Promise<CiRunResult> {
    // 0. the run took a CI slot: from here the server counts its deadline
    this.started.add(p.runId);
    this.reportStarted(p.runId);
    const now = this.deps.now ?? Date.now;
    const t0 = now();
    const took = () => Math.max(0, Math.round(now() - t0));
    // 1. the sandbox, before anything is checked out: no host fallback
    if (!(await this.deps.launcher.sandboxAvailable()))
      return this.runError(
        p,
        ciNoSandboxText(
          this.deps.platform ?? process.platform,
          await this.deps.launcher.unavailableReason?.(),
        ),
        took(),
      );
    // 2. exactly the approved definition
    const def = await this.definition(p);
    if (typeof def === 'string') return this.runError(p, def, took());
    // 3. the exact commit, submodules at their pins
    const work = this.dir(p.runId);
    mkdirSync(work, { recursive: true, mode: 0o700 });
    let c: DetachedCheckout;
    try {
      c = await (this.deps.checkout ?? detachedCheckout)({
        findRepo: (n) => this.deps.findRepo(n),
        remoteUrlNormalized: p.repo.remoteUrlNormalized,
        branch: p.repo.workingBranch,
        commit: p.commit,
        dest: join(work, 'checkout'),
        fetchSha: true,
      });
    } catch (err) {
      return this.runError(p, `the commit could not be checked out: ${errText(err)}`, took());
    }
    if ('refused' in c) {
      const short = p.commit.slice(0, 7);
      const why = c.submodule
        ? `a submodule of ${p.repo.name} could not be checked out: ${c.submodule}`
        : c.refused === 'commit_unavailable'
          ? `commit ${short} is not in ${p.repo.name}`
          : `no clone of ${p.repo.name} on this computer`;
      return this.runError(p, why, took());
    }
    writeFileSync(join(work, 'started.json'), JSON.stringify({ at: new Date().toISOString() }), {
      mode: 0o600,
    });
    this.pruneLogs();
    let jobs: CiJobResult[];
    try {
      jobs = await runCiJobs({
        runId: p.runId,
        checkout: c.path,
        definition: def,
        env: (job) => ({
          CI: 'true',
          GUILDWISE_CI: '1',
          GUILDWISE_CI_REPOSITORY: p.repo.name,
          GUILDWISE_CI_COMMIT: p.commit,
          GUILDWISE_CI_JOB: job.name,
        }),
        secretsFor: (job) => this.deps.secretsFor(p, job),
        services: { up: (job, ix) => this.deps.servicesUp(p, job, ix) },
        launch: (argv, key, o) =>
          this.deps.checkLaunch({
            key,
            worktree: c.path,
            argv,
            network: 'none',
            extraEnv: o.extraEnv,
            services: o.services,
            requireSandbox: true,
            minimalHostEnv: true,
          }),
        logDir: join(this.deps.logsDir, 'ci', p.runId),
        ...(this.deps.signal ? { signal: this.deps.signal } : {}),
        now,
      });
    } finally {
      await c.cleanup().catch((err) => this.log.warn(`CI checkout cleanup failed: ${errText(err)}`));
    }
    return {
      runId: p.runId,
      outcome: ciRunOutcome(jobs),
      error: null,
      commit: p.commit,
      sha256: p.sha256,
      jobs,
      durationMs: took(),
    };
  }

  /** Keeps the logs of the last 50 runs. */
  private pruneLogs(): void {
    const root = join(this.deps.logsDir, 'ci');
    try {
      const dirs = readdirSync(root)
        .map((n) => ({ n, t: statSync(join(root, n)).mtimeMs }))
        .sort((a, b) => b.t - a.t);
      for (const d of dirs.slice(KEEP_LOG_RUNS)) rmSync(join(root, d.n), { recursive: true, force: true });
    } catch {
      // no logs yet
    }
  }
}
