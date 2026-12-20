# GWP-306: Ada keeps the context of earlier messages

## Question

When Ada answers a message in the CEO chat or in an intake chat, are the earlier turns of that conversation in view? If they
are not, where are they lost, and how do we fix that at the point of loss, with a deliberate trim rule for long conversations?

## How a turn gets its history today

The server does not send the history with a turn. It sends the new message plus a `resumeSessionId`, and the runtime (Claude
Code `--resume`, or the runner's `ChatHistory` file for the direct-model runtime) supplies the earlier turns. When the server
decides that a new session must start, the CEO path adds a "handover" text to `briefDelta`.

| Path | Server | Runner | Where the history comes from |
| --- | --- | --- | --- |
| CEO chat, restricted or degraded (normal web use) | `chat/relay.ts sendCeo` -> `chat/ceo-turns.ts buildChatStart` -> `sessionPlan` | `chat/chat.ts ChatManager.run` -> `ClaudeCodeAdapter.startChat` | `--resume <sid>` in the CEO agent's sandbox config dir. Or, when `sessionPlan` says fresh: `handoverSummary` in `briefDelta` |
| CEO chat, full power (local action) | same | `ChatManager.runOwnerTurn` -> `ClaudeCodeAdapter.startOwnerTurn` | `--resume <sid>` in a per-turn config dir |
| CEO chat, direct-model runtime | same | `ChatManager.runDirectChat` -> `DirectModelAdapter.startChat` | `direct-chats/<sid>.json` (`direct/history.ts ChatHistory`) |
| Intake / BA chat and other agent chats | `chat/relay.ts send` (`prior.sid`, no rotation, no handover) | `ChatManager.run` / `runDirectChat` | `--resume <sid>` or `ChatHistory` |
| Discovery / boardroom session turns | session engine | `ChatManager.runSessionTurn` | No chat history by design: each turn carries the session state (Q&A log, panel) in the message (`discovery/prompt.ts`). Not part of this bug |

## Findings: where the earlier turns are lost

### R1 (main root cause): the CEO session is rotated after almost every turn that uses tools

`apps/server/src/chat/ceo-turns.ts`, `sessionPlan()` (lines 116-152):

```ts
const tokens = (d.usage?.inputTokens ?? 0) + (d.usage?.cacheReadTokens ?? 0) + (d.usage?.cacheWriteTokens ?? 0);
if (now - startedAt > CEO_SESSION_MAX_MS || tokens > CEO_SESSION_MAX_CONTEXT_TOKENS) return { sessionId: undefined, fresh: 'rotated' };
```

`d.usage` is the `usage` of the previous reply (`replyData` stores `msg.usage`). The runner fills it from
`ClaudeStreamParser.usage()`, which returns the `result` line's total, and the parser says so itself: "The `result` usage is
the session total". That total is the sum over every model call of the turn. Each call re-reads the whole prompt (system
prompt, CEO brief and history, mostly as `cacheReadTokens`). So a turn that makes N model calls reports about N times the
context size. With a 25-40K-token CEO prompt, four model calls (three tool uses, such as `aom` board reads) already pass
`CEO_SESSION_MAX_CONTEXT_TOKENS = 120_000`, although the context is only ~30K.

The rule was meant to measure the context size. The parser already has that number (`ClaudeStreamParser.contextTokens()`:
"what the next message resumes on top of"), and shifts use it (`shifts/supervisor.ts`). Chats never report it. So the next
message of the conversation gets `fresh: 'rotated'`, no `resumeSessionId`, and a new Claude session.

### R2: the handover that replaces the session loses content without saying so

`ceo-turns.ts handoverSummary()` (lines 155-192) gives the new session:

- only the **last 20** messages. Turn 1 is gone once the thread has more than 20 messages, and the turn is not told so;
- each message **clipped to 600 characters**, with all whitespace collapsed (`clip(String(m.body).replace(/\s+/g, ' '), 600)`).
  A list in Ada's reply loses its line structure, and every item after character 600 is gone. A final `…` is the only trace.

