# GWP-679 Desk: a failed refresh must not close the open item or lose what the owner typed

Scope: `apps/web` only. No server, query-client default or retry change.

## 1. The question

When a background refresh of the Desk fails, the open item disappears. An open dialog ('Edit follow-ups') closes, and
what the owner typed is lost. Where does this happen (Desk, card page, chat with Ada), and what is the smallest change
that keeps the last good data and the typed text on screen with the error above them? The 401 (session ended) and
first-load-failure behaviour must stay as they are.

## 2. Findings

### 2.1 What TanStack Query does on a failed refetch

`@tanstack/react-query` is 5.x. When a refetch fails after an earlier good fetch, the query keeps `data` (the last good
value). `status` becomes `'error'`, so `isSuccess` is false, `isError` is true, `error` is set and `isPending` is false.
`isRefetchError` is true in that case and `isLoadingError` is true when there never was data. Nothing in the query
options needs to change: the data is already there. The bug is only in how the pages read the query state.

The global defaults (`apps/web/src/main.tsx`) are `retry: !(4xx) && count < 2` (one try plus two retries for 5xx, none
for 4xx), `staleTime` 15 s, `refetchOnWindowFocus`. The socket's reconnect calls `qc.invalidateQueries()` for
everything (`ws/socket.ts:61`). So a server restart refetches every mounted query, and each refetch fails. These stay
unchanged.

### 2.2 Desk (`apps/web/src/pages/Desk.tsx`, function `Desk`): the pattern is present

- `items`, `decisions`, `ordered` and `selected` are computed from `open.data`, so they keep their values on a failed
  refetch.
- Desktop (and the phone list view): the list and the item pane are inside
  `{!nothingOpen && !onlySnoozed && open.isSuccess && (<div grid>…<DeskItemView/>…)}` (line 441). On a failed refetch
  `isSuccess` turns false, so the grid unmounts. That unmounts `DeskItemView` → `DeskItem` → `AnswerForm` (the `typed`
  state), or `PhaseDeskItem` (the `editOpen`/`draft` state of the 'Edit follow-ups' dialog). When the next good refresh
  arrives, the grid mounts again with fresh state, so the typed text and the dialog are gone. **This is the bug.**
- `nothingOpen = open.isSuccess && …` (line 313): on a failed refetch of an empty list, the empty state disappears
  too. This is cosmetic, but it should follow the same rule.
- The effect at line 252 (`if (!open.isSuccess) return;`) keeps `last.current` (the item that is open, used for
  auto-advance) up to date. It should use the same "has a list" condition.
- Phone with an item open (line 342, `if (mobile && selected) return …`): this branch has no `isSuccess` gate, so the
  item and its typed text already survive. But it renders **no ErrorBox**, so the failure is silent. That breaks the
  "the error is never swallowed" constraint.
- The `ErrorBox` at line 367 already shows `open.error` above the list on desktop. It is rendered at a fixed position,
  and it renders `null` when there is no error, so showing or hiding it does not shift the siblings that follow it. It
  causes no remount.
- `SnoozedList` (line 635): `if (list.error) return <ErrorBox/>` replaces the snoozed list on a failed refresh. There
  is no typing there (only Unsnooze buttons). The planner asked whether to keep the stale list there too: yes, apply the
  same rule (it is 3 lines, see 4.2).
- The `closed` query (history counts, ClosedByCeo) has no gate and stays as it is.

Desk item components: `PhaseDeskItem` keeps `editOpen`, `draft` and `reason` in local `useState`. The recent test in
`phases.test.tsx` ("keeps a new custom item and its text when the desk refreshes while the dialog is open") shows that
a re-render with a new `item` prop keeps the dialog and the draft. `AnswerForm`, `ApprovalDeskItem`, `QaDeskItem` and
`JourneyDeskItem` also keep their typed state locally, with no effect that resets it from `item`. Nothing keys these
components on data that changes on refresh (`DeskItemView` has no `key`, and the pane is at a fixed position). **These
components need no change.** They only must not be unmounted, which the Desk fix ensures.

