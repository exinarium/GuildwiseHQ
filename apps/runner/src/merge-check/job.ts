import type { spawn as nodeSpawn } from 'node:child_process';
import { lstatSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type {
  LocalTestService,
  MergeCheckJob,
  MergeCheckResult,
  MergeCheckSuiteResult,
  MergeCheckTest,
} from '@aom/shared';
import type { CheckLaunch } from '../checks/run.ts';
import { isSafeRelativeDir, runUnitSuite, suiteLogName } from '../checks/suite-run.ts';
import { postMergeRunId, withFiles } from '../checks/units.ts';
import type { DetachedCheckout, detachedCheckout } from '../delivery/checkout.ts';
import { type GitRun, mergeOnto, pinTested } from './merge.ts';

/**
 * One merge-check job, start to end: throw-away checkout of the base commit, the card merges in order (outside the box),
 * the offline dependency install and each suite in the box (`runUnitSuite`, the after-merge run's own code), then the
 * cleanup of the checkout, the box folder and the job cgroup. Whatever happens is a result, never an exception. A job
 * over its time limit ends `timed_out` with `reasonKind: 'limit'`, never green.
 */

export interface JobCgroupLike {
  kill(): void;
  remove(): void;
  oomKilled(): boolean;
  wrap(argv: readonly string[]): string[];
}

export interface RunJobDeps {
  /** `<data>/merge-check/jobs/<jobId>`. */
  jobDir: string;
  /** Where the redacted full logs go (`<logs>/merge-check/<jobId>`). */
  logDir: string;
  findRepo(remoteUrlNormalized: string): Promise<{ localPath: string } | undefined>;
  checkout: typeof detachedCheckout;
  git: GitRun;
  /** The job's cgroup with its limits. */
  cgroup(): JobCgroupLike;
  /** The service's job limit in minutes (already clamped with the job's own). */
  jobMinutes: number;
  /** The box launch for a command (prepare or suite mode), in the job cgroup. */
  launch(o: {
    mode: 'prepare' | 'suite';
    checkout: string;
    clonePath: string;
    argv: string[];
    cwd: string;
    services: LocalTestService[];
    runId?: string;
    wrap: (argv: readonly string[]) => string[];
  }): Promise<CheckLaunch>;
  /** The shared prepare adapter (offline dependency install). */
  prepare(o: {
    worktree: string;
    projectPath?: string;
    launch: (argv: string[], key: string) => Promise<CheckLaunch>;
  }): Promise<{ ok: boolean; problem?: string }>;
  /** The declared services a suite may reach (decidePostMergeServices + allowedServices). */
  services(declared: LocalTestService[]): LocalTestService[];
  attempts: number;
  signal?: AbortSignal;
  spawnImpl?: typeof nodeSpawn;
  now?: () => number;
}

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** The argv of a test: the whole suite, or its handoff command with the named files; a reason when it cannot run. */
export function testArgv(t: MergeCheckTest): { argv: string[] } | { problem: string } {
  if (!t.files) return { argv: [...t.suite.cmd] };
  const h = t.suite.handoffCmd;
  if (!h || !h.includes('{files}')) return { problem: 'this suite has no command to run single files' };
  if (t.files.some((f) => !f || !isSafeRelativeDir(f)))
    return { problem: 'a named test file must stay inside the suite folder' };
  return { argv: withFiles(h, t.files) };
}

/** The first named file that is not a regular file in the merged checkout (a reason), or null. */
export function missingNamedFile(checkoutPath: string, t: MergeCheckTest): string | null {
  for (const f of t.files ?? []) {
    let ok = false;
    try {
      ok = lstatSync(join(checkoutPath, t.suite.cwd, f)).isFile();
    } catch {
      ok = false;
    }
    if (!ok) return `named test file not in the merged checkout: ${f}`;
  }
  return null;
}

export async function runJob(job: MergeCheckJob, deps: RunJobDeps): Promise<MergeCheckResult> {
  const now = deps.now ?? Date.now;
  const startedAt = now();
  const deadline = startedAt + deps.jobMinutes * 60_000;
  const end = (r: Partial<MergeCheckResult> & Pick<MergeCheckResult, 'status'>): MergeCheckResult => {
    const finishedAt = now();
    return {
      jobId: job.jobId,
      reason: null,
      reasonKind: null,
      tested: null,
      conflict: null,
      suites: [],
      attempts: Math.max(1, deps.attempts),
      startedAt,
      finishedAt,
      durationMs: Math.max(0, finishedAt - startedAt),
      ...r,
      ...(r.reason ? { reason: r.reason.slice(0, 500) } : {}),
    };
  };
  const boxDir = join(deps.jobDir, 'box');
  let cg: JobCgroupLike | undefined;
  let co: DetachedCheckout | undefined;
  try {
    try {
      cg = deps.cgroup();
    } catch (err) {
      return end({ status: 'not_run', reasonKind: 'unavailable', reason: `no job limits: ${errText(err)}` });
    }
    const repo = await deps.findRepo(job.repo.remoteUrlNormalized);
    try {
      co = await deps.checkout({
        findRepo: deps.findRepo,
        remoteUrlNormalized: job.repo.remoteUrlNormalized,
        branch: job.base.branch,
        commit: job.base.commit,
        dest: join(deps.jobDir, 'checkout'),
        fetchSha: true,
      });
    } catch (err) {
      return end({
        status: 'not_run',
        reasonKind: 'checkout',
        reason: `the commit could not be checked out: ${errText(err)}`,
      });
    }
    if ('refused' in co || !repo) {
      const refused = co && 'refused' in co ? co.refused : 'no_checkout';
      co = undefined;
      return end({
        status: 'not_run',
        reasonKind: 'checkout',
        reason:
          refused === 'commit_unavailable'
            ? `the commit ${job.base.commit} is not available in the workstation's clone`
            : `the workstation has no clone of ${job.repo.name} to check the commit out from`,
      });
    }
    const checkout = co;
    const merged = await mergeOnto({
      checkout: checkout.path,
      clonePath: repo.localPath,
      merges: job.merges,
      git: deps.git,
    });
    if (!merged.ok) {
      if ('conflict' in merged) return end({ status: 'conflict', conflict: merged.conflict });
      return end({ status: 'not_run', reasonKind: 'checkout', reason: merged.problem });
    }
    await pinTested(deps.git, repo.localPath, job.jobId, merged.commit);
    const tested = { base: job.base.commit, merges: merged.merges, commit: merged.commit, tree: merged.tree };
    mkdirSync(deps.logDir, { recursive: true });
    const wrap = cg.wrap.bind(cg);
    const services = deps.services(job.testServices ?? []);
    const prep = await deps
      .prepare({
        worktree: checkout.path,
        ...(job.projectPath ? { projectPath: job.projectPath } : {}),
        launch: (argv) =>
          deps.launch({
            mode: 'prepare',
            checkout: checkout.path,
            clonePath: repo.localPath,
            argv,
            cwd: '.',
            services: [],
            wrap,
          }),
      })
      .catch((err) => ({ ok: false, problem: errText(err) }));
    const prepNote = prep.ok ? '' : `dependencies were not prepared: ${prep.problem ?? 'unknown'}; `;
    const suites: MergeCheckSuiteResult[] = [];
    for (const t of job.tests) {
      if (deps.signal?.aborted) return end({ status: 'cancelled', tested, suites, reason: 'cancelled' });
      const left = deadline - now();
      if (left <= 0) return limitEnd(end, tested, suites, deps.jobMinutes);
      const a = testArgv(t);
      const files = t.files ? { files: t.files } : {};
      const problem = 'problem' in a ? a.problem : missingNamedFile(checkout.path, t);
      if ('problem' in a || problem) {
        suites.push({
          name: t.suite.name,
          outcome: 'could_not_run',
          reason: problem,
          passed: 0,
          failed: 0,
          skipped: 0,
          durationMs: 0,
          failing: [],
          outputTail: null,
          log: null,
          ...files,
        });
        continue;
      }
      const timeoutMs = Math.min(t.suite.timeoutMin * 60_000, left);
      const r = await runUnitSuite({
        launch: () =>
          deps.launch({
            mode: 'suite',
            checkout: checkout.path,
            clonePath: repo.localPath,
            argv: a.argv,
            cwd: t.suite.cwd,
            services,
            runId: postMergeRunId(job.jobId, merged.commit),
            wrap,
          }),
        checkoutPath: checkout.path,
        suite: t.suite,
        timeoutMs,
        logDir: deps.logDir,
        prepNote,
        afterTimeout: async () => cg?.kill(),
        ...(deps.signal ? { signal: deps.signal } : {}),
        ...(deps.spawnImpl ? { spawnImpl: deps.spawnImpl } : {}),
        ...(deps.now ? { now: deps.now } : {}),
      });
      const { timedOut, ...rest } = r;
      const oom = cg.oomKilled();
      suites.push({
        ...rest,
        ...(timedOut
          ? {
              outcome: 'timed_out' as const,
              reason: `the suite ran over its time limit (${Math.round(timeoutMs / 60_000)} min)`,
            }
          : {}),
        ...(oom && rest.outcome !== 'passed'
          ? {
              outcome: 'could_not_run' as const,
              reason: 'the job ran out of its memory limit (the limit is too small for this suite)',
              environment: 'memory limit',
            }
          : {}),
        log: suiteLogName(t.suite.name),
        ...files,
      });
      if (timedOut && now() >= deadline) return limitEnd(end, tested, suites, deps.jobMinutes);
    }
    if (deps.signal?.aborted) return end({ status: 'cancelled', tested, suites, reason: 'cancelled' });
    return end({ status: 'done', tested, suites });
  } catch (err) {
    return end({ status: 'not_run', reasonKind: 'runner_error', reason: errText(err) });
  } finally {
    cg?.remove();
    if (co && !('refused' in co)) await co.cleanup().catch(() => undefined);
    rmSync(boxDir, { recursive: true, force: true });
  }
}

function limitEnd(
  end: (r: Partial<MergeCheckResult> & Pick<MergeCheckResult, 'status'>) => MergeCheckResult,
  tested: MergeCheckResult['tested'],
  suites: MergeCheckSuiteResult[],
  minutes: number,
): MergeCheckResult {
  return end({
    status: 'timed_out',
    reasonKind: 'limit',
    reason: `the job ran over the service's time limit of ${minutes} min: the limit is too small for these suites, not a fault of the change`,
    tested,
    suites,
  });
}
