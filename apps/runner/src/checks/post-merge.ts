import type { spawn as nodeSpawn } from 'node:child_process';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { RunDockerOff } from '@aom/shared';
import {
  type IntegrationSuite,
  type LocalTestService,
  type PostMergeImageResult,
  type PostMergeRunPayload,
  type PostMergeRunResult,
  type PostMergeSuiteResult,
} from '@aom/shared';
import type { DetachedCheckout, detachedCheckout } from '../delivery/checkout.ts';
import { type Logger, nullLogger } from '../log.ts';
import { removeLeftCheckout, UUID_RE } from './left-checkouts.ts';
import { type DockerCli, runImageBuilds } from './post-merge-images.ts';
import type { CheckLaunch } from './run.ts';
import { runUnitSuite } from './suite-run.ts';
import { postMergeRunId } from './units.ts';

/**
 * `postmerge.run`: every confirmed unit suite of one repository, run whole after a merge (`suite.cmd`, never `handoffCmd`,
 * never a related or narrowed selection) on the merged head, in the check sandbox, each launch with its own
 * `AOM_TEST_RUN_ID` (`p…`). One run at a time, in a queue of its own; it waits while the workstation is busy (handoff
 * checks, CI, every shift slot taken) and yields again before every image build and suite; with a server announcing
 * `post-merge-progress:2` it reports `waiting`/`resumed` around those waits so the server deadline covers them. Its
 * processes run niced. It never takes a shift slot and does not hold a runner restart: the checkout of a run a restart
 * cut is removed (with its worktree entry) when the run is answered `interrupted` and at runner start
 * (`sweepLeftCheckouts`). Whatever happens is an answer, never an exception.
 */

/** How long the `interrupted` answer waits for the left checkout to be removed; the removal goes on after it. */
export const POST_MERGE_CLEANUP_WAIT_MS = 10_000;

const KEEP_LOG_RUNS = 20;
export const POST_MERGE_IDLE_POLL_MS = 15_000;

export interface PostMergeLaunchInput {
  key: string;
  worktree: string;
  argv: string[];
  network: 'none';
  minimalHostEnv?: true;
  services?: LocalTestService[];
  runId?: string;
  testRoot?: true;
}

export interface PostMergeRunsDeps {
  /** `<data>`: run dirs under `<root>/post-merge/<runId>`. */
  root: string;
  /** `<data>/logs`: logs under `<logs>/post-merge/<runId>`. */
  logsDir: string;
  findRepo(remoteUrlNormalized: string): Promise<{ localPath: string } | undefined>;
  /** RunsManager.checkLaunch. */
  checkLaunch(o: PostMergeLaunchInput): Promise<CheckLaunch>;
  /** Installs the dependencies of the fresh checkout offline (toolchain/prepare-worktree). */
  prepare(o: {
    worktree: string;
    projectPath?: string;
    launch: (argv: string[], key: string) => Promise<CheckLaunch>;
  }): Promise<{ ok: boolean; problem?: string }>;
  /** The declared test services a suite may reach (decidePostMergeServices + allowedServices). */
  services(declared: LocalTestService[]): LocalTestService[];
  /** True while the workstation is busy: handoff checks, a CI run, every shift slot taken. */
  busy(): boolean;
  /** The docker CLI for the image phase (absent: images are not built). */
  docker?: DockerCli;
  /** The workstation side of the Docker switch. */
  localDockerOff?: () => RunDockerOff[];
  /** Repository-relative paths changed between `since` and `head` in the checkout; null when unknown. */
  changedPaths?: (checkout: string, since: string | null, head: string) => string[] | null;
  /** Best effort, not acked. */
  send?(
    type: 'postmerge.progress',
    payload: { runId: string; phase: 'started' | 'waiting' | 'resumed' },
  ): void;
  /** True when the server announced `post-merge-progress:2` (it moves the deadline on `waiting`/`resumed`). */
  progressSteps?: () => boolean;
  log?: Logger;
  signal?: AbortSignal;
  /** Tests swap these. */
  checkout?: typeof detachedCheckout;
  spawnImpl?: typeof nodeSpawn;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Tests swap these: git in the clone, the recursive folder removal. */
  git?: (
    cwd: string,
    args: string[],
    o?: { timeoutMs?: number },
  ) => Promise<{ exitCode: number; stderr: string }>;
  rm?: (path: string) => Promise<void>;
  /** How long the interrupted answer waits for the checkout cleanup (default POST_MERGE_CLEANUP_WAIT_MS). */
  cleanupWaitMs?: number;
}

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const defaultSleep = (ms: number) =>
  new Promise<void>((r) => {
    const t = setTimeout(r, ms);
    t.unref?.();
  });
