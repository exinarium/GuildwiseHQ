import { streamId } from '@aom/shared';
import type { Ctx } from '../context.ts';
import { one, type Row, rows } from '../db/sql.ts';
import type { Tx } from '../db/tx.ts';
import type { Reactor } from '../eventstore/pg-event-store.ts';
import type { StoredEvent } from '../eventstore/types.ts';
import { dropBacklogItemIn, unlinkBacklogItemsIn } from './backlog.ts';
import { cardMessage, SYSTEM_ACTOR } from './common.ts';

/** The card ids of the card-stream events in a batch (`card-<cardId>` with `payload.cardId`). */
function cardIdsOf(stored: StoredEvent[]): string[] {
  const ids = new Set<string>();
  for (const e of stored) {
    const cardId = (e.event.payload as { cardId?: unknown } | undefined)?.cardId;
    if (typeof cardId === 'string' && e.streamId === streamId.card(cardId)) ids.add(cardId);
  }
  return [...ids];
}

/**
 * Drops an open item when every non-cancelled card linked to it is done. Returns true when it dropped the item.
 * `finisher` is the card that just finished; without one (a cancel completed the set) the latest finished card is named.
 */
async function settle(ctx: Ctx, tx: Tx, itemId: string, finisher: Row | null): Promise<Row | null> {
  const item = await one(tx, 'SELECT * FROM backlog_items WHERE id=$1 FOR UPDATE', [itemId]);
  if (!item || item.status !== 'open') return null;
  const remaining = await rows(
    tx,
    `SELECT c.id, c.ref, c.status, c.finalized_at, c.updated_at FROM backlog_item_cards l JOIN cards c ON c.id = l.card_id
      WHERE l.item_id=$1 AND c.status <> 'cancelled'
      ORDER BY c.finalized_at DESC NULLS LAST, c.updated_at DESC, c.number DESC`,
    [itemId],
  );
  if (!remaining.length || remaining.some((c) => c.status !== 'done')) return null;
  const by = finisher && remaining.some((c) => c.id === finisher.id) ? finisher : (remaining[0] as Row);
  await dropBacklogItemIn(ctx, tx, item, { kind: 'card', cardId: by.id, cardRef: by.ref });
  return by;
}

/**
 * Backlog items linked to a card: when the card is done, each open item whose every non-cancelled linked card is done
 * is dropped (through the manual drop path, system actor, naming the card); when the card is cancelled, its links are
 * removed and the items stay open (unless the other linked cards are all done already). Idempotent, and it never throws
 * on unrelated batches: a batch without card-stream events, or whose cards have no links, costs at most one query.
 */
export function createBacklogLinkReactor(ctx: Ctx): Reactor {
  return async (tx, stored) => {
    const cardIds = cardIdsOf(stored);
    if (!cardIds.length) return;
    const ended = await rows(
      tx,
      `SELECT DISTINCT c.id, c.ref, c.status, c.org_id, c.project_id FROM backlog_item_cards l
         JOIN cards c ON c.id = l.card_id
        WHERE l.card_id = ANY($1::uuid[]) AND c.status IN ('done','cancelled')`,
      [cardIds],
    );
    for (const card of ended) {
      const items = (
        await rows(
          tx,
          'SELECT item_id FROM backlog_item_cards WHERE card_id=$1 ORDER BY linked_at, item_id',
          [card.id],
        )
      ).map((r) => r.item_id as string);
      if (card.status === 'cancelled') {
        const split = stored.some(
          (e) =>
            e.event.type === 'CardCancelled' &&
            e.event.payload.cardId === card.id &&
            e.event.payload.cause === 'split',
        );
        await unlinkBacklogItemsIn(
          ctx,
          tx,
          card,
          items,
          split ? 'card_split' : 'card_cancelled',
          SYSTEM_ACTOR,
        );
        // Another linked card may already be done: with this one gone, that one closes the item.
        for (const itemId of items) {
          const by = await settle(ctx, tx, itemId, null);
          if (by) await postDropped(ctx, tx, by.id, [itemId]);
        }
        continue;
      }
      const dropped: string[] = [];
      for (const itemId of items) if (await settle(ctx, tx, itemId, card)) dropped.push(itemId);
      if (dropped.length) await postDropped(ctx, tx, card.id, dropped);
    }
  };
}

/** One system message on the card that closed the items. Thread stream, so the reactor ignores it. */
async function postDropped(ctx: Ctx, tx: Tx, cardId: string, itemIds: string[]): Promise<void> {
  const card = await one(tx, 'SELECT id, org_id, project_id FROM cards WHERE id=$1', [cardId]);
  if (!card) return;
  const titles = await rows(tx, 'SELECT title FROM backlog_items WHERE id = ANY($1::uuid[]) ORDER BY title', [
    itemIds,
  ]);
  const list = titles.map((t) => `"${t.title}"`).join(', ');
  await ctx.store.append(
    [
      cardMessage(
        card,
        { kind: 'system' },
        'system',
        `Dropped the backlog item${titles.length === 1 ? '' : 's'} this card closes: ${list}`,
        { backlogItemIds: itemIds },
      ),
    ],
    { tx },
  );
}
