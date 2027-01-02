import { z } from 'zod';
import { defineEvent, Id, Note } from './define.ts';
import { ChainLevel as ChainLevelSchema } from './intake.ts';
import { OutsideMark } from './ledger.ts';

/**
 * Decided on the owner's word (GWP-606): Ada carried out what the owner wrote in their own conversation with her. The
 * decision is the owner's (`by` stays the owner); the mark points at the record and the message it came from.
 */
export const OwnerWordMark = z.object({
  decisionId: Id,
  ownerUserId: Id,
  threadId: Id,
  messageId: Id,
  turnId: Id,
  words: z.string().max(500),
  carriedByAgentId: Id,
});
export type OwnerWordMark = z.infer<typeof OwnerWordMark>;

/** Decided by the owner from their Apple Watch (a direct answer, not the owner's word): the key, the prompt, the words. */
export const WatchAnswerMark = z.object({
  deviceKeyId: Id,
  deviceLabel: z.string().max(80),
  promptId: Id,
  words: z.string().max(500),
});
export type WatchAnswerMark = z.infer<typeof WatchAnswerMark>;

export const DeskItemKind = z.enum(['question', 'approval', 'escalation', 'alert', 'rating', 'tool']);
export type DeskItemKind = z.infer<typeof DeskItemKind>;

export const DeskItemStatus = z.enum(['open', 'answered', 'dismissed', 'superseded']);
export type DeskItemStatus = z.infer<typeof DeskItemStatus>;

export const DeskOptionSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  description: z.string().optional(),
});
export type DeskOption = z.infer<typeof DeskOptionSchema>;

export const DeskActorSchema = z.object({
  kind: z.enum(['agent', 'user', 'system']),
  agentId: Id.optional(),
  userId: Id.optional(),
  /** Role key of the asking agent (builder, reviewer, ...). */
  role: z.string().optional(),
});
export type DeskActor = z.infer<typeof DeskActorSchema>;

/** Coarse class of where a person made a Desk decision. Never a user-agent, IP or fingerprint. */
export const DeskDecisionDevice = z.enum([
  'computer',
  'phone',
  'watch',
  'one_tap_link',
  'passkey',
  'computer_itself',
]);
export type DeskDecisionDevice = z.infer<typeof DeskDecisionDevice>;

export const DeskResolution = z.enum(['approved', 'rejected', 'acknowledged', 'dismissed']);
export type DeskResolution = z.infer<typeof DeskResolution>;

/** Option ids minted for `aom question --option` labels: `o1`, `o2`, ... (recommendation refers to one of them). */
export const optionId = (index: number): string => `o${index + 1}`;

