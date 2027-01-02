import { spawn as nodeSpawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  CI_JOB_TIMEOUT_MIN_DEFAULT,
  CI_LOG_TAIL_BYTES,
  CI_LOG_TAIL_LINES,
  CI_PASSED_TAIL_LINES,
  CI_TEST_FILES_MAX,
  type CiDefinition,
  type CiJob,
  type CiJobResult,
  type CiStepResult,
  type CiTestFile,
  isCiReservedEnv,
  isSafeRelativeDir,
  mergeTestFiles,
  parseTestFileResults,
} from '@aom/shared';
import { stripAnsi } from '../checks/attribute.ts';
import { type CheckLaunch, capture, MISSING_TOOL } from '../checks/run.ts';
import { redactSecrets } from '../secrets/redact.ts';
import { workspacePackages } from './workspace-packages.ts';

/** An install that needed the network the sandbox does not have: the workstation lacks a package, the code is not at fault. */
export const OFFLINE_INSTALL =
  /ERR_PNPM_NO_OFFLINE_META|ERR_PNPM_NO_OFFLINE_TARBALL|ENOTCACHED|EAI_AGAIN|getaddrinfo/;

/**
 * A job's or step's own variables without the names the runner manages (LD_*, BASH_ENV, GIT_*, and every glibc name of
 * `isGlibcUnsafeEnv`, the same list the deploy env strips, …). These variables reach only the sandbox (bwrap `--setenv` over fd 3), never the
 * host process; this is a second line of defence for a definition that skipped validation. `dropped` names what was left out.
 */
export function ciOwnEnv(env: Record<string, string> | undefined): {
  env: Record<string, string>;
  dropped: string[];
} {
  const out: Record<string, string> = {};
  const dropped: string[] = [];
  for (const [k, v] of Object.entries(env ?? {})) {
    if (isCiReservedEnv(k)) dropped.push(k);
    else out[k] = v;
  }
  return { env: out, dropped };
}

export interface CiServiceForward {
  name: string;
  host: string;
  port: number;
}

export interface CiJobServices {
  env: Record<string, string>;
  forwards: CiServiceForward[];
  report: CiJobResult['services'];
  down(): Promise<void>;
  /** Drops the job's own secrets (its database password) from the redact set; called once the job result is final. */
  release?(): void;
}

export interface CiJobSecrets {
  env: Record<string, string>;
  report: CiJobResult['secrets'];
  /** Set: the job cannot run (a granted secret is not released or not stored here). */
  blocked?: string;
}

export interface CiJobsInput {
  runId: string;
  /** The detached checkout. */
  checkout: string;
  /** Re-read from the vault, its sha256 checked. */
  definition: CiDefinition;
  /** The base variables of a job (CI=true, GUILDWISE_CI_*). */
  env: (job: CiJob) => Record<string, string>;
  secretsFor: (job: CiJob) => Promise<CiJobSecrets> | CiJobSecrets;
  services: { up(job: CiJob, ix: number): Promise<CiJobServices> };
  /** RunsManager.checkLaunch with requireSandbox: true and no network. */
  launch: (
    argv: string[],
    key: string,
    o: { services: CiServiceForward[]; extraEnv: Record<string, string> },
  ) => Promise<CheckLaunch>;
  /** `<paths.logs>/ci/<runId>`. */
  logDir: string;
  signal?: AbortSignal;
  spawnImpl?: typeof nodeSpawn;
  now?: () => number;
}

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40) || 'job';

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** The masking every CI log gets before it leaves the runner: secrets redacted, ANSI escape codes stripped. */
export const maskCiLog = (text: string): string => stripAnsi(redactSecrets(text));

/** The last non-empty lines of a (masked) log, each at most 500 characters, at most `CI_LOG_TAIL_BYTES` in all. */
export function ciLogTail(text: string, maxLines: number = CI_LOG_TAIL_LINES): string[] {
  const lines = maskCiLog(text)
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.trim())
    .slice(-Math.min(maxLines, CI_LOG_TAIL_LINES))
    .map((l) => l.slice(0, 500));
  let bytes = 0;
  const out: string[] = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i] as string;
    bytes += Buffer.byteLength(l) + 1;
    if (bytes > CI_LOG_TAIL_BYTES) break;
    out.unshift(l);
  }
  return out;
}

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

/**
 * Runs a repository's CI jobs in declaration order. Each step is `bash -eo pipefail -c <run>` in the sandbox; the first
 * step that does not pass stops its job, and the next job still runs. A step gets the job's variables, then its own, and
 * runs in its own folder when it has one, else the job's. Every byte of the log goes through `redactSecrets`.
 */
