import { z } from 'zod';
import { LocalTestServicesSchema } from '../projects/test-services.ts';
import {
  REGRESSION_PART_LABEL,
  RegressionCatalogSchema,
  RegressionExclusionSchema,
  RegressionScopeReportSchema,
  RegressionScopeSchema,
} from '../runs/regression-scope.ts';

/**
 * The regression suite job: the runner runs a project's whole end-to-end suite in batches in a test copy of the commit,
 * outside every agent shift (docs/investigations/GWP-383-*). One schema module for the server, the runner and the web, so
 * the scope setting (GWP-384) and the CI comparison (GWP-385) read the same types.
 */

export const SUITE_JOB_CAPABILITY = 'suite-job:1';
/** The runner applies the project's "What the regression runs" scope (GWP-384). */
export const SUITE_JOB_SCOPE_CAPABILITY = 'suite-job-scope:1';
export const SUITE_TEST_STATUSES = ['passed', 'failed', 'skipped', 'not_run', 'timed_out'] as const;
export const SUITE_BATCH_STATUSES = ['passed', 'failed', 'skipped', 'not_run', 'timed_out'] as const;
export const SUITE_JOB_STATUSES = [
  'waiting',
  'running',
  'done',
  'timed_out',
  'not_run',
  'lost',
  'cancelled',
] as const;
export const SUITE_JOB_VERDICTS = ['passed', 'failed', 'incomplete', 'no_suite'] as const;
export const SUITE_JOB_TIMEOUT_MIN_DEFAULT = 240;
export const SUITE_JOB_TIMEOUT_MIN_MIN = 30;
export const SUITE_JOB_TIMEOUT_MIN_MAX = 1440;
export const SUITE_JOB_BATCH_MIN_DEFAULT = 20;
export const SUITE_JOB_FAILURES_MAX = 500;
export const SUITE_JOB_MESSAGE_MAX = 1500;
export const SUITE_JOB_LOG_TAIL_LINES = 40;
export const SUITE_JOB_MAX_ATTEMPTS = 3;
/** Final job statuses: the suite card may be claimed by a tester. */
export const SUITE_JOB_FINAL_STATUSES = ['done', 'timed_out', 'not_run', 'lost', 'cancelled'] as const;
export const isSuiteJobFinal = (status: string): boolean =>
  (SUITE_JOB_FINAL_STATUSES as readonly string[]).includes(status);

export const SuiteTestStatusSchema = z.enum(SUITE_TEST_STATUSES);
export type SuiteTestStatus = z.infer<typeof SuiteTestStatusSchema>;
export const SuiteBatchStatusSchema = z.enum(SUITE_BATCH_STATUSES);
export type SuiteBatchStatus = z.infer<typeof SuiteBatchStatusSchema>;
export const SuiteJobStatusSchema = z.enum(SUITE_JOB_STATUSES);
export type SuiteJobStatus = z.infer<typeof SuiteJobStatusSchema>;
export const SuiteJobVerdictSchema = z.enum(SUITE_JOB_VERDICTS);
export type SuiteJobVerdict = z.infer<typeof SuiteJobVerdictSchema>;

/** One test, one row: the machine-readable result the tester and the CI comparison read. */
export const SuiteTestResultSchema = z.object({
  suite: z.string().max(60),
  project: z.string().max(120),
  file: z.string().max(300),
  title: z.string().max(300),
  status: SuiteTestStatusSchema,
  durationMs: z.number().int().min(0),
  batch: z.number().int().min(0),
  commit: z.string().max(64),
  message: z.string().max(SUITE_JOB_MESSAGE_MAX).optional(),
  logTail: z.array(z.string().max(400)).max(SUITE_JOB_LOG_TAIL_LINES).optional(),
  notRunReason: z.string().max(200).optional(),
});
export type SuiteTestResult = z.infer<typeof SuiteTestResultSchema>;

export const SuiteCountsSchema = z.object({
  passed: z.number().int().min(0),
  failed: z.number().int().min(0),
  skipped: z.number().int().min(0),
  notRun: z.number().int().min(0),
  timedOut: z.number().int().min(0),
  total: z.number().int().min(0),
});
export type SuiteCounts = z.infer<typeof SuiteCountsSchema>;

export const SuiteBatchResultSchema = z.object({
  seq: z.number().int().min(0),
  suite: z.string().max(60),
  targets: z.array(z.string().max(120)).max(200),
  runProjects: z.array(z.string().max(120)).max(200),
  runsIn: z.enum(['sandbox', 'docker']),
  status: SuiteBatchStatusSchema,
  reason: z.string().max(500).nullable(),
  startedAt: z.number().nullable(),
  durationMs: z.number().int().min(0),
  counts: SuiteCountsSchema,
  logTail: z.array(z.string().max(400)).max(SUITE_JOB_LOG_TAIL_LINES),
});
export type SuiteBatchResult = z.infer<typeof SuiteBatchResultSchema>;

