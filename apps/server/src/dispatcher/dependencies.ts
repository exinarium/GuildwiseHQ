import { type DependencyKind, dependencyKindOf, type Stage, type WorkflowDefinition } from '@aom/shared';
import { type Queryable, rows } from '../db/sql.ts';

/**
 * A dependency counts as satisfied once its work has LANDED on the working branch (backlog #80): the card is done or
 * cancelled, or it passed Finalize with a merge (`merged_into_working_at`, set by the `merge` completion action or, for
 * a `pr`/`push_branch` card of a phase, by the merge check that sees the branch in the working branch). A card that
 * waits in Manual QA or an approval step after a merge-finalize has landed. A pr card whose merge was not detected
 * counts at done, as before. `dc` is the alias of the dependency card.
 */
export const landedSql = (dc = 'dc'): string =>
  `(${dc}.status IN ('done','cancelled') OR ${dc}.merged_into_working_at IS NOT NULL)`;

/**
 * SQL: card `c` has an undecided cancelled dependency, or a branch rebuild without that card's commit is in flight
 * (`dependency_decisions`, migration 3074). It holds the card at every agent stage, planning included, and every landing
 * path refuses it. Independent of landedSql: a cancelled dependency still counts as landed for everything else.
 */
export const decisionHoldSql = (c = 'c'): string =>
  `EXISTS (SELECT 1 FROM dependency_decisions xdd WHERE xdd.card_id = ${c}.id
             AND (xdd.state = 'open' OR xdd.rebuild_state = 'pending'))`;

export interface DependencyState {
  id: string;
  ref: string;
  title: string;
  status: string;
  stage: string;
  landed: boolean;
  /** Finalized and merged, but the card itself is not done yet (Manual QA, approval step). */
  landedEarly: boolean;
  /** Who set this order and when (null for orders older than the record). */
  addedBy: { kind: 'user' | 'agent' | 'system'; name: string | null } | null;
  addedAt: Date | null;
  /** 'code' (needs the code) or 'order' (only the order). */
  kind: DependencyKind;
  /** How it acts for this card: its kind, but 'code' for 'order' on a workflow that cannot build ahead (orderBuildsAhead). */
  actsAs: DependencyKind;
  /** When it first counted as landed (null while it has not, or for a landing before the stamp existed). */
  landedAt: Date | null;
  /** It landed with code (merged or done; a card cancelled without a merge brings none). */
  landedWithCode: boolean;
}

/**
 * Whether the order gate holds a card at its current stage: the TS mirror of the waiting rule in dispatcher/candidates.ts
 * (keep the two in step). Not at planning; the design stage only while it would have to cut a branch; every other stage.
 * The architect's design stage that may run read-only (no worktree, not investigation-only) is not held: whether a runner
 * can do that is per runner, so the board does not report it waiting.
 */
export function orderHoldsStage(
  c: {
    stage: string;
    repo_id: string | null;
    worktree_path: string | null;
    worktree_card_id: string | null;
    investigation_only?: boolean | null;
  },
  claimRole?: string | null,
): boolean {
  if (c.stage === 'planning') return false;
  if (!c.stage.startsWith('investigate')) return true;
  const cutsBranch = c.repo_id !== null && c.worktree_path === null && c.worktree_card_id === null;
  if (!cutsBranch) return false;
  return !(claimRole === 'architect' && c.investigation_only !== true);
}

/** Whether a workflow stage approves a review (pre-review, review, merge review). */
const approvesReview = (s: Pick<Stage, 'outcomes'>): boolean =>
  s.outcomes.some((o) => o.event === 'ReviewApproved');

/**
 * Whether a card on this workflow may be built ahead of an 'only the order' dependency. Only when the merge point is
 * known (a Finalize stage) and every stage that approves a review rebases onto the working branch when its shift starts
 * (`rebaseBefore`: the lean team flow). The re-check (orderRecheckDueSql) relies on that: what landed before the review
 * started is in the reviewed commit. A classic verdict workflow (code v1 to v5) reviews and tests the card's own commit
 * without a rebase, and a workflow with no review has nothing that re-verifies it on the working branch: there 'only the
 * order' acts as 'needs the code' (fails closed). orderBuildsAheadSql is the SQL mirror: change both together.
 */
export function orderBuildsAhead(def: Pick<WorkflowDefinition, 'stages'>): boolean {
  const reviews = def.stages.filter(approvesReview);
  return (
    def.stages.some((s) => s.id === 'finalize') &&
    reviews.length > 0 &&
    reviews.every((s) => s.rebaseBefore === true)
  );
}

