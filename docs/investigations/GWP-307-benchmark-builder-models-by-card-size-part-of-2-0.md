# GWP-307 Builder benchmark: builder models by card size (design)

## Question

Compare builder models on real, finished cards: time to done, cost per accepted card, rework rounds, first-pass review
approval and test failures, grouped by builder model x card size. Every value must show its sample count, and small cells
must be marked "too few to compare". The report is read-only and uses only data that already exists. Two points were
left open by planning:

1. Which field is the card size? (No S/M/L/XL field exists.)
2. Is there a recorded source for test failures?

## Findings

### Source tables (all projections, rebuilt from events, so the report is stable across a rebuild)

| Table | Columns used | Notes |
|---|---|---|
| `cards` (0007, 1670) | `id, org_id, project_id, ref, card_type, status, risk_tier, design_needed` | `status` is `done` or `cancelled` once finished. `risk_tier` is `small`/`large`, or NULL until review is first requested (or `aom risk` sets it). |
| `shifts` (0008) | `card_id, kind, stage, outcome, model, started_at` | `stage` is the workflow stage the shift worked. The builder stage of every built-in `code` workflow is `build` (claimRole `builder`). `outcome='rejected'` means the shift never ran. |
| `shift_costs` (1317) | `card_id, cost_usd_micros` | One row per ended shift of every role (plus `kind='delegate'` sub-calls, which also carry the card). This is the same source the Costs page sums. |
| `card_transitions` (0007) | `card_id, from_stage, to_stage, from_status, to_status, reason, at` | One row per stage or status change (`projections/util.ts recordTransition`). `reason` is the event type. |
| `card_handoffs` (0007) | `card_id, stage, outcome, created_at, event_seq` | One row per agent stage report (`commands/shifts.ts`, `HandoffWritten`): `stage` is the stage reported on, `outcome` the outcome id (`approve`, `changes`, `pass`, `fail`, ...). |
| `test_runs` (0400) | `card_id, kind, result` | **Found: a dedicated test outcome table** (not seen in planning). A projection of `TestPassed`, `TestFailed` and `TestReworkRequested` (`projections/testing.ts`): one row per tester verdict, `kind='feature'`, `result` `passed`/`failed`. |

Indexes exist on every card join: `shifts_card (card_id, started_at)`, `shift_costs_card`, `card_transitions_card`,
`card_handoffs_card`, `test_runs_card`. One query with per-card correlated subqueries (or LEFT JOINs to grouped CTEs)
runs in one round trip, with no per-card N+1 from the server.

### Card size (open point 1)

There is no S/M/L/XL field: `packages/shared/src/cards/fields.ts` has none, and `projects.size_budget/size_unit`
(migration 2900) are about PR size, not card size. The "Size: M (3 to 4 days)" line on cards is free text in the
description. The only size the code knows is `cardSize(card)` in `apps/server/src/commands/stop-loss.ts`:

- `risk_tier = 'large'` -> `large`
- otherwise `design_needed = true` -> `medium`
- otherwise -> `small` (this includes `risk_tier IS NULL`)

**Decision:** the benchmark uses `cardSize` (columns `small`, `medium`, `large`), with one change at the edge: a card
whose `risk_tier` is NULL is **`unsized`**, not small. `cardSize` treats NULL as small because the stop-loss budget must
pick something; a benchmark must not invent a size. In practice accepted cards always have a tier (it is set when review
is requested), so `unsized` holds mostly cancelled cards that never reached review. The size is the card's current value.

### Test failures (open point 2)

`test_runs` is the source: the number of failed feature test rounds of the card,
`count(*) FROM test_runs WHERE card_id = c.id AND kind = 'feature' AND result = 'failed'`. This includes the rounds that
went back to the tester for a spec fault (`TestReworkRequested` records a failed run unless the CEO ordered it). That is
"a failed test round" as recorded, and the help section says so.

Not available: CI "check" failures. `ci_runs` (3031) is keyed by project, repository and commit, with no card link, so
it cannot be attributed to a card without new data. The column covers tester rounds only, and the gap is written in the
help section and the card thread. A cell where no card has any `test_runs` row (for example a project without a test
stage) shows **not recorded**, never 0.

### Other facts that shape the design

- `modelFamily(model)` (`packages/shared/src/costs/index.ts`) maps to `Fable`, `Opus`, `Sonnet`, `Haiku`, or
  `Other (priced as Sonnet)` for every non-Claude model. It is what the Costs page's by-model table uses. So Opus 5 and
  Opus 5.5 fall into one `Opus` row, and GPT/Gemini builders fall into `Other`. This is a known limit, listed in the help
  section. Changing the family table is out of scope (it would change the Costs report).
