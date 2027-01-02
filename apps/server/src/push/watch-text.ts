import {
  choiceLabel,
  DESIGN_GATE_STAGE,
  maskText,
  PUSH_BODY_MAX,
  PUSH_TITLE_MAX,
  recommendedChoiceOf,
} from '@aom/shared';
import { DEFAULT_CEO_NAME } from './ceo-name.ts';

/**
 * The words of a notification that asks the owner for something, short enough to read in full on a watch: a title of at
 * most 40 characters and a body of one or two sentences, at most 160 characters. Sentence one says what is needed; sentence
 * two says what the CEO advises, and only when the CEO has advised. Pure: no database, so every device gets the same text.
 */

export const WATCH_TITLE_MAX = PUSH_TITLE_MAX;
export const WATCH_BODY_MAX = PUSH_BODY_MAX;

/** With advice, the need sentence gets at most this much of the body. */
const NEED_MAX_WITH_ADVICE = 90;
/** Fewer characters of a reason than this are not worth showing. */
const MIN_REASON = 12;
const ADVICE_LABEL_MAX = 40;
const ADVISER_NAME_MAX = 20;

/** The test notification: two sentences that use nearly the whole body, so a test on a watch shows whether it reads in full. */
export const TEST_PUSH_BODY =
  'Push notifications work on this device. A decision reads like this: what is needed first, then the advice of your CEO in one sentence, all on a watch.';

const ELLIPSIS = '…';
const TERMINATOR = /[.!?…]+(?=\s|$)/g;

