import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import {
  catalogFromListing,
  classifyPlaywrightReport,
  countSuiteTests,
  emptySuiteCounts,
  isSafeRelativeDir,
  type PlaywrightReportTest,
  planRegression,
  planSuiteBatches,
  type RegressionCatalog,
  type RegressionExclusion,
  type RegressionScopeReport,
  RegressionScopeReportSchema,
  type RunDockerOff,
  renderExcludedSection,
  SUITE_JOB_FAILURES_MAX,
  SUITE_JOB_LOG_TAIL_LINES,
  SUITE_JOB_MESSAGE_MAX,
  type SuiteBatchResult,
  type SuiteBatchStatus,
  type SuiteCounts,
  type SuiteJobE2eSuite,
  type SuiteJobPayload,
  type SuiteJobProgressPayload,
  type SuiteJobResult,
  type SuiteJobStatus,
  type SuiteJobSummary,
  type SuiteListing,
  type SuiteNotRun,
  type SuiteTestResult,
  nothingCouldRunReason,
  suiteJobVerdict,
} from '@aom/shared';
import type { DetachedCheckout, detachedCheckout } from '../delivery/checkout.ts';
import { type Logger, nullLogger } from '../log.ts';
import { redactSecrets } from '../secrets/redact.ts';
import { stripAnsi } from './attribute.ts';
import { probeAvailability } from './regression-scope.ts';

/**
 * `suite.run`: a regression's whole end-to-end suite, run by the runner (never inside an agent shift) in a disposable
 * checkout of the commit under test, in batches. One job at a time, in a queue of its own; it never takes a shift slot, is
 * not bound by the shift time limit and never goes through the agent's sandbox. Its own overall timeout ends a hung job as
 * `timed_out` with the partial results kept. A failed, crashed or timed-out batch never stops the later batches. Every
 * message and log line is masked (`redactSecrets`) before it is written or sent. Whatever happens is an answer, never an
 * exception.
 */

export const SUITE_JOB_IDLE_POLL_MS = 15_000;
const KEEP_JOBS = 10;
const DEFAULT_BATCH_TIMEOUT_MIN = 15;
const BUILD_TIMEOUT_MIN = 30;
const LIST_TIMEOUT_MIN = 5;
const PLAYWRIGHT_CONFIGS = ['playwright.config.ts', 'playwright.config.js', 'playwright.config.mjs'];

export interface SuiteExecInput {
  key: string;
  cwd: string;
  argv: string[];
  runsIn: 'sandbox' | 'docker';
  env: Record<string, string>;
  runId?: string;
  timeoutMs: number;
  signal?: AbortSignal;
}
export interface SuiteExecResult {
  output: string;
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
  spawnError?: string;
}

export interface SuiteJobsDeps {
  /** `<data>`: job folders under `<root>/suite-jobs/<jobId>`. */
  root: string;
  /** `<data>/logs`: logs under `<logs>/suite-jobs/<jobId>`. */
  logsDir: string;
  findRepo(remoteUrlNormalized: string): Promise<{ localPath: string } | undefined>;
  /** Runs one command of the job (RunsManager.suiteLaunch + capture); never through the agent sandbox. */
  exec(o: SuiteExecInput): Promise<SuiteExecResult>;
  /** Installs the dependencies of the fresh checkout offline (toolchain/prepare-worktree). */
  prepare(o: { worktree: string; projectPath?: string }): Promise<{ ok: boolean; problem?: string }>;
  /** True while the workstation is busy. */
  busy(): boolean;
  /** The workstation side of the Docker switch (empty: Docker may be used). */
  dockerOff(): RunDockerOff[];
  /** Can the hosted-build and desktop areas run here? (tests replace it) */
  probe?: typeof probeAvailability;
  send?(type: 'suite.progress', payload: SuiteJobProgressPayload): void;
  progressSteps?: () => boolean;
  log?: Logger;
  signal?: AbortSignal;
  checkout?: typeof detachedCheckout;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const defaultSleep = (ms: number) =>
  new Promise<void>((r) => {
    const t = setTimeout(r, ms);
    t.unref?.();
  });
const mask = (s: string) => redactSecrets(stripAnsi(s));
const tailLines = (s: string, n = SUITE_JOB_LOG_TAIL_LINES) =>
  mask(s)
    .split('\n')
    .map((l) => l.trimEnd())
    .filter(Boolean)
    .slice(-n)
    .map((l) => l.slice(0, 400));
const slugOf = (s: string) => s.replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 60);

const LIST_REPORTER = `import { writeFileSync } from 'node:fs';
export default class SuiteListReporter {
  onBegin(config, suite) {
    const out = process.env.SUITE_LIST_OUT;
    if (!out) return;
    writeFileSync(out, JSON.stringify({
      metadata: config.metadata ?? {},
      projects: config.projects.map((p) => ({ name: p.name, dependencies: p.dependencies ?? [], teardown: typeof p.teardown === 'string' ? p.teardown : undefined, regression: p.metadata && p.metadata.regression !== undefined ? p.metadata.regression : undefined })),
      tests: suite.allTests().map((t) => {
        const path = t.titlePath();
        return { project: t.parent.project()?.name ?? path[1] ?? '', file: path[2] ?? '', title: path.slice(3).join(' > ') };
      }),
    }));
  }
  printsToStdio() { return false; }
}
`;

