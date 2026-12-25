import { one, type Queryable } from '../db/sql.ts';

/**
 * The unitSuiteKeys the merge check covered on the tested result that landed this card. Empty when the card did not
 * land through the merge check (switched off, lane not armed, no service, a landing recorded before the coverage was).
 * The run after the merge is queued inside the finalize result, before the entry is marked landed: the entry is read
 * while it is still 'landing' (or once landed, by its merge commit).
 */
export async function mergeCheckCoverage(
  db: Queryable,
  m: { repoId: string; cardId: string; commit: string | null },
): Promise<Set<string>> {
  const r = await one(
    db,
    `SELECT covered_suites FROM merge_check_entries
      WHERE card_id=$1 AND repo_id=$2 AND (status='landing' OR (status='landed' AND merge_commit IS NOT DISTINCT FROM $3))
      ORDER BY queued_at DESC LIMIT 1`,
    [m.cardId, m.repoId, m.commit],
  );
  return new Set(((r?.covered_suites ?? []) as Array<{ key: string }>).map((s) => s.key));
}
