import {
  BENCHMARK_BUILD_STAGE,
  BENCHMARK_DEFAULT_DAYS,
  BENCHMARK_EFFORT_NOT_RECORDED,
  BENCHMARK_MIN_SAMPLE,
  BENCHMARK_MIXED,
  BENCHMARK_REVIEW_STAGES,
  BENCHMARK_REWORK_FROM_STAGES,
  BENCHMARK_SIZES,
  type BenchmarkCell,
  type BenchmarkEffortCell,
  type BenchmarkMetric,
  type BenchmarkSize,
  type BuilderBenchmarkQuery,
  type BuilderBenchmarkReport,
  benchmarkMetricText,
  DEFAULT_MODEL_PRICES,
  EFFORT_LEVELS,
  median,
  modelFamily,
} from '@aom/shared';
import { cardSize } from '../commands/stop-loss.ts';
import { type Queryable, rows } from '../db/sql.ts';
import { inCurrency, type OrgCostCtx, orgCostCtx } from './index.ts';
import { csvField, rangeOf } from './report.ts';

/**
 * The builder benchmark: builder model family x card size, read only, from existing tables.
 * Documented in apps/web/src/help/articles/budgets-and-costs.md#builder-benchmark; keep the two in step.
 *
 * One row per included card. Included: a card of the organization in a real project, not a regression or feed card,
 * whose status is done or cancelled, whose finish time (the latest transition into that status) is in the range, and
 * that has at least one builder shift (kind card, stage $8, not rejected).
 *   $1 org, $2 range start, $3 range end, $4 project or null, $5 risk tier or null,
 *   $6 stages whose move back to build is rework, $7 review stages, $8 build stage.
 * cost_usd_micros: every shift_costs row of the card (all roles, whole life). rework: transitions back to build from a
 * review or test stage, not a rebase conflict. first_review: the outcome of the first review handoff.
 * test_runs / test_failures: tester rounds (kind feature) and the failed ones.
 */
export const BENCHMARK_CARDS_SQL = `
WITH builder AS (
  SELECT s.card_id, min(s.started_at) AS first_build_at, array_agg(DISTINCT COALESCE(s.start_model, s.model)) AS models,
         count(*)::int AS builder_shifts,
         COALESCE(array_agg(DISTINCT lower(s.effort)) FILTER (WHERE s.effort IS NOT NULL), '{}') AS efforts,
         bool_or(s.effort IS NULL) AS effort_missing
    FROM shifts s JOIN cards c ON c.id = s.card_id
   WHERE c.org_id = $1 AND s.kind = 'card' AND s.stage = $8 AND s.outcome IS DISTINCT FROM 'rejected'
     AND ($4::uuid IS NULL OR c.project_id = $4)
   GROUP BY s.card_id
), finished AS (
  SELECT ct.card_id, max(ct.at) AS finished_at
    FROM card_transitions ct JOIN cards c ON c.id = ct.card_id
   WHERE c.org_id = $1 AND c.status IN ('done','cancelled')
     AND ct.to_status = c.status AND ct.from_status IS DISTINCT FROM ct.to_status
   GROUP BY ct.card_id
)
SELECT c.id, c.ref, c.status, c.risk_tier, c.design_needed, b.models, b.builder_shifts, b.efforts, b.effort_missing, b.first_build_at, f.finished_at,
       COALESCE((SELECT sum(sc.cost_usd_micros) FROM shift_costs sc WHERE sc.card_id = c.id), 0) AS cost_usd_micros,
       (SELECT count(*) FROM card_transitions t WHERE t.card_id = c.id AND t.to_stage = $8
           AND t.from_stage = ANY($6::text[]) AND t.reason <> 'RebaseConflict')::int AS rework,
       (SELECT h.outcome FROM card_handoffs h WHERE h.card_id = c.id AND h.stage = ANY($7::text[])
         ORDER BY h.created_at, h.event_seq LIMIT 1) AS first_review,
       (SELECT count(*) FROM test_runs r WHERE r.card_id = c.id AND r.kind = 'feature')::int AS test_runs,
       (SELECT count(*) FROM test_runs r WHERE r.card_id = c.id AND r.kind = 'feature'
           AND r.result = 'failed')::int AS test_failures
  FROM cards c
  JOIN projects p ON p.id = c.project_id
  JOIN builder b ON b.card_id = c.id
  JOIN finished f ON f.card_id = c.id
 WHERE c.org_id = $1 AND p.kind = 'project' AND c.card_type NOT IN ('regression','feed')
   AND f.finished_at >= $2 AND f.finished_at < $3
   AND ($4::uuid IS NULL OR c.project_id = $4)
   AND ($5::text IS NULL OR c.risk_tier = $5)
 ORDER BY c.ref`;

