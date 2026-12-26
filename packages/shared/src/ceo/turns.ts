import { z } from 'zod';
import { ModelChoiceSchema } from '../models/choices.ts';

/**
 * The CEO's full-power turns (docs/design/ceo-front-door.md sections 3 and 5). Provenance is decided by the SERVER and
 * enforced by the runner; nothing the model or an event says upgrades a turn.
 */

/** A CEO chat turn the owner sent (`owner`) or that enforces one Owner-authorized standing order (`order`). */
export const CEO_TURN_MODES = ['owner', 'order'] as const;
export const CeoTurnMode = z.enum(CEO_TURN_MODES);
export type CeoTurnMode = z.infer<typeof CeoTurnMode>;

export const CEO_TURN_PROFILES = ['full', 'restricted'] as const;
/** The profile the runner really runs a CEO owner turn in (GWP-729): full power (local tools) or restricted. */
export const CeoTurnProfile = z.enum(CEO_TURN_PROFILES);
export type CeoTurnProfile = z.infer<typeof CeoTurnProfile>;

export const CEO_TURN_STATUSES = ['queued', 'running', 'done', 'failed', 'dropped'] as const;
export const CeoTurnStatus = z.enum(CEO_TURN_STATUSES);
export type CeoTurnStatus = z.infer<typeof CeoTurnStatus>;

/** Where an `aom ceo` call comes from; the server derives it from its own records (`ceo_turns`, `ceo_batches`). */
export type CeoOriginKind = 'owner' | 'order' | 'wake';

/** The capability string a runner announces in `hello.capabilities` when `aom-runner ceo full-power on` was run. */
export const CEO_FULL_POWER_CAPABILITY = 'ceo-full-power:1';

/** The capability string a runner announces when it can run a woken CEO shift in its read box. */
export const CEO_READ_BOX_CAPABILITY = 'ceo-read-box:1';

/** `chat.done.degraded`: the turn ran in the restricted profile because the machine owner has not switched full power on. */
export const CEO_DEGRADED_FULL_POWER_OFF = 'full_power_off';

/** `chat.done.degraded`: the turn ran restricted because the CEO's runtime cannot hold the full-power profile (`ceoFullPowerProblem`). */
export const CEO_DEGRADED_FULL_POWER_RUNTIME = 'full_power_runtime';

/** A queued owner message older than this asks before it is sent ("This waited 3 days, still want it?"). */
export const CEO_QUEUE_STALE_HOURS = 72;

/** An unanswered permission question is a Deny after this long (docs section 14.1). */
export const CEO_PERMISSION_TIMEOUT_MS = 10 * 60_000;

/** The desk item "authorize this execution" (an approval any Owner or Admin may answer). */
export const CEO_PERMISSION_SUBKIND = 'ceo_permission';

/** Order turns: at most this many per order per day, and one per (order, subject) per this many hours. */
export const ORDER_TURNS_PER_DAY = 5;
export const ORDER_SUBJECT_HOURS = 6;

/** Used when the runner reports what a turn used (the server's backstop logs an unlabelled off-board job from it). */
export const ToolCountsSchema = z.object({
  bash: z.number().int().min(0).default(0),
  edit: z.number().int().min(0).default(0),
  mcp: z.number().int().min(0).default(0),
  other: z.number().int().min(0).default(0),
});
export type ToolCounts = z.infer<typeof ToolCountsSchema>;

export const CeoPermissionDecision = z.enum(['once', 'turn', 'deny', 'timeout']);
export type CeoPermissionDecision = z.infer<typeof CeoPermissionDecision>;

/** What the runner needs to start an `order` turn and to refuse it when the authorization does not hold. */
export const CeoOrderSpecSchema = z.object({
  entryId: z.uuid(),
  versionHash: z.string().length(64),
  /** The order's text exactly as authorized: the runner recomputes `sha256(title + "\n" + body)`. */
  title: z.string(),
  body: z.string(),
  /** The Owner's own mark (`StandingOrderAuthorized`): without it the runner refuses the turn. */
  ownerMarked: z.boolean(),
  /** The owner-reserved keys this order may act on. */
  covers: z.array(z.string()).default([]),
});
export type CeoOrderSpec = z.infer<typeof CeoOrderSpecSchema>;

export const CeoTurnModelSchema = ModelChoiceSchema;

// ------------------------------------------------------------------------------------------------- repeats (4.3)