### 2.3 Card page (`apps/web/src/pages/CardDetail.tsx`, function `CardDetail`): the pattern is present

`useCard` polls every 30 s (`refetchInterval: 30_000`, `api/queries/cards.ts:16`). `if (q.isError) { return <error
screen/> }` (line 175) replaces the whole `CardDetailView`, including `ThreadPanel` with its comment box (`body`
state, line 1186), whenever a refresh fails. Within 30 s of a server restart, the comment the owner was typing is gone.
**Fix it.**

### 2.4 Chat with Ada: absent in ChatPanel and ChatDrawer, present in the CEO chat page

- `ChatPanel` (`components/ChatPanel.tsx`): the only gate is `if (messages.isPending) return <Spinner/>` (line 213),
  which is the first load only. On a failed refetch, `messages.data` is kept, `MessageList` and `Composer` stay
  mounted, and `<ErrorBox error={messages.error}/>` (line 293) is shown above the composer. The draft is in
  `useDraft` (localStorage per thread). `chatQuery.isPending` (line 298) is also first-load only. **No change.**
- `ChatDrawer` (`components/ChatDrawer.tsx`): it renders `<ChatPanel>` whenever `threadId` (local state) is set (line
  251). There is no query gate. **No change.**
- `CeoChat` page (`pages/CeoChat.tsx`), the actual "Chat with Ada" page: `if (owner && status.isError) return
  <ErrorBox/>` (line 59) replaces the whole page, including `ChatPanel`, when the `['ceo','status']` query fails. The
  socket invalidates `['ceo']` on chat events (`ws/socket.ts:155, 219`), and on reconnect it invalidates everything.
  So a failed status refresh during a conversation unmounts the chat. On recovery it remounts: the stream and pending
  state are lost, and with a `ceoPrefill` the draft is reset to the prefill. **The pattern is present; fix it.**
- `standing.isError` (line 74) is a mutation (opening the standing chat), not a refresh. R7 leaves it as it is.
- `pages/Chat.tsx` gates on `chat.isPending` only. **No change.**

### 2.5 401 / session ended today

There is no Desk-specific 401 handling. A 401 on `/api/desk` (no retry, because it is a 4xx) today hides the list and
shows the ErrorBox with the server's message. The sign-in itself is done by `Layout` (`components/Layout.tsx:53`):
when `useMe()` refetches and gets 401 it returns `null`, and `Layout` navigates to `/login?next=…`. `useMe` refetches
on staleness or focus, and on socket reconnect. Nothing on the Desk, card or chat pages triggers or delays it, and this
design keeps it so: `Layout`, `auth.ts` and `client.ts` are not touched.

## 3. Options

| Option | What | Verdict |
|---|---|---|
| A. `placeholderData: keepPreviousData` on the queries | Only helps when the **key** changes. It does nothing for a failed refetch of the same key. | Does not fix the bug. |
| B. Change the global defaults (`retry`, `throwOnError`, ...) | Forbidden by the constraints, and it does not address the `isSuccess` gates. | No. |
| C. Copy the last good data into component state | Duplicates what the query cache already keeps, and risks drift. | No. |
| **D. Render from "last good data" instead of `isSuccess`/`isError`**, with the error above it, through one tiny helper used only by these pages | Uses the data v5 already keeps. A few lines per page, and no remount if the structure is kept fixed. | **Recommended.** |

Within D, the 401 case: (i) keep the stale data on 401 too, or (ii) drop it on 401 and render exactly as today. The
recommendation is **(ii)**. It is literally "as before" (R4, AC 'Desk, 401'). The session is gone, so an answer could
not be sent anyway. The sign-in (Layout/useMe) wipes the cache (`qc.clear()` on the next login). Showing stale
decisions under a "not signed in" error invites a useless click.

## 4. Design

### 4.1 New helper `apps/web/src/lib/lastGood.ts`

Used only by Desk.tsx, CardDetail.tsx and CeoChat.tsx.

