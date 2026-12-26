import { z } from 'zod';
import {
  CardStatus,
  CardType,
  CompletionAction,
  StoredCompletionAction,
  TestEvidence,
} from '../cards/types.ts';
import { BUILDER_TEST_GAP_REASONS, RegressionPlatform, SuiteKind, TestPlatform } from '../events/testing.ts';
import { AgentTestRunDtoSchema } from '../runs/agent-test-run.ts';
import { CiComparisonReportSchema } from '../runs/ci-compare.ts';
import { TestSuiteResultDtoSchema } from '../runs/integration.ts';
import { IsoTime } from './common.ts';
import { MERGE_CHECK_DETAIL_MAX, MergeCheckDetailSchema } from './merge-check.ts';

/** `POST /api/cards/:id/finalize` (manager). Without a BA (before M7) the manager triggers finalize by hand. */
export const FinalizeCardRequestSchema = z.object({
  /** Overrides the card's completion action (the BA may revise it before finalize). */
  action: CompletionAction.optional(),
});
export type FinalizeCardRequest = z.infer<typeof FinalizeCardRequestSchema>;

export const FinalizeCardResponseSchema = z.object({
  cardId: z.uuid(),
  ref: z.string(),
  /** `awaiting_approval`: a large-tier merge waits for the desk; `running`: `finalize.execute` was queued. */
  state: z.enum(['awaiting_approval', 'running']),
  action: StoredCompletionAction,
  deskItemId: z.uuid().nullable(),
});
export type FinalizeCardResponse = z.infer<typeof FinalizeCardResponseSchema>;

/** `POST /api/projects/:id/regression` (manager): one regression card per platform, queued for testers. */
export const RegressionRequestSchema = z.object({ platform: RegressionPlatform });
export type RegressionRequest = z.infer<typeof RegressionRequestSchema>;
export const RegressionResponseSchema = z.object({
  cards: z.array(z.object({ id: z.uuid(), ref: z.string(), platform: TestPlatform })),
});
export type RegressionResponse = z.infer<typeof RegressionResponseSchema>;

export const TestRunDtoSchema = z.object({
  id: z.uuid(),
  cardId: z.uuid(),
  shiftId: z.uuid().nullable(),
  kind: z.enum(['feature', 'full_suite', 'regression']),
  platform: TestPlatform.nullable(),
  result: z.enum(['passed', 'failed']),
  evidence: TestEvidence,
  /** The CI comparison of a failed suite run (GWP-385). */
  ciComparison: CiComparisonReportSchema.nullable().optional(),
  createdAt: IsoTime,
});
export type TestRunDto = z.infer<typeof TestRunDtoSchema>;

export const RelatedCardSchema = z.object({
  id: z.uuid(),
  ref: z.string(),
  title: z.string(),
  cardType: CardType,
  stage: z.string(),
  status: CardStatus,
});
export type RelatedCard = z.infer<typeof RelatedCardSchema>;

/** Testing and finalize facts of a card, additive on `CardDetailResponse`. */
export const CardTestingSchema = z.object({
  testRuns: z.array(TestRunDtoSchema),
  /** The card this one was spawned from (bug child, suite card) and the cards it spawned. */
  parent: RelatedCardSchema.nullable(),
  children: z.array(RelatedCardSchema),
  /** Waiting on this open bug child (the Test column's "waiting on bug" state). */
  waitingOn: RelatedCardSchema.nullable(),
  /** Set while a tester shift is parked on a DevOps request (app not deployed / Docker missing). */
  parkedOn: z.object({ requestId: z.uuid(), problem: z.string() }).nullable(),
  /** Builder test runs not run under "Test without an environment" (the DB-backed tests were not run). */
  testGaps: z
    .array(
      z.object({
        /** The DevOps request asked to run them; null: no DevOps engineer was on the workstation, nobody was asked. */
        requestId: z.uuid().nullable(),
        reason: z.enum(BUILDER_TEST_GAP_REASONS),
        stage: z.string(),
        at: z.string(),
        detail: z.string(),
        result: z
          .object({ status: z.enum(['done', 'failed']), summary: z.string(), at: z.string() })
          .nullable(),
      }),
    )
    .optional(),
  finalize: z.object({
    /** The manager may press Finalize now (stage finalize, queued, unclaimed). */
    available: z.boolean(),
    action: StoredCompletionAction.nullable(),
    /** Merge on a large-tier card waits for a desk approval first. */
    requiresApproval: z.boolean(),
    /** Why the merge waits for the manager when the reviewer rated it high risk (backlog #70). */
    approvalReason: z.string().nullable().optional(),
    state: z.enum(['idle', 'awaiting_approval', 'running', 'failed']),
    deskItemId: z.uuid().nullable(),
    lastError: z.string().nullable(),
  }),
  suiteKind: SuiteKind.nullable(),
  /** Integration and E2E suites the tester reported on this card (every report, oldest first; backlog #59). */
  suiteResults: z.array(TestSuiteResultDtoSchema).optional(),
  /** The test environment of this card: provisioning, healthy, or kept for inspection after a failure. */
  testEnvironment: z
    .object({
      envId: z.uuid(),
      state: z.string(),
      activity: z.string().nullable(),
      workstationName: z.string(),
      /** Failed card: the environment is kept until then; `canStop` lets the owner stop it earlier. */
      keptUntil: IsoTime.nullable(),
      lastError: z.string().nullable(),
      commit: z.string().nullable(),
      urls: z.array(z.string()),
    })
    .nullable()
    .optional(),
  /** Named test files agents ran for this card through the test service (`aom test run`), newest first: proof. */
  agentRuns: z.array(AgentTestRunDtoSchema).optional(),
  /** The card's merge checks (the queue before the merge), newest first. */
  mergeChecks: z.array(MergeCheckDetailSchema).max(MERGE_CHECK_DETAIL_MAX).optional(),
});
export type CardTesting = z.infer<typeof CardTestingSchema>;
