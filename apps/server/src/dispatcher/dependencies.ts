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

/** The dependencies of a card with whether each one has landed. */
export async function dependencyStates(db: Queryable, cardId: string): Promise<DependencyState[]> {
  const r = await rows(
    db,
    `SELECT dc.id, dc.ref, dc.title, dc.status, dc.stage, ${landedSql('dc')} AS landed,
            (dc.status NOT IN ('done','cancelled') AND dc.merged_into_working_at IS NOT NULL) AS landed_early,
            d.added_by_kind, d.added_at,
            CASE d.added_by_kind WHEN 'agent' THEN (SELECT a.name FROM agents a WHERE a.id = d.added_by_id)
                                 WHEN 'user' THEN (SELECT u.display_name FROM users u WHERE u.id = d.added_by_id) END AS added_by_name
       FROM card_dependencies d JOIN cards dc ON dc.id = d.depends_on_card_id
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
  }));
}
