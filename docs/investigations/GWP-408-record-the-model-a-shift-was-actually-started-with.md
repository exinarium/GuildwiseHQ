# GWP-408: Record the model a shift was actually started with

## Question

GWP-308 records the effort each shift was started with (`ShiftEffortRecorded` -> `shifts.effort`), taken from the
`shift.start` payload the server sent. The model is not recorded. `shifts.model` is copied from `agents.model` when the
row is created, so a shift whose model was raised (card model override, CEO model settings, question wake settings)
shows the agent's default model in the shift view and in the builder benchmark.

Record the model that was actually sent in `shift.start` the same way the effort is recorded, and use it in the shift
view and the builder benchmark. Shifts recorded before this change keep today's attribution.

## Findings

### Where the model of a shift is decided (all already in the payload)

The final model is `payload.agent.model` of the `shift.start` payload, after every override has been applied:

| Send site | How `agent.model` is built |
|---|---|
| `dispatcher/dispatcher.ts` `Dispatcher.sendShiftStart` (card shifts) | `buildShiftStart` in `runner-gateway/brief.ts`: `withCardModel(await agentSpecFor(ctx, agent), await cardModelOverride(...))`. The override replaces the model when the runtime matches. |
| `ceo/pass.ts` (CEO wake / review / handover) | `buildCeoShiftStart`: `agent: { ...spec, model: m.model, effort: m.effort }`, with `m = modelFor(ceo, purpose)` from the owner's purpose settings. |
| `dispatcher/questions.ts` | `runner-gateway/question-brief.ts` `questionAgentSpec` (wake settings, or `sonnet` for routine questions). |
| `dispatcher/ba-tasks.ts`, `dispatcher/devops.ts`, `release/docs-prep-tasks.ts` | `agentSpecFor(ctx, agent)`. |

All six sites already call `sendShiftStartMessage` in `runner-gateway/shift-start.ts`, the GWP-308 helper. It records
the effort from the payload it sent, after a successful send. The model can be recorded at the same point and from the
same object. No resolver needs to be touched or duplicated, and nothing about how models are chosen changes.

There is no role minimum for models. Only the effort has a minimum (`MIN_EFFORT_BY_ROLE`), and it guards `agents.effort`,
not the start. "After the role minimum or raise" is therefore covered by reading the sent payload.

### Where the model is stored today

- `projections/shifts.ts` `CardClaimed`: `INSERT INTO shifts (..., model, ...)` with `agents.model`. Same for the rows
  created by `projections/devops.ts`, `ceo.ts`, `intake.ts`, `phases.ts`, `release-docs-prep.ts`.
- `ShiftStarted` (from `applyShiftStarted` in `commands/shifts.ts`) carries `model: s.model`, read back from the row. Its
  projector's `ON CONFLICT ... DO UPDATE` does not touch `model`.
- So `shifts.model` is always the agent's configured model at row creation. A raised card keeps the default there.

### Who reads `shifts.model`

- `costs/benchmark.ts` `BENCHMARK_CARDS_SQL`, CTE `builder`: `array_agg(DISTINCT s.model) AS models`. `benchmarkModel`
  maps these to model families. `aggregateBenchmark`, `builderBenchmark` and `builderBenchmarkCsv` all work on that
  `models` array.
- `queries/cards.ts` `toShiftDto`: `model: s.model`. This is the shift view (the API `ShiftDto`). The web does not
  render `shift.model` anywhere today (checked `apps/web/src`), so no web change is needed for the shift view.
- `costs/stamp.ts`: prices a shift by `usage.model` (reported by the runner at shift end), falling back to `shifts.model`.
  Out of scope (see Risks).
- `hr/metrics.ts` "team tuning" (`GROUP BY ... s.model`). Not named by the card. Out of scope (see follow-ups).

### What the runner reports at shift start (requirement 6)

