# GWP-387: an item Ada annotated disappears from the owner's Desk

## The question

On GWP-356 the "finish without" item (kind `approval`, subkind `requirement_gap`) was open and not snoozed. Ada had
annotated it (a `ceo_action`, recommendation "Finish anyway"). Ada could still see the item. The owner could not find
it anywhere he could press **Finish anyway**, so he had to resolve it through the API. We need to know why, fix the cause,
and add a one-tap **Go with Ada's recommendation** button to annotated decision items (`requirement_gap`,
`approval_step`, `large_merge`, `manual_qa`).

## Findings

### 1. How an annotation becomes a "CEO decision" on an item that is still open

1. Ada runs `desk.triage` with `do: 'annotate'` on the approval (`apps/server/src/ceo/actions.ts`, `triage`).
   `prepare` sets `reservedKey: reservedKeyOfDesk('approval', 'requirement_gap')`, which is `finalize_merge`.
2. The policy allows the action: `desk.triage` is `decide`, and `finalize_merge` is delegated, or the call comes from an
   order turn that covers it. `runAction` (`apps/server/src/ceo/engine.ts`) then executes it. Execute only appends
   `DeskItemAnnotated`, which writes `ba_note`. **The item stays open.**
3. After execution, `runAction` always appends `reviewEvents(...)`. Its guard is
   `if (!REVIEWED_CLASSES.has(def.cls) && !prepared.reservedKey) return [];`. `desk.triage` is not a reviewed class, but
   the item **has a reserved key**, so the guard passes. Because `subjectKind === 'desk'`, it calls
   `ceoDecisionItemEvents({ questionItemId: item.id, ... })`.
4. `ceoDecisionItemEvents` emits `CeoDecisionRecorded` for that item. The projection (`apps/server/src/projections/ceo.ts`)
   writes `data.ceoDecision` onto **the same, still-open approval**. `CeoActionTaken` (mode `decided`, class
   `desk.triage`) also sets `desk_items.ceo_action_id`. That is the "ceo_action 9b75078c" seen on GWP-356.

The design of `ceoDecisionItemEvents` says a decision is recorded "ON that (now resolved) item". The annotate path breaks
that rule: it records a decision on an item the CEO did **not** resolve.

### 2. Every reader treats `data.ceoDecision` as "a CEO decision for review"

| Where | Predicate | Effect on the GWP-356 item |
|---|---|---|
| `apps/web/src/components/ceo/CeoDecisions.tsx` `isCeoDecision` | `subkind === 'ceo_decision' \|\| !!i.ceoDecision` | `Desk.tsx` takes it out of `items` (l.201) and puts it in `decisions` (l.195). It renders as `CeoDecisionItem` (Acknowledge / Correct), with no Finish anyway / Keep it open. **This is why it vanished from "Waiting on you".** |
| `apps/server/src/queries/desk.ts` `IS_CEO_DECISION_SQL`, `UNREVIEWED_CEO_DECISION_SQL` (l.81-83) | `subkind = 'ceo_decision' OR data->'ceoDecision' IS NOT NULL` | `acknowledgeAllCeoDecisions` and `lockDecision` (`ceo/decisions.ts`) let the owner "acknowledge" an open approval as if it were Ada's decision. `ceo/review.ts` can open a correction review on it. |
| `queries/desk.ts` `toDeskDto` (l.590) | `r.data?.ceoDecision` | The DTO carries `ceoDecision`, which drives the web predicate above. |
| `listDesk` `counts.ceoDecisions` (l.809) | `i.ceoDecision && !reviewed` | The item is counted as a CEO decision **and** (l.811-812) as waiting. |

The server list (`deskOpenListedSql`), the badge (`deskOpenCountedSql`, `badgeCountFor`), the Board marker
(`waitingOnYouByCard`) and the classification (`DESK_WAITING_SQL`, `actionOf` → merge) never look at `ceoDecision`.
So the server still counted the item as Waiting on you while the web showed it in the CEO section. The badge and the
list disagreed. Snoozing played no part.