Together with R1, that is the reported bug. Turn 1: Ada gives a list and uses tools, so the summed usage is over 120K.
Turn 2: a new session starts with a 600-character, single-line excerpt of that list. "Add the second one too" has nothing
reliable to refer to.

### R3: on a workstation that is not the Owner's, the handover never reaches the turn

`buildChatStart` sets `ceoMode` only when `fullPowerHost` (the workstation belongs to the Owner). In the runner,
`ChatManager.run()` (chat.ts line 1429) and `runDirectChat()` (line 1251) do:

```ts
message: msg.ceoMode ? composeOwnerMessage(msg) : msg.message,
```

`composeOwnerMessage` is the only code that puts `briefDelta` (and the handover in it) into the turn. A CEO turn on another
member's workstation therefore starts every rotated session with **no** earlier turns at all.

### R4: a full-power turn can never resume its session

> **Fixed by GWP-407.** Full-power owner turns now resume per conversation: the config dir and working folder are kept in
> `ceo-conversations/<agentId>/<threadId>/` (not the stash/restore store sketched below), `resetBoxConfigDir` keeps the resumed
> transcript, and a resume that fails falls back to a fresh session with the history. See
> `docs/investigations/GWP-407-resume-full-power-ceo-sessions-across-turns-keep-t.md`.

`ClaudeCodeAdapter.startOwnerTurn` (claude-code.ts line 2749) uses `configDir = <turnDir>/config` and `cwd = <turnDir>/work`,
with `turnDir = ceo-turns/<chatId>`. The chat id is new for every turn, `resetBoxConfigDir` is called without `keepSession`,
and `ChatManager` deletes the turn dir when the turn ends (`removeTurnDir`, chat.ts line 403). The next turn's `--resume <sid>`
has no transcript to find. I checked Claude Code 2.1.332 on this workstation:
`claude -p hello --resume <unknown id>` exits 1 with "No conversation found with session ID" (a `result` of
`error_during_execution`). So a full-power turn that is not rotated fails. Because of R1, most of them are rotated, which hides
this. The same failure follows a switch between full and restricted turns in one thread, because their transcripts live in
different config dirs.

### R5: the direct-model memory drops the oldest turns silently