/** SQL mirror of orderBuildsAhead for card `c` (read from its pinned workflow definition). */
export const orderBuildsAheadSql = (c = 'c'): string =>
  `EXISTS (SELECT 1 FROM workflow_versions bwv WHERE bwv.id = ${c}.workflow_version_id
     AND bwv.definition->'stages' @> '[{"id":"finalize"}]'::jsonb
     AND bwv.definition->'stages' @> '[{"outcomes":[{"event":"ReviewApproved"}]}]'::jsonb
     AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(bwv.definition->'stages') bst
                      WHERE bst->'outcomes' @> '[{"event":"ReviewApproved"}]'::jsonb
                        AND bst->'rebaseBefore' IS DISTINCT FROM 'true'::jsonb))`;

/**
 * SQL: how dependency row `d` acts for card `c`: its kind, except that 'only the order' acts as 'code' on a workflow
 * that cannot build ahead (orderBuildsAhead). Use it wherever a rule depends on the kind (DependencyState.actsAs in TS).
 */
export const actsAsSql = (d = 'd', c = 'c'): string =>
  `(CASE WHEN ${d}.kind = 'order' AND ${orderBuildsAheadSql(c)} THEN 'order' ELSE 'code' END)`;

/**
 * SQL: does dependency row `d` hold card `c` at its current stage (on top of the stage rule of the order gate)? `code`:
 * every stage the gate covers; `order`: only at Finalize, or at every stage when the card's workflow cannot build ahead
 * (orderBuildsAhead: no Finalize, or a review that does not rebase; it fails closed). dependencyHoldsStage is the TS
 * mirror: change both together.
 */
export const holdsAtStageSql = (d = 'd', c = 'c'): string =>
  `(${d}.kind <> 'order' OR ${c}.stage = 'finalize' OR NOT ${orderBuildsAheadSql(c)})`;

/** TS mirror of the order gate with the kind (holdsAtStageSql plus orderHoldsStage): does this dependency hold the card now? */
export function dependencyHoldsStage(
  kind: DependencyKind | null | undefined,
  c: Parameters<typeof orderHoldsStage>[0],
  claimRole: string | null | undefined,
  buildsAhead: boolean,
): boolean {
  if (dependencyKindOf(kind) === 'order' && buildsAhead) return c.stage === 'finalize';
  return orderHoldsStage(c, claimRole);
}

/**
 * SQL: the newest time card `c`'s code was verified: its latest review approval, or else its latest build handoff (a
 * re-check build starts on the working branch). Measured at the START of that shift: review rebases onto the working
 * branch when its shift starts (a card is built ahead only on such a workflow: orderBuildsAhead), so only what landed
 * before then is in the reviewed commit; what landed during the shift is not (and test and the landing rebase run no
 * checks). The merge review of a resolved conflict does not rebase, so it does not count. A handoff without a shift
 * falls back to its own time. A card built ahead on another card's branch that was moved onto the working branch with
 * its tree unchanged counts as verified at the time that move was asked for (`stack_verified_at`): the runner fetched
 * the working branch after it, and the identical tree is what was verified.
 */
const lastVerifiedSql = (
  c: string,
): string => `GREATEST(COALESCE((SELECT max(COALESCE(vs.started_at, h.created_at))
     FROM card_handoffs h LEFT JOIN shifts vs ON vs.id = h.shift_id
     WHERE h.card_id = ${c}.id AND ((h.stage = 'review' AND h.outcome = 'approve') OR h.stage = 'build')),
   '-infinity'::timestamptz), COALESCE(${c}.stack_verified_at, '-infinity'::timestamptz))`;

/**
 * SQL condition on dependency row `od` (other card `oc`) of card `c`: it landed with code after `c` was last verified,
 * so `c` is checked again with that code before it merges. Any kind counts, not only the current one: the kind can be
 * changed after the card was built ahead ('only the order' to 'needs the code'), and a 'needs the code' dependency added
 * after the card was verified was not in it either; on the normal path a 'needs the code' dependency landed before the
 * card's build started, so it never matches. Only on a workflow that can build ahead (orderBuildsAhead): elsewhere every
 * dependency holds every stage until it lands, and lastVerifiedSql does not mean "verified on the working branch".
 */
const recheckDueOnSql = (c: string): string =>
  `${c}.investigation_only IS NOT TRUE AND ${orderBuildsAheadSql(c)}
     AND (oc.merged_into_working_at IS NOT NULL OR oc.status = 'done') AND oc.landed_at IS NOT NULL
     AND oc.landed_at > ${lastVerifiedSql(c)}`;

/**
 * SQL: card `c` was verified before one of its dependencies landed with code (built ahead of an 'only the order'
 * dependency, also when its kind was changed since), so it is checked again with that code before it merges
 * (requirement: a change in the first card never lands untested in the second).
 */