export interface BenchmarkCardRow {
  id?: string;
  ref?: string;
  status: string;
  risk_tier: string | null;
  design_needed: boolean | null;
  models: string[];
  /** Builder shifts of the card, the distinct recorded efforts (lower case) and whether any shift has none. */
  builder_shifts: number;
  efforts: string[];
  effort_missing: boolean;
  first_build_at: Date | string;
  finished_at: Date | string;
  /** A bigint sum arrives as a string. */
  cost_usd_micros: number | string;
  rework: number;
  first_review: string | null;
  test_runs: number;
  test_failures: number;
}

export async function benchmarkCards(
  db: Queryable,
  orgId: string,
  range: { start: Date; end: Date },
  q: BuilderBenchmarkQuery,
): Promise<BenchmarkCardRow[]> {
  return (await rows(db, BENCHMARK_CARDS_SQL, [
    orgId,
    range.start,
    range.end,
    q.projectId ?? null,
    q.riskTier ?? null,
    [...BENCHMARK_REWORK_FROM_STAGES],
    [...BENCHMARK_REVIEW_STAGES],
    BENCHMARK_BUILD_STAGE,
  ])) as unknown as BenchmarkCardRow[];
}

/** The model row of a card: its one model family, or 'mixed' when its builder shifts used more than one. */
export function benchmarkModel(r: Pick<BenchmarkCardRow, 'models'>): string {
  const fams = new Set(r.models.map((m) => modelFamily(m)));
  if (fams.size === 1) return [...fams][0] as string;
  return fams.size === 0 ? 'unknown' : BENCHMARK_MIXED;
}

/**
 * The effort row of a card: 'effort not recorded' when any builder shift has no recorded effort (legacy shifts are never
 * merged into a level), else its one level, or 'mixed' when its builder shifts used more than one.
 */
export function benchmarkEffort(r: Pick<BenchmarkCardRow, 'efforts' | 'effort_missing'>): string {
  if (r.effort_missing || r.efforts.length === 0) return BENCHMARK_EFFORT_NOT_RECORDED;
  return r.efforts.length === 1 ? (r.efforts[0] as string) : BENCHMARK_MIXED;
}

/** The size column of a card: no risk tier yet is 'unsized' (the benchmark does not invent a size). */
export function benchmarkSize(r: Pick<BenchmarkCardRow, 'risk_tier' | 'design_needed'>): BenchmarkSize {
  if (r.risk_tier === null || r.risk_tier === undefined) return 'unsized';
  return cardSize(r as never);
}

const mean = (xs: number[]): number => xs.reduce((a, b) => a + b, 0) / xs.length;

/** A metric over `n` samples; fewer than the minimum hides the value. */
function metric(n: number, value: () => number): BenchmarkMetric {
  if (n < BENCHMARK_MIN_SAMPLE) return { value: null, n, state: 'too_few' };
  return { value: value(), n, state: 'ok' };
}

const ms = (d: Date | string): number => new Date(d).getTime();

