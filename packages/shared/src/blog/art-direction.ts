import { z } from 'zod';

/**
 * The art-direction brief of a post or video thumbnail: what the picture shows, never how it is coloured (the palette
 * comes from the brand) and never text, logos or people. One shared rule, used by the server and the hosted writer.
 * This file must not import `schema.ts` (which imports it).
 */

export const ART_DIRECTION_LIMITS = {
  subjectMin: 3,
  subjectMax: 160,
  visualMetaphorMax: 160,
  moodMax: 80,
  compositionNotesMax: 240,
} as const;

const collapseWs = (s: string) => s.replace(/\s+/g, ' ').trim();

/** Control characters (a line break is collapsed before this runs) and bidi overrides. */
const hasControlOrBidi = (s: string): boolean =>
  [...s].some((ch) => {
    const c = ch.charCodeAt(0);
    return c < 32 || c === 127 || (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069);
  });
const LINK_OR_SCHEME = /https?:\/\/|\bwww\.|\bjavascript:|\bdata:/i;
const INSTRUCTION_LIKE =
  /ignore (all |any )?(previous|prior|above) (instructions|prompts?)|disregard (the )?(previous|above)|you are now|system prompt/i;

/** One line of plain text: no markup, no link, no control character, no instruction aimed at a model. */
export function isPlainLine(s: string): boolean {
  return !hasControlOrBidi(s) && !/[<>]/.test(s) && !LINK_OR_SCHEME.test(s) && !INSTRUCTION_LIKE.test(s);
}

const plain = (max: number, min = 1) =>
  z.string().transform(collapseWs).pipe(z.string().min(min).max(max).refine(isPlainLine, 'plain text only'));

/** No palette field on purpose: the palette comes from the brand, never from the model. Unknown keys are stripped. */
export const ArtDirectionSchema = z.object({
  subject: plain(ART_DIRECTION_LIMITS.subjectMax, ART_DIRECTION_LIMITS.subjectMin),
  visualMetaphor: plain(ART_DIRECTION_LIMITS.visualMetaphorMax).optional(),
  mood: plain(ART_DIRECTION_LIMITS.moodMax).optional(),
  compositionNotes: plain(ART_DIRECTION_LIMITS.compositionNotesMax).optional(),
});
export type ArtDirection = z.infer<typeof ArtDirectionSchema>;

export type ArtDirectionCategory = 'text' | 'logo' | 'person';
export interface ArtDirectionIssue {
  field: keyof ArtDirection;
  category: ArtDirectionCategory;
  term: string;
}

const FIELDS = ['subject', 'visualMetaphor', 'mood', 'compositionNotes'] as const;

/** With plural forms added. Whole words, matched on the normalised text (lower case, letters and digits only). */
const plurals = (list: string[]): string[] =>
  list.flatMap((t) => [
    t,
    /(s|x|ch|sh)$/.test(t) ? `${t}es` : t.endsWith('y') ? `${t.slice(0, -1)}ies` : `${t}s`,
  ]);

