# N15c. Board: "Waiting on you: <action>" on cards held by an open Waiting on you Desk item

Design report. Written against the working branch at `bc063178`, then checked against the landed N15a code (`f9f8bbb7`, see §9). Built after N15a (classification, `holds`, release) and N15b (Desk sections, Dismiss, Mark all as read) in the same group.

## 1. The question

The owner looks at the board and cannot tell which cards wait on them. Every card held by an open Desk item that N15a classifies as `waiting` should say "Waiting on you: <action>" and link to that item. No other card should say it. The board should get this from N15a's classification, in one extra query, and the marker should go away on its own once the item is answered, released or dismissed.

## 2. Findings (current code)

### 2.1 Board data path

- `GET /api/board` → `getBoard` in `apps/server/src/queries/cards.ts:583`. It loads all cards in one query, then adds per-card extras through batched helpers. `boardNotices` (`cards.ts:450`) already does one batched Desk lookup: `blockedReason` for `status='blocked'` cards, through `card_blockers`.
- `BoardCardSchema` (`packages/shared/src/api/board.ts:49`) already has fields where later additions are optional (`blockedReason`, `hygiene`, `budget`, ...). A new optional field is additive.
- Web: `useBoard` (`apps/web/src/api/queries/board.ts`) uses the query key `['board', projectId, phaseId]` and refetches every 30 s.
- The card tile is `CardTile` in `apps/web/src/components/BoardView.tsx:69`, plus `MobileBoard.tsx` for phones. Notices under the tile use `CardNotice` (`components/CardNotice.tsx`), one per concern (`BoardCardNotices.tsx`).

### 2.2 Existing "waiting" texts on a board card (what requirement 4 really refers to)

