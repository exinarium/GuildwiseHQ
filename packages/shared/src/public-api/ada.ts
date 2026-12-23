import { z } from 'zod';
import type { NeverByKeyCode } from './never-list.ts';

/**
 * Chat with Ada through the public API (API-1 D6, section 8.2): one write, `POST /api/v1/ada/messages`, and its read,
 * `GET /api/v1/ada/messages`. A key's message goes into the key's own Ada thread and wakes Ada as an untrusted wake;
 * it never runs an owner turn.
 */

/**
 * Body fields that would teach or steer Ada as the owner does. A key's body carrying one (any value, also `null`) is
 * refused with 403 `never_by_key` (API-1 5.1).
 */
export const ADA_AUTHORITY_FIELDS: Readonly<Record<string, NeverByKeyCode>> = Object.freeze({
  remember: 'ada_authority',
  memory: 'ada_authority',
  standingOrder: 'ada_authority',
  rule: 'ada_authority',
  correction: 'ada_authority',
  undo: 'ada_authority',
  confirm: 'ada_authority',
  turnId: 'ada_authority',
  asOwner: 'ada_authority',
  origin: 'ada_authority',
  mode: 'ada_authority',
  policy: 'ada_authority',
  pause: 'ada_authority',
  task: 'ada_authority',
  handover: 'ada_authority',
  involvement: 'ada_authority',
  permission: 'security_approval',
});

/** At most 20 delivered Ada messages per key per hour, on top of the `write` class (API-1 7.1). */
export const ADA_MESSAGE_RATE = Object.freeze({ limit: 20, windowMs: 3600_000 });

export const ADA_MESSAGE_INTENTS = ['chat', 'act'] as const;
export type AdaMessageIntent = (typeof ADA_MESSAGE_INTENTS)[number];

// The authority fields are in the schema only so the never-list check sees them: the route schema runs before the
// never-list, and a strict schema without them would answer 400 instead of `never_by_key`.
const authorityShape = Object.fromEntries(
  Object.keys(ADA_AUTHORITY_FIELDS).map((k) => [k, z.unknown().optional()]),
) as Record<string, z.ZodOptional<z.ZodUnknown>>;

export const PostAdaMessageRequestSchema = z
  .object({
    text: z.string().trim().min(1).max(4000),
    intent: z.enum(ADA_MESSAGE_INTENTS).default('chat'),
    subject: z
      .object({
        cardId: z.string().min(1).max(80).optional(),
        projectId: z.uuid().optional(),
      })
      .strict()
      .optional(),
    ...authorityShape,
  })
  .strict();

export interface PostAdaMessageRequest {
  text: string;
  intent: AdaMessageIntent;
  subject?: { cardId?: string; projectId?: string } | undefined;
}

export interface PostAdaMessageResponse {
  messageId: string;
  threadId: string;
  wakeQueued: boolean;
  /** Ada is paused: the message is kept and the wake waits until she is resumed. */
  adaPaused?: true;
}

export const AdaMessagesQuerySchema = z
  .object({ cursor: z.string().min(1).max(500).optional(), limit: z.string().max(5).optional() })
  .strict();

/** Where Ada is with a key message: answered (a reply of hers names it), pending, or failed (she gave up on it). */
export const ADA_MESSAGE_STATUSES = ['pending', 'answered', 'failed'] as const;
export type AdaMessageStatus = (typeof ADA_MESSAGE_STATUSES)[number];
export const isAdaMessageStatus = (v: unknown): v is AdaMessageStatus =>
  typeof v === 'string' && (ADA_MESSAGE_STATUSES as readonly string[]).includes(v);

/** One message of a key's Ada thread, as the public API shows it (never the stored `data` as such). */
export interface PublicThreadMessage {
  id: string;
  threadId: string;
  createdAt: string;
  author: { kind: 'key' | 'ada'; name: string };
  text: string;
  intent?: AdaMessageIntent;
  replyTo?: string[];
  /** The text came from outside (a key), not from Ada. */
  outside: boolean;
  /**
   * Key messages only: `answered` (a reply names it), `pending` (Ada has not answered it yet) or `failed` (Ada gave up
   * after the last attempt and will not take it again).
   */
  status?: AdaMessageStatus;
}

export interface AdaMessagesPage {
  data: PublicThreadMessage[];
  nextCursor: string | null;
}
