import type { GapFinishEntry, GapReasonClass } from '@aom/shared';
import { type Queryable, rows } from '../db/sql.ts';

/** Every item a card was finished without since `since` (the daily report's "Finished with a gap"), oldest first. */
export async function gapFinishesOfPeriod(
  db: Queryable,
  orgId: string,
  since: Date,
): Promise<GapFinishEntry[]> {
  const found = await rows(
    db,
    `SELECT g.item_kind, g.item_text, g.reason_class, g.reason, g.check_run_id, g.check_run_status, g.decided_by,
            c.ref, c.title
       FROM card_gap_finishes g JOIN cards c ON c.id = g.card_id
      WHERE g.org_id=$1 AND g.created_at > $2
      ORDER BY g.created_at, c.ref, g.id LIMIT 100`,
    [orgId, since],
  );
  return found.map((r) => ({
    cardRef: String(r.ref),
    cardTitle: String(r.title),
    itemKind: r.item_kind === 'acceptance' ? 'acceptance' : 'requirement',
    itemText: String(r.item_text),
    reasonClass: (r.reason_class as GapReasonClass | null) ?? null,
    reason: String(r.reason),
    checkRun: r.check_run_id
      ? { id: String(r.check_run_id), status: String(r.check_run_status ?? '') }
      : null,
    decidedBy: r.decided_by === 'ceo' ? 'ceo' : 'owner',
  }));
}