`boardWaitingText` in `apps/web/src/lib/boardroom.ts` is about **boardroom sessions**, not board cards (the planner's note says the same). The texts on board cards that conflict with the new marker are these:

| Where | Text today | About the owner? |
|---|---|---|
| `BoardView.tsx:21` `WAITING_LABEL.approval` (and `MobileBoard.tsx:42` `WAITING.approval`), shown when `status='waiting'` and `waitingFor='approval'` (`finalize_state='awaiting_approval'`, the merge approval) | **"Awaiting your approval"** | **Yes.** Every viewer sees it, including members who cannot approve and a user who snoozed the item. |
| `BlockedReasonNotice` (`BoardCardNotices.tsx:8`) on blocked cards | "Blocked: <desk item title>". Detail: "The card moves on when a manager answers this on your desk". Action: "Answer on the desk" → `/desk` | Partly: it points the viewer at their Desk. |
| `WAITING_LABEL.bug/devops/subworkflow/qa/approval_step/finalizing`, `approval` chip ("Approval: <name>"), `qa` chip, `DesignHeldBadge`, `BudgetNotice`, `WorkabilityWarning` | various | No. They name someone or something else, or a state. They stay as they are. |

### 2.3 Desk focus and filter

- **Focus by id exists.** `/desk#desk-item-<id>` scrolls to the item and flashes it. On mobile it also opens the item's sheet (`Desk.tsx:187-198`). Card detail, intake and confirm pages already link this way.
- **There is no filter by card.** The Desk filters are chips keyed by `?filter=` (`Desk.tsx:108`). `DeskItemDto` has `card` (`{id, ref, ...}`) and `affectedCardIds`, so a client-side `?card=<cardId>` filter is cheap.

### 2.4 Refresh paths

- The Desk mutation hooks in `apps/web/src/api/queries/desk.ts` (`useDeskAction`, line 39) **already invalidate `['board']`**, along with `desk`, `card` and `ledger`.
- WebSocket: `keysForEvent` (`apps/web/src/ws/invalidate.ts`) invalidates `['board']` for every `desk-*` stream event and for every `card-*` stream event (merge, done, cancel). The board is refetched after any of these.
- Snooze and unsnooze (`apps/web/src/api/queries/agent-ux.ts:117,126`) invalidate only `['desk']`. The `DeskItemSnoozed` event on the desk stream still refreshes the board through the socket, but the local hook should also invalidate the board so the marker goes away at once.

### 2.5 N15a as landed (the parts this card uses)

All in `apps/server/src/queries/desk-attention.ts` (not `desk.ts`), every SQL fragment with alias `d` and no parameters:

| Export | What it is |
|---|---|
| `DESK_WAITING_SQL` | THE classification: `status='open' AND released_at IS NULL AND DESK_HOLDS_SQL AND DESK_SUBJECT_LIVE_SQL`. |
| `HELD_CARDS_SQL` | The cards an item holds: `affected_card_ids || card_id` (may contain the card twice). `holdOf`'s subject card is always one of these. |
| `cardSettledSql(alias)` | A card that moved on: done, cancelled, or merged and in `qa_steps`/`manual_qa`. "Live" is `NOT cardSettledSql(...)`. |
| `DESK_DECISION_SQL` | Approvals and decision subkinds (`approval_step`, `large_merge`, `manual_qa`, deploy/release approvals, ...). Their liveness is their own decision (`DECISION_SUBJECTS`), not "a held card is unsettled". |
| `holdOf(row)` | Pure mapping `{action, label, subject}`. `action`/`label` need only `d.kind`, `d.subkind`, `d.data`; `subject.ref` uses `card_ref` when present. |

`DeskHoldAction` (enum) and `DeskHoldSchema` are exported from `packages/shared/src/api/desk.ts`. `deskOpenCountedSql` (`queries/desk.ts:91`) ANDs in `DESK_WAITING_SQL`, and `badgeCountFor` (`push/sender.ts:80`) is `DESK_VISIBLE AND deskOpenCountedSql('$2')`.

Release: `releaseDeskHolds` (`projections/desk-attention.ts`) runs as the last projector of every card event that names a `cardId` (`projections/index.ts:206`), in that event's transaction. Non-decision items get `released_at`; decision items are closed (`status='answered'`). Either way the classification is also computed live from card state, so it flips as soon as the card event is projected.

Merge approvals are `kind='approval', subkind='large_merge', blocking=false` (`commands/finalize.ts:275-280`). Design approvals are `approval_step` with `data.design`. Both are decision subkinds, so they are `waiting` with actions `merge` / `approve_design`.

## 3. Options

### 3.1 Where to compute `waitingOnYou`

| Option | Verdict |
|---|---|
| A. Server, one batched query in `getBoard`, built on N15a's exported SQL fragments and `holdOf` | **Chosen.** One query, one rule, same filter as the badge. |
| B. Web: the board page also loads `useDesk({status:'open'})` and matches items to cards | Rejected. It pulls the whole Desk to draw the board, which is a second place that decides "waiting" (the constraint forbids that), and the Desk list scope (org tab) differs from the board's. |
| C. Extend `boardNotices.blocked` | Rejected. That only covers `status='blocked'` cards held through `card_blockers`. A merge approval holds a `waiting` card, not a blocked one. |

### 3.2 Reconciling "Awaiting your approval"

| Option | Verdict |
|---|---|
| a. Keep "Awaiting your approval" next to "Waiting on you: merge" | Rejected. It makes the same claim twice, and for viewers without a waiting item (snoozed, or no right to approve) the badge stays while the marker is absent. Those would be two different claims. |
| b. Show the "your" wording only when `waitingOnYou` has a `merge` entry, else neutral | Workable, but the card still shows two owner texts. |
| c. **The status badge becomes neutral for everyone ("Awaiting merge approval"), and the only owner claim is the marker** | **Chosen.** One claim per card, it comes from `waitingOnYou`, and the status badge stays true for every viewer. It costs one line in an existing E2E spec (recorded for the tester, §6). |

### 3.3 Blocked cards whose blocking item is waiting

The blocked notice keeps saying *what* blocks the card ("Blocked: <title>"). When that same Desk item is in the card's `waitingOnYou`, the notice drops its own "answer on your desk" detail and link, and the marker carries the claim and the link. When the item is not waiting for this viewer (snoozed, routed to the CEO, released), the notice stays as today.

## 4. Design

### 4.1 Shared: `packages/shared/src/api/board.ts`

```ts
import { DeskHoldAction } from './desk.ts'; // N15a's enum: approve_design | merge | answer_question | approve_deploy | approve_release | other

/** One open Desk item that waits on the viewer and holds this card (N15a "Waiting on you"). */
export const WaitingOnYouSchema = z.object({
  deskItemId: z.uuid(),
  action: DeskHoldAction,
  /** N15a's human label (holdOf): "approve design", "merge", "answer question", "test", ... */
  label: z.string(),
});
export type WaitingOnYou = z.infer<typeof WaitingOnYouSchema>;

// in BoardCardSchema:
  /** Open Desk items waiting on the viewer that hold this card, Desk order. The server always sends it (empty when none). */
  waitingOnYou: z.array(WaitingOnYouSchema).optional(),
```

The field is `.optional()`, not `.default([])`. A default would make the field required in the inferred `BoardCard` type and break the many web tests that build board cards by hand. The server always sends an array, and the web treats `undefined` as `[]`.

### 4.2 Server: one batched query, built on N15a's fragments

**First, one small named export in `apps/server/src/queries/desk-attention.ts`** (no new rule: it is the per-card form of the two branches `DESK_SUBJECT_LIVE_SQL` already has):

```ts
/**
 * A held card (alias `c`) still held by a Waiting on you item (alias `d`): the per-card split of DESK_SUBJECT_LIVE_SQL.
 * A decision holds its own decision, so it marks its card for as long as it waits (DECISION_SUBJECTS already says
 * whether it does); any other item holds only the cards that have not moved on.
 */
export const heldCardStillHeldSql = (c: string) => `(${DESK_DECISION_SQL} OR NOT ${cardSettledSql(c)})`;
```

Why not a plain `NOT cardSettledSql('hcard')` (what the first design implied): a `manual_qa` item on a card that is merged and in the `manual_qa` stage is `waiting` (its `DECISION_SUBJECTS` rule is "card not done or cancelled"), and the badge counts it, but `cardSettledSql` calls that card settled. A blanket per-card filter would hide its marker, which breaks "every held card shows the marker" and "markers = badge". The same holds for an approval of a taste rule or a hire raised from a card that is already done.

Then, **in `apps/server/src/queries/desk.ts`** (it already imports from `desk-attention.ts` and owns `DESK_VISIBLE` / `deskOpenCountedSql`):

```ts
/**
 * N15c: per board card, the open Desk items that wait on `userId` and hold that card. Same filter as the badge
 * (DESK_VISIBLE + deskOpenCountedSql, which includes DESK_WAITING_SQL). A non-decision item marks only the held cards
 * that have not moved on (heldCardStillHeldSql), so a merged card never keeps the marker of a question that still
 * waits on another card. One query for the whole board.
 */
export async function waitingOnYouByCard(
  db: Queryable, userId: string, cardIds: string[], now: Date,
): Promise<Map<string, WaitingOnYou[]>> {
  const out = new Map<string, WaitingOnYou[]>();
  if (cardIds.length === 0) return out;
  const found = await rows(db,
    `SELECT d.*, hc.card_id AS held_card_id
       FROM desk_items d
       CROSS JOIN LATERAL (SELECT DISTINCT x AS card_id FROM unnest(${HELD_CARDS_SQL}) x) hc
       JOIN cards hcard ON hcard.id = hc.card_id
      WHERE ${DESK_VISIBLE}
        AND ${deskOpenCountedSql('$2')}
        AND hc.card_id = ANY($3::uuid[])
        AND ${heldCardStillHeldSql('hcard')}
      ORDER BY d.pinned DESC, d.blocking DESC, cardinality(d.affected_card_ids) DESC, d.created_at ASC, d.id`,
    [userId, now, cardIds]);
  for (const r of found) {
    const { action, label } = holdOf(r);   // N15a's mapping; d.* is all it needs for action/label
    const list = out.get(r.held_card_id) ?? [];
    if (!list.some((e) => e.deskItemId === r.id)) list.push({ deskItemId: r.id, action, label });
    out.set(r.held_card_id, list);
  }
  return out;
}
```

Notes for the builder:

- **No second rule.** `deskOpenCountedSql` (with `DESK_WAITING_SQL`), `HELD_CARDS_SQL`, `heldCardStillHeldSql` and `holdOf` all come from N15a's module. Do not restate any part of them in `cards.ts` or the web app.
- `HELD_CARDS_SQL` can list the card twice (`card_id` is usually in `affected_card_ids` too): keep the `DISTINCT`.
- The `ORDER BY` follows `listDesk` (`desk.ts:543`) without its leading `attention_waiting DESC` (everything here waits), so the marker lists items in Desk order.
- **Do not add a project filter.** Matching the board's card ids is the scope. An org-level item that holds a project card should still mark it.
- Performance: one query per board load over open items only. `desk_items` open rows are few. A GIN index on `affected_card_ids` can be added later if `EXPLAIN` shows a need. It is not required.

In `getBoard` (`apps/server/src/queries/cards.ts`):

```ts
const waitingOnYou = await waitingOnYouByCard(ctx.pool, userId, cards.map((c) => c.id as string), ctx.clock.now());
...
  waitingOnYou: waitingOnYou.get(c.id) ?? [],
```

Other `BoardCard` producers, if any (grep for `blockedReason:` outside `getBoard`, for example the CLI board), may leave the field out because it is optional.

### 4.3 Web: marker component

New `WaitingOnYouNotice` in `apps/web/src/components/BoardCardNotices.tsx`, next to `BlockedReasonNotice`, built on `CardNotice` and `Link`:

```tsx
/** "Waiting on you: merge / answer question": the Desk items (N15a "Waiting on you") holding this card. */
export function WaitingOnYouNotice({ card }: { card: Pick<BoardCard, 'id' | 'waitingOnYou'> }) {
  const list = card.waitingOnYou ?? [];
  const first = list[0];
  if (!first) return null;
  const labels = [...new Set(list.map((w) => w.label))];
  const to = list.length === 1 ? `/desk#desk-item-${first.deskItemId}` : `/desk?card=${card.id}`;
  return (
    <CardNotice
      testId="waiting-on-you"
      level="warning"
      summary={`Waiting on you: ${labels.join(' / ')}`}
      action={
        <Link to={to} data-testid="waiting-on-you-link" className={FIX}>
          {list.length === 1 ? 'Open on the desk' : `Open the ${list.length} items on the desk`}
        </Link>
      }
    />
  );
}
```

- The label text comes from the server (N15a's `holdOf`). The web does not map actions to words, which keeps one source.
- Several items with the same label (two questions) give "Waiting on you: answer question" and the link to the filtered Desk.
- `BoardCardNotices` uses plain strings today; match that.

`CardTile` (`BoardView.tsx`): render `<WaitingOnYouNotice card={card} />` right after `<DesignHeldBadge>`, before `<BlockedReasonNotice>`. It must sit **outside** the tile's main `<Link>`, like the other notices, because a link may not contain another link.

`MobileBoard.tsx`:
- Render the marker too. The tile there is `li > Link + button`, and `BlockedReasonNotice` is currently *inside* the `Link` (a nested anchor, already there before this card). Wrap the left part in `<div className="min-w-0 flex-1">` holding the `Link` and then the notices, so both notices sit outside the anchor.
- Add `(c.waitingOnYou?.length ?? 0) > 0` to `needsAttention`, so a column holding such a card starts open.

### 4.4 Web: reconcile the existing texts (requirement 4)

1. `WAITING_LABEL.approval` (`BoardView.tsx:21`) and `WAITING.approval` (`MobileBoard.tsx:42`): change "Awaiting your approval" to **"Awaiting merge approval"**. It is the card's status, true for every viewer. The owner claim is now only the marker, which comes from `waitingOnYou`.
2. `BlockedReasonNotice`: add an optional `waitingIds?: string[]` prop. When `reason.deskItemId` is in `waitingIds`, render only `summary="Blocked: <title><more>"`, with no detail and no action (the marker right above carries the claim and the link). Otherwise keep it unchanged. Optionally, point its link at `/desk#desk-item-${reason.deskItemId}`; if you do, update `board-notices.test.tsx:53`.
3. Leave everything else as it is: `bug`, `devops`, `subworkflow`, `qa`, `approval_step` labels, the `Approval: <name>` and `QA: <name>` chips, the design-held badge, budget and workability notices. `FinalizePanel.tsx:97` ("Awaiting your approval of the merge on the desk") is on the card page, not the board, and stays.