- `median` in `packages/shared/src/graph/stats.ts` is a true median (the middle value; the mean of the two middle values
  for an even count). Reuse it.
- The rework column on `cards.rework_round` also counts `RebaseConflict` and design returns, so it is **not** the
  benchmark's rework. The card asks for transitions, and the design counts those.
- The Costs page and its export use `requireOrg(ctx, req, { min: 'admin' })`. The nav shows Costs only when
  `canManage`. The value report and the code-map panel live on the Costs page.
- The help article for costs is `apps/web/src/help/articles/budgets-and-costs.md`. Pages link to it with
  `HelpHint article="budgets-and-costs#<anchor>"`.
- The web app keeps the last opened project in `localStorage` (`apps/web/src/lib/lastProject.ts`, `getLastProjectKey`).

## Options

### Size field

| Option | Pro | Con |
|---|---|---|
| A. `cardSize` (risk tier + design_needed), NULL tier = unsized (**chosen**) | Existing rule, already used for stop-loss budgets, present on every reviewed card | Only 3 buckets; "medium" means "was designed and is not large" |
| B. Parse "Size: S/M/L" from the description | Matches the planner's words | Free text, not a field; parsing prose is fragile and invents data |
| C. Add a size field | Clean | Forbidden: no new columns or collection |

### Where the aggregation lives

| Option | Pro | Con |
|---|---|---|
| A. One SQL query returning one row per included card; aggregation in a pure TS function (**chosen**) | One round trip; the aggregation (median, n, too-few, mixed/unsized) is unit-testable without a database; the per-card SQL can be re-run by hand for the hand check | Card rows travel to the server (a few thousand at most; fine) |
| B. Everything in SQL (`percentile_cont` per group) | Fewer rows | Mixed-model detection needs `modelFamily`, which is TS (a price table); duplicating it in SQL drifts. Harder to hand-check. |

### Page placement

| Option | Pro | Con |
|---|---|---|
| A. New page `/costs/benchmark` with a link from the Costs page header (**chosen**) | Own filters (90-day default, risk tier) do not clash with the Costs month range; a direct URL for the PR | One more route |
| B. Another panel on the Costs page | No route | The Costs range (this month) and project filter would have to drive it, but the card asks for a 90-day default and a risk filter |

## Design

### Definitions (the single source of truth; copy them into the help section)

**Included cards.** Cards of the organization (`c.org_id`), in a project of `kind = 'project'`, `card_type NOT IN
('regression','feed')`, whose current status is `done` or `cancelled`, whose **finish time** falls inside the range, which
match the project and risk tier filters, and which have **at least one builder shift**.

- *Builder shift:* `shifts` row with `card_id = c.id`, `kind = 'card'`, `stage = 'build'` and
  `outcome IS DISTINCT FROM 'rejected'`.
- *Finish time:* the latest `card_transitions.at` where `to_status = c.status` and `from_status IS DISTINCT FROM
  to_status`, so the move into `done` (or `cancelled`).
- *Accepted:* `c.status = 'done'`. A cancelled card is never accepted.

The card says both "cards that had at least one builder shift in the range" and "date range on when the card was
finished". The design reads it as: the **range filters the finish time**, and a builder shift is required (at any time).
A card still in progress has no finish time, so it is not in the benchmark. Write this in the help section.

**Builder model (row).** `families = distinct modelFamily(s.model)` over the card's builder shifts. One family -> that
family. More than one -> `mixed`. A card counts in exactly one row.

**Card size (column).** `risk_tier IS NULL` -> `unsized`; otherwise `cardSize(card)` -> `small | medium | large`. A card
counts in exactly one column.

**Metrics per cell** (`n` is given for each one):

