import { z } from 'zod';
import { PasskeySignInRequestSchema } from './devices.ts';
import { PUSH_BODY_MAX, PUSH_TITLE_MAX, WatchKeySchema } from './push.ts';

/**
 * Watch answers (Apple Watch Shortcut): a per-device key, `Authorization: Bearer gww_…`, on `/api/watch/v1/*` only.
 * The watch decides routine Desk items only; anything that needs a passkey shows text with Not now.
 */

/** The prefix of a watch key; never accepted anywhere else (not an API key). */
export const WATCH_KEY_PREFIX = 'gww_';

const DAY_MS = 24 * 3600_000;
/** A key lives 30 days from issue or renewal… */
export const WATCH_KEY_TTL_MS = 30 * DAY_MS;
/** …or 14 days without a call, whichever comes first. */
export const WATCH_KEY_IDLE_MS = 14 * DAY_MS;
/** The renew reminder goes this long before the end. */
export const WATCH_KEY_RENEW_NOTICE_MS = 7 * DAY_MS;
/** A prompt shown on the watch can be answered for five minutes. */
export const WATCH_PROMPT_TTL_MS = 5 * 60_000;
/** A passkey challenge to issue or renew a key lives three minutes. */
export const WATCH_KEY_CHALLENGE_TTL_MS = 3 * 60_000;
export const WATCH_ANSWERS_PER_HOUR = 20;
export const WATCH_ANSWERS_PER_DAY = 60;
/** This many counted refusals in a row turn the key off (the alarm). */
export const WATCH_REFUSALS_ALARM = 5;
/** A Not now on an item hides it from `next` for this long (unless the item changes). */
export const WATCH_NOT_NOW_SNOOZE_MS = 60 * 60_000;

export const WATCH_REFUSALS = [
  'passkey_level',
  'wrist_nothing',
  'stale',
  'used',
  'expired',
  'rate_limited',
  'not_allowed',
  'already_answered',
  'unclear',
  'not_on_watch',
  'revoked',
  'key_expired',
  'unknown_key',
] as const;
export const WatchRefusalSchema = z.enum(WATCH_REFUSALS);
export type WatchRefusal = z.infer<typeof WatchRefusalSchema>;

export const WatchChoiceSchema = z.object({
  /** A Desk action: `approve`, `reject` or `option:<id>`. */
  id: z.string().max(90),
  label: z.string().max(40),
  recommended: z.boolean(),
});
export type WatchChoice = z.infer<typeof WatchChoiceSchema>;

export const WatchPromptSchema = z.object({
  promptId: z.uuid(),
  /** The same words as the notification (40 / 160). */
  title: z.string().max(PUSH_TITLE_MAX),
  body: z.string().max(PUSH_BODY_MAX),
  level: z.enum(['routine', 'passkey']),
  /** Empty for a passkey or text-only item: the Shortcut then offers only Not now. */
  choices: z.array(WatchChoiceSchema).max(4),
  /** "Speak an answer" is offered. */
  spoken: z.boolean(),
  /** Further waiting items. */
  more: z.number().int().nonnegative(),
});
export type WatchPrompt = z.infer<typeof WatchPromptSchema>;

export const WatchNextResponseSchema = z.object({
  prompt: WatchPromptSchema.nullable(),
  allClear: z.boolean(),
  /** What the Shortcut shows when nothing waits. */
  text: z.string().max(160).optional(),
});
export type WatchNextResponse = z.infer<typeof WatchNextResponseSchema>;

export const WatchAnswerRequestSchema = z.union([
  z.object({ promptId: z.uuid(), choiceId: z.string().min(1).max(90) }),
  z.object({ promptId: z.uuid(), words: z.string().trim().min(1).max(500) }),
  z.object({ promptId: z.uuid(), notNow: z.literal(true) }),
]);
export type WatchAnswerRequest = z.infer<typeof WatchAnswerRequestSchema>;

export const WatchNotNowRequestSchema = z.object({ promptId: z.uuid() });
export type WatchNotNowRequest = z.infer<typeof WatchNotNowRequestSchema>;

export const WatchAnswerResponseSchema = z.union([
  z.object({
    kind: z.literal('done'),
    readBack: z.string().max(160),
    undoToken: z.string(),
    undoUntil: z.iso.datetime(),
    more: z.number().int().nonnegative(),
  }),
  z.object({ kind: z.literal('not_now'), text: z.string().max(160), more: z.number().int().nonnegative() }),
  z.object({ kind: z.literal('ask_back'), prompt: WatchPromptSchema }),
  z.object({ kind: z.literal('refused'), reason: WatchRefusalSchema, text: z.string().max(160) }),
]);
export type WatchAnswerResponse = z.infer<typeof WatchAnswerResponseSchema>;

