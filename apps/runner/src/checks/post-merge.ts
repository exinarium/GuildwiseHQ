import { spawn as nodeSpawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { rm as fsRm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { RunDockerOff } from '@aom/shared';
import {
  type IntegrationSuite,
  type LocalTestService,
  POST_MERGE_MESSAGE_MAX,
  POST_MERGE_OUTPUT_TAIL,
  type PostMergeImageResult,
  type PostMergeRunPayload,
  type PostMergeRunResult,
  type PostMergeSuiteResult,
} from '@aom/shared';
import type { DetachedCheckout, detachedCheckout } from '../delivery/checkout.ts';
import { type Logger, nullLogger } from '../log.ts';
import { redactSecrets } from '../secrets/redact.ts';
import { stripAnsi } from './attribute.ts';
import { type DockerCli, runImageBuilds } from './post-merge-images.ts';
import { type CheckLaunch, capture, environmentProblem, judgeUnit } from './run.ts';
import { failingTestFiles, failingTests, postMergeRunId, unitCounts } from './units.ts';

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
const CLEANUP_GIT_TIMEOUT_MS = 60_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
const isSafeRelativeDir = (p: string) => !p.startsWith('/') && !p.split(/[\\/]/).includes('..');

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

  private async doRemoveLeftCheckout(runId: string, remote: string | null): Promise<void> {
    const base = resolve(this.deps.root, 'post-merge');
    const dest = resolve(base, runId, 'checkout');
    // exactly <root>/post-merge/<runId>/checkout, runId one plain segment
    if (
      !UUID_RE.test(runId) ||
      dest !== resolve(this.dir(runId), 'checkout') ||
      dirname(dirname(dest)) !== base
    ) {
      this.log.warn(`post-merge ${runId}: refused to remove ${dest}`);
      return;
    }
    const git = this.deps.git ?? (await import('../git/git.ts')).git;
    const rmDir = this.deps.rm ?? ((path: string) => fsRm(path, { recursive: true, force: true }));
    const repo = remote ? await this.deps.findRepo(remote).catch(() => undefined) : undefined;
    let removed = false;
    // a folder already gone needs no remove (git refuses a path it does not list); the prune below drops its entry
    if (repo && existsSync(dest)) {
      const r = await git(repo.localPath, ['worktree', 'remove', '--force', dest], {
        timeoutMs: CLEANUP_GIT_TIMEOUT_MS,
      }).catch((err) => ({ exitCode: -1, stderr: errText(err) }));
      removed = r.exitCode === 0;
      if (!removed)
        this.log.warn(`post-merge ${runId}: git worktree remove failed: ${r.stderr.trim().slice(0, 200)}`);
    }
    // async: a node_modules tree must not block the event loop; force: a missing folder is fine
    await rmDir(dest);
    if (repo && !removed) {
      const pr = await git(repo.localPath, ['worktree', 'prune'], {
        timeoutMs: CLEANUP_GIT_TIMEOUT_MS,
      }).catch((err) => ({ exitCode: -1, stderr: errText(err) }));
      if (pr.exitCode !== 0)
        this.log.warn(`post-merge ${runId}: git worktree prune failed: ${pr.stderr.trim().slice(0, 200)}`);
    }
    this.log.info(`post-merge ${runId}: removed the checkout a restart left behind`);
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
    const now = this.deps.now ?? Date.now;
    const t0 = now();
    const base = { name: suite.name, passed: 0, failed: 0, skipped: 0, failing: [], outputTail: null };
    const couldNot = (reason: string): PostMergeSuiteResult => ({
      ...base,
      outcome: 'could_not_run',
      reason: `${prepNote}${reason}`.slice(0, 500),
      durationMs: Math.max(0, now() - t0),
    });
    if (!isSafeRelativeDir(suite.cwd)) return couldNot('the folder must stay inside the repository');
    let l: CheckLaunch;
    try {
      l = await this.deps.checkLaunch({
        key: `pm-${p.runId.slice(0, 8)}-${ix}`,
        worktree: co.path,
        // the whole suite: never handoffCmd, never a related selection
        argv: [...suite.cmd],
        network: 'none',
        minimalHostEnv: true,
        services: this.deps.services(p.testServices ?? []),
        runId: postMergeRunId(p.runId, co.commit),
        testRoot: true,
      });
    } catch (err) {
      return couldNot(`the suite could not start: ${errText(err)}`);
    }
    try {
      const cap = await capture(
        l,
        resolve(co.path, suite.cwd),
        suite.timeoutMin * 60_000,
        this.deps.signal,
        this.deps.spawnImpl ?? nodeSpawn,
        { lowPriority: true },
      );
      const out = stripAnsi(cap.output);
      try {
        writeFileSync(
          join(logDir, `unit-${suite.name.replace(/[^A-Za-z0-9._-]+/g, '-')}.log`),
          redactSecrets(out),
        );
      } catch {
        // the log is a convenience
      }
      const files = failingTestFiles(out);
      const env = environmentProblem(cap, files, l);
      const v = judgeUnit(suite.timeoutMin, cap, files);
      const counts = unitCounts(out).tests;
      const passed = counts?.passed ?? 0;
      const failed = counts?.failed ?? 0;
      const skipped = counts ? Math.max(0, counts.total - passed - failed) : 0;
      const prefix = suite.cwd && suite.cwd !== '.' ? `${suite.cwd.replace(/\/+$/, '')}/` : '';
      const tail = redactSecrets(out).slice(-POST_MERGE_OUTPUT_TAIL);
      const durationMs = Math.max(0, now() - t0);
      if (env || v.noRun || v.unfinished || (v.status !== 'passed' && v.status !== 'failed'))
        return {
          ...couldNot(env?.text ?? v.summary),
          environment: env?.environment ? env.environment.slice(0, 100) : null,
          passed,
          failed,
          skipped,
          outputTail: tail || null,
          durationMs,
        };
      if (v.status === 'passed')
        return { ...base, outcome: 'passed', reason: null, passed, failed, skipped, durationMs };
      return {
        ...base,
        outcome: 'failed',
        reason: v.summary.slice(0, 500),
        passed,
        failed,
        skipped,
        failing: failingTests(out).map((t) => ({
          file: `${prefix}${t.file}`.slice(0, 300),
          name: t.name,
          ...(t.message ? { message: redactSecrets(t.message).slice(0, POST_MERGE_MESSAGE_MAX) } : {}),
        })),
        outputTail: tail || null,
        durationMs,
      };
    } finally {
      l.forwards?.close();
      if (l.tmp) rmSync(l.tmp, { recursive: true, force: true });
    }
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
