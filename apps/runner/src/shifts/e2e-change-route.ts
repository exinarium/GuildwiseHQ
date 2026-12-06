import {
  E2E_CHANGE_NOTE_MAX,
  E2E_CHANGE_PATHS_MAX,
  E2E_CHANGES_PER_CARD_MAX,
  type E2eChangeEntry,
  type RoutedE2eChange,
  RoutedE2eChangeSchema,
  RoutedE2eChangesSchema,
  type ShiftBrief,
} from '@aom/shared';

/**
 * Routing of a refused builder spec edit (docs/ARCHITECTURE.md section 13.7): when the guard refuses a builder only for
 * builder_edited_e2e and every refused path is one the card asks to change, the runner leaves the edit out of the branch
 * and records an "E2E change required" entry for the tester instead of refusing the handoff. Pure: the caller supplies
 * the card's texts and the tracked E2E basenames.
 */
export interface RouteSources {
  requirements?: string;
  acceptanceCriteria?: string;
  reviewComments: ShiftBrief['reviewComments'];
  /** The card's open "E2E change required" entries. */
  entries: readonly E2eChangeEntry[];
  /** basename -> number of tracked files under the E2E globs with that basename. */
  e2eBasenames: ReadonlyMap<string, number>;
}

export type RouteDecision =
  | { route: true; newEntries: RoutedE2eChange[]; coveredByEntry: string[] }
  | { route: false; unmatched: string[] };

const LINE_MAX = 500;
const SPEC_BASENAME_RE = /\.(spec|test|e2e)\.[cm]?[jt]sx?$/;
const BEFORE_OK = /[\s`'"([]/;
const PATH_CHAR = /[A-Za-z0-9_./-]/;

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** True when `text` names `needle` with a path boundary on both sides (so `a/b.spec.ts:62` and `(a/b.spec.ts)` count). */
export function namesPath(text: string, needle: string): boolean {
  if (!needle) return false;
  const re = new RegExp(escapeRe(needle), 'g');
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const before = m.index === 0 ? '' : (text[m.index - 1] ?? '');
    const after = text[m.index + needle.length] ?? '';
    // A path char before means a longer path; `/` before means a different directory with the same tail.
    if (before && !BEFORE_OK.test(before)) continue;
    if (
      after &&
      PATH_CHAR.test(after) &&
      !(after === '.' && !PATH_CHAR.test(text[m.index + needle.length + 1] ?? ''))
    )
      continue;
    return true;
  }
  return false;
}

const basename = (p: string): string => p.slice(p.lastIndexOf('/') + 1);

/** The line (or list item) of `text` that names `path`, trimmed and capped; null when none does. */
function matchingLine(text: string, path: string, e2eBasenames: ReadonlyMap<string, number>): string | null {
  const base = basename(path);
  const byBase = SPEC_BASENAME_RE.test(base) && e2eBasenames.get(base) === 1;
  for (const raw of text.split(/\r?\n/)) {
    if (namesPath(raw, path) || (byBase && namesPath(raw, base))) {
      const line = raw
        .replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, '')
        .trim()
        .slice(0, LINE_MAX);
      return line || null;
    }
  }
  return null;
}

interface Source {
  label: string;
  text: string;
}

function sourcesOf(src: RouteSources): Source[] {
  const out: Source[] = [];
  if (src.requirements?.trim()) out.push({ label: "the card's requirements", text: src.requirements });
  if (src.acceptanceCriteria?.trim())
    out.push({ label: "the card's acceptance criteria", text: src.acceptanceCriteria });
  for (const r of src.reviewComments) {
    const text = [r.comments, ...r.criteriaMissed, ...r.reasons].filter(Boolean).join('\n');
    if (text.trim()) out.push({ label: `the review by ${r.reviewerName}`, text });
  }
  return out;
}

/**
 * Decides whether every refused path is one the card asks to change. All or nothing: one unmatched path and nothing
 * routes. A path already in an open entry needs no new entry (`coveredByEntry`); the others get one entry per matched
 * line, with the line as the description.
 */
export function decideE2eRoute(refused: readonly string[], src: RouteSources): RouteDecision {
  if (refused.length === 0) return { route: false, unmatched: [] };
  const covered: string[] = [];
  const unmatched: string[] = [];
  const byLine = new Map<string, { paths: string[]; label: string; line: string }>();
  const sources = sourcesOf(src);
  for (const p of refused) {
    if (src.entries.some((e) => e.status === 'open' && e.paths.includes(p))) {
      covered.push(p);
      continue;
    }
    let hit: { label: string; line: string } | null = null;
    for (const s of sources) {
      const line = matchingLine(s.text, p, src.e2eBasenames);
      if (line) {
        hit = { label: s.label, line };
        break;
      }
    }
    if (!hit) {
      unmatched.push(p);
      continue;
    }
    const key = `${hit.label}\n${hit.line}`;
    const group = byLine.get(key);
    if (group) group.paths.push(p);
    else byLine.set(key, { paths: [p], ...hit });
  }
  if (unmatched.length > 0) return { route: false, unmatched };
  const newEntries = [...byLine.values()].map(({ paths, label, line }) => ({
    paths,
    change: line,
    note: `Recorded automatically: the builder's edit to ${paths.join(', ')} was refused (builder_edited_e2e) and left out of the branch; matched ${label}.`.slice(
      0,
      E2E_CHANGE_NOTE_MAX,
    ),
  }));
  return { route: true, newEntries, coveredByEntry: covered };
}

/** The thread note of the runner's routing comment. */
export function routedNote(
  refused: readonly string[],
  decision: Extract<RouteDecision, { route: true }>,
): string {
  const parts = [
    `The builder's change to ${refused.join(', ')} was refused (builder_edited_e2e: builders never change E2E specs) and left out of the branch.`,
  ];
  for (const e of decision.newEntries)
    parts.push(`Recorded as E2E change required for the tester (${e.paths.join(', ')}): "${e.change}".`);
  if (decision.coveredByEntry.length > 0)
    parts.push(`Already recorded as E2E change required: ${decision.coveredByEntry.join(', ')}.`);
  parts.push('The tester makes the change in the Test stage.');
  return parts.join(' ');
}

const pathsLabel = (paths: readonly string[]): string =>
  `${paths.slice(0, 3).join(', ')}${paths.length > 3 ? ` (+${paths.length - 3})` : ''}`;

/**
 * Why the server would refuse the routed entries (the `shift.report` envelope schema, or the card's cap counted on its
 * `stored` entries), or null. Checked before any restore, so a refusal leaves the builder's working tree as it was.
 */
export function routedEntriesProblem(entries: readonly RoutedE2eChange[], stored: number): string | null {
  for (const e of entries) {
    if (e.paths.length > E2E_CHANGE_PATHS_MAX)
      return `the entry for ${pathsLabel(e.paths)} names ${e.paths.length} paths, more than ${E2E_CHANGE_PATHS_MAX} in one entry`;
    const r = RoutedE2eChangeSchema.safeParse(e);
    if (!r.success)
      return `the entry for ${pathsLabel(e.paths)} is invalid: ${r.error.issues[0]?.message ?? 'schema'}`;
  }
  if (!RoutedE2eChangesSchema.safeParse(entries).success)
    return `${entries.length} entries, more than ${E2E_CHANGES_PER_CARD_MAX}`;
  if (stored + entries.length > E2E_CHANGES_PER_CARD_MAX)
    return `the card holds ${stored} E2E changes; ${entries.length} more would pass the cap of ${E2E_CHANGES_PER_CARD_MAX}`;
  return null;
}
