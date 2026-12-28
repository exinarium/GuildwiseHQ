# "Ask Ada or search" offers "Ask Ada" as the first result

## Question

The top bar's **Ask Ada or search** box opens the command palette (`apps/web/src/components/palette/CommandPalette.tsx`). It only searches: a typed question ends in "Nothing matches." The palette must offer **Ask <CEO name>: <typed text>** as its first, default-selected result. Choosing it opens the CEO chat with the text in the message box, not sent. Search results and commands keep working below it.

## Findings

### The palette today

- `PaletteBody` renders a cmdk `Command` (cmdk 1.1.1) with a custom `filter`: every word of the search must appear in `value + keywords`, and the score is 1 or 0. `Command.Empty` shows "Searching…" or "Nothing matches.". The groups are Actions, Pages (including a hard-coded "Ada" page item when `ctx.ada` is set), Projects, Cards (server search, debounced 180 ms), Agents and Desk.
- `PaletteBody` is mounted only while the palette is open. `close()` unmounts it.
- The existing tests (`apps/web/src/test/palette.test.tsx`) render `CommandPalette` with a hand-built `ctx`.

### cmdk internals that matter (read from `node_modules/.../cmdk/dist/index.mjs`, 1.1.1)

- **`forceMount` is the wrong tool.** A `forceMount` item is never registered with the store (`if(!p) return d.item(...)`), so:
  - it is not counted in `filtered.count`, which means `Command.Empty` still shows "Nothing matches." next to it;
  - it has no score in `filtered.items`, so the sort (`z()`) gives it 0 and re-appends it with `appendChild` after the scored items. Its final position then depends on how the DOM gets reshuffled.
- **Sorting.** Items are sorted by score (descending), inside their group or at the list root. Groups are then sorted by their highest item score and re-appended. JS sort is stable, so equal scores keep DOM order.
- **Selection.** After each search change, cmdk selects the first enabled `[cmdk-item]` in DOM order (`W()`).
- **Conclusion.** The robust way is to keep the item registered (no `forceMount`) and have the palette's own `filter` give it a score **above** every other item (2 against 1). It then always passes the filter, always sorts first (its group's best score is 2), counts towards `filtered.count` so `Command.Empty` hides itself, and is selected by default because it is first in the DOM.

### Opening the chat with a prefill

- `openCeoChat(nav, threadId, { prefill })` (`apps/web/src/lib/openCeoChat.ts`) puts `ceoPrefill` in the router state.
- `CeoChat.tsx` reads it and passes it to `ChatPanel` as `initialDraft`. `useDraft` puts it in the composer **unsent** (`prefilled()`).
- Every caller first gets the standing thread id with `useCeoChat()` (POST `/ceo/chat`): AskDevOps, DevOpsPanel, Intake and RepeatsSection. The palette follows the same pattern.
- `prefillMessage` trims the text at both ends. Spaces inside the text, punctuation, non-ASCII characters and the length are kept as typed, and nothing truncates the text. `ChatPanel.send` trims the body at both ends anyway, so end whitespace never reaches Ada. **Decision:** keep `openCeoChat` unchanged. "Exactly" means the characters the person typed, without leading or trailing whitespace.
- **Gap found: the prefill is lost when the person is already on the chat.** Take a person on `/ceo-chat/T` (the standing chat) who uses the palette. `/ceo/chat` returns `T` again and the app navigates to the same URL with new state. `ChatPanel` keeps `key={threadId}`, so it stays mounted. `useDraft`'s effect only re-runs on a `threadId` change, so the new `initialDraft` is ignored and the box does not show the text. This breaks AC3 in a common case. The fix is in the design below (a draft key), without remounting `ChatPanel`, so a reply that is still streaming stays on screen.
- **Who can ask.** Only the organization Owner chats with the CEO: `CeoChat` shows "Only the organization Owner chats with the CEO" for everyone else, and `AppShell` sets `ctx.ada` for owners only. The CEO must also be live: `AppShell` already computes `ceoLive = owner && hired && agent && state not disabled/none`.
- **Name.** `useCeoName()` and `AppShell` both read the name from `useCeoStatus().data.agent.name`. With `ceoLive` true, the name is always known, so the "your CEO" fallback never shows in the palette.
- **Pasted marks (security, unchanged).** `useDraft.prefilled()` marks app-put text as pasted. Such text is not "the owner's own words" for owner-word desk decisions (`apps/server/src/ceo/owner-word.ts`), and Ask DevOps already works this way. The palette prefill follows the same rule. A question that tries to approve a desk item through the palette needs retyping, which is a deliberate safety posture and out of scope here.

