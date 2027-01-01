import { z } from 'zod';
import { isSafeRelativeDir } from './plan.ts';
import { PostMergeImageSchema } from './post-merge-images.ts';
import { RunSourceReasonSchema } from './types.ts';

/**
 * Integration and E2E tests by the tester (docs/design/run-and-integration-tests.md section 4, backlog #59). The project
 * setting says whether the `test` stage runs against a running environment (`local`: the card's commit on the card's
 * workstation, `remote`: a deploy target), which suites there are, and how failures are treated.
 */

export const INTEGRATION_MODES = ['off', 'local', 'remote'] as const;
export const IntegrationModeSchema = z.enum(INTEGRATION_MODES);
export type IntegrationMode = z.infer<typeof IntegrationModeSchema>;

export const INTEGRATION_SUITE_KINDS = ['integration', 'e2e', 'check', 'unit'] as const;
export const IntegrationSuiteKindSchema = z.enum(INTEGRATION_SUITE_KINDS);
export type IntegrationSuiteKind = z.infer<typeof IntegrationSuiteKindSchema>;

/** What a stored result can be: a suite kind, or an image built after a merge (never a suite kind of the settings). */
export const INTEGRATION_RESULT_KINDS = [...INTEGRATION_SUITE_KINDS, 'image'] as const;
export const IntegrationResultKindSchema = z.enum(INTEGRATION_RESULT_KINDS);

const Cmd = z.array(z.string().max(2000)).min(1).max(100);

/** A name of something two handoff unit runs must not share at the same time. */
const ExclusiveName = z
  .string()
  .trim()
  .min(1)
  .max(40)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'use letters, digits and "_ . -"');
/** The most handoff unit runs that may run at once (the runner's own limit never goes above it). */
export const HANDOFF_CONCURRENCY_MAX = 16;

/** The longest a single handoff run (a check or a unit suite's handoff run) may take (minutes). */
export const CHECK_TIMEOUT_MAX_MIN = 10;

/**
 * A handoff run stopped at its own limit runs once more with this limit (minutes): twice the limit, at most the maximum
 * (GWP-454).
 */
export const timeoutRetryMin = (limitMin: number): number => Math.min(limitMin * 2, CHECK_TIMEOUT_MAX_MIN);

/** One suite the tester runs: an argv array run from `cwd` of the repository, never through a shell. */
export const IntegrationSuiteSchema = z.object({
  /** The name the tester reports the result under (`aom test suite --name`). Unique within the project. */
  name: z
    .string()
    .trim()
    .min(1)
    .max(60)
    .regex(/^[A-Za-z0-9][A-Za-z0-9 _.\-/]*$/, 'use letters, digits, spaces and "_ . - /"'),
  repoId: z.uuid(),
  /** Relative to the repository (or the project folder of it). */
  cwd: z.string().max(300).default('.'),
  cmd: Cmd,
  kind: IntegrationSuiteKindSchema.default('integration'),
  /** The most the suite may run; `aom-env --timeout` enforces it and the result is `timeout`. */
  timeoutMin: z.number().int().min(1).max(120).default(20),
  /** Writes or deletes data: only runs against a target that allows it (remote mode). */
  destructive: z.boolean().default(false),
  /** Where the suite writes its JUnit report (glob relative to `cwd`): counts then come from the report. */
  junit: z.string().max(300).optional(),
  /**
   * A check only (kind `check`): a formatter or import sorter that repairs what the check reports. The builder may run it
   * before the handoff and commit the result; the runner names it in its refusal but never runs it.
   */
  fix: Cmd.optional(),
  /**
   * A unit suite only (kind `unit`): the command that runs the tests of given files at a builder's handoff (the test files
   * the card changed and the tests related to its changed sources). Must contain the token `{files}` as an argument of its
   * own, which the runner replaces with those paths relative to `cwd`, one argument each. Absent: the suite is not run at handoff, it runs at regression (`cmd`,
   * the whole suite).
   */
  handoffCmd: Cmd.optional(),
  /** A unit suite's handoff run may take this long (minutes; absent: `UNIT_HANDOFF_TIMEOUT_MIN`). */
  handoffTimeoutMin: z.number().int().min(1).max(CHECK_TIMEOUT_MAX_MIN).optional(),
  /**
   * A unit suite only: what its handoff run must not share with another handoff run of the same handoff at the same time
   * (a declared test service name that it uses without its own instance, or any name such as `port-5173`). Runs naming
   * the same name run one after another. Absent: independent (each run has its own sandbox, network namespace, tmp dir
   * and AOM_TEST_RUN_ID).
   */
  exclusive: z.array(ExclusiveName).max(5).optional(),
  /**
   * An end-to-end suite only (kind `e2e`): the command the regression's suite job runs once, in the repository, before the
   * batches (for example a build). Absent: the repository's `build` script, when it has one.
   */
  prepareCmd: Cmd.optional(),
  /** A unit suite only: marks the suite as the desktop app's (part "Desktop app" of What the regression runs). */
  regressionPart: z.literal('desktop').optional(),
  /**
   * An end-to-end suite only: the Playwright projects that need Docker. They run in the suite job only when the project
   * allows Docker and the computer's ceiling does; otherwise they are listed as "not run: no Docker". Absent: the
   * Playwright config's `metadata.dockerProjects`.
   */
  dockerProjects: z
    .array(z.string().regex(/^[A-Za-z0-9._-]{1,80}$/))
    .max(50)
    .optional(),
  /** False: proposed by a tester (`aom env suites propose`), waiting for the owner to confirm it. */
  confirmed: z.boolean().default(true),
});
export type IntegrationSuite = z.infer<typeof IntegrationSuiteSchema>;

