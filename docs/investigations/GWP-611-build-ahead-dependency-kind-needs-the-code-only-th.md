# GWP-611 Build ahead: dependency kind ('needs the code' / 'only the order') and early build for 'only the order'

Design report. First written on `development` at 65b547feb, before GWP-603 landed. Revised on `development` at
d14b53408, after GWP-603 landed: section 8 lists what was checked and what changed (sections 4.2, 4.3, 4.4, 4.6, 4.9
and 5 carry the changes, marked "Revised").

## 1. Question

Today a card waits at every stage except planning and design until each card it depends on has landed. This card
adds a kind to every dependency:

- `code`, shown as "needs the code". The dependent card needs the other card's code. Behaviour stays as today.
- `order`, shown as "only the order". The dependent card only has to land after the other card. It is planned,
  designed, built, reviewed and tested at once. It is held before the merge check (Finalize) until the other card
  has landed. It then gets the other card's code and its checks run again before it merges.

The kind must be safe by default. A row with no kind, an event with no kind, and a caller that does not know about
kinds all mean `code`.

## 2. Findings: how ordering works today

| Concern | Where | What it does today |
|---|---|---|
| Storage | `apps/server/migrations/0007_cards.sql` `card_dependencies(card_id, depends_on_card_id)` with PK and a no-self check; GWP-603's `3070_card_dependency_provenance.sql` adds `added_by_kind`, `added_by_id`, `added_at` | No kind column. |
| Events | `packages/shared/src/events/card.ts`: `CardCreated.dependencies: Id[]` and `CardChangesSchema.dependencies: Id[]` (`.partial()`) | Every change sends the whole set. |
| Projection | `apps/server/src/projections/cards.ts`: `insertOrder()` (INSERT ... ON CONFLICT DO NOTHING, with provenance); `CardUpdated` with `changes.dependencies` deletes the rows not in the set and inserts the new ones | A diff (GWP-603): an order that stays keeps its row. |
| Order rules and writer | `apps/server/src/commands/card-order.ts` (GWP-603): `assertOrder` (same project, no self, open card, cycle), `orderNotes` (thread notes), `changeCardOrderIn` (one `CardUpdated{dependencies: next}` plus notes; nothing when the set does not change), `currentPrerequisites`, `lockCard` | Used by `cardDependRpc`, Ada's `depend-add/change/remove` (`ceo/actions13.ts`), Ada's `draft-cards` (`ceo/actions3.ts`) and the undo `depend-restore` (`ceo/undo-commands.ts`). The owner's create and PATCH (`commands/cards.ts`) use `assertOrder` and `orderNotes` but append their own events. `spec-card.ts` and `intake.ts` do not use it. |
| "Landed" | `apps/server/src/dispatcher/dependencies.ts` `landedSql` = done, cancelled or `merged_into_working_at`; `dependencyStates()` (with `addedBy`, `addedAt`) | Shared by every reader. |
| Stage gate | `apps/server/src/dispatcher/candidates.ts` L243-263, a `NOT EXISTS` on unlanded deps | Applies at every stage except `planning`. The architect's `investigate` may run read-only without a card branch. A design held for review (`design_review.state='waiting'`) waits for all deps (L267-270). |
| TS mirror of the gate | `dependencies.ts orderHoldsStage(c, claimRole)` (GWP-603) | Used by `queries/workability.ts` to report a held card as `blocked` with `waitsFor`. |
| Read-only design | `dispatcher/claim.ts` L247 | Gives a read-only checkout when any dep is unlanded. |
| Held design | `commands/shifts.ts` ~L779-802 | A design made with unlanded deps must record assumptions, and the card is held (`DesignHeld`). `projections/cards.ts releaseHeldDesigns` (L259) releases it once all deps have landed. Release runs after `RELEASES_HELD_DESIGNS`, which covers every card event, `CardFinalized`, `CardMergeVerified` and `ClaimReleased`. |
| Recording a dep (agents) | `commands/card-facts.ts cardDependRpc` (L163, `card.depend` RPC); runner `apps/runner/src/aom/aom-cli.ts` L2159 `aom block --on dependency <card-ref> [--card <REF>]` | Add only. `DEPEND_ROLES = {architect, planner, ba}`. Same project, cycle check (through `changeCardOrderIn`), thread note. |
| BA spec split | `commands/spec-card.ts` L523-600; `packages/shared/src/intake/spec-card.ts` `dependsOn: number[]` (L82) | Roots inherit the parent's deps. Cards that waited on the parent are rewired to the leaves. |
| Owner API | `commands/cards.ts` create (~L319-373) and patch (~L578-610); shared `CreateCardRequest.dependencies: uuid[]` | |
| Read DTO | `queries/cards.ts` L143 `CardDto.dependencies[] {cardId, ref, title, status, stage, landed, addedBy, addedAt}`; L673-685 `heldRefs` for held designs | |
| Agent facts | `card-facts.ts` L63-135: `dependencies[].merged`, `waitingFor` "only the design may run" | |
| Brief | `runner-gateway/brief.ts` L446 dep list; ~L1009 "design before the dependencies have landed" | |
| Web | `apps/web/src/components/DependenciesPanel.tsx` `dependencyLine()` with a Landed/Waiting badge and GWP-603's `setByText()` span on the same line | |
| Merge path | `commands/finalize.ts`: `requestFinalize` (manager button), `ba-finalize.ts` (BA `aom finalize`), `resolveRequirementGapIn` ("Finish anyway") and `resolveLargeMergeIn` (desk approval) | All four reach **`queueExecute`** (L238), which enqueues `finalize.execute` for the runner. It is the single choke point before anything lands. |
| Runner landing | `apps/runner/src/git/completion.ts executeCompletion` | Checks `expectedSha`, then rebases onto the base and merges. **No checks run after that rebase.** |
| Re-check path | `commands/verdict-binding.ts` | The review and test verdicts are bound to a commit. A moved head with code changes lapses the review, so the card goes back to Build (fresh build evidence and handoff checks, then pre-review, review and test). A rebase-only Build pass is not counted against stop-loss (`stop-loss.ts rebaseOnlyWindow`). This is "the existing rebase-and-recheck path" of requirement 6. |
| Periodic server work | `dispatcher/dispatcher.ts` L298 `this.safely('phase', () => phasePass(this.ctx), undefined)` | Where a new sweep plugs in. |
| Workability | `queries/workability.ts` L97-136 | GWP-603: every unlanded dep, whatever it is, makes the card `blocked` with `waitsFor` when `orderHoldsStage` says the stage is held. GWP-613 adds "since when". |

