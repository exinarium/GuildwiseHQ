# GWP-308: Builder benchmark, effort level as a second dimension

## Question

Add the effort level to the builder benchmark (GWP-307, "3a"), so the report reads builder model x effort x card size,
with a sample count in every group and a literal `effort not recorded` group for shifts that ran before effort was
recorded. Today the `shifts` table has no effort column, so the recording has to be built first.

Two parts:

1. **Recording**: store, on every shift started from now on, the effort that was actually sent to the runner in
   `shift.start`.
2. **Report**: split 3a's model x size cells by effort, keep the 3a totals per model x size intact.

## Findings

### Where the effort of a shift is decided

- `apps/server/src/runner-gateway/brief.ts`
  - `agentSpec(a)` copies `agents.effort` (nullable text, migration 0006) into `AgentRuntimeSpec.effort`.
  - `withCardModel(spec, override)` replaces model and effort with the card's `model_override`
    (`CardModelRaised`, migration 2330) when the runtime matches; `effort: o.effort ?? spec.effort`.
  - `buildShiftStart` (card shifts) sends `agent: withCardModel(await agentSpecFor(ctx, agent), await cardModelOverride(...))`.
- Other shift kinds resolve their own spec:
  - CEO: `ceo/pass.ts` builds `agent: { ...spec, model: m.model, effort: m.effort }` from the owner's purpose settings.
  - Questions: `runner-gateway/question-brief.ts` `questionAgentSpec` (wake settings, or `sonnet`/`medium` for routine ones).
  - BA tasks, release docs prep, DevOps: `agentSpecFor(ctx, agent)`.
- `shift.start` is sent from six places, all with `ctx.services.runners.send(ws, 'shift.start', payload, now)`:
  `dispatcher/dispatcher.ts` (`Dispatcher.sendShiftStart`, card shifts), `dispatcher/devops.ts`, `dispatcher/questions.ts`,
  `dispatcher/ba-tasks.ts`, `ceo/pass.ts`, `release/docs-prep-tasks.ts`.
- The runner passes the effort verbatim (`claude-code.ts`: `--effort <value>` only when set; `codex.ts`:
  `model_reasoning_effort` when it is on the ladder). When `agent.effort` is absent the runner sends no effort flag and
  the runtime's own default applies.

### The role minimum is not applied at shift start

`effortBelowRoleMinimum` / `MIN_EFFORT_BY_ROLE` (`packages/shared/src/roles/effort.ts`) are only used by
`hr/recommendations.ts` and `ceo/actions2.ts`: they stop an automatic actor from lowering `agents.effort` of a
reviewer below `high`. Nothing raises the effort between the agent row and `shift.start`. So "the effort after the role
minimum" is simply what is already on the agent row (or the card override); recording the value from the built
`shift.start` payload covers it by construction. No change to the minimum is needed or allowed.

### The shifts table is a projection

`shifts` rows are written by projectors only (`projections/shifts.ts` `CardClaimed` / `ShiftStarted`,
`projections/devops.ts`, `intake.ts`, `phases.ts`, `ceo.ts`, `release-docs-prep.ts`); a projection rebuild must
reproduce every column. The row exists before `shift.start` is sent (the claim / start event is appended in the
dispatch transaction first). Note: `shifts.model` is copied from `agents.model` at claim time, so a card raised with
`CardModelRaised` keeps the agent's model in `shifts.model` (see Risks).

### Effort vocabulary

`EFFORT_LADDER = ['low','medium','high','xhigh','max']` in `packages/shared/src/roles/effort.ts` (not exported today).
Built-in roles all have a `defaultModel.effort` from that ladder; `agents.effort` and the card override are free
`z.string()` / `max(20)` text. In practice every value is a ladder name.

### GWP-307 (3a) as it stands on its branch (in review, not merged)

Read from branch `guildwise/gwp-307-benchmark-builder-models-by-card-size-pa`:

- `apps/server/src/costs/benchmark.ts`: `BENCHMARK_CARDS_SQL` (one row per included **card**; CTE `builder` groups the
  card's builder shifts: `kind='card' AND stage='build' AND outcome IS DISTINCT FROM 'rejected'`,
  `array_agg(DISTINCT s.model) AS models`), `benchmarkModel` (one family or `mixed`), `benchmarkSize`,
  `cellOf(model, size, cs, c)`, `aggregateBenchmark`, `builderBenchmark`, `builderBenchmarkCsv`, `BENCHMARK_CSV_COLUMNS`.
- `packages/shared/src/api/benchmark.ts`: `BenchmarkCellSchema` (`model, size, cards, accepted, cancelled, tooFew,` five
  metrics each with `n`), `BuilderBenchmarkReportSchema` (`models, sizes, cells, includedCards, ...`), `BENCHMARK_MIXED`,
  `BENCHMARK_MIN_SAMPLE = 5`, `benchmarkMetricText`.
- `apps/web/src/pages/BuilderBenchmark.tsx`: table, rows = models, columns = sizes, `data-testid="benchmark-cell-<model>-<size>"`.
- Routes in `apps/server/src/routes/costs.ts`; help section `budgets-and-costs#builder-benchmark`.

The unit of 3a is a **card**, and every n is a number of cards. The card asks for "sample count (number of shifts)", so
the design adds a builder shift count next to 3a's card counts (both are shown).

## Options for recording

| Option | Exact "value sent"? | Survives a projection rebuild? | Covers all shift kinds? | Cost |
|---|---|---|---|---|
| A. Projector computes effort from `agents.effort` + `cards.model_override` | No (reads today's agent row; wrong on rebuild, ignores CEO/question specs) | No | No | Small |
| B. Add `effort` to the `ShiftStarted` event, recomputed in `applyShiftStarted` | Nearly (re-resolves later; per-kind rules duplicated) | Yes | Only with every kind's resolver duplicated | Medium |
| C. Runner echoes the effort in `shift.started` | Yes | Yes | Yes | Protocol + runner release; old runners send nothing |
| D. Plain `UPDATE shifts SET effort` at send time | Yes | **No** (lost on rebuild) | Yes | Small |
| **E. New event `ShiftEffortRecorded` appended right after `shift.start` is sent, through one shared send helper** | **Yes (taken from the payload that was sent)** | **Yes** | **Yes (all six send sites)** | Small-medium |

**Recommendation: E.** It is the only option that is exact by construction, event-sourced like every other shift column,
and does not touch the runner or the protocol.

## Design

### 1. Migration (additive)

`apps/server/migrations/<next free number>_shift_effort.sql` (today the highest is 3053; use the next free number at
build time, e.g. `3054_shift_effort.sql`):

```sql
-- The effort a shift was started with: the `agent.effort` of its shift.start (after the card's model override and the
-- kind's own model settings), projected from ShiftEffortRecorded. NULL: not recorded (every shift before this column, and
-- a shift started without an effort, which runs on the runtime's own default). No default, no backfill.
ALTER TABLE shifts ADD COLUMN IF NOT EXISTS effort text;
```

No `CHECK` constraint (a projection must never fail on an odd value), no default, no backfill, no index (the benchmark
joins by card).

### 2. Event (packages/shared)

`packages/shared/src/events/shift.ts`, in `shiftEvents`:

```ts
/** The effort a shift was started with: the `agent.effort` of the shift.start the server sent (absent there: no event). */
defineEvent('ShiftEffortRecorded', z.object({ shiftId: Id, effort: z.string().min(1).max(40) })),
```

Projector in `apps/server/src/projections/shifts.ts`:

```ts
ShiftEffortRecorded: async (tx, e) => {
  const p = (e.event as EventOf<'ShiftEffortRecorded'>).payload;
  await exec(tx, 'UPDATE shifts SET effort=$2 WHERE id=$1', [p.shiftId, p.effort]);
},
```

Do not touch the `CardClaimed` / `ShiftStarted` INSERTs or their `ON CONFLICT` clauses (the row already exists when the
event lands, and neither event knows the effort). Add the row to the events table in `docs/ARCHITECTURE.md`
(`ShiftEffortRecorded | {shiftId, effort} | shifts.effort`).

### 3. One send helper for `shift.start` (apps/server)

New `apps/server/src/runner-gateway/shift-start.ts`:

```ts
/**
 * Sends a shift.start and, when it went out, records the effort it carried (ShiftEffortRecorded) so the shift's row shows
 * the effort it really ran with. A failure to record is logged and never undoes or blocks the start.
 */
export async function sendShiftStartMessage(
  ctx: Ctx,
  workstationId: string,
  payload: ShiftStartPayload,          // Omit<ServerToRunnerOf<'shift.start'>, 'v'|'id'|'type'|'ts'>
  now: Date,
): Promise<boolean> {
  const sent = ctx.services.runners.send(workstationId, 'shift.start', payload, now);
  if (sent) await recordShiftEffort(ctx, payload.shiftId, payload.agent.effort);
  return sent;
}

export async function recordShiftEffort(ctx: Ctx, shiftId: string, effort: string | undefined): Promise<void> {
  if (!effort) return;                 // nothing sent: the runtime default, effort stays NULL
  try {
    const s = await one(ctx.pool, `SELECT s.org_id, c.project_id FROM shifts s LEFT JOIN cards c ON c.id = s.card_id
                                     WHERE s.id=$1`, [shiftId]);
    if (!s) return;
    await ctx.store.append([{
      streamId: streamId.shift(shiftId),
      event: { type: 'ShiftEffortRecorded', payload: { shiftId, effort } },
      actor: SYSTEM_ACTOR,
      scope: s.project_id ? projectScope(s.org_id, s.project_id) : orgScope(s.org_id),
    }]);
  } catch (err) {
    ctx.log.warn({ err, shiftId }, 'could not record the effort of a started shift');
  }
}
```

Replace the six direct `ctx.services.runners.send(..., 'shift.start', ...)` calls with `sendShiftStartMessage(...)`,
passing exactly the payload that is sent today (for the card path: the final `payload` in `Dispatcher.sendShiftStart`,
after `withCommitAs`, playbook grants and delegation). Keep each site's existing log/return behaviour (the dispatcher
still logs "runner offline: shift.start not sent" when it returns false). The helper must take the effort from the
payload object it sends, never re-resolve it.

