# GWP-407: resume full-power CEO sessions across turns

Design for closing R4 of the GWP-306 investigation (`docs/investigations/GWP-306-ada-keeps-the-context-of-earlier-messages-part-of.md`,
"R4: a full-power turn can never resume its session"). Base: `development` at `3c44dd470`.

## Question

A full-power CEO owner turn always starts a new Claude session, so the second message of a conversation does not see the first
one in the model's own transcript (only the server's text `history`). How do we keep the transcript per conversation, resume it on
the next full-power turn, keep the per-turn security, clean up when the conversation ends, and fall back safely?

## Findings (current code)

1. **The server already does its half.** `apps/server/src/chat/ceo-turns.ts` `sessionPlan()` picks the last agent reply of the
   thread with a `runtimeSessionId` of the same runtime and sends it as `chat.start.resumeSessionId` (rotated after 24 h from the
   session start, at 120K context tokens, on a cwd or runtime change). Every turn also carries `history` and, when it asks to
   resume, `briefFresh`. On `chat.done.resumed === false` the server already resets `sessionStartedAt` (line 458). **No server or
   protocol change is needed.**
2. **The runner already asks.** `ChatManager.runOwnerTurn` (`apps/runner/src/chat/chat.ts:842`) calls
   `resumeFor(chat, adapter, { configDir: <turnDir>/config }, cwd)` and passes `resumeSessionId` when `hasSession` says yes. It
   always says no in practice, for three reasons:
   - `turnDir = turnDirOf(root, msg.chatId)` = `<root>/ceo-turns/<chatId>`; `chatId` is the server's turn id (`turn.id`), new
     for every turn, so the config dir is always new.
   - `handleStart`'s `finally` (`chat.ts:406`) calls `removeTurnDir(chat.turnDir)`, so the transcript is deleted anyway.
   - `ClaudeCodeAdapter.startOwnerTurn` (`adapters/claude-code.ts:2756`) calls `resetBoxConfigDir(configDir, …)` **without**
     `keepSession`, which deletes every transcript in the config dir. (The boxed chat and shift paths pass
     `keepSession: input.resumeSessionId`, lines 2022 and 2285.)
   - Minor: `resumeFor` is given `cwd = msg.cwd ?? homedir()`, but the boxed turn runs in `<turnDir>/work`; Claude keys the
     transcript by that folder (`projects/<key of work>/<sid>.jsonl`), so `copySessionTranscript` would copy it to the wrong key.
3. **What is secret in the turn dir.** `writeTurnFiles` (`ceo/turn-files.ts`) writes `aom-permission.json` whose MCP `env` holds
   the whole shift env **including `AOM_SHIFT_TOKEN`**, plus `floor.json`, `ceo-brief.md`, the guard config and guard state.
   `issueShiftCredential` writes `<root>/session-env/<id>/env.json`. Both are per turn and must stay per turn.
4. **Per-turn authority is already re-checked per turn.** `run()` calls `selectChatProfile` (`ceo/profile.ts:33`) on every
   `chat.start`: no opt-in (`ceo.fullPower`) or no local turn (`takeOwnerTurn`) gives `degraded` (restricted profile). Resume does
   not touch this path.
5. **Box isolation.** The outer box mounts only the turn's own `configDir` (writable), `work` (cwd, writable), `tmp`, and the
   read-only `aomReadPaths` (`box/launch.ts boxSandbox`). macOS Seatbelt is `(deny default)` with the same explicit lists
   (`box/macos-profile.ts`). A conversation dir that is not mounted is not visible to another turn on either platform.
6. **`openSessionSettings` / `openOwnSessionDir` are not used by owner turns** (only `startShiftSession` / `startChatSession`).
   The planner's lead to `claude-session-settings.ts` is not needed; owner turns use `<turnDir>/config` directly.
7. **Order turns** (`ceoMode: 'order'`) are full power too, but each standing order has its own hidden thread
   (`server/src/ceo/order-turns.ts ensureOrderThread`), they run unattended and are triggered by events that may carry untrusted
   text. They do not need continuity.
