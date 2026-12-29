# GWP-862: the open Desk item keeps the text, choice and note of the item before it

## Question

When the open Desk item changes to another item (after an answer, Previous/Next, or a click in the list), the
new item shows state left over from the item before it. In the GWP-858 E2E run (`e2e/tests/interests.spec.ts`
line 336) the "Rule (editable)" box of a taste-rule proposal held the text of a computer notice, and Approve
would have saved that text as the rule. Why does this happen, which views are affected, and what is the
smallest fix that keeps focus on Previous/Next and keeps typed text across a refresh of the same item?

## Findings

### Cause

`apps/web/src/pages/Desk.tsx`, `DeskItemView` (line 525-568) renders the open item as

```tsx
{isCeoDecision(item) ? <CeoDecisionItem item={item} /> : <DeskItem item={item} />}
```

with no `key`. The selected item changes only through the `item` prop, so React reconciles the new item into
the same component instance. Every `useState` below it keeps the value it was initialised with for the
first item:

| Component (file) | State that leaks | Initialised from |
| --- | --- | --- |
| `ResolveButtons` (Desk.tsx 1637) | `rule`, `confirmApprove`, `resolve` mutation error (duplicate-order prompt) | `item.body` |
| `AnswerForm` (Desk.tsx 1356) | `optionId`, `remember`, `typed`, `choice`, `err`, `answer` mutation error | recommendation / `defaultOption(item)` |
| `DismissButton` (Desk.tsx 1305) | `ask` | - |
| `ApprovalDeskItem` | `note`, `failing`, `showDiff` | - |
| `CeoDecisionItem` / `CorrectDialog` (CeoDecisions.tsx) | `correcting`, `text`, `applyNow`, `compensate`, `made` | - |
| `PlaybookWorkstationActions` (Desk.tsx 1520) | `ws` | `item.options[0]` |
| `QaDeskItem`, `PhaseDeskItem`, `WorkingBranchQuestion`, `MappingForm`, `OutboundApproval`, `PermissionDeskItem`, `ShipReleaseItem`, `JourneyDeskItem`, `SizeExceptionDeskItem`, `WorkstationHoldDeskItem`, `DigestRating`, `SnoozeSelect` | their own form state | various |

