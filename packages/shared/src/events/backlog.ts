import { z } from 'zod';
import { BacklogPriority, BacklogTag } from '../backlog/index.ts';
import { defineEvent, Id } from './define.ts';
import { OutsideMark } from './ledger.ts';

/**
 * Project backlog (stream `backlog-<itemId>`, project scope). Wanted work that is not in development: none of these
 * events creates a card, a desk item or agent work. `BacklogSuggestionsReported` is on `ceo-<orgId>` (org scope).
 */
export const backlogEvents = [
  defineEvent(
    'BacklogItemAdded',
    z.object({
      itemId: Id,
      projectId: Id,
      title: z.string().min(1).max(300),
      description: z.string().max(8000).default(''),
      priority: BacklogPriority,
      tags: z.array(BacklogTag).max(20),
      flagged: z.boolean(),
      source: z.discriminatedUnion('kind', [
        z.object({
          kind: z.literal('owner'),
          userId: Id,
          cardId: Id.optional(),
          cardRef: z.string().optional(),
        }),
        z.object({
          kind: z.literal('agent'),
          agentId: Id,
          agentName: z.string(),
          shiftId: Id,
          cardId: Id.optional(),
          cardRef: z.string().optional(),
        }),
      ]),
    }),
  ),
  defineEvent(
    'BacklogItemEdited',
    z.object({
      itemId: Id,
      title: z.string().min(1).max(300).optional(),
      description: z.string().max(8000).optional(),
      priority: BacklogPriority.optional(),
      tags: z.array(BacklogTag).max(20).optional(),
    }),
  ),
  defineEvent('BacklogItemFlagged', z.object({ itemId: Id, flagged: z.boolean() })),
  /** A manual drop has no card; a drop because the linked card(s) finished names the card that finished. */
  defineEvent(
    'BacklogItemDropped',
    z.object({
      itemId: Id,
      cardId: Id.optional(),
      cardRef: z.string().optional(),
      /** Why it was dropped, when the dropper said (history only; the API's drop reason). */
      reason: z.string().max(2000).optional(),
      outside: OutsideMark.optional(),
    }),
  ),
  /** The item will be closed by this card: it drops when every non-cancelled linked card is done. */
  defineEvent('BacklogItemLinked', z.object({ itemId: Id, cardId: Id, cardRef: z.string() })),
  defineEvent(
    'BacklogItemUnlinked',
    z.object({
      itemId: Id,
      cardId: Id,
      cardRef: z.string(),
      /** removed: card.update; card_cancelled: the card was cancelled; card_split: the parent of a split was cancelled. */
      reason: z.enum(['removed', 'card_cancelled', 'card_split']),
    }),
  ),
  /** Send to BA: the item became a card (written in the same transaction as the card). */
  defineEvent('BacklogItemSent', z.object({ itemId: Id, cardId: Id, cardRef: z.string() })),
  /** The daily report listed these agent suggestions. */
  defineEvent(
    'BacklogSuggestionsReported',
    z.object({ orgId: Id, deskItemId: Id, itemIds: z.array(Id).max(200) }),
  ),
] as const;