### 4.5 Web: Desk filtered to a card

In `apps/web/src/pages/Desk.tsx` (after N15b's restructure, since the same builder does N15b first):

- Read `params.get('card')`. When it is set, narrow the open list before the filter chips and the N15b sections: `i.card?.id === cardId || i.affectedCardIds.includes(cardId)`.
- Show a removable chip above the list: "Only <ref>" (the ref from the first match's `card.ref` or `holds.subject.ref`, else "this card"), plus a clear button that deletes the `card` param. When nothing matches (all items already answered), show the empty state with that clear button.
- N15b's **Mark all as read** acts on "every FYI item shown (within the filter)". The card filter counts as part of that filter, so Mark all as read under `?card=` dismisses only that card's FYI items.

### 4.6 Web: refresh (requirement 3)

- `useDeskAction` already invalidates `['board']`. Make sure N15b's new hooks (Dismiss, Mark all as read, Restore) go through `useDeskAction` or invalidate `['board']` too.
- `useSnoozeDeskItem` / `useUnsnoozeDeskItem` (`agent-ux.ts`): also invalidate `['board']`. A snoozed item leaves the badge, so it leaves the marker as well.
- Release on merge runs in the card event's projector transaction (§2.5), and the event is on the `card-*` stream, so `keysForEvent` already invalidates `['board', projectId]`. No change is needed. The 30 s `refetchInterval` is a backstop.

### 4.7 Docs

`docs/USER-GUIDE.md`:
- In 4.5 (the Desk), add a short paragraph on the board marker: "A card that waits on you shows **Waiting on you: <action>** (approve design, merge, answer question...). The link opens that Desk item, or the Desk filtered to the card when several items wait. Cards whose items are only for your information show nothing. The marker goes away when you answer or dismiss the item, or when the card moves on by itself (for example it is merged)."
- Line ~1267 ("Owner approval (lean team workflow)") says the card shows an "Awaiting your approval" badge. Correct it: the card shows "Waiting on you: approve" (or "approve design") for the owner who has the item open.
- `apps/web/src/help/articles/board-and-cards.md:21` lists "Awaiting your approval" as a badge: change it to "Awaiting merge approval" and mention the **Waiting on you** marker.

## 5. Acceptance criteria → design

| Criterion | How |
|---|---|
| Every card held by an open Waiting on you item shows the marker, no other card does | `waitingOnYou` comes only from the badge filter (`deskOpenCountedSql` with `DESK_WAITING_SQL`) plus N15a's per-card split (§4.2). The marker renders only when the list is not empty (§4.3). The old "Awaiting your approval" claim is gone (§4.4). |
| A card with only FYI items shows no marker | FYI items fail `DESK_WAITING_SQL`, so the list is empty and nothing renders. |
| Marker links to the item, or the Desk filtered to the card when several | `/desk#desk-item-<id>` (existing focus) vs `/desk?card=<cardId>` (new filter, §4.5). |
| Merge / answer / dismiss removes the marker without reload | Card and desk events invalidate `['board']` over the socket. Desk mutations, and now snooze, invalidate it locally (§4.6). The server recomputes the list. |
| Distinct items behind markers = badge, same user and project scope | Same SQL filter as `badgeCountFor`, and `heldCardStillHeldSql` keeps every waiting item on at least one of its held cards (a non-decision item waits only while one held card is unsettled; a decision item is never filtered per card). Items that hold only a deploy or release, or no card, are on the badge but have no card to mark, so the test compares against the card-holding items (§7). |
| No card shows two conflicting waiting texts | The status badge is neutral and the blocked notice drops its Desk claim when the marker covers the same item (§4.4). |

## 6. Tests

Server, new file `apps/server/test/board-waiting-on-you.test.ts` (pattern: `board-notices.test.ts`, `createWorld`, `tileOf`):
1. Card A with an open blocking question (`card_id`=A, `affected_card_ids`={A}). Card B with an open non-blocking alert (FYI). Card C with nothing. Card D with two waiting items: a question, and a `large_merge` approval (`blocking=false`, card in Finalize with `finalize_state='awaiting_approval'`, created the way N15a's tests do). Expect `waitingOnYou` with 1 entry (`answer_question`, "answer question") on A, `[]` on B and C, and 2 entries on D in Desk order.
2. Merge A through the real card event (the projector releases the item). A's list is then `[]`, and the item is open with `attention='fyi'` and a `releasedNote`.
3. A blocking question that holds two cards, one of which gets merged: only the live card keeps the marker. A `manual_qa` item on a card that is merged and in `manual_qa`: the card keeps the marker (`label` "test").
4. Answer one of D's items: D keeps one entry. Snooze the other as the owner: D has `[]` for the owner, and another manager still sees it.
5. Count check: the distinct `deskItemId`s across all tiles equal `SELECT count(*) FROM desk_items d WHERE DESK_VISIBLE AND deskOpenCountedSql AND d.project_id = $p` for the fixture, which only has card-held items.
6. Shape: a plain card has `waitingOnYou: []`, and the response parses with `BoardResponseSchema`.

Web (`apps/web/src/test/`):
1. `board-waiting-on-you.test.tsx`: render `BoardView` with A/B/C/D as in step 1. A shows "Waiting on you: answer question" with link `/desk#desk-item-<id>`. D shows "Waiting on you: answer question / merge" (the order of the list) with link `/desk?card=<D id>`. B and C have no `waiting-on-you`. Same for `MobileBoard`.
2. A blocked card whose `blockedReason.deskItemId` is in `waitingOnYou` shows "Blocked: …" without `blocked-reason-fix`, plus the marker. A blocked card without it is unchanged.
3. `testing.test.tsx:74`: the badge now reads "Awaiting merge approval". Rename the test.
4. Invalidation: using a `QueryClient` spy, the dismiss / resolve hooks and `useSnoozeDeskItem` invalidate `['board']`.
5. Desk: `/desk?card=<id>` lists only that card's items, and the chip clears the filter.

E2E (tester, already recorded): `e2e/tests/test-loop.spec.ts:370` expects the `waiting-badge` text "Awaiting your approval". Change it to "Awaiting merge approval" and add `await expect(tile.getByTestId('waiting-on-you')).toContainText('Waiting on you: merge')`. Builders do not edit it.

Manual (test plan 4): open a blocking question on a card and see the marker. Merge the card and see the marker disappear, with the item now in FYI on the Desk.

## 7. Risks and edge cases

- **"You" means what the badge means.** The marker shows for every viewer whose badge counts the item: project members, items routed to the manager, not snoozed. An `approval_step` addressed to a named approver is visible to all members today, so its marker shows to all of them, exactly as the badge counts it. Narrowing that is an N15a/badge decision, not this card's.
- **A decision on a settled card.** A pending approval that holds only its own decision (a taste rule, a hire) raised from a card that is now done still waits, so that done card shows "Waiting on you: approve", as the badge counts it. This follows N15a's classification on purpose.
- **Items holding no card** (a deploy, a release, an org-level request) count on the badge with no marker. This is expected. The count test uses card-held items only.
- **Phase-filtered board**: only cards in the phase show, so the marker total is lower than the badge. Expected.
- **Desk focus on a hidden item**: if N15b collapses a section, the `#desk-item-` scroll finds no element. The Waiting on you section must be open by default (N15b), or the hash handler should open the section that holds the item.
- **Size**: about 120 lines of product code (shared 15, server 55, web 60), plus about 250 lines of tests and docs. All of it is additive. Not flagged as large.

## 8. Assumptions about GWP-97 (N15a), checked against the landed code

1. **Holds.** `DESK_WAITING_SQL` (alias `d`) is exported, from `queries/desk-attention.ts` rather than `desk.ts`, and `deskOpenCountedSql` ANDs it in. `badgeCountFor` uses `deskOpenCountedSql`.
2. **Revised.** The held card set is exported (`HELD_CARDS_SQL`). The per-card liveness is exported only as its negation, `cardSettledSql(alias)`, and it applies only to non-decision items: decision items (`manual_qa`, other approvals) can wait on a card that `cardSettledSql` calls settled. The design now adds `heldCardStillHeldSql(c)` to `desk-attention.ts` (§4.2) instead of a blanket per-card filter.
3. **Holds.** `holdOf(row)` in `queries/desk-attention.ts` is the pure mapping; `DeskHoldAction` and `DeskHoldSchema` are in `packages/shared/src/api/desk.ts`. `d.*` is enough for `action`/`label`.
4. **Holds.** `large_merge` (created `blocking=false`) and `approval_step` are decision subkinds, so they wait with actions `merge` and `approve_design` (or `other`/"approve" for a non-design step).
5. **Holds.** `releaseDeskHolds` runs as the last projector of the card event, in its transaction; the classification is also computed live from card state.

## 9. Revision note (assumption review after GWP-97 landed)

Changed: §2.5 (new: N15a as landed), §4.2 (named imports from `desk-attention.ts`, new `heldCardStillHeldSql`, `holdOf` instead of `deskHoldsOf`, Desk order), §5 (count argument), §6 server tests 1 and 3, §7 (decision on a settled card), §4.7 (help article), §8. Everything else stands.