/** The undo token goes in the body, never in a URL. */
export const WatchUndoRequestSchema = z.object({ undoToken: z.string().min(1).max(400) });
export type WatchUndoRequest = z.infer<typeof WatchUndoRequestSchema>;
export const WatchUndoResponseSchema = z.object({
  text: z.string().max(160),
  more: z.number().int().nonnegative(),
});
export type WatchUndoResponse = z.infer<typeof WatchUndoResponseSchema>;

/** A refused key (401) or address (429): the Shortcut shows `text`. */
export const WatchErrorSchema = z.object({
  error: z.object({ code: z.string(), message: z.string() }),
  text: z.string().max(160),
});
export type WatchError = z.infer<typeof WatchErrorSchema>;

export const WatchKeyOptionsRequestSchema = z.object({
  purpose: z.enum(['issue', 'renew']),
  keyId: z.uuid().optional(),
});
export type WatchKeyOptionsRequest = z.infer<typeof WatchKeyOptionsRequestSchema>;
export const WatchKeyOptionsResponseSchema = z.object({
  challengeId: z.uuid(),
  /** WebAuthn `PublicKeyCredentialRequestOptionsJSON`. */
  options: z.record(z.string(), z.unknown()),
});
export type WatchKeyOptionsResponse = z.infer<typeof WatchKeyOptionsResponseSchema>;

const Credential = PasskeySignInRequestSchema.shape.credential;

export const WatchKeyIssueRequestSchema = z.object({
  label: z.string().trim().min(1).max(60),
  challengeId: z.uuid(),
  credential: Credential,
});
export type WatchKeyIssueRequest = z.infer<typeof WatchKeyIssueRequestSchema>;
export const WatchKeyIssueResponseSchema = z.object({
  key: WatchKeySchema,
  /** Shown once; only its hash is kept. */
  secret: z.string(),
});
export type WatchKeyIssueResponse = z.infer<typeof WatchKeyIssueResponseSchema>;

export const WatchKeyRenewRequestSchema = z.object({ challengeId: z.uuid(), credential: Credential });
export type WatchKeyRenewRequest = z.infer<typeof WatchKeyRenewRequestSchema>;

/** What the watch says. Every line fits a notification body. */
export const WATCH_WORDS = {
  allClear: 'All clear: nothing waits for you.',
  passkey: 'Needs your passkey: open it on your phone.',
  notOnWatch: 'Decide this one on your phone.',
  rateLimited: 'Too many answers from your watch: open the Desk.',
  ended: 'Watch answers ended. Renew them on your phone.',
  removed: 'This watch was removed. Add it again on your phone.',
  unknownKey: 'This watch key is not known. Add the watch again on your phone.',
  unclear: 'Open on your phone to decide.',
  notNow: 'Not now: it stays on your Desk.',
  stale: 'This item changed: ask for the next one.',
  used: 'This prompt was already answered.',
  expired: 'This prompt expired: ask for the next one.',
  alreadyAnswered: 'Somebody decided this already.',
  notAllowed: 'You can no longer answer this one.',
  wristNothing: 'Answers from your wrist are off: open it on your phone.',
  tooMany: 'Too many tries: wait 15 minutes.',
  undone: 'Undone: nothing was sent.',
  tooLate: 'Too late to undo: the answer was already sent.',
  askBack: (ref: string, a: string, b: string): string =>
    `Did you mean ${a} or ${b} for ${ref}?`.slice(0, 160),
  readBack: (done: string, words: string | null): string => {
    const heard = words ? ` (you said "${words.length > 60 ? `${words.slice(0, 59)}…` : words}")` : '';
    const line = `${done}${heard}. Undo for 30 s.`;
    return line.length <= 160 ? line : `${done.slice(0, 140)}. Undo for 30 s.`;
  },
  fromWatchLine: (ownerName: string, words: string): string =>
    `Decided by ${ownerName} from your watch: "${words}"`,
} as const;

/** The refusal words by reason. */
export const watchRefusalText = (reason: WatchRefusal): string =>
  ({
    passkey_level: WATCH_WORDS.passkey,
    wrist_nothing: WATCH_WORDS.wristNothing,
    stale: WATCH_WORDS.stale,
    used: WATCH_WORDS.used,
    expired: WATCH_WORDS.expired,
    rate_limited: WATCH_WORDS.rateLimited,
    not_allowed: WATCH_WORDS.notAllowed,
    already_answered: WATCH_WORDS.alreadyAnswered,
    unclear: WATCH_WORDS.unclear,
    not_on_watch: WATCH_WORDS.notOnWatch,
    revoked: WATCH_WORDS.removed,
    key_expired: WATCH_WORDS.ended,
    unknown_key: WATCH_WORDS.unknownKey,
  })[reason];
