import { spawn as nodeSpawn } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  type IntegrationSuite,
  POST_MERGE_MESSAGE_MAX,
  POST_MERGE_OUTPUT_TAIL,
  type PostMergeSuiteResult,
} from '@aom/shared';
import { redactSecrets } from '../secrets/redact.ts';
import { stripAnsi } from './attribute.ts';
import { type CheckLaunch, capture, environmentProblem, judgeUnit } from './run.ts';
import { failingTestFiles, failingTests, unitCounts } from './units.ts';

/**
 * One unit suite on a prepared checkout: launch, capture (niced), redacted log, judgement, failing test names. Shared by
 * the after-merge run (`PostMergeRuns`) and the merge check (`merge-check/job.ts`); the caller only chooses how the
 * command is launched (the check sandbox or the merge-check box) and which argv it carries. Never throws.
 */

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** No absolute path, no `..` segment. */
export const isSafeRelativeDir = (p: string) => !p.startsWith('/') && !p.split(/[\\/]/).includes('..');

/** The log file name of a suite. */
export const suiteLogName = (suiteName: string) => `unit-${suiteName.replace(/[^A-Za-z0-9._-]+/g, '-')}.log`;

export interface UnitSuiteRun {
  /** Builds the launch of the suite command. A throw is answered `could_not_run`. */
  launch: () => Promise<CheckLaunch>;
  checkoutPath: string;
  suite: IntegrationSuite;
  timeoutMs: number;
  /** Folder for the redacted full log; null: no log file. */
  logDir: string | null;
  /** Prefix of a could-not-run reason (a failed dependency install). */
  prepNote: string;
  signal?: AbortSignal;
  spawnImpl?: typeof nodeSpawn;
  now?: () => number;
  /** Runs after a timed-out capture, before the launch cleanup (the merge check kills the job's cgroup here). */
  afterTimeout?: () => Promise<void>;
}

export async function runUnitSuite(o: UnitSuiteRun): Promise<PostMergeSuiteResult & { timedOut: boolean }> {
  const now = o.now ?? Date.now;
  const t0 = now();
  const suite = o.suite;
  const base = { name: suite.name, passed: 0, failed: 0, skipped: 0, failing: [], outputTail: null };
  const couldNot = (reason: string): PostMergeSuiteResult & { timedOut: boolean } => ({
    ...base,
    outcome: 'could_not_run',
    reason: `${o.prepNote}${reason}`.slice(0, 500),
    durationMs: Math.max(0, now() - t0),
    timedOut: false,
  });
  if (!isSafeRelativeDir(suite.cwd)) return couldNot('the folder must stay inside the repository');
  let l: CheckLaunch;
  try {
    l = await o.launch();
  } catch (err) {
    return couldNot(`the suite could not start: ${errText(err)}`);
  }
  try {
    const cap = await capture(
      l,
      resolve(o.checkoutPath, suite.cwd),
      o.timeoutMs,
      o.signal,
      o.spawnImpl ?? nodeSpawn,
      { lowPriority: true },
    );
    if (cap.timedOut && o.afterTimeout) await o.afterTimeout().catch(() => undefined);
    const out = stripAnsi(cap.output);
    if (o.logDir) {
      try {
        writeFileSync(join(o.logDir, suiteLogName(suite.name)), redactSecrets(out));
      } catch {
        // the log is a convenience
      }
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
    const timedOut = cap.timedOut === true;
    if (env || v.noRun || v.unfinished || (v.status !== 'passed' && v.status !== 'failed'))
      return {
        ...couldNot(env?.text ?? v.summary),
        environment: env?.environment ? env.environment.slice(0, 100) : null,
        passed,
        failed,
        skipped,
        outputTail: tail || null,
        durationMs,
        timedOut,
      };
    if (v.status === 'passed')
      return { ...base, outcome: 'passed', reason: null, passed, failed, skipped, durationMs, timedOut };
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
      timedOut,
    };
  } finally {
    l.forwards?.close();
    if (l.tmp) rmSync(l.tmp, { recursive: true, force: true });
  }
}
