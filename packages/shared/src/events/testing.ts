import { z } from 'zod';
import { ChecklistItemSchema, GapReasonClass } from '../cards/requirement-checklist.ts';
import { StoredCompletionAction, TestEvidence } from '../cards/types.ts';
import { CiComparisonReportSchema } from '../runs/ci-compare.ts';
import { defineEvent, Id } from './define.ts';

/** Platforms a regression run can target; `both` creates one card per platform. */
export const RegressionPlatform = z.enum(['web', 'mobile', 'both']);
export type RegressionPlatform = z.infer<typeof RegressionPlatform>;
export const TestPlatform = z.enum(['web', 'mobile']);
export type TestPlatform = z.infer<typeof TestPlatform>;

/** What the test environment of a workstation lacked when a tester shift was about to start (section 13 / spec "Test environment"). */
export const TestEnvProblem = z.enum([
  'app_not_deployed',
  'docker_missing',
  /** Integration tests are on but no run plan exists for the project on this workstation yet (DevOps works it out). */
  'run_plan_missing',
  /** The test environment did not come up (the plan failed) or is gone. */
  'run_failed',
  /** Remote mode: the target does not answer. */
  'target_unreachable',
  /** Lean Team v3: a card question about the sandbox or the tools, answered by the DevOps engineer (`aom question --topic`). */
  'sandbox',
  'tooling',
]);
export type TestEnvProblem = z.infer<typeof TestEnvProblem>;

/**
 * Why a builder's DB-backed tests were not run under "Test without an environment" (`BuilderTestsNotRun`):
 * `test_without_environment` the DevOps engineer was asked to run them; `no_devops_engineer` the workstation had none,
 * so nobody was asked and no result will arrive.
 */
export const BUILDER_TEST_GAP_REASONS = ['test_without_environment', 'no_devops_engineer'] as const;
export type BuilderTestGapReason = (typeof BUILDER_TEST_GAP_REASONS)[number];

/** Kind of a suite card:spawned after finalize (`full_suite`) or requested by the manager (`regression`). */
export const SuiteKind = z.enum(['full_suite', 'regression']);
/** Why the regression loop of a failed run stopped without a rerun. */
export const RegressionLoopStopReason = z.enum([
  'cap',
  'deploy_failed',
  'no_devops',
  'requeue_failed',
  'switched_off',
  'superseded',
  'recipe_deploy',
  'bugs_cancelled',
  /** The project was archived (or is no longer active) while DevOps redeployed. */
  'project_inactive',
]);
export type RegressionLoopStopReason = z.infer<typeof RegressionLoopStopReason>;
export type SuiteKind = z.infer<typeof SuiteKind>;

/**
 * Testing events (docs/ARCHITECTURE.md section 5.2, M4). Audience `project`. Suite and bug cards are created by a
 * `CardCreated` in the same append as the event that spawns them.
 */
