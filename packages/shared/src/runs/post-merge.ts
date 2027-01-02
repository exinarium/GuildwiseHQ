import { z } from 'zod';
import { LocalTestServicesSchema } from '../projects/test-services.ts';
import { IntegrationSuiteSchema, UNIT_SUITES_MAX } from './integration.ts';
import {
  POST_MERGE_IMAGES_MAX,
  PostMergeImageJobSchema,
  PostMergeImageOutcomeSchema,
} from './post-merge-images.ts';

/**
 * The full unit run after a merge: every confirmed unit suite of the merged repository, run whole (`cmd`, never
 * `handoffCmd`, never a related selection) on the merged head in the runner's check sandbox. Coalesced per repository and
 * branch; it never holds a card, a finalize or a release.
 */

/** A runner that announces it can run the unit suites after a merge (`postmerge.run`). */
export const POST_MERGE_UNITS_CAPABILITY = 'post-merge-units:1';
/** How long a `postmerge.run` waits to be picked up. */
export const POST_MERGE_DELIVERY_MS = 60 * 60_000;
/**
 * How long a picked-up run may wait for an idle workstation before it starts; also the total idle wait allowed between
 * steps after it started (the deadline never moves past `started_at + run_budget_ms + POST_MERGE_QUEUE_MS`).
 */
export const POST_MERGE_QUEUE_MS = 6 * 60 * 60_000;
/** Announced in `welcome.features` by servers that accept the `waiting`/`resumed` phases of `postmerge.progress`. */
export const POST_MERGE_PROGRESS_FEATURE = 'post-merge-progress:2';
/** Checkout and the offline install on top of the suites' own limits. */
export const POST_MERGE_SLACK_MS = 15 * 60_000;
/** The most failing tests kept per suite. */
export const POST_MERGE_FAILING_MAX = 50;
/** The output tail kept per suite (masked by the runner). */
export const POST_MERGE_OUTPUT_TAIL = 8_000;
/** The assertion output kept per failing test (masked by the runner). */
export const POST_MERGE_MESSAGE_MAX = 1500;
/** The most entries on a project's list of known environment-only failures. */
export const POST_MERGE_KNOWN_FAILURES_MAX = 50;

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
  /** The images to consider (touched since `sinceSha`); empty for an older server or a runner without the capability. */
  images: z.array(PostMergeImageJobSchema).max(POST_MERGE_IMAGES_MAX).optional(),
  /** projects.run_settings.allowDocker: the project side of the Docker switch. */
  allowDocker: z.boolean().optional(),
  testServices: LocalTestServicesSchema.default([]),
  projectPath: z.string().max(300).optional(),
});
export type PostMergeRunPayload = z.infer<typeof PostMergeRunPayloadSchema>;

export const PostMergeFailingTestSchema = z.object({
  file: z.string().max(300),
  /** '' when the output names the file only. */
  name: z.string().max(300),
  /** The assertion output of the test (capped, masked); absent from older runners. */
  message: z.string().max(POST_MERGE_MESSAGE_MAX).optional(),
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
  /** could_not_run: what the suite needed (a test service, a tool), when the runner could tell. */
  environment: z.string().max(100).nullable().optional(),
});
export type PostMergeSuiteResult = z.infer<typeof PostMergeSuiteResultSchema>;

export const PostMergeImageResultSchema = z.object({
  name: z.string().max(60),
  /** skipped: Docker is not allowed (never judged, never stored as a row). */
  outcome: PostMergeImageOutcomeSchema,
  reason: z.string().max(500).nullable(),
  environment: z.string().max(100).nullable().optional(),
  durationMs: z.number().int().min(0),
  sizeBytes: z.number().int().min(0).nullable(),
  /** Stable identities: `build`, `check <name>`, `size limit <n> MB`. */
  failing: z.array(PostMergeFailingTestSchema).max(10),
  outputTail: z.string().max(POST_MERGE_OUTPUT_TAIL).nullable(),
  /** The build command line (no push, no tag). */
  command: z.string().max(2000).nullable(),
});
export type PostMergeImageResult = z.infer<typeof PostMergeImageResultSchema>;

export const PostMergeRunResultSchema = z.object({
  runId: z.uuid(),
  status: z.enum(['done', 'not_run']),
  /** What was checked out. */
  commit: z.string().max(64).nullable(),
  reason: z.string().max(500).nullable(),
  reasonKind: z.enum(['checkout', 'interrupted', 'runner_error']).nullable(),
  suites: z.array(PostMergeSuiteResultSchema).max(UNIT_SUITES_MAX),
  /** The images the merge touched (untouched ones are not listed). */
  images: z.array(PostMergeImageResultSchema).max(POST_MERGE_IMAGES_MAX).default([]),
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
  /** The merge check already ran every unit suite of these merges before they landed. */
  'merge_check',
]);
export type PostMergeReasonKind = z.infer<typeof PostMergeReasonKindSchema>;

/** `"<file> > <name>"`, or the file alone when the output named no test. */
export const failingTestLabel = (t: PostMergeFailingTest): string =>
  t.name ? `${t.file} > ${t.name}` : t.file;

export const PostMergeVerdictSchema = z.enum(['passed', 'failed', 'could_not_run']);
export type PostMergeVerdict = z.infer<typeof PostMergeVerdictSchema>;