/** `git diff --name-only <since>..<head>`; since null: HEAD^1. Null when the range is unknown. */
export function gitChangedPaths(checkout: string, since: string | null, head: string): string[] | null {
  const r = spawnSync('git', ['diff', '--name-only', `${since ?? `${head}^1`}..${head}`], {
    cwd: checkout,
    encoding: 'utf8',
  });
  if (r.status !== 0) return null;
  return r.stdout.split('\n').filter(Boolean);
}

export class PostMergeRuns {
  private readonly log: Logger;
  private readonly inflight = new Map<string, Promise<PostMergeRunResult>>();
  private chain: Promise<unknown> = Promise.resolve();
  private readonly cleaning = new Map<string, Promise<void>>();

  constructor(private readonly deps: PostMergeRunsDeps) {
    this.log = deps.log ?? nullLogger;
  }

  /** How many runs are queued or running (not counted by the restart guard). */
  active(): number {
    return this.inflight.size;
  }

  private dir(runId: string): string {
    return join(this.deps.root, 'post-merge', runId);
  }

  /** Idempotent per run id: a redelivery joins the run in flight, or gets the stored answer. */
  run(p: PostMergeRunPayload): Promise<PostMergeRunResult> {
    const going = this.inflight.get(p.runId);
    if (going) return going;
    const dir = this.dir(p.runId);
    const resultFile = join(dir, 'result.json');
    if (existsSync(resultFile)) {
      try {
        return Promise.resolve(JSON.parse(readFileSync(resultFile, 'utf8')) as PostMergeRunResult);
      } catch {
        // unreadable: answered below as interrupted
      }
    }
    if (existsSync(join(dir, 'started.json'))) {
      const answer = this.notRun(p, 'interrupted', 'the workstation restarted during the run');
      return this.boundedCleanup(this.removeLeftCheckout(p.runId, p.repo.remoteUrlNormalized)).then(
        () => answer,
      );
    }
    const job = this.chain
      .catch(() => undefined)
      .then(() => this.execute(p))
      .catch((err): PostMergeRunResult => this.notRun(p, 'runner_error', errText(err)))
      .then((r) => {
        try {
          mkdirSync(dir, { recursive: true });
          writeFileSync(resultFile, JSON.stringify(r));
        } catch {
          // the answer still goes back
        }
        return r;
      })
      .finally(() => this.inflight.delete(p.runId));
    this.chain = job;
    this.inflight.set(p.runId, job);
    return job;
  }

  /** Resolves when `job` ends or after the cleanup wait, whichever comes first; never rejects. */
  private boundedCleanup(job: Promise<void>): Promise<void> {
    const waitMs = this.deps.cleanupWaitMs ?? POST_MERGE_CLEANUP_WAIT_MS;
    let timer: NodeJS.Timeout | undefined;
    const bound = new Promise<void>((r) => {
      timer = setTimeout(r, waitMs);
      timer.unref?.();
    });
    return Promise.race([job.catch(() => undefined), bound]).finally(() => clearTimeout(timer));
  }

  /** Removes the checkout a cut run left behind and its worktree entry. Never throws; one cleanup per run id at a time. */
  private removeLeftCheckout(runId: string, remote: string | null): Promise<void> {
    if (this.inflight.has(runId)) return Promise.resolve(); // never the active run
    const going = this.cleaning.get(runId);
    if (going) return going;
    const job = this.doRemoveLeftCheckout(runId, remote)
      .catch((err) =>
        this.log.warn(`post-merge ${runId}: the left checkout could not be removed: ${errText(err)}`),
      )
      .finally(() => this.cleaning.delete(runId));
    this.cleaning.set(runId, job);
    return job;
  }