export const ART_DIRECTION_TERMS: Record<ArtDirectionCategory, string[]> = {
  text: plurals([
    'text',
    'textual',
    'word',
    'wording',
    'letter',
    'lettering',
    'letterform',
    'typography',
    'typographic',
    'typeface',
    'font',
    'caption',
    'captioned',
    'headline',
    'heading',
    'label',
    'labelled',
    'labeled',
    'slogan',
    'tagline',
    'quote',
    'quotation',
    'subtitle',
    'watermark',
    'inscription',
    'writing',
    'written',
    'handwriting',
    'handwritten',
    'calligraphy',
    'alphabet',
    'numeral',
    'digit',
    'signage',
    'signboard',
    'billboard',
    'street sign',
    'road sign',
    'neon sign',
    'speech bubble',
    'word cloud',
    'monogram',
    'initials',
    'acronym',
  ]),
  logo: plurals([
    'logo',
    'logotype',
    'brand mark',
    'brandmark',
    'wordmark',
    'trademark',
    'emblem',
    'insignia',
    'branding',
    'brand name',
    'company name',
    'mascot',
    'openai',
    'chatgpt',
    'anthropic',
    'claude ai',
    'github',
    'gitlab',
    'microsoft',
    'google',
    'linkedin',
    'youtube',
    'facebook',
    'instagram',
    'twitter',
    'bluesky',
    'docker',
    'kubernetes',
    'jira',
    'guildwise',
  ]),
  person: plurals([
    'person',
    'people',
    'man',
    'men',
    'woman',
    'women',
    'human',
    'humanoid',
    'face',
    'facial',
    'portrait',
    'self portrait',
    'selfie',
    'headshot',
    'crowd',
    'celebrity',
    'famous',
    'real person',
    'real people',
    'likeness',
    'lookalike',
    'look alike',
    'resembling',
    'resemblance',
    'child',
    'children',
    'kid',
    'boy',
    'girl',
    'photo of a',
    'photograph of a',
    'in the style of',
  ]),
};

const NEGATORS = new Set(['no', 'without', 'avoid', 'avoiding', 'never', 'not', 'zero', 'nor']);
/** A word or a sentence end that ends a negation: "no text but a logo" still asks for the logo. */
const BARRIERS = new Set(['.', 'but', 'however', 'except', 'instead', 'yet', 'plus', 'although']);
const NEGATION_WINDOW = 3;

/** Lower case, no diacritics, `™ ® ©` as the word "trademark", a sentence end as the token ".", every other character a space. */
export function normalizeForFilter(s: string): string {
  return s
    .replace(/[™®©]/g, ' trademark ')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[;:!?]/g, '.')
    .replace(/,/g, ' , ')
    .replace(/[^a-z0-9.,]+/g, ' ')
    .replace(/\./g, ' . ')
    .replace(/ +/g, ' ')
    .trim();
}

const PHRASES: Array<{ category: ArtDirectionCategory; words: string[]; term: string }> = (
  Object.keys(ART_DIRECTION_TERMS) as ArtDirectionCategory[]
).flatMap((category) =>
  [...new Set(ART_DIRECTION_TERMS[category])].map((term) => ({ category, term, words: term.split(' ') })),
);

const CONNECTORS = new Set(['or', 'and', 'nor', 'any', 'either', 'neither']);
const FILLER = new Set(['a', 'an', 'the', 'of', 'in', 'to']);
const ARTICLES = new Set(['a', 'an', 'the']);
const NUMBER_WORDS = new Set([
  'one',
  'two',
  'three',
  'four',
  'five',
  'six',
  'seven',
  'eight',
  'nine',
  'ten',
  'eleven',
  'twelve',
  'thirteen',
  'fourteen',
  'fifteen',
  'sixteen',
  'seventeen',
  'eighteen',
  'nineteen',
  'twenty',
  'thirty',
  'forty',
  'fifty',
  'sixty',
  'seventy',
  'eighty',
  'ninety',
  'hundred',
  'hundreds',
  'thousand',
  'thousands',
  'dozen',
  'dozens',
]);
/** A token that opens a fresh, positive noun phrase: an article, a number word or digits. */
function opensNewPhrase(t: string | undefined): boolean {
  return t !== undefined && (ARTICLES.has(t) || NUMBER_WORDS.has(t) || /^\d+$/.test(t));
}
const FILTER_WORDS = new Set(PHRASES.flatMap((p) => p.words).filter((w) => !FILLER.has(w)));

/**
 * A negation reaches a term within a few words, also through a list of terms ("no text, logos or people", "no human
 * figures or faces"). It never reaches into a new phrase:
 * - across a comma only when the words between the comma and the term are filter terms or connectors ("no text, a
 *   woman" asks for the woman);
 * - past an earlier term only when no plain word sits between the term and the nearest connector or comma before it
 *   ("no text and a woman", "no text with a child" ask for the person; the "overlays" in "no text overlays or logos"
 *   belongs to the earlier item and does not stop the list);
 * - past a connector when the term's own phrase opens with an article or a number ("no clutter and a woman", "without
 *   shadows and two men" ask for the person).
 */