```ts
import { ApiError } from '../api/client.ts';

/** The session ended (401): the sign-in flow takes over, so no stale data is kept on screen. */
export const isSessionEnded = (e: unknown): boolean => e instanceof ApiError && e.status === 401;

/**
 * The data of a query's last good fetch, also while a later refresh has failed (TanStack Query keeps it), so a page
 * where the owner types keeps showing it with the error above. Undefined when there never was a good fetch, or when
 * the refresh failed because the session ended: the page then shows the error as before.
 */
export function lastGood<T>(q: { data: T | undefined; error: unknown }): T | undefined {
  return isSessionEnded(q.error) ? undefined : q.data;
}
```

Unit test it in `lib.test.ts` or in the new test file: data and no error → data; data and 500/403 → data; data and
401 → undefined; no data and 500 → undefined.

### 4.2 Desk.tsx

1. In `Desk()`, right after `const open = useDesk(...)`: `const list = lastGood(open);` and
   `const hasList = list !== undefined;`.
2. Replace every `open.data` read in `Desk()` with `list`: `decisions` (l.201), `items` (l.204-209), `cardRef`
   (l.212) and `counts` (l.301). On 401, `items` and `selected` are then empty or null, exactly as the page shows
   today. On 500/403 they are the last good list.
3. Line 253: `if (!open.isSuccess) return;` → `if (!hasList) return;`, and change the dependency to `hasList`.
4. Line 313: `nothingOpen = hasList && items.length === 0 && …`.
5. Line 441: `{!nothingOpen && !onlySnoozed && hasList && (` instead of `open.isSuccess`. Keep everything else in the
   JSX exactly where it is (slot positions unchanged, so `DeskItemView` is never remounted).
6. Phone branch (line 342-356): add `<ErrorBox error={open.error} onRetry={() => open.refetch()} />` between the back
   `Link` and `{itemView}`. Render it **always** (it returns null without an error), so that `itemView` keeps its child
   position and is not remounted when the error comes or goes. Optionally give it a `mb-3` wrapper. If you wrap it,
   always render the wrapper too, or the slot changes.
7. The desktop ErrorBox (line 367) stays as it is. It already shows `open.error` above the list. On 401, behaviour is
   unchanged: error, no list.
8. `SnoozedList` (line 635-648): replace `if (list.error) return <ErrorBox/>` with
   ```tsx
   const items = lastGood(list)?.items;
   if (!items) return <ErrorBox error={list.error} onRetry={() => list.refetch()} />;
   ```
   Render the existing empty state or `<ul>` below an always-present `<ErrorBox error={list.error} onRetry=…/>`. Wrap
   both in a fragment. There is no typing here, so a remount is harmless, but keep the order fixed anyway.
   (`isPending` is checked first, as now.)
9. `useDesk` in `api/queries/desk.ts`: **no change**.

Do not add keys tied to `dataUpdatedAt` or to the item version, and do not wrap `DeskItemView` in anything that depends
on `isSuccess`/`isError`.

### 4.3 CardDetail.tsx

```tsx
const q = useCard(ref);
const card = lastGood(q);
const workflows = useWorkflows(card?.card.projectId);   // was q.data?.card.projectId
if (q.isPending) return <skeleton/>;                     // unchanged
if (!card) { const err = q.error as {...}; return <existing error screen/>; }   // was: if (q.isError)
… candidates from card.card.workflowKey / workflowVersion …
return <CardDetailView data={card} workflow={wf} refreshError={q.error} onRetry={() => q.refetch()} />;
```

- `if (!card)` covers both "first load failed" (404 'Card not found', `ambiguous_ref` candidates, ErrorBox, all as
  now) and 401 (as now). When not pending, a query always has either data or an error.
- `CardDetailView` gets two **optional** props, `refreshError?: unknown` and `onRetry?: () => void`. Render
  `<ErrorBox error={refreshError} onRetry={onRetry} />` as an always-present child near the top of its root `<div
  className="mx-auto max-w-6xl">`. Put it right after the `{mobile && (...)}` back row and before the page header, so
  it sits above the card on phone and desktop. Because it is always rendered, it does not shift the later children,
  and `ThreadPanel` (the `body` state) is not remounted. `CardDetailView` is exported, and tests may render it
  directly: optional props keep them compiling.
