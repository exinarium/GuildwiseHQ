import { z } from 'zod';

/**
 * Web Push (mobile PWA): what a person can be notified about, per device subscription and per preference.
 * `GET /api/push/config`, `GET/POST /api/push/subscriptions`, `DELETE /api/push/subscriptions/:id`,
 * `GET/PUT /api/push/preferences`, `POST /api/push/test`.
 */
export const PUSH_CATEGORIES = [
  'desk_blocking',
  'owner_approvals',
  'platform_deploys',
  'budget_paused',
  'runner_alerts',
  'platform_bugs',
  'project_pause',
  'chat_replies',
  'session_time',
  'follow_ups',
  'workstation_approvals',
] as const;
export const PushCategorySchema = z.enum(PUSH_CATEGORIES);
export type PushCategory = z.infer<typeof PushCategorySchema>;

export const PUSH_CATEGORY_INFO: Record<
  PushCategory,
  { label: string; description: string; defaultOn: boolean }
> = {
  desk_blocking: {
    label: 'Questions and decisions for me',
    description: 'A blocking question or a decision on your Desk that only you can answer.',
    defaultOn: true,
  },
  owner_approvals: {
    label: 'Owner approvals',
    description:
      'A card waits for your approval of its code (the diff you approve is the one you are shown).',
    defaultOn: true,
  },
  platform_deploys: {
    label: 'Platform deploy approvals',
    description: 'A Guildwise deploy waits for the platform team to approve it.',
    defaultOn: true,
  },
  budget_paused: {
    label: 'Budget used up',
    description: 'A project reached its monthly budget and stopped picking up work.',
    defaultOn: true,
  },
  runner_alerts: {
    label: 'Computer offline, login expired, usage limit',
    description: 'A computer went offline, its Claude login expired or the usage limit was hit.',
    defaultOn: true,
  },
  platform_bugs: {
    label: 'Platform bugs',
    description: 'A new bug was filed for the platform team (platform organization only).',
    defaultOn: true,
  },
  project_pause: {
    label: 'Project paused or resumed',
    description: 'An Owner or Admin paused or resumed a project.',
    defaultOn: true,
  },
  chat_replies: {
    label: 'Chat replies',
    description: 'An agent answered you in a chat.',
    defaultOn: false,
  },
  follow_ups: {
    label: 'Reminders for open items',
    description: 'A decision or rating on your Desk has been waiting for several days.',
    defaultOn: true,
  },
  workstation_approvals: {
    label: 'Approvals on your computers',
    description:
      'Something on one of your computers waits for your approval (on that computer or with a passkey).',
    defaultOn: true,
  },
  session_time: {
    label: 'Session time limit',
    description:
      'Your Discovery or Boardroom session is about to reach its time limit, or the time is up and it waits for you to extend or wrap up.',
    defaultOn: true,
  },
};

export const PushConfigSchema = z.object({
  enabled: z.boolean(),
  /** The VAPID public key (base64url) the browser subscribes with; absent when push is disabled. */
  publicKey: z.string().optional(),
});
export type PushConfig = z.infer<typeof PushConfigSchema>;

export const PushSubscribeRequestSchema = z.object({
  endpoint: z.url().max(2000),
  keys: z.object({ p256dh: z.string().min(1).max(200), auth: z.string().min(1).max(100) }),
  /** A label for the device list ("iPhone Safari"); the server derives one from the user agent when absent. */
  label: z.string().trim().min(1).max(80).optional(),
});
export type PushSubscribeRequest = z.infer<typeof PushSubscribeRequestSchema>;

export const PUSH_DEVICE_KINDS = ['phone', 'tablet', 'computer'] as const;
export const PushDeviceKindSchema = z.enum(PUSH_DEVICE_KINDS);
export type PushDeviceKind = z.infer<typeof PushDeviceKindSchema>;

/** `PATCH /api/push/subscriptions/:id`: the watch that mirrors a phone. */
export const PushDeviceUpdateSchema = z.object({ watch: z.enum(['wear_os']).nullable() });
export type PushDeviceUpdate = z.infer<typeof PushDeviceUpdateSchema>;