/** failed if any suite failed; else could_not_run if the run did not run or a suite could not; else passed. */
export function postMergeVerdict(
  status: 'done' | 'not_run',
  suites: Array<Pick<PostMergeSuiteResult, 'outcome'>>,
  images: Array<Pick<PostMergeImageResult, 'outcome'>> = [],
): PostMergeVerdict {
  const all = [...suites, ...images.filter((i) => i.outcome !== 'skipped')];
  if (all.some((s) => s.outcome === 'failed')) return 'failed';
  if (status === 'not_run' || all.some((s) => s.outcome === 'could_not_run')) return 'could_not_run';
  return 'passed';
}

export const PostMergeRepoImageSchema = z.object({
  name: z.string(),
  outcome: z.enum(['passed', 'failed', 'could_not_run', 'skipped', 'not_built']),
  reason: z.string().nullable(),
  sizeBytes: z.number().nullable(),
  commit: z.string().nullable(),
  shortCommit: z.string().nullable(),
  finishedAt: z.string().nullable(),
  failing: z.array(z.object({ label: z.string(), known: z.string().nullable() })),
  known: z.number(),
});
export type PostMergeRepoImage = z.infer<typeof PostMergeRepoImageSchema>;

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
          /** known: the reason when the test is on the project's known environment-only list. */
          failing: z.array(z.object({ label: z.string(), known: z.string().nullable() })),
          /** How many failing tests are known environment-only failures. */
          known: z.number(),
        }),
      ),
      /** The newest entry of each image of the repository, possibly from an older run than the suites. */
      images: z.array(PostMergeRepoImageSchema).optional(),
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
/** "Test before the merge" (the merge check) on or off; only the project owner may change it. */
export const SetMergeCheckRequestSchema = z.object({ enabled: z.boolean() });
export type SetMergeCheckRequest = z.infer<typeof SetMergeCheckRequestSchema>;

// ------------------------------------------------------------------------------- failures that need work

/**
 * A test that always fails in a known environment (for example installer tests that need systemd): it is shown as known
 * in the post-merge result and never opens or extends a bug card.
 */
export const KnownEnvFailureSchema = z.object({
  id: z.uuid(),
  /** null: every repository of the project. */
  repoId: z.uuid().nullable(),
  /** Matched ignoring case. */
  suite: z.string().trim().min(1).max(60),
  /** The test file, relative to the repository. */
  file: z.string().trim().min(1).max(300),
  /** '' = every test of that file. */
  test: z.string().trim().max(300).default(''),
  environment: z.string().trim().min(1).max(80),
  reason: z.string().trim().min(1).max(300),
});
export type KnownEnvFailure = z.infer<typeof KnownEnvFailureSchema>;
export const KnownEnvFailuresSchema = z.array(KnownEnvFailureSchema).max(POST_MERGE_KNOWN_FAILURES_MAX);

/** `PUT /api/projects/:id/post-merge-known-failures`: the server gives entries without an id a new one. */
export const SetPostMergeKnownFailuresRequestSchema = z.object({
  entries: z
    .array(KnownEnvFailureSchema.extend({ id: z.uuid().optional() }))
    .max(POST_MERGE_KNOWN_FAILURES_MAX),
});
export type SetPostMergeKnownFailuresRequest = z.infer<typeof SetPostMergeKnownFailuresRequestSchema>;

const normFile = (f: string): string =>
  f
    .trim()
    .replace(/\\/g, '/')
    .replace(/^(\.\/)+/, '')
    .replace(/\/+$/, '');
const normName = (n: string): string => n.replace(/\s+/g, ' ').trim().slice(0, 300);
const normSuite = (s: string): string => s.trim().toLowerCase();

/** The identity of a failing test inside a suite: the normalised file and test name. */
export const failureKey = (f: { file: string; name: string }): string =>
  `${normFile(f.file)} > ${normName(f.name)}`;

/** Fingerprint of a post-merge failure: repository + suite + test file + test name. */
export const postMergeFingerprint = (
  repoId: string,
  suite: string,
  f: { file: string; name: string },
): string => `${repoId}\u0000${normSuite(suite)}\u0000${failureKey(f)}`;

/** The entry of the known environment-only list that covers this failing test, if any. */
export function knownFailureOf(
  list: readonly KnownEnvFailure[],
  repoId: string,
  suite: string,
  f: { file: string; name: string },
): KnownEnvFailure | undefined {
  return list.find(
    (k) =>
      (k.repoId === null || k.repoId === repoId) &&
      normSuite(k.suite) === normSuite(suite) &&
      normFile(k.file) === normFile(f.file) &&
      (k.test.trim() === '' || normName(k.test) === normName(f.name)),
  );
}

/** Parses a `test_suite_results.failures` label back: split on the first ' > '; a bare label is the file. */
export function parseFailingLabel(label: string): { file: string; name: string } {
  const i = label.indexOf(' > ');
  return i < 0 ? { file: label, name: '' } : { file: label.slice(0, i), name: label.slice(i + 3) };
}

/** The known list as stored on a project (bad entries dropped). */
export function knownFailuresOf(raw: unknown): KnownEnvFailure[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((e) => {
    const p = KnownEnvFailureSchema.safeParse(e);
    return p.success ? [p.data] : [];
  });
}
