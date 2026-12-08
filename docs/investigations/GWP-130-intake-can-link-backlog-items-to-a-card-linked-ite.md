# GWP-130: Intake links backlog items to a card; linked items drop when the card finishes

## Question

How should a draft card created or edited through intake (`card.create` / `card.update`) carry links to open backlog
items, so that the items are dropped automatically when the card finishes (including after a split), are left open
when the card is cancelled, and every drop is recorded with the card reference?

## Findings (current code, working branch `1735e81a`)

- **Backlog** (`apps/server/src/commands/backlog.ts`, `projections/backlog.ts`, `packages/shared/src/backlog/index.ts`,
  `packages/shared/src/events/backlog.ts`). Item statuses are `open | done | dropped`. `done` is set only by Send to BA
  (`BacklogItemSent`, columns `card_id` / `card_ref`). `dropBacklogItem` = `loadItem` + `assertManager` + `assertOpen` +
  `BacklogItemDropped { itemId }` with the user as actor. There is no link between an item and a card other than the
  Send-to-BA columns. Table `backlog_items` (migration `2320_backlog_items.sql`) is a projection table (truncated on
  rebuild, listed in `projections/index.ts` around line 334, purged with the project in `projections/projects.ts:52`).
- **Intake** (`apps/server/src/commands/intake.ts`). `card.create` → `createDraft`, `card.update` → `updateDraft`, both
  inside one `withAppendTx`. Both are reached through `intakeRpc` (chat intake, `runner-gateway/handlers.ts:2013`) and
  through `baTaskRpc` (batch intake, `ba-tasks.ts:276`), so one change covers both. Drafts are validated by
  `CardDraftSchema` / `CardDraftPatchSchema` (`packages/shared/src/intake/index.ts`). The runner's `aom card create|update`
  passes the JSON straight through (`apps/runner/src/aom/aom-cli.ts` ~line 593), so **no runner change** is needed. The
  BA learns the draft keys from `packages/shared/src/prompt/chat.ts` (lines ~133 and ~211).
- **Split** (`apps/server/src/commands/spec-card.ts`). Every split (BA scoping split and needs-split) goes through
  `applySplit`: `planSplit` (no writes) → under `SAVEPOINT spec_split` create each child with `createCardIn` → move
  downstream dependencies → `cancelCardIn(parent, { cause: 'split', childCardIds })`. The children exist before the
  parent is cancelled.
- **Where a card finishes.** `cards.status` becomes `done` in several projectors: `CardFinalized` (toStage `done`),
  `QaPassed` / `QaSkipped` (after manual QA), `StageCompleted` to a terminal stage, and manager moves. These events are
  appended from at least ten command sites (`finalize.ts`, `ba-finalize.ts`, `qa.ts`, `shifts.ts`, `approval.ts`,
  `subworkflows.ts`, `test-environments.ts`, `design-size.ts`, `dispatcher/bottleneck.ts`, `cards.ts`). **Cancel** is
  `CardCancelled`, appended by `cancelCardIn` (`cards.ts:1135`) and by project archive (`projects.ts:949`).
- **Event store hooks** (`apps/server/src/eventstore/pg-event-store.ts`). Two kinds exist: *interceptors* (run in the
  append transaction **before** the events are stored and projected, so they cannot see the resulting card status) and
  *subscribers* (run **after commit** via the notifier; the notifier starts at `maxSeq()` on boot, so events committed
  just before a crash are never delivered: lossy). Nothing runs in the transaction after projection.

## Options

### Persistence

| Option | Verdict |
|---|---|
| A field on the item (`linked_card_id`) | Rejected: a split gives one item several cards. |
| Reuse `backlog_items.card_id/card_ref` | Rejected: they mean "became this card" (Send to BA, status `done`); mixing meanings breaks the Backlog page and the CEO report. |
| **New projection table `backlog_item_cards (item_id, card_id)` fed by new backlog events** | **Chosen.** Many-to-many, replay-safe, additive. |

### Triggering the drop

| Option | Pros | Cons |
|---|---|---|
| 1. Call a helper at every finish/cancel command site | In the same transaction | 12+ sites, easy to miss a new one; manual QA and terminal-stage paths are subtle. |
| 2. Subscriber (like `registerHrHook`) + periodic sweep | Existing pattern, no store change | After commit, so not atomic; lossy across restarts without a sweep; tests need `notifier.flush()`. |
| 3. Interceptor | In the transaction | Runs before projection: would have to re-implement "does this event make the card done" for every event type. |
| **4. New post-projection reactor hook in `PgEventStore`** | In the same transaction as the event that ended the card; covers every current and future path because it reads the projected `cards.status`; ~15 lines in the store | A small change to the event store. |

