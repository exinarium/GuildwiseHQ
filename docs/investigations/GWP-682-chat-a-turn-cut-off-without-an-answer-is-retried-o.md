# GWP-682: a chat turn cut off without an answer is retried once, otherwise "This message was not answered" with "Send again"

Design for the build. Base commit `dc5cb5dc2`. Repository: GuildwiseHQ (apps/server, packages/shared, apps/web, plus a
small capability line in apps/runner).

## 1. The question

When an owner's chat turn ends without an answer (the shift crashed, the runner reported an error, the workstation was
lost, or the turn was found unfinished at reconcile), the server should start the same turn again once if the turn has not
done anything outside the chat. If the turn did something, or the retry also fails, the chat should show "This message
was not answered" under the owner's message with a "Send again" button. The owner's text must never be lost.

Open points the card leaves to the architect:

- How the server knows whether a turn has "taken an action".
- Where the retry and not-answered state is stored, and how the web finds it.
- How the retry keeps its place in the CEO queue, and how it avoids running while the first shift might still be alive.

## 2. Findings (how it works today)

### 2.1 CEO owner turns (`apps/server/src/chat/relay.ts`, `chat/ceo-turns.ts`)

- `sendCeo` (l.450) appends `ThreadMessagePosted` (the owner's message, `data.turnId`) and `CeoTurnQueued`. It then calls
  `startCeoTurn`, or leaves the turn queued when the workstation is offline or another turn is waiting.
- `startCeoTurn` (l.584) loads the turn, re-checks that the author is still the Owner, builds `chat.start`
  (`buildChatStart`), registers the in-memory `Inflight`, appends `ShiftStarted` + `CeoTurnStarted`, and sends the frame.
  The turn id is also the chat id and the shift id.
- Terminal paths:
  - `applyCeoDone` (l.766): the answer.
  - `applyCeoError` (l.849): a `chat.error` from the runner. This ends the shift as `crashed`, or `stopped` when the error
    is `cancelled`. It also closes pending permission asks. The browser gets `chat.error`.
  - `finishCeo` (l.884): `chat.start` could not be sent, or an exception happened while starting.
  - `reconcileCeoTurns` (l.952): after a (re)connect, any running turn the runner no longer holds fails with "the runner
    restarted before the reply was ready".
  - `workstationLost` (l.1156) skips CEO turns on purpose. A full-power turn keeps running on the runner and delivers its
    reply through the outbox.
- The queue: `drainThread` (l.899) starts the oldest `queued` owner turn of a thread (`ORDER BY queued_at`, at most 72 h
  old) when nothing runs. `onReconnect` (l.924) drains the threads of a workstation that came back. `decideQueued`
  (l.934) handles stale messages. `notify()` (l.1138) drains the thread after every terminal frame.
- `ceo_turns` (migration `2222_ceo_front_door.sql`) is a projection of `CeoTurnQueued` / `CeoTurnStarted` /
  `CeoTurnFinished` (`projections/ceo-front-door.ts`). `queued_at` is the event time. Statuses: queued, running, done,
  failed, dropped. There is no retry marker and no not-answered state.

### 2.2 The owner's direct chat (`ChatRelay.send`, l.157)

- Nothing is persisted per turn except the user message and the chat shift. The `Inflight` lives in memory only.
  `applyError` (l.1112) ends the shift. `workstationLost` → `finish(c,'lost')` (l.1168) ends it and tells the browser.
- Nothing is queued. An offline workstation is refused at once.
- After a server restart a direct chat is forgotten: `hydrate` only rebuilds CEO turns. This was already so before this
  card, and the card does not ask to change it.

### 2.3 What the runner does on a dropped connection (`apps/runner/src/runner.ts:2024`, `chat/chat.ts:515`)

- `cancelAll(..., { keepFullPower: true })` stops every chat except CEO turns in the full-power profile. A stopped chat
  sends `chat.error` with the reason `workstation offline: the connection to the server dropped` through the durable
  outbox, so it reaches the server after the reconnect. `stopReason` is not `cancelled`.
- In the devbox incident the CEO turn was stopped this way (or it crashed because `aom ceo` could not reach the runner).
  The server then ran `applyCeoError`, failed the turn, and the owner got only a transient `chat.error`.

### 2.4 Where effects outside the chat can come from

1. **`aom` verbs that the server answers.** Every one of them reaches the server as `rpc.request { shiftId: <chat id> }`
   (`RunnerHandlers.rpc`, `handlers.ts:2178`). The server sees them before they run. `aom ceo ...` is method `ceo` with
   `params.op`. The gateway already separates writes (`WRITE_OPS`, `ceo/gateway.ts:56`).
2. **`aom` verbs that the runner answers itself.** In a chat these are: `graph.*`, `ceo route`, `source.*`,
   `card.attachments` (reads), `runner.status|logs` (reads, full power only), `toolchain.*`, `git.*`, `devops.audit`
   (DevOps only; DevOps chats are read-only now), and `runner.restart` (full-power owner turn only; it also sends `ceo`
   op `restart` to the server). So a restricted chat has no write the server cannot see.
3. **Local tools: Bash, Edit, Write, MCP and the browser.**
   - The restricted CEO has `CEO_EFFECTIVE_PERMISSIONS` = read, its scratch, and a shell limited to `aom`. Its local
     tools change nothing outside the chat, and every write goes through (1).
   - A full-power CEO turn (only when the workstation owner switched full power on *and* a local action opened the turn,
     `runner/src/ceo/profile.ts`) and a direct-chat agent with edit, shell, browser or MCP can change files or run
     commands on the machine. The server sees these only through `chat.activity` tool segments. The runner sends them
     (`chat.ts:1215`) before the tool result, in stream order, on the same socket as `chat.error`, and only when the
     server announced `CHAT_ACTIVITY_FEATURE`.
   - These frames are not durable. They are lost when the connection drops. A runner that is too old does not send them
     at all, and the server cannot tell whether a runner is that old: no capability says so.
4. **Permission asks** (`ceo_permission_asks`, `closePendingForTurn`) come from `aom ceo permission ask`, which is an
   rpc of type (1).

So for (1) and (2) the server can *prove* that no action was taken. For (3) it can prove it only when it watched the whole
turn on one unbroken connection, from a runner known to send tool activity.

### 2.5 Web

- `ChatPanel.tsx` handles `chat.error` by clearing the stream and, if the message was still pending, **putting its text
  back into the composer** (l.156–163). For a crash in the middle of a turn the message is already stored, so this
  duplicates it.
- `MessageList.tsx` renders user, system, route and agent messages. `UserBubble` (`AgentTurn.tsx:118`) already has a
  `failed` mark for API-key chats. That mark is driven by a **system message whose `data` lists the failed message ids**
  (`keyFailedMessageIds`, `KeyChatBanner.tsx:23`; posted by `ceo/key-chat.ts:396`). This card follows the same pattern.

## 3. Options compared

### 3.1 How "action taken" is known

| Option | How | Verdict |
|---|---|---|
| A. Only `ceo_actions` / `ceo_permission_asks` rows by `turn_id` | Read after the crash | Misses direct chats, non-`act` writes (task, notify, memory, topic, job, dir…), and every local tool. Too weak. |
| B. Runner reports `acted` in `chat.error` | Runner change | Not available in the reconcile path (the runner restarted), and needs a runner change on every path. |
| **C. Server marks the turn when it sees a state-changing rpc (durable, before the rpc runs), plus tool activity for turns that can change things locally, and "unknown = acted" when it could not watch the whole turn** | Server only, plus one runner capability string | **Chosen.** Exact for restricted turns, safe for the others. |

### 3.2 Where the state lives

| Option | Verdict |
|---|---|
| New `ceo_turns.status = 'unanswered'` | Changes a CHECK constraint, and every `status='failed'` reader would need to know about it. Does not cover direct chats. |
| New event that patches `thread_messages.data` of the user message | New event, projection and visibility plumbing. Clean, but more code. |
| **Additive `ceo_turns` columns for the retry facts + a system marker message in the thread for the notice (the `keyMessagesFailed` pattern)** | **Chosen.** Works for CEO and direct chats alike, survives a reload, needs no new projection for messages, and the next turn's history says the message was not answered. |

### 3.3 How the CEO retry is started

| Option | Verdict |
|---|---|
| Re-run the same `ceo_turns` row with an attempt counter | The turn id is also the chat id and the shift id. A second `ShiftStarted` on the same stream, `hydrate`, `held` ids and gateway lookups would all break. |
| **A new turn row (`retry_of` = the failed turn, same `message_id`, the failed turn's `queued_at`) queued through the existing queue** | **Chosen.** `drainThread` starts it, by `queued_at`, ahead of any message sent later. It is the "same place in the queue" the card asks for. Offline waits, owner-change drops and the stale-queue decision all work unchanged. |

## 4. Recommendation: the design

### 4.1 Rules (one pure function)

New file `apps/server/src/chat/turn-retry.ts`:

```ts
/** What the server knows about a turn that ended without an answer. */
export interface CutOffFacts {
  /** An owner turn (CEO mode 'owner', or the owner's direct chat). Order turns and mentions: never retried here. */
  ownerTurn: boolean;
  /** This turn is already the automatic retry (`retry_of` set). */
  isRetry: boolean;
  /** A state-changing rpc (durable mark) or a state-changing local tool was seen. */
  acted: boolean;
  /** The turn could change things on the machine with local tools (see 4.3). Unknown: true. */
  localTools: boolean;
  /** The server watched the whole turn: started in this process, no connection gap, runner announces tool activity. */
  observedAll: boolean;
}
export type CutOffDecision = 'retry' | 'not_answered';

export function cutOffDecision(f: CutOffFacts): CutOffDecision {
  if (!f.ownerTurn || f.isRetry || f.acted) return 'not_answered';
  if (f.localTools && !f.observedAll) return 'not_answered'; // unknown counts as acted (card req. 4)
  return 'retry';
}
```

Also in that file:

- `rpcChangesState(method, params): boolean` returns **false only** for an explicit read list. Everything else, including
  unknown methods, returns true.
  - Methods: `card.get`, `thread.read`, `ledger.search`, `card.facts`, `question.status`, `test.files.status`,
    `deploy.status`, `env.suites`, `consult.show`, `phase.list`, `org.catalogue`, `org.validate`, `skill.show`,
    `skill.list`, `session.show`, `board.show`, `graph.*`, `runner.status`, `runner.logs`, `source.read`,
    `source.attachments`, `source.attachment`, `card.attachments`.
  - `ceo` ops: `snapshot`, `show`, `search`, `route`, `costs`, `backlog`, `devops_status`, `diag`; `task` with
    `sub:'list'`; `topic` with `sub:'list'`; `job` with `sub:'repeats'`; `permission` with `sub:'poll'`; `act` and
    `delegate` with `dryRun: true`.
  - Check every name against `RpcMethodSchema` (`packages/shared/src/protocol/ipc.ts:284`) and `CeoRpcSchema`
    (`packages/shared/src/ceo/ipc.ts:119`).
- `toolChangesState(name): boolean` returns false only for `Read`, `Grep`, `Glob`, `LS`, `WebSearch`, `WebFetch`,
  `TodoWrite`, `NotebookRead`. Any other name (Bash, Edit, Write, MultiEdit, `mcp__*`, Codex's `exec_command`,
  `apply_patch`, unknown names) returns true.

### 4.2 Data model (additive migration, next free number, e.g. `apps/server/migrations/3076_ceo_turn_retry.sql`)

```sql
ALTER TABLE ceo_turns ADD COLUMN IF NOT EXISTS retry_of     uuid;         -- this turn is the automatic retry of that one
ALTER TABLE ceo_turns ADD COLUMN IF NOT EXISTS retried_by   uuid;         -- this turn was retried by that one
ALTER TABLE ceo_turns ADD COLUMN IF NOT EXISTS acted_at     timestamptz;  -- first state-changing rpc of the turn
ALTER TABLE ceo_turns ADD COLUMN IF NOT EXISTS local_tools  boolean;      -- may change the machine (NULL: unknown = true)
ALTER TABLE ceo_turns ADD COLUMN IF NOT EXISTS not_answered boolean NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS ceo_turns_retry_of ON ceo_turns (retry_of) WHERE retry_of IS NOT NULL;
```

Events (`packages/shared/src/events/ceo.ts`), all additive:

- `CeoTurnQueued` gets `retryOf: Id.optional()`. The projection inserts with
  `queued_at = COALESCE((SELECT queued_at FROM ceo_turns WHERE id = retryOf), e.createdAt)` and `retry_of`, then runs
  `UPDATE ceo_turns SET retried_by = turnId WHERE id = retryOf`.
- `CeoTurnStarted` gets `localTools: z.boolean().optional()`. The projection sets `local_tools`.
- `CeoTurnFinished` gets `notAnswered: z.boolean().optional()`. The projection sets `not_answered`.
- New `CeoTurnActed { turnId, orgId, via: 'rpc', method: string(max 80) }` on `streamId.ceo(orgId)`. The projection
  runs `UPDATE ceo_turns SET acted_at = COALESCE(acted_at, e.createdAt) WHERE id = turnId`. Register it like
  `CeoTurnStarted` (event list, projection map, visibility config if any).

The not-answered marker in the thread (CEO and direct chat), following the `keyMessagesFailed` pattern:

```ts
// ThreadMessagePosted
{ threadId, messageId: randomUUID(), authorKind: 'system', kind: 'chat',
  body: 'This message was not answered.',
  data: { notAnswered: { messageId: <owner message id>, reason: <error, max 300>, turnId?: <ceo turn id> } } }
```

Scope: `orgScope` for CEO threads, and `projectScope` when a direct chat belongs to a project (the same as the user
message). Put the `data.notAnswered` type in shared (`packages/shared/src/api/cards.ts`, or next to `KeyMessagesFailed`)
so the web reads it typed.

"Send again" adds `data.resendOf: <old message id>` to the new user message.

### 4.3 What the relay tracks per turn (`Inflight`, relay.ts:84)

Add these fields:

- `messageId?: string` and `body?: string` (direct chat; CEO reads them from the turn).
- `retryOf?: string`.
- `acted: boolean` (in memory). For CEO turns the durable copy is `ceo_turns.acted_at`.
- `localTools: boolean`:
  - CEO: `plan.degraded === false` (the server sent `ceoMode`) **and** the workstation announces
    `CEO_FULL_POWER_CAPABILITY` (`workstationFullPower`). Without the full-power switch the runner always runs the turn
    restricted. Persist it in `CeoTurnStarted.localTools`.
  - Direct chat: computed from the spec sent in `sendChatStart`. It is true if the agent is DevOps, has the browser,
    has granted MCP servers, or has any `allowedTools` entry other than `read`/`web`. Have `sendChatStart` return it
    together with the sent flag, or compute it in `send()` from the same inputs.
- `observedAll`: set to true when the turn is started in this process **and** the workstation announces the new
  `CHAT_ACTIVITY_CAPABILITY` (see 4.8). `hydrate()` sets false. `workstationLost()` sets false: for CEO turns it now sets
  this flag instead of skipping them completely, and still does not end them.

`onActivity` (relay.ts:1057): if `segment.type === 'tool'`, `c.localTools` is true and `toolChangesState(segment.name)`,
set `c.acted = true`. Keep this in memory only: after a server restart `observedAll` is false anyway.

### 4.4 Marking rpc actions (`RunnerHandlers.rpc`, handlers.ts:2178)

At the very top of `rpc()`, before the consult, delegate and pack branches, call
`await ctx.services.chat.noteRpc(msg.shiftId, msg.method, msg.params)`:

```ts
async noteRpc(shiftId: string, method: string, params: Record<string, unknown>): Promise<void> {
  if (!rpcChangesState(method, params)) return;
  const c = this.inflight.get(shiftId);
  if (c?.acted) return;
  if (c && !c.ceo) { c.acted = true; return; }                      // direct chat: memory is enough
  // a CEO turn (in memory or not, e.g. after a server restart): durable BEFORE the rpc runs
  const t = c ? { id: c.chatId, org_id: c.orgId, acted_at: null }
              : await one(this.ctx.pool, `SELECT id, org_id, acted_at FROM ceo_turns WHERE id=$1 AND status='running'`, [shiftId]);
  if (!t || t.acted_at) { if (c) c.acted = true; return; }
  await this.ctx.store.append([ /* CeoTurnActed { turnId: t.id, orgId: t.org_id, via: 'rpc', method } */ ]);
  if (c) c.acted = true;
}
```

If the append throws, the rpc fails ("internal error", existing catch at l.2347) and the action does not run. That is
the safe side: an action must never happen without its mark. The DB fallback is a primary-key lookup, only for
state-changing rpcs that have no in-memory inflight.

### 4.5 CEO paths (relay.ts)

All of this applies only to `mode === 'owner'`. Order turns keep today's behaviour.

- **`applyCeoError`** (`msg.error !== 'cancelled'`):
  1. Build the facts:
     - `acted`: `c.acted || turn.acted_at != null`.
     - `isRetry`: `turn.retry_of != null`.
     - `localTools`: `c.localTools ?? (turn.local_tools ?? true)`.
     - `observedAll`: `c.observedAll`.
  2. Call `cutOffDecision`.
  3. Always append, in the same tx: `shiftEnded(c, 'crashed')`, then `turnFinished(turn, 'failed', msg.error, …)`, then
     `closePendingForTurn`.
     - `retry`: also append `CeoTurnQueued { turnId: new, retryOf: turn.id, messageId: turn.message_id, mode: 'owner',
       model: turn.model, workstationId: turn.workstation_id, queued: !online }`. Return a `ChatTerminal` with
       `retrying: true, ceoThread`.
     - `not_answered`: `turnFinished` carries `notAnswered: true`. Also append the marker message. Return a
       `ChatTerminal` with `notAnswered: { messageId: turn.message_id }, reason: msg.error, ceoThread`.
  - `cancelled` (the owner pressed Stop, or a provider cap stop) keeps today's behaviour: no retry and no marker.
- **`reconcileCeoTurns`**: the same decision for each lost owner turn. A reconcile always follows a gap, so set
  `observedAll = false`.
  - `retry`: append `CeoTurnQueued(retryOf)` with the failed turn and tell the owner `chat.retrying` instead of
    `chat.error`. The existing `onReconnect` that runs right after in `handlers.reconcile` (l.1635) drains it.
  - `not_answered`: append the marker and send `chat.error { reason, notAnswered: true, messageId }`.
- **Start failures of a retry turn** (`startCeoTurn`'s local `fail`, its exception path, and `finishCeo`): if
  `turn.retry_of` is set, the retry "also ended without an answer". Add `notAnswered: true` and the marker. Start
  failures of a first turn keep today's behaviour (out of the card's list: they are refusals before anything ran).
  Put the marker logic in one helper (`notAnsweredEvents(turn | c, reason)`) and use it everywhere.
- **`notify()`** (l.1138):
  - `retrying`: send `chat.retrying { threadId }`.
  - `notAnswered`: send `chat.error { reason, notAnswered: true, messageId }`.
  - Otherwise as today.
  - Then drain the CEO thread as today. The retry is the oldest queued owner turn of the thread (it has the failed
    turn's `queued_at`), so it goes first.
- **The original shift is never alive when the retry starts.** `applyCeoError` means the runner ended the turn, and
  reconcile means the runner does not hold it. `workstationLost` never triggers a retry for CEO turns.
- **The retry's `chat.start`** comes from `buildChatStart` with the same `message_id`. So `message` is the same text and
  `history` excludes the same message. The session plan resumes the same last answered session.
  - If the workstation is full-power-on, the server sends `ceoMode` again. The runner then has no local turn token, so
    the retry runs restricted and says so (`degraded`). That is acceptable; mention it in the PR.
  - No new `ThreadMessagePosted` is written for a retry.

### 4.6 Direct chat paths (relay.ts)

Refactor `send()` (l.157) into three parts:

1. `prepareDirect(userId, threadId)`: the SELECT and every check up to the account (l.168–222). It returns
   `{ row, account }` or `{ reason }`.
2. The append of the user message (first turn only), with `data.resendOf` when given and valid.
3. `beginDirect(row, account, userId, threadId, body, { messageId, retryOf? })`:
   - Creates the `Inflight` and appends `ShiftStarted`.
   - Calls `sendChatStart` with `history = conversationHistory(..., { exclude: messageId })`. On the first turn the
     message is appended after the history is read today; the retry must exclude it explicitly.

Then:

- **`applyError`** (not `cancelled`, not a mention): run the decision with `c.*`.
  - `retry`: return `ChatTerminal { retrying: true, directRetry: { userId, threadId, messageId, body, retryOf: chatId } }`.
    `notify()` sends `chat.retrying` and then `void this.startDirectRetry(p)`.
  - `not_answered`: also append the marker in the tx, and return `notAnswered`.
- **`workstationLost`** for a direct chat: append `ShiftEnded lost` as today, with `observedAll = false`.
  - `retry` (possible only for turns without local tools): keep
    `pendingDirect: Map<chatId, { …, workstationId, deadline: now + DIRECT_RETRY_WAIT_MS }>` with
    `DIRECT_RETRY_WAIT_MS = 120_000`, and send `chat.retrying`.
  - `not_answered`: append the marker and send `chat.error { notAnswered }`.
- **`onReconnect(workstationId, held: string[] = [])`**: start the pending retries of that workstation whose old chat id
  is not in `held`; the runner stopped them on the disconnect. Pass `conn.helloChatIds` from `handlers.reconcile`
  (l.1635).
- **`expireRetries()`** (public): pending retries past their deadline become not answered (marker plus
  `chat.error { notAnswered }`). Call it from `Reaper.run` (`dispatcher/reaper.ts`, every 10 s) next to the other
  sweeps. Tests call it directly after moving the clock.
- **`startDirectRetry(p)`**:
  1. If the thread is busy (`byThread`), or `prepareDirect` returns a reason, write the not-answered marker (reason = that
     error) and stop.
  2. Otherwise run `beginDirect(..., { retryOf })`.
  3. A failure of the retry at start or later is not answered (`isRetry`).
- Mentions (`c.mention`) keep today's code. The card leaves them out of scope.

### 4.7 Browser protocol (`packages/shared/src/protocol/browser.ts`)

- `BrowserChatSendSchema` gets `resendOf: z.uuid().optional()`. The server keeps it only if it names a user message of
  the same thread written by the same user. Otherwise it is dropped silently.
- `BrowserChatErrorSchema` gets `notAnswered: z.boolean().optional()` and `messageId: z.uuid().optional()`. These are
  additive: `reason` keeps the underlying error, so existing listeners still work.
- New `BrowserChatRetryingSchema { type: 'chat.retrying', threadId }` in the `ServerToBrowser` union.

### 4.8 Runner (one capability)

- `packages/shared/src/protocol/runner.ts`: add
  `export const CHAT_ACTIVITY_CAPABILITY = 'chat-activity-tools:1'` next to `CHAT_ACTIVITY_FEATURE` (l.2827), with a doc
  comment: "this runner sends a `chat.activity` tool segment for every tool call of a chat turn, before its result".
- `apps/runner/src/runner.ts` (hello capabilities, around l.3786): announce it.
- Until a runner announces it, its turns with local tools are never auto-retried. This is safe: they get the notice and
  "Send again".

### 4.9 Web

- `apps/web/src/ws/socket.ts`:
  - `ChatEvent` gets `{ type: 'retrying' }`, and `notAnswered?`/`messageId?` on `error`.
  - Handle `chat.retrying`: emit it and invalidate `['thread', id]`.
  - `sendChat(..., opts?: { model?, resendOf? })`: keep the current positional `model` parameter working, or update all
    callers.
- `apps/web/src/components/ChatPanel.tsx`:
  - On `retrying`: run `setError(null)`, start a fresh waiting stream, and show a quiet line under the stream ("The reply
    was cut off. Asking again…", `data-testid="chat-retrying"`) until `done` or `error`.
  - On `error` with `notAnswered`: clear the stream and `pending`. Do **not** put the text back into the composer, do not
    show the red callout, and invalidate the thread and the chats. The stored message and its notice are the feedback.
  - `send(text, { resendOf })`.
- `apps/web/src/components/chat/MessageList.tsx`:
  - Derive `notAnswered: Map<userMessageId, marker>` from system messages with `data.notAnswered`, and `resent:
    Set<id>` from user messages' `data.resendOf`.
  - Do not render a marker whose user message is in the list. If the user message is not loaded yet, render the marker
    as the usual centred system line.
  - New optional props: `onResend?(m)` and `busy?`. The persona, discovery and boardroom lists pass nothing and do not
    change.
- `AgentTurn.tsx` `UserBubble` gets a new optional prop
  `notAnswered?: { resent: boolean; onResend?: () => void; disabled?: boolean }`. It renders, always visible (not only on
  hover):
  - `<span data-testid="chat-not-answered">This message was not answered</span>`, plus
  - `<Button size="sm" data-testid="chat-send-again">Send again</Button>`, disabled while busy, or the text "Sent again"
    when `resent` is true.
- `CeoChat.tsx`, `CeoChatHistory.tsx`, `api/queries/ceo.ts` and `ceo-chat.ts` need no change. The CEO page uses
  `ChatPanel`, and a queued retry shows in the existing queue state because it has the same `message_id`.

### 4.10 Docs

Add a short "Cut-off turns" paragraph to `docs/design/ceo-front-door.md` section 5 and to the chat section of
`docs/ARCHITECTURE.md` (section 14). It should cover:

- the rule in 4.1;
- the one retry that keeps the queue place;
- the marker message;
- "Send again".

## 5. Acceptance criteria → design → test

| AC | Design | Test (builder) |
|---|---|---|
| CEO crash before any action → exactly one retry with the same message; if it answers, one answer and no notice | 4.5 `applyCeoError` → `retry`, `CeoTurnQueued(retryOf)`, drain | New `apps/server/test/chat-turn-retry.test.ts`. Restricted CEO on the default fake runner. Send, then `chat.error 'claude exited'`, then a second `chat.start` with the same `message` and a new `chatId`. Answer it. Messages are [owner, answer] with no `notAnswered` marker. In `ceo_turns`: the first is failed with `retried_by`, the second is done with `retry_of`. |
| CEO crash after an action → no retry, marked not answered, action not run twice | 4.4 durable mark before the rpc; 4.5 `not_answered` | The same file. The fake runner sends `rpc.request { shiftId: turnId, method: 'ceo', params: { op: 'task', sub: 'create', … } }` (or `act`), then `chat.error`. After `r.barrier()`, exactly 1 `chat.start`, `not_answered = true`, a marker message, and still exactly one task/action row. Also check that a read rpc (`snapshot`) leaves the turn retryable. |
| Crash before action, retry crashes too → not answered, no third try | `isRetry` → `not_answered` | The same file. Two crashes, exactly 2 `chat.start`, the marker on the owner message, and `not_answered` on the retry turn. |
| The same for the direct chat (`ChatRelay.send`) and for reconcile after a restart | 4.6 and 4.5 reconcile | Direct chat with a fake runner that announces `CHAT_ACTIVITY_CAPABILITY`: (a) crash with no activity → one retry; (b) a `chat.activity` Bash tool segment, then crash → no retry and a marker; (c) `rpc card.comment`, then crash → no retry; (d) the retry fails too → marker. Reconcile: start a restricted CEO turn, close the runner, connect a fresh runner (it holds no chats), then a retry `chat.start` on the new runner. Simulate the server restart with the test harness's restart if it has one; otherwise drop the in-memory inflight so `local_tools`/`acted_at` are read from the DB. Full power on (the workstation announces `CEO_FULL_POWER_CAPABILITY`) plus a gap → not answered (unknown = acted). Direct chat on a lost workstation without local tools: pending, then reconnect → retry; past the deadline, `expireRetries()` → marker. |
| Web: notice and "Send again"; click sends the same text; old notice stays or is marked resent | 4.9 | Component test in `apps/web/src/test/chat.test.tsx` (or a new `chat-not-answered.test.tsx`): a list with a user message and a marker shows `chat-not-answered` and `chat-send-again`. A click calls `sendChat` with the same body and `resendOf`. With a later user message whose `data.resendOf` is that id, it shows "Sent again" and no button. A `notAnswered` error does not refill the composer. |
| The owner's original message always stays | No path deletes or re-posts it; the retry posts no new message; the marker only refers to it | Every server test above checks that the owner's message is still in `GET /api/threads/:id/messages`. |

Pure unit test: `apps/server/test/turn-retry.test.ts` covers `cutOffDecision`, `rpcChangesState` (each read entry, an
unknown method, `dryRun`) and `toolChangesState`.

## 6. Risks and regressions to check

- **Existing tests that change:**
  - `apps/server/test/chat-relay.test.ts`, "reports runner errors and dropped runner connections…" (l.166–195). The
    builder agent has local tools and the default fake runner does not announce the activity capability, so both turns
    become not answered. The browser `reason` stays the same (additive field). The message list now also contains the two
    markers: update the expected bodies.
  - Check `ceo-owner-turns.test.ts`, `ceo-start-failures.test.ts`, `devops-behind-ceo.test.ts` and `direct-model.test.ts`
    (cancel paths must stay unchanged).
- **The full-power trade-off:** on a workstation where the owner switched full power on, every CEO turn counts as
  "may have local tools". After a connection gap it is never auto-retried, even if the runner actually ran it restricted
  (web turns without a local action). That is the "unknown = acted" rule. GWP-729 removed this for turns the runner
  reports as restricted before their first tool (`chat.profile`); a `full`, missing or late report keeps the rule.
- **Old runners** never get an auto-retry for local-tool turns until they announce the capability. Restricted CEO turns
  are retried on any runner version.
- **Queue order:** the retry takes the failed turn's `queued_at`. If the original waited more than 72 h in the queue,
  the retry shows as a stale queued message ("still want it?") instead of starting. That is acceptable and rare.
- **Concurrency:** runner frames are handled in order per connection (`gateway.ts:107` chain), so an activity frame is
  always applied before the `chat.error` that follows it. Two parallel state-changing rpcs may both append
  `CeoTurnActed`; the projection's `COALESCE` makes that harmless.
- **The cost of `noteRpc`:** one extra primary-key lookup on `ceo_turns`, only for state-changing rpcs of shifts that
  have no in-memory chat. Card shifts pay this too; it is a sub-millisecond lookup.
- **Out of scope, unchanged:**
  - mentions (`runMention`, `recoverMentions`);
  - order turns;
  - start refusals of a first turn;
  - the owner's Stop (`cancelled`);
  - direct chats after a server restart (already forgotten today).

## 7. Files

- `apps/server/src/chat/turn-retry.ts` (new): the decision and the classifiers.
- `apps/server/src/chat/relay.ts`:
  - `Inflight` fields;
  - `send()` split into prepare/begin;
  - `startCeoTurn`, `applyCeoError`, `finishCeo`, `reconcileCeoTurns`, `applyError`, `workstationLost`, `onReconnect`,
    `notify`, `onActivity`;
  - new `noteRpc`, `startDirectRetry`, `expireRetries`, and a not-answered helper.
- `apps/server/src/chat/ceo-turns.ts`: `buildChatStart` also returns whether the workstation announces full power and
  the activity capability (or the relay asks itself).
- `apps/server/src/runner-gateway/handlers.ts`: `noteRpc` at the top of `rpc()`, and `onReconnect(ws, helloChatIds)`.
- `apps/server/src/dispatcher/reaper.ts`: call `chat.expireRetries()`.
- `apps/server/src/projections/ceo-front-door.ts`: `retryOf`, `localTools`, `notAnswered`, and `CeoTurnActed`.
- `apps/server/migrations/3076_ceo_turn_retry.sql` (or the next free number).
- `packages/shared/src/events/ceo.ts`: the event changes.
- `packages/shared/src/protocol/browser.ts`: `resendOf`, `notAnswered`/`messageId`, and `chat.retrying`.
- `packages/shared/src/protocol/runner.ts`: `CHAT_ACTIVITY_CAPABILITY`.
- The shared type for `data.notAnswered`.
- `apps/runner/src/runner.ts`: announce the capability.
- `apps/web/src/ws/socket.ts`, `components/ChatPanel.tsx`, `components/chat/MessageList.tsx`,
  `components/chat/AgentTurn.tsx`.
- Tests as listed in section 5.
- Docs as in 4.10.