export const SuiteNotRunSchema = z.object({
  what: z.string().max(200),
  reason: z.string().max(300),
  tests: z.number().int().min(0),
});
export type SuiteNotRun = z.infer<typeof SuiteNotRunSchema>;

export const SuiteJobSummarySchema = z.object({
  jobId: z.uuid(),
  commit: z.string().max(64).nullable(),
  branch: z.string().max(255),
  status: SuiteJobStatusSchema,
  verdict: SuiteJobVerdictSchema,
  wallMs: z.number().int().min(0),
  startedAt: z.number().nullable(),
  finishedAt: z.number().nullable(),
  counts: SuiteCountsSchema,
  batches: z.array(SuiteBatchResultSchema).max(400),
  notRun: z.array(SuiteNotRunSchema).max(200),
  excluded: z.array(z.object({ name: z.string().max(120), reason: z.string().max(300) })).max(200),
  /** What the regression ran and left out (GWP-384); absent from an older runner. */
  scopeReport: RegressionScopeReportSchema.optional(),
  /** The areas the runner listed in this run's repository (GWP-384). */
  catalog: RegressionCatalogSchema.optional(),
  docker: z.object({ available: z.boolean(), reason: z.string().max(300).nullable() }),
  prepare: z
    .array(
      z.object({
        step: z.string().max(100),
        status: z.enum(['ok', 'failed', 'skipped']),
        durationMs: z.number().int().min(0),
        reason: z.string().max(500).nullable(),
      }),
    )
    .max(20),
});
export type SuiteJobSummary = z.infer<typeof SuiteJobSummarySchema>;

export const SuiteJobE2eSuiteSchema = z.object({
  name: z.string().max(60),
  cwd: z.string().max(300),
  kind: z.enum(['playwright', 'command']),
  cmd: z.array(z.string().max(400)).max(40).optional(),
  playwrightConfig: z.string().max(300).optional(),
  prepareCmd: z.array(z.string().max(400)).max(40).optional(),
  timeoutMin: z.number().int().min(1).max(600).optional(),
  /** Restricts the targets (GWP-384); null or absent: every project. */
  projects: z.array(z.string().max(120)).max(200).nullable().optional(),
  dockerProjects: z.array(z.string().max(120)).max(200).optional(),
});
export type SuiteJobE2eSuite = z.infer<typeof SuiteJobE2eSuiteSchema>;

export const SuiteJobPayloadSchema = z.object({
  jobId: z.uuid(),
  cardId: z.uuid(),
  projectId: z.uuid(),
  projectKey: z.string().max(40),
  repo: z.object({ id: z.uuid(), name: z.string().max(400), remoteUrlNormalized: z.string().max(1000) }),
  branch: z.string().max(255),
  commit: z.string().max(64).nullable(),
  resume: z.boolean().default(false),
  attempt: z.number().int().min(1).default(1),
  jobTimeoutMin: z.number().int().min(1).max(SUITE_JOB_TIMEOUT_MIN_MAX),
  batchTargetMin: z.number().int().min(1).max(240).default(SUITE_JOB_BATCH_MIN_DEFAULT),
  targetUrl: z.string().max(500).optional(),
  allowDocker: z.boolean().default(false),
  testServices: LocalTestServicesSchema.default([]),
  projectPath: z.string().max(300).optional(),
  suites: z.array(SuiteJobE2eSuiteSchema).max(10).default([]),
  /** The server's exclusions (unit suites, ...): `name`/`reason` stay readable by an older runner. */
  excluded: z
    .array(
      z.object({
        name: z.string().max(120),
        reason: z.string().max(300),
        part: RegressionExclusionSchema.shape.part.optional(),
        reasonKind: RegressionExclusionSchema.shape.reason.optional(),
        selected: z.boolean().optional(),
      }),
    )
    .max(200)
    .default([]),
  /** What the regression runs (the card's snapshot); absent from an older server: every area runs. */
  scope: RegressionScopeSchema.optional(),
});
export type SuiteJobPayload = z.infer<typeof SuiteJobPayloadSchema>;

export const SuiteJobResultSchema = z.object({
  jobId: z.uuid(),
  status: z.enum(['done', 'timed_out', 'not_run']),
  commit: z.string().max(64).nullable(),
  reason: z.string().max(500).nullable(),
  reasonKind: z.enum(['checkout', 'interrupted', 'runner_error', 'cancelled']).nullable(),
  summary: SuiteJobSummarySchema.nullable(),
  tests: z.array(SuiteTestResultSchema).max(SUITE_JOB_FAILURES_MAX),
  resultsSha256: z.string().max(64).nullable(),
});
export type SuiteJobResult = z.infer<typeof SuiteJobResultSchema>;

