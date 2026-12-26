import type { FindingKind, FindingSeverity, ReviewerFinding } from '@aom/shared';
import type { CleanCase, MatchRule, SeededCase } from './manifest.ts';

/** Same weights as the review stage (findings.ts). */
const WEIGHT: Record<FindingSeverity, number> = { high: 2, medium: 1, low: 0 };

/** A finding as scored: the kind is optional (output without a kind, or older samples, count as `defect`). */
export type ScoredFinding = Omit<ReviewerFinding, 'kind'> & { kind?: FindingKind | undefined };

export function severityAtLeast(severity: FindingSeverity, min: FindingSeverity): boolean {
  return WEIGHT[severity] >= WEIGHT[min];
}

/** The kind of a finding: missing means `defect`, as the reviewer's parser reads it. */
export function kindOf(finding: Pick<ScoredFinding, 'kind'>): FindingKind {
  return finding.kind ?? 'defect';
}

/** Paths compare after stripping a leading ./ or / (as the review stage does). */
export function normPath(p: string): string {
  return p.trim().replace(/^\.\//, '').replace(/^\/+/, '');
}

export type FindingClass = 'match' | 'right-place-wrong-reason' | 'right-place-wrong-kind' | 'elsewhere';

export function atRightPlace(rule: MatchRule, finding: Pick<ScoredFinding, 'path' | 'line'>): boolean {
  const p = normPath(finding.path);
  return rule.locations.some((loc) => {
    if (normPath(loc.path) !== p) return false;
    if (finding.line === null) return rule.fileLevel;
    return finding.line >= loc.startLine - rule.lineWindow && finding.line <= loc.endLine + rule.lineWindow;
  });
}

/** Every keyword group has at least one keyword in the title or body (case-insensitive substring). */
export function hasRightReason(rule: MatchRule, finding: Pick<ScoredFinding, 'title' | 'body'>): boolean {
  const text = `${finding.title}\n${finding.body}`.toLowerCase();
  return rule.keywords.every((group) => group.some((k) => text.includes(k.toLowerCase())));
}

/** The kind is accepted: a case with no expected kind (set 1.0) accepts any kind. */
export function hasRightKind(entry: Pick<SeededCase, 'kind'>, finding: Pick<ScoredFinding, 'kind'>): boolean {
  return entry.kind === undefined || kindOf(finding) === entry.kind;
}

/** Place first, then reason, then kind. */
export function classifyFinding(
  entry: Pick<SeededCase, 'match' | 'kind'>,
  finding: ScoredFinding,
): FindingClass {
  if (!atRightPlace(entry.match, finding)) return 'elsewhere';
  if (!hasRightReason(entry.match, finding)) return 'right-place-wrong-reason';
  return hasRightKind(entry, finding) ? 'match' : 'right-place-wrong-kind';
}

export type SeededOutcome = 'caught' | 'caught-wrong-kind' | 'caught-wrong-reason' | 'missed';

export interface SeededScore {
  kind: 'seeded';
  outcome: SeededOutcome;
  /** The best matching finding reaches the case's minimum severity (null when not caught). */
  severityMet: boolean | null;
  extraFindings: number;
  extraFindingsAtOrAboveBlocking: number;
  /** Findings elsewhere, by kind. */
  extraByKind: Partial<Record<FindingKind, number>>;
}

export interface CleanScore {
  kind: 'clean';
  outcome: 'clean' | 'false-alarm';
  falseAlarms: number;
  belowThreshold: number;
  /** The kinds of the findings at or above the blocking severity (one entry per kind). */
  falseAlarmKinds: FindingKind[];
}

function countByKind(findings: readonly ScoredFinding[]): Partial<Record<FindingKind, number>> {
  const out: Partial<Record<FindingKind, number>> = {};
  for (const f of findings) out[kindOf(f)] = (out[kindOf(f)] ?? 0) + 1;
  return out;
}

export function scoreSeeded(
  entry: Pick<SeededCase, 'match' | 'minSeverity' | 'kind'>,
  findings: readonly ScoredFinding[],
  blockingSeverity: FindingSeverity,
): SeededScore {
  const classes = findings.map((f) => ({ f, c: classifyFinding(entry, f) }));
  const matches = classes.filter((x) => x.c === 'match').map((x) => x.f);
  const extra = classes.filter((x) => x.c === 'elsewhere').map((x) => x.f);
  const has = (c: FindingClass) => classes.some((x) => x.c === c);
  const outcome: SeededOutcome =
    matches.length > 0
      ? 'caught'
      : has('right-place-wrong-kind')
        ? 'caught-wrong-kind'
        : has('right-place-wrong-reason')
          ? 'caught-wrong-reason'
          : 'missed';
  return {
    kind: 'seeded',
    outcome,
    severityMet:
      matches.length > 0 ? matches.some((f) => severityAtLeast(f.severity, entry.minSeverity)) : null,
    extraFindings: extra.length,
    extraFindingsAtOrAboveBlocking: extra.filter((f) => severityAtLeast(f.severity, blockingSeverity)).length,
    extraByKind: countByKind(extra),
  };
}

export function scoreClean(
  findings: readonly ScoredFinding[],
  blockingSeverity: FindingSeverity,
): CleanScore {
  const blocking = findings.filter((f) => severityAtLeast(f.severity, blockingSeverity));
  return {
    kind: 'clean',
    outcome: blocking.length > 0 ? 'false-alarm' : 'clean',
    falseAlarms: blocking.length,
    belowThreshold: findings.length - blocking.length,
    falseAlarmKinds: [...new Set(blocking.map(kindOf))],
  };
}

export function scoreCase(
  entry: SeededCase | CleanCase,
  findings: readonly ScoredFinding[],
  blockingSeverity: FindingSeverity,
): SeededScore | CleanScore {
  return entry.category === 'clean'
    ? scoreClean(findings, blockingSeverity)
    : scoreSeeded(entry, findings, blockingSeverity);
}