**Recommendation: option 4.** It is the only one that is both atomic and path-independent. It is a small, generic
addition next to `intercept()`, and rebuilds are unaffected (reactors run on live appends only; the events they write are
stored like any other).

## Design

### 1. Events (`packages/shared/src/events/backlog.ts`), all on stream `backlog-<itemId>`, project scope

```ts
defineEvent('BacklogItemLinked', z.object({ itemId: Id, cardId: Id, cardRef: z.string() })),
defineEvent('BacklogItemUnlinked', z.object({
  itemId: Id, cardId: Id, cardRef: z.string(),
  /** removed: card.update; card_cancelled: the card was cancelled; card_split: the parent of a split was cancelled. */
  reason: z.enum(['removed', 'card_cancelled', 'card_split']),
})),
// Existing event, two NEW OPTIONAL fields (old events still parse):
defineEvent('BacklogItemDropped', z.object({ itemId: Id, cardId: Id.optional(), cardRef: z.string().optional() })),
```

Register the two new types wherever event types are listed (the `ev<...>` union in `projections/backlog.ts`, the
events index, and any web invalidation map in `apps/web/src/ws/invalidate.ts` that lists `BacklogItem*`).

### 2. Migration (next free number, e.g. `apps/server/migrations/3037_backlog_item_cards.sql`)

```sql
-- Links between backlog items and the cards that will close them (BacklogItemLinked/Unlinked projection).
-- No foreign keys into projection tables (a rebuild truncates them).
CREATE TABLE IF NOT EXISTS backlog_item_cards (
  item_id    uuid NOT NULL,
  card_id    uuid NOT NULL,
  org_id     uuid NOT NULL,
  project_id uuid NOT NULL,
  card_ref   text NOT NULL,
  linked_at  timestamptz NOT NULL,
  PRIMARY KEY (item_id, card_id)
);
CREATE INDEX IF NOT EXISTS backlog_item_cards_card ON backlog_item_cards (card_id);
ALTER TABLE backlog_items ADD COLUMN IF NOT EXISTS dropped_by_card_id uuid;
ALTER TABLE backlog_items ADD COLUMN IF NOT EXISTS dropped_by_card_ref text;
```

Additive only: nullable columns without defaults, no row rewrite. Existing items/cards have no links and behave as
before. Add `'backlog_item_cards'` to the rebuild table list in `projections/index.ts` (next to `'backlog_items'`) and
`DELETE FROM backlog_item_cards WHERE project_id=$1` in the project purge in `projections/projects.ts`.

### 3. Projectors (`apps/server/src/projections/backlog.ts`)

- `BacklogItemLinked`: `INSERT ... ON CONFLICT (item_id, card_id) DO NOTHING` (org/project from `e.scope`, `linked_at = e.createdAt`).
- `BacklogItemUnlinked`: `DELETE FROM backlog_item_cards WHERE item_id=$1 AND card_id=$2`.
- `BacklogItemDropped`: also `dropped_by_card_id = $x, dropped_by_card_ref = $y` (null for a manual drop).
- Link rows are **kept** after a drop (history: the item shows which card closed it). Only an explicit removal or a
  cancellation deletes a link.

### 4. Commands (`apps/server/src/commands/backlog.ts`)

**Drop, one path for people and cards.** Split the body of `dropBacklogItem` out:

```ts
export type DropBy = { kind: 'user'; user: AuthSession['user'] } | { kind: 'card'; cardId: string; cardRef: string };

/** The one drop: an Open item gets BacklogItemDropped. A person passed assertManager first; a card drop is authorised by
 *  the card finishing (system actor), and the event names the card. */
export async function dropBacklogItemIn(ctx: Ctx, tx: Tx, item: Row, by: DropBy): Promise<void> {
  assertOpen(item);
  await ctx.store.append([{
    streamId: streamId.backlog(item.id),
    event: { type: 'BacklogItemDropped', payload: { itemId: item.id,
      ...(by.kind === 'card' ? { cardId: by.cardId, cardRef: by.cardRef } : {}) } },
    actor: by.kind === 'user' ? userActor(by.user.id) : SYSTEM_ACTOR,
    scope: projectScope(item.org_id, item.project_id),
  }], { tx });
}
```

