import { z } from 'zod';
import { MergeCheckSuiteOutcomeSchema } from '../runs/merge-check.ts';
import { IsoTime } from './common.ts';

/**
 * Display state of a merge check queue entry. Mapping from `merge_check_entries.status`:
 * queued → queued, testing → running, green | landing → landing, landed → passed, red → failed.
 * Withdrawn entries are never shown.
 */
export const MergeCheckStateSchema = z.enum(['queued', 'running', 'landing', 'passed', 'failed']);
export type MergeCheckState = z.infer<typeof MergeCheckStateSchema>;

/** The most fix cards named on one check. */
export const MERGE_CHECK_FIX_CARDS_MAX = 5;
/** The most checks of one card shown on the card page. */
export const MERGE_CHECK_DETAIL_MAX = 10;
/** The most failing tests shown per suite. */
export const MERGE_CHECK_FAILING_SHOWN = 20;

const CardLinkSchema = z.object({ id: z.uuid(), ref: z.string() });

/** What the board shows of a card's latest merge check (`BoardCard.mergeCheck`). */
export const MergeCheckBriefSchema = z.object({
  /** `merge_check_entries.id`. */
  checkId: z.uuid(),
  state: MergeCheckStateSchema,
  repoName: z.string(),
  branch: z.string(),
  /** Queued: 1 = next to run; null otherwise. */
  place: z.number().int().min(1).nullable(),
  /** Queued: how many wait on this repository and branch. */
  queueLength: z.number().int().min(1).nullable(),
  /** Running: how many cards are tested together in the current job (1 = alone). */
  batchSize: z.number().int().min(1).nullable(),
  /** split: a red batch is being split to find the card at fault; confirm: the second run of a failure. */
  retest: z.enum(['split', 'confirm']).nullable(),
  /** Queued or running: the lane waits for DevOps or the owner; the reason. */
  paused: z.string().nullable(),
  /** The entry's last requeue note (for example why a job did not run). */
  note: z.string().nullable(),
  queuedAt: IsoTime,
  /** The first time the entry was tested (kept across retests). */
  startedAt: IsoTime.nullable(),
  /** Running: when the current job started (the clock counts from here). */
  runningSince: IsoTime.nullable(),
  finishedAt: IsoTime.nullable(),
  /** Landing, passed or failed: from the first test to the verdict; null while queued or running. */
  durationMs: z.number().int().min(0).nullable(),
  /** Failed: the failing tests that are this card's fault. */
  failingCount: z.number().int().min(0),
  /** The open fix cards of the suites that also fail on the working branch without the card; empty when none. */
  fixCards: z.array(CardLinkSchema).max(MERGE_CHECK_FIX_CARDS_MAX),
});
export type MergeCheckBrief = z.infer<typeof MergeCheckBriefSchema>;

export const MergeCheckFailingTestSchema = z.object({
  /** `failingTestLabel`: `<file> > <name>`. */
  label: z.string(),
  message: z.string().nullable(),
  /** Set when the test also fails without the card; the open fix card of its suite. */
  base: z.object({ fixCard: CardLinkSchema.nullable() }).nullable(),
  /** A known environment-only failure: its reason. */
  known: z.string().nullable(),
  /** Failed once and passed on the confirm run. */
  flaky: z.boolean(),
});
export type MergeCheckFailingTest = z.infer<typeof MergeCheckFailingTestSchema>;

export const MergeCheckSuiteDtoSchema = z.object({
  name: z.string(),
  outcome: MergeCheckSuiteOutcomeSchema,
  reason: z.string().nullable(),
  passed: z.number().int(),
  failed: z.number().int(),
  skipped: z.number().int(),
  durationMs: z.number().int(),
  failing: z.array(MergeCheckFailingTestSchema).max(MERGE_CHECK_FAILING_SHOWN),
  /** The output tail is stored and can be fetched from the log route. */
  hasLog: z.boolean(),
});
export type MergeCheckSuiteDto = z.infer<typeof MergeCheckSuiteDtoSchema>;

/** One check on the card page (`CardTesting.mergeChecks`): the brief plus the result. */
export const MergeCheckDetailSchema = MergeCheckBriefSchema.extend({
  /** The tested merge result. */
  commit: z.string().nullable(),
  /** The working-branch commit it was tested on. */
  baseCommit: z.string().nullable(),
  /** Set once landed. */
  mergeCommit: z.string().nullable(),
  /** Failed: the other cards of the deciding job. */
  redWith: z.array(CardLinkSchema).max(8),
  suites: z.array(MergeCheckSuiteDtoSchema),
  /** Tests that also fail on the working branch without the card, with the open fix card of their suite. */
  baseFailures: z
    .array(z.object({ suite: z.string(), label: z.string(), fixCard: CardLinkSchema.nullable() }))
    .max(MERGE_CHECK_FAILING_SHOWN),
});
export type MergeCheckDetail = z.infer<typeof MergeCheckDetailSchema>;

/** `GET /api/cards/:id/merge-checks/:checkId/log?suite=<name>`: the stored output tail of one suite. */
export const MergeCheckLogParamsSchema = z.object({ id: z.string().min(1), checkId: z.uuid() });
export const MergeCheckLogQuerySchema = z.object({ suite: z.string().min(1).max(60) });
export type MergeCheckLogQuery = z.infer<typeof MergeCheckLogQuerySchema>;
export const MergeCheckLogDtoSchema = z.object({
  checkId: z.uuid(),
  suite: z.string(),
  text: z.string(),
  /** Always true today: the server stores the tail of the output; the longer log is in the card's evidence message. */
  truncated: z.boolean(),
});
export type MergeCheckLogDto = z.infer<typeof MergeCheckLogDtoSchema>;
