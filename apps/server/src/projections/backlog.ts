import type { EventOf } from '@aom/shared';
import { exec, one, type Queryable } from '../db/sql.ts';
import type { Projector, StoredEvent } from '../eventstore/types.ts';

const ev = <
  T extends
    | 'BacklogItemAdded'
    | 'BacklogItemEdited'
    | 'BacklogItemFlagged'
    | 'BacklogItemDropped'
    | 'BacklogItemReopened'
    | 'BacklogItemTriaged'
    | 'BacklogItemLinked'
    | 'BacklogItemUnlinked'
    | 'BacklogItemSent'
    | 'BacklogSuggestionsReported',
>(
  e: StoredEvent,
) => e.event as EventOf<T>;

/** Events written before the mark existed: a key's write is recognised by its actor, an operator user (the migration does the same). */
async function writtenByKey(tx: Queryable, e: StoredEvent, outside: unknown): Promise<boolean> {
  if (outside) return true;
  if (e.actor.kind !== 'user' || !('id' in e.actor) || !e.actor.id) return false;
  return !!(await one(tx, `SELECT 1 AS x FROM users WHERE id=$1 AND kind='operator'`, [e.actor.id]));
}

/** Project backlog. Every write uses the event's time, never now(), so a rebuild gives the same rows. */
export const backlogProjectors: Record<string, Projector> = {
  BacklogItemAdded: async (tx, e) => {
    const p = ev<'BacklogItemAdded'>(e).payload;
    const agent = p.source.kind === 'agent' ? p.source : null;
    const cardSrc = p.source;
    const byKey = await writtenByKey(tx, e, p.outside);
    await exec(
      tx,
      `INSERT INTO backlog_items (id, org_id, project_id, title, description, priority, tags, flagged, status,
         source_kind, source_user_id, source_agent_id, source_agent_name, source_shift_id, source_card_id,
         source_card_ref, created_at, updated_at, outside_title, outside_description, outside_key_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'open',$9,$10,$11,$12,$13,$14,$15,$16,$16,$17,$17,
         CASE WHEN $17 THEN COALESCE($18::uuid, (SELECT k.id FROM org_api_keys k WHERE k.operator_user_id = $10 LIMIT 1)) END)
       ON CONFLICT (id) DO NOTHING`,
      [
        p.itemId,
        e.scope.orgId,
        p.projectId,
        p.title,
        p.description,
        p.priority,
        p.tags,
        p.flagged,
        p.source.kind,
        p.source.kind === 'owner' ? p.source.userId : null,
        agent?.agentId ?? null,
        agent?.agentName ?? null,
        agent?.shiftId ?? null,
        cardSrc.cardId ?? null,
        cardSrc.cardRef ?? null,
        e.createdAt,
        byKey,
        p.outside?.keyId ?? null,
      ],
    );
  },

  BacklogItemEdited: async (tx, e) => {
    const p = ev<'BacklogItemEdited'>(e).payload;
    const byKey = await writtenByKey(tx, e, p.outside);
    const cleared = p.outsideCleared ?? [];
    await exec(
      tx,
      `UPDATE backlog_items SET title = COALESCE($2, title), description = COALESCE($3, description),
         priority = COALESCE($4, priority), tags = COALESCE($5, tags), updated_at = $6,
         outside_title = CASE WHEN $7 AND $2 IS NOT NULL THEN true WHEN $9 THEN false ELSE outside_title END,
         outside_description = CASE WHEN $7 AND $3 IS NOT NULL THEN true WHEN $10 THEN false ELSE outside_description END,
         outside_key_id = CASE WHEN $7 AND ($2 IS NOT NULL OR $3 IS NOT NULL)
           THEN COALESCE($8::uuid, outside_key_id, (SELECT k.id FROM org_api_keys k WHERE k.operator_user_id = $11 LIMIT 1))
           ELSE outside_key_id END
       WHERE id = $1`,
      [
        p.itemId,
        p.title ?? null,
        p.description ?? null,
        p.priority ?? null,
        p.tags ?? null,
        e.createdAt,
        byKey,
        p.outside?.keyId ?? null,
        cleared.includes('title'),
        cleared.includes('description'),
        e.actor.kind === 'user' && 'id' in e.actor ? (e.actor.id ?? null) : null,
      ],
    );
  },

  BacklogItemFlagged: async (tx, e) => {
    const p = ev<'BacklogItemFlagged'>(e).payload;
    await exec(tx, `UPDATE backlog_items SET flagged=$2, updated_at=$3 WHERE id=$1`, [
      p.itemId,
      p.flagged,
      e.createdAt,
    ]);
  },

  BacklogItemDropped: async (tx, e) => {
    const p = ev<'BacklogItemDropped'>(e).payload;
    await exec(
      tx,
      `UPDATE backlog_items SET status='dropped', dropped_by_card_id=$3, dropped_by_card_ref=$4, updated_at=$2,
         drop_reason=$5, dropped_by=$6
       WHERE id=$1`,
      [
        p.itemId,
        e.createdAt,
        p.cardId ?? null,
        p.cardRef ?? null,
        p.reason ?? null,
        p.by ?? (p.cardId ? 'card' : 'owner'),
      ],
    );
  },

  BacklogItemReopened: async (tx, e) => {
    const p = ev<'BacklogItemReopened'>(e).payload;
    await exec(
      tx,
      `UPDATE backlog_items SET status='open', dropped_by_card_id=NULL, dropped_by_card_ref=NULL, drop_reason=NULL,
         dropped_by=NULL, triage_verdict=NULL, triage_state=NULL, triage_reason=NULL, triage_why=NULL,
         triage_run_key=NULL, triage_label=NULL, triaged_at=NULL, updated_at=$2 WHERE id=$1 AND status='dropped'`,
      [p.itemId, e.createdAt],
    );
  },

  BacklogItemTriaged: async (tx, e) => {
    const p = ev<'BacklogItemTriaged'>(e).payload;
    await exec(
      tx,
      `INSERT INTO backlog_triage_verdicts (item_id, run_key, org_id, project_id, verdict, rule, reason, state, why,
         repeat_of_id, card_ref, desk_item_id, level, release_label, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$15)
       ON CONFLICT (item_id, run_key) DO UPDATE SET verdict=EXCLUDED.verdict, rule=EXCLUDED.rule, reason=EXCLUDED.reason,
         state=EXCLUDED.state, why=EXCLUDED.why, repeat_of_id=EXCLUDED.repeat_of_id, card_ref=EXCLUDED.card_ref,
         desk_item_id=COALESCE(EXCLUDED.desk_item_id, backlog_triage_verdicts.desk_item_id), level=EXCLUDED.level,
         updated_at=EXCLUDED.updated_at`,
      [
        p.itemId,
        p.runKey,
        e.scope.orgId,
        e.scope.projectId,
        p.verdict,
        p.rule,
        p.reason,
        p.state,
        p.why ?? null,
        p.repeatOfId ?? null,
        p.cardRef ?? null,
        p.deskItemId ?? null,
        p.level,
        p.releaseLabel ?? null,
        e.createdAt,
      ],
    );
    await exec(
      tx,
      `UPDATE backlog_items SET triage_verdict=$2, triage_state=$3, triage_reason=$4, triage_why=$5, triage_run_key=$6,
         triage_label=$7, triaged_at=$8 WHERE id=$1`,
      [p.itemId, p.verdict, p.state, p.reason, p.why ?? null, p.runKey, p.releaseLabel ?? null, e.createdAt],
    );
  },

  /** Links are kept after a drop (the item shows which card closed it); only a removal or a cancel deletes one. */
  BacklogItemLinked: async (tx, e) => {
    const p = ev<'BacklogItemLinked'>(e).payload;
    await exec(
      tx,
      `INSERT INTO backlog_item_cards (item_id, card_id, org_id, project_id, card_ref, linked_at)
       VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (item_id, card_id) DO NOTHING`,
      [p.itemId, p.cardId, e.scope.orgId, e.scope.projectId, p.cardRef, e.createdAt],
    );
  },

  BacklogItemUnlinked: async (tx, e) => {
    const p = ev<'BacklogItemUnlinked'>(e).payload;
    await exec(tx, `DELETE FROM backlog_item_cards WHERE item_id=$1 AND card_id=$2`, [p.itemId, p.cardId]);
  },

  BacklogItemSent: async (tx, e) => {
    const p = ev<'BacklogItemSent'>(e).payload;
    await exec(
      tx,
      `UPDATE backlog_items SET status='done', card_id=$2, card_ref=$3, updated_at=$4 WHERE id=$1`,
      [p.itemId, p.cardId, p.cardRef, e.createdAt],
    );
  },

  BacklogSuggestionsReported: async (tx, e) => {
    const p = ev<'BacklogSuggestionsReported'>(e).payload;
    await exec(
      tx,
      `UPDATE backlog_items SET reported_desk_item_id=$2, reported_at=$3 WHERE id = ANY($1::uuid[]) AND reported_at IS NULL`,
      [p.itemIds, p.deskItemId, e.createdAt],
    );
  },
};