`shift.started` (`ShiftStartedSchema` in `packages/shared/src/protocol/runner.ts`) has **no model field**. It carries
the session id, worktree, branch info, origin branches, sync-main result and worktree prep. `applyShiftStarted` puts
`model: s.model` (the row's value, i.e. the agent's default) into `ShiftStarted`. A runner cannot report a different
model at start today. The only runner-reported model is `usage.model` at shift **end** (`ShiftEnded` /
`ShiftUsageRecorded`). It is a concrete model id used for pricing.

## Options

| Option | Exact "model sent"? | Survives projection rebuild? | All six sites? | Legacy rows | Cost |
|---|---|---|---|---|---|
| A. Overwrite `shifts.model` with the sent model (new event, `UPDATE shifts SET model`) | Yes | Yes | Yes | Unchanged | Small, but it changes the meaning of an existing column that pricing (`stamp.ts`), HR metrics and `ShiftStarted` read. That widens the card's scope silently. |
| B. Add `model` to `ShiftEffortRecorded` | Yes | Yes | Yes | Unchanged | Changes an existing event payload. Its "nothing sent: no event" rule (effort absent) would then also drop the model. The existing effort tests assert the exact payload and would fail. |
| C. Runner echoes the model in `shift.started` | Yes | Yes | Yes | Old runners send nothing | Protocol change plus a runner release. Not needed: the server already knows the value. |
| **D. Sibling event `ShiftModelRecorded {shiftId, model}`, appended by the same helper after the same send, projected into a new nullable `shifts.start_model`** | **Yes (from the payload sent)** | **Yes** | **Yes** | **NULL, read with fallback to `shifts.model`** | **Small. Exact mirror of GWP-308.** |

**Recommendation: D.** It mirrors GWP-308 point for point: the recording point (`sendShiftStartMessage`, after a
successful send), the scoping (project scope, or org scope when the shift has no project), the storage (an event on the
shift stream, projected into a nullable `shifts` column) and the failure rule (log, never block the start). It leaves
`shifts.model` and every reader that is not in scope unchanged.

## Decision on requirement 6 (runner-reported model)

**The model sent in `shift.start` is authoritative. `applyShiftStarted` is not changed.**

- `shift.started` carries no model, so there is nothing to correct from. Adding one would be a protocol change and a
  runner release (option C) for a value the server already has exactly.
- `ShiftStarted.model` stays `s.model` as today. Its projector does not touch `start_model`, so the recorded value cannot
  be overwritten at start, on replay or on a re-sent `shift.started`.
- `usage.model` at shift end is not used to correct `start_model`. It is a concrete id (for example
  `claude-opus-4-5-...`) used for pricing, while `start_model` is what the server asked for (often an alias). They
  answer different questions, and the benchmark maps both to the same family anyway.
- Side effect: no edit to `commands/shifts.ts`, so no conflict with GWP-360, which also edits `applyShiftStarted`.

Should a later runner version report the model it really started, that would be a separate event (for example
`ShiftRuntimeModelReported`) and a separate column, never a rewrite of `start_model`.

## Design

### 1. Migration (additive)

`apps/server/migrations/3057_shift_start_model.sql`. Use the next free number at build time; today the highest is 3056.

```sql
-- The model a shift was started with: the agent.model of its shift.start (after the card's model override, the CEO's
-- purpose settings and the question wake settings), projected from ShiftModelRecorded. NULL: not recorded (every shift
-- before this column). shifts.model stays the agent's model at claim time. Readers that want the model a shift ran on use
-- COALESCE(start_model, model). No default, no backfill.
ALTER TABLE shifts ADD COLUMN IF NOT EXISTS start_model text;
```

No constraint, no default, no backfill, no index (same as `3054_shift_effort.sql`).

### 2. Event (packages/shared)

`packages/shared/src/events/shift.ts`, in `shiftEvents`, right after `ShiftEffortRecorded`:

```ts
/** The model a shift was started with: the `agent.model` of the shift.start the server sent (absent there: no event). */
defineEvent('ShiftModelRecorded', z.object({ shiftId: Id, model: z.string().min(1).max(200) })),
```

Projector in `apps/server/src/projections/shifts.ts`, next to `ShiftEffortRecorded`:

```ts
ShiftModelRecorded: async (tx, e) => {
  const p = (e.event as EventOf<'ShiftModelRecorded'>).payload;
  await exec(tx, 'UPDATE shifts SET start_model=$2 WHERE id=$1', [p.shiftId, p.model]);
},
```

Do not touch the `CardClaimed` / `ShiftStarted` INSERTs or their `ON CONFLICT` clauses. On replay the order is: row
created (claim or kind-specific start event), then `ShiftModelRecorded` sets `start_model`, then `ShiftStarted`, which
leaves `start_model` alone. The effort commit (9231afae0) registered its event only in `shiftEvents` and
`shiftProjectors` plus the ARCHITECTURE table, so nothing else needs registering.

`docs/ARCHITECTURE.md` events table, after the `ShiftEffortRecorded` row (line ~811):
`| \`ShiftModelRecorded\` | \`{shiftId, model}\` | shifts.start_model (the \`agent.model\` of the shift.start the server sent; appended by \`sendShiftStartMessage\`) |`

### 3. Recording in `runner-gateway/shift-start.ts`

```ts
/**
 * Sends a shift.start and, when it went out, records the effort and the model it carried (ShiftEffortRecorded,
 * ShiftModelRecorded) so the shift's row shows what it really ran with. A failure to record is logged and never undoes
 * or blocks the start.
 */
export async function sendShiftStartMessage(ctx, workstationId, payload, now): Promise<boolean> {
  const sent = ctx.services.runners.send(workstationId, 'shift.start', payload, now);
  if (sent) {
    await recordShiftEffort(ctx, payload.shiftId, payload.agent.effort);
    await recordShiftModel(ctx, payload.shiftId, payload.agent.model);
  }
  return sent;
}

/** Appends the model a shift was started with. */
export async function recordShiftModel(ctx: Ctx, shiftId: string, model: string | undefined): Promise<void> {
  if (!model) return;
  // same body as recordShiftEffort: look up org/project of the shift, append on streamId.shift(shiftId) with
  // SYSTEM_ACTOR and project or org scope; catch, warn 'could not record the model of a started shift'.
}
```

Builder notes:
- Factor the shared body (the scope lookup, append and catch-and-warn) into one private helper, for example
  `appendShiftFact(ctx, shiftId, event, what)`, used by both. Keep `recordShiftEffort`'s exported signature and
  behaviour exactly as they are: `builder-benchmark.test.ts` imports it, and `shift-start-effort.test.ts` asserts it.
- Two appends, effort first, then model. Do not merge them into one append. The existing tests assert
  `append` is called exactly once with the effort event as element 0 for payloads that have **no** `agent.model` (the
  test fixture `payload()` sets only `agentId`/`effort`). The `if (!model) return` guard keeps those tests green
  unchanged. Two independent appends also mean a failure of one never drops the other.
- The model is stored verbatim (alias or full id, as sent). The benchmark maps it to a family.
- Take the model from the payload object that is sent. Never re-resolve it.
- A re-sent `shift.start` (re-dispatch) appends again. The projector is last-write-wins.
- Chat turns do not go through `shift.start` and are not recorded (same as effort).

No change to any of the six call sites, to `brief.ts`, `ceo/pass.ts`, `question-brief.ts`, `ba-task-brief.ts`, or to
the `shift.start` message contract.

### 4. Shift view (`ShiftDto`)

- `packages/shared/src/api/shifts.ts` `ShiftDtoSchema`: add
  `/** The model the shift was started with; null: not recorded (older shifts, read model instead). */ startModel: z.string().nullable().optional()`.
