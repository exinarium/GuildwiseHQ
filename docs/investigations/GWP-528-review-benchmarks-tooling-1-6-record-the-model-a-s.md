# GWP-528: Record the model a shift was actually started with (review benchmarks tooling 1/6)

## Question

The card asks that a shift's stored model is the model the shift was really started with, not the requested or
default one (fallback, card model override, local endpoint mapping). It also asks that the difference between requested
and started stays visible, that every reader of `shifts.model` shows the started model, and that old rows are not
rewritten. The design to follow is GWP-408 (`docs/investigations/GWP-408-record-the-model-a-shift-was-actually-started-with.md`).

The planning note says parts of this are already in the repository. So the first question is what development already
has, and what this card still needs.

## Findings

### 1. GWP-408 is built and merged on development

Commits `9674d2785` (record the start model, shift view, builder benchmark), `5e4e71b2f` (test typing) and `8d44ceb4d`
(E2E check) are in this branch's base. Development already has:

| Piece | Where | State |
|---|---|---|
| `ShiftModelRecorded {shiftId, model}` event | `packages/shared/src/events/shift.ts` | done |
| `shifts.start_model` (nullable, no default, no backfill) | `apps/server/migrations/3057_shift_start_model.sql` | done |
| Projector `UPDATE shifts SET start_model` | `apps/server/src/projections/shifts.ts:41` | done |
| Recording after a successful send, effort first, then model | `apps/server/src/runner-gateway/shift-start.ts` (`sendShiftStartMessage`, `recordShiftModel`, `appendShiftRecord`) | done |
| Shift view: `model: s.start_model ?? s.model`, `startModel: s.start_model ?? null` | `apps/server/src/queries/cards.ts:230-233`, `ShiftDtoSchema.startModel` | done |
| Builder benchmark: `COALESCE(s.start_model, s.model)` | `apps/server/src/costs/benchmark.ts:42` | done |
| Endpoint cap counts the start model | `apps/server/src/dispatcher/endpoint-load.ts:80` | done |
| Tests | `apps/server/test/shift-start-model.test.ts` (4 cases on the helper), `builder-benchmark.test.ts`, `e2e/tests/shift-start-model.spec.ts` | partly (see 4) |

All six send sites (`Dispatcher.sendShiftStart`, `ceoPass`, `baTaskPass`, `devopsPass`, `questionPass`, the release
docs-prep pass) go through `sendShiftStartMessage`, so every shift kind records its start model.

### 2. The recorded value is the model the runtime is launched with

The card's three "requested != started" cases are all decided on the server, before the send, and all end up in
`payload.agent.model`, which is what `start_model` records:

- **Card model override**: `agentSpecFor(ctx, agent, { explicit: cardOverride })` -> `routeSpec` -> `resolveRoute`
  (`packages/shared/src/models/workstation-override.ts`), source `card`. (`withCardModel` / `shiftModelFor` in
  `brief.ts` / `local-endpoints.ts` apply the same rule.)
- **Local endpoint / backend mapping**: the workstation switch "run every agent on this backend and model" (GWP-462).
  `resolveRoute` returns `runtime: 'claude-code', model: overrideModelId(ws)`, for example `gateway:qwen3-coder` (a
  local gateway), source `workstation`.
- **Fallback**: with the switch on, a card choice the workstation cannot run (`reachable` false, for example Opus on a
  workstation without a Claude sign-in) falls back to the switch's model.

The runner never picks a different model. Each adapter passes `agent.model` straight to the runtime:
- Claude Code: `--model input.agent.model` (`apps/runner/src/adapters/claude-code.ts:519`). For a backend model it
  only splits off the backend prefix (`backendOfModel`, `claude-backend.ts:21`): `gateway:qwen3-coder` launches as
  `qwen3-coder` on the gateway. That is the same model in another notation.
- Codex, Gemini and opencode: `--model=${model}`.
- Direct-model: `splitDirectModel(o.agentModel)` and the factory, using the value as sent (`direct-model.ts:410-428`).