function cellOf(model: string, size: BenchmarkSize, cs: BenchmarkCardRow[], c: OrgCostCtx): BenchmarkCell {
  const accepted = cs.filter((r) => r.status === 'done');
  const reviewed = cs.filter((r) => r.first_review !== null);
  const tested = cs.filter((r) => r.test_runs > 0);
  const totalUsd = cs.reduce((a, r) => a + Number(r.cost_usd_micros ?? 0), 0);
  return {
    model,
    size,
    cards: cs.length,
    shifts: cs.reduce((a, r) => a + Number(r.builder_shifts ?? 0), 0),
    accepted: accepted.length,
    cancelled: cs.length - accepted.length,
    tooFew: cs.length < BENCHMARK_MIN_SAMPLE,
    medianHoursToDone: metric(accepted.length, () =>
      median(accepted.map((r) => (ms(r.finished_at) - ms(r.first_build_at)) / 3_600_000)),
    ),
    costPerAcceptedMicros: metric(accepted.length, () =>
      Math.round(inCurrency(totalUsd, c) / accepted.length),
    ),
    reworkRounds: metric(cs.length, () => mean(cs.map((r) => r.rework))),
    firstPassApproval: metric(
      reviewed.length,
      () => reviewed.filter((r) => r.first_review === 'approve').length / reviewed.length,
    ),
    testFailures:
      tested.length === 0
        ? { value: null, n: 0, state: 'not_recorded' }
        : metric(tested.length, () => mean(tested.map((r) => r.test_failures))),
  };
}

const familyOrder = (m: string): number => {
  if (m === BENCHMARK_MIXED) return 1e6;
  const i = DEFAULT_MODEL_PRICES.findIndex((p) => p.label === m);
  return i < 0 ? 1e5 : i;
};

/** Effort order: the ladder, other values alphabetically, 'mixed', then 'effort not recorded'. */
const effortOrder = (e: string): number => {
  if (e === BENCHMARK_EFFORT_NOT_RECORDED) return 1e7;
  if (e === BENCHMARK_MIXED) return 1e6;
  const i = EFFORT_LEVELS.indexOf(e);
  return i < 0 ? 1e5 : i;
};

/** Pure: group the card rows into model x size cells, and the same cards into model x effort x size cells. Every card lands in exactly one cell of each. */
export function aggregateBenchmark(
  cards: BenchmarkCardRow[],
  c: OrgCostCtx,
): Pick<BuilderBenchmarkReport, 'includedCards' | 'models' | 'sizes' | 'cells' | 'efforts' | 'effortCells'> {
  const groups = new Map<string, { model: string; size: BenchmarkSize; cs: BenchmarkCardRow[] }>();
  for (const r of cards) {
    const model = benchmarkModel(r);
    const size = benchmarkSize(r);
    const key = `${model}\u0000${size}`;
    const g = groups.get(key) ?? { model, size, cs: [] };
    g.cs.push(r);
    groups.set(key, g);
  }
  const sizeIdx = (s: BenchmarkSize) => BENCHMARK_SIZES.indexOf(s);
  const cells = [...groups.values()]
    .sort(
      (a, b) =>
        familyOrder(a.model) - familyOrder(b.model) ||
        a.model.localeCompare(b.model) ||
        sizeIdx(a.size) - sizeIdx(b.size),
    )
    .map((g) => cellOf(g.model, g.size, g.cs, c));
  const eGroups = new Map<
    string,
    { model: string; effort: string; size: BenchmarkSize; cs: BenchmarkCardRow[] }
  >();
  for (const r of cards) {
    const model = benchmarkModel(r);
    const effort = benchmarkEffort(r);
    const size = benchmarkSize(r);
    const key = `${model}\u0000${effort}\u0000${size}`;
    const g = eGroups.get(key) ?? { model, effort, size, cs: [] };
    g.cs.push(r);
    eGroups.set(key, g);
  }
  const effortCells: BenchmarkEffortCell[] = [...eGroups.values()]
    .sort(
      (a, b) =>
        familyOrder(a.model) - familyOrder(b.model) ||
        a.model.localeCompare(b.model) ||
        effortOrder(a.effort) - effortOrder(b.effort) ||
        a.effort.localeCompare(b.effort) ||
        sizeIdx(a.size) - sizeIdx(b.size),
    )
    .map((g) => ({ ...cellOf(g.model, g.size, g.cs, c), effort: g.effort }));
  const efforts = [...new Set(effortCells.map((x) => x.effort))].sort(
    (a, b) => effortOrder(a) - effortOrder(b) || a.localeCompare(b),
  );
  const models = [...new Set(cells.map((x) => x.model))];
  const sizes = BENCHMARK_SIZES.filter((s) => s !== 'unsized' || cells.some((x) => x.size === 'unsized'));
  return { includedCards: cards.length, models, sizes, cells, efforts, effortCells };
}