### Design docs

`docs/design/v2/GW2-02-SCREENS.md` only shows the "Ask Ada or search Ctrl K" trigger. It does not specify an empty-state palette item, so with empty input the palette behaves as it does today (requirement 5).

### Existing E2E affected

- `e2e/tests/polish.spec.ts` (Ctrl+K test, around lines 94–106):
  - It fills "hotfix" and presses Enter, expecting `/cards/POL-1`. When the signed-in user is the Owner with a live CEO, Enter now opens Ada's chat.
  - `getByText('Pia')` may also match "Ask Ada: Pia" (strict-mode violation).
  - Recorded with `aom e2e-change` for the tester.
- `e2e/tests/navigation-shell.spec.ts` (`find()` uses `.first()` on the option name and then Escape) and `e2e/tests/tour.spec.ts` / `e2e/video/getting-started.spec.ts` (type, then Escape) still pass.
- `guide-screenshots.spec.ts` "palette" will show the new first row. That is expected.

## Options compared

| | A. Own group, filter score 2 (recommended) | B. `forceMount` item | C. `shouldFilter={false}` + own filtering |
|---|---|---|---|
| Always shown | yes (filter short-circuit) | yes | yes |
| Always first | yes (highest score, group sorted first) | depends on cmdk's DOM reshuffle | yes |
| "Nothing matches." hidden | yes (counted) | no (not counted, Empty still shows) | needs own Empty logic |
| Change size | ~40 lines | ~30 lines + Empty workaround | rewrite of all filtering |

For opening the chat:

- **(i) Recommended:** `useCeoChat().mutate` in `PaletteBody`. On success, `close()` then `openCeoChat(...)`. While pending, the palette stays open (so the `mutate` callback still fires, because `PaletteBody` is still mounted). On error, the palette shows the error.
- **(ii) Rejected:** navigate to `/ceo-chat` with state and let `CeoChat` find the standing chat. It does not reuse `openCeoChat`. When the person is already on `/ceo-chat/:id`, the same `CeoChat` instance stays mounted with `asked.current === true` and sticks on "Opening the chat".

## Recommendation and design

### 1. `apps/web/src/components/palette/CommandPalette.tsx`

**PaletteContext**: add

```ts
/** The Owner's CEO when it can chat now: typed text can be sent to it ("Ask <name>: <text>"). */
askCeo?: { name: string };
```

**PaletteBody**:

```tsx
const ASK_CEO_VALUE = 'ask-ceo'; // module constant, never a real item value

const askCeo = useCeoChat();          // from api/queries/ceo.ts
const asking = query.trim() ? query : '';   // nothing for an empty or blank box
const showAsk = !!ctx.askCeo && asking !== '';
const ask = () => {
  if (askCeo.isPending) return;
  askCeo.mutate(undefined, {
    onSuccess: (c) => {
      close();
      openCeoChat(nav, c.threadId, { prefill: query });
    },
  });
};

<Command
  ...
  filter={(value, search, keywords) => {
    // The Ask item always passes and sorts above every result (scores are 1 or 0).
    if (value === ASK_CEO_VALUE) return search.trim() ? 2 : 0;
    ...existing word match...
  }}
>
  ...
  <Command.List ...>
    {showAsk && ctx.askCeo && (
      <Command.Group heading={<GroupHeading>Ask</GroupHeading>}>   {/* or no heading; see note */}
        <Item value={ASK_CEO_VALUE} icon={Sparkles} hint={askCeo.isPending ? 'Opening…' : undefined} onSelect={ask}>
          {`Ask ${ctx.askCeo.name}: ${query}`}
        </Item>
      </Command.Group>
    )}
    <Command.Empty ...>  {/* unchanged; cmdk hides it because the Ask item counts */}
    ...existing groups unchanged...
  </Command.List>
  {askCeo.isError && (
    <p role="alert" className="border-t border-line px-4 py-2 text-xs text-danger">
      Could not open the chat with {ctx.askCeo?.name}. Try again.
    </p>
  )}
```