There is no `--fallback-model` and no runner-side model swap anywhere in `apps/runner/src`.

The only thing that is "more resolved" than the sent value is the concrete id a CLI expands an alias to (`opus` ->
`claude-opus-5-5`). The runner already reports it at shift end as `usage.model` (the Claude `system/init` line and the
`result.modelUsage` map, `claude-stream-parser.ts:180, 262`), and the server stores it per shift in
`shift_costs.model` (`projections/costs.ts:28`). So "which concrete model ran" is already recorded. Adding a runner
echo at start (GWP-408 option C: a protocol field and a runner release) would give the same value earlier. GWP-408
decided against it and nothing in this card's acceptance criteria needs it. **This design keeps that decision:
`start_model` (the sent model) is the started model. No protocol change, no runner change.**

### 3. Readers of `shifts.model`: what is still left

Full scan of `apps/server/src` for `s.model` / `shifts.model`:

| Reader | Today | Needed by the card? | Action |
|---|---|---|---|
| `queries/cards.ts` `toShiftDto` (shift view) | started model | yes | **add `requestedModel`** (requirement 2, see 5) |
| `costs/benchmark.ts` builder benchmark | `COALESCE(start_model, model)` | yes | none |
| `dispatcher/endpoint-load.ts` | `COALESCE(start_model, model)` | n/a | none |
| `hr/metrics.ts` team tuning (`byRole`, `GROUP BY s.model`) | **agent's model at claim** | yes: listed as a reader in GWP-408, and its DTO says "the model the shifts ran on (recorded per shift)" | **switch to `COALESCE(s.start_model, s.model)`** |
| `projections/costs.ts` `ShiftEnded` price fallback (`p.usage.model ?? s.model`) | **agent's model at claim** when the runner sent no `usage.model` | yes: listed as a reader in GWP-408 (`costs/stamp.ts` there, now `projections/costs.ts`) | **`p.usage.model ?? s.start_model ?? s.model`** |
| `commands/shifts.ts:1374` `ShiftStarted.model` | agent's model (event payload) | no: GWP-408 decision, nothing reads it for attribution; changing it would be an event payload change | none |
| `provider-keys/live-usage.ts:193-201` (running shift, key cap) | agent's model | no: not a "show" reader, and it picks a key (`choiceKeyUse`) together with `shifts.runtime`, which the switch also changes. Swapping the model alone would mismatch runtime and model. | none (follow-up 1) |
| `hr/recommendations.ts` `computeRecommendations` | reads **`agents.model`** and `agent_card_stats`, never `shifts.model` | the card says it reads `shifts.model`; **it does not**. Its advice is about the agent's configured model (`change_model` action), which is correct as it is. | none |
| `shiftModel` in `packages/shared/src/hr/index.ts` | a model-ladder step (haiku/sonnet/opus up or down), not a shift reader | no | none |

The runner's review benchmark (`apps/runner/src/review/benchmark`) does not read `shifts.model`: it starts the adapter
itself with the `--model` it was given and already stores each sample's `usage` (with the concrete `usage.model`) in
`result.json`. Not in this card (follow-up 2). The sibling cards GWP-529..533 edit that folder.

### 4. Test gaps against the card

`shift-start-model.test.ts` covers the helper with hand-made payloads (sent model, no effort, offline, org scope,
failing append). Not covered by any **unit/server** test today (only by the E2E spec):
- requested != started end to end: an agent with model X whose start sends Y (card override, workstation switch,
  switch fallback), then `shifts.start_model = Y` and `shifts.model = X`;
- requested = started end to end: `start_model = model = X`;
- `toShiftDto` with and without `start_model`;
- team tuning and cost fallback with a recorded start model.

## Options for what is left