export async function runCiJobs(i: CiJobsInput): Promise<CiJobResult[]> {
  const now = i.now ?? Date.now;
  const spawnImpl = i.spawnImpl ?? nodeSpawn;
  mkdirSync(i.logDir, { recursive: true, mode: 0o700 });
  const results: CiJobResult[] = [];
  const jobs = i.definition.jobs;
  for (let ix = 0; ix < jobs.length; ix++) {
    const job = jobs[ix] as CiJob;
    if (i.signal?.aborted) {
      results.push(skipped(job, 'not run: the runner stopped'));
      continue;
    }
    results.push(await runJob(i, job, ix, now, spawnImpl));
  }
  return results;
}

function skipped(job: CiJob, summary: string): CiJobResult {
  return {
    name: job.name,
    status: 'skipped',
    durationMs: 0,
    summary,
    failingStep: null,
    steps: job.steps.map((s) => ({ name: s.name, status: 'not_run', exitCode: null, durationMs: 0 })),
    logTail: [],
    logPath: null,
    services: [],
    secrets: [],
  };
}

async function runJob(
  i: CiJobsInput,
  job: CiJob,
  ix: number,
  now: () => number,
  spawnImpl: typeof nodeSpawn,
): Promise<CiJobResult> {
  const started = now();
  const logPath = join(i.logDir, `${ix}-${slug(job.name)}.log`);
  writeFileSync(logPath, '', { mode: 0o600 });
  let logText = '';
  const log = (text: string) => {
    const masked = redactSecrets(text);
    logText += masked;
    appendFileSync(logPath, masked);
  };
  const steps: CiStepResult[] = job.steps.map((s) => ({
    name: s.name,
    status: 'not_run',
    exitCode: null,
    durationMs: 0,
  }));
  const result: CiJobResult = {
    name: job.name,
    status: 'passed',
    durationMs: 0,
    summary: 'passed',
    failingStep: null,
    steps,
    logTail: [],
    logPath,
    services: [],
    secrets: [],
  };
  // per-test-file results read from each step's output (evidence for the regression's CI comparison)
  const stepFiles: CiTestFile[] = [];
  let filesComplete = true;
  let filesSeen = false;
  let packages: Record<string, string> | null = null;
  const readTestFiles = (output: string, folder: string) => {
    packages ??= workspacePackages(i.checkout);
    const parsed = parseTestFileResults(output, { cwd: folder, packages });
    if (parsed.files.length || parsed.complete) filesSeen = true;
    if (!parsed.complete && parsed.files.length) filesComplete = false;
    stepFiles.push(...parsed.files);
  };
  const finish = (): CiJobResult => {
    if (stepFiles.length || filesSeen) {
      const merged = mergeTestFiles(stepFiles);
      result.testFiles = merged.slice(0, CI_TEST_FILES_MAX);
      result.testFilesComplete = filesComplete && merged.length <= CI_TEST_FILES_MAX;
    }
    result.durationMs = Math.max(0, Math.round(now() - started));
    result.logTail = ciLogTail(
      logText,
      result.status === 'passed' ? CI_PASSED_TAIL_LINES : CI_LOG_TAIL_LINES,
    );
    result.summary = redactSecrets(result.summary).slice(0, 500);
    return result;
  };
  const jobError = (summary: string) => {
    result.status = 'error';
    result.summary = summary;
    log(`## ${summary}\n`);
  };

  let secrets: CiJobSecrets;
  try {
    secrets = await i.secretsFor(job);
  } catch (err) {
    jobError(`could not run here: ${errText(err)}`);
    return finish();
  }
  result.secrets = secrets.report;
  if (secrets.blocked) {
    jobError(secrets.blocked);
    return finish();
  }

  const cwd = job.workdir ? resolve(i.checkout, job.workdir) : i.checkout;
  if (job.workdir && (!isSafeRelativeDir(job.workdir) || !existsSync(cwd))) {
    jobError(`could not run here: the working folder ${job.workdir} is not in the repository`);
    return finish();
  }

  let services: CiJobServices | null = null;
  try {
    const tmps = new Set<string>();
    try {
      if (job.services.length) {
        try {
          services = await i.services.up(job, ix);
          result.services = services.report;
        } catch (err) {
          jobError(`the test Postgres could not start: ${errText(err)}`);
          return finish();
        }
      }
      // job variables, then step variables (the step wins); the test Postgres URL and granted secrets always win
      const ownJobEnv = ciOwnEnv(job.env);
      if (ownJobEnv.dropped.length)
        log(`## left out: ${ownJobEnv.dropped.join(', ')} (managed by the Guildwise app)\n`);
      const jobEnv = { ...i.env(job), ...ownJobEnv.env };
      const fixedEnv = { ...(services?.env ?? {}), ...secrets.env };
      const timeoutMs = (job.timeoutMin ?? CI_JOB_TIMEOUT_MIN_DEFAULT) * 60_000;
      const deadline = now() + timeoutMs;
      const key = `ci-${i.runId.slice(0, 8)}-${ix}`;
      for (let s = 0; s < job.steps.length; s++) {
        const step = job.steps[s] as CiJob['steps'][number];
        const res = steps[s] as CiStepResult;
        const stepStart = now();
        log(`## step ${s + 1}/${job.steps.length} "${step.name}": ${step.run}\n`);
        const fail = (status: CiStepResult['status'] & CiJobResult['status'], summary: string) => {
          res.status = status;
          result.status = status;
          result.summary = summary;
          result.failingStep = { index: s, name: step.name, command: step.run };
        };
        if (i.signal?.aborted) {
          res.durationMs = 0;
          fail('error', 'stopped: the runner stopped');
          log('## stopped: the runner stopped\n');
          break;
        }
        if (deadline - now() <= 0) {
          fail('timed_out', `step ${s + 1} "${step.name}" did not start: the job's time limit was used up`);
          break;
        }
        // a step folder is relative to the repository and replaces the job folder
        const stepCwd = step.workdir ? resolve(i.checkout, step.workdir) : cwd;
        if (step.workdir && (!isSafeRelativeDir(step.workdir) || !existsSync(stepCwd))) {
          res.durationMs = 0;
          fail('error', `could not run here: the working folder ${step.workdir} is not in the repository`);
          log(`## could not run here: the working folder ${step.workdir} is not in the repository\n`);
          break;
        }
        const ownStepEnv = ciOwnEnv(step.env);
        if (ownStepEnv.dropped.length)
          log(`## left out: ${ownStepEnv.dropped.join(', ')} (managed by the Guildwise app)\n`);
        const extraEnv = { ...jobEnv, ...ownStepEnv.env, ...fixedEnv };
        let l: CheckLaunch;
        try {
          l = await i.launch(['bash', '--noprofile', '--norc', '-eo', 'pipefail', '-c', step.run], key, {
            services: services?.forwards ?? [],
            extraEnv,
          });
        } catch (err) {
          res.durationMs = Math.round(now() - stepStart);
          fail('error', `could not run here: ${errText(err)}`);
          log(`## could not run here: ${errText(err)}\n`);
          break;
        }
        if (l.tmp) tmps.add(l.tmp);
        let c: Awaited<ReturnType<typeof capture>>;
        try {
          c = await capture(l, stepCwd, Math.max(1, deadline - now()), i.signal, spawnImpl);
        } finally {
          l.forwards?.close();
        }
        res.durationMs = Math.max(0, Math.round(now() - stepStart));
        res.exitCode = c.exitCode;
        log(c.output.endsWith('\n') || !c.output ? c.output : `${c.output}\n`);
        readTestFiles(redactSecrets(c.output), step.workdir ?? job.workdir ?? '');
        if (c.capped) log('## (output cut: the rest was not kept)\n');
        if (c.spawnError) {
          fail('error', `could not run here: ${c.spawnError}`);
          log(`## could not start: ${c.spawnError}\n`);
          break;
        }
        if (c.aborted) {
          fail('error', 'stopped: the runner stopped');
          log('## stopped: the runner stopped\n');
          break;
        }
        if (c.timedOut) {
          fail(
            'timed_out',
            `step ${s + 1} "${step.name}" timed out: the job's limit is ${job.timeoutMin ?? CI_JOB_TIMEOUT_MIN_DEFAULT} min`,
          );
          log(`## timed out after ${seconds(res.durationMs)}\n`);
          break;
        }
        log(`## exit ${c.exitCode} after ${seconds(res.durationMs)}\n`);
        if (c.exitCode === 0) {
          res.status = 'passed';
          continue;
        }
        if (c.exitCode === 126 || c.exitCode === 127 || MISSING_TOOL.test(c.output)) {
          const tool = stripAnsi(c.output)
            .split(/\r?\n/)
            .find((x) => MISSING_TOOL.test(x));
          fail('error', `could not run here: ${(tool ?? `exit ${c.exitCode}`).trim().slice(0, 300)}`);
          break;
        }
        if (OFFLINE_INSTALL.test(c.output)) {
          fail(
            'error',
            `could not run here: step ${s + 1} "${step.name}" needs a package this computer does not have offline`,
          );
          break;
        }
        fail('failed', `step ${s + 1} "${step.name}" failed (exit ${c.exitCode})`);
        break;
      }
    } finally {
      if (services) {
        try {
          await services.down();
        } catch (err) {
          log(`## the test Postgres could not be removed: ${errText(err)}\n`);
        }
      }
      for (const t of tmps) rmSync(t, { recursive: true, force: true });
    }
    return finish();
  } finally {
    // after finish(): the summary and the tail are masked while the job's own secrets are still known
    try {
      services?.release?.();
    } catch {
      // a failed release never replaces the result
    }
  }
}
