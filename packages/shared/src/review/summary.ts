import { parseRemote } from '../forge/index.ts';
import type { FindingKind } from './findings.ts';
import { REVIEW_FINDING_KINDS, type SecondOpinionArea } from './pr-review.ts';

/**
 * The text of a posted review: a short, neutral summary first (what the change does, what was checked, the findings
 * worth a second look, counts per kind), then the findings grouped by kind. Pure, so the order and the counts are fixed
 * here and never depend on the model.
 */

/** The one-sentence reason used when the model flagged a finding without one, or the path rules flagged it. */
export const SECOND_OPINION_REASON: Record<SecondOpinionArea, string> = {
  security: 'Touches security-sensitive code, where a mistake can expose the system.',
  data: 'Can affect data integrity, loss or privacy.',
  money: 'Touches billing or payment logic, where a mistake costs money.',
  auth: 'Touches sign-in or access control.',
  concurrency: 'Involves concurrent access, where ordering bugs are easy to miss.',
  migration: 'Changes a database migration, which is hard to undo.',
  large_deletion: 'Deletes a large amount of code.',
  unsure: 'The reviewer is not sure about this finding.',
};

export const KIND_LABEL: Record<FindingKind, string> = {
  defect: 'Defect',
  criteria: 'Criteria',
  scope: 'Scope',
  bloat: 'Bloat',
  test: 'Test',
};

/** Hidden line of a posted review: the head it reviewed, so the same head is never reviewed twice. */
export const reviewHeadMarker = (sha: string): string => `<!-- review-head:${sha} -->`;

/** Hidden line of one finding's inline comment, so the comment id can be found again. */
export const reviewFindingMarker = (findingId: string): string => `<!-- review-finding:${findingId} -->`;

/** The id inside a finding marker, or null. */
export function findingIdOfComment(body: string): string | null {
  return /<!-- review-finding:([0-9a-f-]{36}) -->/.exec(body)?.[1] ?? null;
}

/** A link to a file line at a commit on GitHub; null for other hosts. */
export function blobUrl(
  remoteUrlNormalized: string,
  sha: string,
  path: string,
  line: number | null,
): string | null {
  const remote = parseRemote(remoteUrlNormalized);
  if (!remote || remote.kind !== 'github' || !path) return null;
  const repo = `${remote.namespace.join('/')}/${remote.name.replace(/\.git$/i, '')}`;
  const file = path
    .split('/')
    .map((p) => encodeURIComponent(p))
    .join('/');
  return `https://${remote.host}/${repo}/blob/${sha}/${file}${line ? `#L${line}` : ''}`;
}

export interface SummaryFinding {
  findingId: string;
  kind: FindingKind;
  severity: 'high' | 'medium' | 'low';
  title: string;
  path: string;
  line: number | null;
  /** Posted as an inline comment: the summary lists it in one line. */
  anchored: boolean;
  body: string;
  secondOpinion: boolean;
  secondOpinionReason: string | null;
  url: string | null;
}

export interface SummaryFollowUp {
  sinceSha: string;
  closed: Array<{ title: string; path: string; line: number | null; note: string }>;
  stillOpen: number;
  rewritten: boolean;
}

export interface SummaryInput {
  whatItDoes: string;
  checked?: readonly string[];
  followUp?: SummaryFollowUp;
  findings: readonly SummaryFinding[];
  /** Further sections in markdown (the intent assessment), placed after the counts per kind; none when empty. */
  sections?: string;
  roundMarker: string;
  headMarker?: string;
  /** The kinds the repository posts (default: all); the counts and sections list only these. */
  kinds?: readonly FindingKind[];
}

export const DEFAULT_CHECKED = ['defects', 'scope', 'bloat', 'tests'] as const;

/** The checked-list entry of each kind ('intent' has no kind and always stays). */
const CHECKED_OF_KIND: Record<FindingKind, string> = {
  defect: 'defects',
  criteria: 'criteria',
  scope: 'scope',
  bloat: 'bloat',
  test: 'tests',
};

/** What a run read from REVIEW.md, for the checked list. */
export interface HouseRulesNote {
  source: 'head' | 'base';
  truncated: boolean;
  changed: boolean;
}

/**
 * The "Checked" list: today's list (`base`, default `DEFAULT_CHECKED`) without the kinds the repository turned off,
 * plus the REVIEW.md clause when house rules were used. With no kinds and no house rules it is `base` unchanged.
 */
export function checkedList(opts: {
  base?: readonly string[];
  kinds?: readonly FindingKind[];
  houseRules?: HouseRulesNote | null;
}): string[] {
  const base = [...(opts.base ?? DEFAULT_CHECKED)];
  const off = opts.kinds
    ? new Set(REVIEW_FINDING_KINDS.filter((k) => !opts.kinds?.includes(k)).map((k) => CHECKED_OF_KIND[k]))
    : new Set<string>();
  const out = base.filter((c) => !off.has(c));
  const hr = opts.houseRules;
  if (hr) {
    const notes = [
      ...(hr.source === 'base' ? ['from the base branch'] : []),
      ...(hr.truncated ? ['shortened to the first 16 KB'] : []),
      ...(hr.changed ? ['edited in this change'] : []),
    ];
    out.push(`house rules from REVIEW.md${notes.length ? ` (${notes.join(', ')})` : ''}`);
  }
  return out;
}

const WHAT_LIMIT = 400;