export const DEFAULT_KEEP_ON_FAILURE_MIN = 60;
export const DEFAULT_FLAKY_RETRY = 1;
/** A card waiting for a free test environment longer than this (minutes) is reported to Ada, once per wait. */
export const DEFAULT_ENV_WAIT_ALERT_MIN = 120;
export const HANDOFF_BUDGET_CAP_DEFAULT_MIN = 20;
/** The least cap: the fixed total a handoff had before the budget became the sum of the suites' limits. */
export const HANDOFF_BUDGET_CAP_MIN_MIN = 8;
export const HANDOFF_BUDGET_CAP_MAX_MIN = 60;

export const IntegrationTestsSchema = z.object({
  mode: IntegrationModeSchema.default('off'),
  /** Remote mode: an existing deploy target with testing switched on. */
  deployTargetId: z.uuid().optional(),
  /** Local mode: which services to start (empty: all of the plan). */
  services: z.array(z.string().max(40)).max(20).default([]),
  suites: z.array(IntegrationSuiteSchema).max(30).default([]),
  /** Images the post-merge run builds when a merge touches them (no push, no tag). */
  images: z.array(PostMergeImageSchema).max(10).default([]),
  /** A failed card's environment is kept this long for inspection (0: stop at once). */
  keepOnFailureMin: z.number().int().min(0).max(1440).default(DEFAULT_KEEP_ON_FAILURE_MIN),
  /** A card that waits longer than this for a free test environment (minutes) is reported to Ada once. */
  envWaitAlertMin: z.number().int().min(10).max(1440).default(DEFAULT_ENV_WAIT_ALERT_MIN),
  /** A failing suite is run again this many times; a pass on a retry is reported as flaky. */
  flakyRetry: z.number().int().min(0).max(3).default(DEFAULT_FLAKY_RETRY),
  /** The most one handoff's checks and unit runs may take together (minutes); the total is the sum of their own limits, at most this. */
  handoffBudgetCapMin: z
    .number()
    .int()
    .min(HANDOFF_BUDGET_CAP_MIN_MIN)
    .max(HANDOFF_BUDGET_CAP_MAX_MIN)
    .default(HANDOFF_BUDGET_CAP_DEFAULT_MIN),
  /** Repositories whose checks were already proposed from the repository, so the runner does not look again. */
  checkDetection: z.array(z.uuid()).max(100).default([]),
  /** Repositories whose unit suites were already proposed from the repository (the checks' marker predates them). */
  unitDetection: z.array(z.uuid()).max(100).default([]),
});
export type IntegrationTests = z.infer<typeof IntegrationTestsSchema>;

/** The setting every project has until its owner switches it on. */
export const INTEGRATION_TESTS_OFF: IntegrationTests = IntegrationTestsSchema.parse({});

/** Do integration tests apply to new cards of a project with this setting? */
export const integrationTestsOn = (s: Pick<IntegrationTests, 'mode'> | null | undefined): boolean =>
  !!s && s.mode !== 'off';

/** The most checks one handoff runs. */
export const CHECKS_MAX = 10;

/** The most unit suites one handoff or one suite card runs. */
export const UNIT_SUITES_MAX = 10;
/** The token a unit suite's handoff command carries: the runner puts the files to test in its place. */
export const FILES_TOKEN = '{files}';
/** A unit suite's handoff run without its own `handoffTimeoutMin` may take this long (minutes). */
export const UNIT_HANDOFF_TIMEOUT_MIN = 5;