function negated(tokens: string[], start: number, end: number): boolean {
  const next = tokens[end];
  if (next === 'free' || next === 'less') return true;
  let steps = 0;
  let plainSinceComma = false;
  /** Still inside the term's own phrase: no connector or comma passed yet. */
  let ownPhrase = true;
  /** A plain word in the term's own phrase ("a" in "and a woman", "with a" in "with a child"). */
  let plainInOwnPhrase = false;
  for (let i = start - 1; i >= 0 && steps < NEGATION_WINDOW; i--) {
    const t = tokens[i] as string;
    if (BARRIERS.has(t)) return false;
    if (NEGATORS.has(t)) return true;
    if (t === 'of' && tokens[i - 1] === 'free') return true;
    if (t === ',') {
      if (plainSinceComma) return false;
      ownPhrase = false;
      continue;
    }
    if (CONNECTORS.has(t)) {
      if (ownPhrase && i + 1 < start && opensNewPhrase(tokens[i + 1])) return false;
      ownPhrase = false;
      continue;
    }
    if (FILTER_WORDS.has(t)) {
      // The term's own phrase starts with a plain word after an earlier term: the negator belongs to that earlier term.
      if (plainInOwnPhrase) return false;
      continue;
    }
    plainSinceComma = true;
    if (ownPhrase) plainInOwnPhrase = true;
    steps++;
  }
  return false;
}

/** The output rule: a brief must not ask for text, logos or brand marks, or real or identifiable people. */
export function artDirectionIssues(brief: ArtDirection): ArtDirectionIssue[] {
  const issues: ArtDirectionIssue[] = [];
  for (const field of FIELDS) {
    const value = brief[field];
    if (typeof value !== 'string') continue;
    const tokens = normalizeForFilter(value).split(' ').filter(Boolean);
    const seen = new Set<ArtDirectionCategory>();
    for (let i = 0; i < tokens.length; i++) {
      for (const p of PHRASES) {
        if (seen.has(p.category)) continue;
        const n = p.words.length;
        if (i + n > tokens.length) continue;
        if (!p.words.every((w, k) => tokens[i + k] === w)) continue;
        if (negated(tokens, i, i + n)) continue;
        seen.add(p.category);
        issues.push({ field, category: p.category, term: p.term });
      }
    }
  }
  return issues;
}

/** Parse (lenient input) and filter. `brief` is null when anything is wrong; `issues` are short readable reasons. */
export function checkArtDirection(raw: unknown): { brief: ArtDirection | null; issues: string[] } {
  const parsed = ArtDirectionSchema.safeParse(raw);
  if (!parsed.success) {
    const i = parsed.error.issues[0];
    const where = i?.path.length ? ` (${i.path.join('.')})` : '';
    return { brief: null, issues: [`art direction is not valid: ${i?.message ?? 'unreadable'}${where}`] };
  }
  const found = artDirectionIssues(parsed.data);
  if (found.length)
    return {
      brief: null,
      issues: found.map((f) => `art direction asks for ${f.category} (${f.field}: "${f.term}")`),
    };
  return { brief: parsed.data, issues: [] };
}

const LABELS: Array<[keyof ArtDirection, string]> = [
  ['subject', 'Subject'],
  ['visualMetaphor', 'Visual metaphor'],
  ['mood', 'Mood'],
  ['compositionNotes', 'Composition'],
];

/** The stored prompt: "Subject: ... Visual metaphor: ... Mood: ... Composition: ..." (absent fields left out). */
export function artDirectionPrompt(brief: ArtDirection): string {
  return LABELS.filter(([k]) => brief[k])
    .map(([k, label]) => `${label}: ${(brief[k] as string).replace(/[.!?\s]+$/, '')}.`)
    .join(' ');
}
