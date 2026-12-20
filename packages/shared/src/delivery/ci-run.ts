import { z } from 'zod';
import { CiTestFileSchema, CI_TEST_FILES_MAX } from '../testing/test-file-results.ts';
import { CI_FILE_PATH } from './ci.ts';
import { DeployVaultRefSchema } from './protocol.ts';
import { SECRET_NAME } from './recipe.ts';

/**
 * A CI run: one repository's approved CI checks on one exact commit, run job by job in a workstation's sandbox. The
 * server keys results by (project, CI file, commit, definition sha256), so a result always says what it ran.
 */

/** Announced by a Linux runner that can run CI checks (bubblewrap is the only sandbox a CI step may use). */
export const CI_RUN_CAPABILITY = 'ci-run:1';
/** Announced with `ci-run:1` by a runner that reports `ci.progress started` when a CI run leaves its CI queue. */
export const CI_RUN_STARTED_CAPABILITY = 'ci-run-started:1';
/** Announced with `ci-run:1` by a runner that answers `ci.log.fetch` (the full masked log of one job of a CI run). */
export const CI_LOG_FETCH_CAPABILITY = 'ci-log-fetch:1';
/** The most of a job log sent to the browser: its end, after masking (UTF-8 bytes). */
export const CI_LOG_FETCH_MAX_BYTES = 1_048_576;
/** How long the server waits for a workstation to answer `ci.log.fetch`. */
export const CI_LOG_FETCH_TIMEOUT_MS = 15_000;
/** A job without `timeoutMin`. */
export const CI_JOB_TIMEOUT_MIN_DEFAULT = 30;
export const CI_LOG_TAIL_LINES = 200;
export const CI_LOG_TAIL_BYTES = 16_000;
/** A passed job keeps a shorter tail. */
export const CI_PASSED_TAIL_LINES = 20;

export const FULL_SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

export const CiJobStatusSchema = z.enum(['passed', 'failed', 'timed_out', 'error', 'skipped']);
export type CiJobStatus = z.infer<typeof CiJobStatusSchema>;
export const CiRunOutcomeSchema = z.enum(['passed', 'failed', 'error']);
export type CiRunOutcome = z.infer<typeof CiRunOutcomeSchema>;

export const CiStepResultSchema = z.object({
  name: z.string().max(80),
  status: z.enum(['passed', 'failed', 'timed_out', 'error', 'not_run']),
  exitCode: z.number().int().nullable(),
  durationMs: z.number().int().nonnegative(),
});
export type CiStepResult = z.infer<typeof CiStepResultSchema>;

export const CiJobResultSchema = z.object({
  name: z.string().max(60),
  status: CiJobStatusSchema,
  durationMs: z.number().int().nonnegative(),
  /** `step 2 "Test" failed (exit 1)`, `passed`, `could not run here: …`. */
  summary: z.string().max(500),
  failingStep: z
    .object({ index: z.number().int(), name: z.string().max(80), command: z.string().max(4000) })
    .nullable(),
  steps: z.array(CiStepResultSchema).max(50),
  /** The end of the job's log, masked. */
  logTail: z.array(z.string().max(500)).max(CI_LOG_TAIL_LINES),
  /** The full masked log on the workstation. */
  logPath: z.string().max(500).nullable(),
  services: z
    .array(z.object({ kind: z.literal('postgres'), version: z.string().max(4), image: z.string().max(300) }))
    .max(3),
  secrets: z
    .array(z.object({ name: z.string(), supplied: z.boolean(), reason: z.string().max(200).optional() }))
    .max(20),
  /** Per-test-file results parsed from the job's step logs (absent on an older runner). Never sent to the browser. */
  testFiles: z.array(CiTestFileSchema).max(CI_TEST_FILES_MAX).optional(),
  /** Every Vitest run in the log was read completely (its file lines add up to its summary). */
  testFilesComplete: z.boolean().optional(),
  /** Set by the server in place of `testFiles` when a result goes to the browser. */
  testFileCount: z.number().int().nonnegative().optional(),
});
export type CiJobResult = z.infer<typeof CiJobResultSchema>;

export const CiRunPayloadSchema = z.object({
  runId: z.uuid(),
  projectId: z.uuid(),
  projectKey: z.string().max(40),
  repo: z.object({
    id: z.uuid(),
    name: z.string().max(400),
    remoteUrlNormalized: z.string().max(500),
    workingBranch: z.string().max(250).nullable(),
  }),
  /** A full sha only: never a branch, never short. */
  commit: z.string().regex(FULL_SHA),
  vault: DeployVaultRefSchema,
  /** The approved vault commit (null for a local vault). */
  vaultCommit: z
    .string()
    .regex(/^[0-9a-f]{7,64}$/)
    .nullable(),
  path: z.string().regex(CI_FILE_PATH),
  /** The approved definition hash: the runner re-checks it. */
  sha256: z.string().length(64),
  grants: z.array(z.object({ job: z.string().max(60), secret: z.string().regex(SECRET_NAME) })).max(400),
});
export type CiRunPayload = z.infer<typeof CiRunPayloadSchema>;

export const CiRunResultSchema = z.object({
  runId: z.uuid(),
  outcome: CiRunOutcomeSchema,
  /** Run level: no sandbox, hash mismatch, commit unavailable, interrupted. */
  error: z.string().max(500).nullable(),
  commit: z.string().max(64),
  sha256: z.string().length(64),
  jobs: z.array(CiJobResultSchema).max(20),
  durationMs: z.number().int().nonnegative(),
});
export type CiRunResult = z.infer<typeof CiRunResultSchema>;

/** failed if any job failed or timed out; else error if any job errored; else passed (skipped jobs follow an error). */
export function ciRunOutcome(jobs: readonly Pick<CiJobResult, 'status'>[]): CiRunOutcome {
  if (jobs.some((j) => j.status === 'failed' || j.status === 'timed_out')) return 'failed';
  if (jobs.some((j) => j.status === 'error' || j.status === 'skipped')) return 'error';
  return jobs.length ? 'passed' : 'error';
}