/** The report: the range defaults to the last BENCHMARK_DEFAULT_DAYS days in the organization's time zone. */
export async function builderBenchmark(
  db: Queryable,
  orgId: string,
  q: BuilderBenchmarkQuery,
  now: Date,
): Promise<BuilderBenchmarkReport> {
  const c = await orgCostCtx(db, orgId);
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: c.timezone }).format(now);
  const to = q.to ?? today;
  const from = q.from ?? shiftDays(to, -(BENCHMARK_DEFAULT_DAYS - 1));
  const range = rangeOf(c, { from, to }, now);
  const cards = await benchmarkCards(db, orgId, range, q);
  return {
    currency: c.currency,
    timezone: c.timezone,
    from: range.from,
    to: range.to,
    projectId: q.projectId ?? null,
    riskTier: q.riskTier ?? null,
    minSample: BENCHMARK_MIN_SAMPLE,
    ...aggregateBenchmark(cards, c),
  };
}

/** A local date `YYYY-MM-DD` moved by whole days (calendar arithmetic in UTC, so no daylight-saving drift). */
function shiftDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export const BENCHMARK_CSV_COLUMNS = (currency: string) => [
  'model',
  'effort',
  'size',
  'cards',
  'shifts',
  'accepted',
  'cancelled',
  'median_hours_to_done',
  'median_hours_to_done_n',
  `cost_per_accepted_card_all_roles_${currency}`,
  'cost_n',
  'rework_rounds_mean',
  'rework_rounds_n',
  'first_pass_approval_pct',
  'first_pass_approval_n',
  'test_failures_mean',
  'test_failures_n',
];

/** A value field: the number, or the too-few / not-recorded words (the same words the page shows). */
const valueText = (m: BenchmarkMetric, fmt: (v: number) => string): string =>
  m.state === 'ok' ? fmt(m.value as number) : benchmarkMetricText(m, fmt).replace(/ \(n=\d+\)$/, '');

export async function builderBenchmarkCsv(
  db: Queryable,
  orgId: string,
  q: BuilderBenchmarkQuery,
  now: Date,
): Promise<{ csv: string; from: string; to: string }> {
  const r = await builderBenchmark(db, orgId, q, now);
  const lines = [BENCHMARK_CSV_COLUMNS(r.currency).join(',')];
  const hours = (v: number) => v.toFixed(1);
  const money = (v: number) => (v / 1_000_000).toFixed(2);
  const dec = (v: number) => v.toFixed(2);
  const pct = (v: number) => (v * 100).toFixed(0);
  for (const x of r.effortCells)
    lines.push(
      [
        x.model,
        x.effort,
        x.size,
        x.cards,
        x.shifts,
        x.accepted,
        x.cancelled,
        valueText(x.medianHoursToDone, hours),
        x.medianHoursToDone.n,
        valueText(x.costPerAcceptedMicros, money),
        x.costPerAcceptedMicros.n,
        valueText(x.reworkRounds, dec),
        x.reworkRounds.n,
        valueText(x.firstPassApproval, pct),
        x.firstPassApproval.n,
        valueText(x.testFailures, dec),
        x.testFailures.n,
      ]
        .map(csvField)
        .join(','),
    );
  lines.push(
    [
      'TOTAL',
      '',
      '',
      r.includedCards,
      r.effortCells.reduce((a, x) => a + x.shifts, 0),
      ...Array(BENCHMARK_CSV_COLUMNS(r.currency).length - 5).fill(''),
    ]
      .map(csvField)
      .join(','),
  );
  return { csv: `${lines.join('\n')}\n`, from: r.from, to: r.to };
}