export const testingEvents = [
  /** After `CardFinalized`: a `regression`-type suite card is created in the same append, queued at `test`. */
  defineEvent(
    'FullSuiteStarted',
    z.object({
      cardId: Id,
      branch: z.string(),
      testerAgentId: Id.optional(),
      suiteCardId: Id,
    }),
  ),
  /** A suite or regression card ended green; the card is done. */
  defineEvent(
    'FullSuitePassed',
    z.object({
      suiteCardId: Id,
      evidence: TestEvidence,
      kind: SuiteKind.default('full_suite'),
      platform: TestPlatform.optional(),
    }),
  ),
  /** A genuine failure: the card is done (nothing is blocked) and `BugReported` follows in the same append. */
  defineEvent(
    'FullSuiteFailed',
    z.object({
      suiteCardId: Id,
      evidence: TestEvidence,
      testSideFixed: z.boolean().default(false),
      kind: SuiteKind.default('full_suite'),
      platform: TestPlatform.optional(),
      /** The target app did not run the commit under test (the tester's `Target mismatch:` line): no bug was filed. */
      targetMismatch: z
        .object({
          deployedCommit: z.string().nullable(),
          testedCommit: z.string().nullable(),
          line: z.string().max(500),
        })
        .optional(),
      /** What the failures were compared with in CI (GWP-385): counts, the sandbox-only list and the CI sources. */
      ciComparison: CiComparisonReportSchema.optional(),
      /** The project runs the regression loop: this failed run is followed (`iteration` 1 = the run a person started). */
      loop: z
        .object({ iteration: z.number().int().positive(), rootCardId: Id, workstationId: Id.optional() })
        .optional(),
    }),
  ),
  /** A bug card in Spec (for the BA) plus a non-blocking desk alert, both in the same append. */
  defineEvent(
    'BugReported',
    z.object({
      suiteCardId: Id.optional(),
      regressionCardId: Id.optional(),
      title: z.string().min(1).max(300),
      description: z.string(),
      evidence: TestEvidence,
      bugCardId: Id,
      deskItemId: Id,
      /** The dedupe key of the bug (`test:...` or `title:...`, see `parseSuiteBugs`). Absent on older events. */
      failureKey: z.string().max(300).optional(),
      /** Which CI case applied when this bug was filed (GWP-385). */
      ciCase: z.enum(['ci_failed', 'ci_not_run', 'no_ci_result']).optional(),
    }),
  ),
  /**
   * A failing suite or regression run reported a bug that is already open as a bug card: no new card, a message on the
   * open one. `runCardId` is the suite or regression card.
   */
  defineEvent(
    'RegressionBugSeenAgain',
    z.object({
      runCardId: Id,
      bugCardId: Id,
      failureKey: z.string().max(300),
      titleKey: z.string().max(300),
      title: z.string().min(1).max(300),
    }),
  ),
  /** Regression loop: every bug of the failed run merged (or the target was stale), so DevOps was asked to redeploy. */
  defineEvent(
    'RegressionRedeployRequested',
    z.object({
      runCardId: Id,
      projectId: Id,
      requestId: Id,
      workstationId: Id,
      mergedBugCardIds: z.array(Id).default([]),
      baseBranch: z.string().optional(),
      mergeCommit: z.string().optional(),
    }),
  ),
  /** Regression loop: the redeploy is done and the next regression run (`nextCardId`) is queued. */
  defineEvent(
    'RegressionRequeued',
    z.object({
      runCardId: Id,
      projectId: Id,
      requestId: Id,
      nextCardId: Id,
      iteration: z.number().int().positive(),
      deployedCommit: z.string().optional(),
    }),
  ),
  /** Regression loop: the loop of this failed run ends without a rerun. */
  defineEvent(
    'RegressionLoopStopped',
    z.object({
      runCardId: Id,
      projectId: Id,
      reason: RegressionLoopStopReason,
      detail: z.string().default(''),
      requestId: Id.optional(),
      supersededBy: Id.optional(),
    }),
  ),
  /** The manager started a regression run; one regression card per platform (`both` = web + mobile). */
  defineEvent(
    'RegressionRequested',
    z.object({
      projectId: Id,
      platform: RegressionPlatform,
      requestedBy: Id,
      regressionCardId: Id,
      /** Every card created for this request (`regressionCardId` is the first). */
      regressionCardIds: z.array(Id).default([]),
    }),
  ),
  /** Pinned desk alert (one open per project): E2E work waits and all testers are busy. */
  defineEvent(
    'TesterBottleneck',
    z.object({
      projectId: Id,
      deskItemId: Id,
      waitingCardIds: z.array(Id),
      busyTesterIds: z.array(Id),
      recommendation: z.object({ hire: z.literal('tester'), count: z.number().int().positive() }),
    }),
  ),
  /** The tester shift could not start: the app is not deployed or Docker is missing; a DevOps request was raised. */
  defineEvent(
    'TestEnvironmentParked',
    z.object({ cardId: Id, requestId: Id, problem: TestEnvProblem, detail: z.string().default('') }),
  ),
  /**
   * "Test without an environment": a builder's test-run question did not park the card. With a DevOps engineer on the
   * workstation it went to DevOps (`requestId`); without one nobody was asked (no `requestId`, `no_devops_engineer`).
   */
  defineEvent(
    'BuilderTestsNotRun',
    z.object({
      cardId: Id,
      requestId: Id.optional(),
      agentId: Id,
      stage: z.string(),
      reason: z.enum(BUILDER_TEST_GAP_REASONS),
      detail: z.string().default(''),
    }),
  ),
  /** The DevOps request of a `BuilderTestsNotRun` completed (done or failed); the card's stage, status and claim do not change. */
  defineEvent(
    'BuilderTestsResultArrived',
    z.object({
      cardId: Id,
      requestId: Id,
      status: z.enum(['done', 'failed']),
      summary: z.string().default(''),
    }),
  ),
  /** The parked card's DevOps request completed: the card returns to the Test queue. */
  defineEvent('TestEnvironmentReady', z.object({ cardId: Id, requestId: Id })),
  /** Large-tier merge: the manager must approve on the desk before `finalize.execute` is queued. */
  defineEvent(
    'FinalizeApprovalRequested',
    z.object({ cardId: Id, action: StoredCompletionAction, deskItemId: Id, requestedBy: Id }),
  ),
  /** The completion action failed (or the approval was refused): the card is back at Finalize. */
  defineEvent(
    'FinalizeFailed',
    z.object({
      cardId: Id,
      action: StoredCompletionAction,
      error: z.string(),
      conflictedFiles: z.array(z.string()).default([]),
      /** The merge approval the owner refused on the Desk (its resolution follows in the same batch). */
      deskItemId: Id.optional(),
    }),
  ),
  /** A reviewer or the BA recorded the requirement checklist of the card (the latest one is the one the finalize gate reads). */
  defineEvent(
    'RequirementChecklistRecorded',
    z.object({
      cardId: Id,
      stage: z.string(),
      agentId: Id,
      role: z.enum(['reviewer', 'ba']),
      items: z.array(ChecklistItemSchema).min(1).max(60),
    }),
  ),
  /** Finalize found required items it would skip: the card waits for the owner's decision on one Desk item. */
  defineEvent(
    'RequirementGapRaised',
    z.object({
      cardId: Id,
      deskItemId: Id,
      action: StoredCompletionAction,
      missing: z.array(ChecklistItemSchema).min(1).max(60),
      requestedBy: Id,
      via: z.enum(['ba', 'manager']),
    }),
  ),
  /** The owner chose "Finish anyway": the agreement is recorded; one backlog follow-up per missing item. */
  defineEvent(
    'RequirementGapAccepted',
    z.object({
      cardId: Id,
      deskItemId: Id,
      acceptedBy: Id,
      /** Who decided: the owner on the Desk, or the CEO under the gap rules (older events: the owner). */
      decidedBy: z.object({ kind: z.enum(['owner', 'ceo']), agentId: Id.optional() }).optional(),
      items: z
        .array(
          z.object({
            text: z.string(),
            kind: z.enum(['requirement', 'acceptance']),
            reason: z.string(),
            backlogItemId: Id,
            /** The row of the daily report's "Finished with a gap" (absent on older events). */
            gapId: Id.optional(),
            reasonClass: GapReasonClass.optional(),
            reasonText: z.string().max(1000).optional(),
            security: z.boolean().optional(),
            neverRan: z.boolean().optional(),
            checkRun: z.object({ id: z.string().max(64), status: z.string().max(20) }).optional(),
          }),
        )
        .max(60),
    }),
  ),
  /** The owner chose "Keep it open": the card goes back to Build. */
  defineEvent(
    'RequirementGapKeptOpen',
    z.object({ cardId: Id, deskItemId: Id, keptBy: Id, note: z.string().max(2000).optional() }),
  ),
  /** A suite card (full suite or regression) got a regression suite job: the runner runs the whole suite in batches. */
  defineEvent(
    'SuiteJobQueued',
    z.object({
      jobId: Id,
      orgId: Id,
      projectId: Id,
      repoId: Id,
      cardId: Id,
      branch: z.string().max(255),
      jobTimeoutMs: z.number().int().positive(),
      queuedAt: z.string(),
    }),
  ),
  /** The job was sent to a workstation as `suite.run` (first time or a resume). */
  defineEvent(
    'SuiteJobDispatched',
    z.object({
      jobId: Id,
      projectId: Id,
      cardId: Id,
      workstationId: Id,
      commandId: Id,
      attempt: z.number().int().min(1),
      deadlineAt: z.string(),
      at: z.string(),
    }),
  ),
  /** The runner started, planned, or began or finished a batch (dozens per job, never per test). */
  defineEvent(
    'SuiteJobProgress',
    z.object({
      jobId: Id,
      projectId: Id,
      phase: z.string().max(30),
      progress: z.record(z.string(), z.unknown()),
      deadlineAt: z.string().nullable(),
      at: z.string(),
    }),
  ),
  /** The job lost its runner (a restart or no answer): it is sent again with `resume`. */
  defineEvent(
    'SuiteJobRequeued',
    z.object({
      jobId: Id,
      projectId: Id,
      attempt: z.number().int().min(1),
      reason: z.string().max(500),
      at: z.string(),
    }),
  ),
  /** The job ended. `verdict` is the server's own reading of the summary, never a bare claim of the runner. */
  defineEvent(
    'SuiteJobFinished',
    z.object({
      jobId: Id,
      projectId: Id,
      cardId: Id,
      status: z.enum(['done', 'timed_out', 'not_run', 'lost', 'cancelled']),
      verdict: z.enum(['passed', 'failed', 'incomplete', 'no_suite']),
      commit: z.string().max(64).nullable(),
      reason: z.string().max(500).nullable(),
      reasonKind: z.string().max(40).nullable(),
      summary: z.record(z.string(), z.unknown()).nullable(),
      failures: z.array(z.record(z.string(), z.unknown())).max(500),
      resultsSha256: z.string().max(64).nullable(),
      at: z.string(),
    }),
  ),
  /** An agent asked in its shift for named test files of its card (`aom test run`); sent to its workstation. */
  defineEvent(
    'CardTestRunRequested',
    z.object({
      runId: Id,
      cardId: Id,
      projectId: Id,
      repoId: Id,
      shiftId: Id,
      agentId: Id.nullable(),
      workstationId: Id,
      files: z.array(z.string().max(300)).max(20),
      headSha: z.string().max(64),
      at: z.string(),
    }),
  ),
  /** The run waits in the merge-check queue (its place) or runs. */
  defineEvent(
    'CardTestRunProgress',
    z.object({
      runId: Id,
      cardId: Id,
      state: z.enum(['queued', 'running']),
      place: z.number().int().min(0).nullable(),
      at: z.string(),
    }),
  ),
  /** The run ended. `result` is the service's result (per suite); the logs are card attachments. */
  defineEvent(
    'CardTestRunFinished',
    z.object({
      runId: Id,
      cardId: Id,
      status: z.enum(['passed', 'failed', 'conflict', 'no_verdict', 'error', 'cancelled']),
      reason: z.string().max(500).nullable(),
      baseSha: z.string().max(64).nullable(),
      testedSha: z.string().max(64).nullable(),
      durationMs: z.number().int().min(0).nullable(),
      result: z.record(z.string(), z.unknown()).nullable(),
      logAttachmentIds: z.record(z.string(), z.string()),
      at: z.string(),
    }),
  ),
] as const;