/** Docs section 14.5: a repeat is the same kind 4 or more times in 7 days, or 10 or more times in 30 days. */
export const REPEAT_RULE = { days7: { days: 7, times: 4 }, days30: { days: 30, times: 10 } } as const;
export const REPEAT_DISMISS_DAYS = 90;

export interface RepeatCount {
  hit: boolean;
  count7: number;
  count30: number;
}

export function countRepeats(times: readonly Date[], now: Date): RepeatCount {
  const within = (days: number) =>
    times.filter((t) => {
      // a job stamped a moment after `now` (clock skew inside one request) is as recent as it gets
      return now.getTime() - t.getTime() <= days * 86_400_000;
    }).length;
  const count7 = within(REPEAT_RULE.days7.days);
  const count30 = within(REPEAT_RULE.days30.days);
  return {
    hit: count7 >= REPEAT_RULE.days7.times || count30 >= REPEAT_RULE.days30.times,
    count7,
    count30,
  };
}

export const REPEAT_SUGGESTIONS = ['feature', 'skill', 'automation'] as const;
export const RepeatSuggestion = z.enum(REPEAT_SUGGESTIONS);
export type RepeatSuggestion = z.infer<typeof RepeatSuggestion>;

/** The suggestion rule: a project job is a feature; the same first shell token is an automation; otherwise a skill. */
export function suggestForRepeat(input: {
  hasProject: boolean;
  firstTokens: readonly string[];
}): RepeatSuggestion {
  if (input.hasProject) return 'feature';
  const t = input.firstTokens.filter(Boolean);
  if (t.length >= 2 && new Set(t).size === 1) return 'automation';
  return 'skill';
}

/** The slug of a job kind: lower case words joined by dashes. */
export const normalizeJobKind = (kind: string): string =>
  kind
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'unlabelled';

const COMMAND_WORD = /^[A-Za-z0-9._+-]{1,40}$/;
const COUNTED = /^([A-Za-z0-9._+-]{1,40})\*(\d{1,6})$/;

/**
 * What an order turn reports about the Bash commands its session ran (the server never receives code-derived text): each
 * command is reduced to its first word (a path to its last segment, leading `NAME=value` assignments skipped, anything
 * odd to `other`) and the list becomes `word*count` entries, in the order the words first appeared. Entries that are
 * already `word*count` are added up, so the runner and the server can both apply it. Arguments (`aom graph ...` queries,
 * file paths) are dropped here and kept only in the runner's local audit file.
 */
export function summarizeCommandTexts(commands: readonly string[], maxEntries = 50): string[] {
  const counts = new Map<string, number>();
  const add = (word: string, n: number) => counts.set(word, (counts.get(word) ?? 0) + n);
  for (const raw of commands) {
    const text = String(raw ?? '').trim();
    const counted = COUNTED.exec(text);
    if (counted) {
      add(counted[1] as string, Number(counted[2]));
      continue;
    }
    const words = text.split(/\s+/).filter(Boolean);
    while (words.length > 1 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0] as string)) words.shift();
    let word = (words[0] ?? '').replace(/^["'(]+|["')]+$/g, '');
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) word = '';
    if (word.includes('/')) word = word.split('/').filter(Boolean).pop() ?? '';
    add(COMMAND_WORD.test(word) ? word : 'other', 1);
  }
  return [...counts].slice(0, maxEntries).map(([w, n]) => `${w}*${n}`);
}

/** UI text under an owner message whose turn ended without an answer (and was not retried, or the retry failed too). */
export const NOT_ANSWERED_TEXT = 'This message was not answered';

/** `data.notAnswered` of the system message that marks an owner message as not answered. */
export const NotAnsweredMarkerSchema = z.object({
  messageId: z.string(),
  reason: z.string().optional(),
  turnId: z.string().optional(),
});
export type NotAnsweredMarker = z.infer<typeof NotAnsweredMarkerSchema>;

/** The not-answered marker a message's `data` carries, if any. */
export function notAnsweredMarkerOf(data: unknown): NotAnsweredMarker | undefined {
  if (!data || typeof data !== 'object') return undefined;
  const r = NotAnsweredMarkerSchema.safeParse((data as { notAnswered?: unknown }).notAnswered);
  return r.success ? r.data : undefined;
}

/** `data.resendOf` of a user message sent again with "Send again", if any. */
export function resendOfData(data: unknown): string | undefined {
  if (!data || typeof data !== 'object') return undefined;
  const v = (data as { resendOf?: unknown }).resendOf;
  return typeof v === 'string' ? v : undefined;
}