export const PushDeviceSchema = z.object({
  id: z.uuid(),
  label: z.string(),
  endpoint: z.string(),
  createdAt: z.iso.datetime(),
  lastSuccessAt: z.iso.datetime().nullable(),
  lastFailureAt: z.iso.datetime().nullable(),
  failureCount: z.number().int(),
  /** What the device is (from its browser when it subscribed). */
  kind: PushDeviceKindSchema.default('computer'),
  /** Signed in with a passkey made on this device (added by scanning a code). */
  passkey: z.boolean().default(false),
  pairedAt: z.iso.datetime().nullable().default(null),
  /** A watch that mirrors this phone's notifications. */
  watch: z.enum(['wear_os']).nullable().default(null),
  /** What a decision reaching this device may do (display only; the server re-checks every answer). */
  mayDecide: z.enum(['everything', 'routine', 'nothing']).default('routine'),
});
export type PushDevice = z.infer<typeof PushDeviceSchema>;
/** A sign-in passkey (made by scanning a code) that no device in the list carries: shown so it can be removed. */
export const SignInPasskeySchema = z.object({
  id: z.uuid(),
  name: z.string(),
  createdAt: z.iso.datetime(),
  lastUsedAt: z.iso.datetime().nullable(),
});
export type SignInPasskey = z.infer<typeof SignInPasskeySchema>;
/** An Apple Watch Shortcut key (watch answers): routine decisions only, or nothing with the wrist policy off. */
export const WatchKeySchema = z.object({
  id: z.uuid(),
  label: z.string(),
  kind: z.literal('watch_shortcut'),
  createdAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  lastUsedAt: z.iso.datetime().nullable(),
  firstUsedAt: z.iso.datetime().nullable(),
  /** waiting: never used yet; active: in use; expired: past 30 days or 14 idle days (renew it). */
  state: z.enum(['waiting', 'active', 'expired']),
  mayDecide: z.enum(['routine', 'nothing']),
});
export type WatchKey = z.infer<typeof WatchKeySchema>;

export const PushDevicesSchema = z.object({
  devices: z.array(PushDeviceSchema),
  signInPasskeys: z.array(SignInPasskeySchema).default([]),
  /** The person's Apple Watch answer keys (not revoked). */
  watchKeys: z.array(WatchKeySchema).default([]),
});
export type PushDevices = z.infer<typeof PushDevicesSchema>;

const Hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'HH:MM');
const QuietHoursSchema = z.object({ enabled: z.boolean(), start: Hhmm, end: Hhmm });
export const PushPreferencesSchema = z.object({
  categories: z.record(PushCategorySchema, z.boolean()),
  /** In the person's own time zone; while it applies only blocking items go through. */
  quietHours: QuietHoursSchema,
});
export type PushPreferences = z.infer<typeof PushPreferencesSchema>;

export const PushPreferencesUpdateSchema = z.object({
  categories: z.partialRecord(PushCategorySchema, z.boolean()).optional(),
  quietHours: QuietHoursSchema.optional(),
  /** Save as the default for every organization of the person (their per-organization overrides are dropped). */
  allOrgs: z.boolean().optional(),
});
export type PushPreferencesUpdate = z.infer<typeof PushPreferencesUpdateSchema>;

export const defaultPushPreferences = (): PushPreferences => ({
  categories: Object.fromEntries(PUSH_CATEGORIES.map((c) => [c, PUSH_CATEGORY_INFO[c].defaultOn])) as Record<
    PushCategory,
    boolean
  >,
  quietHours: { enabled: false, start: '22:00', end: '07:00' },
});

/** `POST /api/push/test`: one device, or every device when absent. */
export const PushTestRequestSchema = z.object({ deviceId: z.uuid().optional() });
export type PushTestRequest = z.infer<typeof PushTestRequestSchema>;

export const PushTestResultSchema = z.object({ sent: z.number().int(), failed: z.number().int() });
export type PushTestResult = z.infer<typeof PushTestResultSchema>;

/** How long an answer given from a notification button can be undone; the agent gets it only after this. */
export const ANSWER_UNDO_WINDOW_MS = 30_000;

/** What the service worker receives (JSON in the push payload). */
/**
 * A button on the notification. `mode` says what a tap does: `confirm` (or absent) opens the confirm page at `url`,
 * `direct` answers a routine item at once (`url` is `/m/desk/<token>`), `review` opens the item, `not_now` only closes it,
 * `undo` undoes the held answer named by the payload's `undoToken`.
 */
export const PushActionSchema = z.object({
  /** The id the service worker gets in `notificationclick` (`approve`, `reject`, `o1`). */
  action: z.string().min(1).max(40),
  title: z.string().min(1).max(40),
  /** Same-origin path: the confirm page (`/m/desk/<token>`) or the Desk item. */
  url: z.string().min(1).max(400),
  /** `test`: a button of a test notification; it only opens the devices page and changes nothing. */
  mode: z.enum(['confirm', 'direct', 'review', 'not_now', 'test', 'undo']).optional(),
});
export type PushAction = z.infer<typeof PushActionSchema>;