- `apps/server/src/queries/cards.ts` `toShiftDto`:
  `model: s.start_model ?? s.model, startModel: s.start_model ?? null`.
  `model` is now the model the shift ran on, as far as it is known: the raised model when recorded, and today's value
  for older shifts. `startModel` lets a client tell recorded from fallback, like `effort`. `SHIFT_SELECT` already
  selects `s.*`.
- Before changing `model`, grep the server for consumers of `ShiftDto.model` / `toShiftDto(...).model` and check none of
  them depends on it being the agent's model. None was found in `apps/web/src`.

### 5. Builder benchmark (`costs/benchmark.ts`)

One-line change in `BENCHMARK_CARDS_SQL`, CTE `builder`:

```sql
array_agg(DISTINCT COALESCE(s.start_model, s.model)) AS models,
```

Everything downstream (`benchmarkModel`, `cellOf`, `aggregateBenchmark`, `builderBenchmark`, `builderBenchmarkCsv`,
the shared report types and `BuilderBenchmark.tsx`) already works on `models` and needs no change. The report shape
does not change, so `packages/shared/src/api/benchmark.ts` and the web page are untouched.

Effects:
- A raised builder shift is grouped under the raised model's family, in the cells, the effort cells and the CSV.
- Legacy shifts (`start_model` NULL) use `shifts.model`, exactly as today. No error, no dropped rows.
- A card whose builder shifts straddle a raise (default model first, raised later) becomes `mixed` when the families
  differ. That is the existing 3a rule, applied to correct data.
- Update the `BenchmarkCardRow.models` comment: "model of each builder shift: the recorded start model, or the
  claim-time model for older shifts".

### 6. Help text (keep in step, as the file header asks)

`apps/web/src/help/articles/budgets-and-costs.md#builder-benchmark`:
- **Rows and columns**: "A row is the builder model family the card's builder shifts were started with (`shifts.start_model`,
  recorded by `ShiftModelRecorded`; for shifts before that was recorded, the agent's model when the shift was claimed)..."
- **Re-run it**: "the model of each shift is `COALESCE(shifts.start_model, shifts.model)`".
- **Limits**: replace "The model is the agent's model when the shift was claimed; a card whose model was raised keeps the
  agent's model in the report while its effort is the raised one." with "Shifts started before the model was recorded
  show the agent's model when the shift was claimed, so a raised card from that time is under the agent's model."
- Check `apps/server/src/assistant/pack/topics/budgets-and-costs.md` (line 8): it does not describe the grouping source
  today, so it probably needs no edit. Update it in step if it does.

No E2E spec change is needed. The page's testids and shape do not change.

## Acceptance criteria mapping

| Criterion | Design |
|---|---|
| Dispatcher shift without override records the model sent | §3: `sendShiftStartMessage` appends `ShiftModelRecorded` with `payload.agent.model`; §2 projects it into `start_model`. |
| Raised card records the raised model | Card shifts send `withCardModel(...)`. The recorded value is that payload's model, so it is the raised one. |
| ceoPass, baTaskPass, devopsPass, questionPass, releasePrepTaskPass record their model | All five already send through `sendShiftStartMessage` (verified); same recording, no site changes. |
| Effort recording unchanged; existing effort and benchmark tests pass | `recordShiftEffort` unchanged and still first. Model recording skips when `agent.model` is absent (test fixtures have none). The benchmark SQL only changes the `models` expression; existing fixtures have NULL `start_model` and fall back. |
| Benchmark page and CSV put a raised shift under the raised model | §5 `COALESCE(s.start_model, s.model)`; the page and CSV read the same aggregate. |
| Legacy shifts keep previous attribution, no error | NULL `start_model` falls back to `shifts.model` (§4, §5). |
| Additive schema change, migrates cleanly | §1: `ADD COLUMN IF NOT EXISTS start_model text`, nullable, no default or backfill. |
| Requirement 6 decision written down | "Decision on requirement 6": the sent model is authoritative; `applyShiftStarted` unchanged. |