export const SuiteJobProgressPhaseSchema = z.enum([
  'started',
  'preparing',
  'planned',
  'batch_started',
  'batch_finished',
  'waiting',
  'resumed',
]);
export const SuiteJobProgressPayloadSchema = z.object({
  jobId: z.uuid(),
  phase: SuiteJobProgressPhaseSchema,
  batch: z
    .object({
      seq: z.number().int().min(0),
      of: z.number().int().min(0),
      targets: z.array(z.string().max(120)).max(200),
      status: SuiteBatchStatusSchema.optional(),
    })
    .optional(),
  counts: SuiteCountsSchema.optional(),
});
export type SuiteJobProgressPayload = z.infer<typeof SuiteJobProgressPayloadSchema>;

export const emptySuiteCounts = (): SuiteCounts => ({
  passed: 0,
  failed: 0,
  skipped: 0,
  notRun: 0,
  timedOut: 0,
  total: 0,
});

export function countSuiteTests(tests: ReadonlyArray<{ status: SuiteTestStatus }>): SuiteCounts {
  const c = emptySuiteCounts();
  for (const t of tests) {
    c.total++;
    if (t.status === 'passed') c.passed++;
    else if (t.status === 'failed') c.failed++;
    else if (t.status === 'skipped') c.skipped++;
    else if (t.status === 'timed_out') c.timedOut++;
    else c.notRun++;
  }
  return c;
}

/**
 * Nothing could run: the scope selected parts and every one of them was unavailable on this computer (its probe failed,
 * or there is no Docker), so no test ran. Returns the job reason naming those parts, or null when something ran or
 * nothing was selected.
 */
export function nothingCouldRunReason(
  summary: Pick<SuiteJobSummary, 'status' | 'counts' | 'batches'> & {
    docker?: { available: boolean };
    scopeReport?: SuiteJobSummary['scopeReport'];
  },
): string | null {
  const r = summary.scopeReport;
  if (!r || summary.status !== 'done') return null;
  const c = summary.counts;
  if (c.passed + c.failed + c.timedOut + c.skipped > 0) return null;
  // the only batches allowed are Docker batches that were not run for lack of Docker
  if (!summary.batches.every((b) => b.runsIn === 'docker' && b.status === 'not_run')) return null;
  if (summary.batches.length > 0 && summary.docker?.available !== false) return null;
  const parts = r.excluded
    .filter((x) => x.selected && x.reason === 'not_available')
    .map(
      (x) =>
        `${REGRESSION_PART_LABEL[x.part]}${x.name ? ` "${x.name}"` : ''}${x.detail ? ` (${x.detail})` : ''}`,
    );
  if (!parts.length) return null;
  return `nothing could run: every selected part was unavailable: ${parts.join('; ')}`.slice(0, 500);
}

/**
 * The one rule for "passed": the job ran to its end (`done`), no test failed or timed out, and every test that did not
 * run is accounted for. The only not-run tests that do not block it are the ones of Docker batches that were not run
 * because this computer (or the project) has no Docker (`docker.available` false); the summary lists them as
 * 'not run: no Docker'. Any other not-run test makes the run incomplete. The server re-checks the runner's verdict with this.
 */
export function suiteJobVerdict(
  summary:
    | (Pick<SuiteJobSummary, 'status' | 'counts' | 'batches'> & {
        docker?: { available: boolean };
        scopeReport?: SuiteJobSummary['scopeReport'];
      })
    | null,
  opts?: { noSuite?: boolean },
): SuiteJobVerdict {
  if (opts?.noSuite) return 'no_suite';
  if (!summary || summary.status !== 'done') return 'incomplete';
  const c = summary.counts;
  if (c.failed > 0 || c.timedOut > 0) return 'failed';
  if (nothingCouldRunReason(summary)) return 'incomplete';
  // the scope selected no end-to-end area: nothing to run is not an incomplete run
  if (
    c.total === 0 &&
    summary.scopeReport &&
    summary.scopeReport.ran.length === 0 &&
    summary.batches.length === 0
  )
    return 'passed';
  if (summary.batches.some((b) => b.status === 'failed' || b.status === 'timed_out')) return 'failed';
  const noDockerNotRun =
    summary.docker && !summary.docker.available
      ? summary.batches
          .filter((b) => b.runsIn === 'docker' && b.status === 'not_run')
          .reduce((n, b) => n + b.counts.notRun, 0)
      : 0;
  if (c.notRun > noDockerNotRun || c.total === 0) return 'incomplete';
  if (c.passed === 0) return 'incomplete';
  return 'passed';
}