| Option | What | Verdict |
|---|---|---|
| A. Close the gaps on the server only: `requestedModel` in `ShiftDto`, the two remaining listed readers (team tuning, cost fallback), unit tests for every AC case | small, additive, no migration, no protocol change | **recommended** |
| B. A plus a runner echo of the runtime's model in `shift.session` (new optional field, `ShiftSessionRecorded.model`, new `shifts.runtime_model` column) | the concrete id is already stored at shift end (`shift_costs.model`). It needs a runner release, a migration and a protocol field. Readers could not use it anyway: it has no backend prefix (`qwen3-coder`, not `gateway:qwen3-coder`), and `accountScopeOf` / endpoint matching depend on the prefix. | rejected (GWP-408 already decided this) |
| C. Overwrite `shifts.model` with the started model | rewrites the meaning of a column that `ShiftStarted`, live usage and the key cap read, and loses the requested model that requirement 2 wants visible | rejected |

## Design (option A)

No migration, no new event, no protocol or runner change, no change to which model a shift is started with.

### 1. Shift view: requested next to started (requirement 2)

`packages/shared/src/api/shifts.ts`, `ShiftDtoSchema`, after `startModel`:

```ts
/**
 * The agent's own model when the shift was claimed (`shifts.model`): what was asked for before a card override, the
 * workstation switch or its fallback. Differs from `model` when the shift was started on another model. Absent: an
 * older server.
 */
requestedModel: z.string().optional(),
```

Optional, so the web app, its mocks (`apps/web/src/mocks`) and older servers are unaffected (constraint: shared types
backward compatible).

`apps/server/src/queries/cards.ts` `toShiftDto`: add `requestedModel: s.model,` next to `startModel`. `model` and
`startModel` stay as they are. Result:

| Row | `model` | `startModel` | `requestedModel` |
|---|---|---|---|
| started = requested (X, X) | X | X | X |
| started != requested (start Y, agent X) | Y | Y | X |
| older row (start NULL, agent X) | X | null | X |

A client sees the difference as `startModel != null && startModel !== requestedModel`. No web change: the web does not
render the shift model today (`ShiftLog`, `ShiftStop` and `team/activity` pick other fields).

### 2. Team tuning (`apps/server/src/hr/metrics.ts`, `byRole` query, lines 124-136)

Replace `s.model` by `COALESCE(s.start_model, s.model)` in the SELECT, the GROUP BY and the ORDER BY. Alias it
`AS model` so the mapping at line 225 (`model: b.model ?? 'unknown'`) is unchanged:

```sql
SELECT a.role_key, a.seniority, COALESCE(s.start_model, s.model) AS model, count(*)::int AS shifts, ...
 GROUP BY a.role_key, a.seniority, COALESCE(s.start_model, s.model)
 ORDER BY COALESCE(sum(s.duration_ms), 0) DESC, a.role_key, a.seniority, 3
```

