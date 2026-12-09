import { exec, one, rows } from '../db/sql.ts';
import { type Tx, withTx } from '../db/tx.ts';
import { cardParkedOnDeskSql, DESK_HOLDS_SQL, DESK_SUBJECT_LIVE_SQL } from '../queries/desk-attention.ts';
import type { DataMigrationEnv } from './orgs.ts';

/**
 * `desk-attention-rearm-2026-12`: open blocking questions that were released (For your information) although the card
 * they park is merged, in QA and still blocked on them. That was the release rule before a merged card in QA parked on
 * an open item counted as live. Re-arms each such item once: clears the release so it waits on you again and adds a
 * `waiting_again` entry to its trail. Picks an item only through its own `card_blockers` row, and only when clearing the
 * release really makes it Waiting on you. No event is appended, so no push is sent. The update and its record in
 * `data_migrations` commit together, under an advisory lock, so a second run changes nothing.
 */
export const DESK_ATTENTION_REARM_MIGRATION = 'desk-attention-rearm-2026-12';
const LOCK_ID = 7361;

export interface DeskAttentionRearmReport {
  rearmed: Array<{ id: string; ref: string }>;
}

async function rearmParkedHolds(tx: Tx, at: Date): Promise<DeskAttentionRearmReport> {
  const report: DeskAttentionRearmReport = { rearmed: [] };
  const items = await rows<{ id: string; card_id: string; card_ref: string }>(
    tx,
    `SELECT d.id, pc.id AS card_id, pc.ref AS card_ref
       FROM desk_items d
       JOIN LATERAL (
         SELECT c.id, c.ref
           FROM card_blockers b JOIN cards c ON c.id = b.card_id
          WHERE b.desk_item_id = d.id
            AND c.finalize_result->>'mergeCommit' IS NOT NULL
            AND c.stage IN ('qa_steps','manual_qa')
            AND ${cardParkedOnDeskSql('c')}
          ORDER BY c.ref LIMIT 1) pc ON TRUE
      WHERE d.status = 'open' AND d.released_at IS NOT NULL
        AND ${DESK_HOLDS_SQL} AND ${DESK_SUBJECT_LIVE_SQL}
      ORDER BY d.created_at, d.id
      FOR UPDATE OF d`,
  );
  const atIso = at.toISOString();
  for (const it of items) {
    const note = `${it.card_ref} still needs you: it is merged but still waits on this question`;
    const done = await rows(
      tx,
      `UPDATE desk_items SET released_at=NULL, released=NULL, updated_at=$2,
              attention_trail = attention_trail || $3::jsonb
        WHERE id=$1 AND status='open' AND released_at IS NOT NULL
        RETURNING id`,
      [
        it.id,
        at,
        JSON.stringify([
          { at: atIso, kind: 'waiting_again', note, cardId: it.card_id, eventSeq: null, source: 'backfill' },
        ]),
      ],
    );
    if (done.length) report.rearmed.push({ id: it.id, ref: it.card_ref });
  }
  return report;
}

export async function migrateDeskAttentionRearm(
  env: DataMigrationEnv,
): Promise<DeskAttentionRearmReport | null> {
  const { pool, clock, log } = env;
  const done = () =>
    one(pool, 'SELECT 1 FROM data_migrations WHERE name=$1', [DESK_ATTENTION_REARM_MIGRATION]);
  if (await done()) return null;
  const lock = await pool.connect();
  try {
    await lock.query('SELECT pg_advisory_lock($1)', [LOCK_ID]);
    if (await done()) return null;
    const report = await withTx(pool, async (tx) => {
      const r = await rearmParkedHolds(tx, clock.now());
      await exec(
        tx,
        `INSERT INTO data_migrations (name, completed_at, summary) VALUES ($1,$2,$3)
         ON CONFLICT (name) DO NOTHING`,
        [DESK_ATTENTION_REARM_MIGRATION, clock.now(), JSON.stringify(r)],
      );
      return r;
    });
    log(`${DESK_ATTENTION_REARM_MIGRATION}: ${report.rearmed.length} item(s) waiting on you again`);
    return report;
  } finally {
    try {
      await lock.query('SELECT pg_advisory_unlock($1)', [LOCK_ID]);
    } finally {
      lock.release();
    }
  }
}
