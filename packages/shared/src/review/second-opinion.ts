import type { FindingKind } from './findings.ts';
import { REVIEW_FINDING_KINDS, SECOND_OPINION_AREAS, type SecondOpinionArea } from './pr-review.ts';
import { oneSentence, SECOND_OPINION_REASON } from './summary.ts';

/**
 * Which findings are worth a second look. The reviewer sets the flag itself (unsure, or a high-risk area); these rules
 * add a floor for the areas a path shows: migrations, large deletions, sign-in, money and security code. The floor never
 * clears a flag the reviewer set. `data` and `concurrency` are left to the reviewer: no path tells them reliably.
 */

/** A file counts as a large deletion from this many removed lines, when it removes more than it adds. */
export const LARGE_DELETION_LINES = 200;

const PATH_RULES: Array<{ area: SecondOpinionArea; test: (path: string) => boolean }> = [
  {
    area: 'migration',
    test: (p) => /(^|\/)migrations?\//i.test(p) || /\.sql$/i.test(p) || /(^|\/)schema\.prisma$/i.test(p),
  },
  {
    area: 'auth',
    test: (p) => /(auth|login|logout|session|oauth|sso|permission|rbac|acl|password)/i.test(p),
  },
  {
    area: 'money',
    test: (p) => /(billing|payment|invoice|pricing|refund|stripe|wallet|payout)/i.test(p),
  },
  { area: 'security', test: (p) => /(secret|crypto|csrf|sanitiz|redact|sandbox|token)/i.test(p) },
];

/** Removed and added lines per path of `git diff --numstat` output. */
export function numstatByPath(numstat: string): Map<string, { added: number; removed: number }> {
  const out = new Map<string, { added: number; removed: number }>();
  for (const line of numstat.split('\n')) {
    const m = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line);
    if (!m) continue;
    const path = (m[3] as string).includes(' => ')
      ? (m[3] as string).replace(/\{[^}]* => ([^}]*)\}/, '$1').replace(/^.* => /, '')
      : (m[3] as string);
    out.set(path, {
      added: m[1] === '-' ? 0 : Number(m[1]),
      removed: m[2] === '-' ? 0 : Number(m[2]),
    });
  }
  return out;
}

/** The high-risk area a path or its line counts show, or null. */
export function areaOfPath(
  path: string,
  counts?: { added: number; removed: number } | undefined,
): SecondOpinionArea | null {
  for (const rule of PATH_RULES) if (rule.test(path)) return rule.area;
  if (counts && counts.removed >= LARGE_DELETION_LINES && counts.removed > counts.added)
    return 'large_deletion';
  return null;
}

type Flaggable = {
  path: string;
  secondOpinion?: boolean | undefined;
  secondOpinionArea?: SecondOpinionArea | null | undefined;
  secondOpinionReason?: string | null | undefined;
};

/** Sets the flag for findings in a high-risk path the reviewer did not flag; never clears one. Pure. */
export function applySecondOpinionFloor<T extends Flaggable>(
  findings: readonly T[],
  numstat: Map<string, { added: number; removed: number }> = new Map(),
): T[] {
  return findings.map((f) => {
    if (f.secondOpinion) return f;
    const area = areaOfPath(f.path, numstat.get(f.path));
    if (!area) return f;
    return {
      ...f,
      secondOpinion: true,
      secondOpinionArea: area,
      secondOpinionReason: SECOND_OPINION_REASON[area],
    };
  });
}

/**
 * The model's raw finding before validation: an unknown kind becomes `defect`; a flagged finding with an unknown area
 * becomes `unsure`; a missing reason gets the area's reason; the reason is cut to its first sentence. An unflagged
 * finding carries no area and no reason. Never drops a finding.
 */
export function normaliseFindingFlags(raw: Record<string, unknown>): Record<string, unknown> {
  const kind = typeof raw.kind === 'string' ? raw.kind.trim().toLowerCase() : '';
  const out: Record<string, unknown> = {
    ...raw,
    kind: (REVIEW_FINDING_KINDS as readonly string[]).includes(kind) ? (kind as FindingKind) : 'defect',
  };
  const flagged = raw.secondOpinion === true || raw.secondOpinion === 'true';
  if (!flagged) {
    out.secondOpinion = false;
    out.secondOpinionArea = null;
    out.secondOpinionReason = null;
    return out;
  }
  const areaRaw = typeof raw.secondOpinionArea === 'string' ? raw.secondOpinionArea.trim().toLowerCase() : '';
  const area = (
    (SECOND_OPINION_AREAS as readonly string[]).includes(areaRaw) ? areaRaw : 'unsure'
  ) as SecondOpinionArea;
  out.secondOpinion = true;
  out.secondOpinionArea = area;
  out.secondOpinionReason = oneSentence(
    typeof raw.secondOpinionReason === 'string' ? raw.secondOpinionReason : null,
    SECOND_OPINION_REASON[area],
  );
  return out;
}
