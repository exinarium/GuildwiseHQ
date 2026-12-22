import { BenchmarkResultSchema, pct, promptLabel } from './report.ts';
import type { Rate } from './summarise.ts';

type Result = ReturnType<typeof BenchmarkResultSchema.parse>;
type Model = Result['models'][number];

export interface Delta {
  a: number | null;
  b: number | null;
  /** b - a in percentage points (null when either side has no completed sample). */
  pp: number | null;
  /** The 95 % interval of b - a (Newcombe hybrid score, from the two Wilson intervals), in rate units. */
  ci95?: [number, number] | null;
  /** b is below a by its point estimate: a prompt comparison names and explains it. */
  lower?: boolean;
  /** b is below a beyond sampling noise (the whole interval is below 0). */
  significantlyLower?: boolean;
}

export interface ModelComparison {
  runtime: string;
  model: string;
  catchRate: Delta;
  falseAlarm: Delta;
  byCategory: Record<string, Delta>;
  /** Set 1.0, new in 1.1.0 and all cases (when both results carry them). */
  bySubset: Record<string, { catchRate: Delta; falseAlarm: Delta }>;
  caughtWrongReason: { a: number; b: number; delta: number };
  extraFindings: { a: number; b: number; delta: number };
  caseChanges: { caseId: string; a: string; b: string }[];
  exceedsThreshold: boolean;
}

