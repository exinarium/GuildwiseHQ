# GWP-603: Ada sets, changes and removes the order between cards (also in a batch)

Status: design, for the owner's approval before build.
Group: card-order (GWP-603, GWP-611, GWP-613). This card goes first: GWP-611 changes the same table and projection.

## 1. The question

Ada (the CEO agent) must be able to:

1. add an order between two cards (A waits for B), change it (A waits for C instead of B) and remove it;
2. file several cards in one action with their order, by batch position or by the ref of an existing card. Either all of it is created or none of it is;
3. be refused, with a reason, when the order would make a cycle or make a card wait for itself;
4. have every change show in both card threads (Ada as author), in the dependencies panel, and in the server's verdict on which cards are blocked;
5. be gated by her involvement level like her other actions.

The card says to use the existing card-dependency model only. Orders the owner sets must follow the same rules.

## 2. Findings (what exists today)

### 2.1 Storage and the event

- `card_dependencies (card_id, depends_on_card_id)`, PK on the pair, `CHECK (card_id <> depends_on_card_id)` (`apps/server/migrations/0007_cards.sql:58`). "card_id waits for depends_on_card_id."
- It is only written by projections (`apps/server/src/projections/cards.ts`):
  - `CardCreated.dependencies` inserts the edges (L309);
  - `CardUpdated.changes.dependencies` **deletes every edge of the card and inserts the new set** (L338-345).
- `CardUpdated` writes a `card_activity` row "Edited dependencies" with the event actor (`recordActivity`, L62). Inside a CEO action the actor is Ada: `withActingAgent` (`eventstore/acting.ts`) turns the user actor into the CEO agent.
- Every card event runs `releaseHeldDesigns` (`projections/index.ts` RELEASES_HELD_DESIGNS), so removing an order already frees a held design.

### 2.2 Writers and their rules (they disagree today)

| Path | Self | Same project | Cycle | Card state |
|---|---|---|---|---|
| `createCardIn` / `patchCardIn` -> `assertDependencies` (`commands/cards.ts:158`) | refused on patch only | yes | **no check** | patch: draft or queued + unclaimed only (`editRefusal`, a "heavy edit") |
| BA intake `resolveDependencies` + `dependencyCycle` (`commands/intake.ts:261,273`) | via patch | yes (by ref) | checked only at `specifyDraft`, after the fact | drafts of the intake |
| Agent `aom block --on dependency` -> `cardDependRpc` (`commands/card-facts.ts:163`) | yes | yes | yes (append, then `dependencyCycle`, then throw to roll back) | any open card; **add only** |
| `spec-card.ts` split (L523-591) | n/a | yes | no | rewires the edges when a card is split |

`dependencyCycle` returns the *set* of cards it walked, not the path, so it cannot say which cards form the cycle.

### 2.3 Readers

- Dispatcher (`dispatcher/candidates.ts:244-262`): a card waits while a dependency has not **landed** (`landedSql`: done, cancelled, or `merged_into_working_at`), at every stage except `planning`. The design stage waits only when it would have to cut a branch, and the read-only design exception lets an architect start anyway on a capable runner. An investigation-only card always waits.
- `dependencyStates` (`dispatcher/dependencies.ts`) feeds the card DTO (`queries/cards.ts:143,199`), the brief, `aom card facts`, shift outcomes and the move notice (`commands/cards.ts:905`).
- **Workability** (`queries/workability.ts`) does **not** know about orders. A queued card that waits for an unlanded card is reported `ok` (or "busy" after 10 minutes). The board shows it as workable while it never moves.
- `ceo/detectors.ts:213 detectUnclaimed` raises an `unclaimed` wake for every queued card that is older than 30 minutes and has a non-ok workability verdict. If workability starts reporting order waits and nothing else changes, every waiting card turns into an `unclaimed` wake. That runs against goal 5 of the parent (719 of about 1,260 wakes were `unclaimed`).
- `ceo/snapshot.ts:113` already lists held designs as "not stuck"; `ceo/actions2.ts:128` refuses to release a held design.