Notes for the builder:

- Render the Ask group **first in the JSX**, before `Command.Empty` and Actions, so DOM order and score order agree and `W()` selects it.
- Keep the value a fixed sentinel, not the query. cmdk keeps the selected `value` across renders, and a sentinel keeps "selected = Ask" stable while typing. The label shows the text.
- Render the label as **one string** (`Ask ${name}: ${query}`). The option's accessible name is then the full text: the `truncate` class only clips it visually, and the text itself is never cut.
- The heading is the builder's choice: a visible `GroupHeading` "Ask" or none (`Command.Group` without `heading`). Prefer no visible heading: the row explains itself and matches the design's single "Ask Ada" row. A `Command.Group` is still needed so the item has a group to sort first in.
- Pass `query`, not `debounced`, so the text is the exact current text. `openCeoChat` trims only the ends.
- Do not `close()` before the mutation succeeds: `PaletteBody` would unmount and TanStack's per-call `onSuccess` would not fire. Ignore repeated selects while pending.
- `Sparkles` is already imported. Add imports for `useCeoChat` (`../../api/queries/ceo.ts`) and `openCeoChat` (`../../lib/openCeoChat.ts`).
- Leave the existing hard-coded "Ada" page item alone (out of scope, as the planner noted).
- Update the input `placeholder` to mention asking only if the builder wants to. It is optional: the top-bar label already says "Ask Ada or search". No `AppShell` trigger change is needed.

### 2. `apps/web/src/components/shell/AppShell.tsx` (one line)

In the `CommandPalette ctx`, next to `...(ada ? { ada } : {})`:

```ts
...(ceoLive && cs?.agent ? { askCeo: { name: cs.agent.name } } : {}),
```

The name comes from the organization's configured CEO (the same `useCeoStatus` data that `useCeoName` reads), which meets requirement 6. Keep the change to this one line: GWP-803 and GWP-804 in the same group also edit `AppShell.tsx`.

### 3. Prefill when the chat is already open: `useDraft` / `ChatPanel` / `CeoChat`

- `apps/web/src/components/chat/useDraft.ts`: `useDraft(threadId, initial?, initialKey?)`. Change the reload effect's deps to `[threadId, initialKey]` and keep the biome-ignore comment. It still reads `initial !== undefined ? prefilled(initial) : read(threadId)`. With `initialKey` undefined, the behaviour is exactly as today.
- `apps/web/src/components/ChatPanel.tsx`: add the prop `initialDraftKey?: string` ("changes when a new prefill arrives for the same thread") and pass it to `useDraft`.
- `apps/web/src/pages/CeoChat.tsx`: read `const location = useLocation()` (it already calls `useLocation()` inline). Pass `{...(prefill ? { initialDraft: prefill, initialDraftKey: location.key } : {})}`.
- Each navigation has a new `location.key`, so a second Ask with the same text on the same thread still refills the box. Re-renders without navigation do not reset the draft. `Chat.tsx` needs no change, because CEO threads redirect to `/ceo-chat`.
- Trade-off: a prefill replaces an unsent draft that the person typed in that chat. That is the same as Ask DevOps today, and the person asked for it.

### 4. Help article `apps/web/src/help/articles/getting-started.md`

- Line 78: "**Ask Ada or search**: opens the command palette (Ctrl K), where you can search or ask Ada (Owner)."
- "Command palette" section: say that for the Owner, when something is typed, the first result is **Ask Ada: <your text>**. Enter opens Ada's chat with the text in the message box, ready to send (not sent). The arrow keys pick a search result instead, so "Press Enter to go to the first result" needs that nuance. Use "Ada" as the article already does.
- Check whether the help articles have a test that snapshots headings or anchors (`apps/web/src/test/help*.test.*`). Keep the `{#command-palette}` anchor.

### Files not changed