| Metric | Value | n |
|---|---|---|
| Median time to done (hours) | `median(finish_at - first_builder_shift_started_at)` over accepted cards. This is wall-clock time and includes queue and owner waits. | accepted cards |
| Cost per accepted card (all roles) | `sum(card_cost over ALL cards in the cell, cancelled included) / accepted`. `card_cost = sum(shift_costs.cost_usd_micros WHERE card_id = c.id)` over the card's whole life, every role, converted with `inCurrency`. Cancelled cards' spend counts in the numerator, never in the denominator. | accepted cards |
| Rework rounds (mean) | `count(card_transitions WHERE to_stage = 'build' AND from_stage IN REWORK_FROM_STAGES AND reason <> 'RebaseConflict')` per card, mean over the cell | cards |
| First-pass review approval | share of cards whose **first** `card_handoffs` row with `stage IN REVIEW_STAGES` (order `created_at, event_seq`) has `outcome = 'approve'` | cards with at least one review handoff |
| Test failures (mean) | `count(test_runs WHERE kind = 'feature' AND result = 'failed')` per card, mean over the cards that have at least one `test_runs` row | cards with any test run; `n = 0` -> **not recorded** |

Constants (in `packages/shared/src/api/benchmark.ts`, exported, each with a short comment):

```ts
export const BENCHMARK_MIN_SAMPLE = 5;                 // fewer than this -> 'too few to compare'
export const BENCHMARK_DEFAULT_DAYS = 90;
export const BENCHMARK_BUILD_STAGE = 'build';
export const BENCHMARK_REVIEW_STAGES = ['pre_review', 'review'] as const;
export const BENCHMARK_REWORK_FROM_STAGES = [
  'pre_review', 'review', 'merge_review', 'owner_approval', 'test', 'qa_steps', 'manual_qa',
] as const;
export const BENCHMARK_SIZES = ['small', 'medium', 'large', 'unsized'] as const;
export const BENCHMARK_MIXED = 'mixed';
```

`pre_review` counts as a review: it is the first review pass (the reviewer runs it when no pre-reviewer is hired), so a
card sent back there was not approved first time.

**Small-sample rule.** Every metric carries `{ value, n, state }`. `state = 'too_few'` (value `null`) when
`n < BENCHMARK_MIN_SAMPLE`; `state = 'not_recorded'` (value `null`) for test failures with `n = 0`; else `ok`. The cell
also has `tooFew = cards < BENCHMARK_MIN_SAMPLE`. When `cards < 5`, every metric's n is also below 5, so the whole cell
reads "too few to compare". A cell with 5 cards but 4 accepted hides only the time and cost values. This is stricter than a
cell-only rule and never shows a median of 4. The server does the hiding, so the page and the CSV cannot disagree, and a
hidden value is not in the payload.

### Shared (`packages/shared/src/api/benchmark.ts`, exported from `api/index.ts`)

```ts
export const BuilderBenchmarkQuerySchema = z.object({
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),   // local dates, inclusive; default the last 90 days
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  projectId: z.string().uuid().optional(),                    // absent = all projects
  riskTier: z.enum(['small', 'large']).optional(),
});
export const BenchmarkMetricSchema = z.object({
  value: z.number().nullable(),
  n: z.number().int().nonnegative(),
  state: z.enum(['ok', 'too_few', 'not_recorded']),
});
export const BenchmarkCellSchema = z.object({
  model: z.string(),                       // a modelFamily label or 'mixed'
  size: z.enum(BENCHMARK_SIZES),
  cards: z.number().int(), accepted: z.number().int(), cancelled: z.number().int(),
  tooFew: z.boolean(),
  medianHoursToDone: BenchmarkMetricSchema,
  costPerAcceptedMicros: BenchmarkMetricSchema,   // micro-units of the org currency
  reworkRounds: BenchmarkMetricSchema,
  firstPassApproval: BenchmarkMetricSchema,       // 0..1
  testFailures: BenchmarkMetricSchema,
});
export const BuilderBenchmarkReportSchema = z.object({
  currency: z.string(), timezone: z.string(), from: z.string(), to: z.string(),
  projectId: z.string().nullable(), riskTier: z.enum(['small', 'large']).nullable(),
  minSample: z.number().int(),
  includedCards: z.number().int(),        // = sum of cells[].cards
  models: z.array(z.string()),            // row order: family order of DEFAULT_MODEL_PRICES labels present, 'mixed' last
  sizes: z.array(z.enum(BENCHMARK_SIZES)),// small, medium, large always; 'unsized' only when a card has it
  cells: z.array(BenchmarkCellSchema),    // only non-empty cells; the page shows a dash for an empty one
});
```

Also export one pure formatter used by the web page and the CSV, so both print the same words:

```ts
export const BENCHMARK_TOO_FEW = 'too few to compare';
export const BENCHMARK_NOT_RECORDED = 'not recorded';
export function benchmarkMetricText(m: BenchmarkMetric, fmt: (v: number) => string): string {
  if (m.state === 'not_recorded') return BENCHMARK_NOT_RECORDED;
  if (m.state === 'too_few') return `${BENCHMARK_TOO_FEW} (n=${m.n})`;
  return `${fmt(m.value as number)} (n=${m.n})`;
}
```