/** `<pm> exec playwright`: the package manager the repository's lockfile names. */
export function pmExecArgv(checkout: string, cwd: string): string[] {
  const has = (f: string) => existsSync(join(checkout, f)) || existsSync(join(cwd, f));
  if (has('pnpm-lock.yaml')) return ['pnpm', 'exec'];
  if (has('yarn.lock')) return ['yarn', 'exec'];
  return ['npx', '--no-install'];
}
function pmRunArgv(checkout: string, script: string): string[] {
  if (existsSync(join(checkout, 'pnpm-lock.yaml'))) return ['pnpm', 'run', script];
  if (existsSync(join(checkout, 'yarn.lock'))) return ['yarn', 'run', script];
  return ['npm', 'run', script];
}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T;
  } catch {
    return null;
  }
}
function writeJson(file: string, v: unknown): void {
  mkdirSync(join(file, '..'), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(v));
  renameSync(tmp, file);
}

/** The Playwright JSON report as flat rows: file, title path (describes then test), project, last result. */
export function parsePlaywrightJson(raw: unknown): PlaywrightReportTest[] {
  const out: PlaywrightReportTest[] = [];
  type Suite = { title?: string; file?: string; suites?: Suite[]; specs?: Spec[] };
  type Spec = { title?: string; file?: string; tests?: Test[] };
  type Err = { message?: string; stack?: string };
  type Res = {
    status?: string;
    duration?: number;
    error?: Err;
    errors?: Err[];
    stdout?: { text?: string }[];
    stderr?: { text?: string }[];
  };
  type Test = { projectName?: string; status?: string; results?: Res[] };
  const walk = (s: Suite, path: string[], file: string) => {
    for (const spec of s.specs ?? []) {
      for (const t of spec.tests ?? []) {
        const last = t.results?.[t.results.length - 1];
        const st = last?.status ?? (t.status === 'skipped' ? 'skipped' : 'interrupted');
        const status = (
          ['passed', 'failed', 'timedOut', 'skipped', 'interrupted'].includes(st) ? st : 'failed'
        ) as PlaywrightReportTest['status'];
        const err = last?.errors?.[0] ?? last?.error;
        const logs = [...(last?.stdout ?? []), ...(last?.stderr ?? [])].map((x) => x.text ?? '').join('');
        const row: PlaywrightReportTest = {
          project: t.projectName ?? '',
          file: spec.file ?? file,
          title: [...path, spec.title ?? ''].join(' > '),
          status,
          durationMs: (t.results ?? []).reduce((a, r) => a + (r.duration ?? 0), 0),
        };
        if (err)
          row.message =
            `${err.message ?? ''}\n${(err.stack ?? '').split('\n').slice(0, 6).join('\n')}`.trim();
        if (logs) row.logTail = tailLines(logs);
        out.push(row);
      }
    }
    for (const c of s.suites ?? []) walk(c, path, file);
  };
  const top = (raw as { suites?: Suite[] } | null)?.suites ?? [];
  const visit = (s: Suite, path: string[], file: string, depth: number) => {
    const here = depth === 0 ? path : [...path, s.title ?? ''];
    const f = depth === 0 ? (s.file ?? s.title ?? file) : file;
    for (const spec of s.specs ?? []) walk({ specs: [spec] }, here, f);
    for (const c of s.suites ?? []) visit(c, here, f, depth + 1);
  };
  for (const s of top) visit(s, [], s.file ?? s.title ?? '', 0);
  return out;
}

interface BatchFile {
  result: SuiteBatchResult;
  tests: SuiteTestResult[];
}