- A 404 on refresh (the card was deleted) now shows the last card with the error above. That is the card's rule (the
  error is visible), and it is accepted.

### 4.4 CeoChat.tsx

- Line 59: `if (owner && status.isError && !lastGood(status)) return <ErrorBox …/>`. With no good status ever, or on
  401, the behaviour is unchanged.
- In the chat column, next to the existing `<ErrorBox error={… startNew.error} />` (line 149), add an always-rendered
  `<ErrorBox error={status.error} onRetry={() => status.refetch()} />` (only non-null while a status refresh has
  failed). `ChatPanel` keeps `key={threadId}`, so it is not remounted.
- `hired`, `ceoName` and `agent` already read `status.data`, which is the stale value during an error. That is fine,
  because the 401 path returned above.
- `ChatPanel`, `ChatDrawer`, `Composer`, `MessageList` and `Chat.tsx`: **no change** (see 2.4). The handoff must say
  so.

### 4.5 Files

| File | Change |
|---|---|
| `apps/web/src/lib/lastGood.ts` | new: `lastGood`, `isSessionEnded` |
| `apps/web/src/pages/Desk.tsx` | `Desk`: list from `lastGood`, `hasList` instead of `isSuccess` (3 places), ErrorBox in the phone branch. `SnoozedList`: stale list under the error |
| `apps/web/src/pages/CardDetail.tsx` | `CardDetail`: `lastGood` gate. `CardDetailView`: optional `refreshError`/`onRetry`, with an ErrorBox at the top |
| `apps/web/src/pages/CeoChat.tsx` | status error gate only without last good data, plus an ErrorBox above the chat |
| `apps/web/src/test/desk-refresh-failure.test.tsx` | new (see 6) |
| `apps/web/src/test/card-detail-refresh-failure.test.tsx` (or a case in an existing card test) | new |
| `apps/web/src/test/ceo-chat-page.test.tsx` | one new case |

The expected diff is about 40 lines of product code plus the tests. The size is small, as the card says.

## 5. Risks and traps

- **Remount through a changed child position.** Never render an ErrorBox (or its wrapper) conditionally *before*
  the item view, the `CardDetailView` content or `ChatPanel`. Always render it and let it return null. Today's
  `{cond && <X/>}` slots are fine as they are.
- **Modal dialogs hide the page from the accessibility tree.** While 'Edit follow-ups' (a Radix Dialog) is open, the
  Desk ErrorBox behind it is `aria-hidden`. In the test, find it with `getByRole('alert', { hidden: true })` or by its
  text, not with a plain `getByRole('alert')`.
- **Retries in tests.** The test QueryClients use `retry: false`, so one 500 is "the refresh failed after the
  retries". The production retry function is not touched, and in production a 5xx reaches the error state only after
  its retries, which is the same end state. Do not add a retry change to make the tests look closer to production.
- **Triggering the refresh in tests.** Keep the `QueryClient` in the test, change what the stub returns, then
  `await act(() => qc.refetchQueries({ queryKey: ['desk'] }))` (or `['card', ref]`, `['ceo']`). For the card page,
  `refetchInterval` is 30 s: refetch explicitly instead of using fake timers.
- **401 must not keep stale data.** This is covered by `lastGood`. Do not special-case 401 anywhere else, and do not
  call `useMe`/`invalidateQueries(meKey)` from these pages: the sign-in flow stays in `Layout` alone.
- **`Desk` effect deps.** Biome's exhaustive-deps lint: when line 253 switches to `hasList`, update the dependency
  array to match.

## 6. Tests (map to the acceptance criteria)

New `apps/web/src/test/desk-refresh-failure.test.tsx`. Copy the `show()` harness from `desk-one-item.test.tsx`
(`stubApi`, `Fail`, `deskItem` from `ceo-fixtures.tsx`), but keep the `QueryClient` in a variable so the test can call
`qc.refetchQueries({ queryKey: ['desk'] })`. Mutate `state.open` between `list([...])` and `new Fail(...)`.