`dropBacklogItem` keeps `loadItem` + `assertManager` and then calls `dropBacklogItemIn(..., { kind: 'user', user })`.
Its behaviour does not change.

**Link / unlink.**

```ts
/** Validates every id first and writes nothing on any problem (one error listing all of them). Idempotent. */
export async function linkBacklogItemsIn(ctx, tx, card: Row, itemIds: string[], actor: Actor): Promise<void>
/** Removes links; an id that is not linked to the card is a no-op. */
export async function unlinkBacklogItemsIn(ctx, tx, card: Row, itemIds: string[], reason: 'removed'|'card_cancelled'|'card_split', actor: Actor): Promise<void>
/** Split: the parent's links on a child. Open items only; a non-open item is skipped silently (never fails the split). */
export async function copyBacklogLinksIn(ctx, tx, parent: Row, child: { id: string; ref: string }, actor: Actor): Promise<void>
```

`linkBacklogItemsIn`: dedupe; `SELECT id, project_id, status, title FROM backlog_items WHERE id = ANY($1::uuid[]) FOR UPDATE`;
collect problems: unknown ids, items of another project (do not reveal their titles), items that are `done` / `dropped`.
If any, throw `unprocessable('backlog_link_invalid', 'cannot link backlog items: <list>')` **before** any append. Then
append `BacklogItemLinked` only for ids not already in `backlog_item_cards` for this card.

### 5. Intake (`apps/server/src/commands/intake.ts`, `packages/shared/src/intake/index.ts`)

Schema (shared):

```ts
// CardDraftSchema
/** Open backlog items of the card's project that this card will close (ids from `aom ceo backlog list --json` / the draft). */
backlogItemIds: z.array(z.uuid()).max(BACKLOG_SEND_MAX).optional(),
// CardDraftPatchSchema: inherits backlogItemIds (= add, idempotent) and adds
removeBacklogItemIds: z.array(z.uuid()).max(BACKLOG_SEND_MAX).optional(),
```

A malformed id fails zod ("invalid card draft: backlogItemIds.0: ..."), which is a validation error with nothing
written. An id in both lists of one patch is refused.

- `createDraft`: inside the existing transaction, right after `createCardIn` (and the existing `riskTier` patch), load
  the card row and call `linkBacklogItemsIn(ctx, tx, card, draft.backlogItemIds, agentActor(agent.id))`. A throw rolls
  back the whole transaction: **no card and no links** (the BA gets the error text through `intakeRpc`'s `errorText`).
  Add the linked refs to the reply (`{ ref, id, missing, backlogItemIds }`) so the BA can confirm.
- `updateDraft`: after `patchCardIn`, `unlinkBacklogItemsIn(..., patch.removeBacklogItemIds, 'removed', agentActor)` then
  `linkBacklogItemsIn(..., patch.backlogItemIds, agentActor)`. Same all-or-nothing rule (the transaction rolls back).
- Validation runs in the card's project (`card.project_id` = the intake's mapped project), which satisfies "same project".
- Prompt text (`packages/shared/src/prompt/chat.ts`, both `aom card create` lines, and the `aom card update` line if
  present): name `backlogItemIds` ("ids of open backlog items this card will close; they drop when it finishes") and
  `removeBacklogItemIds` for update. Update any prompt snapshot test that captures these lines.

### 6. Split (`apps/server/src/commands/spec-card.ts` `applySplit`)

After each child's `createCardIn` succeeds (inside `SAVEPOINT spec_split`):
`await copyBacklogLinksIn(ctx, tx, card, { id: made1.cardId, ref: made1.ref }, actor)`. The parent is cancelled
afterwards by `cancelCardIn(..., { cause: 'split' })`; the reactor (below) then unlinks the parent with reason
`card_split`, while the items stay linked to every child. A failure rolls back to the savepoint like the rest of the
split.

### 7. The reactor (finish and cancel), new

**Event store** (`apps/server/src/eventstore/pg-event-store.ts`):

```ts
/** Runs inside the append transaction AFTER the batch is stored and projected; may append follow-up events in `tx`. */
export type Reactor = (tx: Tx, stored: StoredEvent[]) => Promise<void>;
private reactors: Reactor[] = [];
react(fn: Reactor): void { this.reactors.push(fn); }
// in run(), after the for-loop over the batch and before pg_notify:
for (const r of this.reactors) await r(tx, stored);
```

`project()` (rebuild) does not call reactors. A reactor's own `ctx.store.append(..., { tx })` re-enters `run` (the
advisory lock is re-entrant) and runs reactors again on the follow-up batch; the backlog reactor ignores it unless it
contains card-stream events, and it is idempotent, so this terminates.

