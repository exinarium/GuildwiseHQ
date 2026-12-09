import { z } from 'zod';
import { LocalTestServicesSchema } from '../projects/test-services.ts';
import { IntegrationSuiteSchema, UNIT_SUITES_MAX } from './integration.ts';

/**
 * The full unit run after a merge: every confirmed unit suite of the merged repository, run whole (`cmd`, never
 * `handoffCmd`, never a related selection) on the merged head in the runner's check sandbox. Coalesced per repository and
 * branch; it never holds a card, a finalize or a release.
 */

/** A runner that announces it can run the unit suites after a merge (`postmerge.run`). */
export const POST_MERGE_UNITS_CAPABILITY = 'post-merge-units:1';
/** How long a `postmerge.run` waits to be picked up. */
export const POST_MERGE_DELIVERY_MS = 60 * 60_000;
/** How long a picked-up run may wait for an idle workstation before it starts. */
export const POST_MERGE_QUEUE_MS = 6 * 60 * 60_000;
/** Checkout and the offline install on top of the suites' own limits. */
export const POST_MERGE_SLACK_MS = 15 * 60_000;
/** The most failing tests kept per suite. */
export const POST_MERGE_FAILING_MAX = 50;
/** The output tail kept per suite (masked by the runner). */
export const POST_MERGE_OUTPUT_TAIL = 8_000;

export const PostMergeRunPayloadSchema = z.object({
  runId: z.uuid(),
  projectId: z.uuid(),
  projectKey: z.string().max(40),
  repo: z.object({ id: z.uuid(), name: z.string().max(400), remoteUrlNormalized: z.string().max(1000) }),
  branch: z.string().max(255),
  /** The merged head; null: the branch tip when the run starts. */
  commit: z.string().max(64).nullable(),
  /** The confirmed unit suites of the repository, resolved when the run was sent. */
  suites: z.array(IntegrationSuiteSchema).max(UNIT_SUITES_MAX),
  testServices: LocalTestServicesSchema.default([]),
  projectPath: z.string().max(300).optional(),
});
export type PostMergeRunPayload = z.infer<typeof PostMergeRunPayloadSchema>;

export const PostMergeFailingTestSchema = z.object({
  file: z.string().max(300),
  /** '' when the output names the file only. */
  name: z.string().max(300),
});
export type PostMergeFailingTest = z.infer<typeof PostMergeFailingTestSchema>;

export const PostMergeSuiteOutcomeSchema = z.enum(['passed', 'failed', 'could_not_run']);
export type PostMergeSuiteOutcome = z.infer<typeof PostMergeSuiteOutcomeSchema>;

export const PostMergeSuiteResultSchema = z.object({
  name: z.string().max(60),
  outcome: PostMergeSuiteOutcomeSchema,
  /** could_not_run: why; failed without a named test: the summary. */
  reason: z.string().max(500).nullable(),
  passed: z.number().int().min(0),
  failed: z.number().int().min(0),
  skipped: z.number().int().min(0),
  durationMs: z.number().int().min(0),
  failing: z.array(PostMergeFailingTestSchema).max(POST_MERGE_FAILING_MAX),
  outputTail: z.string().max(POST_MERGE_OUTPUT_TAIL).nullable(),
});
export type PostMergeSuiteResult = z.infer<typeof PostMergeSuiteResultSchema>;

export const PostMergeRunResultSchema = z.object({
  runId: z.uuid(),
  status: z.enum(['done', 'not_run']),
  /** What was checked out. */
  commit: z.string().max(64).nullable(),
  reason: z.string().max(500).nullable(),
  reasonKind: z.enum(['checkout', 'interrupted', 'runner_error']).nullable(),
  suites: z.array(PostMergeSuiteResultSchema).max(UNIT_SUITES_MAX),
  durationMs: z.number().int().min(0),
});
export type PostMergeRunResult = z.infer<typeof PostMergeRunResultSchema>;

export const PostMergeRunStatusSchema = z.enum(['waiting', 'running', 'done', 'not_run', 'cancelled']);
export type PostMergeRunStatus = z.infer<typeof PostMergeRunStatusSchema>;

export const PostMergeReasonKindSchema = z.enum([
  'no_workstation',
  'never_picked_up',
  'timed_out',
  'interrupted',
  'checkout',
  'runner_error',
  'setting_off',
]);
export type PostMergeReasonKind = z.infer<typeof PostMergeReasonKindSchema>;

/** `"<file> > <name>"`, or the file alone when the output named no test. */
export const failingTestLabel = (t: PostMergeFailingTest): string => (t.name ? `${t.file} > ${t.name}` : t.file);

export const PostMergeVerdictSchema = z.enum(['passed', 'failed', 'could_not_run']);
export type PostMergeVerdict = z.infer<typeof PostMergeVerdictSchema>;

/** failed if any suite failed; else could_not_run if the run did not run or a suite could not; else passed. */
export function postMergeVerdict(
  status: 'done' | 'not_run',
  suites: Array<Pick<PostMergeSuiteResult, 'outcome'>>,
): PostMergeVerdict {
  if (suites.some((s) => s.outcome === 'failed')) return 'failed';
  if (status === 'not_run' || suites.some((s) => s.outcome === 'could_not_run')) return 'could_not_run';
  return 'passed';
}

export const PostMergeRepoSchema = z.object({
  repoId: z.uuid(),
  repoName: z.string(),
  branch: z.string(),
  latest: z
    .object({
      runId: z.uuid(),
      status: z.enum(['done', 'not_run']),
      verdict: PostMergeVerdictSchema,
      commit: z.string().nullable(),
      shortCommit: z.string().nullable(),
      cardRef: z.string().nullable(),
      cardRefs: z.array(z.string()),
      workstationName: z.string().nullable(),
      finishedAt: z.string().nullable(),
      reason: z.string().nullable(),
      suites: z.array(
        z.object({
          name: z.string(),
          outcome: PostMergeSuiteOutcomeSchema,
          reason: z.string().nullable(),
          passed: z.number(),
          failed: z.number(),
          skipped: z.number(),
          durationMs: z.number(),
          failing: z.array(z.string()),
        }),
      ),
    })
    .nullable(),
  current: z
    .object({
      status: z.enum(['waiting', 'running']),
      commit: z.string().nullable(),
      cardRef: z.string().nullable(),
      startedAt: z.string().nullable(),
    })
    .nullable(),
});
export type PostMergeRepo = z.infer<typeof PostMergeRepoSchema>;

export const PostMergeRunsResponseSchema = z.object({
  enabled: z.boolean(),
  repos: z.array(PostMergeRepoSchema),
});
export type PostMergeRunsResponse = z.infer<typeof PostMergeRunsResponseSchema>;

export const SetPostMergeUnitsRequestSchema = z.object({ enabled: z.boolean() });
export type SetPostMergeUnitsRequest = z.infer<typeof SetPostMergeUnitsRequestSchema>;
