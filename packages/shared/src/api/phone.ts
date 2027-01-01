import { z } from 'zod';
import { PasskeySignInRequestSchema } from './devices.ts';

/**
 * The Guildwise app on a person's phone: a per-person, per-organization key, `Authorization: Bearer gwm_…`, on
 * `/api/phone/v1/*` only. The phone reads the person's Desk and chats with Ada as that person; it never answers,
 * approves or changes anything else.
 */

/** The prefix of a phone key; never accepted anywhere else (not an API key, not a watch key). */
export const PHONE_KEY_PREFIX = 'gwm_';
/** The prefix of a one-time pairing code shown in the QR code; never accepted as a key. */
export const PHONE_PAIRING_CODE_PREFIX = 'gwmp_';
/** The versioned path of the phone routes, joined to the base address. */
export const PHONE_API_PATH = '/api/phone/v1';

const DAY_MS = 24 * 3600_000;
/** A pairing code can be exchanged for five minutes. */
export const PHONE_PAIRING_TTL_MS = 5 * 60_000;
/** A passkey challenge to make a pairing code lives three minutes. */
export const PHONE_KEY_CHALLENGE_TTL_MS = 3 * 60_000;
/** A key not used for this long is refused. */
export const PHONE_KEY_IDLE_MS = 30 * DAY_MS;
/** A key ends this long after it was made; the person pairs again. */
export const PHONE_KEY_MAX_AGE_MS = 90 * DAY_MS;
/** The change stream sends a heartbeat this often (at most a minute). */
export const PHONE_STREAM_HEARTBEAT_MS = 25_000;
/** An open stream re-reads its key this often (removed, expired, person gone). */
export const PHONE_STREAM_RECHECK_MS = 5_000;
/** A stream ends after an hour; the app reconnects with Last-Event-ID. */
export const PHONE_STREAM_MAX_MS = 3_600_000;
export const PHONE_STREAMS_PER_KEY = 2;
export const PHONE_REQUESTS_PER_MINUTE = 120;
export const PHONE_ADA_MESSAGES_PER_HOUR = 30;
/** Exchange attempts per address in the window (successful or not). */
export const PHONE_PAIR_ATTEMPTS = 10;
export const PHONE_PAIR_WINDOW_MS = 10 * 60_000;
/** Pairing codes a person may make per hour. */
export const PHONE_PAIRINGS_PER_HOUR = 10;
/** Unknown or dead keys from one address in the window block the address. */
export const PHONE_KEY_FAIL_LIMIT = 5;
export const PHONE_KEY_FAIL_WINDOW_MS = 10 * 60_000;
export const PHONE_KEY_BLOCK_MS = 15 * 60_000;
/** Live phone keys per person and organization. */
export const PHONE_KEYS_PER_ORG = 5;
export const PHONE_CHANGES_PAGE_MAX = 200;
export const PHONE_LABEL_MAX = 60;

const IsoTime = z.string();

/** The QR code's text: the base address as configured (it may hold a path) and the code. */
export function phonePairingPayload(base: string, code: string): string {
  const b = base.replace(/\/+$/, '');
  return `guildwise://pair?v=1&base=${encodeURIComponent(b)}&code=${encodeURIComponent(code)}`;
}

