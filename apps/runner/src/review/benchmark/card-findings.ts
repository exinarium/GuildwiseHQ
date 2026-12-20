import type { PrReviewFinding, PrReviewRunResult, Usage } from '@aom/shared';

/**
 * How a card reviewer's free-text verdict (`aom review approve|changes`) becomes findings the set's matcher can score,
 * by a fixed rule (no model): each text is split into blocks; every tracked file a block names gives one finding, with
 * the line written right after the mention; a block that names no file gives one finding without a location. Severity
 * comes from the decision and the block's source, so a false alarm on a clean case means "the reviewer asked for changes".
 */
export const CARD_SCORING_RULE =
  'The verdict is turned into findings by a fixed rule: the note, each missed criterion, each not-met checklist item and the risk analysis are split into blocks, and every tracked file a block names becomes a finding at the line written next to it. Severity is high for the note, missed criteria and not-met items of a `changes` verdict, and low for an approval and for the risk analysis, so a defect named only there counts as caught but under-rated.';

export type Severity = 'high' | 'medium' | 'low';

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

function findingsOfText(text: string, severity: Severity, ctx: ExtractContext): CardFinding[] {
  const out: CardFinding[] = [];
  for (const block of blocksOf(text)) {
    const body = block.slice(0, 4000);
    const title = titleOf(block);
    const mentions = mentionsOf(block, ctx);
    if (mentions.length === 0) out.push({ path: '', line: null, severity, title, body });
    else for (const m of mentions) out.push({ path: m.path, line: m.line, severity, title, body });
  }
  return out;
}

/** The findings of an accepted card verdict, by the rule in CARD_SCORING_RULE. */
export function findingsFromCardReview(v: CardVerdict, ctx: ExtractContext): CardFinding[] {
  const changes = v.outcomeId === 'changes';
  const main: Severity = changes ? 'high' : 'low';
  const out: CardFinding[] = [...findingsOfText(v.note ?? '', main, ctx)];
  if (changes) for (const c of v.data.criteriaMissed ?? []) out.push(...findingsOfText(c, 'high', ctx));
  for (const item of v.data.checklist?.items ?? []) {
    if (item.verdict !== 'not_met') continue;
    out.push(...findingsOfText(`${item.text ?? ''}: ${item.reason ?? ''}`, main, ctx));
  }
  if (v.data.riskAnalysis) out.push(...findingsOfText(v.data.riskAnalysis, 'low', ctx));
  if (v.data.qaFocus) out.push(...findingsOfText(v.data.qaFocus, 'low', ctx));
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
