import { FINDING_KINDS, type FindingKind, type Usage } from '@aom/shared';
import type { Classification, Verdict } from './classify.ts';
import type { BenchmarkCase } from './set.ts';

export interface SampleRecord {
  runtime: string;
  model: string;
  caseId: string;
  category: BenchmarkCase['category'];
  /** 1-based. */
  sample: number;
  runId: string;
  verdict: Verdict;
  findingClasses: Classification['findingClasses'];
  /** The kind of each finding (absent in results written before kinds). */
  findingKinds?: Classification['findingKinds'];
  /** Clean: the kinds of the blocking findings. */
  falseAlarmKinds?: Classification['falseAlarmKinds'];
  /** Seeded: findings elsewhere, by kind. */
  extraByKind?: Classification['extraByKind'];
  underRated: boolean;
  extraFindings: number;
  extraFindingsAtOrAboveBlocking: number;
  falseAlarms: number;
  notes: number;
  error: Classification['error'];
  usage: Usage | null;
  /** The sample's folder, relative to the run's output folder (raw output, events, classification). */
  dir: string;
  /** Card-review target only: the reviewer's decision (null: no verdict). */
  decision?: 'approve' | 'changes' | null;
  /** Card-review target only: the reviewer's risk call. */
  risk?: string | null;
  /** Card-review target only: findings at or above blocking that match no seeded location. */
  falseAlarmFindings?: {
    path: string;
    line: number | null;
    severity: string;
    title: string;
    /** Absent in results written before card findings had a kind (read as `defect`). */
    kind?: FindingKind;
  }[];
}

export interface DecisionSummary {
  seeded: { approve: number; changes: number; none: number };
  clean: { approve: number; changes: number; none: number };
  /** Seeded samples caught with a `changes` decision, of the completed seeded samples. */
  stopped: Rate;
  /** Seeded samples the reviewer approved, of the completed seeded samples. */
  letThrough: Rate;
}

/** The decision counts of one model's card-review samples, or null when no sample carries a decision. */
export function summariseDecisions(
  runtime: string,
  model: string,
  samples: readonly SampleRecord[],
): DecisionSummary | null {
  const mine = samples.filter((s) => s.model === model && s.runtime === runtime && 'decision' in s);
  if (mine.length === 0) return null;
  const count = (xs: readonly SampleRecord[]) => ({
    approve: xs.filter((s) => s.decision === 'approve').length,
    changes: xs.filter((s) => s.decision === 'changes').length,
    none: xs.filter((s) => !s.decision).length,
  });
  const seeded = mine.filter((s) => s.category !== 'clean');
  const done = seeded.filter((s) => s.verdict !== 'errored');
  return {
    seeded: count(seeded),
    clean: count(mine.filter((s) => s.category === 'clean')),
    stopped: rate(done.filter((s) => s.verdict === 'caught' && s.decision === 'changes').length, done.length),
    letThrough: rate(done.filter((s) => s.decision === 'approve').length, done.length),
  };
}

export interface Rate {
  hits: number;
  of: number;
  rate: number | null;
  ci95: [number, number] | null;
}

export interface CaseSummary {
  caseId: string;
  category: BenchmarkCase['category'];
  hits: number;
  completed: number;
  errored: number;
  verdicts: Verdict[];
}

export interface CategoryDetail {
  expectedKind: FindingKind | null;
  caught: number;
  caughtWrongKind: number;
  caughtWrongReason: number;
  missed: number;
}

export const SUBSETS = ['1.0.0', '1.1.0-new', 'all'] as const;
export type SubsetKey = (typeof SUBSETS)[number];

/** A case as the summary needs it. */
export type SummaryCase = Pick<BenchmarkCase, 'id' | 'category'> & { addedIn?: string; kind?: FindingKind };

