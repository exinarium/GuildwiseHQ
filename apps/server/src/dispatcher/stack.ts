import { BUILD_AHEAD_STAGES, PASSED_REVIEW_STAGES, STACK_CAPABILITY } from '@aom/shared';
import { holdsAtStageSql, landedSql } from './dependencies.ts';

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

/**
 * SQL: the open 'needs the code' dependency T of card `c` that `c` may be built on (its stack top), or NULL. Every
 * other dependency that holds `c` at its stage and has not landed must lie on T's stack chain (rule 2 of the design:
 * one open dependency, or several on one chain). An 'only the order' dependency that does not hold the card at its
 * stage is ignored, as everywhere; one that acts as 'code' holds and so prevents stacking unless it is on the chain.
 */
export const stackTopSql = (c = 'c'): string =>
  `(SELECT t.id FROM card_dependencies td JOIN cards t ON t.id = td.depends_on_card_id
     WHERE td.card_id = ${c}.id AND td.kind = 'code' AND NOT ${landedSql('t')}
       AND NOT EXISTS (SELECT 1 FROM card_dependencies o JOIN cards oc ON oc.id = o.depends_on_card_id
                        WHERE o.card_id = ${c}.id AND oc.id <> t.id AND NOT ${landedSql('oc')}
                          AND ${holdsAtStageSql('o', c)} AND NOT (oc.id = ANY (t.stack_chain)))
     ORDER BY t.number LIMIT 1)`;

/**
 * SQL for the dependency clause of the candidate query (next to holdsAtStageSql): the not-landed dependency `dc` of card
 * `c` does not hold `c` at a build-ahead stage when
 * - `c` is stacked and `dc` is its base card or on its chain (freshness is checked by stackDispatchSql), or
 * - `c` is not stacked, has no card branch yet and is at Build, its stack top T exists, `dc` is T or on T's chain, T has
 *   passed review, and the agent's workstation (`ws`) is T's home with a runner that builds ahead.
 * Every other case keeps the wait until `dc` has landed.
 */
export const stackExemptSql = (dc = 'dc', c = 'c', ws = '$6'): string =>
  `(${c}.stage = ANY (${list(BUILD_AHEAD_STAGES)}) AND (
     (${c}.stack_base_card_id IS NOT NULL AND (${dc}.id = ${c}.stack_base_card_id OR ${dc}.id = ANY (${c}.stack_chain)))
     OR (${c}.stack_base_card_id IS NULL AND ${c}.stage = 'build' AND ${c}.repo_id IS NOT NULL
         AND ${c}.worktree_path IS NULL AND ${c}.worktree_card_id IS NULL
         AND EXISTS (SELECT 1 FROM cards t WHERE t.id = ${stackTopSql(c)}
                      AND (${dc}.id = t.id OR ${dc}.id = ANY (t.stack_chain))
                      AND ${passedReviewSql('t')} AND t.repo_id = ${c}.repo_id AND t.branch_name IS NOT NULL
                      AND t.home_workstation_id = ${ws}
                      AND EXISTS (SELECT 1 FROM workstation_capabilities wc
                                   WHERE wc.workstation_id = ${ws} AND '${STACK_CAPABILITY}' = ANY (wc.capabilities)))))
   )`;

/** TS mirror of stackExemptSql for the board's verdict (dependencyHoldsStage): change both together. */
export function stackExempt(
  c: { stage: string; stackBaseCardId: string | null; stackChain: readonly string[] },
  dependencyCardId: string,
  top: { id: string; chain: readonly string[]; passedReview: boolean; home: boolean } | null,
  hasWorktree: boolean,
): boolean {
  if (!(BUILD_AHEAD_STAGES as readonly string[]).includes(c.stage)) return false;
  if (c.stackBaseCardId)
    return dependencyCardId === c.stackBaseCardId || c.stackChain.includes(dependencyCardId);
  if (c.stage !== 'build' || hasWorktree || !top) return false;
  return (
    (dependencyCardId === top.id || top.chain.includes(dependencyCardId)) && top.passedReview && top.home
  );
}