### 2.4 Ada's actions and the gate

- Actions are `ActionDef`s registered in `ceo/registry.ts` (ACTIONS ... ACTIONS12). Names live in `packages/shared/src/ceo/ipc.ts CEO_ACTIONS`, not in `api/ceo.ts`. Classes and default modes are in `packages/shared/src/ceo/policy.ts`.
- The runner needs no change: `aom ceo act <name> --flag v` forwards every flag as a camel-cased param (`apps/runner/src/aom/aom-cli.ts ceoParams`). A repeated flag becomes an array. `aom ceo draft-cards --file` sends the JSON array as it is.
- The gate is `runAction` in `ceo/engine.ts`. It applies `evaluatePolicy` to the **effective** policy, which is `applyInvolvement(storedPolicy)` (`ceo/state.ts:65`). The involvement level reaches a class only through `INVOLVEMENT_WRITES` (`packages/shared/src/ceo/involvement.ts:167`). Example: `ci.fix_card` is `decide` at Check-ins and Hands-off, and at Hands-on it keeps its stored mode. `operatorGate` (`shared/ceo/operator.ts`) gates only the operator loop's own server-side acts. It is not on the path of an `aom ceo act` call, so nothing in this card changes it.
- At Hands-on the involvement-written rows are the identity. The DEFAULT policy mode is what applies there.
- `draft-cards` (`ceo/actions3.ts:34`) creates up to 10 drafts in one `withAppendTx`, so it is already all-or-nothing. It takes no order yet.
- Undo: an action returns an `inverse`, and `ceo/commands.ts runInverse`/`pre` runs it as the owner. `priority` is the model to follow (precondition on the current value).
- Ada authors card thread entries with `cardMessage(card, { kind: 'agent', agentId: env.agentId }, 'comment', text, { viaCeo: true })` (`ceo/actions.ts:688`).
- `chat/ceo-turns.ts:263 BOARD_ACTIONS` lists the actions that count as "the turn used the board", so the turn gets no automatic off-board job entry.

### 2.5 Things the card names that need no change

- `runner-gateway/brief.ts` `type Order` (L1439) is a **standing order** (`{ title, body }` for DevOps briefs) and has nothing to do with card order. No change there. The briefs already show dependencies through `dependencyStates` (L443).
- `apps/web` has no editor for dependencies. Owners set them through the API (`PATCH /cards/:id`, the BA, agents) or by asking Ada.
- `packages/shared/src/api/ceo.ts` holds REST DTOs. The action names are in `ceo/ipc.ts`.

## 3. Options

### 3.1 Where the rules live

- **A. One order module used by every writer (recommended).** A new `apps/server/src/commands/card-order.ts` holds the rules (self, same project, closed card, cycle with its path) and the one function that writes a change (the event plus the thread notes). `assertDependencies`, `cardDependRpc`, the intake and Ada's actions all call it. Owner and Ada orders then follow the same rules by construction.
- B. Copy the checks into the CEO actions. This is quicker, but the owner path stays without a cycle check and the four writers keep drifting apart. Rejected.

### 3.2 How Ada names the change

- **A. Three actions `depend-add`, `depend-change` and `depend-remove` under one new class `card.order` (recommended).** Each action has its own describe text and its own undo. The `--on` flag mirrors the agents' `aom block --on dependency`. "order" is not used in the action names, because `propose-order`, `activate-order` and `invoke-order` already mean *standing orders* to Ada.
- B. One action `set-dependencies --card A --on B,C` that replaces the whole set. Simpler, but "change" and "remove" become error-prone (forget one ref and an order is dropped silently), and the thread note cannot say what changed. Rejected.

### 3.3 Who set an order (the panel)

