# GWP-613 Build ahead: show what a card waits on and since when; Ada decides when the other card is cancelled

Design report. Repository GuildwiseHQ, target branch development. First written before GWP-611 (dependency kind) and
GWP-612 (build on the other card's branch) landed; **revised after both landed** (section 8 lists what held and what
changed). The revision changes only what the landed code made wrong: sections 2, 3.1, 4.1, 4.3, 4.4, 4.6, 4.7, 4.9 and 8.

## 1. The question

1. A card held by a dependency must say on what it waits (ref, title, kind, what is awaited: landed, passed review,
   an update, or a decision) and since when, on the card detail, the card API, the board, and wherever waiting cards
   are listed. The state must clear by itself when the wait ends.
2. When a card that others depend on is cancelled, each dependent card must wait for a decision by Ada (drop the
   dependency, rebuild from the working branch, wait for a named replacement, cancel the card too). Nothing happens
   by default. A decision outside Ada's limits goes to the owner.
3. A dependent card built on the cancelled card's branch must never land with the cancelled card's commits.

## 2. Findings (current code, after GWP-611 and GWP-612)

- **The gate** (`apps/server/src/dispatcher/candidates.ts`, the `NOT EXISTS (… card_dependencies …)` clause and the
  lines after it). A not-landed dependency holds the card except at planning and the read-only design, and:
  - GWP-611: `holdsAtStageSql(d, c)` — an `order` edge holds only at `finalize`, and only on a workflow that can build
    ahead (`orderBuildsAheadSql`); elsewhere it acts as `code` (`actsAsSql`). TS mirror `dependencyHoldsStage()`.
    `orderRecheckDueSql` sends a card verified before an `order` dependency landed back for a re-check, never to Finalize.
  - GWP-612 (`dispatcher/stack.ts`): `stackExemptSql` lets a `code` dependency not hold at `BUILD_AHEAD_STAGES` when
    the card is stacked on it (or on its chain), or may be stacked now (stack top passed review, home workstation has
    `stack:1`). `stackDispatchSql` never dispatches a stacked card to Finalize and, at build-ahead stages, only while
    `stackFreshSql` (base not landed, passed review at its head, card built on that head, no restack pending).
  - `landedSql()` (`dispatcher/dependencies.ts`) is still `status IN ('done','cancelled') OR merged_into_working_at IS NOT NULL`.
    **A cancelled dependency still counts as landed:** an unstacked B is released silently when A is cancelled.
- **GWP-612 already holds a stacked B whose base A is cancelled**: `restackTarget()` (`commands/stack.ts`) returns
  null for a cancelled base, `stackPass` skips it, `stackFreshSql` is false (cancelled counts as landed), and
  `orderGateRefusal()` (`commands/finalize.ts`) refuses every landing path with `stacked_unlanded`; the runner refuses
  `finalize.execute` with `stack` set (`git/completion.ts`). The comment says "Ada decides" (this card). The
  `resolveStackEvents('drop'|'adopt')` primitive the GWP-612 report promised for this card **did not land**, nor did
  the `stackState()` / `CardStack` read model: nothing shows why a stacked card waits.
- **Stack record** (`migrations/3073_card_stack.sql`, on `cards`): `stack_base_card_id`, `stack_base_sha`,
  `stack_chain uuid[]` (base cards below the base), `stacked_at`, `stack_restack_pending_at` (an update asked and not
  answered), `stack_conflict_onto`, `stack_verified_at`. There is **no stored "stale since"**: a base that moved is
  derived (`passedReviewSql(sb) AND sb.head_sha <> c.stack_base_sha`). Build-ahead is allowed with **several** open
  `code` dependencies when they lie on one chain (`stackTopSql`), not only one.
- **Kind** (`migrations/3071_card_dependency_kind.sql`): `card_dependencies.kind text NOT NULL DEFAULT 'code'`.
  `DependencyState` has `kind` and `actsAs`; `CardDto.dependencies[].kind` exists. `CardUpdated{changes.dependencies,
  dependencyKinds}` now **diffs** the edges (`projections/cards.ts` `insertOrder`, `ON CONFLICT DO NOTHING`): unchanged
  edges keep kind and provenance; a new edge takes its kind from `dependencyKinds` (default `code`).
