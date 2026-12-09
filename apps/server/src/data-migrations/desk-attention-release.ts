import { connectHeld } from '../db/pool.ts';
import { exec, one } from '../db/sql.ts';
import { withTx } from '../db/tx.ts';
import { type ReleaseResult, releaseStaleHolds } from '../projections/desk-attention.ts';
import type { DataMigrationEnv } from './orgs.ts';

/**
 * `desk-attention-release-2026-12`: open Desk items that still wait on the owner although what they held moved on before
 * the automatic release existed (GWP-45 merged at 01:57, its environment question stayed open). Applies the release rule
 * once to every such item: card-held items become For your information with the time the last card settled; decision
 * items whose decision is no longer needed are closed by the system. Picks only open items that are not released, so a
 * second run changes nothing; recorded once in `data_migrations`, under an advisory lock.
 */
export const DESK_ATTENTION_RELEASE_MIGRATION = 'desk-attention-release-2026-12';
const LOCK_ID = 7360;

export type DeskAttentionReleaseReport = ReleaseResult;

export async function migrateDeskAttentionRelease(
  env: DataMigrationEnv,
): Promise<DeskAttentionReleaseReport | null> {
  const { pool, clock, log } = env;
  const done = () =>
    one(pool, 'SELECT 1 FROM data_migrations WHERE name=$1', [DESK_ATTENTION_RELEASE_MIGRATION]);
  if (await done()) return null;
  const lock = await connectHeld(pool, 'data-migration desk-attention-release');
  try {
    await lock.query('SELECT pg_advisory_lock($1)', [LOCK_ID]);
    if (await done()) return null;
    const report = await withTx(pool, (tx) => releaseStaleHolds(tx, { eventSeq: null, source: 'backfill' }));
    await exec(
      pool,
      `INSERT INTO data_migrations (name, completed_at, summary) VALUES ($1,$2,$3)
       ON CONFLICT (name) DO NOTHING`,
      [DESK_ATTENTION_RELEASE_MIGRATION, clock.now(), JSON.stringify(report)],
    );
    log(
      `${DESK_ATTENTION_RELEASE_MIGRATION}: ${report.released.length} item(s) released, ${report.closed.length} closed`,
    );
    return report;
  } finally {
    try {
      await lock.query('SELECT pg_advisory_unlock($1)', [LOCK_ID]);
    } finally {
      lock.release();
    }
  }
}