The leak happens whenever the old and the new item take the same branch in `DeskItem`'s big conditional
(line 1052-1101): the same component type sits at the same place, so React keeps it. Two items that take
different branches (for example `AnswerForm` and `ResolveButtons`) already remount. That explains the E2E
case: the computer notice and the taste-rule proposal both fall through to the final `<ResolveButtons>`
branch. `rule` keeps the notice body, `edited` becomes that text (it differs from the proposal's `body`), and
Approve sends `editedBody: <notice text>`.

The same reuse also keeps mutation state (`isPending`, `error`) from the previous item, so an error box from
the item before can show on the next one. The key fix clears that too.

### Every view that shows one Desk item or CEO decision

`DeskItem` and `CeoDecisionItem` are rendered in only three places (checked with grep over `apps/web/src`):

| View | Can it switch items without unmounting? | Change needed |
| --- | --- | --- |
| Desk pane on a computer (`Desk` -> `itemView` -> `DeskItemView`, Desk.tsx 335, 517) | Yes: Previous/Next, list click and the auto-advance after an action change `selected` | Key (this card) |
| Phone item page p-03 (`Desk`, `mobile && selected` branch, Desk.tsx 348-364) | Yes: the same `itemView` element; the route `/desk/:id` keeps `<Desk>` mounted when the id changes, and an action moves to the next item | Covered by the same key |
| `ClosedByCeo` (Desk.tsx 571) | No: each `<li key={i.id}>` holds its own `CeoDecisionItem` | None |
| `CeoDecisionsSection` (CeoDecisions.tsx 481) | No: each `<li key={item.id}>`; the Desk always passes `mobile` (true), so it shows `CeoDecisionCard` rows without state | None |
| Card page (`CardDetail.tsx`) | Does not show a Desk item; it only links to `/desk#desk-item-<id>` | None |
| `ChatDrawer` / Desk chat (`ChatDrawer.tsx`, `chat/DeskTurnBlock.tsx`) | Do not render a Desk item. `DeskTurnBlock` shows read-back lines and one clarifying question as text, keyed lists, no state | None |
| Other drawers / dialogs (`CorrectDialog.tsx` via `CorrectButton`, used in `CeoReportBlock` and `ActivityTab`) | `CorrectDialog` mounts only while open (`{open && ...}`); inside the Desk it sits under `DeskItem`, so the key covers it | None |
| `DeskHistory`, `Home` sections, `SnoozedList`, `DeskActionConfirm` | Lists or one-item-per-route pages without an item form | None |

So the one key in `DeskItemView` fixes every place that can switch items in place. The PR text should list
the "None" rows with their reason (the card asks for it).

### Refresh of the same item

`Desk` shows `lastGood(open)`: a refetch (or a failed refetch, GWP-679) gives a new `DeskItemDto` object with
the same `id`. With the key on `item.id` only, React keeps the instance and all state. A key built from the
content or a version (for example `${id}:${updatedAt}`) would reset typed text on every poll, so it must not
be used.

Known limitation, unchanged by this card: if the server rewrites the body of the SAME taste-rule item while
it is open, `rule` keeps the old text, and Approve sends it as `editedBody`. This is the requirement-4
behaviour (keep what is shown) and is not in scope.

### Focus on Previous/Next

The Previous/Next buttons are rendered by `DeskItemView` above the item. Keying only the inner component
leaves `DeskItemView` and its buttons mounted, so the clicked button keeps focus. Keying `DeskItemView` (or
`itemView`, or the page) would remount the buttons and focus falls to `<body>`. This is why the key goes on
the two inner components only.

Trap for the test: a button that becomes `disabled` can lose focus in a real browser. Test Next from item 1
of 3 (Next stays enabled on item 2) and Previous from item 3 of 3 (Previous stays enabled on item 2).

## Options

1. **`key={item.id}` on `DeskItem` and `CeoDecisionItem` inside `DeskItemView`** (recommended). One line,
   standard React practice for resetting state when an identity changes ("Resetting all state when a prop
   changes" in the React docs). Covers every child component, present and future, and mutation state.
   Keeps the buttons mounted and keeps state across a same-id refresh.
2. **Reset state in each component with `useEffect` on `item.id`** (or the "store previous id" pattern). Needs
   a change in more than a dozen components, renders one frame with the stale value, misses mutation state
   and every future component. Rejected.
3. **Key on `DeskItemView` or the page.** Fixes state but remounts Previous/Next, losing focus (against the
   card constraint). Rejected.
4. **Key on id plus a data version.** Resets typed text on every refetch (against requirement 4 and GWP-679).
   Rejected.

## Recommendation and design

### Product change (one file)

`apps/web/src/pages/Desk.tsx`, `DeskItemView`:

```tsx
      {/* Keyed by id: another item starts with its own state (typed text, options, rule, note); a refresh of the
          same item keeps it. The buttons above stay mounted, so they keep focus. */}
      {isCeoDecision(item) ? <CeoDecisionItem key={item.id} item={item} /> : <DeskItem key={item.id} item={item} />}
```

Nothing else in product code. No change to `ClosedByCeo`, `CeoDecisionsSection`, the chat, the card page,
saving paths, the API or shared types.

### Tests

New file `apps/web/src/test/desk-item-state.test.tsx`, modelled on `apps/web/src/test/desk-one-item.test.tsx`
(same `show(path, state)` helper with `stubApi('owner', ...)`, `MemoryRouter` with `/desk` and `/desk/:id`,
the `q(n)` item builder from `deskItem` in `ceo-fixtures.tsx`). Return the `QueryClient` from `show` so a
test can call `await act(() => qc.refetchQueries())` for the refetch case. Add a POST handler for
`/api/desk/<id>/resolve` (and `/answer`) that records the call.

| Acceptance criterion | Test |
| --- | --- |
| Question: answer, option and ledger/remember reset on Next | Two questions with options `o1`/`o2`; the second has `recommendation: 'o2'` (its own default). On item 1 type in "Note (optional, replaces the option text)", pick `spaces`, check "Remember this for the CEO" (`ceo-remember`, shown for an owner), set "Add to ledger as" to a standing order. Click Next. On item 2: note empty, `o2` checked (its default), remember unchecked, ledger select back to `decision`. |
| Taste rule: own text, Approve sends it | Item 1: `kind: 'alert'` (or `approval`, subkind `null`) notice with body "Computer X is not connected" (falls to `ResolveButtons`). Item 2: `kind: 'approval', subkind: 'taste_rule', title 'Add a taste rule for News?', body 'Prefer reviews with data'`. Open item 1, click Next. `Rule (editable)` has value `Prefer reviews with data`; click Approve; the resolve call body is exactly `{ resolution: 'approved' }` (no `editedBody`, so the server saves the rule's own text). Second case in the same test or a sibling: edit the box on a first taste rule, Next to a second taste rule, box shows the second rule's body. Before the fix the first assertion fails (box shows the notice). |
| Approval note resets | Two `approval_step` items with `card` set (renders `ApprovalDeskItem`; stub the `useCardDiff` GET if needed). Type in `approval-desk-note` on item 1, click "Send back" so `failing` is on, click Next: item 2 note empty and the Approve button (`approval-desk-approve`) shown again. |
| Same-item refetch keeps state | Open a question, type a note, pick a non-default option, check remember; open a taste rule (separate test), edit the rule. Change `state.open` so the same id comes back with a new `title`; `refetchQueries`; wait for the new title. Typed note, chosen option, remember and the edited rule are unchanged. |
| Focus stays on Next / Previous | Three questions at `/desk` (item 1). `const next = screen.getByTestId('desk-next')`; `user.click(next)`; wait for item 2; `expect(screen.getByTestId('desk-next')).toBe(next)` and `toHaveFocus()`. Previous: start at `/desk/<id 3>`, click `desk-previous`, wait for item 2, same node and focused. (This passes before the fix too; it guards against keying the view.) |
| CEO decision view | Two CEO decisions (`deskItem` with `ceoDecision` set, see `desk-ceo-decisions.test.tsx` for the fixture shape) opened via `/desk/<id>`: open Correct, type in `ceo-correct-text`, Cancel, move to the other decision (Next), open Correct: the text box is empty. |
| Phone page | `setMobile(true)` as in `desk-one-item.test.tsx`: open question 1 from the list, type a note, answer it (state.open drops it) so question 2 opens on the phone page: its note is empty. |
| Other views | No test: `ClosedByCeo` and `CeoDecisionsSection` key each `li` by id; card page and chat do not render an item (see the table above). Say so in the PR. |
| interests.spec.ts line 336 | Run outside the sandbox (not by the builder). No spec change is expected: the spec's assertions are right, the product was wrong. |
| Existing tests and type check | `pnpm --filter web test` (or the package's vitest script) and the web type check. Existing tests that must keep passing: `desk-one-item`, `desk`, `desk-sections`, `desk-refresh-failure` (GWP-679), `digest-rating`, `desk-standing-order`, `desk-ceo-decisions`. |

Check the exact labels in the components before writing selectors: the question note is
"Note (optional, replaces the option text)" when there are options and "Answer" when there are none; the
ledger select is labelled through `t.reword('Add to ledger as')`.

## Risks

- **Effects that re-run on remount.** Every child effect and query runs again when the item changes. They
  already run for a different item today when the branch differs, and queries are cached by react-query, so
  there is no new load. The flash effect in `Desk` is outside the keyed subtree.
- **Focus.** Only safe if the key stays on the inner components. A reviewer should reject a key on
  `DeskItemView`, `itemView` or `<Desk>`.
- **Same-id body rewrite** (see above): pre-existing, out of scope.
- **E2E.** If line 336 still fails after the fix, the cause is elsewhere (for example the proposal never
  becomes the open item); a spec change would go to the tester via `aom e2e-change`, not to the builder.

## Size

Very small: one changed line (plus a comment) in `Desk.tsx` and one new test file. No large-risk flag.
