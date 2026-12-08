# GWP-115: a blocking question on a merged card parked in QA stays "Waiting on you"

## Question

`cardSettledSql` treats a merged card in `qa_steps` or `manual_qa` as settled. A blocking question raised on such a card
(typically by the QA-steps agent) is therefore never live: it lands in For your information at once, with no push and no
badge, and the release step marks it released, while the card stays `blocked` on it. How do we make a card that is
parked on an open Desk item count as live, in one place, without changing "settled" for any other card?

## Findings

### Where "settled" is decided

`apps/server/src/queries/desk-attention.ts`:

```ts
export const cardSettledSql = (c: string) =>
  `(${c}.status IN ('done','cancelled') OR (${c}.finalize_result->>'mergeCommit' IS NOT NULL AND ${c}.stage IN ('qa_steps','manual_qa')))`;
```

Every consumer reads it, directly or through `DESK_SUBJECT_LIVE_SQL` / `DESK_WAITING_SQL`:

| Consumer | How it reads "settled" |
|---|---|
| Desk list `attention`, `counts.open`, `counts.waiting` (queries/desk.ts) | `DESK_WAITING_SQL` → `DESK_SUBJECT_LIVE_SQL` → `cardSettledSql('hc')` |
| Badge `badgeCountFor` (push/sender.ts) | `deskOpenCountedSql` → `DESK_WAITING_SQL` |
| Push `onDeskItem` (push/notifier.ts) | `DESK_WAITING_SQL AS waiting` |
| Board `waitingOnYouByCard` (queries/desk.ts) | `deskOpenCountedSql` + `heldCardStillHeldSql('hcard')` → `cardSettledSql` |
| `releaseStaleHolds` / `releaseDeskHolds` (projections/desk-attention.ts) | `NOT DESK_SUBJECT_LIVE_SQL`, plus `cardSettledSql('hc')` in the LATERAL that picks the reason |
| `rearmMergedQuestion` (projections/desk-attention.ts, called from `QuestionMerged`) | `NOT cardSettledSql('hc')` |
| Data migration `migrateDeskAttentionRelease` | calls `releaseStaleHolds` |
| CEO brief, weekly briefing, commands/desk.ts | `DESK_WAITING_SQL` |

So changing `cardSettledSql` alone changes all of them together, which is what requirement 6 asks.

### What "parked on a Desk item" looks like in the data

- A blocking question or item on a card (`insertItem` in projections/desk.ts, also `QuestionMadeBlocking` in
  projections/question-flow.ts and the CEO path in projections/ceo.ts) sets `cards.status='blocked'` (only when the card
  is not done/cancelled) and inserts a `card_blockers (card_id, desk_item_id)` row.
- Answering (`QuestionAnswered`) or dismissing (`DeskItemResolved`) runs `unblock`: it deletes the item's
  `card_blockers` rows and sets the card back to `queued` (`WHERE status='blocked'`) when no other blocker remains. With
  `keepBlockedUntil` the item is answered but the card and the blocker stay.
- `CardFinalized` with `toStage` `qa_steps`/`manual_qa` sets `status` to `queued`/`waiting` and does **not** delete
  `card_blockers`. So a card that merged while an older blocker row was still around is not `blocked` any more.
- The manual QA item (commands/qa.ts `deskQuestion`, subkind `manual_qa`) is raised with `blocking: false`: no
  `card_blockers` row, card status `waiting`. Its own liveness comes from `DECISION_SUBJECTS.manual_qa`, untouched here.

Hence the precise signal for "the card is waiting on the Desk right now" is: **`c.status = 'blocked'` and a
`card_blockers` row for the card points at an open Desk item.**

### Existing merged-question handling

`rearmMergedQuestion` re-arms a released survivor when a duplicate question that parks a live card is merged into it;
`onMergedQuestion` pushes that re-arm once. It is a different path (merge of two questions) and does not cover this bug.
It does depend on the new rule, though: when the duplicate parked a merged QA card, `QuestionMerged` moves the blocker
row onto the (released) survivor first, then asks whether the card is live. That only works if the new rule counts a
blocker item that is open but already released (see "Why not `released_at IS NULL`" below). With the rule below, re-arm
starts to work for merged QA cards too, with no change to its code.

### Indexes

`card_blockers` has primary key `(card_id, desk_item_id)`, so `WHERE pb.card_id = c.id` is an index lookup; the join to
`desk_items` is by primary key. The `c.status = 'blocked'` test comes first and is false for almost every merged card.
The extra cost is one index probe per held merged QA card that is blocked. No new index is needed.

