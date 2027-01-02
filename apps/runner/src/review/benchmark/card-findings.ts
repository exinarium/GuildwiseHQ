import type { FindingKind, PrReviewFinding, PrReviewRunResult, Usage } from '@aom/shared';

/**
 * How a card reviewer's free-text verdict (`aom review approve|changes`) becomes findings the set's matcher can score,
 * by a fixed rule (no model): each text is split into blocks; every tracked file a block names gives one finding, with
 * the line written right after the mention; a block that names no file gives one finding without a location. Severity
 * comes from the decision and the block's source, so a false alarm on a clean case means "the reviewer asked for changes".
 */
export const CARD_SCORING_RULE =
  'The verdict is turned into findings by a fixed rule: the note, each missed criterion, each not-met checklist item and the risk analysis are split into blocks, and every tracked file a block names becomes a finding at the line written next to it. Severity is high for the note, missed criteria and not-met items of a `changes` verdict, and low for an approval and for the risk analysis, so a defect named only there counts as caught but under-rated. Each finding gets a kind: a missed criterion or a not-met checklist item is `criteria`; any other block takes the first kind whose wording it uses (a weakened, skipped or removed test: `test`; duplicated, unused or needless code: `bloat`; a change outside the card: `scope`; an unmet criterion or requirement: `criteria`), else `defect`.';

export type Severity = 'high' | 'medium' | 'low';

/** Where in the verdict a block came from. */
export type CardSource = 'note' | 'criteria' | 'checklist' | 'risk' | 'qa';

/** True when one sentence of the block matches both patterns. */
const inOneSentence =
  (a: RegExp, b: RegExp) =>
  (text: string): boolean =>
    text.split(/[.!?](?:\s|$)|\n/).some((s) => a.test(s) && b.test(s));

type KindTest = RegExp | ((text: string) => boolean);

/**
 * Wording that names a kind, checked in this order on the lower-cased block; the first hit wins, none is `defect`.
 * Plain review vocabulary, fixed here: never derived from the set's match keywords or expected findings. "No test
 * covers" and "add a test" are deliberately not `test`: defect and unmet-criterion findings often end with them.
 */