## Tests (unit / server tests with the test database; no E2E)

1. **`apps/server/test/shift-start-effort.test.ts`: leave every existing case unchanged.** Add a sibling
   `apps/server/test/shift-start-model.test.ts` with the same fake ctx:
   - payload with `agent.model: 'sonnet', effort: 'medium'`: two appends, effort event then
     `{ type: 'ShiftModelRecorded', payload: { shiftId, model: 'sonnet' } }`, project scope;
   - payload with a raised model (`agent.model: 'opus'`), as `withCardModel` produces it: `opus` is recorded, the
     sent payload object is the one captured by `send`;
   - runner offline (`send` returns false): no append;
   - payload with a model and no effort: only the model event;
   - org scope for a shift without a project (`recordShiftModel` directly);
   - append fails: start still returns true, a warning is logged.
2. **Card override end to end** (server test with the world helper, around `Dispatcher.sendShiftStart` or
   `buildShiftStart` + `sendShiftStartMessage` with a capturing `runners.send`): an agent with default model X and a
   card with `CardModelRaised` to Y (same runtime). Assert the captured `payload.agent.model === Y`, and after
   projection `shifts.start_model === Y` and `shifts.model === X` (unchanged). The same agent on a card without
   override: `start_model === X`.
3. **One non-dispatcher path**: CEO (`buildCeoShiftStart` output sent through `sendShiftStartMessage`) or a BA task.
   Assert `start_model` equals the purpose model (`modelFor`) / the sent spec model.
4. **`apps/server/test/builder-benchmark.test.ts`**: extend the `shift()` helper with an optional `startModel`
   (default NULL, so existing cases are unchanged). New cases:
   - a card whose builder shift has `model='claude-sonnet-4-5'`, `start_model='claude-opus-4-5'`: `benchmarkCards`
     returns `models = ['claude-opus-4-5']`, and `builderBenchmark` / the CSV put the card under the Opus family, not
     Sonnet;
   - a legacy card (NULL `start_model`): grouped by `shifts.model` as before, no error.
5. **Migration**: in the existing `migrate.test.ts` style, existing shift rows read back with `start_model` NULL, and
   re-running migrate applies nothing. If the suite has a projection-rebuild helper, assert `start_model` is reproduced
   from `ShiftModelRecorded`.
6. **`toShiftDto`**: a row with `start_model` returns it as `model` and `startModel`; a row without returns
   `model = shifts.model`, `startModel = null`.
7. **Web**: `apps/web/src/test/builder-benchmark.test.tsx` passes unchanged (the report shape is unchanged). No new web
   case is needed.

Manual check (tester or owner, on development): raise a card's model, let a builder shift start, check the card's
shift (API) shows the raised model, and once the card finishes, the Builder Benchmark page and CSV list it under the
raised model's family.

## Risks and limits

- **Pricing is not changed.** `costs/stamp.ts` prices by the runner's `usage.model` first, which reflects the real
  model, and falls back to `shifts.model` only when the runner sent none. Switching that fallback to `start_model`
  would change recorded costs. Out of scope ("only records and reports"). Possible follow-up.
- **HR metrics** (`hr/metrics.ts` team tuning, `GROUP BY s.model`) still attribute raised shifts to the agent's model.
  Not named by the card. Follow-up: the same `COALESCE(s.start_model, s.model)`.
- **`ShiftStarted.model`** stays the agent's model (from the row). Nothing in scope reads it for attribution.
- One more event per started shift (small; same stream).
- Cards that straddle the deploy may move from a single family into `mixed` when an earlier shift fell back to the
  default and a later one recorded the raised model. That is correct, and the help text says older shifts use the
  claim-time model.

## Follow-ups (for the BA, outside this card)

1. HR metrics team tuning: group by `COALESCE(s.start_model, s.model)` so raised shifts show under their real model.
2. Cost stamping fallback: consider `start_model` before `shifts.model` when the runner reports no `usage.model`.
