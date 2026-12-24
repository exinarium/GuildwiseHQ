import { z } from 'zod';
import { LocalTestServicesSchema } from '../projects/test-services.ts';
import { IntegrationSuiteSchema, UNIT_SUITES_MAX } from './integration.ts';
import { PostMergeSuiteResultSchema } from './post-merge.ts';

/**
 * The merge check: a service next to the runner merges card branches onto the newest working-branch commit in a fresh
 * throw-away checkout and runs confirmed suites (or named test files) there, in a sealed box. These are the job it takes,
 * the result it gives and the views of its queue.
 */

/** Card branches merged in one job. */
export const MERGE_CHECK_BATCH_MAX = 8;
/** Named test files per suite (the runner's own UNIT_FILES_MAX). */
export const MERGE_CHECK_FILES_MAX = 200;
/** A runner whose merge-check service can take jobs. */
export const MERGE_CHECK_CAPABILITY = 'merge-check:1';

const Sha = z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/);

export const MergeCheckTestSchema = z.object({
  /** A confirmed suite, resolved by the submitter. */
  suite: IntegrationSuiteSchema,
  /** Named test files, relative to the suite folder: run with the suite's `handoffCmd`. Absent: the whole suite (`cmd`). */
  files: z.array(z.string().min(1).max(300)).min(1).max(MERGE_CHECK_FILES_MAX).optional(),
});
export type MergeCheckTest = z.infer<typeof MergeCheckTestSchema>;

export const MergeCheckMergeSchema = z.object({
  /** The card ref, e.g. `GWP-591`. */
  ref: z.string().min(1).max(40),
  branch: z.string().min(1).max(255),
  commit: Sha,
});
export type MergeCheckMerge = z.infer<typeof MergeCheckMergeSchema>;

export const MergeCheckJobSchema = z.object({
  jobId: z.uuid(),
  /** merge: the merge queue; request: an agent asking for named test files; baseline: the working branch alone. */
  purpose: z.enum(['merge', 'request', 'baseline']),
  projectId: z.uuid(),
  projectKey: z.string().max(40),
  repo: z.object({ id: z.uuid(), name: z.string().max(400), remoteUrlNormalized: z.string().max(1000) }),
  /** The newest working branch. */
  base: z.object({ branch: z.string().min(1).max(255), commit: Sha }),
  /** Merged onto base in this order; empty: the working branch alone. */
  merges: z.array(MergeCheckMergeSchema).max(MERGE_CHECK_BATCH_MAX),
  tests: z.array(MergeCheckTestSchema).min(1).max(UNIT_SUITES_MAX),
  testServices: LocalTestServicesSchema.default([]),
  projectPath: z.string().max(300).optional(),
  /** Lower than the service's own job limit only: the service clamps. */
  jobMinutes: z.number().int().min(1).optional(),
});
export type MergeCheckJob = z.infer<typeof MergeCheckJobSchema>;
export type MergeCheckJobInput = z.input<typeof MergeCheckJobSchema>;

export const MergeCheckSuiteOutcomeSchema = z.enum(['passed', 'failed', 'could_not_run', 'timed_out']);
export type MergeCheckSuiteOutcome = z.infer<typeof MergeCheckSuiteOutcomeSchema>;

export const MergeCheckSuiteResultSchema = PostMergeSuiteResultSchema.extend({
  outcome: MergeCheckSuiteOutcomeSchema,
  /** The named files that were asked for. */
  files: z.array(z.string().max(300)).max(MERGE_CHECK_FILES_MAX).optional(),
  /** The name of the full redacted log (GET /v1/jobs/<id>/logs/<name>); null: none. */
  log: z.string().max(200).nullable(),
});
export type MergeCheckSuiteResult = z.infer<typeof MergeCheckSuiteResultSchema>;

export const MergeCheckStatusSchema = z.enum(['done', 'conflict', 'timed_out', 'not_run', 'cancelled']);
export type MergeCheckStatus = z.infer<typeof MergeCheckStatusSchema>;

/**
 * Why a job did not give a verdict. `limit`: it ended on a limit of the service (time, memory), which says the limit was
 * too small for the suites, never that the card is at fault.
 */
export const MergeCheckReasonKindSchema = z.enum([
  'checkout',
  'interrupted',
  'runner_error',
  'unavailable',
  'limit',
]);
export type MergeCheckReasonKind = z.infer<typeof MergeCheckReasonKindSchema>;

export const MergeCheckTestedSchema = z.object({
  base: Sha,
  merges: z.array(z.object({ ref: z.string().max(40), commit: Sha })).max(MERGE_CHECK_BATCH_MAX),
  /** HEAD after the merges, pinned as `refs/merge-check/<jobId>` in the runner's clone. */
  commit: Sha,
  /** HEAD^{tree}: what lands must have exactly this tree. */
  tree: Sha,
});
export type MergeCheckTested = z.infer<typeof MergeCheckTestedSchema>;

export const MergeCheckResultSchema = z.object({
  jobId: z.uuid(),
  status: MergeCheckStatusSchema,
  reason: z.string().max(500).nullable(),
  reasonKind: MergeCheckReasonKindSchema.nullable(),
  /** Exactly what was tested; null when nothing was (a checkout failure, a conflict, unavailable). */
  tested: MergeCheckTestedSchema.nullable(),
  conflict: z.object({ ref: z.string().max(40), files: z.array(z.string().max(300)).max(200) }).nullable(),
  suites: z.array(MergeCheckSuiteResultSchema).max(UNIT_SUITES_MAX),
  /** More than 1 after a restart ran it again from the start. */
  attempts: z.number().int().min(1),
  startedAt: z.number().int(),
  finishedAt: z.number().int(),
  durationMs: z.number().int().min(0),
});
export type MergeCheckResult = z.infer<typeof MergeCheckResultSchema>;

export const MergeCheckJobStateSchema = z.enum(['queued', 'running', 'done']);
export type MergeCheckJobState = z.infer<typeof MergeCheckJobStateSchema>;

export const MergeCheckJobViewSchema = z.object({
  jobId: z.uuid(),
  state: MergeCheckJobStateSchema,
  /** Place in the queue (0: next); null once running or done. */
  position: z.number().int().min(0).nullable(),
  acceptedAt: z.number().int(),
  startedAt: z.number().int().nullable(),
  attempts: z.number().int().min(0),
  result: MergeCheckResultSchema.nullable(),
});
export type MergeCheckJobView = z.infer<typeof MergeCheckJobViewSchema>;

/**
 * The one verdict helper: `passed` only when the job is done and every suite passed. A conflict, a timeout, a cancel, a
 * job that did not run or a suite that could not run is never green.
 */
export function mergeCheckVerdict(r: MergeCheckResult): 'passed' | 'failed' | 'conflict' | 'no_verdict' {
  if (r.status === 'conflict') return 'conflict';
  if (r.status !== 'done' || r.suites.length === 0) return 'no_verdict';
  if (r.suites.some((s) => s.outcome === 'failed')) return 'failed';
  return r.suites.every((s) => s.outcome === 'passed') ? 'passed' : 'no_verdict';
}