A second problem follows from the leftover data. Once the owner resolves such an item, it would match
`UNREVIEWED_CEO_DECISION_SQL` (closed, `ceoDecision` present, not reviewed). It would then show up again as a "CEO
decision" for the owner to review, even though he made the decision himself.

### 3. The recommendation and Ada's reason are already on the DTO

- `CeoRecommendationMade` (from `recommendOnItem`, `aom ceo recommend --item`) writes `desk_items.ceo_recommendation`
  as `{actionId, option, text, reason, confidence}`. The DTO exposes it as `ceo.recommendation`
  (`toDeskDto` l.570-584), and the web shows it in `AdaRecommends` → `CeoRecommendation` (`components/ceo/DeskCeo.tsx`).
- Approval items have `options: []`, so `recommendOnItem` refuses any `--option`. A recommendation on an approval can
  only be free text (GWP-356: text "Finish anyway"). Today nothing maps that text to a resolution.
- The owner's response to a recommendation is recorded as training by `recordResponse` in `ceo/learning.ts`
  (`CeoRecommendationResponded`). Today only `answerDeskItem` calls it, through `onOwnerAnswer` for questions.
  Resolving an approval, a QA item or an approval step never records it.

### 4. How each of the four subkinds is decided today (the "normal buttons")

| Subkind | Component | Choices → server path |
|---|---|---|
| `requirement_gap` (approval) | `Desk.tsx` `ResolveButtons` | **Finish anyway** → `POST /api/desk/:id/resolve {resolution:'approved'}`; **Keep it open** → `{resolution:'rejected'}`. Both go through `resolveDeskItem` → `closeItem` → `resolveRequirementGapIn`. |
| `large_merge` (approval) | `ResolveButtons` | **Approve merge** → `resolve approved`, through `PasskeyApprove` when `item.passkeyApproval`; **Reject** → `resolve rejected`. |
| `approval_step` | `components/ApprovalDeskItem.tsx` | **Approve** → `useApprove(cardId)`, through `PasskeyApprove` when `item.passkeyApproval`; **Send back** → `useApprovalSendBack(cardId)`, comment required. Server: `commands/approval.ts`. |
| `manual_qa` | `components/QaDeskItem.tsx` | **Pass** → `useQaPass`; **Skip the test** → `useQaSkip`; **Send back** → `useQaSendBack`, comment required. Server: `commands/qa.ts`. |

On a phone, `ResolveButtons` shows approvals as two taps: the button, then a `ConfirmDialog` sheet.

### 5. Ada cannot resolve approvals today, and this design keeps it that way

`desk.answer_question` refuses approvals and alerts with "approvals and alerts are resolved, not answered".
`desk.resolve_notice` accepts only non-blocking alerts. `desk.triage` dismiss/merge accepts only plain alerts. Nothing
in this design gives Ada a new path.

## Options

**A. Fix only the web predicate.** Make `isCeoDecision` ignore open items. This fixes the symptom on the web but leaves
wrong data being written, the acknowledge-all and review flows can still reach open approvals, `counts.ceoDecisions`
stays wrong, and items reappear as "CEO decisions" after the owner resolves them. Rejected.

**B. Stop writing the decision onto items the CEO did not close.** Fix `reviewEvents` and nothing else. This fixes the
cause for new annotations, but items that already carry the block (GWP-356 and any others in production) stay hidden.
The card forbids patching data. Not enough on its own.

**C. (Recommended) B plus one shared, stricter "is a CEO decision" rule on every reader.** A row is a CEO decision if:

- its subkind is `ceo_decision` (the legacy informational item, unchanged); or
- it carries `data.ceoDecision` **and** the CEO closed it: `status <> 'open'` and `answered_by IS NULL`, meaning no
  person resolved it.