Builder notes:
- Use the existing `SYSTEM_ACTOR` (`commands/common.ts`) and the scope helpers already used in `commands/shifts.ts`;
  check the exact import names there.
- Effort is stored verbatim (it is what the runner got). Grouping in the report lower-cases it.
- A shift sent twice (a re-dispatch) appends twice; the projector is last-write-wins with the same value.
- Chat turns do not send `shift.start` (they go through `chat/relay.ts`) and are not recorded; they are never in the
  builder benchmark. Say so in the help text's limits.

### 4. Shared effort vocabulary

In `packages/shared/src/roles/effort.ts` export the existing ladder, unchanged, for ordering in the report:

```ts
/** The effort levels from lowest to highest (the names agents, overrides and the runtimes use). */
export const EFFORT_LEVELS: readonly string[] = EFFORT_LADDER;
```

`MIN_EFFORT_BY_ROLE`, `effortRank` and `effortBelowRoleMinimum` stay as they are. Check that `effort.ts` is re-exported
from the shared index (it is used by the server today).

### 5. Shift DTO (optional field)

`packages/shared/src/api/shifts.ts` `ShiftDtoSchema`: `effort: z.string().nullable().optional()`;
`apps/server/src/queries/cards.ts` `toShiftDto`: `effort: s.effort ?? null` (`SHIFT_SELECT` already selects `s.*`).
No UI change needed outside the benchmark.

### 6. Report: model x effort x size (on top of GWP-307)

Server, `apps/server/src/costs/benchmark.ts`:

- `BENCHMARK_CARDS_SQL`, CTE `builder`, add three aggregates over the same builder shifts:
  ```sql
  count(*)::int AS builder_shifts,
  COALESCE(array_agg(DISTINCT lower(s.effort)) FILTER (WHERE s.effort IS NOT NULL), '{}') AS efforts,
  bool_or(s.effort IS NULL) AS effort_missing
  ```
  and select `b.builder_shifts, b.efforts, b.effort_missing`. The card filter is unchanged, so the included cards and
  the 3a cells are unchanged.
