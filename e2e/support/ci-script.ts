import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type CiJobResult,
  type CiRunPayload,
  type CiRunResult,
  ciRunOutcome,
} from '../../packages/shared/src/delivery/ci-run.ts';

/**
 * The scripted CI answers of the CI-gate spec. The spec writes the answer of a (repository, commit) before it pushes
 * that commit; the scripted runner host (`ci-script-host.ts`) reads it when the server's `ci.run` arrives and appends
 * one line per received command to `received.jsonl`. Pure file helpers: no server, no runner, no network.
 */

export interface ScriptedJob {
  name: string;
  status: 'passed' | 'failed';
  failingStep?: { index: number; name: string; command: string };
  logTail?: string[];
  /** The raw (unmasked) log file the scripted workstation writes for this job, as the runner's own log file. */
  log?: string;
}
export interface ScriptedAnswer {
  jobs: ScriptedJob[];
  /** Registered with the workstation's redaction before the log is read, as a CI secret value is. */
  secret?: string;
}
/** Keyed by `${repo name}@${full commit sha}`. */
export type CiAnswers = Record<string, ScriptedAnswer>;
export interface ReceivedCiRun {
  repo: string;
  commit: string;
  runId: string;
}

const ANSWERS = 'answers.json';
const RECEIVED = 'received.jsonl';

export const answerKey = (repo: string, commit: string): string => `${repo}@${commit}`;

export function readCiAnswers(dir: string): CiAnswers {
  const file = join(dir, ANSWERS);
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as CiAnswers) : {};
}

/** Merge `add` into the answers (atomic: the host may read at any time). */
export function setCiAnswers(dir: string, add: CiAnswers): void {
  mkdirSync(dir, { recursive: true });
  const next = { ...readCiAnswers(dir), ...add };
  const tmp = join(dir, `${ANSWERS}.tmp`);
  writeFileSync(tmp, JSON.stringify(next));
  renameSync(tmp, join(dir, ANSWERS));
}

export function recordReceivedCiRun(dir: string, run: ReceivedCiRun): void {
  mkdirSync(dir, { recursive: true });
  appendFileSync(join(dir, RECEIVED), `${JSON.stringify(run)}\n`);
}

/** Every `ci.run` the scripted workstation received, in arrival order. */
export function receivedCiRuns(dir: string): ReceivedCiRun[] {
  const file = join(dir, RECEIVED);
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as ReceivedCiRun);
}

/** The runner's answer to one `ci.run`, built from a scripted answer. */
export function ciRunResult(
  payload: Pick<CiRunPayload, 'runId' | 'commit' | 'sha256'>,
  a: ScriptedAnswer,
): CiRunResult {
  const jobs: CiJobResult[] = a.jobs.map((j) => {
    const failed = j.status === 'failed';
    const step = failed ? (j.failingStep ?? { index: 0, name: 'Step', command: 'true' }) : null;
    return {
      name: j.name,
      status: j.status,
      durationMs: 10,
      summary: step ? `step ${step.index + 1} "${step.name}" failed (exit 1)` : 'passed',
      failingStep: step,
      steps: step
        ? [{ name: step.name, status: 'failed', exitCode: 1, durationMs: 10 }]
        : [{ name: 'Run', status: 'passed', exitCode: 0, durationMs: 10 }],
      logTail: j.logTail ?? [],
      logPath: null,
      services: [],
      secrets: [],
    };
  });
  return {
    runId: payload.runId,
    outcome: ciRunOutcome(jobs),
    error: null,
    commit: payload.commit,
    sha256: payload.sha256,
    jobs,
    durationMs: 20,
  };
}