- **Workability** (`queries/workability.ts`): GWP-611 already reports a card held by an unlanded dependency as
  `{ok:false, level:'blocked', reason, waitsFor: refs}`, **before** the staffing checks, using `dependencyHoldsStage` and
  `stackExempt`. It has no since, no "what is awaited", and does not report a stacked card that waits for its base's
  review or for an update (it then reads `ok`, or "busy" after 10 minutes).
- **Cancellation.** All paths go through `cancelCardIn()` (`commands/cards.ts:1125`) except project archive
  (`commands/projects.ts`, emits `CardCancelled` directly). Split re-points dependents to the children before
  cancelling. Dependents of a cancelled card get no event and no note today.
- **Ada's decision mechanism.** Unchanged from the first report: `tester_loop` (`commands/tester-loop.ts`) with
  `stopLossRoute()` (`commands/stop-loss.ts:305`), answered through `commands/desk.ts` (owner, next to
  `testerLoopAnswered` / `needsSplitAnswered`) and `ceo/actions.ts` (Ada, `testerLoopAnswered` at line 313).
- **Limits** (`packages/shared/src/ceo/policy.ts`): `card.cancel` = recommend, `card.move` = decide, and GWP-603's
  **`card.order`** ("Set, change or remove the order between cards") = recommend. Owner-reserved `mass_cancel`.
- **Runner.** GWP-612 added `card.restack` (`git/restack.ts` `restackCard()`): it replays only the card's own commits
  (after `from`) onto the base card's new head or onto `origin/<working>` (`rebaseOntoBase(..., {restack: {from}})`),
  moves the branch by compare-and-swap, answers `busy` while a shift runs, and on a conflict leaves the branch as it
  was and answers `conflict`.
- **Health "what waits"** (`web/components/health/lines.ts` `whatWaits`) is about offline computers, as before.
- **Ada's snapshot** (`ceo/snapshot.ts`) lists queued cards unclaimed for 30 minutes without the wait reason.

## 3. Options compared

### 3.1 Where the "waits for a decision" state lives

| Option | For | Against |
|---|---|---|
| A. Columns on `card_dependencies` | One join | Since GWP-611 edits are diffs, unchanged edges keep columns, but `drop`/`rebuild`/`replace` delete the A edge and the decision must outlive it (history, choice, the excluded sha for the merge guard). |
| B. Blocking desk question (`card_blockers`, status `blocked`) | Existing mechanism | Sets a *claimed* card to `blocked` mid-shift; mixes the owner's blockers with the order gate. |
| **C. New table `dependency_decisions`, one row per (B, cancelled A); the gate holds B while a row is open** | Outlives the edge. Keeps a history (choice, by whom, commit excluded). One place for the gate, the wait reason and the merge guard. | One more table and projector |

**Chosen: C.** The desk question is still raised (pinned, held for Ada), but **non-blocking**. The hold comes from the
open decision row, so a running shift on B is not disturbed.

### 3.2 How "since when" is known

**Chosen: derived at read time** (unchanged). The card's wait starts at its last transition into the current (stage,
status) from `card_transitions`, falling back to `queued_at`. A line's since is `GREATEST(card since, line start)`.
Line starts: the decision's `opened_at`; the rebuild's `rebuild_requested_at`; GWP-612's `stack_restack_pending_at`
for a pending update. GWP-612 stores no "base moved" time, so an update not yet asked for uses the card since.

### 3.3 The health view

Unchanged: `whatWaits()` is about offline computers. The board card (workability reason plus `dependencyWait`) is the
listing of waiting cards; Ada's snapshot gets the same reason. The Settings health page is **not** changed (deviation
from the literal requirement; owner decision (a)).

## 4. Design

### 4.1 Data model

New migration `apps/server/migrations/3074_dependency_decisions.sql` (3070–3073 are taken):