export const CARD_KIND_WORDS: ReadonlyArray<readonly [Exclude<FindingKind, 'defect'>, readonly KindTest[]]> =
  [
    [
      'test',
      [
        /\b(?:test|it|describe)\.(?:skip|todo)\b/,
        /\bx(?:it|describe)\(/,
        inOneSentence(/\bskip(?:s|ped|ping)?\b/, /\btests?\b/),
        /\bweaken/,
        /\bloosen/,
        /\bno longer (?:checks?|asserts?|tests?|covers?|verif|catch|fails?)/,
        inOneSentence(/\bonly (?:asserts?|checks?|expects?|verif)/, /\b(?:tests?|asserts?|assertions?)\b/),
        /\b(?:removed|deleted|dropped|replaced|disabled|commented out) (?:the |an |a |its )?(?:existing |old |original )?(?:tests?|assertions?|checks?|expectations?)\b/,
        /\b(?:tests?|assertions?|expectations?) (?:was|were|is|are|has been|have been) (?:removed|deleted|dropped|replaced|disabled|commented out)/,
      ],
    ],
    [
      'bloat',
      [
        /\bduplicat/,
        /\bre-?implement/,
        /\breinvent/,
        /\bdead code\b/,
        /\bunused\b/,
        /\bnever (?:called|used)\b/,
        /\bnothing (?:calls|uses)\b/,
        /\bno (?:other )?callers?\b/,
        /\bredundant\b/,
        /\bover-?engineer/,
        /\bneedless/,
        /\bunnecessary (?:abstraction|indirection|layer|interface|class|factory|wrapper)/,
        /\b(?:exactly|only) one (?:use|caller|implementation)\b/,
        /\bsingle (?:use|caller|implementation)\b/,
        /\byagni\b/,
        /\balready (?:exists|imports|provides|has)\b/,
      ],
    ],
    [
      'scope',
      [
        /\bout of scope\b/,
        /\bscope creep\b/,
        /\boutside (?:the |this )?(?:card|scope|goal|task|change)\b/,
        /\bunrelated\b/,
        /\bnobody asked\b/,
        /\bnot (?:asked|requested) for\b/,
        /\bnot part of (?:the |this )?(?:card|task|goal)\b/,
        /\bbeyond (?:the |this )?(?:card|scope|goal)\b/,
        /\bdrive-?by\b/,
        /\bcard (?:is|only) (?:about|asks)\b/,
      ],
    ],
    [
      'criteria',
      [
        /\bacceptance criteri/,
        /\bcriteri(?:on|a)\b/,
        /\brequirements?\b/,
        /\b(?:card|spec) (?:requires|says|asks|states)\b/,
        /\bnot met\b/,
        /\bunmet\b/,
        /\bmissed_requirement\b/,
      ],
    ],
  ];

/** The kind of one block: criteria for a missed criterion or a not_met checklist item, otherwise by its wording. */
export function cardKindOf(block: string, source: CardSource): FindingKind {
  if (source === 'criteria' || source === 'checklist') return 'criteria';
  const text = block.toLowerCase();
  for (const [kind, tests] of CARD_KIND_WORDS)
    if (tests.some((t) => (typeof t === 'function' ? t(text) : t.test(text)))) return kind;
  return 'defect';
}

/** The accepted `aom review` report of a card reviewer. */
export interface CardVerdict {
  outcomeId: string;
  note: string;
  data: {
    reasons?: string[];
    criteriaMissed?: string[];
    risk?: string;
    riskAnalysis?: string;
    qaFocus?: string;
    checklist?: { items?: Array<{ text?: string; verdict?: string; reason?: string }> };
    [k: string]: unknown;
  };
}

export interface ExtractContext {
  /** Tracked files of the checkout (`git ls-files`), repo-relative. */
  files: readonly string[];
  /** The checkout's absolute path (a mention under it is made repo-relative). */
  checkout: string;
}

export type CardFinding = Omit<PrReviewFinding, 'anchored'>;

/** Splits a text into blocks: blank lines and markdown list items start a new block; a lone heading is dropped. */
export function blocksOf(text: string): string[] {
  const out: string[] = [];
  let cur: string[] = [];
  const flush = () => {
    const b = cur.join('\n').trim();
    if (b) out.push(b);
    cur = [];
  };
  for (const line of text.replace(/\r\n/g, '\n').split('\n')) {
    if (line.trim() === '') {
      flush();
      continue;
    }
    if (/^\s*(?:[-*+]|\d+[.)])\s+/.test(line)) flush();
    if (/^#{1,6}\s/.test(line.trim())) {
      flush();
      continue;
    }
    cur.push(line);
  }
  flush();
  return out;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The line written right after a mention (`:31`, `:31-32`, `#L31`), or null. */
function lineAfter(text: string, end: number): number | null {
  const m = /^(?::(\d+)|#L(\d+))/.exec(text.slice(end));
  const n = m ? Number(m[1] ?? m[2]) : NaN;
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** The first `line 31`, `lines 31-32` or `L31` in a block, or null. */
function lineInBlock(text: string): number | null {
  const m = /\blines?\s+(\d+)|\bL(\d+)\b/i.exec(text);
  const n = m ? Number(m[1] ?? m[2]) : NaN;
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** Every tracked file a block names, with the line written after its first mention. */
export function mentionsOf(block: string, ctx: ExtractContext): { path: string; line: number | null }[] {
  const prefix = ctx.checkout.replace(/\/+$/, '');
  const text = prefix ? block.split(`${prefix}/`).join('') : block;
  const found = new Map<string, number | null>();
  const note = (path: string, line: number | null) => {
    if (!found.has(path)) found.set(path, line);
    else if (found.get(path) === null && line !== null) found.set(path, line);
  };
  // full repo paths (also ./-prefixed or backticked: the boundary check allows those)
  for (const f of ctx.files) {
    const re = new RegExp(`(?<![\\w/.-])(?:\\./)?${escapeRe(f)}(?![\\w/-]|\\.\\w)`, 'g');
    for (const m of text.matchAll(re)) note(f, lineAfter(text, (m.index ?? 0) + m[0].length));
  }
  // basenames and path suffixes that name exactly one tracked file
  const candidates = text.matchAll(/(?<![\w/.-])((?:[\w.-]+\/)*[\w-]+\.[A-Za-z][\w]*)(?![\w/-]|\.\w)/g);
  for (const m of candidates) {
    const token = (m[1] ?? '').replace(/^\.\//, '');
    if (!token || found.has(token)) continue;
    const matches = ctx.files.filter((f) => f === token || f.endsWith(`/${token}`));
    if (matches.length === 1)
      note(matches[0] as string, lineAfter(text, (m.index ?? 0) + (m[0] ?? '').length));
  }
  const fallback = lineInBlock(text);
  return [...found].map(([path, line]) => ({ path, line: line ?? fallback }));
}

const titleOf = (block: string): string => {
  const first = block
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '')
    .split('\n')[0]
    ?.trim() as string;
  const sentence = /^(.+?[.!?])(\s|$)/.exec(first)?.[1] ?? first;
  return (sentence || 'Review note').slice(0, 120);
};

function findingsOfText(
  text: string,
  severity: Severity,
  ctx: ExtractContext,
  source: CardSource,
): CardFinding[] {
  const out: CardFinding[] = [];
  for (const block of blocksOf(text)) {
    const body = block.slice(0, 4000);
    const title = titleOf(block);
    const kind = cardKindOf(block, source);
    const mentions = mentionsOf(block, ctx);
    if (mentions.length === 0) out.push({ path: '', line: null, severity, title, body, kind });
    else for (const m of mentions) out.push({ path: m.path, line: m.line, severity, title, body, kind });
  }
  return out;
}

/** The findings of an accepted card verdict, by the rule in CARD_SCORING_RULE. */
export function findingsFromCardReview(v: CardVerdict, ctx: ExtractContext): CardFinding[] {
  const changes = v.outcomeId === 'changes';
  const main: Severity = changes ? 'high' : 'low';
  const out: CardFinding[] = [...findingsOfText(v.note ?? '', main, ctx, 'note')];
  if (changes)
    for (const c of v.data.criteriaMissed ?? []) out.push(...findingsOfText(c, 'high', ctx, 'criteria'));
  for (const item of v.data.checklist?.items ?? []) {
    if (item.verdict !== 'not_met') continue;
    out.push(...findingsOfText(`${item.text ?? ''}: ${item.reason ?? ''}`, main, ctx, 'checklist'));
  }
  if (v.data.riskAnalysis) out.push(...findingsOfText(v.data.riskAnalysis, 'low', ctx, 'risk'));
  if (v.data.qaFocus) out.push(...findingsOfText(v.data.qaFocus, 'low', ctx, 'qa'));
  return out;
}

/** A completed run result carrying the extracted findings, so the existing classifier scores it unchanged. */
export function asRunResult(
  findings: readonly CardFinding[],
  o: { headSha: string; baseSha: string; durationMs: number; summary: string; usage?: Usage | null },
): PrReviewRunResult {
  return {
    outcome: 'completed',
    headSha: o.headSha,
    baseSha: o.baseSha,
    durationMs: Math.max(0, Math.round(o.durationMs)),
    summary: o.summary.slice(0, 2000),
    findings: findings.map((f) => ({ ...f, anchored: false })),
    ...(o.usage ? { usage: o.usage } : {}),
  };
}
