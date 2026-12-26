import { z } from 'zod';
import { FinalizeExecutePayloadSchema, FinalizeResultSchema } from '../testing/index.ts';
import { MERGE_CHECK_BATCH_MAX, MergeCheckJobSchema, MergeCheckResultSchema } from './merge-check.ts';

/**
 * The runner commands of the merge-check queue: `mergecheck.run` hands one job to the workstation's merge-check service
 * and answers with its result; `mergecheck.land` lands exactly the tested chain of card merges in one push.
 */

/** A workstation that lands a tested chain with `mergecheck.land`. */
export const MERGE_CHECK_LAND_CAPABILITY = 'merge-check-land:1';
/** The tail of a failed suite's full redacted log that the runner sends with the result. */
export const MERGE_CHECK_LOG_MAX = 200_000;

const Sha = z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/);

/**
 * `mergecheck.run`: the job without its base commit; the runner reads origin's tip of `base.branch` and fills it in,
 * unless `base.commit` is given (a baseline or confirm job on a tested base). A redelivered command finds the job in the
 * service by its id and is never submitted again.
 */
export const MergeCheckRunPayloadSchema = z.object({
  job: MergeCheckJobSchema.omit({ base: true }).extend({
    base: z.object({ branch: z.string().min(1).max(255), commit: Sha.optional() }),
  }),
});
export type MergeCheckRunPayload = z.infer<typeof MergeCheckRunPayloadSchema>;

export const MergeCheckLogSchema = z.object({
  suite: z.string().max(60),
  text: z.string().max(MERGE_CHECK_LOG_MAX),
});
export type MergeCheckLog = z.infer<typeof MergeCheckLogSchema>;

/** `command.result.result` of `mergecheck.run`: the service's result, the tree of the tested base and failed-suite logs. */
export const MergeCheckRunResultSchema = MergeCheckResultSchema.extend({
  baseTree: Sha.nullable(),
  logs: z.array(MergeCheckLogSchema).max(MERGE_CHECK_BATCH_MAX * 8),
});
export type MergeCheckRunResult = z.infer<typeof MergeCheckRunResultSchema>;

/** `mergecheck.cancel`: the card left the queue while its job was waiting or running. */
export const MergeCheckCancelPayloadSchema = z.object({ jobId: z.uuid() });

/** Progress of a `mergecheck.run`: the service started the job (best effort, not acked). */
export const MergeCheckProgressPayloadSchema = z.object({
  jobId: z.uuid(),
  phase: z.enum(['started']),
  baseSha: Sha.optional(),
  /** The service's own job limit: the server's deadline counts from the start with it. */
  jobLimitMin: z.number().int().min(1).optional(),
});
export type MergeCheckProgressPayload = z.infer<typeof MergeCheckProgressPayloadSchema>;

/**
 * `mergecheck.land`: the tested chain, in order. The runner refuses before touching a card when origin's base is not
 * `baseSha`, merges the tested card commits without a rebase, and pushes once only when the final tree is `tree`.
 */
export const MergeCheckLandPayloadSchema = z.object({
  landingId: z.uuid(),
  baseSha: Sha,
  tree: Sha,
  cards: z
    .array(z.object({ finalize: FinalizeExecutePayloadSchema, sha: Sha }))
    .min(1)
    .max(MERGE_CHECK_BATCH_MAX),
});
export type MergeCheckLandPayload = z.infer<typeof MergeCheckLandPayloadSchema>;

export const MergeCheckLandResultSchema = z.object({
  landingId: z.uuid(),
  /** Origin's base is not the tested one (or the push was refused as not a fast-forward): nothing landed. */
  baseMoved: z.boolean().optional(),
  baseNow: z.string().max(64).optional(),
  /** The composed tree differed from the tested tree: nothing was pushed. */
  treeMismatch: z.boolean().optional(),
  /** Per card, in order: the card's own finalize result (a card that failed preparation stops the chain). */
  cards: z.array(FinalizeResultSchema.extend({ cardId: z.uuid() })).max(MERGE_CHECK_BATCH_MAX),
});
export type MergeCheckLandResult = z.infer<typeof MergeCheckLandResultSchema>;
