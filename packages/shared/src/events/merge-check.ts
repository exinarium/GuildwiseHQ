import { z } from 'zod';
import { UNIT_SUITES_MAX } from '../runs/integration.ts';
import { MergeCheckSuiteResultSchema, MergeCheckTestedSchema } from '../runs/merge-check.ts';
import { PostMergeFailingTestSchema } from '../runs/post-merge.ts';
import { defineEvent, Id } from './define.ts';

/**
 * The merge-check queue: a card is tested on the newest working branch before it lands. Lane events go on the project
 * stream, the queueing and the failure of a card on the card stream. The queue tables are projections of these events.
 */

const Branch = z.string().max(255);
const SuiteFailingSchema = z.object({
  suite: z.string().max(60),
  failing: z.array(PostMergeFailingTestSchema).max(60),
});

export const mergeCheckEvents = [
  /** A card in the finalize flow entered the queue of its repository and working branch. */
  defineEvent(
    'MergeCheckQueued',
    z.object({
      entryId: Id,
      orgId: Id,
      projectId: Id,
      repoId: Id,
      branch: Branch,
      cardId: Id,
      cardRef: z.string().max(40),
      workstationId: Id,
      cardSha: z.string().max(64),
      action: z.string().max(20),
      /** What finalizeTail would have recorded: replayed into FinalizeRequested at landing. */
      request: z.record(z.string(), z.unknown()),
      at: z.string(),
    }),
  ),
  /** A job was sent to the home workstation's service: a batch of cards, the base alone, or a confirm run. */
  defineEvent(
    'MergeCheckBatchDispatched',
    z.object({
      batchId: Id,
      orgId: Id,
      projectId: Id,
      repoId: Id,
      branch: Branch,
      kind: z.enum(['cards', 'base', 'confirm']),
      entryIds: z.array(Id).max(8),
      cardIds: z.array(Id).max(8),
      workstationId: Id,
      commandId: Id,
      baseSha: z.string().max(64).nullable(),
      deadlineAt: z.string(),
      at: z.string(),
      /** lower(name) -> unitSuiteKey of every suite the job runs whole (absent: a job recorded before this field). */
      suiteKeys: z.record(z.string().max(60), z.string().max(120)).optional(),
    }),
  ),
  /** The service started the job: the deadline counts from here. */
  defineEvent(
    'MergeCheckBatchStarted',
    z.object({
      batchId: Id,
      projectId: Id,
      baseSha: z.string().max(64).nullable(),
      deadlineAt: z.string(),
      at: z.string(),
    }),
  ),
  /** The job ended (or did not run, or passed its deadline). */
  defineEvent(
    'MergeCheckBatchFinished',
    z.object({
      batchId: Id,
      projectId: Id,
      status: z.enum(['done', 'conflict', 'timed_out', 'not_run', 'cancelled']),
      verdict: z.string().max(20),
      baseSha: z.string().max(64).nullable(),
      baseTree: z.string().max(64).nullable(),
      tested: MergeCheckTestedSchema.nullable(),
      suites: z.array(MergeCheckSuiteResultSchema).max(20),
      reason: z.string().max(500).nullable(),
      reasonKind: z.string().max(40).nullable(),
      attempts: z.number().int().min(0),
      durationMs: z.number().int().min(0),
      /** Base results learned from this job, per suite key (a baseline job, or a landed tested tree). */
      baseResults: z
        .array(
          z.object({ suiteKey: z.string().max(60), failing: z.array(PostMergeFailingTestSchema).max(60) }),
        )
        .max(20)
        .default([]),
      at: z.string(),
    }),
  ),
  /**
   * An entry went back to the queue with its place (split, base moved, not run, limit, discarded, tree mismatch, or the
   * workstation running its job went away).
   */
  defineEvent(
    'MergeCheckEntryRequeued',
    z.object({
      entryId: Id,
      projectId: Id,
      reason: z.enum([
        'split',
        'base_moved',
        'not_run',
        'limit',
        'batch_discarded',
        'tree_mismatch',
        'workstation_lost',
      ]),
      batchCap: z.number().int().min(1).nullable(),
      attempts: z.number().int().min(0),
      note: z.string().max(500).nullable(),
    }),
  ),
  /** A green batch is being landed as one chain on the home workstation. */
  defineEvent(
    'MergeCheckLandingRequested',
    z.object({
      landingId: Id,
      projectId: Id,
      batchId: Id,
      entryIds: z.array(Id).max(8),
      workstationId: Id,
      commandId: Id,
      baseSha: z.string().max(64),
      tree: z.string().max(64),
      /** Base failures and flaky tests reported for these entries (not held for). */
      result: z.record(z.string(), z.unknown()).nullable(),
      at: z.string(),
      /** The unit suites the tested result covered: they do not run again after the merge (absent: none). */
      coveredSuites: z
        .array(z.object({ name: z.string().max(60), key: z.string().max(120), passed: z.boolean() }))
        .max(UNIT_SUITES_MAX)
        .optional(),
    }),
  ),
  defineEvent(
    'MergeCheckEntryLanded',
    z.object({ entryId: Id, projectId: Id, mergeCommit: z.string().max(64).nullable(), at: z.string() }),
  ),
  /** The check is red for this card: it goes back to Build with the failures; nothing of it was merged (card stream). */
  defineEvent(
    'MergeCheckFailed',
    z.object({
      entryId: Id,
      batchId: Id,
      cardId: Id,
      projectId: Id,
      toStage: z.string().max(80),
      failing: z.array(SuiteFailingSchema).max(20),
      baseFailing: z.array(SuiteFailingSchema).max(20),
      reworkNote: z.string().max(20000),
      at: z.string(),
    }),
  ),
  /** The entry left the queue without landing (the card was moved, cancelled or took the conflict route). */
  defineEvent(
    'MergeCheckEntryWithdrawn',
    z.object({ entryId: Id, projectId: Id, reason: z.string().max(200), at: z.string() }),
  ),
  /** One fix card was opened or updated for a failure that is also on the working branch without the cards. */
  defineEvent(
    'MergeCheckBaseFailureReported',
    z.object({
      projectId: Id,
      repoId: Id,
      branch: Branch,
      baseTree: z.string().max(64),
      suiteKey: z.string().max(60),
    }),
  ),
  defineEvent(
    'MergeCheckLanePaused',
    z.object({
      projectId: Id,
      repoId: Id,
      branch: Branch,
      reason: z.string().max(500),
      /** Why: jobs that did not run, the service's limit, or no workstation can run the waiting cards. */
      cause: z.enum(['not_run', 'limit', 'no_workstation']).optional(),
    }),
  ),
  defineEvent('MergeCheckLaneResumed', z.object({ projectId: Id, repoId: Id, branch: Branch })),
  /** The working branch alone was green once: from now on the lane holds cards until their check is green. */
  defineEvent('MergeCheckLaneArmed', z.object({ projectId: Id, repoId: Id, branch: Branch })),
] as const;