/** A notification must read in full on a watch: a short title, and a body of at most two sentences. */
export const PUSH_TITLE_MAX = 40;
export const PUSH_BODY_MAX = 160;

export const PushPayloadSchema = z.object({
  title: z.string().max(PUSH_TITLE_MAX),
  body: z.string().max(PUSH_BODY_MAX),
  url: z.string(),
  tag: z.string(),
  badge: z.number().int().nonnegative(),
  /** At most three (answers plus Not now); the worker shows what the browser allows. Older workers ignore the field. */
  actions: z.array(PushActionSchema).max(3).optional(),
  /** The Desk item a desk notification is about (Not now, the answered notification). */
  deskItemId: z.uuid().optional(),
  /** Display only: the server never reads it back. */
  level: z.enum(['routine', 'passkey']).optional(),
  /** An answer given from the watch: the Undo button of this notification undoes it (absent on every other push). */
  undoToken: z.string().max(400).optional(),
  undoUntil: z.iso.datetime().optional(),
});
export type PushPayload = z.infer<typeof PushPayloadSchema>;

/** `POST /api/m/desk/:token/direct`: answer a routine item from a notification button. */
export const DirectAnswerRequestSchema = z.object({
  /** The push subscription endpoint of the tapping device, to name it in the audit log. */
  endpoint: z.string().max(2000).optional(),
});
export type DirectAnswerRequest = z.infer<typeof DirectAnswerRequestSchema>;

export const DirectAnswerResponseSchema = z.object({
  pendingId: z.uuid(),
  deskItemId: z.uuid(),
  outcome: z.enum(['approved', 'rejected', 'answered']),
  actionLabel: z.string(),
  /** Who carries on: the asking agent's name, or "The team". */
  who: z.string(),
  /** Undoes this one answer while the window is open (`POST /api/m/desk/undo/:undoToken`). Never sent in a push. */
  undoToken: z.string(),
  undoUntil: z.iso.datetime(),
});
export type DirectAnswerResponse = z.infer<typeof DirectAnswerResponseSchema>;

export const UndoAnswerRequestSchema = z.object({ endpoint: z.string().max(2000).optional() });
export type UndoAnswerRequest = z.infer<typeof UndoAnswerRequestSchema>;

/** The original notification again, with fresh buttons (the answer's token was spent). */
export const UndoAnswerResponseSchema = z.object({
  deskItemId: z.uuid(),
  title: z.string().max(PUSH_TITLE_MAX),
  body: z.string().max(PUSH_BODY_MAX),
  url: z.string(),
  actions: z.array(PushActionSchema).max(3),
});
export type UndoAnswerResponse = z.infer<typeof UndoAnswerResponseSchema>;

/** `POST /api/m/desk/not-now`: close the notification; nothing changes on the item. */
export const NotNowRequestSchema = z.object({
  deskItemId: z.uuid(),
  endpoint: z.string().max(2000).optional(),
});
export type NotNowRequest = z.infer<typeof NotNowRequestSchema>;

/** What a notification (or a watch) may decide: routine decisions, or nothing (it only tells and opens). */
export const WRIST_POLICIES = ['routine', 'nothing'] as const;
export const WristPolicySchema = z.enum(WRIST_POLICIES);
export type WristPolicy = z.infer<typeof WristPolicySchema>;

/** `GET/PUT /api/push/answer-setting`: "Answer from notifications". */
export const AnswerSettingSchema = z.object({
  /** The value in force. */
  enabled: z.boolean(),
  /** The person's own choice; null = the default (on once a phone is added). */
  explicit: z.boolean().nullable(),
  phoneAdded: z.boolean(),
  /** The same value as the wrist policy: `nothing` when the person turned it off, else `routine`. */
  wristPolicy: WristPolicySchema.default('routine'),
});
export type AnswerSetting = z.infer<typeof AnswerSettingSchema>;
export const AnswerSettingUpdateSchema = z.object({ enabled: z.boolean() });
export type AnswerSettingUpdate = z.infer<typeof AnswerSettingUpdateSchema>;

/** Why a direct answer or an undo was refused (the service worker maps each to words). */
export const DIRECT_ANSWER_REFUSALS = [
  'expired',
  'used',
  'wrong_user',
  'passkey_level',
  'setting_off',
  'not_allowed',
  'already_answered',
  'pending',
  'not_quick',
  'missing',
  'bad_token',
  'too_late',
  'wrist_nothing',
] as const;