## Options

1. **Add "parked on an open Desk item" to `cardSettledSql` (per card).** One fragment; every consumer follows. Settled
   for done/cancelled is untouched (status test comes first), and a merged card that is not blocked stays settled.
2. **Per-item rule in `DESK_SUBJECT_LIVE_SQL`** ("this item blocks this card"). Needs the outer alias `d` inside the
   card predicate, so `cardSettledSql(c)` stops being a pure card predicate; `heldCardStillHeldSql`,
   `rearmMergedQuestion` and the release LATERAL would each need their own variant. Breaks the "fix it in one place"
   constraint.
3. **Special cases in each caller** (release skips QA cards with blockers, push forces, board adds markers). Rejected by
   the constraints; the five readers would drift apart.
4. **Card blocked status only (`c.status='blocked'`)** without the `card_blockers` check. Cheaper, but a card can be
   `blocked` for reasons that have no Desk item, which would then keep unrelated items live. Rejected.

## Recommendation

Option 1.

### Design

`apps/server/src/queries/desk-attention.ts`:

```ts
/**
 * A card (alias `c`) parked on an open Desk item: it is blocked and one of its blockers is still open. Such a card waits
 * for the owner whatever its merge state. Own aliases (`pb`, `pd`), no parameters, so it fits inside any fragment.
 */
export const cardParkedOnDeskSql = (c: string) =>
  `(${c}.status = 'blocked' AND EXISTS (SELECT 1 FROM card_blockers pb JOIN desk_items pd ON pd.id = pb.desk_item_id
      WHERE pb.card_id = ${c}.id AND pd.status = 'open'))`;

/**
 * A card that moved on (alias `c`): done, cancelled, or merged and waiting only for manual QA. A merged card that is
 * parked on an open Desk item is not settled: it waits for that item.
 */
export const cardSettledSql = (c: string) =>
  `(${c}.status IN ('done','cancelled') OR (${c}.finalize_result->>'mergeCommit' IS NOT NULL
      AND ${c}.stage IN ('qa_steps','manual_qa') AND NOT ${cardParkedOnDeskSql(c)}))`;
```