  private doRemoveLeftCheckout(runId: string, remote: string | null): Promise<void> {
    // exactly <root>/post-merge/<runId>/checkout, runId one plain segment
    return removeLeftCheckout(resolve(this.deps.root, 'post-merge'), runId, remote, {
      findRepo: this.deps.findRepo,
      ...(this.deps.git ? { git: this.deps.git } : {}),
      ...(this.deps.rm ? { rm: this.deps.rm } : {}),
      log: this.log,
      label: 'post-merge',
    });
  }

  /** At runner start: removes the checkouts of runs a restart cut (started.json, no result.json), never an active one. */
  async sweepLeftCheckouts(): Promise<number> {
    const base = join(this.deps.root, 'post-merge');
    let names: string[];
    try {
      names = readdirSync(base, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name);
    } catch {
      return 0; // no post-merge folder yet
    }
    let n = 0;
    for (const runId of names) {
      if (!UUID_RE.test(runId) || this.inflight.has(runId)) continue;
      const dir = this.dir(runId);
      if (
        !existsSync(join(dir, 'checkout')) ||
        !existsSync(join(dir, 'started.json')) ||
        existsSync(join(dir, 'result.json'))
      )
        continue;
      let remote: string | null = null;
      try {
        const s = JSON.parse(readFileSync(join(dir, 'started.json'), 'utf8')) as { remote?: unknown };
        remote = typeof s?.remote === 'string' ? s.remote : null;
      } catch {
        // an unreadable started.json: the folder is still removed, the regular worktree sweep prunes
      }
      await this.removeLeftCheckout(runId, remote);
      n++;
    }
    return n;
  }

  private notRun(
    p: PostMergeRunPayload,
    kind: 'checkout' | 'interrupted' | 'runner_error',
    reason: string,
  ): PostMergeRunResult {
    return {
      runId: p.runId,
      status: 'not_run',
      commit: null,
      reason: reason.slice(0, 500),
      reasonKind: kind,
      suites: [],
      images: [],
      durationMs: 0,
    };
  }

  /** Waits until the workstation is idle (or the runner stops). */
  private async waitIdle(): Promise<void> {
    const sleep = this.deps.sleep ?? defaultSleep;
    while (this.deps.busy() && !this.deps.signal?.aborted) await sleep(POST_MERGE_IDLE_POLL_MS);
  }

  /**
   * An idle wait between steps, after `started`. With a server that understands it (`progressSteps`) the runner reports
   * `waiting` before and `resumed` after, so the server deadline covers the wait. No wait, no message.
   */
  private async waitBetween(runId: string): Promise<void> {
    if (!this.deps.busy() || this.deps.signal?.aborted) return;
    const tell = this.deps.progressSteps?.() === true;
    if (tell) this.deps.send?.('postmerge.progress', { runId, phase: 'waiting' });
    await this.waitIdle();
    if (tell) this.deps.send?.('postmerge.progress', { runId, phase: 'resumed' });
  }