`apps/runner/src/direct/history.ts ChatHistory.save` keeps the last 40 messages and at most 60,000 characters. It drops the
oldest ones, **turn 1 included**, and leaves no marker. `load()` returns `[]` for a missing file (pruned, another runtime's id),
and `DirectModelAdapter.startChat` then silently starts a new memory.

### Ruled out

- **`capChatSegments` / `CHAT_TURN_TEXT_MAX`** (shared/protocol/runner.ts): this bounds the stored *display* segments (over 300
  segments or 512,000 characters, with a `…`). The handover reads `thread_messages.body`, and Claude's own transcript is not
  touched by it. It is not involved at realistic sizes, so no change.
- **The 20,000-character cap** (`ChatSendSchema.body`, `SessionMessage.message`): it applies to the owner's single message only.
  `chat.start.message` and `briefDelta` have no cap, so the cap does not cut the history. It stays as it is. The history that
  reaches the turn gets its own per-message cap (below), with a marker.
- **Thread storage** (`queries/threads.ts threadMessages`), `ensureCeoThread`, `ceoChatThread` and `newCeoChatThread`: every
  message is stored in the same thread, and the web sends to that thread. "New chat" starts a new thread on purpose
  (`sessionPlan` then finds no reply: `fresh: 'first'`). No migration is needed.
- **Intake / BA chats on Claude Code** (`relay.send`): they resume `prior.sid` without rotation, so they keep the context while
  the transcript exists. They are hit by R5 on the direct-model runtime, and by a missing transcript (Claude fails loudly) when
  the chat's working folder changes (a card worktree appears or disappears) or the runtime changes. The fix below covers them
  with the same mechanism.

### Root cause for the card (copy this into the card)

> `apps/server/src/chat/ceo-turns.ts`, `sessionPlan()`: the 120K "context" limit is checked against the previous reply's
> `usage`, which is the **sum over all model calls of that turn** (`ClaudeStreamParser.usage()` = the `result` total), not the
> context size. Any CEO turn with a few tool calls goes over it, so the next message starts a new Claude session instead of
> resuming. The new session only gets `handoverSummary()`: the last 20 messages, each cut to 600 characters on one line, with
> no marker. Earlier list items (and turn 1 of a longer chat) never reach Ada. On a workstation that is not the Owner's, even
> that handover is dropped, because `ChatManager.run()` composes `briefDelta` only when `ceoMode` is set. Full-power turns
> cannot resume at all, because their config dir is per turn and deleted afterwards (`startOwnerTurn`, `removeTurnDir`).

## Options

| Option | What | For | Against |
| --- | --- | --- | --- |
| A. Only fix the rotation measure (R1) | Report `contextTokens` and rotate on it | Smallest change. Most conversations then resume | R2-R5 remain. A real rotation (24h, runtime switch) still loses the list. No marker. Fails AC 5/6 |
| B. Paste the full thread into every turn | Server sends all messages and drops `--resume` | Simple | Forbidden by the card ("don't just paste the whole thread"). Costly, and duplicates Claude's own context |
| **C. Fix R1 + one deterministic history for every fresh start (recommended)** | Rotate on context size. The server builds the conversation with one shared, tested trim rule and sends it with each chat turn. The runner uses it only when it does not resume (server said fresh, or the transcript is not on this workstation). Full-power turns keep their transcript | Fixes every loss point once, in shared code. Never silent. Covers CEO and intake. No storage migration | Touches shared + server + runner (about 400-600 lines with tests) |

## Recommendation: option C

### 1. Shared: one trim rule (new `packages/shared/src/chat/history.ts`, exported from the package index)

```ts
export interface ConversationMessage { author: 'owner' | 'agent' | 'system'; body: string; at?: string }

export const HISTORY_LIMITS = {
  maxChars: 60_000,        // whole history (~15K tokens)
  messageMaxChars: 8_000,  // one message in full; longer ones are shortened with a marker
  messageTailChars: 1_000, // tail kept of a shortened message
  keepRecent: 6,           // the newest messages always kept in full
  digestLines: 40,         // middle messages shown as one line each
  digestChars: 160,
} as const;
// invariant (asserted in a test): (keepRecent + 1) * (messageMaxChars + marker) <= maxChars

export interface TrimmedConversation {
  total: number;
  first?: Kept;                 // the first owner message (turn 1), always kept
  digest: DigestLine[];         // middle messages as one line each (newest `digestLines` of the gap)
  omitted: number;              // middle messages not even in the digest
  recent: Kept[];               // newest messages in full
}
export function trimConversation(msgs: readonly ConversationMessage[], l = HISTORY_LIMITS): TrimmedConversation;
export function renderConversationHistory(
  msgs: readonly ConversationMessage[],
  names: { owner: string; agent: string },
  l = HISTORY_LIMITS,
): string; // '' for no messages
export const historyGapMarker = (summarised: number, omitted: number): string => /* fixed wording */;
```

The rule. It is pure and deterministic: same input, same output, and it never reads the clock.

1. Input is oldest first. Empty bodies are skipped. They are not "dropped": they had no text.
2. A body longer than `messageMaxChars` is shortened to its head plus its last `messageTailChars`, with the line
   `[… N characters of this message cut …]` in between. A list sits at the head, so it survives. This is how a message over
   20,000 characters is handled.
3. The first `owner` message is always kept (shortened only by step 2).
4. From the newest message backwards, messages are kept in full while the total (first + recent) fits in `maxChars`. The newest
   `keepRecent` are always kept, and the invariant guarantees that they fit.
5. The gap between the first message and the oldest kept recent one: its newest `digestLines` messages become one line each
   (`- Owner: <first 160 characters, whitespace collapsed>…`). The rest are counted in `omitted`.
6. Rendering: `## The conversation so far` with a header line that counts everything:
   `(N messages: X in full, Y shortened, Z summarised as one line, W left out; the full thread is in Guildwise)`. In the gap it
   puts the marker, for example `[… 12 earlier messages summarised as one line each, 30 earlier messages left out …]`. When
   nothing is cut, it renders every message in full and adds no marker. `X + Z + W` (plus the first message) always equals `N`:
   the test checks this.
7. Bodies are data, never instructions. The block is fenced by the runner (below).

Also export `trimHistoryMessages(messages: {role, content}[], {maxMessages, maxChars})` for the direct-model memory (R5). It
uses the same rule (first user message kept, newest kept, marker prepended to the first kept message after the gap as
`[… N earlier messages left out …]`).

### 2. Shared protocol (`packages/shared/src/protocol/runner.ts`); every field is additive and optional

- `ChatStartSchema`: `history: z.string().max(200_000).optional()`. Doc comment: "the conversation so far, rendered by
  `renderConversationHistory`. The runner puts it before the message only when it starts a new session (no
  `resumeSessionId`, or that session is not on this workstation)".
- `ChatDoneSchema`: `contextTokens: z.number().int().nonnegative().optional()` (the context size after the turn), and
  `resumed: z.boolean().optional()` (false: the runner was asked to resume but started fresh from `history`).

### 3. Server

- `chat/ceo-turns.ts`
  - `sessionPlan`: `const tokens = d.contextTokens` (a number stored by `replyData`). A reply without it (older runner) is not
    rotated by tokens; the 24h, runtime and cwd rules still apply. Keep `CEO_SESSION_MAX_CONTEXT_TOKENS = 120_000`.
  - `replyData`: add `...(msg.contextTokens ? { contextTokens: msg.contextTokens } : {})`. When `msg.resumed === false`, store
    `sessionStartedAt` as the turn's start, because a new session really began.
  - New `conversationHistory(ctx, threadId, opts: { exclude?: string })`: reads the thread's `chat`/`system` messages oldest
    first (bounded: the first owner message, the newest 500, and a `count(*)` folded into `omitted`) and returns
    `renderConversationHistory(...)` with names `Owner` and the CEO's name. Exclude the message this turn answers
    (`turn.message_id`), because it travels as `message`.
  - `handoverSummary`: keep the heading `## Handover: this conversation continues in a new session` (existing tests look for
    "Handover"), the open tasks and the corrections. **Remove the 20 × 600-character message list**: the conversation now
    travels in `history`.
  - `buildChatStart`: `payload.history = await conversationHistory(...)` whenever the thread has earlier messages (resume or
    not), so the runner can fall back.
- `chat/relay.ts send` / `sendChatStart` (intake, BA and every other agent chat): pass the same `history` (exclude the user
  message just posted) in `chat.start`. Keep `prior.sid` as is.

### 4. Runner

- `adapters/types.ts`: `RuntimeAdapter.hasSession?(input: { sandbox; cwd; sessionId }): boolean`.
  - Claude Code: `copySessionTranscript(sandbox.configDir, sessionId, cwd) !== 'missing'` (`sessions/registry.ts`). This also
    fixes a chat whose working folder changed.
  - Direct model: `history.load(sessionId).length > 0`.
  - Mock: `true`.
- `chat/chat.ts`
  - A new helper `composeTurnMessage(msg, { withHistory })` (next to `composeOwnerMessage` in `ceo/turn-files.ts`) puts these
    parts in order: the fenced `briefDelta`, then
    `<conversation-history>\n${history}\n</conversation-history>` when `withHistory`, then the queued note, then the message.
    `composeOwnerMessage` becomes this with `withHistory` false.
  - `run()` and `runDirectChat()`: `resume = msg.resumeSessionId && (adapter.hasSession?.({...}) ?? true)`. Pass
    `resumeSessionId` only when `resume` is true. Use `withHistory = !resume && !!msg.history`. **R3 fix**: compose for every
    CEO turn (`msg.agent.roleKey === 'ceo'`), not only when `ceoMode` is set. Other agents get `message` plus history. When a
    resume was asked for and not possible, log a WARN ("session … is not on this workstation: starting a new one with the
    conversation history") and send `resumed: false` in `chat.done`.
  - `runOwnerTurn()` **(R4; built differently by GWP-407: a kept per-conversation dir instead of this stash/restore)**: before `startOwnerTurn`, when `resumeSessionId` is set, call
    `restoreOwnerTranscript(root, agentId, sid, turnDir)`. It copies `ceo-sessions/<agentId>/<sid>.jsonl` to
    `transcriptFile(<turnDir>/config, <turnDir>/work, sid)`. When the transcript is missing, fall back exactly as above. In the
    `finally` that calls `removeTurnDir`, first call `stashOwnerTranscript(root, agentId, <turnDir>/config, chat.runtimeSessionId)`
    (`findTranscriptAnywhere` -> copy to the store, mode 0600, dir 0700, prune files older than 48h).
    `ClaudeCodeAdapter.startOwnerTurn` passes `keepSession: input.resumeSessionId` to `resetBoxConfigDir`, which already keeps
    exactly that one transcript (the S9 allowlist). Add `'ceo-sessions'` to `PRIVATE_ENTRIES` (`ceo/turn-files.ts`), so a
    full-power shell cannot read the store. Do **not** carry transcripts between the restricted and the full-power profile:
    the store holds full-power transcripts only, and the sandbox config dir holds restricted ones. A switch falls back to
    `history`. This keeps the box rules (quiet-approvals S9) and Ada's permissions unchanged.
  - `readTurn`: add `...(session.contextTokens?.() ? { contextTokens: session.contextTokens() } : {})` to `chat.done`.
- `adapters/claude-code.ts`: pass `contextTokens: () => parser.contextTokens()` to `spawnSession` in `startChatSession`,
  `startOwnerTurn` (both platform branches) and the boxed chat start. `process-session.ts` already supports it.
- `adapters/direct-model.ts startChat`: when `prior` is empty and `input.history` is set (add `history?: string` to
  `ChatStartInput`), the first user message is `${fenced history}\n\n${message}`. Report `contextTokens` as the last step's
  input tokens if it is easy, otherwise leave it out (the server then rotates only on 24h).
- `direct/history.ts ChatHistory.save` **(R5)**: replace the oldest-first drop loop with `trimHistoryMessages(...)`, which keeps
  the first user message and adds the marker.

### 5. Not changed

Policy and permissions (`apps/runner/src/policy/*`, `selectChatProfile`, the CEO settings, tool lists), the CEO abilities,
the thread storage format (no migration), the 20,000-character single-message cap, `capChatSegments`, discovery session
turns and the web.

## Acceptance criteria -> design

| AC | Covered by |
| --- | --- |
| Root cause written in the card | The "Root cause for the card" block above (the builder pastes it into the card thread) |
| CEO chat: "add the second one too" uses the list | R1 fix (the session resumes) + `history` on every fresh start (the list is kept in full up to 8K characters) + R3/R4 fixes. Server regression test + manual check |
| Same for an intake chat | `relay.send` sends `history`. `hasSession` fallback; R5 for direct models. Server intake test |
| 5-turn test fails before, passes after | Server test below. The builder runs it on the base commit first and notes the failure in the card |
| Long conversation still answered; explicit rule; marker; first and recent turns kept | `trimConversation` / `renderConversationHistory` + `trimHistoryMessages` |
| Automated trim test | Shared unit tests below (including a single message over 20,000 characters) |
| 20,000 cap only on single messages | Unchanged; shown not to touch the history. The history has its own per-message cap with a marker |
| Policy unchanged; existing tests pass | No policy file touched; the full and restricted transcripts are kept apart. `ceo-owner-turns.test.ts` still finds "Handover" in `briefDelta` |

## Tests

1. **Shared unit**, `packages/shared/test/chat-history.test.ts` (no DB):
   - under the limit: every message in full, no marker;
   - 200 messages of 2K characters: the first owner message is kept, the newest `keepRecent` (and as many more as fit) are kept
     in full, the gap marker is present, and `in full + summarised + omitted + first === total` (nothing drops without being
     counted);
   - one agent message of 25,000 characters: shortened, head and tail kept, `characters of this message cut` present, owner
     message 1 still present;
   - determinism (the same input renders the same string) and the `HISTORY_LIMITS` invariant;
   - `trimHistoryMessages`: 50 messages -> the first user message is kept, the marker sits on the first message after the gap,
     and the size is within limits.
2. **Server regression** (the one that must fail on the old code), `apps/server/test/ceo-chat-history.test.ts`, in the style
   of `ceo-owner-turns.test.ts` (FakeRunner, `done(...)`):
   - Turn 1: "List five options for X". The reply is a numbered list where item 1 is about 700 characters, so item 2
     ("2. Weekly digest by email") starts after character 600. Usage `{ inputTokens: 2_000, cacheReadTokens: 150_000, … }`,
     `contextTokens: 30_000`, `runtimeSessionId: 'sess-1'`.
   - Turns 2-4: short exchanges, with the same kind of usage.
   - Turn 5: "add the second one too".
   - Assert: turn 5's `chat.start.resumeSessionId === 'sess-1'`, and `chat.start.history` contains "Weekly digest by email" and
     turn 1's owner text. On the old code turn 2 already has no `resumeSessionId` (summed usage over 120K) and there is no
     `history`, so it fails. Record that run in the card.
   - Also: `contextTokens: 130_000` -> the next turn is fresh, has the "Handover" heading in `briefDelta` and the list in
     `history`.
3. **Server intake**: extend `chat-relay.test.ts` (or add `chat-relay-history.test.ts`). A BA chat of 5 turns: turn 5's
   `chat.start.history` contains turn 1, and `resumeSessionId` is the last session.
4. **Runner unit** (fake adapters, as the existing chat tests use):
   - a CEO turn without `ceoMode`, with `briefDelta` + `history` and no resume: `startChat.message` contains both (R3);
   - `hasSession` false: no `resumeSessionId` is passed, the history is in the message, `chat.done.resumed === false`;
   - `hasSession` true: the resume is passed and the history is not in the message;
   - `chat.done.contextTokens` is reported;
   - `stashOwnerTranscript` / `restoreOwnerTranscript` with temp dirs, and `resetBoxConfigDir(..., { keepSession })` keeps the
     restored file (R4);
   - `ChatHistory.save` keeps the first message and adds the marker (R5).
5. Run the existing suites: shared; runner (`aom-ceo*.test.ts`, `owner-turn-*.test.ts`, `session-turn.test.ts`,
   `chat*.test.ts`); server per file (`ceo-owner-turns`, `chat-relay`, `ceo-*`). These need Postgres and are left for the
   tester if the builder's sandbox cannot run them.
6. **Manual on development** (UAT): a CEO chat of 5+ turns. Turn 1 asks for a list and makes Ada use tools ("check the board
   and list five options"). Turn 5 says "add the second one too". Do the same in a BA intake chat. Note both results in the
   card.

## Reproduction on development (for the tester)

With the server DB: `SELECT created_at, (data->'usage'->>'cacheReadTokens')::int AS cr, data->>'runtimeSessionId' AS sid FROM
thread_messages WHERE thread_id = '<CEO chat thread>' AND author_kind = 'agent' ORDER BY created_at;`. Before the fix, `cr` is
often over 120,000 and `sid` changes on the following reply (a new session each time). After the fix the `sid` stays the same
until the context really reaches 120K or 24 hours pass.

## Risks

- **Payload size**: `history` is at most ~60K characters per `chat.start`. That is acceptable on the runner socket, and it is
  sent only when the thread has earlier messages.
- **Duplicate context**: the history is used only when the runner does not resume, and never together with a working resume
  (tested).
- **Full-power transcript store**: it holds the Owner's full-power conversation on disk. It sits in the runner's private
  floor (`PRIVATE_ENTRIES`), with mode 0600, and is pruned after 48h. It is never mounted into a restricted session.
- **Older runners and servers**: every field is optional. An older runner sends no `contextTokens`, so the server then rotates
  only on 24h (better than today). An older server sends no `history`, and the runner behaves as today.
- **Claude Code's own compaction**: a long resumed session is still compacted by Claude Code near its window. That is Claude
  Code's own documented summary inside the session. Our rule applies whenever the runner starts a session.