/** The model's sentence: headings and line breaks removed, at most two sentences and 400 characters. */
export function neutralWhatItDoes(text: string): string {
  const flat = text
    .replace(/^\s*#+\s*/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!flat) return 'Not stated.';
  const sentences = flat.match(/[^.!?]+[.!?]+(\s|$)|[^.!?]+$/g) ?? [flat];
  let out = sentences.slice(0, 2).join('').trim();
  if (out.length > WHAT_LIMIT) {
    const cut = out.slice(0, WHAT_LIMIT);
    const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
    out = end > 0 ? cut.slice(0, end + 1) : `${cut.trimEnd()}…`;
  }
  return out;
}

const shortSha = (sha: string): string => sha.slice(0, 7);

const where = (f: { path: string; line: number | null }): string =>
  `\`${f.path}${f.line ? `:${f.line}` : ''}\``;

const linked = (f: SummaryFinding): string => (f.url ? `[${where(f)}](${f.url})` : where(f));

/** The first sentence of a reason, never empty. */
export function oneSentence(text: string | null | undefined, fallback: string): string {
  const t = (text ?? '').replace(/\s+/g, ' ').trim();
  if (!t) return fallback;
  const m = /^.*?[.!?](\s|$)/.exec(t);
  return (m ? m[0] : t).trim().slice(0, 240);
}

/** One finding as a summary line; an unanchored finding carries its full text, since it has no inline comment. */
function findingLine(f: SummaryFinding, withKind: boolean): string {
  const label = withKind ? `${f.kind}, ${f.severity}` : f.severity;
  const head = `- ${linked(f)} **${f.title}** (${label})`;
  if (f.anchored) return head;
  const detail = f.line ? `Line ${f.line}, outside the changed lines. ${f.body}` : f.body;
  return `${head}\n\n  ${detail.replace(/\n/g, '\n  ')}`;
}

export function renderReviewSummary(input: SummaryInput): string {
  const checked = (input.checked ?? DEFAULT_CHECKED).join(', ');
  const parts: string[] = [];
  parts.push(`**What this change does:** ${neutralWhatItDoes(input.whatItDoes)}`);
  parts.push(`**Checked:** ${checked}.`);
  const fu = input.followUp;
  if (fu) {
    const closed = fu.closed.length;
    const since = fu.rewritten
      ? `The history was rewritten since \`${shortSha(fu.sinceSha)}\`, so the whole change was reviewed again.`
      : `New commits since \`${shortSha(fu.sinceSha)}\` were reviewed.`;
    parts.push(
      `**Since the last review:** ${since} ${closed} earlier finding${closed === 1 ? '' : 's'} closed, ${fu.stillOpen} still open.`,
    );
  }
  const second = input.findings.filter((f) => f.secondOpinion);
  const ordinary = input.findings.filter((f) => !f.secondOpinion);
  parts.push('#### Worth a second look');
  if (second.length === 0) parts.push('Nothing needs a second look.');
  else
    parts.push(
      second
        .map(
          (f) =>
            `${findingLine(f, true)}: ${oneSentence(f.secondOpinionReason, SECOND_OPINION_REASON.unsure)}`,
        )
        .join('\n'),
    );
  const kinds = REVIEW_FINDING_KINDS.filter((k) => !input.kinds || input.kinds.includes(k));
  const counts = kinds.map(
    (k) => `${k} ${input.findings.filter((f) => f.kind === k).length}`,
  ).join(' · ');
  parts.push(`**Findings by kind:** ${counts}`);
  const sections = input.sections?.trim();
  if (sections) parts.push(sections);
  for (const kind of kinds) {
    const list = ordinary.filter((f) => f.kind === kind);
    if (list.length === 0) continue;
    parts.push(`#### ${KIND_LABEL[kind]}`);
    parts.push(list.map((f) => findingLine(f, false)).join('\n'));
  }
  if (fu && fu.closed.length > 0) {
    parts.push('#### Closed since the last review');
    parts.push(
      fu.closed
        .map((c) => `- ~~${c.title}~~ (${where(c)})${c.note.trim() ? `: ${c.note.trim()}` : ''}`)
        .join('\n'),
    );
  }
  parts.push([input.roundMarker, input.headMarker].filter(Boolean).join('\n'));
  return parts.join('\n\n');
}

/** The text of a finding's inline comment: severity and kind, the second-look reason, the body, the finding marker. */
export function findingCommentBody(f: {
  findingId: string;
  kind: FindingKind;
  severity: 'high' | 'medium' | 'low';
  title: string;
  body: string;
  secondOpinion: boolean;
  secondOpinionReason: string | null;
}): string {
  const lines = [`**[${f.severity} · ${f.kind}] ${f.title}**`];
  if (f.secondOpinion)
    lines.push(`_Worth a second look: ${oneSentence(f.secondOpinionReason, SECOND_OPINION_REASON.unsure)}_`);
  lines.push(f.body, reviewFindingMarker(f.findingId));
  return lines.join('\n\n');
}

const FIXED_PREFIX = '**Fixed in ';

/** True when a comment already carries the fixed mark. */
export const isMarkedFixed = (body: string): boolean => body.startsWith(FIXED_PREFIX);

/**
 * The comment text with the fixed mark on top and the title struck through. Returns `original` unchanged when it is
 * already marked, so marking twice changes nothing.
 */
export function fixedCommentBody(original: string, sha: string, note: string): string {
  if (isMarkedFixed(original)) return original;
  const [first = '', ...rest] = original.split('\n');
  const struck = /^\*\*(.+)\*\*$/.test(first.trim()) ? `~~${first.trim()}~~` : first;
  const n = note.replace(/\s+/g, ' ').trim();
  return [`${FIXED_PREFIX}${shortSha(sha)}**${n ? `: ${n}` : ''}`, '', struck, ...rest].join('\n');
}