Nothing else changes in product code. Update the module comment and the JSDoc of `heldCardStillHeldSql` /
`waitingOnYouByCard` only if their wording now misleads (it says "merged card never keeps the marker"; add "unless it is
parked on that item").

Decisions and traps:

- **Aliases.** The fragment is embedded where `d` (desk_items) and `c`/`hc`/`hcard` (cards) are already bound. Use
  `pb`/`pd`; do not reuse `d`, `c`, `hc`, `ac`.
- **Why not `released_at IS NULL` on `pd`.** `QuestionMerged` moves the duplicate's blocker rows onto the survivor and
  then calls `rearmMergedQuestion`. If the survivor is released, a `released_at IS NULL` filter would make the card look
  settled and the re-arm would never fire. `pd.status = 'open'` is enough: an item that is open and blocks the card means
  the card waits on the Desk. A released item still shows as For your information (`DESK_WAITING_SQL` keeps its own
  `released_at IS NULL`), so nothing re-arms by accident.
- **Why `c.status = 'blocked'`.** `CardFinalized` to `qa_steps` leaves old `card_blockers` rows behind and sets the card
  to `queued`. Without the status test, an older blocking question on a card that merged anyway would stop being released
  ("GWP-45 merged at 01:57" behaviour from GWP-97). With it, that case keeps today's behaviour.
- **Circularity is intended.** The item that blocks the card is what keeps the card live, so that same item is Waiting on
  you. Answer/dismiss → `unblock` removes the blocker and sets the card `queued` → the card is settled again → any other
  item that only held this card is released by the next card event, as today.
- **`keepBlockedUntil` answers.** The item is answered (not open), so it does not keep the card live. Correct: nothing
  waits on the owner any more.
- **Per card, not per item.** An item that holds cards A and B, where A is a merged QA card parked on *another* open
  item, counts as live through A. That matches requirement 1 (the card is held) and keeps the predicate a pure card
  predicate. No test today depends on the other reading.
- **No schema change, no event type, no web change.**
- **Data migration.** `migrateDeskAttentionRelease` calls `releaseStaleHolds`, so it picks up the new rule
  automatically and will not release items that park merged QA cards. It already ran on existing installs
  (recorded in `data_migrations`), so it does not re-run. Items that the old rule already released while their card is
  still parked stay released (For your information) after this change; re-arming them is outside this card (suggested on
  the backlog). They are still visible on the Desk, and the card shows as blocked.

### Acceptance criteria → design and tests

Test helper: make `finalize` in `apps/server/test/desk-attention.test.ts` take a stage,
`finalize(cardId, toStage = 'done')`, so `finalize(card.id, 'qa_steps')` / `'manual_qa'` seeds a real `CardFinalized`
(`finalize_result.mergeCommit` set, stage moved, status `queued`/`waiting`). Raise the question **after** the finalize so
the card goes to `blocked` with a `card_blockers` row. Answer with a seeded `QuestionAnswered`
(`answeredBy: { kind: 'system' }` or an agent, so no ledger id is needed; `unblockedCardIds: [card.id]`) and dismiss with
a seeded `DeskItemResolved` (`resolution: 'dismissed'`, `by: system`), or through the API as the existing tests do. A
direct SQL check of the predicate is fine for "counts as settled again":
`SELECT ${cardSettledSql('c')} AS settled FROM cards c WHERE c.id=$1`.

| Criterion | Covered by | Test |
|---|---|---|
| Merged card in `qa_steps` with open blocking question stays Waiting on you, badge counts it | `cardParkedOnDeskSql` inside `cardSettledSql` → `DESK_SUBJECT_LIVE_SQL` true | `finalize(card,'qa_steps')`, `raise({blocking:true, cardId, affectedCardIds:[card]})`; `item(id).attention === 'waiting'`, `released_at` null, `badgeCountFor === 1`, `counts.waiting === 1` |
| Same for `manual_qa` | same | same with `'manual_qa'` |
| Stale-hold release does not release it | `releaseStaleHolds` selects `NOT DESK_SUBJECT_LIVE_SQL` | call `releaseStaleHolds` with `{source:'backfill', eventSeq:null}` and with `{cardId, source:'event', eventSeq:'1'}`; both return `{released:[], closed:[]}`, item still waiting, `card_blockers` row still there. (The data migration only wraps this call.) |
| After answer / dismiss the card is settled again | `unblock` deletes blocker, card `queued` | two cases. Stronger variant: two blocking questions on the QA card; answer one → card still blocked, the other still waiting; dismiss the other → predicate true, nothing waiting, badge 0 |
| Regression: merged card with no open holding item, done/closed/cancelled card are settled | status test first; `c.status='blocked'` test | existing release tests (done, cancelled, backfill) stay green; add: raise a blocking question on an unmerged card, then `finalize(card,'qa_steps')` → card `queued` with an old blocker row → item released with reason `merged`, attention `fyi` |
| Board carries `waitingOnYou` | `heldCardStillHeldSql` = `NOT cardSettledSql` | merged QA card with blocking question: tile `waitingOnYou` = `[{ deskItemId, action:'answer_question', label:'answer question' }]`. `apps/server/test/board-waiting-on-you.test.ts` already has `tileOf`/`marks`; put it there, or call `waitingOnYouByCard` from desk-attention.test.ts |
| Push like any Waiting on you item | `onDeskItem` reads `DESK_WAITING_SQL` at `QuestionRaised` | in the push `describe`: subscription, `finalize(card,'qa_steps')`, `raise({blocking:true, cardId, affectedCardIds:[card], routedTo:'manager'})`, flush; tags equal `[desk_blocking:${id}]` |
| Existing tests and build pass | — | run desk-attention, board-waiting-on-you, p3-ceo-notices, manual-qa, the desk/question tests, then the whole server suite, `tsc`, build |

Also worth one assertion: the existing test "a blocking question raised for a card that already moved on is FYI at once"
uses a done card and must stay FYI; the `qa_steps` variant of it is now Waiting on you (that is the bug).

## Files

- `apps/server/src/queries/desk-attention.ts`: add `cardParkedOnDeskSql`, use it in `cardSettledSql`, comments.
- `apps/server/test/desk-attention.test.ts`: `finalize` stage parameter and the tests above.
- `apps/server/test/board-waiting-on-you.test.ts`: the board case (optional location).

About 15 changed lines of product code and 120 to 160 lines of tests.

## Risks

- Hot path SQL: one index probe per blocked merged QA card; negligible.
- A test elsewhere that builds a merged QA card by SQL with `status='blocked'` and blocker rows and expects release.
  None found (`board-waiting-on-you.test.ts` sets `status='waiting'` for its manual QA case, so it is unaffected).
- Already released items on cards still parked are not re-armed (see backlog suggestion).
