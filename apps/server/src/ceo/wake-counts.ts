import { exec, type Queryable, rows } from '../db/sql.ts';

/**
 * Wakes per reason and hour (GWP-601): `woken` when a wake was written, `held` when a pass or a dedupe kept it back, so
 * the number of wakes for nothing can be measured. Read by `aom ceo snapshot --section wakes`.
 */

/** Hours older than this are pruned. */
export const WAKE_COUNTS_KEEP_DAYS = 30;

export type WakeCountOutcome = 'woken' | 'held';

export async function countWake(
  db: Queryable,
  orgId: string,
  reason: string,
  outcome: WakeCountOutcome,
  now: Date,
  n = 1,
): Promise<void> {
  await exec(
    db,
    `INSERT INTO ceo_wake_counts (org_id, hour, reason, outcome, n) VALUES ($1, date_trunc('hour', $2::timestamptz), $3, $4, $5)
     ON CONFLICT (org_id, hour, reason, outcome) DO UPDATE SET n = ceo_wake_counts.n + EXCLUDED.n`,
    [orgId, now, reason.slice(0, 120), outcome, n],
  );
}

export interface WakeCount {
  reason: string;
  woken: number;
  held: number;
}

/** The counts per reason since `since`, the most frequent first. */
export async function wakeCounts(db: Queryable, orgId: string, since: Date): Promise<WakeCount[]> {
  const list = await rows<{ reason: string; woken: number; held: number }>(
    db,
    `SELECT reason,
            COALESCE(sum(n) FILTER (WHERE outcome='woken'), 0)::int AS woken,
            COALESCE(sum(n) FILTER (WHERE outcome='held'), 0)::int AS held
       FROM ceo_wake_counts WHERE org_id=$1 AND hour >= date_trunc('hour', $2::timestamptz)
      GROUP BY reason ORDER BY sum(n) DESC, reason`,
    [orgId, since],
  );
  return list.map((r) => ({ reason: r.reason, woken: Number(r.woken), held: Number(r.held) }));
}

export async function pruneWakeCounts(db: Queryable, now: Date): Promise<void> {
  await exec(db, `DELETE FROM ceo_wake_counts WHERE hour < $1`, [
    new Date(now.getTime() - WAKE_COUNTS_KEEP_DAYS * 86_400_000),
  ]);
}

/** The reason a wake is counted under: operator wakes by their cause (`operator_stuck:unclaimed`). */
export function countedReason(reason: string, detail?: Record<string, unknown> | undefined): string {
  const cause = detail?.cause;
  return reason === 'operator_stuck' && typeof cause === 'string' ? `operator_stuck:${cause}` : reason;
}
