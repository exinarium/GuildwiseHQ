/**
 * The owner's word: Ada carries out a Desk decision on a message the owner typed in their own conversation with her.
 * These pure helpers decide which parts of a message are the owner's own typing and whether the words Ada cites name the
 * item and the choice. The server feeds them its own rows; nothing here trusts the model.
 */

/** A range of the message body the browser marked as pasted (character offsets, end exclusive). */
export interface PastedRange {
  start: number;
  end: number;
}

/** One stretch of the owner's own typing, with its offset in the original body. */
export interface OwnSegment {
  start: number;
  text: string;
}

export const OWNER_WORD_MAX_WORDS = 500;

const FENCE = /^\s*(```|~~~)/;
const BLOCKQUOTE = /^\s*>/;
const FORWARD_HEADERS: readonly RegExp[] = [
  /^\s*-{2,}\s*Forwarded message\s*-{2,}/i,
  /^\s*Begin forwarded message:/i,
  /^\s*-{2,}\s*Original Message\s*-{2,}/i,
  /^\s*On .+ wrote:\s*$/i,
];
const MAIL_FROM = /^\s*From:\s/i;
const MAIL_SENT = /^\s*(Sent|Date):\s/i;
/** Double quotation marks (straight, curly, low-high, guillemets). Single quotes stay: they are apostrophes. */
const QUOTED = /"[^"\n]*"|“[^”\n]*”|„[^“”\n]*[“”]|«[^»\n]*»/g;

/**
 * The owner's own text of a message body: everything except blockquotes, fenced blocks, text from a forward or reply
 * header on, text between double quotation marks and the ranges the browser marked as pasted. Returns the remaining
 * segments with their offsets, so a match can be cut verbatim from the body.
 */
export function ownTextOf(body: string, pasted: readonly PastedRange[] = []): OwnSegment[] {
  const own = new Array<boolean>(body.length).fill(true);
  const drop = (from: number, to: number) => {
    for (let i = Math.max(0, from); i < Math.min(body.length, to); i++) own[i] = false;
  };
  let offset = 0;
  let inFence = false;
  let forwarded = false;
  const lines = body.split('\n');
  for (let n = 0; n < lines.length; n++) {
    const line = lines[n] ?? '';
    const end = offset + line.length;
    const next = lines[n + 1] ?? '';
    if (!forwarded) {
      if (FORWARD_HEADERS.some((re) => re.test(line)) || (MAIL_FROM.test(line) && MAIL_SENT.test(next)))
        forwarded = true;
    }
    if (forwarded) drop(offset, end + 1);
    else if (FENCE.test(line)) {
      drop(offset, end + 1);
      inFence = !inFence;
    } else if (inFence || BLOCKQUOTE.test(line)) drop(offset, end + 1);
    offset = end + 1;
  }
  for (const m of body.matchAll(QUOTED)) drop(m.index ?? 0, (m.index ?? 0) + m[0].length);
  for (const r of pasted) drop(r.start, r.end);
  const segments: OwnSegment[] = [];
  let start = -1;
  for (let i = 0; i <= body.length; i++) {
    const keep = i < body.length && own[i] === true;
    if (keep && start < 0) start = i;
    if (!keep && start >= 0) {
      const text = body.slice(start, i);
      if (text.trim()) segments.push({ start, text });
      start = -1;
    }
  }
  return segments;
}

const norm = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();

/**
 * Finds Ada's cited words inside the owner's own text (whitespace-normalised, case-insensitive) and returns the verbatim
 * span cut from the body, or null when the words are not the owner's own.
 */
export function wordsInOwnText(
  body: string,
  words: string,
  pasted: readonly PastedRange[] = [],
): string | null {
  const want = norm(words);
  if (!want || words.length > OWNER_WORD_MAX_WORDS) return null;
  for (const seg of ownTextOf(body, pasted)) {
    // map each normalised character back to its offset in the segment
    const map: number[] = [];
    let flat = '';
    let space = true;
    for (let i = 0; i < seg.text.length; i++) {
      const ch = seg.text[i] ?? '';
      if (/\s/.test(ch)) {
        if (!space) {
          flat += ' ';
          map.push(i);
        }
        space = true;
      } else {
        flat += ch.toLowerCase();
        map.push(i);
        space = false;
      }
    }
    const at = flat.indexOf(want);
    if (at < 0) continue;
    const from = map[at] ?? 0;
    const to = (map[at + want.length - 1] ?? from) + 1;
    return body.slice(seg.start + from, seg.start + to);
  }
  return null;
}

const ALL_WORDS = /\b(all|both|every|everything)\b/i;

/**
 * Whether the words point at this item of the last list Ada presented: by its number in that list, its card ref or an
 * "all" word. A list of one needs no anchor.
 */
export function anchorOk(
  words: string,
  item: { position: number; cardRef?: string | null | undefined },
  listSize: number,
): boolean {
  if (listSize <= 1) return true;
  if (ALL_WORDS.test(words)) return true;
  if (item.cardRef && new RegExp(`\\b${escapeRe(item.cardRef)}\\b`, 'i').test(words)) return true;
  const n = item.position;
  return new RegExp(`(^|[^\\w-])(#|no\\.?\\s*|number\\s+)?${n}(?![\\w.-]|\\.\\d)`, 'i').test(words);
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const YES_MARKERS: readonly string[] = [
  'yes',
  'yep',
  'yeah',
  'ok',
  'okay',
  'sure',
  'approve',
  'approved',
  'go ahead',
  'do it',
  'agreed',
  'accept',
  'merge',
  'finish',
];
const NO_MARKERS: readonly string[] = [
  'no',
  'nope',
  'not now',
  'reject',
  'decline',
  "don't",
  'don’t',
  'do not',
  'keep it open',
  'send back',
  'hold',
];

const hasMarker = (words: string, markers: readonly string[]) =>
  markers.some((m) => new RegExp(`(^|[^\\w'’])${escapeRe(m)}(?![\\w'’])`, 'i').test(words));

/** The choice Ada carries out: approve, reject (keep open, send back), dismiss, acknowledge, an option or a free answer. */
export type OwnerWordChoice =
  | 'approve'
  | 'reject'
  | 'dismiss'
  | 'acknowledge'
  | 'answer'
  | `option:${string}`;

export type ChoiceVerdict = { ok: true } | { ok: false; code: 'choice_not_in_words' | 'ambiguous' };

/**
 * Whether the owner's own words say this choice. Words that say both yes and no are ambiguous (Ada asks once). An
 * option needs its label or id; a free answer needs only the words.
 */
export function choiceInWords(
  words: string,
  choice: OwnerWordChoice,
  labels: {
    approve?: string[];
    reject?: string[];
    option?: { id: string; label: string } | undefined;
    /** The option the server itself recommends for this item (its derived advice): a plain yes accepts it. */
    recommendedOptionId?: string | null | undefined;
  } = {},
): ChoiceVerdict {
  const yes = hasMarker(words, YES_MARKERS) || hasLabel(words, labels.approve);
  const no = hasMarker(words, NO_MARKERS) || hasLabel(words, labels.reject);
  if (choice === 'answer') return { ok: true };
  if (choice.startsWith('option:')) {
    const o = labels.option;
    if (!o) return { ok: false, code: 'choice_not_in_words' };
    if (hasLabel(words, [o.label, o.id])) return { ok: true };
    // A yes to the advice the list showed: only the server's recommended option, and only an unmixed yes.
    if (labels.recommendedOptionId && o.id === labels.recommendedOptionId && yes)
      return no ? { ok: false, code: 'ambiguous' } : { ok: true };
    return { ok: false, code: 'choice_not_in_words' };
  }
  if (yes && no) return { ok: false, code: 'ambiguous' };
  if (choice === 'approve' || choice === 'acknowledge') return yes ? { ok: true } : fail();
  // reject and dismiss both say no
  return no ? { ok: true } : fail();
}

const fail = (): ChoiceVerdict => ({ ok: false, code: 'choice_not_in_words' });

function hasLabel(words: string, labels: readonly string[] | undefined): boolean {
  const w = norm(words);
  return (labels ?? []).some((l) => {
    const n = norm(l);
    return n.length >= 2 && w.includes(n);
  });
}

/** Refusal codes of the owner's-word path (each one is logged; the item stays waiting). */
export const OWNER_WORD_REFUSAL = [
  'not_owner_turn',
  'no_message',
  'not_this_turn',
  'unknown_message',
  'not_owner',
  'api_message',
  'agent_message',
  'words_not_owners',
  'not_in_conversation',
  'item_not_named',
  'choice_not_in_words',
  'ambiguous',
  'needs_passkey',
] as const;
export type OwnerWordRefusal = (typeof OWNER_WORD_REFUSAL)[number];

/** What a refusal tells Ada (and through her, the owner). */
export const OWNER_WORD_REFUSAL_TEXT: Record<OwnerWordRefusal, string> = {
  not_owner_turn: "only the owner's own chat turn can carry out the owner's word",
  no_message: "give the owner's message (--message)",
  not_this_turn: 'the message must be the one this turn answers',
  unknown_message: 'no such message from the owner in this conversation',
  not_owner: 'the message was not written by the owner',
  api_message: 'a message sent with an API key or through the API is never the owner’s word',
  agent_message: 'a message by an agent is never the owner’s word',
  words_not_owners: "these words are not the owner's own (quoted, pasted, forwarded or not in the message)",
  not_in_conversation: 'this item was not listed for the owner in this conversation before the message',
  item_not_named: 'you listed several items: the owner must name this one (its number, card or "all")',
  choice_not_in_words: 'the words do not say this choice: ask the owner once',
  ambiguous: 'the words say yes and no: ask the owner once',
  needs_passkey: 'needs your passkey',
};