export const deskEvents = [
  defineEvent(
    'QuestionRaised',
    z.object({
      deskItemId: Id,
      cardId: Id.optional(),
      projectId: Id.optional(),
      /** Shift that raised the question (blocking questions end it). */
      shiftId: Id.optional(),
      askedBy: DeskActorSchema,
      /** What the asker was doing when the question came up. */
      doing: z.string().default(''),
      question: Note,
      options: z.array(DeskOptionSchema).default([]),
      /** Option id. */
      recommendation: z.string().optional(),
      /** One line: why the asker recommends that option. */
      recommendationReason: z.string().max(200).optional(),
      blocking: z.boolean(),
      routedTo: z.enum(['manager', 'agent']).default('manager'),
      routedAgentId: Id.optional(),
      dedupLedgerIds: z.array(Id).default([]),
      /** The asking card plus the open cards that depend on it. */
      affectedCardIds: z.array(Id).default([]),
      /** Blocking questions are pinned to the top of the desk. */
      pinned: z.boolean().default(false),
      /** M7: `unmapped_ticket` for the mapping question of an intake. */
      subkind: z.string().optional(),
      /** M7: where in the escalation chain the question starts (default: the desk). */
      chainLevel: ChainLevelSchema.optional(),
      /** Lean Team v3: the topic the asker named (`aom question --topic`), kept for routing on later steps. */
      topic: z.string().optional(),
      /** Part B: held for the BA's triage until `deadline` (non-urgent questions of the DevOps engineer). */
      triage: z.object({ deadline: z.iso.datetime(), involvement: z.string().optional() }).optional(),
      /** Structured data the answer handler needs (the working-branch question: repo and reason). */
      data: z.record(z.string(), z.unknown()).optional(),
      /** Org-level questions (the DevOps engineer's) addressed to one user. */
      addresseeUserId: Id.optional(),
      /** An environment question: the problem it is about (`env:<workstation>:<target>:<signature>`). */
      subjectKey: z.string().max(500).optional(),
    }),
  ),
  defineEvent(
    'QuestionEscalated',
    z.object({
      deskItemId: Id,
      fromAgentId: Id.optional(),
      routedTo: z.enum(['manager', 'agent']),
      routedAgentId: Id.optional(),
      note: z.string(),
      /** M7: the step the question moves to. */
      chainLevel: ChainLevelSchema.optional(),
      /**
       * Ada missed a question held for her and the question clock asked a colleague instead: when the colleague cannot
       * answer, the question goes straight to the owner's Desk, not back to Ada. Merged into the item's `data`.
       */
      adaMissed: z
        .object({ at: z.string(), colleagueAgentId: Id, colleagueName: z.string().max(200).optional() })
        .optional(),
    }),
  ),
  defineEvent(
    'QuestionAnswered',
    z
      .object({
        deskItemId: Id,
        answer: Note,
        answerOption: z.string().optional(),
        answeredBy: DeskActorSchema,
        /** The ledger entry the answer was recorded as (agents' answers: feature scope; the manager's: their choice). */
        ledgerEntryId: Id.optional(),
        /** Blocked cards that return to the queue (no other open blocker). */
        unblockedCardIds: z.array(Id).default([]),
        /**
         * Additive (Lean Team v3): the answer says the card must stay parked until this condition holds (free text);
         * the blocked cards are not returned to the queue. Absent on every older event, which keeps its meaning.
         */
        keepBlockedUntil: z.string().min(1).max(500).optional(),
        /** Additive: where a person answered (absent on older events and on agent or system answers). */
        device: DeskDecisionDevice.optional(),
        /** Additive: answered on the owner's word, carried out by Ada. */
        ownerWord: OwnerWordMark.optional(),
        /** Additive: answered by the owner from their watch. */
        watch: WatchAnswerMark.optional(),
      })
      // The manager's answers always carry their ledger entry id (an agent's in the chain may predate it).
      .refine((p) => p.answeredBy.kind !== 'user' || p.ledgerEntryId !== undefined, {
        message: 'a manager answer needs its ledger entry id',
        path: ['ledgerEntryId'],
      }),
  ),
  defineEvent(
    'DeskItemCreated',
    z.object({
      deskItemId: Id,
      kind: z.enum(['approval', 'escalation', 'alert', 'rating', 'tool']),
      subkind: z.string().optional(),
      title: z.string().min(1),
      body: z.string().default(''),
      options: z.array(DeskOptionSchema).default([]),
      recommendation: z.string().optional(),
      /** One line: why the creator recommends that option. */
      recommendationReason: z.string().max(200).optional(),
      blocking: z.boolean().default(false),
      pinned: z.boolean().default(false),
      cardId: Id.optional(),
      projectId: Id.optional(),
      affectedCardIds: z.array(Id).default([]),
      askedBy: DeskActorSchema.optional(),
      /** Part B: the item is held for the BA's triage until `deadline`; the manager does not see it before. */
      triage: z.object({ deadline: z.iso.datetime(), involvement: z.string().optional() }).optional(),
      /** Part B: structured data a renderer needs (the floor report's digest). */
      data: z.record(z.string(), z.unknown()).optional(),
      /** Part B: the standing BA chat thread the report links to. */
      chatThreadId: Id.optional(),
      /** Org-level items addressed to one user (DevOps, vault conflict, workstation bottleneck): only they and the org's Owner and Admins see it. */
      addresseeUserId: Id.optional(),
      /** What the item is about; while an item with this key is open, the same subject raises a counter instead of a new item. */
      subjectKey: z.string().max(300).optional(),
    }),
  ),
  /** The same subject was raised again while its item was open: the item keeps one row and a counter. */
  defineEvent(
    'DeskItemRepeated',
    z.object({ deskItemId: Id, count: z.number().int().min(2), note: z.string().max(500).optional() }),
  ),
  /** A shared item's count worked out again from what is still attached (it may go down; never below 1 while open). */
  defineEvent('DeskItemRecounted', z.object({ deskItemId: Id, count: z.number().int().min(1) })),
  /** An open notice now says something else (the same subject, newer facts): title, body and data replaced. */
  defineEvent(
    'DeskItemUpdated',
    z.object({
      deskItemId: Id,
      title: z.string().max(280),
      body: z.string(),
      data: z.record(z.string(), z.unknown()).optional(),
    }),
  ),
  defineEvent(
    'DeskItemResolved',
    z.object({
      deskItemId: Id,
      resolution: DeskResolution,
      note: z.string().optional(),
      editedBody: z.string().optional(),
      by: DeskActorSchema,
      /** A DevOps switch item answered "Always": the switch was turned on as well. */
      scope: z.enum(['once', 'always']).optional(),
      /** Dismissed as read (Dismiss on an FYI item, Mark all as read): the item may be restored. */
      read: z.literal(true).optional(),
      /** Additive: where a person made the decision (absent on older events and on system closes). */
      device: DeskDecisionDevice.optional(),
      /** Approved with a passkey: the version it was signed against. */
      passkey: z
        .object({
          versionHash: z.string(),
          versionLabel: z.string().nullable(),
          passkeyId: Id,
          challengeId: Id,
        })
        .optional(),
      /** Closed through a public API key: the note is outside content. */
      outside: OutsideMark.optional(),
      /** Additive: decided on the owner's word, carried out by Ada. */
      ownerWord: OwnerWordMark.optional(),
      /** Additive: decided by the owner from their watch. */
      watch: WatchAnswerMark.optional(),
    }),
  ),
  /** A dismissed-as-read item put back on the Desk (Restore, Undo). */
  defineEvent(
    'DeskItemRestored',
    z.object({ deskItemId: Id, by: DeskActorSchema, note: z.string().max(500).optional() }),
  ),
] as const;