Stage ids: `code` v6 to v9 (`packages/shared/src/workflows/builtin/code-v6.ts`, with v7 to v9 derived from it) run
spec, planning, investigate, (design_review), build, pre_review, review, (owner_approval), test_deploy, test, docs,
**finalize**, qa_steps, manual_qa, done. The codebase already treats the `finalize` stage id as "the merge" by
convention (`requestFinalize`, `bottleneck.ts`). The phase merge check in `dispatcher/phases.ts` only *observes* a
pr card's merge after Finalize, so the hold belongs at Finalize.

## 3. Options compared

### 3.1 Where the 'only the order' hold sits

| Option | For | Against |
|---|---|---|
| **A. Dispatcher hold at the `finalize` stage, plus an assertion in `queueExecute` (chosen)** | Uses the gate that already exists: one SQL change. The card shows as queued and waiting, as dependency waits do today. `queueExecute` covers all four landing paths, including the desk and "Finish anyway" paths that do not go through the dispatcher. | Workflows without a `finalize` stage need a fallback (below). |
| B. A new `held` status at Finalize, released by a projection | Shows explicitly on the board. | `held` is already the design-review hold, so overloading it is confusing. It needs a new release hook. The desk paths still need the assertion. GWP-613 owns the "what it waits on" display. |
| C. Hold in the runner (refuse to merge) | | Too late: the BA shift and the desk approval would already have run. |

**Fallback:** for a workflow that has no `finalize` stage, an `order` dependency behaves like `code`. Nothing gets
looser where the merge point is unknown.

### 3.2 How a built-ahead card is re-checked once the other card lands (AC7)