export interface Comparison {
  comparable: boolean;
  /** A prompt comparison: same set, the prompts may differ. */
  prompts: { a: string; b: string } | null;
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
/**
 * Newcombe's hybrid score interval for the difference of two proportions (b - a), built from their Wilson intervals.
 * Null when either side has no completed sample.
 */
export function newcombe(a: Rate, b: Rate): [number, number] | null {
  if (a.rate === null || b.rate === null || !a.ci95 || !b.ci95) return null;
  const pa = a.hits / a.of;
  const pb = b.hits / b.of;
  const [la, ua] = a.ci95;
  const [lb, ub] = b.ci95;
  const d = pb - pa;
  const r = (x: number) => Math.round(x * 1000) / 1000;
  return [
    r(d - Math.sqrt((pb - lb) ** 2 + (ua - pa) ** 2)),
    r(d + Math.sqrt((ub - pb) ** 2 + (pa - la) ** 2)),
  ];
}

const rateDelta = (a: Rate | undefined, b: Rate | undefined): Delta => {
  const d = delta(a?.rate ?? null, b?.rate ?? null);
  if (!a || !b) return d;
  const ci95 = newcombe(a, b);
  return {
    ...d,
    ci95,
    lower: d.pp !== null && d.pp < 0,
    significantlyLower: ci95 !== null && ci95[1] < 0,
  };
};

const key = (m: { runtime: string; model: string }) => `${m.runtime}/${m.model}`;

/**
 * Compares two result files. Refuses (NotComparableError) when the set version, set checksum, prompt hash or
 * instructions hash differ, unless `force` (then `comparable` is false and the outputs carry a loud warning).
 */
export function compareResults(
  rawA: unknown,
  rawB: unknown,
  opts: { threshold?: number; force?: boolean; prompts?: boolean } = {},
): Comparison {
  const a = BenchmarkResultSchema.parse(rawA);
  const b = BenchmarkResultSchema.parse(rawB);
  const threshold = opts.threshold ?? 15;
  const mismatches: string[] = [];
  const check = (what: string, x: string, y: string) => {
    if (x !== y) mismatches.push(`${what} differs (${x} vs ${y})`);
  };
  const targetOf = (m: Record<string, unknown>) => (typeof m.target === 'string' ? m.target : 'pr-review');
  check('target', targetOf(a.meta), targetOf(b.meta));
  check('set version', a.meta.set.version, b.meta.set.version);
  check('set checksum', a.meta.set.checksum, b.meta.set.checksum);
  // a prompt comparison measures exactly the prompt change: the set must be the same, the prompts may differ
  if (!opts.prompts) {
    check('prompt hash', a.meta.prompt.promptHash, b.meta.prompt.promptHash);
    check('instructions hash', a.meta.prompt.instructionsHash, b.meta.prompt.instructionsHash);
  }
  if (mismatches.length > 0 && !opts.force) throw new NotComparableError(mismatches);
  const bByKey = new Map(b.models.map((m) => [key(m), m]));
  const aKeys = new Set(a.models.map(key));
  const models: ModelComparison[] = [];
  for (const ma of a.models) {
    const mb = bByKey.get(key(ma));
    if (mb) models.push(compareModel(ma, mb, threshold));
  }
  const name = (r: Result) =>
    `${promptLabel(r.meta.promptSource)} ${String((r.meta.prompt as { combinedHash?: string }).combinedHash ?? r.meta.prompt.promptHash)}`;
  return {
    comparable: mismatches.length === 0,
    prompts: opts.prompts ? { a: name(a), b: name(b) } : null,
    mismatches,
    threshold,
    models,
    onlyInA: a.models.map(key).filter((k) => !bByKey.has(k)),
    onlyInB: b.models.map(key).filter((k) => !aKeys.has(k)),
  };
}

function compareModel(a: Model, b: Model, threshold: number): ModelComparison {
  const catchRate = rateDelta(a.catchRate, b.catchRate);
  const falseAlarm = rateDelta(a.falseAlarm, b.falseAlarm);
  const byCategory: Record<string, Delta> = {};
  for (const cat of new Set([...Object.keys(a.byCategory), ...Object.keys(b.byCategory)]))
    byCategory[cat] = rateDelta(a.byCategory[cat], b.byCategory[cat]);
  const bySubset: ModelComparison['bySubset'] = {};
  for (const k of Object.keys(a.bySubset ?? {})) {
    const sa = a.bySubset?.[k];
    const sb = b.bySubset?.[k];
    if (sa && sb)
      bySubset[k] = {
        catchRate: rateDelta(sa.catchRate, sb.catchRate),
        falseAlarm: rateDelta(sa.falseAlarm, sb.falseAlarm),
      };
  }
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
    bySubset,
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

const signedPp = (x: number) => `${x > 0 ? '+' : ''}${(Math.round(x * 1000) / 10).toFixed(1)}`;
const flag = (d: Delta) => (d.significantlyLower ? ' SIGNIFICANTLY LOWER' : d.lower ? ' lower' : '');
const showDelta = (d: Delta) =>
  `${pct(d.a)} | ${pct(d.b)} | ${d.pp === null ? 'n/a' : `${d.pp > 0 ? '+' : ''}${d.pp.toFixed(1)} pp`}${
    d.ci95 ? ` (95 % CI ${signedPp(d.ci95[0])} to ${signedPp(d.ci95[1])} pp)${flag(d)}` : ''
  }`;

export function renderComparison(c: Comparison, labels: { a: string; b: string }): string {
  const out: string[] = [
    c.prompts ? '# Review benchmark: prompt comparison' : '# Review benchmark: comparison',
    '',
  ];
  if (!c.comparable) out.push(`> WARNING: NOT COMPARABLE (${c.mismatches.join('; ')})`, '');
  out.push(`- A: ${labels.a}`, `- B: ${labels.b}`, `- Threshold: ${c.threshold} pp`);
  if (c.prompts)
    out.push(
      `- Prompt A: ${c.prompts.a}`,
      `- Prompt B: ${c.prompts.b}`,
      '- Δ intervals: Newcombe hybrid score (95 %) from the two Wilson intervals. "lower": B below A by its point estimate; "SIGNIFICANTLY LOWER": the whole interval is below 0.',
    );
  out.push('');
  for (const m of c.models) {
    out.push(`## ${m.runtime} / ${m.model}${m.exceedsThreshold ? ' — EXCEEDS THRESHOLD' : ''}`, '');
    out.push('| Measure | A | B | Δ |', '|---|---|---|---|');
    out.push(`| Catch rate | ${showDelta(m.catchRate)} |`);
    for (const [cat, d] of Object.entries(m.byCategory)) out.push(`| Catch rate: ${cat} | ${showDelta(d)} |`);
    out.push(`| False-alarm rate | ${showDelta(m.falseAlarm)} |`);
    for (const [k, v] of Object.entries(m.bySubset)) {
      out.push(`| Catch rate, cases of ${k} | ${showDelta(v.catchRate)} |`);
      out.push(`| False alarms, cases of ${k} | ${showDelta(v.falseAlarm)} |`);
    }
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