| AC | Test |
|---|---|
| Desk, 500 | Open a question item (`AnswerForm`) and type into the 'Answer' TextArea. `state.open = new Fail(500,'boom')` and refetch. Assert `desk-list`, `desk-item-<id>`, the typed value and the error alert (with "boom" text) are present. |
| Desk, 403 | The same with `new Fail(403,'no access','forbidden')` (`it.each` over 500/403). |
| Desk, recovery | Continue the case: `state.open = [item]` and refetch. Assert no alert, the typed value is unchanged, click 'Answer', and assert `POST /api/desk/<id>/answer` with `body.answer === typed`. |
| Desk, dialog | A `phase_done` desk item with `phase: block()` (copy the minimal `block()` from `phases.test.tsx`, and stub `GET …/deploy-targets` as that test does). Click `phase-edit-followups`, change a value in the dialog (for example add a custom item and type an instruction, as the refresh test there does), refetch with 500, then 403, then good. After each step, assert `edit-followups-dialog` is still open with the changed value. Then Save and assert `PUT /api/phases/<id>/followups` carries the change. |
| Desk, phone | (constraint: mobile) `setMobile(true)`, open the item, type, refetch with 500. Assert the item, the text and the alert. |
| Desk, 401 | Refetch with `new Fail(401,'Not signed in','unauthenticated')`. Assert the alert is shown and `desk-list` / the item are gone, as before. This case must pass on the base commit too: run it there once to prove "unchanged". `Layout`/`auth.ts` are not in the diff. |
| Desk, first load fails | The existing test "the loading state is the skeleton, and the failed state retries…" in `desk-one-item.test.tsx` already covers it. Add an assertion there or in the new file that `desk-list` is absent. |
| Snoozed | `?filter=snoozed` with one snoozed item, then refetch with 500: the snoozed row and the alert are both visible. |
| Card page | Render `CardDetail` at `/cards/:ref` (see `card-reopen.test.tsx` / `card-edit.test.tsx` for a `GET /api/cards/…` fixture). Type in the 'Comment' MentionBox, refetch `['card', ref]` with 500: the card title, the typed comment and the alert are there. A good refetch removes the alert, then Post comment sends `POST …/comments` with the text. Also add a first-load 500 → error screen, no thread. |
| Chat with Ada | In `ceo-chat-page.test.tsx`: mount `/ceo-chat/<id>`, type in the composer, make `GET /api/ceo/status` return `Fail(500)` and refetch `['ceo','status']`. The composer still has the text, the messages list is there, and the alert is shown. A good refetch clears it, and send calls `socket.sendChat` with the text (spy as in `chat.test.tsx`). |
| lastGood unit | The four cases in 4.1. |
| Existing suites | `pnpm --filter @aom/web test`, `typecheck`, and biome lint. In particular `desk*.test.tsx`, `phases.test.tsx`, `card-*.test.tsx`, `ceo-chat-page.test.tsx`, `chat*.test.tsx` and `mobile.test.tsx`. |

The handoff must state: ChatPanel, ChatDrawer and Chat.tsx have no such gate and are unchanged. The fix for "chat with
Ada" is in the CeoChat page.

## 7. Acceptance criteria → design

| AC | Covered by |
|---|---|
| Desk, 500 / 403: list, item and text stay, with the error above | 4.2 steps 1-5 (desktop) and 6 (phone). The ErrorBox at l.367 and the new phone ErrorBox |
| Desk, recovery | No remount (fixed slots), so the `AnswerForm` state survives. The error clears with `open.error` |
| Desk, dialog | `PhaseDeskItem` is not remounted, so `editOpen` and `draft` survive (proven at component level by the existing phases test) |
| Desk, 401 unchanged | `lastGood` → undefined on 401. Layout/useMe untouched |
| Desk, first load fails | `hasList` false without data → error only, as now |
| Card page | 4.3 |
| Chat with Ada | 4.4 (CeoChat page). ChatPanel and ChatDrawer: pattern absent, no change |
| Existing tests, typecheck, lint | 6 |