(Postgres: a GROUP BY on the expression is required. `ORDER BY 3` or the repeated expression both work. Pick one and
keep the style of the `builderRework` query just below, which orders by position.) Update the comment above it: "the
model the shift was started with (recorded since GWP-408; older shifts: the agent's model when claimed)". The DTO
comment in `packages/shared/src/api/metrics.ts:58` then becomes true and only needs "started with" wording.

Do not touch `builderRework` (it groups by `a.model`, the agent's current model, over `agent_card_stats`, which has no
shift id). That is a different question ("which configured model reworks less").

### 3. Cost fallback (`apps/server/src/projections/costs.ts`, `ShiftEnded`)

Add `s.start_model` to the SELECT and change line 28 to:

```ts
const model = p.usage.model ?? s.start_model ?? s.model;
```

`usage.model` (what the runtime reported) still wins. The change only affects a shift whose runner sent no model (for
example a crash before the first message): it is then priced and labelled by the model it was started with instead of
the agent's default. `ShiftUsageRecorded` reads `shift_costs.model` and needs no change. Order on replay is safe:
`ShiftModelRecorded` is appended at start, so it comes before `ShiftEnded` in the same stream and `start_model` is set
when `ShiftEnded` is projected.

### 4. Nothing else changes

- `shift-start.ts`, `brief.ts`, `withCardModel`, `shiftModelFor`, `resolveRoute`, the six send sites: unchanged.
  (Before touching them, the builder should note they are already correct. The tests in section "Tests" prove it.)
- `ShiftStarted.model`, `live-usage.ts`, `endpoint-load.ts`, `recommendations.ts`, `shiftModel` (ladder): unchanged.
- No backfill, no UPDATE of old rows, no migration (AC4). Older rows keep `start_model = NULL`. Every reader above
  falls back to `shifts.model` for them, which is exactly today's value.

### 5. Docs

- `docs/ARCHITECTURE.md`: if the shift view or team tuning fields are described there, add `requestedModel` and the
  team tuning source. (The `ShiftModelRecorded` row already exists from GWP-408.)
- `apps/web/src/help/articles` (metrics/team tuning article, if it says where the model column comes from): "the model
  the shift was started with; for shifts before December 2026, the agent's model". Keep `apps/server/src/assistant/pack/topics`
  in step if it has the same sentence.

## Tests (server unit/DB tests only; no E2E change)

Name the file `apps/server/test/shift-start-model-readers.test.ts` (or extend the files named). Use the world and
`FakeRunner` helpers (`apps/server/test/helpers/shifts.ts`: `shiftHelpers(w)`, `r.waitFor('shift.start', ...)`) as in
`devops-workstation-switch.test.ts`, which already sets `workstations.model_override` and checks the sent model.

| # | Case | Assert |
|---|---|---|
| T1 (AC2) | requested = started: builder agent with model `sonnet`, card without override, dispatch | captured `shift.start` `agent.model === 'sonnet'`; after projection `shifts.model = 'sonnet'`, `shifts.start_model = 'sonnet'`; `toShiftDto` gives `model = startModel = requestedModel = 'sonnet'` |
| T2 (AC1, card override) | same agent, card with `model_override {model:'opus'}` (via the `CardModelRaised` command, or the column as other tests do) | sent `opus`; `start_model = 'opus'`, `model = 'sonnet'` unchanged; DTO `model = startModel = 'opus'`, `requestedModel = 'sonnet'` |
| T3 (AC1, local endpoint / backend mapping) | workstation switch on (`model_override = {backend:'gateway', model:'qwen3-coder'}`, runtimes report the backend, as in `devops-workstation-switch.test.ts:68-82`) | sent `gateway:qwen3-coder`; `start_model = 'gateway:qwen3-coder'`, `model` = the agent's own |
| T4 (AC1, fallback) | switch on, card raised to `opus`, workstation has no Claude sign-in, so the card route is unreachable | sent model is the switch's (`gateway:qwen3-coder`), and that is what `start_model` holds (not `opus`, not the agent's) |
| T5 (AC3, shift view) | `toShiftDto` on plain rows: (a) `start_model` set and different, (b) equal, (c) NULL | (a) `model = startModel = start`, `requestedModel = model`; (c) `model = requestedModel = model`, `startModel = null`. Also run the rows through `ShiftDtoSchema.parse` to prove the schema accepts them |
| T6 (AC3, team tuning) | extend `metrics.test.ts` "team tuning" (line 136): one ended builder shift with `model='sonnet', start_model='opus'`, one legacy shift with `start_model` NULL | `team.byRole` has an `opus` row for the first and a `sonnet` row for the legacy one; the existing assertions still pass |
| T7 (AC3, cost fallback) | `ShiftEnded` with a usage that has **no** `model`, for a shift with `start_model='opus'`, `model='sonnet'`; a second with usage `model` set; a third legacy row | `shift_costs.model = 'opus'` and priced as Opus; `usage.model` still wins; legacy row priced by `shifts.model` as today. Put it in `costs.test.ts` style |
| T8 (AC4) | a shift row inserted with `start_model` NULL before the test, then a projection pass / dispatch of another shift | that row still has `start_model IS NULL` and `model` unchanged (nothing backfills). If the suite has the rebuild helper (`rebuild.test.ts`), assert `start_model` is reproduced from `ShiftModelRecorded` after a rebuild and NULL rows stay NULL |
| T9 (AC5) | existing `shift-start-model.test.ts`, `shift-start-effort.test.ts`, `builder-benchmark.test.ts`, `metrics.test.ts`, `costs.test.ts`, `workstation-model-route.test.ts` | pass unchanged |

