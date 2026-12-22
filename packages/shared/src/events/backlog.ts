import { z } from 'zod';
import { BacklogPriority, BacklogTag } from '../backlog/index.ts';
import { TRIAGE_STATES, TRIAGE_VERDICTS } from '../backlog/triage.ts';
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
      /** A public API key wrote the title and description. Absent on old events (read as not key-written). */
      outside: OutsideMark.optional(),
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
      /** A public API key wrote the `title` / `description` in this payload. */
      outside: OutsideMark.optional(),
      /** A person replaced the key-written text of these fields on the web: their mark clears. */
      outsideCleared: z.array(z.enum(['title', 'description'])).optional(),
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
      /** Why it was dropped (shown on the Backlog page). Absent on old events. */
      reason: z.string().max(500).optional(),
      /** Absent on old events: `card` when `cardId` is set, else `owner`. */
      by: z.enum(['owner', 'ceo', 'card']).optional(),
      outside: OutsideMark.optional(),
    }),
  ),
  /** The undo of Ada's drop: the item is open again. */
  defineEvent('BacklogItemReopened', z.object({ itemId: Id, reason: z.string().max(500) })),
  /** One verdict of one triage run; appended again for the same (item, run) only when its state changes. */
  defineEvent(
    'BacklogItemTriaged',
    z.object({
      itemId: Id,
      runKey: z.string().max(120),
      releaseLabel: z.string().max(120).optional(),
      verdict: z.enum(TRIAGE_VERDICTS),
      rule: z.string().max(40),
      reason: z.string().max(500),
      state: z.enum(TRIAGE_STATES),
      why: z.string().max(300).optional(),
      repeatOfId: z.string().max(100).optional(),
      cardRef: z.string().optional(),
      deskItemId: Id.optional(),
      level: z.enum(['hands_off', 'check_ins', 'hands_on']),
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