export const orderRecheckDueSql = (c = 'c'): string => `(EXISTS (
  SELECT 1 FROM card_dependencies od JOIN cards oc ON oc.id = od.depends_on_card_id
   WHERE od.card_id = ${c}.id AND ${recheckDueOnSql(c)}))`;

/** The dependencies of a card with whether each one has landed. */
export async function dependencyStates(db: Queryable, cardId: string): Promise<DependencyState[]> {
  const r = await rows(
    db,
    `SELECT dc.id, dc.ref, dc.title, dc.status, dc.stage, ${landedSql('dc')} AS landed,
            (dc.status NOT IN ('done','cancelled') AND dc.merged_into_working_at IS NOT NULL) AS landed_early,
            d.added_by_kind, d.added_at, d.kind, ${actsAsSql('d', 'c')} AS acts_as, dc.landed_at,
            (dc.merged_into_working_at IS NOT NULL OR dc.status = 'done') AS landed_with_code,
            CASE d.added_by_kind WHEN 'agent' THEN (SELECT a.name FROM agents a WHERE a.id = d.added_by_id)
                                 WHEN 'user' THEN (SELECT u.display_name FROM users u WHERE u.id = d.added_by_id) END AS added_by_name
       FROM card_dependencies d JOIN cards dc ON dc.id = d.depends_on_card_id JOIN cards c ON c.id = d.card_id
      WHERE d.card_id=$1 ORDER BY dc.number`,
    [cardId],
  );
  return r.map((d) => ({
    id: d.id,
    ref: d.ref,
    title: d.title,
    status: d.status,
    stage: d.stage,
    landed: !!d.landed,
    landedEarly: !!d.landed_early,
    addedBy: d.added_by_kind ? { kind: d.added_by_kind, name: d.added_by_name ?? null } : null,
    addedAt: d.added_at ?? null,
    kind: dependencyKindOf(d.kind),
    actsAs: dependencyKindOf(d.acts_as),
    landedAt: d.landed_at ?? null,
    landedWithCode: !!d.landed_with_code,
  }));
}

export interface OrderGate {
  /**
   * The card is built on another card's branch and not yet moved onto the working branch (build ahead): it never lands
   * like this, also when that card was cancelled (a cancelled card counts as landed but brings no code).
   */
  stackedOn: { ref: string; sha: string | null } | null;
  /** Dependencies of any kind that have not landed: the card may not land before them. */
  waitingFor: DependencyState[];
  /** Dependencies that landed with code after the card was last verified (built ahead): it is checked again first. */
  recheck: DependencyState[];
  /** Cancelled dependencies whose decision is open, or whose branch rebuild is in flight: the card may not land. */
  decisions: { cancelledRef: string; state: 'open' | 'rebuild_pending' }[];
}

/** The gate for a card about to land (every landing path asserts it): what it still waits for and what it must re-check. */
export async function orderGate(db: Queryable, card: { id: string }): Promise<OrderGate> {
  const deps = await dependencyStates(db, card.id);
  const waitingFor = deps.filter((d) => !d.landed);
  const due = await rows<{ id: string }>(
    db,
    `SELECT oc.id FROM cards c JOIN card_dependencies od ON od.card_id = c.id JOIN cards oc ON oc.id = od.depends_on_card_id
      WHERE c.id = $1 AND ${recheckDueOnSql('c')}`,
    [card.id],
  );
  const dueIds = new Set(due.map((r) => r.id));
  const stack = await rows<{ ref: string; sha: string | null }>(
    db,
    `SELECT sb.ref, c.stack_base_sha AS sha FROM cards c JOIN cards sb ON sb.id = c.stack_base_card_id WHERE c.id = $1`,
    [card.id],
  );
  const stackedOn = stack[0] ? { ref: stack[0].ref, sha: stack[0].sha ?? null } : null;
  const decisions = await rows<{ ref: string; state: string }>(
    db,
    `SELECT a.ref, x.state FROM dependency_decisions x JOIN cards a ON a.id = x.cancelled_card_id
      WHERE x.card_id = $1 AND (x.state = 'open' OR x.rebuild_state = 'pending') ORDER BY a.number`,
    [card.id],
  );
  return {
    stackedOn,
    waitingFor,
    recheck: deps.filter((d) => dueIds.has(d.id)),
    decisions: decisions.map((d) => ({
      cancelledRef: d.ref,
      state: d.state === 'open' ? ('open' as const) : ('rebuild_pending' as const),
    })),
  };
}

/** "GWP-1, GWP-2" for a list of dependencies. */
export const dependencyRefs = (deps: { ref: string }[]): string => deps.map((d) => d.ref).join(', ');