Mutation check the builder should run once and report: revert the `toShiftDto` `requestedModel` line and T2/T5 fail;
revert the metrics COALESCE and T6 fails; revert the cost fallback and T7 fails.

Run before handoff: `pnpm --filter @aom/shared test`, the server unit/DB suite for the files above, and the typecheck
(`pnpm -r typecheck` or the repo's script). `packages/shared` behaviour of `shiftModel` / `shiftModelFor` does not
change, so no new shared test is required beyond the schema parse in T5.

The E2E spec `e2e/tests/shift-start-model.spec.ts` keeps passing: it checks `model` and `startModel`, which do not
change. No `aom e2e-change` is needed. The tester may add a `requestedModel` assertion as new work.

## Acceptance criteria mapping

| Criterion | Design | Test |
|---|---|---|
| A shift started with a model other than the requested one (fallback, card override, local endpoint mapping) is stored with the started model | Already true since GWP-408: `start_model` = `payload.agent.model` after `resolveRoute` (card, switch, switch fallback). The runner launches that value (finding 2). | T2, T3, T4 |
| A shift started with the requested model is stored with it, unchanged | `start_model = model`; `shifts.model` untouched | T1 |
| ShiftDto and every other reader listed in GWP-408 show the started model | ShiftDto (done, plus `requestedModel`), builder benchmark (done), team tuning (design 2), cost fallback (design 3). Recommendations do not read `shifts.model` (finding 3). | T5, T6, T7, existing benchmark tests |
| Existing shift records are not rewritten | No migration, no backfill, NULL falls back to `shifts.model` | T8 |
| A unit test for each case, existing shift-start tests pass | T1-T8 plus T9 | T9 |
| Requirement 2: requested and started both visible | `shifts.model` (requested) and `shifts.start_model` (started) are both stored; the DTO exposes both (`requestedModel`, `startModel`) | T2, T5 |

## Where this design differs from the card text (for the BA / owner at the Design gate)

1. **"Possibly apps/runner where the runtime reports the model it launched"**: not done. The runner launches exactly
   the sent model (finding 2), and the concrete id behind an alias is already stored per shift as `shift_costs.model`
   from `usage.model`. GWP-408 decided this (runner echo rejected) and this card follows that design.
2. **"Recommendations read shifts.model"**: they do not. `computeRecommendations` works on `agents.model` and its advice
   is about the agent's configured model. No change.
3. **"Local endpoint mapping" / `shiftModelFor` in `local-endpoints.ts`**: `shiftModelFor` is the card-override rule,
   not an endpoint mapping. The local/backend mapping is the GWP-462 workstation switch (`resolveRoute`). Both are
   covered.

## Risks

- **Cost re-pricing on a rebuild**: shifts recorded between the GWP-408 deploy and this change that ended **without**
  a runner `usage.model` would be re-priced by their start model if the projections are rebuilt. That is the corrected
  value and affects only shifts with no reported model (rare: Claude, Codex and direct-model all report one).
- **Team tuning rows move**: after deploy, raised shifts show under the raised model in team tuning, so a model's row
  can grow or shrink compared to before. That is the intent. Older shifts stay where they were.
- **Conflict risk**: low. The files touched (`queries/cards.ts`, `hr/metrics.ts`, `projections/costs.ts`,
  `api/shifts.ts`) are not in GWP-529..533 (runner review and maintenance only).

## Follow-ups (outside this card)

1. Live usage (`provider-keys/live-usage.ts`): a running shift's key cap uses `shifts.runtime` and `shifts.model`, both
   the agent's own, while the shift may run on the switch's runtime and model. Needs a start runtime as well as the
   start model. Separate card if it matters.
2. Review benchmark report: each sample already stores `usage.model` (the concrete id); the summary could list the
   distinct concrete models per requested model so an alias change (`opus` -> a new version) is visible between runs.
   Fits GWP-529's area (report/summarise), not this card.