- `BenchmarkCardRow` gains `builder_shifts: number; efforts: string[]; effort_missing: boolean`.
- `benchmarkEffort(r)`, next to `benchmarkModel`:
  - any builder shift without a recorded effort -> `effort not recorded` (a card that straddles the deploy is not
    counted under a real level; legacy shifts are never merged into a level);
  - exactly one level -> that level;
  - more than one level -> `mixed` (`BENCHMARK_MIXED`, as for models).
- `cellOf` gains the shift count: every cell gets `shifts` = sum of `builder_shifts` of its cards.
- `aggregateBenchmark` keeps building today's model x size `cells` exactly as now, and additionally groups by
  `(model, effort, size)` into `effortCells` (same `cellOf`, plus `effort`), sorted by model order, then effort order
  (`EFFORT_LEVELS` order, then other values alphabetically, then `mixed`, then `effort not recorded`), then size.
  It also returns `efforts: string[]` (the effort values present, in that order).
- Every card lands in exactly one effort cell, so for each model x size: sum of `effortCells.cards` = `cells.cards` and
  sum of `effortCells.shifts` = `cells.shifts` (acceptance: totals equal 3a's).
- The `n < BENCHMARK_MIN_SAMPLE` rule applies per effort cell as in 3a (more cells will read `too few to compare`; that is
  expected and honest).

Shared, `packages/shared/src/api/benchmark.ts`:

```ts
export const BENCHMARK_EFFORT_NOT_RECORDED = 'effort not recorded';
// BenchmarkCellSchema: add  shifts: z.number().int()   (builder shifts behind the cell)
export const BenchmarkEffortCellSchema = BenchmarkCellSchema.extend({ effort: z.string() });
// BuilderBenchmarkReportSchema: add  efforts: z.array(z.string()),  effortCells: z.array(BenchmarkEffortCellSchema)
```

CSV (`builderBenchmarkCsv`): rows become the effort cells, with an `effort` column after `model` and a `shifts` column
after `cards`; the `TOTAL` line also carries the total builder shifts. (3a's model x size totals are reproducible by
summing; the page shows them.)

Web, `apps/web/src/pages/BuilderBenchmark.tsx`:

- Keep one row per model with 3a's cell (now also "N builder shifts"), labelled as the model total.
- Under each model, one sub-row per effort present for that model (`r.efforts` filtered), row header = the effort value,
  literally `effort not recorded` for the NULL group; cells from `r.effortCells`,
  `data-testid="benchmark-cell-<model>-<effort>-<size>"` (slugify spaces). Each cell shows "N cards, M builder shifts"
  plus the metrics with their n, reusing `Cell`.
- Help: in `apps/web/src/help/articles/budgets-and-costs.md#builder-benchmark` add an **Effort** paragraph (rows split
  by the effort each builder shift was started with; `effort not recorded` for shifts before the recording started and
  for shifts started without an effort; a card whose builder shifts used two levels is `mixed`; the shift count is shown
  beside the card count), mention `ShiftEffortRecorded` / `shifts.effort` under "Re-run it", and the page help
  (`page-help-content.ts`) if 3a added text there. Update `apps/server/src/assistant/pack/topics/budgets-and-costs.md`
  in step if 3a's line there describes the grouping.

## Acceptance criteria mapping

| Criterion | Design |
|---|---|
| Migration adds nullable effort, additive | Section 1: `ADD COLUMN IF NOT EXISTS effort text`, no default, no backfill, no constraint. |
| New shifts store the effort sent, incl. override / role minimum | Sections 2-3: `ShiftEffortRecorded` from the very payload sent; card override is already in it (`withCardModel`); the role minimum only guards `agents.effort`, which is what is sent. |
| Same level names as effort.ts | Values are the ones sent (ladder names in practice); report orders by the exported `EFFORT_LEVELS`; no new level names (`mixed` and `effort not recorded` are group labels, not levels). |
| Groups model x effort x size with sample count | Section 6: `effortCells` with `cards`, `shifts` and per-metric n. |
| NULL effort under `effort not recorded`, own count | `benchmarkEffort`; never dropped or merged. |
| Totals per model x size equal 3a | 3a's `cells` unchanged; every card in exactly one effort cell; test asserts the sums. |
| Defaults and role minimum unchanged | No change to role definitions, `MIN_EFFORT_BY_ROLE`, `effortBelowRoleMinimum` or any spec resolver. |

## Tests (for the builder; unit / server tests with the test database, no E2E)

1. **Migration**: in the existing migrate test style, a schema with shift rows -> after migrating, rows kept, `effort`
   NULL; re-running `migrate` applies nothing.
2. **Recording** (server test around `Dispatcher.sendShiftStart` with a fake `runners.send` that captures the payload):
   - agent with its role default (`medium`): stored `shifts.effort` == captured `payload.agent.effort`;
   - card with `CardModelRaised { effort: 'xhigh' }`: stored == captured == `xhigh`;
   - reviewer agent at the protected `high`: stored == captured == `high` (and `effortBelowRoleMinimum` untouched);
   - agent with `effort` NULL: no event, column NULL;
   - `send` returns false: no event.
   One test for a non-card site (e.g. the question or CEO path) asserting the event is appended through the helper.
   Projection rebuild (if the suite has a rebuild helper): the column is reproduced from the event.
3. **Aggregation** (pure, extend 3a's `builder-benchmark-aggregate.test.ts`): 2 models x 2 levels x 2 sizes plus NULL
   and straddling cards -> one effort cell per combination, right `cards`/`shifts`, an `effort not recorded` cell,
   a `mixed` cell, and per model x size sums equal the unsplit `cells`. `benchmarkEffort` unit cases.
4. **Query** (3a's `builder-benchmark.test.ts`): seeded shifts with and without effort return the new columns.
5. **Web** (3a's `apps/web/src/test/builder-benchmark.test.tsx`): effort sub-rows render, `effort not recorded` shows
   literally, shift counts shown.
6. Existing tests of `effort.ts`, `hr/recommendations.ts` and `ceo/actions2.ts` still pass unchanged.

Manual check after deploy (for the tester / owner): one builder shift shows under its real level; older shifts under
`effort not recorded`.

## Risks and limits

- **Model of an overridden card**: `shifts.model` is the agent's model (copied at claim), not the `CardModelRaised`
  model, while the recorded effort is the override's. For raised cards the model x effort pair is therefore the agent's
  model with the raised effort. This is pre-existing in 3a and changing `shifts.model` would change 3a's totals (out of
  scope). Mention it in the help limits; a follow-up could record the sent model the same way (same event, a
  `sent_model` column).
- **Shifts started without an effort** (a custom role without a default effort, or an agent whose effort was cleared)
  stay NULL and show under `effort not recorded`. They run on the runtime's default, which the server cannot know.
  Built-in roles all have an effort, so this is rare.
- One extra event per started shift (small; same stream as the shift).
- Sparser cells: splitting by effort makes more cells fall under the 5-card minimum. Intended.
- Merge order: the report part edits 3a's files. Build it after GWP-307 has merged (same builder group). The recording
  part (sections 1-5) is independent of 3a and can be built first.

## Assumptions about unlanded dependencies

1. GWP-307 merges with the structure seen on its branch: `costs/benchmark.ts` with `BENCHMARK_CARDS_SQL` (CTE `builder`
   over build-stage card shifts), `cellOf`, `aggregateBenchmark`, `builderBenchmarkCsv`; shared
   `api/benchmark.ts` with `BenchmarkCellSchema` / `BuilderBenchmarkReportSchema`; page `BuilderBenchmark.tsx`.
   If it is renamed or restructured in review, apply the same additions to the merged equivalents.
2. 3a's unit of sample is the card (n = cards), and its cell for a card is decided from all builder shifts of the card
   (`mixed` when several model families). The effort rule mirrors this. If 3a moves to a per-shift unit, effort becomes
   a plain per-shift group key instead and `mixed` / straddling rules fall away.
3. 3a keeps its `n < 5 -> too few to compare` rule; the effort cells reuse it unchanged.