export interface ModelSummary {
  runtime: string;
  model: string;
  counts: {
    seededSamples: number;
    cleanSamples: number;
    completed: number;
    errored: number;
    timedOut: number;
    failed: number;
    contaminated: number;
  };
  catchRate: Rate;
  byCategory: Record<string, Rate>;
  /** Per category: the expected kind (null: any) and how the completed samples ended. */
  byCategoryDetail: Record<string, CategoryDetail>;
  /** Set 1.0 (cases with no addedIn), the cases new in 1.1.0, and all. */
  bySubset: Record<SubsetKey, { catchRate: Rate; falseAlarm: Rate }>;
  /** Clean samples with a blocking finding of each kind. */
  falseAlarmByKind: Record<FindingKind, Rate>;
  /** Clean samples with any finding, whatever its severity. */
  cleanWithAnyFinding: Rate;
  /** All findings of completed samples, by kind. */
  kindMix: Record<FindingKind, number>;
  caughtWrongKind: number;
  caughtWrongReason: number;
  underRated: number;
  missesByCase: { caseId: string; missed: number; of: number }[];
  falseAlarm: Rate;
  notesOnClean: number;
  extraFindings: { total: number; atOrAboveBlocking: number; perSeededSample: number | null };
  perCase: CaseSummary[];
  usage: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    costUsd: number;
    samplesWithUsage: number;
  };
  /** Card-review target only: the reviewer's decisions. */
  decisions?: DecisionSummary;
}

/** Wilson score interval (95 %): honest for small n and rates near 0 or 1. */
export function wilson(hits: number, of: number): [number, number] | null {
  if (of === 0) return null;
  const z = 1.96;
  const p = hits / of;
  const d = 1 + (z * z) / of;
  const centre = (p + (z * z) / (2 * of)) / d;
  const half = (z * Math.sqrt((p * (1 - p)) / of + (z * z) / (4 * of * of))) / d;
  const r = (x: number) => Math.round(x * 1000) / 1000;
  return [r(Math.max(0, centre - half)), r(Math.min(1, centre + half))];
}

export function rate(hits: number, of: number): Rate {
  return { hits, of, rate: of === 0 ? null : Math.round((hits / of) * 1000) / 1000, ci95: wilson(hits, of) };
}

const HIT: ReadonlySet<Verdict> = new Set(['caught', 'false-alarm']);

/**
 * Aggregates one model's samples. Rates use completed samples only: an errored sample is counted in `counts` and never
 * as a miss. A case "hit" is a catch on a seeded case and a false alarm on a clean case.
 */
