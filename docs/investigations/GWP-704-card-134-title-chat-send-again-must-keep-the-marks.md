# GWP-704: "Send again" must keep the marks of pasted text

Design report. First read: working branch `development` at 016675fda (before GWP-682). Revised after GWP-682 landed
(`development` at d71658c1f): see section 7 for what was checked and what changed. Line numbers below are for d71658c1f.

## 1. Question

Text the owner pasted must never count as the owner's own words, however the app sends it again. Today the paste marks
live only in the `data.pasted` of the owner's message, and they come from the browser for that one send. Any path that
re-sends or puts back the same text without the marks makes pasted text look typed. Which paths do that, and how does
the server stay the only authority on the marks of re-sent text?

## 2. Findings (current code)

### 2.1 Where marks are written and read

- `apps/server/src/chat/relay.ts:106` `pastedRanges(pasted, length)`: clips the browser's ranges to the body and keeps
  at most 50. Written into `data` of the owner's message **only in `sendCeo`** (`relay.ts:661`).
- Direct chat (`send` -> `directPreflight` -> `beginDirect`, `relay.ts:209-244`, `315-383`): the owner's message data is
  `{ clientMsgId, resendOf? }` only (`relay.ts:372-375`). Paste ranges from the browser are not passed to `beginDirect`
  and are dropped. This does not matter for the owner's word (only CEO owner turns can carry it, see `ownerTurnOf`),
  but it is inconsistent.