/** Cleans one input field as notification bodies always were (code, markdown, secrets), with no length limit. */
export function cleanText(s: string | null | undefined): string {
  return maskText(
    (s ?? '')
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/`[^`]*`/g, ' ')
      .replace(/[#*_>]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
  );
}

/** The first sentence of a cleaned text, with its terminator (split at . ! ? … followed by a space). */
export function firstSentence(s: string): string {
  const t = s.trim();
  const m = /[.!?…]+(?=\s)/.exec(t);
  return m ? t.slice(0, m.index + m[0].length) : t;
}

/** Counts sentences: each run of . ! ? … at the end or before a space ends one; a text without a terminator is one. */
export function sentenceCount(s: string): number {
  const t = s.trim();
  if (!t) return 0;
  const ends = t.match(TERMINATOR)?.length ?? 0;
  return /[.!?…]$/.test(t) ? ends : ends + 1;
}

/**
 * Shortens on a word boundary to at most `max` characters including the closing "…". A word is never cut, except a
 * single word longer than the whole limit (a long token), which is cut and still ends with "…".
 */
export function shorten(s: string, max: number): string {
  const t = s.trim();
  if (t.length <= max) return t;
  if (max <= 1) return ELLIPSIS.slice(0, Math.max(0, max));
  let cut = t.slice(0, max - 1);
  if (!/\s/.test(t[max - 1] ?? '')) {
    const space = cut.search(/\s\S*$/);
    if (space > 0) cut = cut.slice(0, space);
  }
  cut = cut.replace(/[\s,;:\-–—(]+$/, '').replace(/[.!?…]+$/, '');
  return `${cut}${ELLIPSIS}`;
}

/** The final guard for every notification title: one line, at most 40 characters, word boundary. */
export function fitTitle(s: string): string {
  return shorten(s.replace(/\s+/g, ' '), WATCH_TITLE_MAX);
}

/** The final guard for every notification body: at most two sentences and 160 characters, word boundary. */
export function fitBody(s: string): string {
  const t = s.replace(/\s+/g, ' ').trim();
  let end = t.length;
  let n = 0;
  for (const m of t.matchAll(TERMINATOR)) {
    n++;
    if (n === 2) {
      end = m.index + m[0].length;
      break;
    }
  }
  return shorten(t.slice(0, end), WATCH_BODY_MAX);
}

export interface DeskPushInput {
  /** question | approval | escalation | alert | rating; `alert` is also used for runner alerts, holds and platform items. */
  kind: string;
  subkind: string | null;
  /** The item title (a question's text). */
  title: string;
  body?: string | null;
  cardRef?: string | null;
  /** A card approval: the card title. */
  cardTitle?: string | null;
  /** A card approval: the stage it waits in (the design gate reads differently). */
  stageId?: string | null;
  options?: { id: string; label: string }[] | null;
  /** The CEO's advice (`desk_items.ceo_recommendation`), never the asking agent's own pick. */
  advice?: { option?: string | null; text?: string | null; reason?: string | null } | null;
  /** The organization's CEO agent; "Ada" when unknown. */
  adviserName?: string | null;
  /** A reminder: how many days the item has been open. */
  reminderDays?: number;
}

/** A slot without its closing terminator, and the terminator it had (? and ! are kept, anything else reads as "."). */
function bare(s: string): { text: string; end: string } {
  const m = /[.!?…]+$/.exec(s);
  const text = m ? s.slice(0, m.index).trimEnd() : s;
  const end = m?.[0].includes('?') ? '?' : m?.[0].includes('!') ? '!' : '.';
  return { text, end };
}

/** `prefix` + `slot` + terminator in at most `max`: only the slot is shortened, and a shortened slot ends with "…". */
function sentence(prefix: string, slot: string, max: number, end = '.'): string {
  const whole = `${prefix}${slot}${end}`;
  if (whole.length <= max) return whole;
  return `${prefix}${shorten(slot, Math.max(1, max - prefix.length))}`;
}

/** The first sentence of a field as a slot: cleaned, first sentence, no terminator. */
function slotOf(s: string | null | undefined): { text: string; end: string } {
  return bare(firstSentence(cleanText(s)));
}

function needSentence(i: DeskPushInput, ref: string, max: number): string {
  const sub = i.subkind;
  if (sub === 'approval_step') {
    const card = slotOf(i.cardTitle).text;
    const what = i.stageId === DESIGN_GATE_STAGE ? `${ref || 'A'} design` : ref || 'A card';
    return card
      ? sentence(`${what} waits for your approval: `, card, max)
      : `${what} waits for your approval.`;
  }
  if (sub === 'large_merge')
    return shorten(`${ref || 'A card'} is a large change and waits for your merge approval.`, max);
  if (sub === 'requirement_gap')
    return shorten(`${ref || 'A card'} misses a requirement: finish anyway or keep it open?`, max);
  if (sub === 'manual_qa') {
    const t = slotOf(i.title).text;
    const what = `${ref || 'A card'} waits for your manual test`;
    return t ? sentence(`${what}: `, t, max) : `${what}.`;
  }
  if (i.kind === 'alert') {
    const s = slotOf(i.body);
    const t = s.text ? s : slotOf(i.title);
    return sentence('', t.text, max, t.end);
  }
  const t = slotOf(i.title);
  return sentence('', t.text || 'Something waits for you', max, t.text ? t.end : '.');
}

const KIND_TITLE: Record<string, [string, string]> = {
  question: ['Question on', 'A question for you'],
  approval: ['Approval on', 'An approval for you'],
  escalation: ['Decision on', 'A decision for you'],
  rating: ['Rating on', 'A rating for you'],
};

function titleOf(i: DeskPushInput, ref: string): string {
  const sub = i.subkind;
  if (i.reminderDays !== undefined) {
    const n = Math.max(1, Math.round(i.reminderDays));
    const age = `${n} day${n === 1 ? '' : 's'}`;
    return fitTitle(ref ? `Still open on ${ref} · ${age}` : `Waiting for you · ${age}`);
  }
  if (sub === 'approval_step') return fitTitle(ref ? `Approve ${ref}` : 'An approval for you');
  if (sub === 'large_merge') return fitTitle(ref ? `Merge ${ref}?` : 'Merge a large change?');
  if (sub === 'requirement_gap') return fitTitle(ref ? `${ref}: finish anyway?` : 'Finish anyway?');
  if (sub === 'manual_qa') return fitTitle(ref ? `Test ${ref}` : 'A manual test for you');
  if (i.kind === 'alert' || !KIND_TITLE[i.kind]) {
    const t = bare(cleanText(i.title)).text || 'Something needs you';
    const withRef = ref ? `${ref}: ${t}` : t;
    return fitTitle(withRef.length <= WATCH_TITLE_MAX ? withRef : t);
  }
  const [on, plain] = KIND_TITLE[i.kind] as [string, string];
  return fitTitle(ref ? `${on} ${ref}` : plain);
}

const lowerFirst = (s: string) => (/^[A-Z][a-z]/.test(s) ? s[0]?.toLowerCase() + s.slice(1) : s);
/** Words a reason often starts with that read better in lower case after "advises X:". */
const LOWER_STARTS =
  /^(It|Its|This|That|These|Those|The|All|Every|Both|Nothing|No|Yes|A|An|There|They|We|You)\b/;

function adviceLabel(i: DeskPushInput): string {
  const a = i.advice;
  if (!a) return '';
  if (i.kind === 'question' && a.option) {
    const hit = (i.options ?? []).find((o) => o.id === a.option)?.label;
    if (hit) return shorten(bare(cleanText(hit)).text, ADVICE_LABEL_MAX);
  }
  const fixed = choiceLabel(i.subkind, recommendedChoiceOf(i.subkind, a));
  if (fixed) return lowerFirst(fixed);
  const plain = (a.option ?? a.text ?? '')
    .trim()
    .toLowerCase()
    .replace(/[.!]+$/, '');
  if (plain === 'approve' || plain === 'approved') return 'approve';
  if (plain === 'reject' || plain === 'rejected') return 'reject';
  const text = bare(firstSentence(cleanText(a.text))).text;
  return text.length <= ADVICE_LABEL_MAX ? text : '';
}

function adviceSentence(i: DeskPushInput, max: number): string {
  if (!i.advice) return '';
  const name = shorten(cleanText(i.adviserName) || DEFAULT_CEO_NAME, ADVISER_NAME_MAX);
  const label = adviceLabel(i);
  let reason = bare(firstSentence(cleanText(i.advice.reason))).text;
  if (LOWER_STARTS.test(reason)) reason = lowerFirst(reason);
  if (!label && !reason) return '';
  if (reason) {
    const prefix = label ? `${name} advises ${label}: ` : `${name} advises: `;
    if (`${prefix}${reason}.`.length <= max) return `${prefix}${reason}.`;
    if (max - prefix.length >= MIN_REASON) return `${prefix}${shorten(reason, max - prefix.length)}`;
    if (!label) return '';
  }
  const short = `${name} advises ${label}.`;
  if (short.length <= max) return short;
  const room = max - `${name} advises `.length;
  return room >= MIN_REASON ? `${name} advises ${shorten(label, room)}` : '';
}

/** The title and body of a notification about a Desk item (see the module comment). */
export function deskPushText(i: DeskPushInput): { title: string; body: string } {
  const ref = cleanText(i.cardRef);
  const title = titleOf(i, ref);
  const hasAdvice = adviceSentence(i, WATCH_BODY_MAX) !== '';
  const need = needSentence(i, ref, hasAdvice ? NEED_MAX_WITH_ADVICE : WATCH_BODY_MAX);
  const advice = hasAdvice ? adviceSentence(i, WATCH_BODY_MAX - 1 - need.length) : '';
  return { title, body: fitBody(advice ? `${need} ${advice}` : need) };
}
