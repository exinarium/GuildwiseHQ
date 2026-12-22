import { z } from 'zod';

/**
 * How many findings of one review are posted to the pull request: one per 100 changed lines, rounded up, at least 1
 * and at most 5. The rest are held back (stored, shown on request, never posted).
 */
export const FINDINGS_LINES_PER_FINDING = 100;
export const FINDINGS_CAP_MIN = 1;
export const FINDINGS_CAP_MAX = 5;

/** The number of findings to post. An unknown line count (null/undefined) gives the maximum. */
export function findingsCap(changedLines: number | null | undefined): number {
  if (changedLines == null || !Number.isFinite(changedLines)) return FINDINGS_CAP_MAX;
  const n = Math.ceil(Math.max(0, Math.floor(changedLines)) / FINDINGS_LINES_PER_FINDING);
  return Math.min(FINDINGS_CAP_MAX, Math.max(FINDINGS_CAP_MIN, n));
}

export const FindingDispositionSchema = z.enum(['posted', 'held_back', 'merged']);
export type FindingDisposition = z.infer<typeof FindingDispositionSchema>;

export type FindingSeverity = 'high' | 'medium' | 'low';

const WEIGHT: Record<FindingSeverity, number> = { high: 2, medium: 1, low: 0 };

/**
 * What a finding is about. `defect` is a real defect (the only kind before kinds existed: a missing kind means defect);
 * `criteria` an acceptance criterion that is not met; `scope` a change the goal does not need; `bloat` duplicated or dead
 * code or a needless abstraction; `test` a changed behaviour without a test, or a test weakened in the same change.
 */
export const FINDING_KINDS = ['defect', 'criteria', 'scope', 'bloat', 'test'] as const;
export const FindingKindSchema = z.enum(FINDING_KINDS);
export type FindingKind = z.infer<typeof FindingKindSchema>;

/** Kinds other than `defect` post at most this many each, so they never crowd out defects. */
export const OTHER_KIND_CAP_MAX = 2;

/** Model output: a missing or unknown kind is `defect` (older output has none). Never drops a finding. */
export function normaliseKind(v: unknown): FindingKind {
  const s = typeof v === 'string' ? v.trim().toLowerCase() : '';
  if (s === 'tests') return 'test';
  return (FINDING_KINDS as readonly string[]).includes(s) ? (s as FindingKind) : 'defect';
}

/** The number of findings of one kind to post: defects keep `findingsCap`, every other kind `min(2, findingsCap)`. */
export function kindCap(kind: FindingKind, changedLines: number | null | undefined): number {
  const d = findingsCap(changedLines);
  return kind === 'defect' ? d : Math.min(OTHER_KIND_CAP_MAX, d);
}

/**
 * Most important first (severity, then findings worth a second look, then the reviewer's own order), rank 1..n over the whole list. A finding is posted while
 * fewer than `kindCap(kind)` findings of its kind rank above it, so a defect never competes with another kind for a slot.
 * `cap` is the defect cap (`findingsCap`). A missing kind counts as `defect`. `limitFor` replaces the per-kind limit
 * (default: `kindCap`, today's limits). Pure.
 */
export function applyFindingsCap<
  T extends { severity: FindingSeverity; kind?: FindingKind | undefined; secondOpinion?: boolean },
>(
  findings: readonly T[],
  changedLines: number | null | undefined,
  limitFor: (kind: FindingKind) => number = (k) => kindCap(k, changedLines),
): {
  cap: number;
  heldBackCount: number;
  ordered: Array<T & { rank: number; disposition: FindingDisposition }>;
} {
  const cap = findingsCap(changedLines);
  const used = new Map<FindingKind, number>();
  const ordered = findings
    .map((f, i) => ({ f, i }))
    .sort(
      (a, b) =>
        (WEIGHT[b.f.severity] ?? 0) - (WEIGHT[a.f.severity] ?? 0) ||
        Number(b.f.secondOpinion === true) - Number(a.f.secondOpinion === true) ||
        a.i - b.i,
    )
    .map(({ f }, k) => {
      const kind = f.kind ?? 'defect';
      const n = used.get(kind) ?? 0;
      const posted = n < limitFor(kind);
      if (posted) used.set(kind, n + 1);
      return { ...f, rank: k + 1, disposition: (posted ? 'posted' : 'held_back') as FindingDisposition };
    });
  return { cap, heldBackCount: ordered.filter((o) => o.disposition === 'held_back').length, ordered };
}

/** Added + removed lines of `git diff --numstat` output; a binary entry ("-\t-\tpath") counts 0. */
export function changedLinesFromNumstat(numstat: string): number {
  let total = 0;
  for (const line of numstat.split('\n')) {
    const m = /^(\d+|-)\t(\d+|-)\t/.exec(line);
    if (!m) continue;
    total += (m[1] === '-' ? 0 : Number(m[1])) + (m[2] === '-' ? 0 : Number(m[2]));
  }
  return total;
}

/** Model output: an unknown or missing severity is `low`; `critical`/`blocker` are `high`. Never drops a finding. */
export function normaliseSeverity(v: unknown): FindingSeverity {
  const s = typeof v === 'string' ? v.trim().toLowerCase() : '';
  if (s === 'high' || s === 'critical' || s === 'blocker') return 'high';
  if (s === 'medium') return 'medium';
  return 'low';
}

/** One held-back finding as the owner sees it on request. No reviewer name (blind marking). */
export const HeldBackFindingDtoSchema = z.object({
  id: z.uuid(),
  rank: z.number().int().positive().nullable(),
  severity: z.enum(['high', 'medium', 'low']),
  kind: FindingKindSchema.default('defect'),
  path: z.string(),
  line: z.number().int().positive().nullable(),
  title: z.string(),
  body: z.string(),
  secondOpinion: z.boolean().optional(),
  secondOpinionReason: z.string().nullable().optional(),
});
export type HeldBackFindingDto = z.infer<typeof HeldBackFindingDtoSchema>;

export const HeldBackFindingsResponseSchema = z.object({
  runId: z.uuid().nullable(),
  findings: z.array(HeldBackFindingDtoSchema),
});
export type HeldBackFindingsResponse = z.infer<typeof HeldBackFindingsResponseSchema>;