**Backlog reactor** (new file `apps/server/src/commands/backlog-links.ts`, registered in `app.ts` next to the
interceptors: `store.react(createBacklogLinkReactor(ctx))`):

1. Card ids = `payload.cardId` of stored events whose `streamId === streamId.card(payload.cardId)`. None → return.
2. One indexed query: `SELECT DISTINCT c.id, c.ref, c.status, c.org_id, c.project_id FROM backlog_item_cards l
   JOIN cards c ON c.id = l.card_id WHERE l.card_id = ANY($1::uuid[]) AND c.status IN ('done','cancelled')`.
   Normally zero rows: the cost per append is one index probe.
3. For a **cancelled** card: append `BacklogItemUnlinked` for each of its links (reason `card_split` when a
   `CardCancelled` in the batch has `cause: 'split'`, else `card_cancelled`), actor `SYSTEM_ACTOR`. Then settle each of
   those items (step 5): this covers "child 1 already finished, child 2 cancelled now".
4. For a **done** card: settle each linked item, with this card as the finisher.
5. **Settle(item)**: `SELECT * FROM backlog_items WHERE id=$1 FOR UPDATE`. Not `open` → skip, no error (dropped by
   hand, or sent). Remaining links = `backlog_item_cards JOIN cards` for the item, excluding cancelled cards. None left →
   skip: the item stays open (every card that would close it was cancelled). All remaining cards `done` →
   `dropBacklogItemIn(ctx, tx, item, { kind: 'card', cardId, cardRef })`, where the card is the one that just finished,
   or (cancel case) the remaining card with the latest `finalized_at`.