| Option | For | Against |
|---|---|---|
| **R1. Send the card back to Build through the existing re-check path, as a free pass (chosen)** | Already exists and is proven. The Build shift starts by syncing the working branch (`syncMainBefore`), the runner's handoff checks (build, lint, unit) run at handoff, and pre-review and review rebase again. Test runs at the new commit and a lapsed owner approval is asked again. Nothing lands untested. | Costs one more build, review and test round per built-ahead card. |
| R2. Runner-side "refresh": rebase, run the handoff checks, carry the review if B's own patch is unchanged (patch-id), then re-test | Cheaper. | New runner command, new verdict-carry rule and new failure modes. GWP-612 needs exactly this "keep up to date" machinery for repeated updates, so it should be designed once, there. |
| R3. Let the Finalize rebase do it (today's behaviour for unrelated cards) | Free. | Breaks "a change in the first card never lands untested in the second". |

R1 now. R2 is noted for GWP-612 (section 9).

### 3.3 When a re-check is due

The card needs a re-check if an `order` dependency landed with code after the card's code was last verified.

- *Landed with code* means `merged_into_working_at IS NOT NULL OR status='done'`. A card cancelled without a merge
  brings no code: the hold lifts and no re-check is needed. GWP-613 changes how a cancelled dependency is handled.
- *Last verified* is the time of the card's latest `review` or `merge_review` approval handoff, or else its latest
  `build` handoff. Pre-review and review rebase onto the base at shift start, so a dependency that landed before that
  approval is in the reviewed commit. A dependency that landed between the rebase and the approval triggers a re-check
  it may not strictly need. That is safe.
- The dependency's landing time comes from a new `cards.landed_at` column. The projection sets it the first time the
  card counts as landed, and a replay gives the same values.

This rule also covers a card that was never held at the gate, for example when the other card landed while this one
was in Docs. Once the card has been re-verified after the landing, the rule is false. It cannot loop because of
unrelated cards landing.

## 4. Design

### 4.1 Shared (`packages/shared`)

- `src/cards/dependency-kind.ts`, exported from `src/cards/index.ts`:
  ```ts
  export const DependencyKind = z.enum(['code', 'order']);
  export type DependencyKind = z.infer<typeof DependencyKind>;
  export const DEFAULT_DEPENDENCY_KIND: DependencyKind = 'code';
  export const DEPENDENCY_KIND_LABEL: Record<DependencyKind, string> = { code: 'needs the code', order: 'only the order' };
  ```
- `events/card.ts`:
  - `CardCreated` gets `dependencyKinds: z.record(Id, DependencyKind).optional()`.
  - `CardChangesSchema` gets `dependencyKinds: z.record(Id, DependencyKind)`. The schema is partial, so the field is
    optional.
  - New event `DependencyRecheckDue { cardId, dependencies: z.array(z.object({ cardId: Id, ref: z.string() })), fromStage: z.string(), toStage: z.literal('build') }`.
- `api/cards.ts`:
  - `CardDto.dependencies[]` gets `kind: DependencyKind`. Make it `.optional()` in the zod schema (as GWP-603 did for
    `addedAt`) so an older server response still parses. The web treats a missing kind as `code`.
  - `CreateCardRequest` and the PATCH request get `dependencyKinds: z.record(z.uuid(), DependencyKind).optional()`.
    Every key must also be in `dependencies`, or already be a dependency on PATCH.
- `intake/spec-card.ts` `SpecCardSplitChildSchema.dependsOn` accepts
  `z.array(z.union([childIndex, z.object({ child: childIndex, kind: DependencyKind })]))`.
  - A plain number keeps meaning `code`.
  - The prompt text (L270, L319 and the other `dependsOn` lines) gets one sentence: "`dependsOn` items are a child
    number (needs that child's code) or `{ "child": n, "kind": "order" }` when this child only has to land after it."

### 4.2 Data model: migration `apps/server/migrations/3071_card_dependency_kind.sql` (Revised)

`3070` is taken by four files, one of them GWP-603's `3070_card_dependency_provenance.sql`; `db/migrate.ts` applies
files in filename order, so this card uses `3071` (or the next free number at build time).

```sql
ALTER TABLE card_dependencies
  ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'code' CHECK (kind IN ('code','order'));
-- the first time the card counted as landed (merged into the working branch, done or cancelled); set by the projection
ALTER TABLE cards ADD COLUMN IF NOT EXISTS landed_at timestamptz;
UPDATE cards SET landed_at = COALESCE(merged_into_working_at, updated_at)
 WHERE landed_at IS NULL AND (status IN ('done','cancelled') OR merged_into_working_at IS NOT NULL);
```

Existing rows read as `code` (AC3). Check whether `projections/rebuild.ts` needs `landed_at` handled. It is a
projected column, so a replay fills it.

### 4.3 Projection (`apps/server/src/projections/cards.ts`) (Revised)

GWP-603 turned the dependency write into a diff: `insertOrder(tx, cardId, dep, e)` inserts with
`ON CONFLICT (card_id, depends_on_card_id) DO NOTHING`, and `CardUpdated` deletes only the rows that left the set. An
order that stays keeps its row, so the "keep the previous kind" rule needs no read-first step.

- **`insertOrder`** gets a `kind` argument and writes it: `(card_id, depends_on_card_id, kind, added_by_kind, added_by_id, added_at)`.
  It keeps `ON CONFLICT DO NOTHING`, so an existing row keeps its kind and its provenance.
- **`CardCreated`:** `insertOrder(tx, p.cardId, dep, e, p.dependencyKinds?.[dep] ?? 'code')`.
- **`CardUpdated`:**
  - With `changes.dependencies`: the diff as today; each new row gets `changes.dependencyKinds?.[dep] ?? 'code'`.
  - Then, with `changes.dependencyKinds` (with or without `dependencies`):
    `UPDATE card_dependencies SET kind=$3 WHERE card_id=$1 AND depends_on_card_id=$2` for each entry. This sets the
    kind of an order that already existed. `added_by_*`/`added_at` stay as they are: they say who set the order;
    the kind change is in the thread and the activity row.
  - A caller that re-sends the set without kinds (spec-card rewiring, Ada's actions, an undo, an older client) keeps
    the kinds that were there; a newly added order is `code`.
  - `CARD_CHANGE_COLUMNS` has no `dependencyKinds` entry, so the generic column loop skips it. Check that
    `recordActivity` renders the new key, for example "dependency on GWP-1: only the order".
- **New `markLanded(tx, e)`**, run for `RELEASES_HELD_DESIGNS` events next to `releaseHeldDesigns`:
  `UPDATE cards SET landed_at=$1 WHERE landed_at IS NULL AND (status IN ('done','cancelled') OR merged_into_working_at IS NOT NULL)`
  with `e.createdAt`. Run it before `releaseHeldDesigns`.
- **`releaseHeldDesigns`:** only `code` dependencies keep a design held. Add `AND d.kind = 'code'` to its
  `NOT EXISTS`. A dependency switched to `order` while the design was held then releases it on the `CardUpdated`.
- **New projector `DependencyRecheckDue`:**
  - Card goes to `stage='build'`, `status='queued'`, `queued_at=e.createdAt`. No rework-round increment.
  - Clears `finalize_state` and `finalize_desk_item_id` if set.
  - Writes a `card_transitions` row with reason `DependencyRecheckDue` through the usual `recordTransition`.

### 4.4 The gate (`apps/server/src/dispatcher/dependencies.ts`, one place for every reader) (Revised)

GWP-603 put the TS mirror of the gate in this file: `orderHoldsStage(c, claimRole)`, used by workability. The kind
goes into the same file, next to it, so the SQL and TS rules stay side by side.

```ts
/** SQL: does dependency row `d` hold card `c` at its current stage? `code`: every stage the gate covers today; `order`:
 *  only at Finalize (or every stage when the workflow has no Finalize: unknown merge point, fail closed). */
export const holdsAtStageSql = (d = 'd', c = 'c'): string =>
  `(${d}.kind <> 'order' OR ${c}.stage = 'finalize' OR NOT EXISTS (
     SELECT 1 FROM workflow_stages fs WHERE fs.workflow_version_id = ${c}.workflow_version_id AND fs.stage_id = 'finalize'))`;

/** TS mirror of holdsAtStageSql combined with orderHoldsStage: does a dependency of this kind hold the card now? */
export function dependencyHoldsStage(
  kind: DependencyKind,
  c: Parameters<typeof orderHoldsStage>[0],
  claimRole: string | null | undefined,
  workflowHasFinalize: boolean,
): boolean {
  if (kind === 'order' && workflowHasFinalize) return c.stage === 'finalize';
  return orderHoldsStage(c, claimRole);
}

/** SQL: card `c` was verified before one of its `order` dependencies landed with code (it must be re-checked first). */
export const orderRecheckDueSql = (c = 'c'): string => `EXISTS (
  SELECT 1 FROM card_dependencies od JOIN cards oc ON oc.id = od.depends_on_card_id
   WHERE od.card_id = ${c}.id AND od.kind = 'order' AND ${c}.investigation_only IS NOT TRUE
     AND (oc.merged_into_working_at IS NOT NULL OR oc.status = 'done') AND oc.landed_at IS NOT NULL
     AND oc.landed_at > COALESCE((SELECT max(h.created_at) FROM card_handoffs h WHERE h.card_id = ${c}.id
           AND ((h.stage IN ('review','merge_review') AND h.outcome = 'approve') OR h.stage = 'build')), '-infinity'))`;
```

The builder checks the `workflow_stages` table/column names against the catalogue tables and adapts the subquery;
the rule is "the card's workflow version has a stage `finalize`". `workflowHasFinalize` in TS comes from
`loadWorkflowById` (workability already loads the workflow per card).

The rule compares against the newest of the build handoff and the review approval. The approval comes after the
build, so in practice it is the review approval, and the build handoff only counts for a workflow with no review.

`DependencyState` (which GWP-603 extended with `addedBy`/`addedAt`) gains `kind` and `landedAt`; `dependencyStates()`
selects `d.kind` and `dc.landed_at`. Readers that need "holds now" call `dependencyHoldsStage`.

Update the comment in `candidates.ts` ("orderHoldsStage (dependencies.ts) mirrors this rule") to name
`dependencyHoldsStage` and the kind.

New helper:

```ts
export async function orderGate(db, card): Promise<{ waitingFor: DependencyState[]; recheck: DependencyState[] }>
```

It returns, for a card about to land, every unlanded dependency of **any** kind and the `order` dependencies that make
a re-check due.

### 4.5 Dispatcher (`apps/server/src/dispatcher/candidates.ts`)

The dependency `NOT EXISTS` (L243-263) becomes:

```sql
AND NOT EXISTS (
  SELECT 1 FROM card_dependencies d JOIN cards dc ON dc.id = d.depends_on_card_id
   WHERE d.card_id = c.id
     AND c.stage <> 'planning'
     AND NOT ${landedSql('dc')}
     AND ${holdsAtStageSql('d', 'c')}
     AND (c.stage NOT LIKE 'investigate%' OR (c.repo_id IS NOT NULL AND c.worktree_path IS NULL AND c.worktree_card_id IS NULL))
     AND NOT ( <the existing read-only design exception, unchanged> ))
-- A card verified before an `order` dependency landed goes back for its re-check (orderGatePass), never to the merge.
AND NOT (c.stage = 'finalize' AND ${orderRecheckDueSql('c')})
```

In the design-held clause (L267-270), add `AND d.kind = 'code'`.

What this means per kind:

- An `order` dependency never holds `investigate`, so the architect cuts a normal card branch.
- It never holds build, pre_review, review or test.
- It holds `finalize`.
- `code` behaves exactly as before.

### 4.6 Other readers that must only count holding dependencies (Revised: workability and held refs added)

| File | Change |
|---|---|
| `queries/workability.ts` L97-136 (GWP-603's `waitsFor`) | The `waits` query also selects `d.kind`. For each card keep only the deps for which `dependencyHoldsStage(kind, c, stage.claimRole, workflowHasFinalize)` is true; the card is `blocked` with `waitsFor` only if one is left. A built-ahead card in build/review/test is therefore not reported blocked. At Finalize an `order` wait reads "Waiting for X to land before it merges (only the order)". Text and level for `code` stay as GWP-603 made them. |
| `queries/cards.ts` L673-685 (`heldRefs` for held designs) | Add `AND d.kind = 'code'`, to match `releaseHeldDesigns`. |
| `dispatcher/claim.ts` L247 (read-only design) | `.some((d) => !d.landed && d.kind === 'code')` |
| `commands/shifts.ts` L779-802 (assumptions required, `DesignHeld`) | `unlanded` = unlanded `code` deps only. An order-only card's design goes straight to Build, with no assumptions and no hold. |
| `runner-gateway/brief.ts` L446 | Add `kind` to each dep. |
| `runner-gateway/brief.ts` ~L1009 ("design before dependencies landed") | Only `code` deps. |
| `commands/card-facts.ts` L63-135 | `dependencies[].kind`. `waitingFor` splits in two: `code` keeps "X to merge: only the design may run until then"; `order` says "X to merge before this card's Finalize; design, build, review and test run now". `allDependenciesMerged` is unchanged. |
| `commands/cards.ts` ~L905-916 (move notice) | Name only the deps that hold the target stage (`dependencyHoldsStage` for the target stage). |
| `ceo/snapshot.ts` L117, `ceo/actions2.ts` L129 | Add the kind to the text, for example `GWP-1 (order)`, so Ada sees it. |
| `ceo/operator.ts`, `commands/questions.ts`, `commands/intake.ts dependencyCycle` (L274), `card-order.ts assertOrder/findOrderCycle`, `data-migrations/design-held-status.ts` | No change. A cycle is refused whatever the kind, because an order cycle deadlocks at Finalize. |

### 4.7 The merge assertion (`apps/server/src/commands/finalize.ts`)

- **`queueExecute` (L238), first thing:** `const g = await orderGate(tx, card)`.
  - If `g.waitingFor.length`, throw `conflict('waits_for_dependency', '<ref> waits for X, Y to land before it merges')`.
  - If `g.recheck.length`, throw `conflict('dependency_recheck_due', ...)`.
  - This makes AC6 and "never lands before its dependency" hold on every path.
- **`requestFinalize` and `ba-finalize.ts`:** run the same check before the requirement gap. Return the 409 or the
  refusal text without appending anything.
- **`resolveLargeMergeIn` and `resolveRequirementGapIn`:** if the gate holds, append `FinalizeFailed` with error
  "waits for X to land" (or "X landed: the card is checked again with it first") plus a thread note, and return
  null. The card goes back to the Finalize queue, where the dispatcher holds it. A desk resolve never throws.

### 4.8 Re-check sweep: new `apps/server/src/dispatcher/order-gate.ts`

```ts
/** Cards queued at Finalize whose `order` dependency landed after they were verified: back to Build to take the
 *  working branch and run their checks again (requirement 6). Idempotent; FOR UPDATE SKIP LOCKED per card. */
export async function orderGatePass(ctx: Ctx): Promise<void>
```

It selects `c.stage='finalize' AND c.status='queued' AND c.claim_id IS NULL AND <no unlanded dep> AND orderRecheckDueSql('c')`
with LIMIT 20. For each card it appends:

1. `DependencyRecheckDue`.
2. An affinity event to the previous builder, like `RequirementGapKeptOpen` does with `affinityEvent(ctx, card, builder, 'review')`.
3. A system thread message: "GWP-1 landed after GWP-2 was reviewed. GWP-2 goes back to Build to take the working
   branch with GWP-1's change; its checks, review and tests run again before it merges."

The rework note in the builder's brief says to sync the working branch, resolve anything that does not merge, run the
checks and hand off, with no other change. Register the pass in `dispatcher/dispatcher.ts` next to `phasePass` (L298):
`await this.safely('order-gate', () => orderGatePass(this.ctx), undefined)`.

**Stop-loss:** in `commands/stop-loss.ts rebaseOnlyWindow`, count a transition with `t.reason = 'DependencyRecheckDue'`
as free, like a real `RebaseConflict`. The re-check pass then does not use up the card's build passes. A later review
"changes" still counts.

### 4.9 Recording and changing the kind (Revised: through GWP-603's `card-order.ts`)

- **Order module `apps/server/src/commands/card-order.ts`:**
  - `changeCardOrderIn(ctx, tx, { card, next, author, note?, kinds? })`: new optional
    `kinds?: Record<string, DependencyKind>`. It puts `dependencyKinds` on the `CardUpdated` for the ids in `kinds`
    (in practice the added ones). Without `kinds` every added order is `code` and kept orders keep their kind
    (projection, 4.3). The early return when the set does not change stays.
  - `orderNotes(..., kinds?)`: an added `order` line reads "`<card>` lands after `<dep>` (`<title>`): only the order,
    it is built now and merges after it." instead of "waits for ... until it has landed". The `order` metadata on the
    message gets `kind`.
  - New `changeOrderKindIn(ctx, tx, { card, dep, kind, author })`: the set does not change, only the kind of one
    existing order. Appends `CardUpdated{ dependencyKinds: { [dep.id]: kind } }` plus a note on both cards
    ("`<author>` set the order: `<card>` on `<dep>` is now 'only the order'"). Returns `false` and appends nothing when
    the kind is already that. `assertOrder` is not needed (the set and the cycles are unchanged).
  - `currentPrerequisites` is unchanged; add `currentOrders(db, cardId): Promise<Map<string, DependencyKind>>` for
    the callers that need the kinds.
- **Runner CLI** (`apps/runner/src/aom/aom-cli.ts` L2159):
  - `aom block --on dependency <card-ref> [--kind code|order] [--card <REF>]`.
  - Validate `--kind` locally (`UsageError` listing `code|order`) and send `kind` only when given.
  - Help line (the `aom block` entry of the help text): "architect/planner/BA: this card waits for another card.
    --kind code (default): needs its code, only the design runs until it merged; --kind order: only lands after it,
    everything else runs now. Run it again with another --kind to change the kind."
- **Server `cardDependRpc`** (card-facts.ts L163):
  - Parse `params.kind` with `DependencyKind.optional()`. Refuse anything else with "--kind is code or order".
  - The role rule is unchanged: `DEPEND_ROLES` applies to both adding and changing. A builder, reviewer or tester is
    still refused (AC2).
  - **New dependency:** `changeCardOrderIn(..., { next: [...existing, dep.id], kinds: { [dep.id]: kind ?? 'code' }, note })`.
    The note is the current one for `code` ("Only its design may run until X has merged.") and for `order` "It is
    built now and merges after X." The reply message names the kind the same way.
  - **Existing dependency with a different `--kind`:** `changeOrderKindIn`. The reply is
    `{ added: false, changed: true, message: "<card> now depends on X with 'only the order'..." }`.
  - **Existing dependency with the same kind or no `--kind`:** "already depends on X (kind)".
  - The cycle check stays in `changeCardOrderIn`/`assertOrder`.
- **Owner API** (`commands/cards.ts` create ~L319 and patch ~L578): these keep using `assertOrder` and `orderNotes` and
  append their own events. Accept and validate `dependencyKinds` (keys within `dependencies`, or within the current
  set on PATCH), pass `kinds` to `orderNotes` and put `dependencyKinds` on `CardCreated`/`CardUpdated`. A PATCH with
  only `dependencyKinds` is allowed and appends `CardUpdated{dependencyKinds}`. No web editor is required by the ACs.
  See Q3.
- **BA spec split** (`spec-card.ts`, not on the order module):
  - Normalise `dependsOn` items to `{child, kind}`, and keep the "only earlier children" check on `child`.
  - `createCardIn` gets `dependencyKinds`. `CreateCardRequest` carries it, and `createCardIn` must put it on `CardCreated`.
  - `parentDeps` (L523) also selects `kind`, so the roots inherit the parent's kinds.
  - The downstream rewiring (L573-600) gives each new leaf dep the kind the downstream card had on the parent, by
    sending `dependencyKinds` for the leaves.
- **BA intake drafts** (`commands/intake.ts` `resolveDependencies`, L587 and L687): unchanged; drafts' orders are
  `code`. The BA changes a kind later with `aom block --kind`.
- **Ada** (`ceo/actions13.ts` `depend-add/change/remove`, `ceo/actions3.ts` `draft-cards`, `ceo/undo-commands.ts`
  `restoreCardOrder`): **not changed in this card.** They send sets without kinds, so with the diff projection a new
  order Ada sets is `code` (the safe default), and every order she does not touch keeps its kind. An undo that
  re-adds a removed `order` dependency re-adds it as `code`: stricter, never looser. `depend-change` swaps one
  prerequisite for another; it has no way to change a kind. Ada's kind support (an optional `kind` on `depend-add`
  and `draft-cards` `dependsOn`, a kind change action, kinds in the undo inverse) is a follow-up card. Ada sees the
  kind in her snapshot (4.6).

### 4.10 Web and docs

- **`apps/web/src/components/DependenciesPanel.tsx`:**
  - `dependencyLine(d)` gains the kind. An unlanded `order` dep reads "builds now; merges after GWP-1 lands" with a
    blue badge "Order only". An unlanded `code` dep keeps "waiting for GWP-1 to land" with the amber "Waiting" badge.
  - Every line shows a small kind label from `DEPENDENCY_KIND_LABEL` (`data-testid="dependency-kind"`) on the same
    `<li>`, before GWP-603's `dependency-set-by` span.
  - `d.kind ?? 'code'` covers older responses.
  - Extend the existing panel test file for both kinds and the missing-kind case; keep the set-by assertions.
- **`apps/web/src/help/articles/journeys.md`:** a short "Waits between cards" paragraph covering the two kinds, where
  an 'only the order' card waits (Finalize), and the re-check after the other card lands.

## 5. Acceptance criteria mapped to the design and tests

| AC | Design | Test (server tests run against Postgres like the existing dispatcher tests; the builder follows the nearest existing file) |
|---|---|---|
| 1. Recorded with a kind, stored, returned, shown | 4.1-4.3, 4.9, 4.10 | Projection test: CardCreated/CardUpdated with `dependencyKinds`; re-send without kinds keeps them (and keeps `added_by`/`added_at`); kind-only change. Card read test: `dependencies[].kind`. Web: `DependenciesPanel` test for both kinds. |
| 2. The BA sets and changes the kind through the CLI; role rules kept | 4.9 | Runner `aom-cli` test: `--kind` passes through, a bad kind gives a usage error, no kind sends none. Server `cardDependRpc` test: ba/architect/planner add with kind and change kind; builder refused; invalid kind refused; a cycle is still refused. `card-order` test: `changeOrderKindIn` appends one event and two notes, nothing for the same kind. |
| 3. No kind means 'needs the code' | Migration default; projection default `'code'` | Migration test: a row inserted before the column reads `code`. Dispatcher test: a dep row with no kind given holds `build`. Ada's `depend-add` (no kind) writes `code`. |
| 4. 'Only the order': B built, reviewed and tested while A is open; held at Finalize; continues by itself | 4.5, 4.8 | Dispatcher test: B (order on A, A at `test`) is a candidate at build, pre_review, review and test, and not at finalize. Set A `merged_into_working_at` before B's review approval: B at finalize becomes a candidate. Set it after: `orderGatePass` moves B to build with affinity, and after a new review handoff B at finalize is a candidate again. Nobody acts by hand. Workability test: B at build is not `blocked`; B at finalize is `blocked` with `waitsFor: [A]`. |
| 5. 'Needs the code' blocks build | Unchanged gate for `code` | Dispatcher test: B (code on A, A at `test`) is not a candidate at build. Today's design-read-only, held-design and GWP-603 workability tests still pass. |
| 6. Two 'only the order' cards land in dependency order | 4.5 hold, 4.7 assertion | Integration A <- B <- C, all `order`: B and C reach finalize while A is in test, and neither is a candidate. `queueExecute` for B throws `waits_for_dependency`. A lands, then B is re-checked and lands, then C is re-checked and lands. Assert on the `FinalizeRequested` order of events. Also `requestFinalize` returns 409 and the desk approval paths append `FinalizeFailed` while the gate holds. |
| 7. B is updated and its checks rerun before merging | 3.3, 4.8 (Build pass: sync at start, runner handoff checks, review, test) | Sweep test; stop-loss test (the `DependencyRecheckDue` pass is free); `queueExecute` refuses with `dependency_recheck_due` before the re-check. |

**Regression:** the existing tests for dependencies, the design hold and review (`design-gate*`, `design-approval-hold`),
`finalize*`, `card-facts`, `card-order`, Ada's `depend-*` and `draft-cards`, workability, `spec-card` split and
stop-loss must stay green. Before the `releaseHeldDesigns`, `claim.ts` and workability changes, search every caller of
`dependencyStates`, `landedSql` and `orderHoldsStage` (section 2 lists them) and add a `code` regression assertion next
to each changed reader.

## 6. Risks

- **Size and spread.** About 400-600 changed lines across shared, server (projection, order module, dispatcher,
  workability, finalize, shifts, brief, facts, stop-loss), runner and web. Recorded as large.
- **Merge conflicts with GWP-613.** It edits workability, the card read DTO and the panel too. Keep every predicate in
  `dispatcher/dependencies.ts` so they share one definition.
- **Cost of the re-check.** One extra build, review and test round per built-ahead card. That is the price of AC7
  with today's machinery. GWP-612 can make it cheaper (section 9).
- **A dependency added after `finalize.execute` was queued.** The runner still lands the card. This is the same as
  today: dependencies are not re-checked once a landing is queued.
- **pr completion action.** A pr card counts as landed at `done` even when its pull request merge was not seen. This
  is today's `landedSql` rule. An order-only card may then open its own pull request before the other one is merged
  on the host. The help text should say so.
- **Timestamp rule.** It is conservative: near the boundary it may re-check once more than needed, and it never
  re-checks less than needed.
- **Ada and kinds.** Until the follow-up, Ada can neither set nor change a kind, and her undo re-adds an `order`
  dependency as `code`. Both are stricter than intended, never looser.

## 7. Decisions for the owner (at design approval)

- **Q1. Re-check route.** I recommend a full Build pass (R1: safe, existing path, free against stop-loss) now. The
  alternative is waiting for a cheaper runner refresh (R2) in GWP-612.
- **Q2. CLI and kind names.** I recommend `--kind code|order`, shown as "needs the code" / "only the order". New and
  unknown cases default to `code`.
- **Q3. Who may change a kind.** I recommend the same roles that may record a dependency (BA, architect, planner) plus
  the owner through the API. I recommend no web editor in this card; it can be a follow-up if wanted.
- **Q4. Workflows without a `finalize` stage.** I recommend that `order` behaves as `code` there (fail closed).

## 8. Assumptions about GWP-603, reviewed against the landed code (d14b53408)

| # | Assumption | Result | What the landed code does | Design change |
|---|---|---|---|---|
| 1 | `commands/card-order.ts` is the one add/change/remove module used by the owner's PATCH/create, `cardDependRpc`, the intake and Ada; the kind goes there | **Partly held: revised** | The module exists with the rules (`assertOrder`), the notes (`orderNotes`) and one writer, `changeCardOrderIn`, which takes the full next set and returns early when the set is unchanged. `cardDependRpc`, Ada's `depend-*`, `draft-cards` and the undo use the writer. The owner's create/PATCH use the rules and notes but append their own events. `intake.ts` and `spec-card.ts` do not use the module. | 4.9: `kinds` on `changeCardOrderIn` and `orderNotes`; a new `changeOrderKindIn` for a kind-only change (the writer cannot express one); owner create/PATCH and spec-card put `dependencyKinds` on their own events; intake drafts stay `code`. |
| 2 | GWP-603's migration adds who/when to `card_dependencies` and its projection writes a diff; the kind fits inside; this card's migration number follows | **Held in substance: revised in detail** | Columns are `added_by_kind`, `added_by_id`, `added_at` (`3070_card_dependency_provenance.sql`). The projection is a diff: `insertOrder` with `ON CONFLICT DO NOTHING`. `3070` is used by four migrations. | 4.2: file `3071_card_dependency_kind.sql`. 4.3: `insertOrder` writes the kind; previous kinds are kept by `ON CONFLICT DO NOTHING` with no read-first; `dependencyKinds` entries are applied as `UPDATE`s; provenance is left alone on a kind change. |
| 3 | Ada's `depend-add`/`depend-change` and `draft-cards` `dependsOn` take an optional kind (default code) | **Did not hold: revised** | The actions (`ceo/actions13.ts`, `ceo/actions3.ts`) take refs only. `depend-change` swaps one prerequisite for another and cannot change a kind. The undo restores a set of ids. | 4.9: Ada's actions are not changed here. New orders by Ada are `code`, untouched orders keep their kind, an undo re-adds as `code` (stricter). Ada's kind support is a follow-up. The BA CLI path required by the ACs is unaffected. |
| 4 | GWP-603's workability `waitsFor` uses `holdsAtStageSql`, so a built-ahead card is not shown blocked before Finalize | **Did not hold: revised** | `queries/workability.ts` reads every unlanded dependency and asks `orderHoldsStage(c, claimRole)` (TS, in `dependencies.ts`); since 073c2fe2c the card shows as `blocked` (not amber). A built-ahead card would show blocked in build/review/test. | 4.4: `dependencyHoldsStage(kind, c, claimRole, workflowHasFinalize)` next to `orderHoldsStage`. 4.6: workability selects the kind and filters with it (in this card, because the card would otherwise show red the whole time it is built ahead). `queries/cards.ts heldRefs` counts `code` only. |
| 5 | GWP-603's panel "set by" line and this card's kind label share the dependency line | **Held** | `DependenciesPanel.tsx` renders `setByText(d)` in a `dependency-set-by` span on the same `<li>` as the badge and text. | None beyond placing the kind label on that `<li>` (4.10). |

## 9. Follow-ups (not in this card)

- **GWP-612.** A runner-side refresh (rebase, handoff checks, review carry when B's own patch is unchanged by patch-id,
  re-test). It can replace R1's full Build pass and is needed for "keep up to date with the other card's branch".
- **GWP-613.** The wait reason and since-when display, using `orderGate` and `dependencyHoldsStage`. What happens when
  an `order` or `code` dependency is cancelled (today: cancelled counts as landed).
- **Ada sets and changes the kind.** An optional `kind` on `depend-add` and `draft-cards` `dependsOn`, a way to
  change the kind of an existing order, and kinds in the `depend-restore` inverse so an undo restores them exactly.