### Server: `apps/server/src/costs/benchmark.ts` (new)

1. `BENCHMARK_CARDS_SQL`: an exported constant with the documented query (header comment: "Documented in
   apps/web/src/help/articles/budgets-and-costs.md#builder-benchmark; keep the two in step"). Parameters: `$1 org`,
   `$2 start`, `$3 end`, `$4 projectId|null`, `$5 riskTier|null`, `$6 rework-from stages text[]`, `$7 review stages
   text[]`, `$8 build stage`. Sketch:

```sql
WITH builder AS (
  SELECT s.card_id, min(s.started_at) AS first_build_at, array_agg(DISTINCT s.model) AS models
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
SELECT c.id, c.ref, c.status, c.risk_tier, c.design_needed, b.models, b.first_build_at, f.finished_at,
       COALESCE((SELECT sum(sc.cost_usd_micros) FROM shift_costs sc WHERE sc.card_id = c.id), 0) AS cost_usd_micros,
       (SELECT count(*) FROM card_transitions t WHERE t.card_id = c.id AND t.to_stage = $8
           AND t.from_stage = ANY($6::text[]) AND t.reason <> 'RebaseConflict')::int AS rework,
       (SELECT h.outcome FROM card_handoffs h WHERE h.card_id = c.id AND h.stage = ANY($7::text[])
         ORDER BY h.created_at, h.event_seq LIMIT 1) AS first_review,
       (SELECT count(*) FROM test_runs r WHERE r.card_id = c.id AND r.kind = 'feature')::int AS test_runs,
       (SELECT count(*) FROM test_runs r WHERE r.card_id = c.id AND r.kind = 'feature' AND r.result = 'failed')::int AS test_failures
  FROM cards c
  JOIN projects p ON p.id = c.project_id
  JOIN builder b ON b.card_id = c.id
  JOIN finished f ON f.card_id = c.id
 WHERE c.org_id = $1 AND p.kind = 'project' AND c.card_type NOT IN ('regression','feed')
   AND f.finished_at >= $2 AND f.finished_at < $3
   AND ($4::uuid IS NULL OR c.project_id = $4)
   AND ($5::text IS NULL OR c.risk_tier = $5)
 ORDER BY c.ref
```

2. `benchmarkCards(db, orgId, range, q)`: runs the SQL and returns typed rows (`BenchmarkCardRow`). The hand check
   re-runs exactly this query.
3. `aggregateBenchmark(rows, ctx: OrgCostCtx): Omit<report, header>`: **pure** (no db). Groups by
   `(benchmarkModel(row), benchmarkSize(row))`, where `benchmarkModel` uses `modelFamily` and `benchmarkSize` returns
   `'unsized'` for a NULL tier, else `cardSize(row)` imported from `commands/stop-loss.ts` (one size rule). It computes
   the metrics with `median` from `@aom/shared` and converts money with `inCurrency` (convert the cell's USD sum once,
   then divide, rounding to whole micros).
4. `builderBenchmark(db, orgId, q, now)`: `orgCostCtx`, then the range. Default `to` = today in the org time zone and
   `from` = `to` minus `BENCHMARK_DEFAULT_DAYS - 1` days. Then `start/end` via `zonedDayStart` like `rangeOf` (call
   `rangeOf(c, { from, to }, now)` with the defaults filled in so the day cut is identical). Then
   `benchmarkCards` + `aggregateBenchmark`. Returns `BuilderBenchmarkReport`.
5. `builderBenchmarkCsv(db, orgId, q, now)`: builds the report, then one CSV line per cell in page order. Columns:
   `model,size,cards,accepted,cancelled,median_hours_to_done,median_hours_to_done_n,cost_per_accepted_card_all_roles_<CUR>,cost_n,rework_rounds_mean,rework_rounds_n,first_pass_approval_pct,first_pass_approval_n,test_failures_mean,test_failures_n`.
   A value field holds the number, or `too few to compare`, or `not recorded`. The n field always holds n. Then a final
   `TOTAL` line with `cards` = `includedCards` (the other fields empty). Every field goes through `csvField` from
   `report.ts`. Number formats: hours 1 decimal, money `(micros/1e6).toFixed(2)`, means 2 decimals, percent 0 decimals.

Do **not** touch `costsReport`, `costsCsv`, `valueReport`, `valueCsv` or `rangeOf`'s behaviour.

### Route (`apps/server/src/routes/costs.ts`, inside `costRoutes`)

```ts
app.get('/api/costs/benchmark', { schema: { querystring: BuilderBenchmarkQuerySchema } }, async (req) => {
  const a = await requireOrg(ctx, req, { min: 'admin' });
  return BuilderBenchmarkReportSchema.parse(await builderBenchmark(ctx.pool, a.orgId, req.query, ctx.clock.now()));
});
app.get('/api/costs/benchmark/export.csv', { schema: { querystring: BuilderBenchmarkQuerySchema } }, async (req, reply) => {
  const a = await requireOrg(ctx, req, { min: 'admin' });
  const r = await builderBenchmarkCsv(ctx.pool, a.orgId, req.query, ctx.clock.now());
  reply.header('content-type', 'text/csv; charset=utf-8')
       .header('content-disposition', `attachment; filename="aom-builder-benchmark-${r.from}-to-${r.to}.csv"`);
  return r.csv;
});
```

Register them before any `/api/costs/:something` route, if one is ever added. The project filter is safe without a
membership check because the SQL also filters by `c.org_id` (same as `/api/costs`).

### Web

- `apps/web/src/api/queries/benchmark.ts` (new): `useBuilderBenchmark(q)` with query key
  `['costs','benchmark', from, to, projectId, riskTier]` (under `costs`, so budget mutations that invalidate `costs`
  also refresh it), and `builderBenchmarkCsvUrl(q)` -> `/api/costs/benchmark/export.csv${qs(q)}`.
- `apps/web/src/pages/BuilderBenchmark.tsx` (new), route `{ path: '/costs/benchmark', element: <BuilderBenchmark /> }`
  in `router.tsx` next to `/costs`.
  - Header "Builder benchmark", sub `from to to · timezone`. Actions: **Export CSV** `<a href download
    data-testid="benchmark-export">` (same markup as `costs-export`), plus a `HelpHint article="budgets-and-costs#builder-benchmark"`
    labelled "About the builder benchmark".
  - Filters: range presets "Last 90 days" (default) and "Last 30 days", plus From/To date inputs. Project select:
    default = the project whose key is `getLastProjectKey()` if it is in the project list (this is GWP for the
    owner), else "All projects". Risk tier select: Any / Small / Large.
  - Table `data-testid="benchmark-table"`: one row per `models[]`, one column group per `sizes[]`. Each cell shows
    `cards` (accepted/cancelled), then the five metrics as lines, each through `benchmarkMetricText`. A cell with
    `tooFew` gets `data-too-few="true"` and a muted "too few to compare (n=4)" heading. An empty combination shows
    "-". Under the table: "Included cards: N", and the note "Cost covers every role's shifts on the card. Time is wall
    clock from the first build shift to done."
  - Read-only: no buttons other than the export and the filters.
- `apps/web/src/pages/Costs.tsx`: one link "Builder benchmark" (to `/costs/benchmark`) beside the export link. No other
  change to the page.
- `apps/web/src/help/page-help-content.ts`: an entry for `/costs/benchmark` (title, intro, controls) with
  `article: 'budgets-and-costs#builder-benchmark'`.
- Access on the web: the page is reachable only through Costs (managers). A direct visit by a member gets the server's
  refusal, shown by the standard `ErrorBox`.

### Docs: the "one place"

Add `## Builder benchmark {#builder-benchmark}` to `apps/web/src/help/articles/budgets-and-costs.md` with: what is
included (the definition above), the row and column rules (mixed, unsized), each metric's definition and its n, the
small-sample rule, the tables and joins (`cards`, `shifts`, `shift_costs`, `card_transitions`, `card_handoffs`,
`test_runs`), the known limits (model families merge versions, test failures are tester rounds only and CI checks are not
attributable to cards, time is wall clock), and "the query is `BENCHMARK_CARDS_SQL` in
`apps/server/src/costs/benchmark.ts`". Keep it short and plain. The page's `HelpHint` links here.

## Risks

- **Stage names.** The constants match the built-in `code` workflows (v1 to v8). A custom workflow with a differently
  named builder stage would not be counted. GWP runs the built-in workflow. Listed as a limit in the help section.
- **`cardSize` coupling.** Importing from `commands/stop-loss.ts` into `costs/` pulls that module's imports, which is
  fine on the server. Do not copy the rule.
- **Wall-clock time** includes owner approval and queue time. This is intended ("time to done") and stated on the page.
- **Legacy test failures** (code v6 and earlier spawned a bug child) are still counted on the parent through `test_runs`.
  The bug child is its own card (type `bug`) and is benchmarked like any other card.
- **Default project.** "Default GWP" is met through the last-opened project. Hard-coding the key `GWP` in product code
  would be wrong for every other organization.
- **Hand check needs GWP data.** The builder's sandbox has no production database. The hand check of 3 cards is a
  manual acceptance step. The person with access runs `BENCHMARK_CARDS_SQL` for the GWP range, picks 3 cards (different
  sizes), recomputes each metric from the raw `shifts`, `shift_costs`, `card_transitions`, `card_handoffs` and `test_runs`
  rows, and records the comparison in the PR. The builder adds a short "Hand check" template to the PR description.

## Acceptance criteria -> design

| Acceptance criterion | Where it is met |
|---|---|
| Page loads on GWP data, one row per model (+mixed), one column group per size (+unsized) | `/costs/benchmark`, `models[]`/`sizes[]` from `aggregateBenchmark`. The project defaults to the last-opened one (GWP for the owner), the range to the last 90 days |
| Each cell shows the 5 metrics, each with n | `BenchmarkMetric {value,n,state}` and `benchmarkMetricText` |
| n<5 -> "too few to compare", n visible. Unit test n=4 hidden, n=5 shown | `BENCHMARK_MIN_SAMPLE`, set server-side in `aggregateBenchmark`. Pure unit test on `aggregateBenchmark` plus a web test |
| Mixed only in mixed, unsized only in unsized, total n = included | `benchmarkModel`/`benchmarkSize` put each card in exactly one cell. `includedCards === sum(cells.cards)` asserted in tests |
| Hand check of 3 GWP cards | `BENCHMARK_CARDS_SQL` is re-runnable. Manual step recorded in the PR (see Risks) |
| CSV has the same rows, columns and n, including too-few | `builderBenchmarkCsv` builds from the same report and the same text rules. A test compares them |
| Query documented in one place and linked | Help section `budgets-and-costs#builder-benchmark` and the `HelpHint` on the page. The SQL constant points to it |
| Read-only | Two GET routes, no `exec`. A test counts `events` (and `cards.updated_at`) before and after a page and export call |
| Access matches Costs | Same `requireOrg(..., { min: 'admin' })`. A test shows a member gets the same status on `/api/costs`, `/api/costs/benchmark` and the export |

## Test plan for the builder

Server, pure (`apps/server/test/builder-benchmark-aggregate.test.ts`, no database): build `BenchmarkCardRow` fixtures
for 2 families x 2 sizes, then assert:

- the median for odd (5) and even (6) counts;
- cost per accepted card with a cancelled card's cost in the numerator and not in the denominator;
- rework mean;
- first-pass approval from `first_review` (`changes` then `approve` counts as not approved);
- test failures mean over tested cards only, and `not_recorded` when no card has a test run;
- n=4 gives `too_few` with `value null` and n=4; n=5 gives `ok`;
- a card with families `[Opus, Sonnet]` goes to `mixed` only, a NULL tier to `unsized` only, and `includedCards` equals
  the sum of the cells' `cards`.

Server, with a database (`apps/server/test/builder-benchmark.test.ts`, the `createWorld` style of
`value-report.test.ts`): insert real `shifts` (stage `build`, two models), `shift_costs` (builder and reviewer rows),
`card_transitions` (review -> build twice, one `RebaseConflict` that must not count, to `done`), `card_handoffs` (first
review `changes`, later `approve`) and `test_runs` (one failed, one passed). Assert the per-card row of `benchmarkCards`,
then the report. Also:

- filters: another project, out-of-range finish and other risk tier are each excluded;
- the default range is the last 90 days;
- the CSV lines match the report cells, including `too few to compare` and n;
- a member gets the same refusal on `/api/costs`, `/api/costs/benchmark` and `/api/costs/benchmark/export.csv`;
- the `events` row count is unchanged after GET and export.

Web (`apps/web/src/test/builder-benchmark.test.tsx`): with a mocked report, the table shows `62% (n=13)` style text, a
`tooFew` cell shows "too few to compare (n=4)" and no value, a test-failures `not_recorded` shows "not recorded", and
the export link `href` carries the filters.

E2E: none required by this design; the tester decides.
