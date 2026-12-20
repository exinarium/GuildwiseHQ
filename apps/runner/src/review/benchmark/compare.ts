import { BenchmarkResultSchema, pct } from './report.ts';

type Result = ReturnType<typeof BenchmarkResultSchema.parse>;
type Model = Result['models'][number];

export interface Delta {
  a: number | null;
  b: number | null;
  /** b - a in percentage points (null when either side has no completed sample). */
  pp: number | null;
}

export interface ModelComparison {
  runtime: string;
  model: string;
  catchRate: Delta;
  falseAlarm: Delta;
  byCategory: Record<string, Delta>;
  caughtWrongReason: { a: number; b: number; delta: number };
  extraFindings: { a: number; b: number; delta: number };
  caseChanges: { caseId: string; a: string; b: string }[];
  exceedsThreshold: boolean;
}

export interface Comparison {
  comparable: boolean;
  /** Why the two runs are not comparable (empty when they are). */
  mismatches: string[];
  threshold: number;
  models: ModelComparison[];
  /** Models present in one file only. */
  onlyInA: string[];
  onlyInB: string[];
}

export class NotComparableError extends Error {
  override name = 'NotComparableError';
  constructor(readonly mismatches: string[]) {
    super(`the two runs are not comparable: ${mismatches.join('; ')}`);
  }
}

const delta = (a: number | null, b: number | null): Delta => ({
  a,
  b,
  pp: a === null || b === null ? null : Math.round((b - a) * 1000) / 10,
});
const key = (m: { runtime: string; model: string }) => `${m.runtime}/${m.model}`;

/**
 * Compares two result files. Refuses (NotComparableError) when the set version, set checksum, prompt hash or
 * instructions hash differ, unless `force` (then `comparable` is false and the outputs carry a loud warning).
 */
export function compareResults(
  rawA: unknown,
  rawB: unknown,
  opts: { threshold?: number; force?: boolean } = {},
): Comparison {
  const a = BenchmarkResultSchema.parse(rawA);
  const b = BenchmarkResultSchema.parse(rawB);
  const threshold = opts.threshold ?? 15;
  const mismatches: string[] = [];
  const check = (what: string, x: string, y: string) => {
    if (x !== y) mismatches.push(`${what} differs (${x} vs ${y})`);
  };
  const targetOf = (m: Record<string, unknown>) =>
    typeof m.target === 'string' ? m.target : 'pr-review';
  check('target', targetOf(a.meta), targetOf(b.meta));
  check('set version', a.meta.set.version, b.meta.set.version);
  check('set checksum', a.meta.set.checksum, b.meta.set.checksum);
  check('prompt hash', a.meta.prompt.promptHash, b.meta.prompt.promptHash);
  check('instructions hash', a.meta.prompt.instructionsHash, b.meta.prompt.instructionsHash);
  if (mismatches.length > 0 && !opts.force) throw new NotComparableError(mismatches);
  const bByKey = new Map(b.models.map((m) => [key(m), m]));
  const aKeys = new Set(a.models.map(key));
  const models: ModelComparison[] = [];
  for (const ma of a.models) {
    const mb = bByKey.get(key(ma));
    if (mb) models.push(compareModel(ma, mb, threshold));
  }
  return {
    comparable: mismatches.length === 0,
    mismatches,
    threshold,
    models,
    onlyInA: a.models.map(key).filter((k) => !bByKey.has(k)),
    onlyInB: b.models.map(key).filter((k) => !aKeys.has(k)),
  };
}

function compareModel(a: Model, b: Model, threshold: number): ModelComparison {
  const catchRate = delta(a.catchRate.rate, b.catchRate.rate);
  const falseAlarm = delta(a.falseAlarm.rate, b.falseAlarm.rate);
  const byCategory: Record<string, Delta> = {};
  for (const cat of new Set([...Object.keys(a.byCategory), ...Object.keys(b.byCategory)]))
    byCategory[cat] = delta(a.byCategory[cat]?.rate ?? null, b.byCategory[cat]?.rate ?? null);
  const bCases = new Map(b.perCase.map((c) => [c.caseId, c]));
  const caseChanges: ModelComparison['caseChanges'] = [];
  for (const ca of a.perCase) {
    const cb = bCases.get(ca.caseId);
    if (!cb) continue;
    const sa = `${ca.hits}/${ca.completed}`;
    const sb = `${cb.hits}/${cb.completed}`;
    if (sa !== sb) caseChanges.push({ caseId: ca.caseId, a: sa, b: sb });
  }
  const over = (d: Delta) => d.pp !== null && Math.abs(d.pp) > threshold;
  return {
    runtime: a.runtime,
    model: a.model,
    catchRate,
    falseAlarm,
    byCategory,
    caughtWrongReason: {
      a: a.caughtWrongReason,
      b: b.caughtWrongReason,
      delta: b.caughtWrongReason - a.caughtWrongReason,
    },
    extraFindings: {
      a: a.extraFindings.total,
      b: b.extraFindings.total,
      delta: b.extraFindings.total - a.extraFindings.total,
    },
    caseChanges,
    exceedsThreshold: over(catchRate) || over(falseAlarm),
  };
}

const showDelta = (d: Delta) =>
  `${pct(d.a)} | ${pct(d.b)} | ${d.pp === null ? 'n/a' : `${d.pp > 0 ? '+' : ''}${d.pp.toFixed(1)} pp`}`;

export function renderComparison(c: Comparison, labels: { a: string; b: string }): string {
  const out: string[] = ['# Review benchmark: comparison', ''];
  if (!c.comparable) out.push(`> WARNING: NOT COMPARABLE (${c.mismatches.join('; ')})`, '');
  out.push(`- A: ${labels.a}`, `- B: ${labels.b}`, `- Threshold: ${c.threshold} pp`, '');
  for (const m of c.models) {
    out.push(`## ${m.runtime} / ${m.model}${m.exceedsThreshold ? ' — EXCEEDS THRESHOLD' : ''}`, '');
    out.push('| Measure | A | B | Δ |', '|---|---|---|---|');
    out.push(`| Catch rate | ${showDelta(m.catchRate)} |`);
    for (const [cat, d] of Object.entries(m.byCategory)) out.push(`| Catch rate: ${cat} | ${showDelta(d)} |`);
    out.push(`| False-alarm rate | ${showDelta(m.falseAlarm)} |`);
    out.push(
      `| Caught, wrong reason | ${m.caughtWrongReason.a} | ${m.caughtWrongReason.b} | ${m.caughtWrongReason.delta} |`,
    );
    out.push(`| Extra findings | ${m.extraFindings.a} | ${m.extraFindings.b} | ${m.extraFindings.delta} |`);
    out.push('', '### Per-case changes', '');
    if (m.caseChanges.length === 0) out.push('None.');
    for (const x of m.caseChanges) out.push(`- ${x.caseId}: ${x.a} → ${x.b}`);
    out.push('');
  }
  if (c.onlyInA.length) out.push(`Only in A: ${c.onlyInA.join(', ')}`, '');
  if (c.onlyInB.length) out.push(`Only in B: ${c.onlyInB.join(', ')}`, '');
  return out.join('\n');
}