  private async execute(p: PostMergeRunPayload): Promise<PostMergeRunResult> {
    const now = this.deps.now ?? Date.now;
    await this.waitIdle();
    const started = now();
    const dir = this.dir(p.runId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'started.json'),
      JSON.stringify({ at: started, remote: p.repo.remoteUrlNormalized }),
    );
    this.deps.send?.('postmerge.progress', { runId: p.runId, phase: 'started' });
    const checkoutImpl = this.deps.checkout ?? (await import('../delivery/checkout.ts')).detachedCheckout;
    let co: DetachedCheckout;
    try {
      co = await checkoutImpl({
        findRepo: this.deps.findRepo,
        remoteUrlNormalized: p.repo.remoteUrlNormalized,
        branch: p.branch,
        commit: p.commit,
        dest: join(dir, 'checkout'),
        fetchSha: true,
      });
    } catch (err) {
      return this.notRun(p, 'checkout', `the commit could not be checked out: ${errText(err)}`);
    }
    if ('refused' in co)
      return this.notRun(
        p,
        'checkout',
        co.refused === 'commit_unavailable'
          ? `the commit ${p.commit ?? `at the tip of ${p.branch}`} is not available in the workstation's clone`
          : `the workstation has no clone of ${p.repo.name} to check the commit out from`,
      );
    const logDir = join(this.deps.logsDir, 'post-merge', p.runId);
    try {
      mkdirSync(logDir, { recursive: true });
      // Built first, on the fresh checkout: dependencies installed by prepare and files a suite leaves
      // behind (node_modules, venvs, dist) must not end up in the build context.
      let images: PostMergeImageResult[] = [];
      if ((p.images ?? []).length > 0 && !this.deps.signal?.aborted) {
        const docker = this.deps.docker;
        const changedPaths = this.deps.changedPaths ?? gitChangedPaths;
        images = docker
          ? await runImageBuilds({
              images: p.images ?? [],
              checkout: co.path,
              head: co.commit,
              runId: p.runId,
              allowDocker: p.allowDocker === true,
              localDockerOff: this.deps.localDockerOff ?? (() => []),
              docker,
              signal: this.deps.signal,
              waitIdle: () => this.waitBetween(p.runId),
              changed: (since) => changedPaths(co.path, since, co.commit),
              logDir,
              tmpRoot: join(dir, 'images'),
              ...(this.deps.now ? { now: this.deps.now } : {}),
            })
          : [];
      }
      const prep = await this.deps
        .prepare({
          worktree: co.path,
          ...(p.projectPath ? { projectPath: p.projectPath } : {}),
          launch: (argv, key) =>
            this.deps.checkLaunch({
              key: `pm-${p.runId.slice(0, 8)}-prep-${key}`,
              worktree: co.path,
              argv,
              network: 'none',
            }),
        })
        .catch((err) => ({ ok: false, problem: errText(err) }));
      const prepNote = prep.ok ? '' : `dependencies were not prepared: ${prep.problem ?? 'unknown'}; `;
      const suites: PostMergeSuiteResult[] = [];
      for (const [ix, suite] of p.suites.entries()) {
        if (this.deps.signal?.aborted) break;
        await this.waitBetween(p.runId);
        suites.push(await this.runSuite(p, co, suite, ix, logDir, prepNote));
      }
      this.pruneLogs();
      return {
        runId: p.runId,
        status: 'done',
        commit: co.commit,
        reason: null,
        reasonKind: null,
        suites,
        images,
        durationMs: Math.max(0, now() - started),
      };
    } finally {
      await co.cleanup().catch(() => undefined);
    }
  }

  private async runSuite(
    p: PostMergeRunPayload,
    co: { path: string; commit: string },
    suite: IntegrationSuite,
    ix: number,
    logDir: string,
    prepNote: string,
  ): Promise<PostMergeSuiteResult> {
    const { timedOut: _timedOut, ...result } = await runUnitSuite({
      launch: () =>
        this.deps.checkLaunch({
          key: `pm-${p.runId.slice(0, 8)}-${ix}`,
          worktree: co.path,
          // the whole suite: never handoffCmd, never a related selection
          argv: [...suite.cmd],
          network: 'none',
          minimalHostEnv: true,
          services: this.deps.services(p.testServices ?? []),
          runId: postMergeRunId(p.runId, co.commit),
          testRoot: true,
        }),
      checkoutPath: co.path,
      suite,
      timeoutMs: suite.timeoutMin * 60_000,
      logDir,
      prepNote,
      ...(this.deps.signal ? { signal: this.deps.signal } : {}),
      ...(this.deps.spawnImpl ? { spawnImpl: this.deps.spawnImpl } : {}),
      ...(this.deps.now ? { now: this.deps.now } : {}),
    });
    return result;
  }

  private pruneLogs(): void {
    try {
      const base = join(this.deps.logsDir, 'post-merge');
      const dirs = readdirSync(base, { withFileTypes: true }).filter((d) => d.isDirectory());
      if (dirs.length <= KEEP_LOG_RUNS) return;
      const byAge = dirs
        .map((d) => ({ name: d.name, t: statSync(join(base, d.name)).mtimeMs }))
        .sort((a, b) => a.t - b.t);
      for (const d of byAge.slice(0, dirs.length - KEEP_LOG_RUNS))
        rmSync(join(base, d.name), { recursive: true, force: true });
    } catch {
      // best effort
    }
  }
}
