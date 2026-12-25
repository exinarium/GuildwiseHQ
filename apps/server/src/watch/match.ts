import type { WatchChoice } from '@aom/shared';

/*
 * The spoken-answer matcher: fixed rules, no model, no I/O. The words are matched against the prompt's own choices only;
 * the item's text is never read. Anything unclear is asked back once.
 */

export type MatchResult =
  | { kind: 'choice'; choiceId: string }
  | { kind: 'not_now' }
  | { kind: 'ask_back'; reason: 'too_long' | 'empty' | 'both' | 'two_matches' | 'other_card' | 'no_match' };

export interface MatchPrompt {
  choices: WatchChoice[];
  /** The card ref of the prompt's item (`GWP-123`), when it has one. */
  cardRef: string | null;
  /** Whether the item is an approval (approve / reject choices). */
  approval: boolean;
}

const MAX_LEN = 120;
const YES = [
  'yes',
  'yeah',
  'yep',
  'ok',
  'okay',
  'sure',
  'go ahead',
  'do it',
  'approve',
  'approved',
  'agreed',
  'as ada says',
  'take adas advice',
  'adas advice',
];
const NO = ['no', 'nope', 'reject', 'send back', 'send it back', 'dont', 'decline'];
const NOT_NOW = ['not now', 'later', 'wait', 'skip'];
const CARD_REF = /\b[A-Z][A-Z0-9]+-\d+\b/gi;

/** Lower case, punctuation gone (apostrophes dropped so "don't" is "dont"), spaces collapsed. */
export function normalise(s: string): string {
  return s
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^\p{L}\p{N}\s-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const hasPhrase = (text: string, phrase: string): boolean =>
  new RegExp(`(^|\\s)${phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\s|$)`).test(text);

const words = (s: string): string[] => normalise(s).split(' ').filter(Boolean);

/** A label matches when said exactly, or with at least 80 % of its words present. */
function labelMatches(text: string, label: string): boolean {
  const l = normalise(label);
  if (!l) return false;
  if (hasPhrase(text, l)) return true;
  const lw = words(label);
  const tw = new Set(text.split(' '));
  return lw.length > 0 && lw.filter((w) => tw.has(w)).length / lw.length >= 0.8;
}

export function matchWords(raw: string, prompt: MatchPrompt): MatchResult {
  if (raw.length > MAX_LEN) return { kind: 'ask_back', reason: 'too_long' };
  const text = normalise(raw);
  if (!text) return { kind: 'ask_back', reason: 'empty' };
  const refs = (raw.match(CARD_REF) ?? []).map((r) => r.toUpperCase());
  if (refs.some((r) => r !== prompt.cardRef?.toUpperCase()))
    return { kind: 'ask_back', reason: 'other_card' };
  // the card ref itself is not part of the answer
  const answer = prompt.cardRef
    ? normalise(text.replace(new RegExp(normalise(prompt.cardRef), 'g'), ' '))
    : text;
  if (NOT_NOW.some((p) => hasPhrase(answer, p))) return { kind: 'not_now' };
  const yes = YES.some((p) => hasPhrase(answer, p));
  const no = NO.some((p) => hasPhrase(answer, p));
  if (yes && no) return { kind: 'ask_back', reason: 'both' };

  // A choice label said (exactly one).
  const labelled = prompt.choices.filter((c) => labelMatches(answer, c.label));
  if (labelled.length > 1) return { kind: 'ask_back', reason: 'two_matches' };
  if (labelled.length === 1) return { kind: 'choice', choiceId: labelled[0]!.id };

  if (yes) {
    const rec = prompt.choices.find((c) => c.recommended);
    if (rec) return { kind: 'choice', choiceId: rec.id };
    const approve = prompt.choices.find((c) => c.id === 'approve');
    if (prompt.approval && approve) return { kind: 'choice', choiceId: approve.id };
    return { kind: 'ask_back', reason: 'no_match' };
  }
  if (no) {
    const reject = prompt.choices.find((c) => c.id === 'reject');
    if (prompt.approval && reject) return { kind: 'choice', choiceId: reject.id };
    const noLabels = prompt.choices.filter((c) => {
      const w = words(c.label);
      return NO.some((p) => hasPhrase(w.join(' '), p)) || w.includes('never') || w[0] === 'no';
    });
    if (noLabels.length === 1) return { kind: 'choice', choiceId: noLabels[0]!.id };
    return { kind: 'ask_back', reason: 'no_match' };
  }
  return { kind: 'ask_back', reason: 'no_match' };
}