This handles new data (nothing is written) and existing rows (the read side ignores the block while the item is open,
and also after the owner resolves it). Items the CEO really answered (`desk.answer_question`, the escalation chain,
stop-loss) are closed with `answered_by = NULL`, so they keep their review flow unchanged.

For the recommendation mapping, the options are (i) free-text matching only, (ii) structured `option` = choice id only,
or (iii) both. **Recommend (iii).** Exact match only, never "contains", so "Don't finish anyway" never maps. Existing
text recommendations (GWP-356) then work. `recommendOnItem` also accepts a choice id as `--option` for these subkinds,
so future recommendations are structured.

For recording acceptance: **recommend one server-side hook** that runs whenever a person decides an item that carries
`ceo_recommendation`. It records `accepted` when the choice equals the recommended choice and `different` otherwise.
This is the same rule `onOwnerAnswer` uses for questions. The new button then needs no extra request field and no new
path: it calls exactly the mutation of the matching normal button. That satisfies "same server command, same permission
and passkey checks" by construction.

## Design (option C)

### Server

1. **`apps/server/src/ceo/engine.ts` `reviewEvents`: the source fix.** Before calling `ceoDecisionItemEvents` for a
   desk subject, re-read the item status (`SELECT status FROM desk_items WHERE id=$1` on `ctx.pool`; execute has
   already committed). If it is still `open`, return `[]`. An action that left the item open (annotate, a held-item
   pass) is not a decision on it. Do **not** special-case `desk.triage`; the status check covers every such action.
   Leave the `ceo_action_id` link as it is (it carries Ada's reason).

2. **`apps/server/src/queries/desk.ts`: one rule for every reader.**
   ```ts
   /** A CEO decision the owner reviews: the legacy item, or a desk item the CEO itself closed (no person resolved it). */
   export const IS_CEO_DECISION_SQL = `(COALESCE(d.subkind, '') = '${CEO_DECISION_SUBKIND}'
     OR (d.data->'ceoDecision' IS NOT NULL AND d.status <> 'open' AND d.answered_by IS NULL))`;
   export function isCeoDecisionRow(r: Row): boolean {
     return r.subkind === CEO_DECISION_SUBKIND || (!!r.data?.ceoDecision && r.status !== 'open' && !r.answered_by);
   }
   ```
   - `UNREVIEWED_CEO_DECISION_SQL` stays built on `IS_CEO_DECISION_SQL`, so it follows automatically. The listDesk
     open/closed queries (l.762, l.771), `lockDecision`, `acknowledgeAllCeoDecisions`, `ceoReviewItemOfTask` and
     `ceo/review.ts` (l.246, l.792) all pick up the new rule. Check that none of them relied on open, non-`ceo_decision`
     rows.
   - `toDeskDto`: emit `ceoDecision` only when `isCeoDecisionRow(r)`. Then `counts.ceoDecisions` (l.809) is right
     with no other change.
   - `dismissOnlyCloses` (l.186-191): leave it as it is. It keeps refusing the one-click Dismiss for rows with the
     block, which is safe.
   - `commands/stop-loss.ts` l.168 reads `data.ceoDecision` for its own purpose. Do not touch it (GWP-353).

3. **Shared mapping `packages/shared/src/desk/recommendation.ts`** (new; export it from the package index):
   ```ts
   export type RecommendedChoice = 'approved' | 'rejected' | 'pass' | 'skip' | 'send_back';
   export const RECOMMENDABLE_CHOICES: Record<string, ReadonlyArray<{ id: RecommendedChoice; label: string; aliases?: string[] }>> = {
     requirement_gap: [{ id: 'approved', label: 'Finish anyway' }, { id: 'rejected', label: 'Keep it open' }],
     large_merge:     [{ id: 'approved', label: 'Approve merge', aliases: ['approve', 'merge'] }, { id: 'rejected', label: 'Reject' }],
     approval_step:   [{ id: 'approved', label: 'Approve' }, { id: 'send_back', label: 'Send back' }],
     manual_qa:       [{ id: 'pass', label: 'Pass' }, { id: 'skip', label: 'Skip the test', aliases: ['skip'] }, { id: 'send_back', label: 'Send back' }],
   };
   /** The choice a recommendation maps to on this item, or null: option = a choice id, or the text is exactly a label/alias/id. */
   export function recommendedChoiceOf(subkind: string | null | undefined, rec: { option?: string | null; text?: string | null } | null | undefined): RecommendedChoice | null
   export function choiceLabel(subkind, choice): string | null
   ```
   - Normalisation: lower-case, trim, collapse whitespace, strip surrounding quotes and trailing `.`/`!`. Only an
     exact match counts.
   - The label strings must match the existing button labels in `Desk.tsx`, `ApprovalDeskItem.tsx` and
     `QaDeskItem.tsx`. Have the web import them from this file, so the button text and the mapping cannot drift apart.

4. **DTO, additive (`packages/shared/src/api/desk.ts`).** Add `choice: z.string().nullable().optional()` to
   `ceo.recommendation`. In `toDeskDto`, set
   `choice: recommendedChoiceOf(r.subkind, r.ceo_recommendation)` for the four subkinds and `null` otherwise.
   Nothing is removed and old clients ignore the field.

5. **`recommendOnItem` (`ceo/engine.ts`).** For the four subkinds, also accept `rpc.option` when it is a choice id
   from `RECOMMENDABLE_CHOICES[subkind]` (today it is refused because approvals have no options). Store it as `option`
   as now. Optional and small, but it makes future recommendations structured. Mention the accepted ids in the refusal
   text.

6. **Recording "the owner went with Ada's recommendation": `ceo/learning.ts`.**
   ```ts
   /** A person decided an item Ada recommended on: accepted when it is her choice, otherwise answered differently. */
   export async function onOwnerDecided(ctx, orgId, userId, item: Row, choice: RecommendedChoice): Promise<void>
   ```
   Read `item.ceo_recommendation`. If it has no `actionId`, return. Otherwise compute
   `rec = recommendedChoiceOf(item.subkind, item.ceo_recommendation)` and call
   `recordResponse(ctx, orgId, userId, actionId, rec === choice ? 'accepted' : 'different', { ownerChoice: choiceLabel(...) ?? choice, deskItemId: item.id })`.
   `recordResponse` is already idempotent (`response IS NULL`). Call it after the commit, with `.catch(() => undefined)`
   like the existing `onOwnerAnswer` call, from:
   - `commands/desk.ts` `afterClose`: pass the locked item row through `CloseAfter` (e.g. `after.recommendedItem`)
     when `item.ceo_recommendation` is set and the resolution is `approved` or `rejected`.
   - `commands/approval.ts`: approve → `'approved'`, send back → `'send_back'`, where it resolves the approval-step
     desk item.
   - `commands/qa.ts`: pass / skip / send back → `'pass'` / `'skip'` / `'send_back'`, where it resolves the
     `manual_qa` desk item.
   These are the same commands the normal buttons call. No new endpoint, no new request field, and no change to
   permission, step-up or passkey checks.

7. **No change** to `deskOpenListedSql`, `deskOpenCountedSql`, `DESK_WAITING_SQL`, `waitingOnYouByCard`,
   `badgeCountFor` or snooze. They already count the item. The fix makes the web list agree with them.

### Web

1. **`components/ceo/CeoDecisions.tsx` `isCeoDecision`.** Use the same rule:
   `i.subkind === 'ceo_decision' || (!!i.ceoDecision && i.status !== 'open' && !i.answeredByUserId)`. This is defence
   in depth, since the server no longer sends the block for open items. `Desk.tsx` needs no other grouping change: the
   item stays in `items`, and `splitByAttention` puts it under Waiting on you from the server's `attention`.

2. **New `components/ceo/GoWithAda.tsx`.**
   ```tsx
   /** "Go with Ada's recommendation": shown only when the recommendation maps to one of this item's choices and the person can decide it. */
   export function goWithAdaChoice(item: DeskItemDto): RecommendedChoice | null  // open && canAnswer && ceo.recommendation.choice (re-checked with recommendedChoiceOf on the client)
   export function GoWithAdaButton({ item, onGo, loading, disabled }) // label "Go with Ada's recommendation", data-testid="desk-go-with-ada"
   ```
   The card fixes the label to "Go with Ada's recommendation". Keep that exact text, as `DESK_WORDS.goWithAda` in the
   Desk words file, rather than building it from `ceoName(item)`.

3. **Place the button next to the normal buttons, in each action component.** Each one maps the choice to its *own*
   existing handler:
   - `ResolveButtons` (requirement_gap, large_merge):
     - `approved` calls the same code as the Approve button. On a phone that opens the same `ConfirmDialog` (keep the
       anti-thumb-tap rule; the sheet's confirm label is the normal label, e.g. "Finish anyway"). On a computer it
       calls `approve()`.
     - For a `large_merge` with `passkeyApproval`, render a second `PasskeyApprove` with label "Go with Ada's
       recommendation" and `testId="desk-go-with-ada"`. Its `submit` is the same `resolve.mutateAsync({ resolution: 'approved', passkey })`.
     - `rejected` calls the same `resolve.mutate({ resolution: 'rejected' })`.
   - `ApprovalDeskItem`: `approved` → the same approve call (`PasskeyApprove` variant when `item.passkeyApproval`).
     `send_back` → `sendBack.mutate({ comment: <note if typed, else "Ada recommended sending it back: " + recommendation.reason> })`.
   - `QaDeskItem`: `pass` / `skip` → the same mutations. `send_back` → same comment rule as above.
   - Toast on success: the normal toast for that choice, followed by " (Ada's recommendation)".
   - The button sits in the existing `sticky-actions` bar, so the same placement works on the phone layout. Give it
     `max-sm:col-span-2` in the approval grid and put it first on phones (`max-sm:order-first`), above the normal
     primary.

4. **Recommendation and reason.** `AdaRecommends` → `CeoRecommendation` already shows "<name> recommends: …", the reason
   and the confidence on non-question items. Change the label line to
   `option label ?? choiceLabel(item.subkind, r.choice) ?? r.text`, so a structured `approved` reads "Finish anyway".
   Ada's annotation note is already shown by `BaNote` (`ba_note`).

5. **`CeoAnswered`.** On an **open** item, "Answered by Ada: …" is wrong: the annotate action sets `ceo.actionId`. When
   `item.status === 'open'`, write "Ada's note: <reason>" (same box, same test id) and show no Undo. This is a small
   wording fix, in scope because it sits on the same item.

### Data model and migrations

None. No new columns and no data patch. Leftover `data.ceoDecision` blocks on open or person-resolved items are ignored
by the new rule.

## Risks

- **Behaviour change for reviews.** An item the CEO *answered*, which the owner then Undid and later answered himself,
  no longer shows as a CEO decision for review. That is correct (the decision is the owner's), but it is a change. The
  builder should run `ceo-decisions.test.ts`, `ceo-review-discussion.test.ts`, `question-flow.test.ts`,
  `desk-mark-read.test.ts` and `ceo-authority.test.ts`, and fix any fixture that relied on an *open* non-`ceo_decision`
  item carrying `ceoDecision`. The web `desk-ceo-decisions.test.tsx` uses subkind `ceo_decision` and the answered
  `stop_loss` item, so it is not affected.
- **`reviewEvents` timing.** Execute appends in its own transaction before `reviewEvents` runs, so the status read sees
  the result. If a test runs execute inside an outer transaction, read through the same queryable.
- **Text mapping.** Exact match only. A recommendation that does not map shows the recommendation box with no button,
  which meets the acceptance criteria.
- **Phone "one tap".** For approvals the phone keeps its existing confirmation sheet, and passkey items keep the passkey
  sheet, because the card requires the same checks as the normal button. If the owner wants a true single tap on
  phones for non-passkey items, that is a separate decision. Mention it in the handoff.
- **Overlaps.** GWP-353 (`stop-loss.ts` reads `data.ceoDecision`): not touched. GWP-364 (CI-gate item creation): not
  touched.

## Acceptance criteria → design

| Acceptance criterion | Covered by |
|---|---|
| Regression test for GWP-356 that fails on the old code | Server test (new `apps/server/test/desk-ceo-annotated.test.ts`, or extend `desk-attention.test.ts`). Seed an open, un-snoozed `approval`/`requirement_gap` item held by a card (`cards.finalize_desk_item_id`) with `data.ceoDecision` (as `CeoDecisionRecorded` writes it), `ceo_action_id`, and `ceo_recommendation {text:'Finish anyway'}`. `listDesk` as the owner must return the item with `attention:'waiting'`, **no `ceoDecision`**, `ceo.recommendation.choice === 'approved'`, `counts.waiting` including it, and no `counts.ceoDecisions`. Fails before the fix (the DTO carries `ceoDecision`; `choice` is missing). Also drive the real path: `runAction` triage annotate with `finalize_merge` delegated must **not** write `data.ceoDecision` (fails on the old code). Web: `desk-requirement-gap.test.tsx` with an open item carrying `ceoDecision` (old payload) renders under Waiting on you (fails on the old `isCeoDecision`). |
| Visible on computer and phone | Web test with `useIsMobile` false and true (the `matchMedia` stub, as in `desk-ceo-decisions.test.tsx`): the item is in the Waiting on you section and the list/sheet. |
| Shows recommendation, reason and the button next to the normal buttons | `CeoRecommendation` (recommendation and reason) plus `GoWithAdaButton` in the `ResolveButtons` bar. Web test. |
| Button finishes the card exactly like Finish anyway; passkey when required; records acceptance | The button calls the same `resolve` mutation. Server test: `resolveDeskItem(..., {resolution:'approved'})` as owner → card finishes (`resolveRequirementGapIn`), item answered, `ceo_actions.response = 'accepted'`. Large merge: same with passkey (`desk-passkey-approve` style). Web: clicking it calls the resolve mutation with `approved`. |
| Same for approval_step, large_merge, manual_qa (one server test each) | One server test per subkind: annotated open item is listed as waiting with `choice`; deciding through `commands/approval.ts` / `resolveDeskItem` / `commands/qa.ts` records `accepted`. |
| Un-annotated and snoozed items unchanged | Rule 2 only affects rows with `data.ceoDecision`. Existing `desk-snooze.test.ts`, `desk-sections.test.tsx` and `desk-attention.test.ts` pass unchanged. Add one assertion that the annotated item, once snoozed, is hidden for the snoozer only. |
| Badge and Board marker agree with the list | No change to `deskOpenCountedSql`. Server test asserts `badgeCountFor` and `waitingOnYouByCard` include the annotated item (`board-waiting-on-you.test.ts` style). |
| Ada still refused | Server test: `runAction` `desk.answer_question` on the approval → refused with "approvals and alerts are resolved, not answered". `desk.resolve_notice` → refused. A member without authority → `forbidden` from `closeItem`. |
| Button hidden with no recommendation, an unmapped one, or no authority | `goWithAdaChoice` returns null when the recommendation is missing, `choice` is null, `!canAnswer` or the item is not open. Web tests for each, plus a shared unit test of `recommendedChoiceOf` (exact match, aliases, option ids, "Don't finish anyway" → null). |

## Tests left for the tester

Browser E2E is not a merge gate (see the ledger rulings on Chromium for agent shifts). No existing spec needs changing.
Manual check on the test environment: reproduce the GWP-356 setup and confirm the item and the one-tap button at phone
and desktop widths.