/** Reads a QR code's text back (the app's side); null when it is not a version 1 pairing. */
export function parsePhonePairingPayload(text: string): { base: string; code: string } | null {
  const m = /^guildwise:\/\/pair\?(.*)$/.exec(text.trim());
  if (!m) return null;
  const q = new URLSearchParams(m[1]);
  const base = q.get('base');
  const code = q.get('code');
  if (q.get('v') !== '1' || !base || !code || !code.startsWith(PHONE_PAIRING_CODE_PREFIX)) return null;
  if (!/^https?:\/\//.test(base)) return null;
  return { base: base.replace(/\/+$/, ''), code };
}

export const PhoneOrganizationSchema = z.object({ id: z.uuid(), name: z.string() });

/** A phone in Settings (never the key). */
export const PhoneKeySchema = z.object({
  id: z.uuid(),
  label: z.string(),
  platform: z.enum(['ios', 'android', 'other']).nullable(),
  organization: PhoneOrganizationSchema,
  createdAt: IsoTime,
  lastUsedAt: IsoTime.nullable(),
  /** The earlier of the absolute end and the idle end. */
  expiresAt: IsoTime,
  state: z.enum(['active', 'expired']),
});
export type PhoneKey = z.infer<typeof PhoneKeySchema>;

export const PhoneKeyListResponseSchema = z.object({ phones: z.array(PhoneKeySchema) });
export type PhoneKeyListResponse = z.infer<typeof PhoneKeyListResponseSchema>;

export const PhoneKeyOptionsResponseSchema = z.object({
  challengeId: z.uuid(),
  options: z.record(z.string(), z.unknown()),
});
export type PhoneKeyOptionsResponse = z.infer<typeof PhoneKeyOptionsResponseSchema>;

export const PhonePairingRequestSchema = z.object({
  challengeId: z.uuid(),
  credential: PasskeySignInRequestSchema.shape.credential,
});
export type PhonePairingRequest = z.infer<typeof PhonePairingRequestSchema>;

export const PhonePairingResponseSchema = z.object({
  pairingId: z.uuid(),
  base: z.string(),
  code: z.string(),
  qr: z.string(),
  expiresAt: IsoTime,
});
export type PhonePairingResponse = z.infer<typeof PhonePairingResponseSchema>;

export const PhonePairingStateSchema = z.object({
  state: z.enum(['waiting', 'paired', 'expired']),
  phone: PhoneKeySchema.optional(),
});
export type PhonePairingState = z.infer<typeof PhonePairingStateSchema>;

export const PhonePairRequestSchema = z.object({
  code: z.string().max(200),
  deviceName: z.string().trim().min(1).max(PHONE_LABEL_MAX),
  platform: z.enum(['ios', 'android', 'other']).optional(),
});
export type PhonePairRequest = z.infer<typeof PhonePairRequestSchema>;

export const PhonePersonSchema = z.object({ id: z.uuid(), displayName: z.string() });

export const PhonePairResponseSchema = z.object({
  key: z.string(),
  keyId: z.uuid(),
  person: PhonePersonSchema,
  organization: PhoneOrganizationSchema,
  expiresAt: IsoTime,
  idleDays: z.number().int(),
  apiPath: z.string(),
});
export type PhonePairResponse = z.infer<typeof PhonePairResponseSchema>;

export const PhoneMeResponseSchema = z.object({
  person: PhonePersonSchema,
  organization: PhoneOrganizationSchema.extend({ role: z.string() }),
  otherOrganizations: z.array(PhoneOrganizationSchema),
  key: z.object({ id: z.uuid(), label: z.string(), createdAt: IsoTime, expiresAt: IsoTime }),
  ada: z.object({
    available: z.boolean(),
    name: z.string().nullable(),
    reason: z.enum(['owner_only', 'ada_off']).optional(),
  }),
  changesCursor: z.string(),
  limits: z.object({
    heartbeatSeconds: z.number().int(),
    requestsPerMinute: z.number().int(),
    adaMessagesPerHour: z.number().int(),
  }),
});
export type PhoneMeResponse = z.infer<typeof PhoneMeResponseSchema>;

export const PhoneDeskItemSchema = z.object({
  id: z.uuid(),
  kind: z.string(),
  subkind: z.string().nullable(),
  title: z.string(),
  /** Absent on a sealed item. */
  body: z.string().optional(),
  bodyTruncated: z.boolean().optional(),
  options: z.array(z.object({ id: z.string(), label: z.string(), recommended: z.boolean() })).optional(),
  level: z.enum(['routine', 'passkey']),
  levelText: z.string(),
  project: z.object({ id: z.uuid(), key: z.string() }).nullable(),
  cardRef: z.string().nullable(),
  status: z.enum(['open', 'closed']),
  createdAt: IsoTime,
  closedAt: IsoTime.optional(),
  outcome: z.enum(['answered', 'dismissed', 'closed_by_system']).optional(),
  urgency: z.object({
    waitingOnYou: z.boolean(),
    pinned: z.boolean(),
    blocking: z.boolean(),
    affectedCards: z.number().int().nonnegative(),
  }),
  /** Needs the passkey, touches a secret or the organization: only the title leaves. */
  sealed: z.boolean(),
  openInGuildwise: z.object({ text: z.string(), path: z.string() }),
});
export type PhoneDeskItem = z.infer<typeof PhoneDeskItemSchema>;

export const PhoneDeskListResponseSchema = z.object({
  data: z.array(PhoneDeskItemSchema),
  nextCursor: z.string().nullable(),
  counts: z.object({ open: z.number().int(), waitingOnYou: z.number().int() }),
});
export type PhoneDeskListResponse = z.infer<typeof PhoneDeskListResponseSchema>;

export const PhoneAdaMessageSchema = z.object({
  id: z.uuid(),
  author: z.enum(['you', 'ada']),
  authorName: z.string().optional(),
  text: z.string(),
  createdAt: IsoTime,
  fromPhone: z.boolean().optional(),
  queued: z.boolean().optional(),
});
export type PhoneAdaMessage = z.infer<typeof PhoneAdaMessageSchema>;

export const PhoneAdaMessagesResponseSchema = z.object({
  threadId: z.uuid().nullable(),
  data: z.array(PhoneAdaMessageSchema),
  olderCursor: z.string().nullable(),
});
export type PhoneAdaMessagesResponse = z.infer<typeof PhoneAdaMessagesResponseSchema>;

export const PhoneAdaSendRequestSchema = z.object({
  text: z.string().trim().min(1).max(20_000),
  clientMsgId: z.uuid(),
});
export type PhoneAdaSendRequest = z.infer<typeof PhoneAdaSendRequestSchema>;

export const PhoneAdaSendResponseSchema = z.object({ message: PhoneAdaMessageSchema, queued: z.boolean() });
export type PhoneAdaSendResponse = z.infer<typeof PhoneAdaSendResponseSchema>;

export const PHONE_CHANGE_TYPES = [
  'desk.item_opened',
  'desk.item_closed',
  'desk.item_updated',
  'ada.answer',
  'ada.message_sent',
] as const;

export const PhoneChangeSchema = z.object({
  id: z.string(),
  seq: z.number().int(),
  type: z.enum(PHONE_CHANGE_TYPES),
  at: IsoTime,
  deskItemId: z.uuid().optional(),
  title: z.string().optional(),
  sealed: z.boolean().optional(),
  messageId: z.uuid().optional(),
  threadId: z.uuid().optional(),
});
export type PhoneChange = z.infer<typeof PhoneChangeSchema>;

export const PhoneChangesResponseSchema = z.object({
  data: z.array(PhoneChangeSchema),
  nextCursor: z.string(),
});
export type PhoneChangesResponse = z.infer<typeof PhoneChangesResponseSchema>;
