import { z } from 'zod';

/** Fewer cards than this in a cell (or fewer samples behind a metric) -> 'too few to compare'. */
export const BENCHMARK_MIN_SAMPLE = 5;
/** The default range of the builder benchmark, in days (the finish time of the card). */
export const BENCHMARK_DEFAULT_DAYS = 90;
/** The workflow stage the builder works (every built-in `code` workflow). */
export const BENCHMARK_BUILD_STAGE = 'build';
/** Stages whose first handoff is the first review outcome. */
export const BENCHMARK_REVIEW_STAGES = ['pre_review', 'review'] as const;
/** A transition from one of these stages back to build is a rework round. */
export const BENCHMARK_REWORK_FROM_STAGES = [
  'pre_review',
  'review',
  'merge_review',
  'owner_approval',
  'test',
  'qa_steps',
  'manual_qa',
] as const;
export const BENCHMARK_SIZES = ['small', 'medium', 'large', 'unsized'] as const;
export type BenchmarkSize = (typeof BENCHMARK_SIZES)[number];
/** The model row of a card built by more than one model family. */
export const BENCHMARK_MIXED = 'mixed';
export const BENCHMARK_TOO_FEW = 'too few to compare';
export const BENCHMARK_NOT_RECORDED = 'not recorded';
/** The effort row of builder shifts that have no recorded effort (every shift before it was recorded). */
export const BENCHMARK_EFFORT_NOT_RECORDED = 'effort not recorded';

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const BuilderBenchmarkQuerySchema = z.object({
  from: day.optional(),
  to: day.optional(),
  projectId: z.string().uuid().optional(),
  riskTier: z.enum(['small', 'large']).optional(),
});
export type BuilderBenchmarkQuery = z.infer<typeof BuilderBenchmarkQuerySchema>;

export const BenchmarkMetricSchema = z.object({
  value: z.number().nullable(),
  n: z.number().int().nonnegative(),
  state: z.enum(['ok', 'too_few', 'not_recorded']),
});
export type BenchmarkMetric = z.infer<typeof BenchmarkMetricSchema>;

export const BenchmarkCellSchema = z.object({
  model: z.string(),
  size: z.enum(BENCHMARK_SIZES),
  cards: z.number().int(),
  /** Builder shifts behind the cell. */
  shifts: z.number().int(),
  accepted: z.number().int(),
  cancelled: z.number().int(),
  tooFew: z.boolean(),
  medianHoursToDone: BenchmarkMetricSchema,
  costPerAcceptedMicros: BenchmarkMetricSchema,
  reworkRounds: BenchmarkMetricSchema,
  firstPassApproval: BenchmarkMetricSchema,
  testFailures: BenchmarkMetricSchema,
});
export type BenchmarkCell = z.infer<typeof BenchmarkCellSchema>;

/** A model x effort x size cell. `effort` is a level, 'mixed', or 'effort not recorded'. */
export const BenchmarkEffortCellSchema = BenchmarkCellSchema.extend({ effort: z.string() });
export type BenchmarkEffortCell = z.infer<typeof BenchmarkEffortCellSchema>;

export const BuilderBenchmarkReportSchema = z.object({
  currency: z.string(),
  timezone: z.string(),
  from: z.string(),
  to: z.string(),
  projectId: z.string().nullable(),
  riskTier: z.enum(['small', 'large']).nullable(),
  minSample: z.number().int(),
  includedCards: z.number().int(),
  models: z.array(z.string()),
  sizes: z.array(z.enum(BENCHMARK_SIZES)),
  cells: z.array(BenchmarkCellSchema),
  /** The effort values present, in report order. */
  efforts: z.array(z.string()),
  /** The same cards as `cells`, split by effort: per model x size the parts add up to the cell. */
  effortCells: z.array(BenchmarkEffortCellSchema),
});
export type BuilderBenchmarkReport = z.infer<typeof BuilderBenchmarkReportSchema>;

/** One metric as text, used by the page and the CSV so both print the same words. */
export function benchmarkMetricText(m: BenchmarkMetric, fmt: (v: number) => string): string {
  if (m.state === 'not_recorded') return BENCHMARK_NOT_RECORDED;
  if (m.state === 'too_few' || m.value === null) return `${BENCHMARK_TOO_FEW} (n=${m.n})`;
  return `${fmt(m.value)} (n=${m.n})`;
}