6. Post one system card message on the finishing card listing the dropped items ("Dropped backlog item(s) it closes:
   ..."). It lands on the card stream, so the reactor re-runs once and finds nothing open: idempotent.

"Finished" means `cards.status = 'done'` (finalized to done, manual QA passed or skipped, terminal stage, or a manager
closing it as done). A card that is merged but still in manual QA is not done yet, so its items drop when QA ends.

### 8. Read side and API

- `BacklogItemDto` (`packages/shared/src/backlog/index.ts`):
  `linkedCards: z.array(z.object({ cardId: z.uuid(), ref: z.string(), title: z.string(), status: z.string() })).default([])`
  and `droppedByCardRef: z.string().nullable().default(null)`.
- `backlogItemDto(r, links = [])` gets an optional second argument (other callers, `ceo/actions5.ts` included, keep
  compiling). `listBacklog` fetches links for all listed items in one query
  (`... WHERE l.item_id = ANY($1::uuid[]) ORDER BY c.number`); `getBacklogItem` and the single-item writers fetch the
  item's own links.
- `CardDto` (`packages/shared/src/api/cards.ts`): optional
  `backlogItems: z.array(z.object({ id: z.uuid(), title: z.string(), status: BacklogStatus })).optional()`, filled only in
  the card detail builder in `apps/server/src/queries/cards.ts` (next to `dependencies`), not on board lists.
- Web: `apps/web/src/pages/Backlog.tsx`: for an item with `linkedCards`, show "Closes with" + card-ref links (same
  style as the existing `cardRef` link, line ~149); for a dropped item with `droppedByCardRef`, "Dropped when GWP-12
  finished". `apps/web/src/pages/CardDetail.tsx`: a small "Backlog items" list (title + status) when `backlogItems` is
  non-empty, linking to the Backlog page. Add the new event types to the web cache invalidation if it lists backlog
  events.

## Acceptance criteria mapping

| Acceptance criterion | Where |
|---|---|
| Intake draft naming backlog items → card with the items linked; card and item show the link | §5 `createDraft` + `linkBacklogItemsIn`; §8 `linkedCards` / `backlogItems` + web |
| Closed / other-project / unknown id → validation error, no partial links | §4 validation before any append; §5 transaction rollback; zod for malformed ids |
| Card finishes → linked open items dropped, each drop records the card reference | §7 reactor → `dropBacklogItemIn` with `cardId/cardRef` on `BacklogItemDropped`; `dropped_by_card_ref` |
| Card cancelled → items not dropped, stay open | §7 step 3: unlink, settle finds no remaining links → stays open |
| Split → every child has the same links; items drop only when the last non-cancelled child finishes | §6 `copyBacklogLinksIn`; §7 steps 3 to 5 (cancelled children are unlinked and do not count) |
| Item dropped by hand before → no error on finish | §7 step 5 skips non-open items |

## Tests for the builder (apps/server, integration with Postgres)

New `apps/server/test/backlog-links.test.ts` (use the setup of `intake.test.ts` / `backlog.test.ts`):
1. `card.create` with 2 item ids → 2 `backlog_item_cards` rows; `GET` item shows `linkedCards`; card detail shows `backlogItems`.
2. Repeat link in `card.update` → no new event. `removeBacklogItemIds` → row gone, `BacklogItemUnlinked{reason:'removed'}`.
3. Invalid: dropped item, item of another project, random uuid, malformed id → `[false, ..., message]`, **no card
   created** on create, no rows / no events on update.
4. Finish the card (cover `CardFinalized` to done **and** the manual QA path `QaPassed`) → both items `dropped`,
   `BacklogItemDropped.payload.cardRef` = card ref, actor `system`, `dropped_by_card_ref` set.
5. Cancel a linked card → items open, links gone, `reason:'card_cancelled'`.
6. Split into 2 children → each child has both links, parent unlinked with `card_split`; finish child 1 → open; finish
   child 2 → dropped (cardRef = child 2). Variant: cancel child 2, then finish child 1 → dropped. Variant: finish child 1,
   then cancel child 2 → dropped at the cancel, attributed to child 1. Variant: cancel both → items stay open.
7. Drop an item by hand, then finish the card → no error, the other linked item drops.
8. `eventstore.test.ts`: a reactor runs after projection inside the transaction, sees projected state, its appends roll
   back with the transaction, and `project()` (rebuild) does not call it.
9. `intake-rebuild.test.ts`-style rebuild: links and `dropped_by_card_ref` survive a projection rebuild.
Regression: `backlog.test.ts`, `intake.test.ts`, `intake-batch.test.ts`, `needs-split.test.ts`, `spec-card-dropped.test.ts`,
`ceo-intake.test.ts`; web `apps/web/src/test/backlog.test.tsx`; shared `pnpm -r typecheck`.

## Risks and decisions

- **Event store change.** Small and generic, but every append now loops over reactors. The backlog reactor returns at
  once when the batch has no card-stream events and otherwise does one index probe. Keep it free of anything that
  could throw on unrelated data: a reactor error aborts the user's transaction. Guard with narrow queries, no assumptions.
- **Decision (from requirement 4): a cancellation can complete a drop.** When child 1 has finished and child 2 is then
  cancelled, the item drops at the cancel, attributed to child 1. Cancelling alone never drops: with no finished card
  left, the item stays open. This is the reading of "drops only after all cards it is linked to have finished; a
  cancelled card does not count".
- **A reopened card.** If a manager moves a done card back to work, items it already dropped stay dropped (drop is
  terminal today). A cancelled card that is reopened does not get its links back. Both are acceptable for this card;
  noted for the owner.
- **Send to BA of a linked item** still works (the item becomes `done`); the later finish skips it (not open).
- **Org-status interceptor**: system appends run inside the same transaction as the card event, so a suspended org
  (whose cards cannot finish) is not a concern.
- **How the BA gets ids.** Items are linked by id (uuid). The draft that names items must carry their ids (`aom ceo
  backlog list --json` prints them). Showing the project's open items in the intake context is a possible follow-up,
  not needed for the acceptance criteria.

## Assumptions about unlanded dependencies (GWP-129)

1. GWP-129 keeps `createDraft` and `updateDraft` as one `withAppendTx` each, with `createCardIn` / `patchCardIn` called
   inside it. If wrong: call `linkBacklogItemsIn` wherever the new card id is known inside the same transaction; the
   rule "validate first, roll back everything" still holds.
2. GWP-129 keeps `applySplit`'s order: children created with `createCardIn` under `SAVEPOINT spec_split`, then the
   parent cancelled with `cause: 'split'`. It may add per-child `docsNeeded` / `priority` overrides to
   `SpecCardSplitChild`; that does not touch links. If the order changes, links must still be copied before the parent
   is cancelled. Otherwise the reactor unlinks the parent, finds no remaining links, and the items stay open without
   being linked to the children.
3. GWP-129 adds no backlog fields to `CardDraftSchema` / `CardDraftPatchSchema` and does not change `intakeRpc` error
   handling (`errorText`). If it does, merge the field names: this card owns `backlogItemIds` / `removeBacklogItemIds`.
4. GWP-129's title cleanup and priority scale do not change the card ref or project, which the link uses. No impact
   expected.