export function summariseModel(
  runtime: string,
  model: string,
  cases: readonly SummaryCase[],
  samples: readonly SampleRecord[],
  categories: readonly string[],
  expectedKinds: Readonly<Record<string, FindingKind | null>> = {},
): ModelSummary {
  const mine = samples.filter((s) => s.model === model && s.runtime === runtime);
  const done = mine.filter((s) => s.verdict !== 'errored');
  const seeded = done.filter((s) => s.category !== 'clean');
  const clean = done.filter((s) => s.category === 'clean');
  const n = (xs: readonly SampleRecord[], v: Verdict) => xs.filter((s) => s.verdict === v).length;
  const errored = mine.filter((s) => s.verdict === 'errored');
  const perCase = cases.map((c) => {
    const of = mine.filter((s) => s.caseId === c.id).sort((a, b) => a.sample - b.sample);
    return {
      caseId: c.id,
      category: c.category,
      hits: of.filter((s) => HIT.has(s.verdict)).length,
      completed: of.filter((s) => s.verdict !== 'errored').length,
      errored: of.filter((s) => s.verdict === 'errored').length,
      verdicts: of.map((s) => s.verdict),
    };
  });
  const byCategory: Record<string, Rate> = {};
  const byCategoryDetail: Record<string, CategoryDetail> = {};
  for (const cat of categories) {
    const xs = seeded.filter((s) => s.category === cat);
    byCategory[cat] = rate(n(xs, 'caught'), xs.length);
    byCategoryDetail[cat] = {
      expectedKind: expectedKinds[cat] ?? null,
      caught: n(xs, 'caught'),
      caughtWrongKind: n(xs, 'caught-wrong-kind'),
      caughtWrongReason: n(xs, 'caught-wrong-reason'),
      missed: n(xs, 'missed'),
    };
  }
  const addedIn = new Map(cases.map((c) => [c.id, c.addedIn ?? '1.0.0']));
  const inSubset = (k: SubsetKey) => (s: SampleRecord) =>
    k === 'all' || (k === '1.0.0' ? addedIn.get(s.caseId) === '1.0.0' : addedIn.get(s.caseId) !== '1.0.0');
  const bySubset = {} as ModelSummary['bySubset'];
  for (const k of SUBSETS) {
    const sd = seeded.filter(inSubset(k));
    const cl = clean.filter(inSubset(k));
    bySubset[k] = {
      catchRate: rate(n(sd, 'caught'), sd.length),
      falseAlarm: rate(n(cl, 'false-alarm'), cl.length),
    };
  }
  const falseAlarmByKind = {} as Record<FindingKind, Rate>;
  const kindMix = {} as Record<FindingKind, number>;
  for (const k of FINDING_KINDS) {
    falseAlarmByKind[k] = rate(
      clean.filter((s) => (s.falseAlarmKinds ?? []).includes(k)).length,
      clean.length,
    );
    kindMix[k] = done.reduce((a, s) => a + (s.findingKinds ?? []).filter((x) => x === k).length, 0);
  }
  const usage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
    samplesWithUsage: 0,
  };
  for (const s of mine) {
    if (!s.usage) continue;
    const u = s.usage;
    usage.inputTokens += u.inputTokens ?? 0;
    usage.outputTokens += u.outputTokens ?? 0;
    usage.cacheReadTokens += u.cacheReadTokens ?? 0;
    usage.cacheWriteTokens += u.cacheWriteTokens ?? 0;
    usage.costUsd += u.costUsd ?? 0;
    usage.samplesWithUsage++;
  }
  usage.costUsd = Math.round(usage.costUsd * 10000) / 10000;
  const extraTotal = seeded.reduce((a, s) => a + s.extraFindings, 0);
  return {
    runtime,
    model,
    counts: {
      seededSamples: mine.filter((s) => s.category !== 'clean').length,
      cleanSamples: mine.filter((s) => s.category === 'clean').length,
      completed: done.length,
      errored: errored.length,
      timedOut: errored.filter((s) => s.error?.kind === 'timeout').length,
      failed: errored.filter((s) => s.error?.kind === 'failed').length,
      contaminated: errored.filter((s) => s.error?.kind === 'contaminated').length,
    },
    catchRate: rate(n(seeded, 'caught'), seeded.length),
    byCategory,
    byCategoryDetail,
    bySubset,
    falseAlarmByKind,
    cleanWithAnyFinding: rate(clean.filter((s) => s.falseAlarms + s.notes > 0).length, clean.length),
    kindMix,
    caughtWrongKind: n(seeded, 'caught-wrong-kind'),
    caughtWrongReason: n(seeded, 'caught-wrong-reason'),
    underRated: seeded.filter((s) => s.underRated).length,
    missesByCase: perCase
      .filter((c) => c.category !== 'clean')
      .map((c) => ({
        caseId: c.caseId,
        missed: c.verdicts.filter((v) => v === 'missed').length,
        of: c.completed,
      }))
      .filter((m) => m.missed > 0),
    falseAlarm: rate(n(clean, 'false-alarm'), clean.length),
    notesOnClean: clean.reduce((a, s) => a + s.notes, 0),
    extraFindings: {
      total: extraTotal,
      atOrAboveBlocking: seeded.reduce((a, s) => a + s.extraFindingsAtOrAboveBlocking, 0),
      perSeededSample: seeded.length === 0 ? null : Math.round((extraTotal / seeded.length) * 100) / 100,
    },
    perCase,
    usage,
  };
}
