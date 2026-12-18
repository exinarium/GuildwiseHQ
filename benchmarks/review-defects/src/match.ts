import type { FindingSeverity, ReviewerFinding } from '@aom/shared';
import type { CleanCase, MatchRule, SeededCase } from './manifest.ts';

/** Same weights as the review stage (findings.ts). */
const WEIGHT: Record<FindingSeverity, number> = { high: 2, medium: 1, low: 0 };

export function severityAtLeast(severity: FindingSeverity, min: FindingSeverity): boolean {
  return WEIGHT[severity] >= WEIGHT[min];
}

/** Paths compare after stripping a leading ./ or / (as the review stage does). */
export function normPath(p: string): string {
  return p.trim().replace(/^\.\//, '').replace(/^\/+/, '');
}

export type FindingClass = 'match' | 'right-place-wrong-reason' | 'elsewhere';

export function atRightPlace(rule: MatchRule, finding: Pick<ReviewerFinding, 'path' | 'line'>): boolean {
  const p = normPath(finding.path);
  return rule.locations.some((loc) => {
    if (normPath(loc.path) !== p) return false;
    if (finding.line === null) return rule.fileLevel;
    return finding.line >= loc.startLine - rule.lineWindow && finding.line <= loc.endLine + rule.lineWindow;
  });
}

/** Every keyword group has at least one keyword in the title or body (case-insensitive substring). */
export function hasRightReason(rule: MatchRule, finding: Pick<ReviewerFinding, 'title' | 'body'>): boolean {
  const text = `${finding.title}\n${finding.body}`.toLowerCase();
  return rule.keywords.every((group) => group.some((k) => text.includes(k.toLowerCase())));
}

export function classifyFinding(entry: Pick<SeededCase, 'match'>, finding: ReviewerFinding): FindingClass {
  if (!atRightPlace(entry.match, finding)) return 'elsewhere';
  return hasRightReason(entry.match, finding) ? 'match' : 'right-place-wrong-reason';
}

export interface SeededScore {
  kind: 'seeded';
  outcome: 'caught' | 'caught-wrong-reason' | 'missed';
  /** The best matching finding reaches the case's minimum severity (null when not caught). */
  severityMet: boolean | null;
  extraFindings: number;
  extraFindingsAtOrAboveBlocking: number;
}

export interface CleanScore {
  kind: 'clean';
  outcome: 'clean' | 'false-alarm';
  falseAlarms: number;
  belowThreshold: number;
}

export function scoreSeeded(
  entry: Pick<SeededCase, 'match' | 'minSeverity'>,
  findings: readonly ReviewerFinding[],
  blockingSeverity: FindingSeverity,
): SeededScore {
  const classes = findings.map((f) => ({ f, c: classifyFinding(entry, f) }));
  const matches = classes.filter((x) => x.c === 'match').map((x) => x.f);
  const extra = classes.filter((x) => x.c === 'elsewhere').map((x) => x.f);
  const outcome =
    matches.length > 0
      ? 'caught'
      : classes.some((x) => x.c === 'right-place-wrong-reason')
        ? 'caught-wrong-reason'
        : 'missed';
  return {
    kind: 'seeded',
    outcome,
    severityMet:
      matches.length > 0 ? matches.some((f) => severityAtLeast(f.severity, entry.minSeverity)) : null,
    extraFindings: extra.length,
    extraFindingsAtOrAboveBlocking: extra.filter((f) => severityAtLeast(f.severity, blockingSeverity)).length,
  };
}

export function scoreClean(
  findings: readonly ReviewerFinding[],
  blockingSeverity: FindingSeverity,
): CleanScore {
  const falseAlarms = findings.filter((f) => severityAtLeast(f.severity, blockingSeverity)).length;
  return {
    kind: 'clean',
    outcome: falseAlarms > 0 ? 'false-alarm' : 'clean',
    falseAlarms,
    belowThreshold: findings.length - falseAlarms,
  };
}

export function scoreCase(
  entry: SeededCase | CleanCase,
  findings: readonly ReviewerFinding[],
  blockingSeverity: FindingSeverity,
): SeededScore | CleanScore {
  return entry.category === 'clean'
    ? scoreClean(findings, blockingSeverity)
    : scoreSeeded(entry, findings, blockingSeverity);
}
