import { BUILD_AHEAD_STAGES, PASSED_REVIEW_STAGES } from '@aom/shared';
import { landedSql } from './dependencies.ts';

/**
 * Build ahead on 'needs the code' (a card built on another card's branch: stacked). SQL helpers, pure strings like
 * landedSql. A card is stacked when `stack_base_card_id` is set; it is cleared once the card was moved onto the working
 * branch after its base card landed.
 */

const list = (xs: readonly string[]): string => `ARRAY[${xs.map((x) => `'${x}'`).join(',')}]::text[]`;

/** SQL: card `x` has passed review at its current head (another card may be built on that commit). */
export const passedReviewSql = (x: string): string =>
  `(${x}.status <> 'cancelled' AND ${x}.reviewed_sha IS NOT NULL AND ${x}.reviewed_sha = ${x}.head_sha
    AND ${x}.stage = ANY (${list(PASSED_REVIEW_STAGES)}))`;

/**
 * SQL: stacked card `c` is up to date with its base card: the base has not landed, has passed review at its head, and
 * `c` is built on exactly that head with no update pending. Or, at Build only, it is the build that resolves a
 * conflicted update onto that target (`stack_conflict_onto`: the base's head, or 'working' after the base landed).
 */
export const stackFreshSql = (c = 'c'): string =>
  `(${c}.stack_restack_pending_at IS NULL AND EXISTS (SELECT 1 FROM cards sb WHERE sb.id = ${c}.stack_base_card_id
     AND ((NOT ${landedSql('sb')} AND ${passedReviewSql('sb')}
           AND (${c}.stack_base_sha = sb.head_sha OR (${c}.stage = 'build' AND ${c}.stack_conflict_onto = sb.head_sha)))
          OR (${c}.stage = 'build' AND ${c}.stack_conflict_onto = 'working'
              AND (sb.merged_into_working_at IS NOT NULL OR sb.status = 'done')))))`;

/**
 * SQL clause of the candidate query: a stacked card is never dispatched to Finalize (it is moved onto the working
 * branch and checked again first), and at the build-ahead stages only while it is up to date with its base card. A stage
 * that is not a build-ahead stage keeps the dependency rule of the order gate.
 */
export const stackDispatchSql = (c = 'c'): string =>
  `(${c}.stack_base_card_id IS NULL OR (${c}.stage <> 'finalize'
     AND (${c}.stage <> ALL (${list(BUILD_AHEAD_STAGES)}) OR ${stackFreshSql(c)})))`;