- **A. Record, per order, who set it and when (recommended).** Add nullable `added_by_kind`, `added_by_id` and `added_at` columns to `card_dependencies`. The projection fills them from the event actor and keeps them for orders that did not change. The DTO and panel show "set by Ada · 24 Dec". GWP-613 ("since when a card waits") can reuse `added_at`. Cost: one small migration, and the projection writes a diff instead of delete-all.
- B. No provenance: the panel just lists the orders and "Ada" appears only in the threads and the activity log. Cheaper, but the panel cannot show "the order set by Ada" (test plan). Kept as the fallback if the owner wants a smaller change.

### 3.4 The batch

- **A. Extend `draft-cards` with `dependsOn` per card (recommended).** It is already the multi-card action and already one transaction.
- B. A new `file-cards` action. It duplicates `draft-cards` for no gain. Rejected.

### 3.5 What "blocked" means on the board

- **A. Workability reports `level: 'blocked'` with a new `waitsFor` field (recommended).** The reason reads "Blocked: waits for GWP-3 to land (...)" and there is no hire link. `detectUnclaimed` skips verdicts that carry `waitsFor`, because the wait is a state Ada already knows and not news.
- B. `level: 'waiting'` (amber). This is closer to the meaning, but the acceptance criterion says "reported blocked". The owner may choose this one instead (question Q2).

## 4. Recommendation and design

### 4.1 Shared (`packages/shared`)

1. `ceo/ipc.ts CEO_ACTIONS`: add `'depend-add'`, `'depend-change'`, `'depend-remove'`, each with a one-line doc comment like its neighbours.
2. `ceo/policy.ts`:
   - add `'card.order'` to `ACTION_CLASSES` (after `card.specify`);
   - `CLASS_LABEL['card.order'] = 'Set, change or remove the order between cards'`;
   - `DEFAULT_CEO_POLICY.classes['card.order'] = recommend`. That default is the Hands-on value. Existing orgs get it through `withNewClasses`.
   - Do **not** add it to `UNTRUSTED_RECOMMEND` or `HARD_NEVER`. An order changes neither rights, money, secrets nor production. It is fully undoable and does not widen what Ada may do.
3. `ceo/involvement.ts INVOLVEMENT_WRITES`: add a level-only row next to `ci.fix_card`:
   `{ kind: 'class', key: 'card.order', value: (inv) => (isLoose(inv) ? 'decide' : null) }`.
   - Hands-on: the stored mode (default `recommend`). In a wake this becomes a recommendation on the Desk. In the owner's own chat it becomes an inline Approve / No card.
   - Check-ins and Hands-off: `decide`.
   - A stored `never` is never lifted (existing rule in `involvementGovernedRows`), so the call is refused.
   The ordinary policy rules and `involvementOf` stay the only gate. No bypass is added.
4. `api/board.ts WorkabilitySchema`: add `waitsFor: z.array(z.string()).optional()`, the refs of the unlanded cards this card waits for.
5. `api/cards.ts` CardDto `dependencies[]`: add
   `addedBy: z.object({ kind: z.enum(['user','agent','system']), name: z.string().nullable() }).nullable().optional()` and `addedAt: IsoTime.nullable().optional()`.
6. `prompt/ceo.ts CEO_CLI_HELP`: one line for Ada, for example:
   `depend-add --card <REF> --on <REF> [--on <REF>]... (the card waits until those cards have landed); depend-change --card <REF> --from <REF> --to <REF>; depend-remove --card <REF> --on <REF>; draft-cards items take "dependsOn": [<1-based position in the file> | "<REF>"]`.
   Update the prompt golden or snapshot test, if there is one.

### 4.2 Server: one order module (`apps/server/src/commands/card-order.ts`, new)