- Server: no change.
- `openCeoChat.ts`: no change.
- `ChatDrawer.tsx`: no change. It is the agent chat drawer, and CEO threads live on `/ceo-chat`.
- The "Ask DevOps…" action, the menu colours and Home/setup: no change (other cards).

## Acceptance criteria mapping

| AC | Design | Test (in `apps/web/src/test/palette.test.tsx` unless named) |
|---|---|---|
| Typing any text shows "Ask Ada: <text>" first, selected by default | Ask group first in the JSX, filter score 2, sentinel value | (a) Render with `ctx.askCeo = { name: 'Ada' }` and type "board". The first `role=option` is "Ask Ada: board" with `aria-selected="true"`, and "Board" (Pages) is still listed after it. |
| A question matching nothing shows Ask Ada instead of only "Nothing matches" | registered item counts, so `Command.Empty` hides | (b) Type "zzqx why is it slow?" (the existing card search mock returns TOY-7 for any query, and the palette filter hides it because the words do not match). The "Ask Ada: zzqx why is it slow?" option is present and "Nothing matches." is absent. |
| Choosing it opens Ada's chat with the text, unsent | `useCeoChat` + `openCeoChat`; `useDraft` key fix | (c1) Mock fetch `POST /api/ceo/chat` → `{ threadId }`. **Enter** routes to `/ceo-chat/<id>` with `state.ceoPrefill` equal to the typed text (`Where` renders `location.state`), and the palette closes. (c2) Same with a **click**. (c3) Exactness: `"  Ça va? Größe — 東京, 3 × 4!  " + "x".repeat(3000)` arrives as the same string without the end spaces (inner spaces, non-ASCII and length kept). (c4) No `sendChat` happens: `ceo-chat-page.test.tsx` gets a test where `/ceo-chat/T` opened with `ceoPrefill` shows the text in the composer and the socket send mock was not called. (c5) `ceo-chat-page.test.tsx` gets a test where, already on `/ceo-chat/T`, a second navigation to `/ceo-chat/T` with a new `ceoPrefill` puts the new text in the box (covers the `useDraft` key fix). A `chat-draft-pasted` style unit test of `useDraft` with a changing `initialKey` also works. |
| Search results and commands still appear and work below | no change to the other groups; their scores stay 1 | (e) Type "autosave": the order is Ask first, then the TOY-7 card. ArrowDown then Enter routes to `/cards/TOY-7`. The existing tests (New card, New project, moved pages, Ctrl+K) stay green: they pass no `askCeo`, so the item is absent there. |
| Empty input: no empty Ask item | `showAsk` needs a non-blank query | (d) Open the palette: no "Ask" option. Type "   " (spaces only): no "Ask" option. Also no Ask item without `ctx.askCeo` (non-owner, or CEO not live). |
| Name from the organization's CEO | `ctx.askCeo.name` from `useCeoStatus` in `AppShell` | (f) With `askCeo: { name: 'Margo' }`, the option reads "Ask Margo: hi". |
| Tests cover first result, no-match and chat opening | (a), (b), (c*) | |
| Error path | inline alert, palette stays open | (g) `POST /api/ceo/chat` → 500: the palette stays open and shows the alert. |

Regression suite to run: `palette.test.tsx`, `ceo-chat-page.test.tsx`, `ask-devops.test.tsx`, `chat-draft-pasted.test.tsx` and the full web unit suite. E2E is for the tester (see the `e2e-change` note for `polish.spec.ts`).

## Risks

- **cmdk upgrade.** The design relies on the custom-filter score ordering, which is cmdk's documented behaviour (`filter` returns a rank, and higher sorts first). Test (a) guards it.
- **Who sees the item.** Non-owners and owners without a live CEO do not see it, so for them a no-match search still ends in "Nothing matches." This is deliberate: they cannot chat with the CEO (`CeoChat` refuses non-owners). Requirement 2 is met for every person who can ask Ada.
- **`AppShell.tsx`** is shared with GWP-803 and GWP-804 in the same group. The one-line change keeps conflicts trivial.
- **E2E.** In `polish.spec.ts`, Enter would open Ada's chat when the signed-in user is the Owner with a live CEO. The tester changes it (recorded).
