import type { EventOf } from '@aom/shared';
import { exec } from '../db/sql.ts';
import type { Projector, StoredEvent } from '../eventstore/types.ts';

const ev = <
  T extends
    | 'BacklogItemAdded'
    | 'BacklogItemEdited'
    | 'BacklogItemFlagged'
    | 'BacklogItemDropped'
    | 'BacklogItemLinked'
    | 'BacklogItemUnlinked'
    | 'BacklogItemSent'
    | 'BacklogSuggestionsReported',
>(
  e: StoredEvent,
) => e.event as EventOf<T>;

/** Project backlog. Every write uses the event's time, never now(), so a rebuild gives the same rows. */
export const backlogProjectors: Record<string, Projector> = {
  BacklogItemAdded: async (tx, e) => {
    const p = ev<'BacklogItemAdded'>(e).payload;
    const agent = p.source.kind === 'agent' ? p.source : null;
    const cardSrc = p.source;
    await exec(
      tx,
      `INSERT INTO backlog_items (id, org_id, project_id, title, description, priority, tags, flagged, status,
         source_kind, source_user_id, source_agent_id, source_agent_name, source_shift_id, source_card_id,
         source_card_ref, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'open',$9,$10,$11,$12,$13,$14,$15,$16,$16)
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
      ],
    );
  },

  BacklogItemEdited: async (tx, e) => {
    const p = ev<'BacklogItemEdited'>(e).payload;
    await exec(
      tx,
      `UPDATE backlog_items SET title = COALESCE($2, title), description = COALESCE($3, description),
         priority = COALESCE($4, priority), tags = COALESCE($5, tags), updated_at = $6
       WHERE id = $1`,
      [p.itemId, p.title ?? null, p.description ?? null, p.priority ?? null, p.tags ?? null, e.createdAt],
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
      `UPDATE backlog_items SET status='dropped', dropped_by_card_id=$3, dropped_by_card_ref=$4, updated_at=$2
       WHERE id=$1`,
      [p.itemId, e.createdAt, p.cardId ?? null, p.cardRef ?? null],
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