/**
 * The suites the tester works with: everything except the builder's checks and the unit suites (the runner runs those:
 * at a builder's handoff, and on a suite card).
 */
export const testerSuites = <T extends Pick<IntegrationSuite, 'kind'>>(s: {
  suites: T[];
}): Array<T & { kind: Exclude<T['kind'], 'check' | 'unit'> }> =>
  s.suites.filter(
    (x): x is T & { kind: Exclude<T['kind'], 'check' | 'unit'> } => x.kind !== 'check' && x.kind !== 'unit',
  );

/** The confirmed checks of one repository; only these run (and block) at a builder handoff. */
export const checkSuites = (s: Pick<IntegrationTests, 'suites'>, repoId: string): IntegrationSuite[] =>
  s.suites.filter((x) => x.kind === 'check' && x.confirmed && x.repoId === repoId).slice(0, CHECKS_MAX);

/** The confirmed unit suites of one repository (all repositories when `repoId` is null). */
export const unitSuites = (s: Pick<IntegrationTests, 'suites'>, repoId: string | null): IntegrationSuite[] =>
  s.suites
    .filter((x) => x.kind === 'unit' && x.confirmed && (repoId === null || x.repoId === repoId))
    .slice(0, UNIT_SUITES_MAX);

/** 64-bit FNV-1a of a string's UTF-16 code units, as 16 hex digits (no `node:crypto`: this runs in the browser too). */
const fnv1a64 = (text: string): string => {
  let h = 0xcbf29ce484222325n;
  for (let i = 0; i < text.length; i++) {
    h ^= BigInt(text.charCodeAt(i));
    h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return h.toString(16).padStart(16, '0');
};

/** A unit suite's identity for the merge check: its name and the command it ran (an edited command is another suite). */
export const unitSuiteKey = (s: Pick<IntegrationSuite, 'name' | 'cmd' | 'cwd'>): string =>
  `${s.name.trim().toLowerCase()}:${fnv1a64(JSON.stringify([s.cwd ?? null, s.cmd]))}`;

/** The suites a tester must report on: confirmed ones (checks and unit suites are the runner's, not the tester's). */
export const requiredSuites = (s: Pick<IntegrationTests, 'suites'>): IntegrationSuite[] =>
  s.suites.filter((x) => x.confirmed && x.kind !== 'check' && x.kind !== 'unit');

/** Problems the schema cannot see (empty list: fine). `repoIds` are the project's repositories. */
export function validateIntegrationTests(s: IntegrationTests, repoIds: readonly string[]): string[] {
  const problems: string[] = [];
  const names = new Set<string>();
  for (const im of s.images) {
    const key = im.name.toLowerCase();
    if (names.has(key)) problems.push(`image "${im.name}" has the same name as another suite or image`);
    names.add(key);
    if (!repoIds.includes(im.repoId))
      problems.push(`image "${im.name}": the repository is not part of the project`);
    const cn = new Set<string>();
    for (const c of im.checks) {
      if (cn.has(c.name.toLowerCase())) problems.push(`image "${im.name}": check "${c.name}" appears twice`);
      cn.add(c.name.toLowerCase());
    }
  }
  for (const x of s.suites) {
    const key = x.name.toLowerCase();
    if (names.has(key)) problems.push(`suite "${x.name}" appears twice`);
    names.add(key);
    if (!repoIds.includes(x.repoId))
      problems.push(`suite "${x.name}": the repository is not part of the project`);
    if (!isSafeRelativeDir(x.cwd))
      problems.push(`suite "${x.name}": the folder must stay inside the repository`);
    if (x.junit !== undefined && !isSafeRelativeDir(x.junit))
      problems.push(`suite "${x.name}": the report path must be relative and stay inside the folder`);
    if (x.kind === 'check' && x.timeoutMin > CHECK_TIMEOUT_MAX_MIN)
      problems.push(`check "${x.name}": a check runs at most ${CHECK_TIMEOUT_MAX_MIN} minutes`);
    if (x.kind !== 'check' && x.fix) problems.push(`suite "${x.name}": only a check has a fix command`);
    if (x.kind !== 'unit' && x.handoffCmd)
      problems.push(`suite "${x.name}": only a unit suite has a handoff command`);
    if (x.kind !== 'unit' && x.regressionPart)
      problems.push(`suite "${x.name}": only a unit suite can be marked as the desktop app`);
    if (x.handoffCmd && !x.handoffCmd.includes(FILES_TOKEN))
      problems.push(`unit suite "${x.name}": the handoff command must contain ${FILES_TOKEN}`);
    if (x.handoffCmd?.some((a) => a !== FILES_TOKEN && a.includes(FILES_TOKEN)))
      problems.push(
        `unit suite "${x.name}": ${FILES_TOKEN} must be an argument of its own in the handoff command`,
      );
  }
  if (s.mode === 'remote' && !s.deployTargetId)
    problems.push('remote mode needs a deploy target (Project settings > Deploy targets)');
  return problems;
}

// ----------------------------------------------------------------------------------------------- results

export const SUITE_STATUSES = ['passed', 'failed', 'flaky', 'timeout', 'skipped'] as const;
export const SuiteStatusSchema = z.enum(SUITE_STATUSES);
export type SuiteStatus = z.infer<typeof SuiteStatusSchema>;

/** A suite result that lets the card pass: green, or green after a retry. A skipped suite does not block either. */
export const suiteStatusPasses = (s: SuiteStatus): boolean =>
  s === 'passed' || s === 'flaky' || s === 'skipped';

/** `aom test suite` as the runner sends it to the server (`test.suite` rpc). */
export const TestSuiteReportSchema = z.object({
  name: z.string().trim().min(1).max(60),
  status: SuiteStatusSchema,
  passed: z.number().int().min(0).max(10_000_000).default(0),
  failed: z.number().int().min(0).max(10_000_000).default(0),
  skipped: z.number().int().min(0).max(10_000_000).default(0),
  durationMs: z
    .number()
    .int()
    .min(0)
    .max(24 * 3600_000)
    .default(0),
  /** How many runs it took (2 when a retry was needed). */
  attempts: z.number().int().min(1).max(10).default(1),
  /** The first failing cases (names), from the JUnit report. */
  failures: z.array(z.string().max(300)).max(10).default([]),
  /** Commit under test, filled in by the runner from the environment. */
  commit: z.string().max(64).optional(),
  /** The log or report the runner attached to the card (redacted): its file name; the server finds the attachment. */
  attachmentName: z.string().max(200).optional(),
  attachmentId: z.uuid().optional(),
  note: z.string().max(2000).optional(),
  /** A unit suite on a suite card: the runner ran it (`measured`), never the agent. */
  kind: z.literal('unit').optional(),
  measured: z.boolean().optional(),
});
export type TestSuiteReport = z.infer<typeof TestSuiteReportSchema>;

export const TestSuiteResultDtoSchema = z.object({
  id: z.uuid(),
  suite: z.string(),
  kind: IntegrationResultKindSchema.nullable(),
  envMode: z.enum(['local', 'remote']).nullable(),
  /** Remote: the name of the deploy target. */
  targetName: z.string().nullable(),
  commit: z.string().nullable(),
  status: SuiteStatusSchema,
  passed: z.number().int(),
  failed: z.number().int(),
  skipped: z.number().int(),
  durationMs: z.number().int(),
  attempts: z.number().int(),
  failures: z.array(z.string()),
  attachmentId: z.uuid().nullable(),
  note: z.string().nullable(),
  createdAt: z.iso.datetime(),
  /** Set on a result of the full unit run after a merge (it has no shift). */
  postMerge: z.object({ runId: z.uuid(), outcome: z.enum(['passed', 'failed', 'could_not_run']) }).optional(),
});
export type TestSuiteResultDto = z.infer<typeof TestSuiteResultDtoSchema>;

// ------------------------------------------------------------------------------------------ API and brief

/** `GET /api/projects/:id/integration-tests`. */
export const IntegrationTestsResponseSchema = z.object({
  settings: IntegrationTestsSchema,
  repos: z.array(z.object({ repoId: z.uuid(), name: z.string() })),
  /** Deploy targets that can be tested (remote mode, backlog #59 phase 4). */
  targets: z.array(
    z.object({
      id: z.uuid(),
      name: z.string(),
      url: z.string(),
      testEnabled: z.boolean(),
      production: z.boolean(),
    }),
  ),
  /** The workstations' environments need a runner that can provision them; false when none of the project's can. */
  canProvision: z.boolean(),
  /** False when none of the project's workstations runs a runner that runs checks at the handoff. */
  canRunChecks: z.boolean().default(true),
});
export type IntegrationTestsResponse = z.infer<typeof IntegrationTestsResponseSchema>;

/** `PUT /api/projects/:id/integration-tests`. */
export const SetIntegrationTestsRequestSchema = z.object({ settings: IntegrationTestsSchema });
export type SetIntegrationTestsRequest = z.infer<typeof SetIntegrationTestsRequestSchema>;

/** `POST /api/projects/:id/integration-tests/suites/:name/confirm`. */
export const ConfirmSuiteRequestSchema = z.object({ confirmed: z.boolean().default(true) });

/**
 * What the tester's shift knows about its environment (`brief.environment`). Local mode: the runner adds the live ports and
 * URLs from its own record of the environment. Remote mode: the target and the hosts the sandbox may reach.
 */
export const ShiftEnvironmentSchema = z.object({
  mode: z.enum(['local', 'remote']),
  /** Local: the run environment of this card. */
  envId: z.uuid().optional(),
  suites: z.array(IntegrationSuiteSchema).default([]),
  flakyRetry: z.number().int().min(0).max(3).default(DEFAULT_FLAKY_RETRY),
  /** Local: each repository of the environment, the commit it runs at and why (absent: not known yet). */
  sources: z
    .array(
      z.object({
        name: z.string(),
        commit: z.string().max(64).nullable(),
        reason: RunSourceReasonSchema.optional(),
      }),
    )
    .max(20)
    .optional(),
  /** Remote: the deploy target under test. */
  target: z
    .object({
      id: z.uuid(),
      name: z.string(),
      url: z.string(),
      hosts: z.array(z.string()).default([]),
      destructiveOk: z.boolean().default(false),
      /** Names (never values) of the secrets the runner holds for this target. */
      secretNames: z.array(z.string()).default([]),
    })
    .optional(),
});
export type ShiftEnvironment = z.infer<typeof ShiftEnvironmentSchema>;

/**
 * Which confirmed suites still lack a passing result in this shift: `aom test pass` is refused while the list is not
 * empty. `results` are this shift's reports (the last one per suite counts).
 */
export function suitesWithoutPass(
  suites: readonly Pick<IntegrationSuite, 'name' | 'confirmed' | 'destructive'>[],
  results: ReadonlyArray<{ suite: string; status: SuiteStatus }>,
): string[] {
  const last = new Map<string, SuiteStatus>();
  for (const r of results) last.set(r.suite.toLowerCase(), r.status);
  return suites
    .filter((s) => s.confirmed)
    .filter((s) => {
      const st = last.get(s.name.toLowerCase());
      return st === undefined || !suiteStatusPasses(st);
    })
    .map((s) => s.name);
}

// ----------------------------------------------------------------------------------- test accounts of a target

/**
 * `env.secret.set` (durable command): one test-account value for a deploy target, encrypted in the browser with the runner's
 * public key (RSA-OAEP, like the sudo password). The server relays the ciphertext and empties the payload once the runner
 * answered; the value itself never reaches it.
 */
export const EnvSecretSetPayloadSchema = z.object({
  targetId: z.uuid(),
  name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,99}$/),
  keyId: z.string().min(1).max(64),
  ciphertext: z.string().min(1).max(2000),
});
export type EnvSecretSetPayload = z.infer<typeof EnvSecretSetPayloadSchema>;
export const EnvSecretClearPayloadSchema = z.object({
  targetId: z.uuid(),
  name: z
    .string()
    .regex(/^[A-Za-z_][A-Za-z0-9_]{0,99}$/)
    .optional(),
});
export const EnvSecretResultSchema = z.object({ stored: z.boolean(), error: z.string().max(500).optional() });
export type EnvSecretResult = z.infer<typeof EnvSecretResultSchema>;

/** `PUT /api/workstations/:id/target-secrets`: the browser's sealed value for one test account of one target. */
export const SetTargetSecretRequestSchema = z.object({
  targetId: z.uuid(),
  name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,99}$/),
  keyId: z.string().min(1).max(64),
  ciphertext: z.string().min(1).max(2000),
});
export type SetTargetSecretRequest = z.infer<typeof SetTargetSecretRequestSchema>;

/** Which test accounts a workstation holds for the targets of a project: names and time, never values. */
export const TargetSecretStatusSchema = z.object({
  workstationId: z.uuid(),
  workstationName: z.string(),
  targetId: z.uuid(),
  name: z.string(),
  setAt: z.iso.datetime(),
});
export type TargetSecretStatus = z.infer<typeof TargetSecretStatusSchema>;
export const TargetSecretsResponseSchema = z.object({ secrets: z.array(TargetSecretStatusSchema) });
export type TargetSecretsResponse = z.infer<typeof TargetSecretsResponseSchema>;