```sql
CREATE TABLE dependency_decisions (
  id                  uuid PRIMARY KEY,            -- = the desk item id of the question
  org_id              uuid NOT NULL,
  project_id          uuid NOT NULL,
  card_id             uuid NOT NULL REFERENCES cards(id),  -- B, the dependent card
  cancelled_card_id   uuid NOT NULL REFERENCES cards(id),  -- A
  dep_kind            text NOT NULL,               -- card_dependencies.kind of the edge at cancel time ('code'|'order')
  built_on_sha        text,                        -- A's commit B's branch carries (from the GWP-612 stack record), null if none
  via_card_id         uuid REFERENCES cards(id),   -- B's stack base when A is only on B's stack chain (4.9), else null
  state               text NOT NULL DEFAULT 'open',-- open | decided | superseded
  choice              text,                        -- drop | rebuild | replace | cancel
  replacement_card_id uuid REFERENCES cards(id),
  decided_by          jsonb,                       -- DeskActor
  opened_at           timestamptz NOT NULL,
  decided_at          timestamptz,
  rebuild_state       text,                        -- null | pending | done | failed
  rebuild_requested_at timestamptz,
  rebuild_result      jsonb                        -- {outcome, head, kept[], error?}
);
CREATE UNIQUE INDEX dependency_decisions_open ON dependency_decisions (card_id, cancelled_card_id) WHERE state = 'open';
CREATE INDEX dependency_decisions_card ON dependency_decisions (card_id);
```

Register the table in `projections/index.ts` (the rebuild list next to `card_dependencies`) and in the project-delete
cleanup (`projections/projects.ts`).

**Commits that may never land through B** are derived:
`SELECT built_on_sha FROM dependency_decisions WHERE card_id = B AND built_on_sha IS NOT NULL` (any state).

### 4.2 Events (packages/shared DomainEventSchema)

- `DependencyDecisionOpened {decisionId, cardId, cancelledCardId, kind, builtOnSha|null, viaCardId|null}`
- `DependencyDecisionTaken {decisionId, cardId, cancelledCardId, choice, replacementCardId?, by: DeskActor}`
- `DependencyDecisionSuperseded {decisionId, cardId, reason: 'reopened'|'edited'|'card_closed'}`
- `CardBranchRebuildRequested {cardId, decisionId, withoutSha, onto}` (sets `rebuild_state='pending'`)
- `CardBranchRebuilt {cardId, decisionId, outcome: 'rebased'|'reset'|'failed', head?, kept: string[], error?}`

Projectors in a new `apps/server/src/projections/dependency-decisions.ts`. `releaseHeldDesigns` also runs after
`DependencyDecisionTaken` / `Superseded` / `CardBranchRebuilt` (`releaseHeldAfter`), and these types join the
dispatcher's `TRIGGER_TYPES` where they can make a card workable (as GWP-611/612 did for theirs).

### 4.3 The gate: one predicate, used everywhere

In `dispatcher/dependencies.ts` add:

```ts
/** The card has an undecided cancelled dependency, or a branch rebuild in flight: it holds at every agent stage. */
export const decisionHoldSql = (c = 'c'): string =>
  `EXISTS (SELECT 1 FROM dependency_decisions x WHERE x.card_id = ${c}.id
             AND (x.state = 'open' OR x.rebuild_state = 'pending'))`;
```

- `candidates.ts`: add `AND NOT ${decisionHoldSql('c')}` as its own top-level clause (next to `stackDispatchSql`),
  not inside the dependency `NOT EXISTS`: it covers every stage, planning included, and is independent of
  `holdsAtStageSql` / `stackExemptSql` (an unstacked B with a cancelled A is otherwise released by `landedSql`).
- `releaseHeldDesigns` (`projections/cards.ts`) and the held-design clause at the end of the candidate query: not
  released while `decisionHoldSql` holds.
- `orderGateRefusal()` (`commands/finalize.ts`): a new first code `dependency_decision_open` ("GWP-B waits for a
  decision on cancelled GWP-A") when `decisionHoldSql` holds, so every landing path (queueExecute, requestFinalize,
  desk approvals) refuses too. `OrderGate` gains `decisions: {cancelledRef, state}[]`.
- **`landedSql` keeps its meaning**; old cancelled dependencies (no decision row) stay released. No data migration.
- `dependencyStates()` gains `decision?: {id, state, choice?, since}`.

### 4.4 Cancelling a card that others depend on

In `cancelCardIn()` (`commands/cards.ts`), after `CardCancelled` is appended, call a new
`dependentsDecisionEvents(ctx, tx, card, opts)` in `apps/server/src/commands/dependency-decisions.ts`:

1. Skip entirely when A already landed with code (`merged_into_working_at IS NOT NULL`), or `opts.cause` is the
   project archive. Split needs no special case (dependents re-pointed first). Project archive does not call
   `cancelCardIn`.
2. Open dependents of A: the cards B with an edge `B -> A` (`status NOT IN ('done','cancelled')`, not in
   `opts.alsoCancelling`). For each:
   - `kind` = `card_dependencies.kind` of the edge (GWP-611, NOT NULL).
   - **Carried commit** (GWP-612 stack record on `cards`):
     - `B.stack_base_card_id = A` → `builtOnSha = B.stack_base_sha`, `viaCardId = null`.
     - `A = ANY(B.stack_chain)` (B is built on X, X on … A) → `builtOnSha` = the `stack_base_sha` of the card in B's
       chain whose `stack_base_card_id = A` (A's commit under X), `viaCardId = B.stack_base_card_id`.
     - otherwise null.
   - Append `DependencyDecisionOpened` and a `QuestionRaised` with `subkind: 'dependency_cancelled'`
     (`DEPENDENCY_CANCELLED_SUBKIND` in new `packages/shared/src/cards/dependency-wait.ts`), `blocking: false`,
     `pinned: true`, `cardId: B`, `affectedCardIds: [B, A]`, `topic: 'order'`, `routedTo: 'manager'`,
     `chainLevel: 'desk'`, `data: {cancelledCardId, cancelledRef, cancelledTitle, kind, builtOnSha, viaRef, reason}`.
     Routing: factor `adaFirstRoute(ctx, tx, card)` out of `stopLossRoute`'s first branches (CEO active, reachable,
     project not paused → `triage: {deadline}`; else the owner's desk at once), without counting arbitrations.
   - A system note on B's thread naming both cards; if B is claimed: "the running shift finishes; the next stage waits."
3. Also stacked cards that carry A's commit **without** a direct edge to A (C built on B built on A, C depends only on
   B): no decision, but an exclusion-only row (`state='superseded'`, `builtOnSha`, `viaCardId`) so C's merge guard
   excludes A's commit (4.9).
4. Options:

| id | label | offered when | effect (in the answer's transaction) |
|---|---|---|---|
| `drop` | Drop the dependency and go on | `builtOnSha` is null | Remove A from B's dependencies with `CardUpdated{changes.dependencies}` (GWP-611 diff keeps the other edges' kinds and provenance). B goes on where it is. |
| `rebuild` | Rebuild from the working branch without A's code | always | Remove A from B's dependencies. If `builtOnSha` is set and `viaCardId` is null (B is built directly on A): `CardBranchRebuildRequested` + runner `card.rebuild` (4.6); B waits (`update`) until done, then goes back to Build with the note "GWP-A was cancelled; its code is gone from this branch; make the card work without it" and goes through review, test and the merge check again. If `viaCardId` is set: no branch command; B stays stacked on X and GWP-612's restack onto X's new head (after X's own decision) drops A's commit; the exclusion row guards it. If B has no branch: only the note. |
| `replace` | Wait for a replacement card | always; the answer names the replacement ref | Validate: same project, open, not B, not A, no cycle (reuse the walk in `commands/intake.ts`). `CardUpdated{changes.dependencies: (deps − A) + R, dependencyKinds: {R: A's kind}}`. If B is built directly on A, the same branch rebuild as `rebuild` first; GWP-612 later stacks B on R once R passed review (only if B has no branch; otherwise B waits for R to land, today's rule). |
| `cancel` | Cancel this card too | always | `cancelCardIn(B, "cancelled with GWP-A: <answer>")`; cascades to B's own dependents. |

5. `dependencyCancelledAnswered(ctx, tx, item, optionId, answer, by)`, modelled on `testerLoopAnswered`, wired in
   **both** `commands/desk.ts` (owner) and `ceo/actions.ts` execute (Ada). It appends `DependencyDecisionTaken`, the
   edge change and the effects. If B is already done or cancelled: `DependencyDecisionSuperseded{card_closed}` and a
   note (as needs-split).
6. Supersede without a decision (explicit acts only): `reopenCard(A)` → `reopened` (desk item resolved, B waits for A
   again); A removed from B's dependencies by a person/BA (`CardUpdated`) → `edited` (if B carries A's commit the hold
   ends but the exclusion stays, so B cannot land until rebuilt: the note says so and offers the rebuild); B cancelled
   or done → `card_closed`.

### 4.5 Ada's limits (requirement 4, AC6)

In `ceo/actions.ts` `answer.prepare`, next to the tester-loop rule. A refusal becomes a recommendation for the owner:

- `cancel`: refused unless `card.cancel` = `decide` (default recommend), and refused as owner-reserved `mass_cancel`
  when Ada would have cancelled more than 3 cards for the same A (count `dependency_decisions` with
  `cancelled_card_id = A`, `choice='cancel'`, `decided_by` an agent), unless `mass_cancel` is delegated.
- `drop` and `replace`: refused unless **`card.order`** (GWP-603's class for order edits) = `decide` (default
  recommend). Use `stricterClass` as `ceo/actions3.ts` does.
- `rebuild`: refused unless `card.move` = `decide` (default decide). It removes only the edge to a card that no longer
  exists, so it is not an order edit in the `card.order` sense.
- `replace` without a valid ref: refused with the reason; the item stays open.
- Engine limits apply unchanged; `undoable` false for this subkind.
- Subkind added to the no-evidence exception (like `LOOP_RELEASE_SUBKINDS`): owner decision (b).
- Recorded outcome: `QuestionAnswered`, ledger "CEO decision", thread message on B, plus `DependencyDecisionTaken`.
- Ada's snapshot: section "Cancelled dependencies waiting for you" and the wait reason on the queued-for-30-minutes lines.

With the default policy Ada decides `rebuild` herself; `drop`, `replace` and `cancel` go to the owner as her
recommendation. That does not widen her limits.

### 4.6 Runner: rebuilding B without A's commits, and the merge guard

**Reuse GWP-612's restack primitive.** `restackCard()` with `onto: {kind: 'working'}` and `from: withoutSha` already
replays only B's own commits (after A's commit) onto `origin/<working>`. A cancelled base needs three things
`card.restack` does not do, so a **new command `card.rebuild`** wraps it (a new command name, so an older runner
refuses it instead of doing a plain restack; gate it on a capability `stack-rebuild:1` next to `STACK_CAPABILITY`):

```ts
// packages/shared/src/protocol/runner.ts
export const CardRebuildPayloadSchema = CardRestackPayloadSchema
  .omit({ onto: true })
  .extend({ decisionId: z.uuid(), withoutSha: z.string().regex(/^[0-9a-f]{40}$/) }); // from = withoutSha
```

Runner handler next to `card.restack` in `runner.ts` (same worktree lookup, repo lock and busy check), new
`rebuildWithout()` in `apps/runner/src/git/restack.ts`:

1. `restackCard({... onto: {kind:'working'}, from: withoutSha})`.
2. On `conflict`: the rebase is already aborted and the branch unchanged. Keep the old head under a local, never-pushed
   ref `refs/aom/rebuild-backup/<branch>/<decisionId>`, list B's own commit subjects (`withoutSha..old`) as `kept`,
   reset the branch (compare-and-swap, as restack does) to `origin/<working>`. Outcome `reset`.
   (Not GWP-612's conflict path: that has the builder merge the target into a branch that still carries A.)
3. Verify `git merge-base --is-ancestor <withoutSha> HEAD` is false; if true, restore `old` and answer `failed`.
4. Answer `{outcome, headFrom, headTo, kept}`.

Server result handler `applyRebuildResult()` in `commands/dependency-decisions.ts` (from `runner-gateway/handlers.ts`
next to `applyRestackResult`): append `CardBranchRebuilt`, and for `rebased`/`reset` also `CardRestacked{onto:
{working}, recheck: true …}` so GWP-612's projection clears the stack fields and moves B to Build (for `reset` the
note lists `kept` and says the builder redoes them). `failed` or no answer for 30 minutes: `rebuild_state='failed'`,
B stays held, the item is reopened for the owner.