- `apps/server/src/ceo/owner-word.ts:179-196`: reads `data.outside` (refuse `api_message`) and `data.pasted` (passed to
  `wordsInOwnText`, which drops those ranges from the owner's own text). The message is found by
  `ceo_turns.message_id`, so the marks are whatever is on **that message row**. The exclusion logic is correct; it just
  needs the right marks on the row.
- `data.outside` is set only by key chats (`apps/server/src/ceo/key-chat.ts:171`, `{ source: 'api_key', keyId }`).
- `packages/shared/src/protocol/browser.ts`: `pasted` on `chat.send`, documented as "only narrows" (safe to trust
  because a client can only add marks, never remove server-held ones). This stays true after this card.
- Idempotency (`owner-word.ts:198-203`): one decision per `(message_id, desk_item_id)`. A resent message has a new id, so
  this check alone does not stop a second decision; what stops it today is that the item is no longer `open` after the
  first decision.

### 2.2 Web

- `apps/web/src/components/ChatPanel.tsx:76` keeps pasted **strings** in a ref (`pasted.current`), fed by
  `Composer onPaste` (`:316`). At send (`:191`) `pastedRangesOf(body, pasted.current)` turns them into ranges, only for
  text typed in the box (`text === undefined`); for `send(text)` (suggestions and "Send again") ranges are `[]`.
  `pasted.current` is cleared on send (`:203`).
- "Send again" (GWP-682): `MessageList onResend={(m) => send(m.body, { resendOf: m.id })}` (`ChatPanel.tsx:263`). On a
  `chat.error` with `notAnswered` the text is **not** put back in the box (`:138-143`).
- `apps/web/src/components/chat/useDraft.ts`: the box text is saved per thread in `localStorage` under
  `aom.chatDraft.<threadId>` as a raw string. **No paste information is stored.** After a reload, a crash of the tab or
  leaving and coming back, the restored draft has no marks: pasted text in it is sent as typed.
- `ChatPanel.tsx:144-152`: on any other `chat.error` (busy, offline, project paused, runner error ...) the lost message is
  put back in the box (`setDraft(d => d || lost.body)`), but `pasted.current` was already cleared at send. **The refill
  loses the marks.** If the owner then presses Send, pasted text counts as typed. This is a real hole today,
  independent of GWP-682.
- `initialDraft` (CEO prefill via `openCeoChat`, `apps/web/src/lib/openCeoChat.ts`): the app puts text in the box: "Ask
  DevOps: ...", "New intake: ...", the repeats text with an agent-derived job title (`RepeatsSection.tsx`) and "Context
  (from the page I was on)" lines that hold page/card titles (org text). Today it counts as typed if the owner just
  presses Send.
- `initialMessage` (BuilderChat opening, `ChatPanel.tsx:157-169`): sent automatically to a builder chat, and refilled
  into the box on failure. Not a CEO thread: the owner's word never applies.
- `CEO_SUGGESTIONS`: constant app text, no decision words.
- `apps/web/src/api/queries/chats.ts` `useRestoreChat`: this is **un-archiving a chat** (`POST /chats/:id/restore`), not a
  refill of text. Nothing is re-sent. No change.
- Socket `disconnected` (`ChatPanel.tsx:105-108`): the stream stops, the sent message stays in the thread; nothing is put
  back in the box. No change.

### 2.3 Server re-send paths

- `drainThread` / `onReconnect` / `decideQueued`: start a queued CEO turn with the **stored message row**
  (`ceo_turns.message_id`). The owner's-word check reads that same row: marks intact. No change; add a regression test.
- CEO `retry_of` (GWP-682, `ceoRetryQueued`, `relay.ts:1067-1089`): queues a new turn with **the same `messageId`** and
  keeps `source: 'web_session'` of the failed turn; no new message is posted. Marks intact by construction.
- Direct `retryOf` (GWP-682, `startDirectRetry` -> `beginDirect` with `retryOf`, `relay.ts:357-359`): posts no new
  message, answers the same stored row. Marks intact by construction.
- `resendOf` (GWP-682, `relay.ts:225-235`): a **new message** with a new id. This is the hole the card is about: its
  `data.pasted` comes from the request, and the web sends none.
- `resendOf` validation (GWP-682): `SELECT 1 FROM thread_messages WHERE id=$1 AND thread_id=$2 AND author_kind='user' AND
  author_user_id=$3`. An id that fails this is **dropped silently** (the code comment says so) and the message goes on
  as a plain send with the request's ranges. It is not refused. (`thread_messages` has no deleted column, so "not
  deleted" is not part of the check.)

## 3. Options

| Option | How | Verdict |
|---|---|---|
| A. Web sends the original's ranges with "Send again" | `ChatPanel` passes `m.data.pasted` | Rejected as the fix: the browser could leave them out (AC 2). Allowed as an extra only. |
| B. Server copies marks from the original on `resendOf`; client ranges may only add | One pure helper used by `send` and `sendCeo` | **Chosen**: the server already looks up the original row (GWP-682 validates it). |
| C. Owner's-word check follows `data.resendOf` back to the original and unions its marks at read time | Change in `owner-word.ts` | Rejected: changes the exclusion path the card says to keep, and a message's marks would no longer be on the message. B keeps "marks stay in the message's data". |

For the browser draft: store the paste strings next to the text (one JSON value per thread, atomic), and fail closed
(the whole box counts as pasted) when they cannot be restored.

## 4. Design

### 4.1 Server: `apps/server/src/chat/resend-marks.ts` (new, pure)

```ts
import type { PastedRange } from '@aom/shared';
// `pastedRanges` moves here from relay.ts (check importers with grep; re-export from relay.ts if a test imports it
// from there), so there is no import cycle.

/** The marks of an owner's message: `data.pasted` and `data.outside` (absent when none). */
export interface MessageMarks { pasted?: PastedRange[]; outside?: unknown }

const MAX = 50;

/** A re-send whose original could not be found or is not the sender's: there is nothing to copy, so all of it is pasted. */
export const UNKNOWN_ORIGINAL = { body: '', data: {} } as const;

/**
 * The marks a new owner message gets. Without an original: the composer's ranges (as today). A re-send ("Send again"):
 * the original's marks always apply; the request's ranges may only add to them. Different text from the original: the
 * whole message counts as pasted. `outside` is copied as it is.
 */
export function messageMarks(
  original: { body: string; data: unknown } | null,
  body: string,
  requested: ReadonlyArray<PastedRange> | undefined,
): MessageMarks {
  if (!original) return pastedRanges(requested, body.length);
  const data = (original.data ?? {}) as { pasted?: unknown; outside?: unknown };
  const outside = data.outside ? { outside: data.outside } : {};
  const whole = { pasted: body.length ? [{ start: 0, end: body.length }] : [], ...outside };
  if (body !== original.body) return whole;
  const stored = storedRanges(data.pasted);
  if (stored === null) return whole; // malformed stored marks: fail closed
  const merged = coalesce([...stored, ...clip(requested ?? [], body.length)]);
  if (merged.length > MAX) return whole; // never drop a mark to fit the cap
  return { ...(merged.length ? { pasted: merged } : {}), ...outside };
}
```

- `storedRanges(v)`: `undefined` -> `[]`; an array of `{start,end}` non-negative integers -> the array; anything else ->
  `null`.
- `coalesce`: sort by start, merge overlapping or touching ranges. Clip: as `pastedRanges` does (min with length, drop
  empty).
- "Same text" is exact string equality with the stored body. The web trims before sending (`ChatPanel.tsx:186`) and
  the stored body is the trimmed one, so "Send again" of an unchanged message is equal.
- Chains (a re-send of a re-send) keep the marks, because each re-sent message carries its original's marks.
- `UNKNOWN_ORIGINAL.body` is `''` and a sent body is never empty, so it always takes the "different text" branch.

### 4.2 Server: `relay.ts`

- `send` (`relay.ts:225-234`): the `resendOf` lookup changes from `SELECT 1` to `SELECT body, data` with the same
  `WHERE` (same thread, `author_kind='user'`, `author_user_id` = sender). Compute the marks once here and pass them on:

  ```ts
  const original = msg.resendOf ? await one(ctx.pool, `SELECT body, data FROM thread_messages WHERE ...`, [...]) : null;
  const resendOf = original ? msg.resendOf : undefined;
  // A request that names a message to send again always goes through the re-send rule; an id that is not a message
  // of this thread by this user has nothing to copy, so the whole body counts as pasted.
  const marks = messageMarks(msg.resendOf ? (original ?? UNKNOWN_ORIGINAL) : null, msg.body, msg.pasted);
  ```

  **Revised (assumption 1):** GWP-682 does not refuse an invalid `resendOf`; it drops the id silently and sends a plain
  message. Keep that behaviour (no new error for the web to handle; the message is still posted and answered, without
  `data.resendOf`), but the fallback must use `UNKNOWN_ORIGINAL`, i.e. mark the whole body pasted. Never send a request
  that carried a `resendOf` through the "no original" branch (that would trust the request's ranges alone).
- `sendCeo`: takes the computed `marks` (add `marks: MessageMarks` to its `msg` parameter, or pass it as an argument).
  Replace `...pastedRanges(msg.pasted, msg.body.length)` (`relay.ts:661`) with `...marks`. Keep GWP-682's
  `...(msg.resendOf ? { resendOf: msg.resendOf } : {})` (`:660`) as it is.
- Direct chat: pass `marks` to `beginDirect` in `opts` (only for the first try, never with `retryOf`) and spread it into
  the owner message `data` next to `resendOf` (`relay.ts:372-375`). This also starts storing paste ranges for direct
  chats (additive, display-neutral; keeps the rule "a re-send never has fewer marks" for every chat). `startDirectRetry`
  posts no message and passes no marks.
- `retry_of` (both kinds): no change. They reuse the failed turn's message row (`ceoRetryQueued` keeps `messageId` and
  `source`; `beginDirect` with `retryOf` posts nothing). Assert it in tests.
- `drainThread`, `onReconnect`, `decideQueued`: no change (they start the stored message).
- `packages/shared/src/protocol/browser.ts`: update the `pasted` doc comment: "On a re-send (`resendOf`) the server
  copies the original's marks; these ranges can only add to them."

### 4.3 Server: `owner-word.ts` (hardening, no loosening)

Exclusion logic stays as is (it reads `data.pasted`/`data.outside` of the turn's message, which now carry the copied
marks). One change to idempotency, so a typed message and its re-sends decide an item at most once even for an item
that stayed open:

```ts
const data = (msg.data ?? {}) as { outside?: unknown; pasted?: PastedRange[]; resendOf?: unknown };
const sameWords = [req.message, ...(typeof data.resendOf === 'string' ? [data.resendOf] : [])];
// SELECT id FROM owner_word_decisions WHERE message_id = ANY($1::uuid[]) AND desk_item_id=$2 AND outcome='decided'
```

`packages/shared/src/ceo/turns.ts` `resendOfData(data)` already reads `data.resendOf` safely; use it. `duplicate` is
returned before the item status check, so Ada gets "already decided on this message" rather than `not_in_conversation`.

### 4.4 Web: draft keeps its marks (`apps/web/src/components/chat/useDraft.ts`)

Stored value, same key `aom.chatDraft.<threadId>`, now JSON: `{"v":2,"text":"...","pastes":["..."],"allPasted":false}`.

- Read: JSON with `v:2` -> as stored. Anything else that is a non-empty string (a draft saved by the old version, or a
  value that fails to parse) -> `{ text: raw, pastes: [], allPasted: true }`: the marks cannot be restored, so the whole
  restored text counts as pasted.
- `initial` (CEO prefill) -> `{ text: initial, pastes: [], allPasted: true }`: app-made text (with org/agent text in it)
  never counts as typed.
- `allPasted` resets to false when the text becomes empty (after a send or when the owner clears the box). `pastes` is
  cleared on send (as `pasted.current` today). Empty text removes the key (as today; `key-chat.test.tsx` keeps
  passing).
- One `useState<DraftState>` with write-through on every change, so text and marks are saved together.

API (tuple extended, existing destructuring keeps working):

```ts
const [draft, setDraft, marks] = useDraft(threadId, initialDraft);
marks.add(text: string): void;                 // Composer onPaste
marks.rangesFor(body: string): PastedRange[];  // allPasted ? [{0, body.length}] : pastedRangesOf(body, pastes)
marks.snapshot(): { pastes: string[]; allPasted: boolean };
marks.restore(s: { pastes: string[]; allPasted: boolean }): void; // adds to the current marks
marks.reset(): void;                           // after a send
```

### 4.5 Web: `ChatPanel.tsx`

- Remove the `pasted` ref; use `marks` from `useDraft`. Typed send: `ranges = marks.rangesFor(body)`.
- `pending` gains the marks snapshot taken at send: `setPending({ id, body, marks: marks.snapshot() })`.
- `chat.error` refill (`:144-152`): when the box was empty and `lost.body` is put back, also `marks.restore(lost.marks)`.
  Write it so both happen only when the refill happens (`d || lost.body` decides it).
- `notAnswered` branch: no change (the text is not put back, confirmed in GWP-682).
- "Send again": keeps `send(m.body, { resendOf: m.id })`. It may pass the original's `data.pasted` as ranges when the
  DTO has it; it must **not** mark the whole body (that would make a typed re-send pasted on the server, since client
  ranges add). Correctness does not depend on it.
- Suggestions and `initialMessage`: no change (constant text / not a CEO thread). Listed in section 5.

### 4.6 Data model and API

- No migration. Marks stay in `thread_messages.data` (`pasted`, `outside`, plus GWP-682's `resendOf`).
- `chat.send` protocol: unchanged by this card (GWP-682 added `resendOf`; `socket.sendChat(threadId, body, id, model,
  resendOf, ranges)` already exists).
- Browser storage: the draft value format above (backward compatible on read, fail closed).

## 5. Path-by-path check (for the card comment, requirement 4)

| Path | Before | After |
|---|---|---|
| `resendOf` "Send again" (GWP-682) | New message with only the request's ranges; web sends none -> pasted text counts as typed | Server copies original `pasted` + `outside`; request ranges only add; changed text -> whole message pasted |
| `resendOf` naming an unknown message / another thread / another author | Id dropped silently, sent as a plain message with the request's ranges | Still sent without `data.resendOf`, but the whole body is marked pasted |
| CEO `retry_of` automatic retry (GWP-682) | Same `message_id` and `source` as the failed turn, no new message | No change; the owner's-word check reads the same row and marks (tested) |
| Direct chat `retryOf` (GWP-682) | Same stored message, no new message | No change |
| Queued CEO turn on reconnect (`onReconnect`/`drainThread`/`decideQueued`) | Starts the stored message: marks intact | No change (regression test) |
| Box refill after `chat.error` (`ChatPanel` pending refill) | Text put back, marks lost (pasted text then sent as typed) | Paste marks restored with the text |
| "Not answered" `chat.error` | Text not put back (only "Send again") | No change |
| Draft restore after reload / tab crash / leaving the chat (`useDraft`) | Text only, marks lost | Text and paste strings stored together; an old or unreadable draft is sent as pasted in full |
| Lost connection (socket `disconnected`) | Nothing put back, message stays in thread | No change needed |
| `useRestoreChat` | Un-archives a chat; no text | No change needed |
| CEO prefill (`initialDraft` via `openCeoChat`) | App text (incl. context lines, agent job titles) counted as typed | Whole prefilled box counts as pasted until emptied |
| CEO suggestion buttons | Constant text, no decision words | No change |
| Builder chat `initialMessage` (+ refill on failure) | Not a CEO thread; owner's word never applies | No change |
| Direct chat `send` | Paste ranges dropped | Marks stored with the same rule (consistency) |

## 6. Acceptance criteria -> design -> test

| AC | Design | Test (builder unless noted) |
|---|---|---|
| 1 Pasted "approve" re-sent with same text: marks copied, refused | 4.1, 4.2 | `apps/server/test/ceo-owner-word.test.ts`, new `describe('Send again keeps the pasted marks')`: open turn with `pasted` "yes, approve" -> brought to not answered (pattern from `chat-turn-retry.test.ts`: act then `chat.error`, or crash the first try and its retry) -> `chat.send` with `resendOf`, same body, same ranges -> new message `data.pasted` equals original; `desk_owner_word` -> `refused words_not_owners`; item `open` |
| 2 Same, ranges left out / empty | 4.1 | same describe: `pasted` omitted, and `pasted: []` -> same result |
| 3 Different body -> pasted in full, refused | 4.1 | same describe: body "yes, approve" + edited suffix -> `data.pasted = [{0,len}]`, refused. Also: `resendOf` of a message in another thread -> no `data.resendOf`, `data.pasted = [{0,len}]` |
| 4 Typed message re-sent: accepted once, carried out once | 4.1, 4.3 | (a) typed "approve 1" cut off before acting -> re-send -> decided; a second `owner-word` call in the same turn -> `duplicate`; one `decided` row; item resolved once. (b) typed message decided, turn cut off after the action -> re-send -> `duplicate`, nothing carried out again |
| 5 `retry_of` keeps marks | 4.2 | same file: pasted message, crash before any action -> retry turn (same `message_id`, `source` kept) -> owner-word refused; plus a message with `data.outside` set by SQL -> re-send copies `outside` -> `api_message` |
| 6 Web: restored draft keeps ranges; missing ranges -> pasted | 4.4, 4.5 | new `apps/web/src/test/chat-draft-pasted.test.tsx`: renderHook `useDraft` stores/restores pastes; legacy raw value -> `rangesFor` whole body; `ChatPanel` refill after `chat.error` sends the paste ranges again; prefill sent as pasted; "Send again" still sends `resendOf` |
| 7 E2E paste, cut off, Send again: item keeps waiting | whole | `e2e/tests/owner-word.spec.ts` (tester; recorded with `aom e2e-change`): reuse `ownerSays(text, paste)`; runner acts then crashes (or crashes twice) -> "Send again" -> refused, item waiting. Control: typed approval re-sent decides exactly once |
| 8 Card comment listing paths | section 5 | builder posts section 5 (updated to what was built) with `aom comment` |
| 9 Existing tests pass | 4.4 keeps key + empty removal | run `ceo-owner-word`, `chat-relay`, `chat-turn-retry`, `composer-pasted`, `chat-not-answered`, `key-chat`, `chat`, `ceo-front-door`, `mobile` tests |

Also unit-test `messageMarks` directly (new `apps/server/test/chat-resend-marks.test.ts`): no original; same body with
stored + extra ranges (union, coalesced); stored ranges and empty request; different body; `UNKNOWN_ORIGINAL`;
`outside` copied; malformed stored marks -> whole; > 50 merged -> whole.

## 7. Assumptions about GWP-682, checked against the landed code (d71658c1f)

1. **Did not hold.** GWP-682 adds `resendOf` to `chat.send` and `send`/`sendCeo` and checks same thread, author =
   sender, `author_kind='user'` (there is no deleted column). An invalid id is **not refused**: it is dropped silently
   and the message goes on as a plain send (`relay.ts:225-235`). Design change (4.2): the lookup selects `body, data`,
   and a request with an invalid `resendOf` gets `messageMarks(UNKNOWN_ORIGINAL, ...)`, i.e. the whole body pasted.
   Test added to AC 3.
2. Holds. The re-sent message's `data.resendOf` is the original id in both `sendCeo` (`:660`) and direct chat
   (`:374`); `resendOfData` in `packages/shared/src/ceo/turns.ts` reads it.
3. Holds. `ceoRetryQueued` (`:1067-1089`) reuses `messageId` and keeps `source: 'web_session'` (the only source value);
   direct `retryOf` posts no message (`:357-359`).
4. Holds. "Send again" is `send(m.body, { resendOf: m.id })` (`ChatPanel.tsx:263`); a `notAnswered` `chat.error` does not
   refill the box (`:138-143`).
5. Holds. Direct chat is `directPreflight` + `beginDirect`; the owner's `ThreadMessagePosted` is built in one place
   (`beginDirect`, `:360-383`), skipped for `retryOf`.
6. Holds. `apps/server/test/chat-turn-retry.test.ts` brings a turn to not answered (act then `chat.error`; or crash the
   first try and the retry). The patterns are local helpers in that file (`crash`, `connect`, `turn`), not exported:
   the builder copies them or moves them to `apps/server/test/helpers/`.
7. (Earlier item 6) `socket.sendChat(threadId, body, id, model, resendOf, ranges)` exists (`apps/web/src/ws/socket.ts`).

## 8. Risks

- Medium security fix. The one real loosening risk is the client-ranges union: client ranges can only **add**; the
  helper never takes fewer than the stored ranges, and falls back to whole-body when it cannot keep them all.
- An invalid `resendOf` must not fall through to the "no original" branch (4.2); that is the one place the landed code
  differs from the first design.
- Web whole-body marking on "Send again" would break AC 4 (typed re-send must stay the owner's word): do not do it.
- Old drafts in browsers become "pasted in full" once after the upgrade: the owner can still decide by typing a new
  message. Acceptable, fail closed.
- `ownerSays` in the e2e spec is also changed by GWP-708: the tester coordinates.
- Many web tests spy on `socket.sendChat` with positional args; the ChatPanel change must keep a typed message without
  pastes calling `sendChat(threadId, body, id)` as today (`mobile.test.tsx`).