export class SuiteJobs {
  private readonly log: Logger;
  private readonly inflight = new Map<string, Promise<SuiteJobResult>>();
  private readonly controllers = new Map<string, AbortController>();
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: SuiteJobsDeps) {
    this.log = deps.log ?? nullLogger;
  }

  active(): number {
    return this.inflight.size;
  }
  private dir(jobId: string): string {
    return join(this.deps.root, 'suite-jobs', jobId);
  }

  /** `suite.cancel`: the running job aborts and answers `not_run`. */
  cancel(jobId: string): boolean {
    const c = this.controllers.get(jobId);
    c?.abort();
    return Boolean(c);
  }

  /** Idempotent per job id: a redelivery joins the job in flight, or gets the stored answer. */
  run(p: SuiteJobPayload): Promise<SuiteJobResult> {
    const going = this.inflight.get(p.jobId);
    if (going) return going;
    const dir = this.dir(p.jobId);
    const resultFile = join(dir, 'result.json');
    if (!p.resume) {
      const stored = readJson<SuiteJobResult>(resultFile);
      if (stored) return Promise.resolve(stored);
      if (existsSync(join(dir, 'started.json')))
        return Promise.resolve(this.notRun(p, 'interrupted', 'the workstation restarted during the run'));
    } else {
      rmSync(resultFile, { force: true });
    }
    const job = this.chain
      .catch(() => undefined)
      .then(() => this.execute(p))
      .catch((err): SuiteJobResult => this.notRun(p, 'runner_error', errText(err)))
      .then((r) => {
        try {
          writeJson(resultFile, r);
        } catch {
          // the answer still goes back
        }
        return r;
      })
      .finally(() => {
        this.inflight.delete(p.jobId);
        this.controllers.delete(p.jobId);
      });
    this.chain = job;
    this.inflight.set(p.jobId, job);
    return job;
  }

  private notRun(
    p: SuiteJobPayload,
    kind: 'checkout' | 'interrupted' | 'runner_error' | 'cancelled',
    reason: string,
  ): SuiteJobResult {
    return {
      jobId: p.jobId,
      status: 'not_run',
      commit: null,
      reason: mask(reason).slice(0, 500),
      reasonKind: kind,
      summary: null,
      tests: [],
      resultsSha256: null,
    };
  }

  /** At runner start: removes the checkout of a job a restart cut, keeps its finished batches for a resume. */
  sweepLeftCheckouts(): number {
    const base = join(this.deps.root, 'suite-jobs');
    let n = 0;
    try {
      for (const d of readdirSync(base, { withFileTypes: true })) {
        if (!d.isDirectory() || this.inflight.has(d.name)) continue;
        const dir = join(base, d.name);
        if (existsSync(join(dir, 'started.json')) && !existsSync(join(dir, 'result.json'))) {
          rmSync(join(dir, 'checkout'), { recursive: true, force: true });
          n++;
        }
      }
    } catch {
      // no folder yet
    }
    return n;
  }

  private async waitIdle(): Promise<void> {
    const sleep = this.deps.sleep ?? defaultSleep;
    while (this.deps.busy() && !this.deps.signal?.aborted) await sleep(SUITE_JOB_IDLE_POLL_MS);
  }

  private send(p: SuiteJobProgressPayload): void {
    try {
      this.deps.send?.('suite.progress', p);
    } catch {
      // best effort
    }
  }

  private async execute(p: SuiteJobPayload): Promise<SuiteJobResult> {
    const now = this.deps.now ?? Date.now;
    const ctl = new AbortController();
    this.controllers.set(p.jobId, ctl);
    const onAbort = () => ctl.abort();
    this.deps.signal?.addEventListener('abort', onAbort);
    let waited = 0;
    const idle = async () => {
      const t = now();
      await this.waitIdle();
      waited += Math.max(0, now() - t);
    };
    await idle();
    const started = now();
    const dir = this.dir(p.jobId);
    mkdirSync(join(dir, 'batches'), { recursive: true });
    const attemptStarted = readJson<{ at?: number }>(join(dir, 'started.json'));
    writeJson(join(dir, 'started.json'), {
      at: attemptStarted?.at ?? started,
      remote: p.repo.remoteUrlNormalized,
      commit: p.commit,
      attempt: p.attempt,
    });
    this.send({ jobId: p.jobId, phase: 'started' });
    // the overall timeout counts running time of this attempt only (waiting for an idle workstation does not count)
    const deadline = () => started + waited + p.jobTimeoutMin * 60_000;
    const timedOutNow = () => now() >= deadline();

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
    try {
      return await this.runInCheckout(p, co, {
        started,
        now,
        deadline,
        timedOutNow,
        idle,
        signal: ctl.signal,
      });
    } finally {
      this.deps.signal?.removeEventListener('abort', onAbort);
      await co.cleanup().catch(() => undefined);
      this.prune();
    }
  }

  private async runInCheckout(
    p: SuiteJobPayload,
    co: { path: string; commit: string },
    c: {
      started: number;
      now: () => number;
      deadline: () => number;
      timedOutNow: () => boolean;
      idle: () => Promise<void>;
      signal: AbortSignal;
    },
  ): Promise<SuiteJobResult> {
    const dir = this.dir(p.jobId);
    const logDir = join(this.deps.logsDir, 'suite-jobs', p.jobId);
    mkdirSync(logDir, { recursive: true });
    const commit = co.commit;
    const prepare: SuiteJobSummary['prepare'] = [];
    const tests: SuiteTestResult[] = [];
    const batches: SuiteBatchResult[] = [];
    const scoped: Array<{ report: RegressionScopeReport; catalog: RegressionCatalog }> = [];
    const commandAreas: { ran: string[]; off: string[] } = { ran: [], off: [] };
    const dockerOff = this.deps.dockerOff();
    const dockerReason = !p.allowDocker
      ? 'not run: no Docker (the project does not allow Docker)'
      : dockerOff.length
        ? `not run: no Docker (this computer: ${dockerOff.join(', ')})`
        : null;
    let seqBase = 0;
    let noSuite = false;
    const finish = (status: SuiteJobStatus, extra?: { reason?: string }): SuiteJobResult => {
      const counts = countSuiteTests(tests);
      const notRun = this.notRunList(tests);
      const scopeReport = this.mergeScope(p, scoped, commandAreas);
      const base = {
        status,
        counts,
        batches,
        docker: { available: dockerReason === null },
        scopeReport,
      };
      const nothingRan = noSuite ? null : nothingCouldRunReason(base);
      let verdict = suiteJobVerdict(base, { noSuite });
      if (prepare.some((s) => s.status === 'failed') && verdict === 'passed') verdict = 'incomplete';
      const now = c.now();
      const summary: SuiteJobSummary = {
        jobId: p.jobId,
        commit,
        branch: p.branch,
        status,
        verdict,
        wallMs: Math.max(0, now - c.started),
        startedAt: c.started,
        finishedAt: now,
        counts,
        batches,
        notRun,
        excluded: scopeReport
          ? renderExcludedSection(scopeReport)
              .slice(0, 200)
              .map((line) => ({ name: 'excluded', reason: line.replace(/^- /, '').slice(0, 300) }))
          : p.excluded.map((x) => ({ name: x.name, reason: x.reason })),
        ...(scopeReport ? { scopeReport } : {}),
        ...(scoped[0] ? { catalog: scoped[0].catalog } : {}),
        docker: { available: dockerReason === null, reason: dockerReason },
        prepare,
      };
      writeJson(join(dir, 'tests.json'), tests);
      writeJson(join(dir, 'summary.json'), summary);
      const sha = createHash('sha256')
        .update(readFileSync(join(dir, 'tests.json')))
        .digest('hex');
      const order = { failed: 0, timed_out: 1, not_run: 2, skipped: 3, passed: 4 } as const;
      const bad = tests
        .filter((t) => t.status !== 'passed' && t.status !== 'skipped')
        .sort((a, b) => order[a.status] - order[b.status])
        .slice(0, SUITE_JOB_FAILURES_MAX);
      return {
        jobId: p.jobId,
        status: status === 'timed_out' ? 'timed_out' : 'done',
        commit,
        reason: extra?.reason
          ? mask(extra.reason).slice(0, 500)
          : nothingRan
            ? mask(nothingRan).slice(0, 500)
            : null,
        reasonKind: null,
        summary,
        tests: bad,
        resultsSha256: sha,
      };
    };

    const cancelled = () => (c.signal.aborted ? this.notRun(p, 'cancelled', 'the job was cancelled') : null);

    // ---- prepare: install, then build
    this.send({ jobId: p.jobId, phase: 'preparing' });
    const pt = c.now();
    const prep = await this.deps
      .prepare({ worktree: co.path, ...(p.projectPath ? { projectPath: p.projectPath } : {}) })
      .catch((err) => ({ ok: false, problem: errText(err) }));
    prepare.push({
      step: 'install dependencies',
      status: prep.ok ? 'ok' : 'failed',
      durationMs: Math.max(0, c.now() - pt),
      reason: prep.ok ? null : mask(prep.problem ?? 'unknown').slice(0, 500),
    });

    // a declared end-to-end suite whose folder holds a Playwright config is batched by project, the rest runs whole
    const declared = p.suites.map((s): SuiteJobE2eSuite => {
      if (s.kind !== 'command' || !isSafeRelativeDir(s.cwd)) return s;
      const f = PLAYWRIGHT_CONFIGS.find((n) => existsSync(join(co.path, s.cwd, n)));
      return f ? { ...s, kind: 'playwright', playwrightConfig: f } : s;
    });
    const suites = declared.length ? declared : await this.detectSuites(co.path);
    if (suites.length === 0) {
      noSuite = true;
      return finish('done', { reason: 'the repository has no end-to-end suite' });
    }

    let buildFailed: string | null = prep.ok
      ? null
      : `dependencies were not installed: ${prep.problem ?? 'unknown'}`;
    if (prep.ok) {
      const first = suites[0] as SuiteJobE2eSuite;
      const buildArgv = first.prepareCmd?.length
        ? first.prepareCmd
        : hasBuildScript(co.path)
          ? pmRunArgv(co.path, 'build')
          : null;
      if (buildArgv) {
        const bt = c.now();
        const r = await this.deps.exec({
          key: `${p.jobId.slice(0, 8)}-build`,
          cwd: co.path,
          argv: buildArgv,
          runsIn: 'sandbox',
          env: {},
          timeoutMs: BUILD_TIMEOUT_MIN * 60_000,
          signal: c.signal,
        });
        this.writeLog(logDir, 'build', r.output);
        const ok = r.exitCode === 0 && !r.timedOut && !r.aborted && !r.spawnError;
        prepare.push({
          step: buildArgv.join(' '),
          status: ok ? 'ok' : 'failed',
          durationMs: Math.max(0, c.now() - bt),
          reason: ok
            ? null
            : `exit ${r.exitCode ?? 'none'}${r.timedOut ? ' (timed out)' : ''}: ${tailLines(r.output, 3).join(' | ')}`.slice(
                0,
                500,
              ),
        });
        if (!ok) buildFailed = `the build failed: ${prepare[prepare.length - 1]?.reason}`;
      } else prepare.push({ step: 'build', status: 'skipped', durationMs: 0, reason: null });
    }
    const aborted0 = cancelled();
    if (aborted0) return aborted0;

    for (const suite of suites) {
      if (!isSafeRelativeDir(suite.cwd)) {
        tests.push(
          this.syntheticTest(suite, commit, seqBase, 'not_run', 'the folder must stay inside the repository'),
        );
        seqBase++;
        continue;
      }
      const cwd = resolve(co.path, suite.cwd);
      if (buildFailed) {
        const r = this.syntheticTest(suite, commit, seqBase, 'not_run', buildFailed);
        tests.push(r);
        batches.push(this.syntheticBatch(seqBase, suite.name, 'not_run', buildFailed));
        seqBase++;
        continue;
      }
      if (p.scope && suite.kind === 'command') {
        // a non-Playwright suite is one area: it runs whole, or not at all
        const off =
          !p.scope.e2e || p.scope.e2eAreasOff.some((x) => x.toLowerCase() === suite.name.toLowerCase());
        if (off) {
          commandAreas.off.push(suite.name);
          continue;
        }
        commandAreas.ran.push(suite.name);
      }
      const res =
        suite.kind === 'command'
          ? await this.runCommandSuite(p, suite, cwd, commit, seqBase, c, logDir)
          : await this.runPlaywrightSuite(p, suite, cwd, co.path, commit, seqBase, c, logDir, dockerReason);
      tests.push(...res.tests);
      batches.push(...res.batches);
      const resScope = (res as { scope?: { report: RegressionScopeReport; catalog: RegressionCatalog } })
        .scope;
      if (resScope) scoped.push(resScope);
      seqBase += Math.max(1, res.batches.length);
      if (c.signal.aborted) break;
    }
    const aborted1 = cancelled();
    if (aborted1) return aborted1;
    const timedOut = c.timedOutNow() || batches.some((b) => b.reason?.startsWith('the job timed out'));
    return finish(
      timedOut ? 'timed_out' : 'done',
      timedOut ? { reason: `the job timed out after ${p.jobTimeoutMin} min` } : undefined,
    );
  }

  private async detectSuites(checkout: string): Promise<SuiteJobE2eSuite[]> {
    for (const dir of ['e2e', 'tests/e2e', '.']) {
      for (const f of PLAYWRIGHT_CONFIGS)
        if (existsSync(join(checkout, dir, f)))
          return [{ name: 'e2e', cwd: dir, kind: 'playwright', playwrightConfig: f }];
    }
    return [];
  }

  private writeLog(logDir: string, name: string, output: string): void {
    try {
      writeFileSync(join(logDir, `${slugOf(name)}.log`), mask(output));
    } catch {
      // a convenience
    }
  }

  private syntheticTest(
    suite: SuiteJobE2eSuite,
    commit: string,
    batch: number,
    status: 'passed' | 'failed' | 'not_run',
    reason: string,
  ): SuiteTestResult {
    return {
      suite: suite.name,
      project: suite.name,
      file: suite.cwd,
      title: suite.name,
      status,
      durationMs: 0,
      batch,
      commit,
      ...(status === 'not_run' ? { notRunReason: mask(reason).slice(0, 200) } : {}),
    };
  }
  private syntheticBatch(
    seq: number,
    suite: string,
    status: SuiteBatchStatus,
    reason: string,
  ): SuiteBatchResult {
    return {
      seq,
      suite,
      targets: [suite],
      runProjects: [suite],
      runsIn: 'sandbox',
      status,
      reason: mask(reason).slice(0, 500),
      startedAt: null,
      durationMs: 0,
      counts: { ...emptySuiteCounts(), notRun: 1, total: 1 },
      logTail: [],
    };
  }

  private notRunList(tests: SuiteTestResult[]): SuiteNotRun[] {
    const m = new Map<string, SuiteNotRun>();
    for (const t of tests) {
      if (t.status !== 'not_run') continue;
      const reason = t.notRunReason ?? 'did not run';
      const k = `${t.project}\u0000${reason}`;
      const cur = m.get(k) ?? { what: t.project, reason, tests: 0 };
      cur.tests++;
      m.set(k, cur);
    }
    return [...m.values()].slice(0, 200);
  }

  private async runCommandSuite(
    p: SuiteJobPayload,
    suite: SuiteJobE2eSuite,
    cwd: string,
    commit: string,
    seq: number,
    c: {
      now: () => number;
      timedOutNow: () => boolean;
      deadline: () => number;
      idle: () => Promise<void>;
      signal: AbortSignal;
    },
    logDir: string,
  ): Promise<{ tests: SuiteTestResult[]; batches: SuiteBatchResult[] }> {
    if (!suite.cmd?.length) {
      return {
        tests: [this.syntheticTest(suite, commit, seq, 'not_run', 'the suite has no command')],
        batches: [this.syntheticBatch(seq, suite.name, 'not_run', 'the suite has no command')],
      };
    }
    if (c.timedOutNow()) {
      const why = `the job timed out after ${p.jobTimeoutMin} min`;
      return {
        tests: [this.syntheticTest(suite, commit, seq, 'not_run', why)],
        batches: [this.syntheticBatch(seq, suite.name, 'not_run', why)],
      };
    }
    await c.idle();
    const t0 = c.now();
    const budget = Math.min(c.deadline() - t0, (suite.timeoutMin ?? 60) * 60_000);
    const r = await this.deps.exec({
      key: `${p.jobId.slice(0, 8)}-cmd${seq}`,
      cwd,
      argv: suite.cmd,
      runsIn: 'sandbox',
      env: {},
      runId: `${p.jobId.slice(0, 8)}${seq}`,
      timeoutMs: Math.max(1000, budget),
      signal: c.signal,
    });
    this.writeLog(logDir, `batch-${seq}`, r.output);
    const ok = r.exitCode === 0 && !r.timedOut && !r.aborted;
    const status: SuiteBatchStatus = ok ? 'passed' : r.timedOut ? 'timed_out' : 'failed';
    const test: SuiteTestResult = {
      ...this.syntheticTest(suite, commit, seq, ok ? 'passed' : 'failed', ''),
      status: ok ? 'passed' : r.timedOut ? 'timed_out' : 'failed',
      durationMs: Math.max(0, c.now() - t0),
      ...(ok
        ? {}
        : {
            message: tailLines(r.output, 10).join('\n').slice(0, SUITE_JOB_MESSAGE_MAX),
            logTail: tailLines(r.output),
          }),
    };
    return {
      tests: [test],
      batches: [
        {
          ...this.syntheticBatch(seq, suite.name, status, ok ? '' : `exit ${r.exitCode ?? 'none'}`),
          reason: ok ? null : `exit ${r.exitCode ?? 'none'}${r.timedOut ? ' (timed out)' : ''}`,
          startedAt: t0,
          durationMs: test.durationMs,
          counts: countSuiteTests([test]),
          logTail: tailLines(r.output, 10),
        },
      ],
    };
  }

  private async runPlaywrightSuite(
    p: SuiteJobPayload,
    suite: SuiteJobE2eSuite,
    cwd: string,
    checkout: string,
    commit: string,
    seq0: number,
    c: {
      now: () => number;
      timedOutNow: () => boolean;
      deadline: () => number;
      idle: () => Promise<void>;
      signal: AbortSignal;
    },
    logDir: string,
    dockerReason: string | null,
  ): Promise<{
    tests: SuiteTestResult[];
    batches: SuiteBatchResult[];
    scope?: { report: RegressionScopeReport; catalog: RegressionCatalog };
  }> {
    const dir = this.dir(p.jobId);
    const work = join(checkout, '.suite-job');
    mkdirSync(work, { recursive: true });
    const reporter = join(work, 'list-reporter.mjs');
    writeFileSync(reporter, LIST_REPORTER);
    const pm = pmExecArgv(checkout, cwd);
    const cfg = suite.playwrightConfig ?? 'playwright.config.ts';
    const listOut = join(work, 'listing.json');
    const list = await this.deps.exec({
      key: `${p.jobId.slice(0, 8)}-list`,
      cwd,
      argv: [...pm, 'playwright', 'test', '-c', cfg, '--list', `--reporter=${reporter}`],
      runsIn: 'sandbox',
      env: { SUITE_LIST_OUT: listOut },
      timeoutMs: LIST_TIMEOUT_MIN * 60_000,
      signal: c.signal,
    });
    this.writeLog(logDir, 'list', list.output);
    const raw = readJson<{
      metadata?: { dockerProjects?: unknown };
      projects?: SuiteListing['projects'];
      tests?: SuiteListing['tests'];
    }>(listOut);
    if (!raw?.projects || !raw.tests) {
      const why =
        `the tests could not be listed: exit ${list.exitCode ?? 'none'}: ${tailLines(list.output, 3).join(' | ')}`.slice(
          0,
          480,
        );
      return {
        tests: [this.syntheticTest(suite, commit, seq0, 'not_run', why)],
        batches: [this.syntheticBatch(seq0, suite.name, 'not_run', why)],
      };
    }
    const listing: SuiteListing = {
      projects: raw.projects.slice(0, 500),
      tests: raw.tests.slice(0, 5000).map((t) => ({ ...t, title: t.title.slice(0, 300) })),
    };
    const metaDocker = Array.isArray(raw.metadata?.dockerProjects)
      ? (raw.metadata.dockerProjects as unknown[]).filter((x): x is string => typeof x === 'string')
      : [];
    const dockerProjects = suite.dockerProjects ?? metaDocker;
    const planFile = join(dir, 'plan.json');
    const scopeFile = join(dir, `scope-${seq0}.json`);
    let plan = p.resume ? readJson<ReturnType<typeof planSuiteBatches>>(planFile) : null;
    let scoped = p.resume
      ? readJson<{ report: RegressionScopeReport; catalog: RegressionCatalog }>(scopeFile)
      : null;
    if (!plan) {
      let projects: readonly string[] | null = suite.projects ?? null;
      if (p.scope) {
        const catalog = catalogFromListing(listing, {
          repoId: p.repo.id,
          commit,
          listedAt: new Date(c.now()).toISOString(),
          dockerProjects,
        });
        const availability = await (this.deps.probe ?? probeAvailability)(catalog.areas, dockerReason);
        const rp = planRegression(p.scope, catalog, availability, this.serverExclusions(p));
        scoped = { report: rp.report, catalog };
        writeJson(scopeFile, scoped);
        // an allow-list the suite itself declares narrows the scope further
        projects = projects ? rp.projects.filter((n) => projects?.includes(n)) : rp.projects;
      }
      plan = planSuiteBatches(listing, {
        batchTargetMin: p.batchTargetMin,
        dockerProjects,
        projects,
      });
      writeJson(planFile, plan);
    }
    const of = plan.batches.length;
    this.send({
      jobId: p.jobId,
      phase: 'planned',
      batch: { seq: 0, of, targets: plan.batches.flatMap((b) => b.targets).slice(0, 200) },
    });
    const closureOf = (name: string) => {
      const b = plan.batches.find((x) => x.targets.includes(name));
      return b?.runProjects ?? [name];
    };
    const tests: SuiteTestResult[] = [];
    const results: SuiteBatchResult[] = [];
    for (const b of plan.batches) {
      const seq = seq0 + b.seq;
      const batchFile = join(dir, 'batches', `${seq}.json`);
      const done = p.resume ? readJson<BatchFile>(batchFile) : null;
      if (done) {
        tests.push(...done.tests);
        results.push(done.result);
        continue;
      }
      const listed = listing.tests.filter((t) => b.targets.includes(t.project));
      const finishBatch = (
        status: SuiteBatchStatus,
        reason: string | null,
        rows: SuiteTestResult[],
        extra: { startedAt: number | null; durationMs: number; logTail: string[] },
      ) => {
        const result: SuiteBatchResult = {
          seq,
          suite: suite.name,
          targets: b.targets,
          runProjects: b.runProjects,
          runsIn: b.runsIn,
          status,
          reason: reason ? mask(reason).slice(0, 500) : null,
          startedAt: extra.startedAt,
          durationMs: extra.durationMs,
          counts: countSuiteTests(rows),
          logTail: extra.logTail,
        };
        writeJson(batchFile, { result, tests: rows } satisfies BatchFile);
        tests.push(...rows);
        results.push(result);
        this.send({
          jobId: p.jobId,
          phase: 'batch_finished',
          batch: { seq, of, targets: b.targets, status },
          counts: countSuiteTests([...tests]),
        });
      };
      const skipAll = (status: SuiteBatchStatus, reason: string) =>
        finishBatch(
          status,
          reason,
          classifyPlaywrightReport({
            suite: suite.name,
            commit,
            batch: seq,
            targets: b.targets,
            listed,
            report: null,
            batchTimedOut: false,
            noReportReason: reason,
            mask,
          }),
          { startedAt: null, durationMs: 0, logTail: [] },
        );
      if (c.signal.aborted) {
        skipAll('not_run', 'the job was cancelled');
        continue;
      }
      if (c.timedOutNow()) {
        skipAll('not_run', `the job timed out after ${p.jobTimeoutMin} min`);
        continue;
      }
      if (b.runsIn === 'docker' && dockerReason) {
        skipAll('not_run', dockerReason);
        continue;
      }
      await c.idle();
      const t0 = c.now();
      this.send({ jobId: p.jobId, phase: 'batch_started', batch: { seq, of, targets: b.targets } });
      const outDir = join(work, `batch-${seq}`);
      rmSync(outDir, { recursive: true, force: true });
      mkdirSync(outDir, { recursive: true });
      const reportFile = join(outDir, 'results.json');
      const estMin = Math.ceil((3 * b.estMs) / 60_000);
      const budgetMs = Math.max(
        1000,
        Math.min(c.deadline() - t0, Math.max(suite.timeoutMin ?? DEFAULT_BATCH_TIMEOUT_MIN, estMin) * 60_000),
      );
      const jobBound =
        c.deadline() - t0 <= Math.max(suite.timeoutMin ?? DEFAULT_BATCH_TIMEOUT_MIN, estMin) * 60_000;
      const r = await this.deps.exec({
        key: `${p.jobId.slice(0, 8)}-b${seq}`,
        cwd,
        argv: [
          ...pm,
          'playwright',
          'test',
          '-c',
          cfg,
          ...b.runProjects.map((x) => `--project=${x}`),
          '--reporter=line,json',
          '--output',
          join(outDir, 'test-results'),
        ],
        runsIn: b.runsIn,
        env: {
          PLAYWRIGHT_JSON_OUTPUT_FILE: reportFile,
          AOM_E2E_RESULTS: outDir,
          CI: '1',
          ...(p.targetUrl ? { AOM_TARGET_URL: p.targetUrl } : {}),
        },
        runId: `${p.jobId.slice(0, 8)}${seq}`,
        timeoutMs: budgetMs,
        signal: c.signal,
      });
      this.writeLog(logDir, `batch-${seq}`, r.output);
      const durationMs = Math.max(0, c.now() - t0);
      const rep = readJson<unknown>(reportFile);
      const report = rep ? parsePlaywrightJson(rep) : null;
      // only the target projects count, a dependency re-run is a prerequisite
      const timedOut = r.timedOut;
      const crashed = !report;
      const reason = crashed
        ? timedOut
          ? jobBound && c.timedOutNow()
            ? `the job timed out after ${p.jobTimeoutMin} min`
            : `the batch timed out after ${Math.round(budgetMs / 60_000)} min`
          : `crashed: exit ${r.exitCode ?? 'none'}${r.spawnError ? ` (${r.spawnError})` : ''}, no report`
        : timedOut
          ? jobBound && c.timedOutNow()
            ? `the job timed out after ${p.jobTimeoutMin} min`
            : `the batch timed out after ${Math.round(budgetMs / 60_000)} min`
          : null;
      const rows = classifyPlaywrightReport({
        suite: suite.name,
        commit,
        batch: seq,
        targets: b.targets,
        listed,
        report,
        batchTimedOut: timedOut,
        noReportReason: crashed ? (timedOut ? (reason ?? 'timed out') : 'the batch crashed') : 'did not run',
        mask,
        closureOf,
      });
      const counts = countSuiteTests(rows);
      const status: SuiteBatchStatus = timedOut
        ? 'timed_out'
        : crashed || counts.failed > 0 || counts.notRun > 0 || counts.timedOut > 0
          ? 'failed'
          : counts.total > 0 && counts.skipped === counts.total
            ? 'skipped'
            : 'passed';
      finishBatch(status, status === 'passed' ? null : (reason ?? summaryReason(counts)), rows, {
        startedAt: t0,
        durationMs,
        logTail: tailLines(r.output, 10),
      });
    }
    return { tests, batches: results, ...(scoped ? { scope: scoped } : {}) };
  }

  /** One scope report for the whole job: the suites' reports, command suites and the server's rows. */
  private mergeScope(
    p: SuiteJobPayload,
    scoped: Array<{ report: RegressionScopeReport }>,
    commandAreas: { ran: string[]; off: string[] },
  ): RegressionScopeReport | undefined {
    if (!p.scope) return undefined;
    const server = this.serverExclusions(p);
    const reports = scoped.map((x) => x.report);
    return RegressionScopeReportSchema.parse({
      scope: p.scope,
      ran: [
        ...reports.flatMap((r) => r.ran),
        ...commandAreas.ran.map((name) => ({ part: 'e2e' as const, name })),
      ],
      ranAsSetup: reports.flatMap((r) => r.ranAsSetup),
      excluded: [
        ...reports.flatMap((r) => r.excluded),
        ...commandAreas.off.map((name) => ({
          part: 'e2e' as const,
          name,
          reason: 'off_in_setting' as const,
          selected: false,
        })),
        ...server,
      ]
        .filter((x, i, all) => all.findIndex((y) => JSON.stringify(y) === JSON.stringify(x)) === i)
        .slice(0, 500),
    });
  }

  /** The exclusions the server worked out itself (unit suites), as scope rows. */
  private serverExclusions(p: SuiteJobPayload): RegressionExclusion[] {
    return p.excluded
      .filter((x) => x.part && x.reasonKind)
      .map((x) => ({
        part: x.part as RegressionExclusion['part'],
        name: x.name,
        reason: x.reasonKind as RegressionExclusion['reason'],
        selected: x.selected ?? false,
      }));
  }

  /** Keeps the latest job folders only. */
  private prune(): void {
    try {
      const base = join(this.deps.root, 'suite-jobs');
      const dirs = readdirSync(base, { withFileTypes: true })
        .filter((d) => d.isDirectory() && !this.inflight.has(d.name) && d.name.match(/^[0-9a-f-]{36}$/i))
        .map((d) => ({ name: d.name, t: statSync(join(base, d.name)).mtimeMs }))
        .sort((a, b) => a.t - b.t);
      for (const d of dirs.slice(0, Math.max(0, dirs.length - KEEP_JOBS))) {
        rmSync(join(base, d.name), { recursive: true, force: true });
        rmSync(join(this.deps.logsDir, 'suite-jobs', d.name), { recursive: true, force: true });
      }
    } catch {
      // best effort
    }
  }
}

function summaryReason(c: SuiteCounts): string {
  return `${c.failed} failed, ${c.notRun} not run, ${c.timedOut} timed out`;
}

function hasBuildScript(checkout: string): boolean {
  const pkg = readJson<{ scripts?: Record<string, unknown> }>(join(checkout, 'package.json'));
  return typeof pkg?.scripts?.build === 'string';
}