**Merge guard (AC5).** Already in place for the stacked state (GWP-612): `orderGateRefusal` `stacked_unlanded` and the
runner's `finalize.execute` `stack` refusal. After a rebuild B is no longer stacked, so add the commit guard:
`FinalizeExecutePayloadSchema` gains `excludedCommits?: {sha, ref}[]` (from 4.1), and `executeCompletion()` refuses
when any is an ancestor of the branch head after its own rebase ("this branch still carries GWP-A's commit <sha>,
which was cancelled"); `orderGateRefusal` also refuses `dependency_decision_open` (4.3).

### 4.7 The wait state: one computation for detail, board, API and Ada

New `apps/server/src/queries/dependency-wait.ts`:

```ts
export async function dependencyWaits(db: Queryable, cards: Row[], now: Date): Promise<Map<string, DependencyWait>>;
export function awaitedOf(e: EdgeFacts, card: CardFacts): DependencyAwaited | null; // pure, unit-tested
```

Batched by card id it reads the edges (`kind`, `actsAs` via `actsAsSql`), the dependency card's state
(`landedSql`, `passedReviewSql`, `head_sha`), B's stack record and its stack top (`stackTopSql`, as workability does),
the open decisions and pending rebuilds, and the card's last transition. `awaitedOf` **reuses the landed predicates**
(`dependencyHoldsStage`, `stackExempt`, and a TS mirror of `stackFreshSql`) so it equals the dispatcher; a matrix test
asserts "dispatcher holds" == "wait list not empty".

| awaited | when |
|---|---|
| `decision` | an open `dependency_decisions` row for (B, A) — every stage |
| `update` | a pending rebuild (since `rebuild_requested_at`); or B stacked on A (or A on its chain), A passed review, and B not fresh: `stack_restack_pending_at` set (since then) or A's head moved from `stack_base_sha` (since the card since) |
| `review` | B stacked on A and A not passed review at its head (back in Build/Review); or B unstacked at Build with no branch, A is its stack top or on the top's chain, and A has not passed review yet (B is built on it once it has) |
| `landed` | `dependencyHoldsStage` holds and `stackExempt` does not: `actsAs = code` and build-ahead not possible (dependencies not on one chain, B already has its own branch, no home with `stack:1`), or `actsAs = order` at Finalize; also a stacked B at Finalize |
| none | landed with no open decision; `order` before Finalize on a build-ahead workflow; stage not held (planning, read-only design); a claimed card |

Shared types (`packages/shared/src/cards/dependency-wait.ts`, re-exported by `api/cards.ts`):

```ts
export const DependencyAwaited = z.enum(['landed', 'review', 'update', 'decision']);
export const DependencyWaitLine = z.object({
  cardId: z.uuid(), ref: z.string(), title: z.string(),
  kind: DependencyKind, awaited: DependencyAwaited,
  since: IsoTime, deskItemId: z.uuid().optional(),
});
export const DependencyWaitSchema = z.object({ since: IsoTime, reason: z.string(), on: z.array(DependencyWaitLine) });
```

- `CardDto` gets `dependencyWait: DependencyWaitSchema.nullable().optional()`; each `dependencies[]` entry (which
  already has `kind`) gets an optional `decision: {deskItemId, state, choice?, replacementRef?}`. `getCardDetail`
  fills them.
- Board card (`api/board.ts`): `dependencyWait`. In `cardWorkability()` **replace GWP-611's dependency branch**
  (`holdingDeps`) by the `dependencyWaits()` result: same place (before staffing), same `level: 'blocked'` and
  `waitsFor` (GWP-603/611's choice, kept), `reason = dependencyWaitText(wait, now)`. This also covers the stacked waits
  and decisions that the current branch misses.
- `dependencyWaitText(wait, now)` in shared, used by server and web, e.g. "Waiting since 14:02 (2 h): GWP-611 (needs
  the code) to pass review; GWP-612 (only the order) to land." / "Waiting for Ada's decision since …: GWP-611 was
  cancelled."
- Public API (`routes/public-api/project-dto.ts`, `PublicCard`, `openapi-docs.ts`): add `waiting: {since, on: [{ref,
  title, kind, awaited, since}]} | null` and `kind` per dependency (additive).
- `card-facts.ts` `waitingFor` and `moveCardIn`'s notice use the same text.

### 4.8 Web

- `DependenciesPanel.tsx`: `dependencyLine(d, wait)` returns `{text, tone}` — landed (green), waiting (amber, with
  awaited and since), decision (red, link to the desk item), decided (neutral). **"cancelled" no longer reads as
  landed**; a cancelled dependency without a decision row reads "GWP-x cancelled (no decision needed)". Header line:
  `dependencyWait.reason`. Keep GWP-611's kind label (`kindText`).
- Board card: existing workability badge shows the reason. No new component.
- Desk (`pages/Desk.tsx`): `DependencyCancelledSummary` (both cards, kind, carries A's commits, via X), like
  `NeedsSplitSummary`; the `replace` option takes a text input for the ref. `CeoDecisions.tsx` unchanged (check the label).
- Elapsed time: move `since()` from `health/lines.ts` to `lib/time.ts` and reuse it.

### 4.9 Chains (C on B on A)

Cancelling A opens a decision for each card with a **direct** edge to A (4.4 step 2). A card stacked on B whose chain
contains A carries A's commit through B:
- with a direct edge to A: it gets a decision with `viaCardId = B`; `drop` is not offered; `rebuild` needs no branch
  command (it follows B: once B is rebuilt and passes review again, GWP-612 restacks it from B's old head onto B's new
  one, which drops A's commit);
- without a direct edge: an exclusion-only row (4.4 step 3); it keeps following B as today.
In both cases the exclusion makes `executeCompletion` refuse it while A's commit is still in its history.

## 5. Acceptance criteria to design

| AC | Design |
|---|---|
| Waiting card shows each open dependency (ref, title, kind, awaited) and since on detail and API; board lists it with the same reason | 4.7 `dependencyWaits` → `CardDto.dependencyWait`, `PublicCard.waiting`, board `dependencyWait`, workability reason (one text builder). Health page: 3.3. |
| Waiting state disappears without a manual step | Derived at read time from the same predicates as the dispatcher; matrix test. Web refetches card and board on card events (add dependents' ids to the invalidation if A's events do not reach them). |
| Cancelling a depended-on card creates one Ada decision per dependent, naming both cards and options; the dependent shows it waits for Ada | 4.4 (one `DependencyDecisionOpened` + one `QuestionRaised` per direct dependent), `awaited='decision'`. |
| Each option has its effect and is tested | 4.4 table, `dependencyCancelledAnswered`, runner `card.rebuild` (4.6). |
| A card built on the cancelled card's branch never lands with its commits | GWP-612 `stacked_unlanded` guards (stacked) + `card.rebuild` verification + `excludedCommits` at finalize + `dependency_decision_open` refusal. |
| A decision outside Ada's limits goes to the owner | 4.5 refusals → recommendation → owner; hold deadline → owner's desk. |

## 6. Tests (builder)

Server unit (vitest, `apps/server/test`):

- `dependency-wait.test.ts`: `awaitedOf` matrix — `order` before Finalize (none) and at Finalize (`landed`); `order`
  on a workflow that cannot build ahead (`landed`, acts as code); `code` stack top not yet reviewed (`review`); stacked
  with base back in Review (`review`); stacked with `stack_restack_pending_at` (`update`, since = that time); base head
  moved (`update`); pending rebuild; open decision; landed; several `code` deps not on one chain (`landed`); cancelled
  with no row (none, back-compat). Each cleared when the fact changes.
- Dispatcher matrix: for the same fixtures the candidate query holds exactly when `dependencyWaits` returns lines.
- `cancel-dependency-decisions.test.ts`: cancel A with B1, B2 → two rows and two questions held for Ada, thread
  notes; A merged → none; `alsoCancelling`, project archive, split → none; B stacked on A → `builtOnSha =
  B.stack_base_sha`; C stacked on B on A without an edge to A → exclusion-only row.
- One test per option: `drop` (edge gone, other kinds kept, B dispatchable; not offered when B carries A),
  `rebuild` (stacked: `card.rebuild` enqueued with `withoutSha`; result `rebased` → stack cleared, B at Build with the
  note; `reset` → `kept` in the note; `failed` → held, item to the owner; unstacked: only the note), `replace` (valid
  ref → edge A→R with A's kind; invalid or cycle → refused), `cancel` (cascade).
- Limits: Ada `cancel` with `card.cancel=recommend` refused; 4th Ada cancel for one A refused (`mass_cancel`); `drop`/
  `replace` with `card.order=recommend` refused; `rebuild` with `card.move=recommend` refused; owner accepted always.
- `orderGateRefusal` returns `dependency_decision_open`; supersede on reopen A, edit B's deps, cancel B.
- Regression: `workability`, `build-ahead-stack`, order-gate, CEO policy, tester-loop, needs-split, cancel tests green.

Runner unit (`apps/runner/test`): `rebuildWithout` on a temporary repo (A: a1, a2; B built on a2 with b1, b2): branch
becomes `origin/working` + b1' + b2', `merge-base --is-ancestor a2` false; conflict → reset and backup ref, `kept`
listed; `executeCompletion` with `excludedCommits` refuses a branch containing a2.

Web unit: `DependenciesPanel` lines (waiting / decision / decided / old-cancelled), elapsed text,
`DependencyCancelledSummary`.

Integration (left for the tester): A ← B (`code`, B built on A's branch). Cancel A, B waits for Ada, answer
`rebuild`: B's branch has none of A's commits and B goes through Build, review and test again.

## 7. Risks

- **Coupling to GWP-611/612 predicates.** `awaitedOf` calls their TS mirrors (`dependencyHoldsStage`, `stackExempt`)
  and adds a TS mirror of `stackFreshSql`; the matrix test keeps them equal.
- **Restack vs rebuild races.** `stackPass` skips cancelled bases, so it never competes with `card.rebuild`; the
  rebuild result is ignored when B's `stack_base_sha` no longer equals `withoutSha`.
- **Patch-equivalent commits** (hand cherry-picks) are not caught by the ancestry guard. Accepted.
- **Workstation offline** during a rebuild: B shows `update` until the runner answers; 30 minutes → failed → owner.
- **Size:** server, shared, runner and web, about 900–1200 changed lines with tests. Already marked large.

## 8. Assumptions about GWP-611 / GWP-612 / GWP-603, checked after they landed

1. **Held.** GWP-611 stores `card_dependencies.kind` (NOT NULL DEFAULT 'code', so "null" never occurs), returns
   `CardDto.dependencies[].kind`, keeps kinds across `CardUpdated` (now a diff, with `dependencyKinds` for new or
   changed edges) and holds `order` edges only at Finalize through `holdsAtStageSql` / `dependencyHoldsStage`, with
   `actsAs` turning `order` into `code` on a workflow that cannot build ahead. The design uses these names.
2. **Partly wrong; revised.** GWP-612 records `stack_base_card_id`, `stack_base_sha` (updated on each restack) and
   `stack_chain` on `cards`, but **no stale timestamp**: "base moved" is derived, and only a requested update has a
   time (`stack_restack_pending_at`). Build-ahead allows **several** open `code` dependencies on one chain. Revised:
   4.4 reads `builtOnSha` from the stack record including the chain (`viaCardId`), 4.7 derives `update` / `review`
   from the stack predicates with `stack_restack_pending_at` or the card since, 4.9 covers chains. GWP-612 already
   holds a stacked card whose base is cancelled and refuses its landing; the promised `resolveStackEvents` /
   `stackState` did not land, so this card builds the rebuild itself (4.6) and the wait display (4.7).
3. **Partly wrong; revised.** The restack primitive exists (`card.restack`, `restackCard()` in `git/restack.ts`, with
   `from` and `onto: working`), but its server side refuses a cancelled base (`restackTarget` null) and its conflict
   path keeps the base's commits. Revised: new command `card.rebuild` wraps `restackCard()` and adds the
   reset-with-backup on conflict, the ancestry verification and its own result handler; it reuses GWP-612's
   `CardRestacked` projection to unstack B and send it to Build.
4. **Held.** GWP-603 added `card.order` (default recommend); `drop` and `replace` check it.

## 9. Recommendation

Build as designed. Owner decisions in this design:

- (a) The Settings health page is not changed (3.3).
- (b) Ada decides these items without a cited ledger entry (4.5).
- (c) An open decision holds every stage, planning included (4.3).
- (d) With the default policy Ada decides only `rebuild`; `drop`, `replace` (`card.order`) and `cancel` (`card.cancel`)
  reach the owner as her recommendation (4.5).