8. **Persistence vector in a kept `work/`.** The owner turn runs with `--setting-sources user,project,local` and cwd `work/`. A kept
   `work/` could hold `.claude/settings*.json` (hooks, allow rules, env), `.mcp.json` or `CLAUDE.md` written by an earlier turn,
   which the next turn would load as *configuration*. That would carry capability (not just transcript) between turns.
9. **Symlink vector in `hasSession`.** `copySessionTranscript` / `findTranscriptAnywhere` (`sessions/registry.ts:189-224`) use
   `existsSync` and `copyFileSync`, which follow symlinks. The full-power config dir is writable from inside the box and would now
   persist between turns, so a turn could plant `projects/<other>/<sid>.jsonl -> <runner root>/secrets/...`; the runner (outside
   the box) would copy that file into the next turn's box-readable config dir. Today the dir is per turn, so this never happens.
   (`resetBoxConfigDir` already drops symlinks: `Dirent.isFile()` is false for a link.)

### The "conversation ended" signal (open point of the card)

- `chat.cancel` → `ChatManager.handleCancel(chatId)` stops **one running turn** (the Stop button, the server's cap stop). It is
  not the end of a conversation: the owner stops a turn and goes on in the same thread, and the server keeps resuming the same
  session. Deleting the dir on cancel would throw the context away. **Not used as an end signal.**
- `handleStart` runs for every turn; it is not "new chat" either.
- The web "New chat" is `POST /ceo/chat/new` → `newCeoChatThread` (`server/src/ceo/home.ts:88`): the standing chat becomes a fresh
  thread and the old one is archived (it can still be restored and continued). No message goes to the runner.
- There is no thread-closed message in the runner protocol.

**Decision (no protocol change):** the runner treats **the first full-power owner turn of the same CEO agent with a different
`threadId`** as the end of the previous conversation ("new chat replaced it"), and drops that agent's other kept conversation
dirs then. A thread that is restored later resumes nothing on this workstation and falls back to a fresh session with
`history` (the existing fallback). Conversations that just stop (deleted thread, CEO moved, owner went away) are removed by the
idle rule (below) at runner start and by the hourly sweep. A CEO turn that runs **restricted** (full power revoked or no local
turn) also drops the agent's kept dirs: the server's next `resumeSessionId` is then the restricted session, so the full-power
transcript can never be resumed again.

## Options compared

| | A. Keep the whole turn dir per conversation | B. Stash/restore the transcript (GWP-306 sketch: `ceo-sessions/<agentId>/<sid>.jsonl`) | **C. Split: a kept conversation dir (`config/`, `work/` path) + the per-turn dir as today** |
| --- | --- | --- | --- |
| Credential outlives the turn | Yes: `aom-permission.json` holds the token; must be scrubbed by hand | No | **No: secrets stay in the per-turn dir, deleted at turn end as today** |
| Guard / floor / brief per turn | Must be rewritten in place, stale guard state risk | Per turn | **Per turn, unchanged (`AOM_CEO_TURN_DIR` = per-turn dir)** |
| Copies | none | two copies per turn, a store to prune, a new private entry | **none** |
| Keyed by conversation | yes | by session id (conversation link implicit) | **yes: `<agentId>/<threadId>`** |
| Change size | medium | medium | **small-medium** |

**Recommendation: C.**

## Design

### Layout

```
<root>/ceo-conversations/                      0700   new, kept across turns and restarts
  <agentId>/                                   0700   CEO agent (uuid)
    <threadId>/                                0700   one conversation (uuid)
      config/          CLAUDE_CONFIG_DIR: reset every turn to the allowlist, keeps only projects/<key>/<sid>.jsonl
      work/            the turn's cwd: stable PATH (the transcript key), emptied at every turn start
<root>/ceo-turns/<chatId>/                     0700   per turn, unchanged, removed in handleStart's finally
  ceo-brief.md, aom-permission.json (token), floor.json, guard config, guard state, tmp/
```

Both ids come from zod `z.uuid()` (`AgentRuntimeSpecSchema.agentId`, `ChatStartSchema.threadId`); still check them against
`/^[A-Za-z0-9-]{1,64}$/` and run the turn with the per-turn layout (no resume) when they fail. Not under `paths.agents/<id>`:
a restricted CEO sandbox lives there and must never see the full-power transcript (GWP-306: the two profiles' transcripts are
kept apart). Do **not** add `ceo-conversations` to `PRIVATE_ENTRIES`: the floor would then refuse Bash commands that name the
turn's own `work/` by absolute path (same reason `ceo-turns` is not in it); isolation comes from the box mount plan.

### New module `apps/runner/src/ceo/conversation-dir.ts`

```ts
export const CONVERSATIONS_DIR = 'ceo-conversations';
/** The server rotates a CEO session 24 h after it started (server CEO_SESSION_MAX_MS): a dir idle that long is never resumed. */
export const CONVERSATION_IDLE_MS = 24 * 3_600_000;

export interface ConversationDir { dir: string; configDir: string; workDir: string; agentId: string; threadId: string }

/** undefined when an id is not a safe path segment (the turn then keeps the per-turn layout). */
export function conversationDirOf(root: string, agentId: string, threadId: string): ConversationDir | undefined;

/**
 * Makes (or checks) the dir chain 0700. Anything on the chain that is not a real directory (a symlink, a file) is removed and
 * made again: `{ fresh: true, why: 'corrupt' }`. Touches `<dir>` (utimes) as the last-used time.
 */
export function openConversationDir(c: ConversationDir, now: Date): { fresh: boolean; why?: string };

export function dropConversationDir(c: ConversationDir): void;          // rm -r, force, never throws

/** Drops every kept dir of `agentId` except `keepThreadId` (absent: all) and the in-use ones; returns how many. */
export function dropAgentConversations(root: string, agentId: string, keepThreadId: string | undefined,
  inUse: (dir: string) => boolean): number;

/**
 * Start and hourly: removes non-directories and unsafe names at both levels, conversation dirs idle longer than `idleMs`
 * (dir mtime), and per agent every conversation but the newest. Skips in-use dirs. Never follows symlinks (lstat).
 */
export function sweepConversationDirs(root: string, o: { now: number; idleMs?: number; inUse: (dir: string) => boolean }): number;

/** Start only: per-turn dirs a crashed runner left (`ceo-turns/*`); no turn of this process is running yet. */
export function sweepTurnDirs(root: string, inUse: (dir: string) => boolean): number;
```

### `adapters/types.ts`

```ts
export interface OwnerTurnInput {
  …
  /** `<root>/ceo-conversations/<agentId>/<threadId>`: the kept `config/` and `work/` of an owner conversation. Absent: both inside
   *  `turnDir` (order turns; the old layout). */
  conversationDir?: string;
}
```

### `adapters/claude-code.ts` `startOwnerTurn`

```ts
const keep = input.conversationDir ?? input.turnDir;
const configDir = join(keep, 'config');
resetBoxConfigDir(configDir, {
  settings: {}, mcp: { mcpServers: {} },
  ...(input.resumeSessionId ? { keepSession: input.resumeSessionId } : {}),   // NEW: the one transcript stays
});
const work = join(keep, 'work');
const tmp = join(input.turnDir, 'tmp');
// NEW: work's PATH is stable (the transcript key); its content is not: an earlier turn's .claude/, .mcp.json or CLAUDE.md would
// load as project configuration. Resume restores the transcript only.
for (const d of [work, tmp]) { rmSync(d, { recursive: true, force: true }); mkdirSync(d, { recursive: true, mode: 0o700 }); }
```

Everything else (box plan, `aomRead = [turnDir, ownEnvDir, …]`, hooks, model proxy, `ownerHooks`) is unchanged; `configDir` and
`work` are already mounted by name. `buildClaudeOwnerTurnCommand` already adds `--resume`. `root` keeps deriving from
`turnDir`.

### `chat/chat.ts`

- `ActiveChat`: add `conversationDir?: string`.
- `runOwnerTurn(chat, mode)` after the card-folder check:

```ts
const turnDir = turnDirOf(paths.root, msg.chatId);            // unchanged, per turn, secrets live here
const conv = mode === 'owner' ? this.claimConversation(chat) : undefined;
// claimConversation: conversationDirOf(...); undefined when unsafe ids or another ACTIVE chat holds the same dir
//   (defensive; the server runs one turn per thread). Then dropAgentConversations(root, agentId, threadId, inUse)
//   ("new chat" = first turn of another thread ends the earlier conversation), openConversationDir(conv, now);
//   chat.conversationDir = conv.dir. A `fresh` result (corrupt chain) logs WARN.
const keep = conv?.dir ?? turnDir;
… issueCredential / writeTurnFiles unchanged (fresh token, guard, floor, brief every turn) …
const resume = this.resumeFor(chat, adapter, { configDir: join(keep, 'config') }, join(keep, 'work'));   // cwd = work
if (resume.sessionId) this.log.info(`chat ${id8}: full-power turn resumes session ${sid} of conversation ${thread8}`);
const start = (r) => adapter.startOwnerTurn({ …same…, ...(conv ? { conversationDir: conv.dir } : {}),
                                              ...(r.sessionId ? { resumeSessionId: r.sessionId } : {}),
                                              message: composeTurnMessage(msg, r) });
let session = await start(resume);
if (resume.sessionId)
  session = withResumeFallback(session, async (why) => {
    this.noResume(chat, `the session could not be resumed: ${why}`);   // WARN + chat.done.resumed=false (server resets start)
    return start({ withHistory: true, notResumed: true });              // reset without keepSession drops the bad transcript
  }, () => !!chat.stopReason);
chat.session = session;
```

- `handleStart`'s `finally`: unchanged `removeTurnDir(chat.turnDir)`; do **not** remove `chat.conversationDir`.
- `run()`: when `msg.agent.roleKey === 'ceo'` and `profile.kind` is `restricted` or `degraded`, call
  `dropAgentConversations(root, agentId, undefined, inUse)` before running the restricted turn (only a file removal; the turn
  itself behaves as before).
- New public `sweepConversations(when: 'start' | 'hourly')`: `sweepConversationDirs(root, { now: Date.now(), inUse })`, plus
  `sweepTurnDirs` at start; `inUse = (d) => [...this.active.values()].some(c => c.conversationDir === d || c.turnDir === d)`.
- `handleCancel` is unchanged (see the signal decision above).

### `chat/resume-fallback.ts` (new, pure, unit-tested)

`withResumeFallback(first, fresh, stopped)` returns a `RuntimeSession` that holds back non-output events (`session`, `usage`) of
`first` until the first output event (`delta`, `textstart`, `thinking`, `tool`, `toolresult`, `final`), then passes everything
through. If `first` ends with `exit` and `code !== 0 && code !== null && !authFailed && !usageLimit && !stopped()` **before** any
output event, it drops the held events (so the failed attempt's session id is never reported), awaits `fresh(why)` once and yields
the new session's events. `stop`, `usage`, `contextTokens`, `killTools`, `lastActivityAt`, `nativeSubagentUsage` delegate to the
current session. This covers Claude's "No conversation found with session ID" (`error_during_execution`, exit 1; GWP-306 R4),
an unreadable transcript and a backend that rejects the resume.

### `sessions/registry.ts` hardening (finding 9)

`findTranscriptAnywhere` and `copySessionTranscript`: use `lstatSync`; a project folder that is a symlink is skipped, a
transcript that is not a regular file (symlink, fifo, dir) counts as missing, and the destination check uses `lstat` too.
Callers outside the owner turn (shifts, boxed chats) behave the same for every real Claude transcript.

### `runner.ts`

- Start (next to `sweepSessionSettingsDirs('start')`, before `client.start()`): `this.chat.sweepConversations('start')`, log
  `ceo conversation sweep (start): removed N dir(s)` when N > 0, WARN on error (never fail the start).
- Hourly: call `this.chat.sweepConversations('hourly')` from the existing DevOps sweep interval in `startScratchSweeps`
  (`DEVOPS_SWEEP_INTERVAL_MS`) or its own `setInterval(…, 3_600_000).unref()` pushed to `this.timers`.
- Stop: nothing (a kept conversation must survive `aom runner restart` and updates).

### Lifecycle summary

| Event | Effect |
| --- | --- |
| Full-power owner turn, thread T, agent A | dirs of A other than T dropped (not in use); T's dir opened; work emptied; config reset keeping only `<sid>.jsonl` |
| Turn ends (done, error, cancel) | per-turn dir and env file removed, token revoked (as today); T's dir **kept** |
| Owner "New chat" | first turn of the new thread drops T's dir |
| Full power off / not granted (restricted CEO turn) | A's kept dirs dropped |
| Order turn | per-turn layout, no kept dir, no drop (unchanged) |
| Runner start | `ceo-turns/*` leftovers removed; per agent only the newest conversation used within 24 h stays |
| Hourly | the same idle/newest rule (in-use dirs skipped) |

Disk is bounded to at most one kept conversation per CEO agent on the workstation, holding one transcript, for at most 24 h idle.

## Security (requirement 4 and the constraints)

- **Credential per turn:** `issueCredential` runs every turn (new token, new `session-env/<id>.<hex>/env.json`), revoked in
  `handleStart`'s `finally`. No runner-written file in the conversation dir holds a token: `aom-permission.json`, `floor.json`,
  the brief and the guard files stay in the per-turn dir, which is removed. If the model printed the earlier token into its own
  transcript, that token is already revoked (`ipc.revoke`), so it is unusable.
- **Authority per turn:** `selectChatProfile` runs before `runOwnerTurn`, every turn. Resume is decided after it and only
  restores the transcript. Revoked full power → restricted turn (and the kept dir dropped).
- **Guard/floor/hooks per turn:** `writeTurnFiles` writes them fresh into the new per-turn dir; `resetBoxConfigDir` wipes
  everything in `config/` except the one transcript (`home/`, `settings.json`, `CLAUDE.md`, `hooks`, `agents`, …), and `work/`
  is emptied, so no earlier turn's settings, hooks, MCP config or instructions survive.
- **Isolation:** one dir per `<agentId>/<threadId>`; the box mounts only that conversation's `config/` and `work/`; dirs are
  0700. Order turns never share an owner conversation's dir.
- **Symlinks:** chain checked with `lstat` before the box starts (no box is running between turns, so no race); transcript copy
  hardened (finding 9).
- Residual: the model can edit its own transcript inside the box (same conversation, same authority); the earlier turns' text
  is data the model already had. macOS F5 / D6 of GWP-40 are unchanged.

## Acceptance criteria → design

| AC | Covered by |
| --- | --- |
| Turn 2 uses turn 1 (code word); logs and tests show the resume of turn 1's session | Kept `config/` with `keepSession`, `resumeFor` on `work`; INFO log "resumes session …"; test 1; manual check on a dev runner |
| Dir identified by the conversation, still on disk after the turn, reused | `ceo-conversations/<agentId>/<threadId>`, not removed in `finally`; test 1/3 |
| Two conversations never share | Per-thread dirs, per-thread box mounts, server sid lives only in its own dir; test 2 |
| Dir deleted when the conversation ends | First full-power turn of another thread (new chat) drops it; restricted CEO turn drops it; idle sweep; test 3 |
| Orphans removed at start | `sweepConversationDirs` + `sweepTurnDirs` at runner start; test 4 |
| New credential, rebuilt guard/floor; nothing usable in the kept dir; revoked full power | Per-turn dir unchanged; test 5 |
| Fallback on missing/corrupt dir, unknown sid, resume error | `openConversationDir` (corrupt chain), `hasSession` missing, `withResumeFallback`; WARN log; `chat.done.resumed=false`; test 6 |
| Non-full-power turns and other backends unchanged | Only `runOwnerTurn` (owner mode) and the Claude `startOwnerTurn` change; restricted path only gains a dir drop; test 7, existing suites |
| New unit tests; runner suite passes | Tests below |
| Docs | `docs/RUNNER.md` "CEO full power" bullet "The profile" (replace "The turn directory … is removed afterwards" with the split layout, resume, cleanup and fallback); GWP-306 R4: add a "Fixed by GWP-407" note under R4 and in the runner section line ~218 (the stash/restore sketch was replaced by a kept per-conversation dir); `docs/design/ceo-front-door.md` §5.2: one sentence on the kept dir |

## Tests (apps/runner/test, unit only)

Use `owner-helpers.ts` (`FakeChatAdapter`, `ceoChatStart`, `THREAD`, `CEO_AGENT`) and the harness of `owner-turn-gating.test.ts`
/ `chat-history-turn.test.ts`. New file `owner-turn-resume.test.ts`, plus `conversation-dir.test.ts` and
`resume-fallback.test.ts`.

1. **Resume:** turn 1 (`ceoMode:'owner'`, no `resumeSessionId`) → `ownerTurns[0].resumeSessionId` undefined, `conversationDir`
   = `<data>/ceo-conversations/<CEO_AGENT>/<THREAD>`, `chat.done.runtimeSessionId === 'sess-1'`; write a transcript file at
   `transcriptFile(<conv>/config, <conv>/work, 'sess-1')` (stands in for Claude). Turn 2 with `resumeSessionId:'sess-1'` →
   adapter gets `resumeSessionId:'sess-1'`, the same `conversationDir`, a message without `<conversation-history>`; the log has
   "resumes session sess-1".
2. **Isolation:** threads A and B → different `conversationDir`; a turn of B with `resumeSessionId` of A's session (fake with
   `hasSession` reading the real file) does not resume.
3. **Lifecycle:** after turn 1 the conversation dir exists and `ceo-turns/<chatId>` does not; a turn of another thread of the
   same agent removes it; a restricted CEO turn (full power off) removes it; `chat.cancel` of a running turn does **not** remove it.
4. **Orphans:** `sweepConversationDirs` with a fake clock: an idle (>24 h) dir and an older second dir of the same agent are
   removed, the newest recent one stays, an in-use dir stays, a symlink entry is removed without following it; `sweepTurnDirs`
   removes `ceo-turns/*`.
5. **Security:** turn 2's `env.AOM_SHIFT_TOKEN` differs from turn 1's; turn 1's token is revoked (ipc refuses it); no file under
   the conversation dir contains turn 1's token; `aom-permission.json`/`floor.json` are not in the conversation dir; with
   `ceoFullPower` false before turn 2 → no `startOwnerTurn`, `chat.done.degraded` set.
6. **Fallback:** (a) `hasSession` false → fresh, history in message, `resumed:false`, WARN logged; (b) the conversation dir is a
   symlink / a file → replaced, fresh; (c) the fake's first owner session yields `session` + `exit {code:1, error}` → a second
   `startOwnerTurn` without `resumeSessionId`, `chat.done` ok with the second session's id, `resumed:false`, WARN logged; a
   stopped turn or `authFailed` exit is not retried. Pure `withResumeFallback` tests for the event rules.
7. **Regression:** order turns keep `conversationDir` undefined and their per-turn dir is removed; `claude-code` owner-turn tests
   (`runner-bare-bin-box.test.ts`, `owner-turn-command.test.ts`): `resetBoxConfigDir` keeps `<sid>.jsonl` when resuming and
   `work/` is emptied; `registry` tests for the lstat hardening. Existing `owner-turn-gating`, `chat-history-turn`,
   `session-env-lifecycle`, `chat*.test.ts`, `aom-ceo*.test.ts` stay green (the fake adapter has no `hasSession`, so
   `owner-turn-gating`'s `resumeSessionId === 'sess-0'` still holds).

Left for the tester: the manual check on a dev runner (grant full power, "remember the word X", then "what word did I give
you?"; then New chat and check that `<data dir>/ceo-conversations/<agent>/<old thread>` is gone).

## Risks

- **Claude `--resume` and the session id.** In print mode Claude Code keeps the resumed id (a new id only with
  `--fork-session`). Either way works: the server stores what `chat.done.runtimeSessionId` reports and `keepSession` keeps
  that one file next turn.
- **A resumed transcript in a reset config dir.** Only `projects/<key>/<sid>.jsonl` is kept (the S9 allowlist); boxed chats
  already resume this way, so the shape is proven.
- **Restored archived threads** resume nothing (their dir was dropped) and use `history`: by design.
- **Order turns** stay without continuity (scope); a later card can add it with a per-order key if wanted.
