import type { WorkflowDefinition } from './schema.ts';

/**
 * The one legacy alias of the workflow catalogue. For a few days in October 2026 the lean team flow was registered as a
 * workflow of its own with the key `code-v6`; the owner folded it into the built-in `code` (version 6). The key is NOT a
 * workflow anyone can see or select any more: it exists only so that
 *   - events written before the fold replay (they name the key in `ProjectWorkflowsSet`, `ProjectCreated`, the
 *     `WorkflowVersionRegistered` of its row ...), and
 *   - a database that has not run the fold step yet (data-migrations/lean-rollout.ts, step 5) keeps working: the resolver
 *     maps the key to `code`, and the stored definition of the old row still counts as a lean team workflow.
 * Nothing outside this module, the resolver, the projections and the fold step may name the key.
 */
export const LEGACY_CODE_V6_KEY = 'code-v6';

/** The key a workflow key resolves to (the legacy alias to `code`; every other key as it is). */
export const canonicalWorkflowKey = (key: string): string => (key === LEGACY_CODE_V6_KEY ? 'code' : key);

/**
 * Is this the lean team flow (planning, design for every card, pre-review, owner approval, test deploy, area E2E, manual
 * full suite, groups)? The definition says so (`leanTeam`, set on built-in `code` from version 6); the stored definition
 * of the legacy `code-v6` row predates the flag and counts too. Features come from this, never from a key.
 */
export const isLeanTeamWorkflow = (def: Pick<WorkflowDefinition, 'key' | 'leanTeam'>): boolean =>
  def.leanTeam === true || def.key === LEGACY_CODE_V6_KEY;

const VERDICT_EVENTS: ReadonlySet<string> = new Set(['ReviewApproved', 'TestPassed']);

/** A workflow whose cards get review or test verdicts (the code family, including project variants of it). */
export const hasVerdictStages = (def: Pick<WorkflowDefinition, 'stages'>): boolean =>
  def.stages.some((s) => s.outcomes.some((o) => VERDICT_EVENTS.has(o.event)));

/**
 * A classic workflow whose verdicts are bound to a commit: it has review or test verdicts and is not the lean team flow
 * (built-in `code` v1 to v5 and project variants on them). Its cards record the head at each shift start and land only
 * the commit the verdicts are for, with the lean carry rules.
 */
export const isClassicVerdictWorkflow = (
  def: Pick<WorkflowDefinition, 'key' | 'leanTeam' | 'stages'>,
): boolean => !isLeanTeamWorkflow(def) && hasVerdictStages(def);

/** A workflow with a review verdict to bind a landing to (some outcome approves a review). */
export const hasReviewVerdict = (def: Pick<WorkflowDefinition, 'stages'>): boolean =>
  def.stages.some((s) => s.outcomes.some((o) => o.event === 'ReviewApproved'));

/** The stages whose every outcome is a review verdict (pre-review, review, and the review of a resolved merge). */
export const REVIEW_STAGES: ReadonlySet<string> = new Set(['pre_review', 'review', 'merge_review']);

export type VerdictKind = 'review' | 'test';

/** Which verdict a stage's outcomes are by the stage id alone (a runner's fallback when the brief does not say). */
export function verdictKindOfStage(stage: string): VerdictKind | null {
  if (REVIEW_STAGES.has(stage)) return 'review';
  if (stage === 'test') return 'test';
  return null;
}

/** Which verdict an outcome report is on a workflow with verdicts (lean or classic); null for every other report. */
export function verdictKindOf(
  def: Pick<WorkflowDefinition, 'stages'>,
  stage: string,
  event: string,
): VerdictKind | null {
  if (!hasVerdictStages(def)) return null; // research, feed, business, custom: no verdicts
  if (event === 'ReviewApproved' || REVIEW_STAGES.has(stage)) return 'review';
  if (event === 'TestPassed' || event === 'TestFailed' || stage === 'test') return 'test';
  return null;
}