```ts
/** A path that closes a cycle, e.g. ['GWP-5','GWP-3','GWP-4','GWP-5'], or null. Pure: unit-testable without a database. */
export function findOrderCycle(edges: ReadonlyMap<string, readonly string[]>, start: string): string[] | null;

/** Every order among the project's cards (card -> prerequisites), for the cycle check. */
export async function projectOrderEdges(db: Queryable, projectId: string): Promise<Map<string, string[]>>;

/**
 * The rules every writer shares (owner PATCH/create, BA intake, agent `aom block`, Ada).
 * Throws badRequest('invalid_dependency', <reason>) on self, another project, an unknown card, or a cycle.
 * `next` replaces the card's current prerequisites; for a new card pass selfId undefined (no cycle possible).
 */
export async function assertOrder(db: Queryable, projectId: string, cardId: string | undefined, next: string[], extraEdges?: Map<string, string[]>): Promise<void>;

/**
 * Writes one change of a card's prerequisites: one CardUpdated{dependencies: next} on the card, and a thread note on the
 * waiting card and on every prerequisite that was added or removed, authored by `author`. Calls assertOrder first.
 * Returns { added, removed } (ids) so callers word their message and undo.
 */
export async function changeCardOrderIn(ctx: Ctx, tx: Tx, input: {
  card: Row; next: string[]; author: { kind: 'agent'; agentId: string; name: string } | { kind: 'user'; userId: string; name: string };
  actor?: AppendInput['actor']; note?: string;
}): Promise<{ added: Row[]; removed: Row[] }>;
```

Rules (refusal texts are part of the spec; keep them plain):

- **Self**: `"<A> cannot wait for itself"`.
- **Another project, or unknown**: `"<X> is not a card of <PROJECT>: an order joins cards of one project"`.
- **Cycle** (computed **before** anything is appended, on the project's edges with the card's edges replaced by `next`, plus `extraEdges` for a batch): `"<A> cannot wait for <B>: <B> already waits for <A> (<B> -> <C> -> <A>), so neither could ever start. Nothing was changed."`
- **The waiting card is closed** (done or cancelled): `"<A> is <status>: orders are set on open cards"`.
- A prerequisite that is done or cancelled is allowed. The message adds "(already landed: it holds nothing)". This matches `cardDependRpc` today.
- A claimed waiting card is allowed, like `aom block` today. The running shift is not stopped; the order applies from the card's next claim, and the message says so.

Thread notes (`cardMessage`, kind `comment`, data `{ order: { waiting: A, on: B, op } , viaCeo: true }` when Ada):

- on A: `"<Author> set the order: <A> waits for <B> (<title>) until it has landed."` / `"... no longer waits for <B>."` / `"... now waits for <C> instead of <B>."`
- on B (and C): `"<Author> set the order: <A> (<title>) waits for this card."` / `"... no longer waits for this card."`

Callers moved onto it, with no change in what they accept except the new cycle refusal:

- `commands/cards.ts assertDependencies` -> `assertOrder` (keeps `editRefusal` for the owner's PATCH, see 4.6).
- `commands/card-facts.ts cardDependRpc`: compute `next = [...existing, dep]`, call `changeCardOrderIn` with the agent as author. Remove the append-then-throw `DependencyCycleError` dance. Same messages. The existing tests in `design-before-landing.test.ts`, `question-dependency.test.ts` and others must stay green.
- `commands/intake.ts`: `updateDraft` goes through `patchCardIn`, so it gains the check automatically. Keep `dependencyCycle` for `specifyDraft` as it is (a defensive re-check), or reimplement it on `findOrderCycle`. Either way its callers keep working.
- `spec-card.ts` split rewiring: no change (it rewires around a card being replaced and cannot add a cycle). Its tests must still pass.

### 4.3 Projection and migration (provenance, option 3.3 A)

- Migration `apps/server/migrations/<next>_card_dependency_provenance.sql` (the next free number, currently 3070):
  ```sql
  ALTER TABLE card_dependencies
    ADD COLUMN added_by_kind text,           -- 'user' | 'agent' | 'system', NULL for orders older than this column
    ADD COLUMN added_by_id   uuid,
    ADD COLUMN added_at      timestamptz;
  ```
- `projections/cards.ts`:
  - `CardCreated`: insert with `(e.actor.kind, e.actor.id, e.createdAt)`.
  - `CardUpdated` with `changes.dependencies`: replace the delete-all and insert-all with a diff, so unchanged orders keep who set them:
    `DELETE FROM card_dependencies WHERE card_id=$1 AND NOT (depends_on_card_id = ANY($2::uuid[]))`, then
    `INSERT ... VALUES (...) ON CONFLICT (card_id, depends_on_card_id) DO NOTHING`.
  - The result stays a pure function of the events, so `projections:rebuild` gives the same table. No `SAVED` entry is needed.
- `dispatcher/dependencies.ts dependencyStates`: also select `d.added_by_kind`, `d.added_by_id` and `d.added_at`, and resolve the name (agents.name or users.display_name) in the same query with LEFT JOINs.
- `queries/cards.ts toCardDto`: map them into `addedBy` and `addedAt`. `routes/public-api/project-dto.ts` stays as it is (it picks its own fields).

GWP-611 adds a `kind` column to the same table and touches the same projection. It builds on this diff projection. I record GWP-611 as waiting for this card so the group builds them in that order.

### 4.4 Ada's actions (`apps/server/src/ceo/actions13.ts`, new; register `ACTIONS13` in `ceo/registry.ts`)

Params (zod, local like `actions3.ts`):

```ts
const Ref = z.string().trim().min(1).max(40);
const AddP    = z.object({ card: Ref, on: z.union([Ref, z.array(Ref).min(1).max(10)]) });   // --on repeatable
const ChangeP = z.object({ card: Ref, from: Ref, to: Ref });
const RemoveP = z.object({ card: Ref, on: Ref });
```

Common `prepare` (reads only):

- `cardOf(pool, env, p.card)`, else `refuse('card X not found')`. Subject: `{ subjectKind: 'card', subjectId: A.id, subjectLabel: 'A title' }`. The engine's paused-project check and the per-subject limits then work as for other card actions.
- Resolve every ref in A's project. Check the rules of 4.2 against the current edges and return `refuse` with the reason when one fails. This gives a refusal before the policy step, so a doomed call never becomes a recommendation.
- `depend-add`: refuse `"A already waits for B"` when the order exists. `depend-remove`: refuse `"A does not wait for B"` when it does not. `depend-change`: `from` must exist, `to` must not exist and must not be A.
- `data: { card, before: currentIds, next: nextIds }`.

`execute`:

- `withAppendTx(pool, tx => changeCardOrderIn(ctx, tx, { card: fresh row FOR UPDATE, next, author: { kind: 'agent', agentId: env.agentId, name: env.agentName } }))`. Re-check inside: the rules run again in the transaction, so a race refuses cleanly.
- `env.ctx.services.dispatcher.trigger()` when an order was removed, because the card may be workable now.
- Message examples: `"GWP-5 now waits for GWP-3; it starts once GWP-3 has landed."`, `"GWP-5 no longer waits for GWP-3."`. Mention when A is claimed (see 4.2).
- `result: { cardId, before: refs, after: refs }`.
- `inverse: { kind: 'inverse', action: 'depend-restore', params: { card: A.id, dependencies: beforeIds }, preconditions: { dependencies: nextIds }, label: 'Put the order of GWP-5 back' }`.
- `cls: 'card.order'`, `undoable: true`. `describe`: `"GWP-5 waits for GWP-3"` / `"GWP-5 waits for GWP-4 instead of GWP-3"` / `"GWP-5 no longer waits for GWP-3"`.

Undo (`ceo/commands.ts`):

- `pre('depend-restore')`: the card exists and is open, and its current prerequisite set equals `preconditions.dependencies` (as sets). Otherwise: `"the order of GWP-5 was changed again since"`.
- `runInverse('depend-restore')`: `restoreCardOrder(ctx, user, cardId, deps)`, a thin wrapper in `undo-commands.ts` over `changeCardOrderIn` with the owner as author. Add it to `OUTSIDE_TX`.

`chat/ceo-turns.ts BOARD_ACTIONS`: add the three names.

### 4.5 Batch filing: `draft-cards` with order (`ceo/actions3.ts`)

Schema: each item of `cards` gets
`dependsOn: z.array(z.union([z.number().int().min(1).max(10), Ref])).max(10).default([])`.
A **number is the 1-based position** of another card in the same file. A **string is the ref of an existing card** in the same project.

`prepare`:

- Positions must exist and not be the card's own position: `"card 2 cannot wait for itself"`, `"card 3 names position 7, but the file has 4 cards"`.
- Refs must be cards of the project (`refuse` names the unknown ones).
- A cycle among the batch positions (`findOrderCycle` on the batch graph, labelled "card 1", "card 2", ...) is refused with the path. A batch cannot make a cycle through existing cards, because no existing card can wait for a card that does not exist yet.
- **Gate**: when any card carries `dependsOn`, set `classOverride` to the **stricter** of `card.create_via_ba` and `card.order` in the effective policy (never > recommend > decide; a tie keeps `card.create_via_ba`). Put a small `stricterClass(policy, a, b)` helper in `ceo/policy.ts` or in the action. A batch with order is never allowed where either action alone would not be. A batch without order behaves as today.

`execute`, in the existing single `withAppendTx`:

1. `createCardIn` for every card, as today. The events carry Ada as actor through `withActingAgent`.
2. Map positions to the new ids and refs to ids. For every card with `dependsOn`, call `changeCardOrderIn(ctx, tx, { card, next, author: Ada })`. This writes one `CardUpdated{dependencies}` and the thread notes on both sides, including the existing prerequisite's thread.
3. Any throw (a rule found false inside the transaction, a database error) rolls back **every** card and every order. Nothing is half-created.
4. Message: `"3 draft cards created (GWP-20, GWP-21, GWP-22): GWP-21 waits for GWP-20; GWP-22 waits for GWP-21 and GWP-7."` `result` adds `orders: [{ card, on }]`.

The JSON file sent by `aom ceo draft-cards --file` already reaches the server as it is. The runner needs no change. Optional: update the `CEO_USAGE` text in `apps/runner/src/aom/aom-cli.ts` to mention `dependsOn`.

### 4.6 Owner-set orders (same rules)

- `createCardIn` and `patchCardIn` call `assertOrder`. The owner's PATCH gains the **cycle** refusal (400 `invalid_dependency` with the path) and the closed-card rule. Self and same-project were already checked.
- The owner's PATCH keeps `editRefusal` (dependencies are a heavy edit: draft or queued and unclaimed). That rule is about editing card *content* while an agent works on it. Changing it would also change what the BA and the public API may do mid-shift. An owner who wants to change the order of a running card asks Ada in chat: in an owner turn the action runs at once (Check-ins, Hands-off) or as an inline confirmation (Hands-on). This is stated here so the owner can choose otherwise (Q3).
- The owner's PATCH writes no thread note today and the change shows in the activity log. Add the same thread notes as Ada's (author: the owner) by routing `patchCardIn`'s dependency change through `changeCardOrderIn`'s note builder. Then every order change, by anyone, shows in both threads.

### 4.7 Blocked and workable (`queries/workability.ts`, `ceo/detectors.ts`)

- `dispatcher/dependencies.ts`: add a TS mirror of the dispatcher's stage rule:
  ```ts
  /** Whether the dependency gate holds this card at its current stage (dispatcher/candidates.ts, without the per-runner
   *  read-only design exception: a design stage that could run read-only is not reported as waiting). */
  export function orderHoldsStage(c: { stage: string; repo_id: string|null; worktree_path: string|null;
    worktree_card_id: string|null; investigation_only: boolean|null }): boolean
  ```
  It holds when `stage !== 'planning'` and either the stage does not start with `investigate`, or the card is investigation-only with a repo and no worktree. Add a comment in `candidates.ts` pointing at it, so a change to one updates the other.
- `cardWorkability`: one extra query for the open cards: `SELECT d.card_id, dc.ref FROM card_dependencies d JOIN cards dc ... WHERE d.card_id = ANY($1) AND NOT landedSql('dc') ORDER BY dc.number`. In `judge`, **first** (before the hiring checks, since nothing moves until the order clears), when `orderHoldsStage(c)` and there are unlanded refs:
  `return { ok: false, level: 'blocked', reason: 'Blocked: waits for GWP-3 to land (an order set on this card). It moves on its own when GWP-3 lands or the order is removed.', waitsFor: ['GWP-3'] }`, with no `hire`.
  The `last_rejection` override stays below a `blocked` verdict, as today.
- `detectUnclaimed`: `if (!v || v.ok || v.waitsFor?.length) continue;`. An order wait is a known state, so it raises no wake (parent goal 5). A card the order released and nobody takes still raises one as before.
- The card becomes workable as soon as the prerequisite lands (status, or merge) or the order is removed, because workability is computed at read time. The web refetches the card and board on card events, and both are card events.
- Optional, small: `ceo/snapshot.ts` lists queued cards that wait for an order under the held-designs section ("not stuck: do not reassign or nudge"). This also helps parent goal 5.

### 4.8 Web (`apps/web/src/components/DependenciesPanel.tsx`)

- Per line, after the title, a muted `"set by <name> · <date>"` when `addedBy` is present (`data-testid="dependency-set-by"`). Orders older than the migration show nothing.
- `WorkabilityWarning` needs no change: it already renders the red reason without a hire link when `hire` is absent.
- `apps/web/src/mocks/db.ts`: add the optional fields where the mock builds dependencies, if its types require them.

### 4.9 Docs

- `docs/USER-GUIDE.md`, the Ada/CEO actions section: the three actions, `dependsOn` in `draft-cards`, the refusals, and what each involvement level does (Hands-on: recommends; Check-ins and Hands-off: decides; `never` refuses).
- `docs/ARCHITECTURE.md`, near the CEO verbs (around L1454): the `card.order` class and the shared order module.

## 5. Acceptance criteria -> design -> tests

| AC | Design | Test (builder writes; file names are suggestions) |
|---|---|---|
| Ada adds, changes and removes an order; it shows in the panel and in both threads with Ada as author | 4.2 `changeCardOrderIn`, 4.3 provenance, 4.4 actions, 4.8 panel | `apps/server/test/ceo-card-order.test.ts`: add, change and remove through `act(r, shiftId, 'depend-add', ...)` etc.; assert `card_dependencies` rows, `added_by_kind='agent'` and Ada's id, `thread_messages` on **both** cards with `author_agent_id = Ada`, the card DTO `dependencies[].addedBy.name === 'Ada'`; undo restores the previous set; a stale undo is refused. `apps/web/src/test/dependencies-panel.test.tsx`: a dependency with `addedBy {kind:'agent', name:'Ada'}` renders "set by Ada" |
| A batch with order by position or by existing ref is created together, or nothing on error | 4.5 | same server file: 3 cards with `[ [], [1], [2, '<existing ref>'] ]` -> 3 cards, 3 orders, notes on the existing card; a batch with a position cycle, a self position, an unknown ref, or an out-of-range position -> refused and `cards` count unchanged; a failure forced inside execute (for example, the existing ref's card cancelled between prepare and execute, or a stubbed failure) -> no card created |
| A cycle or self wait is refused with a reason | 4.2 rules, used by every writer | unit: `findOrderCycle` (self loop, 2-cycle, 3-cycle with the path, a diamond is not a cycle) in `apps/server/test/card-order.test.ts`; server: Ada add -> cycle refused naming the path; owner `PATCH /api/cards/:id {dependencies}` making a cycle -> 400 `invalid_dependency`; `aom block --on dependency` (cardDependRpc) cycle still refused with the old wording |
| A card whose prerequisite is not done is reported blocked; workable when the order is removed or the prerequisite is done | 4.7 | `apps/server/test/workability.test.ts` (extend): a queued build-stage card waiting for an open card -> `level 'blocked'`, `waitsFor` holds the ref; after `depend-remove` -> no order verdict; again after the prerequisite is done -> workable; a `planning` card and a design card that could run read-only -> not reported. `detectUnclaimed` skips a `waitsFor` verdict (a detector test, or the same file) |
| Refused when her involvement level does not allow it | 4.1 (3), 4.5 gate | `ceo-card-order.test.ts`: Hands-on (default) -> `recommended` and no row written; Check-ins and Hands-off -> executed; `card.order` stored `never` -> `refused` at every level; `draft-cards` with `dependsOn` and `card.order: never` -> refused, the same batch without `dependsOn` -> created. Shared unit: `applyInvolvement` sets `card.order` to `decide` at Check-ins and Hands-off and leaves it at Hands-on (`packages/shared` involvement tests) |

Regression checks: `question-dependency.test.ts`, `design-before-landing.test.ts`, the `spec-card` split tests, a new test for `draft-cards` without `dependsOn` (no server test covers it today), the `ceo-authority` web test (a new class row appears), any shared test that compares `CEO_ACTIONS` with the registry, and the CEO prompt golden.

## 6. Risks

- **Wake noise**: reporting order waits without the `detectUnclaimed` skip would multiply `unclaimed` wakes. The skip is part of this card (4.7).
- **Rule drift between the dispatcher's SQL and `orderHoldsStage`**: keep the two side by side with cross-referencing comments, and pin the stage cases in the workability test.
- **Projection change** (diff instead of delete-all): replay must give the same rows. A rebuild test that replays a create, add, change and remove sequence and compares `card_dependencies` covers it.
- **Owner PATCH now refuses cycles**: a client that relied on writing a cycle (none known) would now get a 400. That is the point of the rule.
- **Group overlap**: GWP-611 (dependency kind) and GWP-613 (wait reason and since) change the same table, workability and DTO. Building 603 first and recording GWP-611 as waiting for it avoids conflicting migrations. `waitsFor` and `added_at` are meant to be extended by them.
- **Size**: shared, server (new module, two new action modules or edits, migration, projection, workability, detectors, undo), web and tests, which is well over 200 changed lines. Recorded as large.

## 7. Questions for the owner (the design goes to you before build)

- **Q1 - Hands-on behaviour.** At Hands-on the recommended default is that Ada *recommends* an order change (a Desk recommendation from a wake, or an inline Approve / No in your chat). At Check-ins and Hands-off she decides. Setting the class to "Never" refuses it everywhere. Alternative: `decide` at every level, like `priority` and `move`.
- **Q2 - How an order wait looks on the board.** Recommended: red "Blocked: waits for GWP-3 ..." (the acceptance wording). Alternative: amber "Waiting: ...".
- **Q3 - Your own edits on a running card.** Recommended: keep the API edit rule (draft or queued only) and change the order of a running card through Ada. Alternative: let the owner's PATCH change dependencies on any open card, as Ada and agents can.
- **Q4 - "Set by" in the panel** (3.3 A) adds a small migration. Fallback B drops it and shows the author in the threads only.

Card 70 (DevOps repair): this card uses none of its code, so no dependency is recorded for it here. If the owner wants the label order kept, the BA can record it once card 70's GWP ref is known.
