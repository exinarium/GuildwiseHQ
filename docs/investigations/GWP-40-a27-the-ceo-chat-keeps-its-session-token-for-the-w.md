# A27. The CEO chat keeps its session token for the whole turn and reports what really happened

## The question

On 2026-12-02 (~09:00 SAST), partway through one CEO chat turn that created and specified 12 cards, `aom` began to fail with

> AOM_SHIFT_TOKEN is not in the environment and AOM_SHIFT_ENV_FILE (…) gave no token: the file does not exist (the session may have ended)

The CEO retried once, stopped, and reported GWP-18..26 as failed. The board showed them specified anyway. This raises two questions:

1. Why did a live chat turn lose its shift credential, and how do we keep it for the whole turn?
2. Why did the report not match the board, and how do we make chat agents report what is actually true?

## Findings

### F1. Tokens do not expire. "Expiry" is not the cause

`IpcServer.registerShift` (`apps/runner/src/ipc/server.ts:96`) issues a random token that stays valid until `revoke(token)`. There is no TTL. For a chat, the token is registered in `ChatManager.issueCredential` (`apps/runner/src/chat/chat.ts:475`) and revoked only in the `finally` of `handleStart` (`chat.ts:398`), i.e. when the turn ends. A token's lifetime is therefore already exactly the live session.

### F2. The message is produced in the CLI, before anything is sent

The message comes from `missingTokenMessage` (`apps/runner/src/session/shift-credential.ts:294`) with problem `missing`. The CLI produces it when the Bash child has no `AOM_SHIFT_TOKEN` in its environment (Claude Code's subprocess env scrub removes it) and then fails to read the file that `AOM_SHIFT_ENV_FILE` names (`resolveShiftEnv`, read gave `ENOENT`). No request reached the runner or the server. That is why the server-side "ended" checks (`ChatRelay.shiftEnded` and others) are not involved: a server refusal would print a different error.

### F3. Ruled out: the sweep, early revoke and a runner restart

- **The sweep.** `Runner.sweepSessionEnv` (`runner.ts:1919`) runs only at runner start and stop.
  - At **stop**, chats are cancelled first (`chat.cancelAll`), so their turns end.
  - At **start**, the previous process is gone. A restart kills every child process group (`restart-after-reply.ts` header), so the turn's Claude process does not survive to keep calling `aom`.
  - The sweep cannot leave a turn running with a missing file. It still needs a live guard, because the acceptance criteria ask for one and it costs little (see D3).
- **Early revoke.** `issueCredential` revokes only the previous credential of the same `ActiveChat`. A second `chat.start` for a chat id that is still running returns early (`chat.ts:366`), so one turn cannot revoke itself mid-turn.
- **The full-power owner turn box (Linux).** The box sets `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=0` (`harness-sandbox.ts:384`), so the token stays in the Bash environment. That path does not need the file.

### F4. Root cause: concurrent sessions of one agent share `settings.json`, and the latest session decides which env dir is readable

- Every chat turn, session turn and shift of an agent runs with the same Claude config dir: `agents/<agentId>/claude` (`sandboxFor`, `sandbox.ts:275`; `ensureSandbox` is called with `msg.agent.agentId` in `chat.ts:1134/1222/1291` and in `shifts/supervisor.ts:1541`).
- Each session start rewrites that dir's `settings.json` (`claude-code.ts:2282` for shifts, `:2471` for chats). The sandbox block in it denies `<runnerRoot>/session-env` (`RUNNER_PRIVATE`, `claude-policy.ts:336`). It re-allows only **one** env dir: `ctx.sessionEnvDir`, taken from the starting session's own `AOM_SHIFT_ENV_FILE` (`claude-code.ts:831`, `claude-policy.ts:615/898`).
- The policy comment admits the collision but assumes it is harmless: "Concurrent sessions of one agent share its settings file, so the later session's dir replaces the earlier one's (**aom runs outside the OS sandbox** and still reads its own file)" (`claude-policy.ts:46-50`).
- That assumption no longer holds. With the scrub on (the default since 1.10.0), Claude Code sandboxes every Bash call and ignores `excludedCommands` (`claude-policy.ts:619-623`). `aom` now runs **inside** the sandbox and reads its env file under the rules in `settings.json`.
- Claude Code watches its settings files and applies changes during a session (the `ConfigChange` hook exists for this reason). So the first session's next Bash call runs with the second session's allow entry. Its own `session-env/<id>.<hex>` is masked, the read gives `ENOENT`, and the result is exactly the message above, mid-turn.
- The first session stays broken until it ends. When the second session ends, its dir is removed too, and neither can read anything.

On 2026-12-02 the CEO agent had good reason to run a second session during the turn. Creating and specifying 12 cards raises CEO wakes (`apps/server/src/ceo/wakes.ts`: card desk items, splits) and may start a CEO wake or review shift. A second owner message, a session turn or another chat of the same agent has the same effect.

Shifts are exposed in the same way: an @mention chat with a builder while its shift runs breaks the shift's `aom` calls, and vice versa.

**How to confirm on the workstation** (the runner logs are not readable from a design shell): during the turn's window, look for a second session of the same CEO agent id in the runner log or in `logs/ceo-turns/*.commands.log`, plus the `chat-<id>.jsonl` / shift logs. Expect **no** "session env sweep" line in that window. The tester should note this in the UAT run.

### F5. Latent gap in the full-power owner turn box (macOS)

The macOS box (`claude-code.ts:2569`) does not force the scrub off. In bypass mode `ownerBypasses` sets the scrub on (`claude-code.ts:563`), and the box's read paths (`aomRead`, `claude-code.ts:2552`) do not include the session's own env dir. `writeTurnFiles` no longer writes the legacy `shift-env.json` that the CLI's fallback (c) expects. So a bypass owner turn on macOS cannot read its token at all. This is a different symptom (it fails from the first call), but the fix is one line in the same area, so it is included here.

### F6. Why the report did not match the board

- The CEO relayed command results. Nothing in the CEO rules (`CEO_RULES_TEXT`, `packages/shared/src/prompt/ceo.ts:29`), the owner brief (`buildOwnerBrief`, `apps/server/src/ceo/brief.ts:288`) or the chat instructions (`renderChatInstructions`, `prompt/chat.ts`) tells it to re-read the board after a batch.
- The "failed" items were mostly specified anyway. The planner split GWP-17..19, and the rest went to investigate. The likely reason is that `specify` calls that did reach the server before the collision had already succeeded, and items then moved on their own.

### F7. Duplicates on retry

- A credential failure is detected either before the request is sent (no token) or by the runner's IPC server returning 401 **before** the handler runs (`ipc/server.ts:110`). In both cases nothing reaches the server, so a CLI retry of that call cannot duplicate.
- Separately, CEO actions are idempotent on the server: `runAction` dedupes on `rpc.key ?? defaultKey(scope, action, params)` (`apps/server/src/ceo/engine.ts:381`). An identical repeat returns `duplicate`.
- The remaining risk is the agent re-running a create on its own. The prompt rule (D5) covers that.

## Options compared

| Option | Fixes F4? | Cost and risk | Verdict |
|---|---|---|---|
| A. Add a token TTL and periodic rotation, with the CLI picking up the new token | No: the file stays masked whatever token it holds | New moving parts. The token copies in the owner-turn MCP relay config and in direct-chat adapters would go stale. The constraint says do not change lifetimes | Rejected |
| B. Allow the whole `session-env/` folder in `settings.json` | Yes | Any session could read any other session's token. A chat (open to prompt injection through card text) could read a shift's token | Rejected (security) |
| C. Allow every live env dir of the same agent in the shared `settings.json` | Yes | A chat token could read the same agent's shift token, which has a wider scope. The file must be rewritten on every issue and revoke | Rejected |
| D. A separate Claude config dir per session | Yes | Large change. Transcripts and `--resume` live in the config dir, and the account links are per dir | Too big for this card |
| E. Put the token in a variable whose name escapes the scrub | Yes | Defeats the reason the scrub exists. The shift-credential design deliberately keeps the token out of the environment | Rejected |
| **F. Per-session `--settings` file holding only the session's own env-dir allow, and no env dir in the shared `settings.json`** | **Yes** | Small. The flag file belongs to the session, nobody else rewrites it, and it lives in the session's own 0700 env dir, so revoke removes it. Claude Code merges the sandbox `allowRead`/`denyRead` arrays across settings scopes | **Recommended** |

Option F is the root-cause fix. Requirement 3 (recoverable failure) and the acceptance criteria also need runner-side **restore** of a lost file for a live session and a **single CLI retry** with a clear message (D2 and D4). The sweep guard (D3) and the board-report rule (D5) complete the card.

## Recommendation and design

### D1. Per-session settings file (root-cause fix). `apps/runner/src/adapters/claude-code.ts`

1. Add a pure helper in `claude-policy.ts`:

   ```ts
   /** The flag-scope settings of one session: only its own env dir. Claude Code merges sandbox arrays across scopes. */
   export function sessionScopedSettings(sessionEnvDir: string): { sandbox: { filesystem: { allowRead: string[] } } } {
     return { sandbox: { filesystem: { allowRead: [sessionEnvDir] } } };
   }
   ```

2. In `start` (shift) and `startChatSession` (chat), build the **shared** `settings.json` from a policy context **without** `sessionEnvDir`. Leave `policy()` as it is and add a parameter, or strip the field at the two call sites; only these two calls write the shared file.
3. When the session has a Claude sandbox block (`settings.sandbox` is set) and `sessionEnvDirOf(input.env.AOM_SHIFT_ENV_FILE, root)` gives a dir:
   - write `<sessionEnvDir>/settings.json` with mode 0600 (the dir already exists, 0700, created by `issueShiftCredential`);
   - pass `--settings <that file>`.
   - `buildClaudeCommand` already accepts `opts.launchSettings`. Add the same option to `buildClaudeChatCommand`.
   - Box sessions (inner/outer) have no Claude sandbox and use `launchSettings` today. If both ever apply, merge the two objects into one file, because Claude Code takes a single `--settings`.
4. Do not change the policy builders: `buildShiftSettings`, `buildChatSettings`, `buildCeoSettings` and the rest still accept `ctx.sessionEnvDir` (existing `session-env-policy.test.ts` stays valid). Only the adapter stops passing it into the shared file.
5. Update the comment at `claude-policy.ts:46-50`. It must now say that the session's dir is only in that session's flag settings, never in the shared file.
6. **Fallback, only if the real-sandbox check shows that flag-scope sandbox arrays are not merged:** write the session's complete settings object (the shared settings plus the own `allowRead`) into the flag file. Merged or overriding, the session then gets exactly its own rules. Use the minimal file unless the check fails.

### D2. Restore for the live session. `shift-credential.ts` and `ipc/server.ts`

- Keep a live registry in `shift-credential.ts`, at module level:

  ```ts
  const live = new Map<string /* session-env dir name */, { sessionId: string; restore(): boolean }>();
  export const isLiveSessionEnv = (name: string): boolean => live.has(name);
  export function liveSessionState(sessionId: string, restore: boolean): 'live' | 'restored' | 'ended' { … }
  ```

- `issueShiftCredential` adds an entry after a successful write, and `revoke()` deletes it before it removes the dir.
- `restore()` rewrites `env.json` atomically with the **same** token (`writeSessionEnvFile`) when the file is missing or unreadable. Once revoked it returns `false`.
- No token change and no TTL: the lifetime stays "the live session" (F1).
- Add an unauthenticated IPC route `IPC_SESSION_PATH = '/v1/session'` in `packages/shared/src/protocol/ipc.ts` and handle it in `IpcServer.handle` **before** the bearer check:
  - Request: `POST {sessionId, restore?: boolean}`.
  - Response: `{state: 'live' | 'restored' | 'ended'}`. It never carries a token or a path.
  - Wire it to the registry through `IpcServer` (for example `setSessionResolver(fn)` called by the Runner, or a direct import, whichever keeps tests simple).
  - Only a shell that may already read the file gains anything from a restore. A liveness check of a known session id is the only information it exposes.
  - Reuse the existing body limits.

### D3. Sweep guard. `shift-credential.ts`

`sweepSessionEnvFiles(runnerRoot, isLive = isLiveSessionEnv)`: the default changes from "nothing is live" to the live registry. At runner start the registry is empty (a new process), so start behaviour is unchanged. Any sweep that runs while a turn is live now leaves that turn's dir alone. `Runner.sweepSessionEnv` needs no change.

### D4. CLI: one retry, then a clear message. `apps/runner/src/aom/aom-cli.ts`

- Move token resolution behind one helper used by `post()`.
- **Attempt 1:** as today.
- **Retry condition**, at most once per invocation, and only for:
  - (a) no token resolved, with `AOM_SHIFT_ENV_FILE` set; or
  - (b) HTTP 401 from the IPC server.
  - Both mean nothing was forwarded (F7).
- **Recovery:**
  1. Call `/v1/session` with `{sessionId: AOM_SHIFT_ID, restore: true}`. `AOM_SHIFT_ID` and `AOM_IPC_URL`/`AOM_IPC_SOCKET` survive the scrub; their names hold no credential word.
  2. Wait about 300 ms.
  3. Re-run `resolveShiftEnv`, **ignoring an env token on the 401 path** (read the file).
  4. Send once more.
- **Messages.** Each goes to stderr, never prints the token, and says that nothing was sent for the failed attempt:
  - recovered: `aom: this session's token file was missing; the runner restored it for the live session and the command was retried.` (then the normal output);
  - still unreadable while the session is `live`/`restored`: `aom: the session is still running, but its token file cannot be read from this shell (<reason>); nothing was sent. This is a workstation fault, not the end of the session: tell the owner, and re-read the board before repeating any action.`;
  - `ended`, or 401 again after the retry: `aom: the session has ended; its token is no longer valid and cannot be renewed. Nothing was sent for this command. Stop and report what the board shows.`;
  - runner unreachable for the probe: today's message plus `; the runner could not be asked whether the session is still live`.
- Replace the three existing `401` texts ("this shift is over …") with the `ended` text after the retry. Keep `report()`'s "nothing was recorded".
- Keep `missingTokenMessage` for the no-pointer case ("only works inside an agent shift"); that case gets no retry.
- No loops: a `retried` flag on the context.

### D5. Truthful report after a batch. Prompts

Add one shared constant in `packages/shared/src/prompt/` (for example `BOARD_REPORT_RULE` in `chat.ts`, exported):

> After a batch of board actions (creating, specifying, moving, splitting or cancelling cards), read the board again and report each item as it is now: created, specified, the stage it is in, or failed and why. Do not just relay command output: if a command reported a failure but the board shows the action took effect, report that item as done. Before repeating a create or another action that reported a failure, check the board first, so nothing is done twice. If `aom` says the session has ended, stop and report; if it says the token file cannot be read while the session runs, report that as a workstation fault.

Include it in:

- `CEO_RULES_TEXT` (CEO chat and CEO shifts). Phrase the read step for the CEO as `aom ceo show card <REF>` or `aom ceo snapshot`.
- `buildOwnerBrief` (`apps/server/src/ceo/brief.ts`), for full-power owner turns, which do not use `CEO_RULES_TEXT`.
- `renderChatInstructions` (every chat; intake chats already list the cards they created).
- The direct-chat prompt (`prompt/direct.ts`).

### D6. Owner-turn box reads its own env dir. `claude-code.ts` `startOwnerTurn`

Add `sessionEnvDirOf(input.env.AOM_SHIFT_ENV_FILE, root)` (when defined) to `aomRead`. This covers both the Linux and the macOS branch. It is read-only and holds only the turn's own file (F5).

## Files to change

| File | Change |
|---|---|
| `apps/runner/src/session/shift-credential.ts` | live registry, `restore()`, `isLiveSessionEnv`, `liveSessionState`, sweep default |
| `apps/runner/src/ipc/server.ts`, `packages/shared/src/protocol/ipc.ts` | `/v1/session` route (unauthenticated, no token in the answer) |
| `apps/runner/src/runner.ts` | wire the session resolver if done by injection (sweep unchanged) |
| `apps/runner/src/adapters/claude-code.ts`, `claude-policy.ts` | per-session `--settings` file; shared settings without `sessionEnvDir`; `buildClaudeChatCommand` option; owner-turn `aomRead`; comment |
| `apps/runner/src/aom/aom-cli.ts` | single retry, probe/restore, the three messages |
| `packages/shared/src/prompt/{ceo,chat,direct}.ts`, `apps/server/src/ceo/brief.ts` | board-report rule |

`chat.ts` needs no change: `issueCredential` stays as it is. Shifts, delegates and role smoke share `issueShiftCredential` and get the registry and restore by addition only; their behaviour is otherwise unchanged.

## Acceptance criteria → design

| Acceptance criterion | Covered by |
|---|---|
| 12 creates + specifies in one turn, no token error, summary matches the board | D1 removes the cause (a concurrent session no longer masks the env dir); D5 makes the summary come from the board. UAT run by the tester |
| Short credential lifetime → renewed mid-batch, calls continue | There is no lifetime (F1), and adding one was rejected (option A, constraint). The equivalent failure, the env file lost mid-batch, is restored for the live session (D2) and picked up by the CLI's retry (D4). Unit test: delete `env.json` between calls of a simulated turn; every call succeeds. See the note below |
| Session really ended → clear distinct message, at most one retry | D4 `ended` vs `restored` vs live-but-unreadable; the `retried` flag |
| Sweep never removes a live turn's env file | D3, with a test of a sweep during a live credential |
| Retried create does not duplicate | D4 retries only when nothing was forwarded (pre-send and 401); CEO engine idempotency (F7); D5 "check the board before repeating" |
| Instructions require a board re-read and a per-item report | D5 with prompt tests |
| Ended session's token cannot be renewed or used | `revoke()` removes the registry entry first: `/v1/session` answers `ended`, `restore()` returns false, the IPC answers 401 |
| Unit tests pass; existing shift-env and session-env tests still pass | Test plan below |

**Note on acceptance criterion 2.** The card assumes a credential lifetime that the code does not have. The design keeps the token valid for exactly the live session and never longer, which meets "short-lived, renewal only for the live session". It tests renewal as restoring a lost env file. If the owner really wants time-boxed tokens with rotation, that is a separate card: every holder of a token copy would need to re-read it (the owner-turn MCP relay config, the direct-chat adapters).

## Test plan for the builder (unit only)

- `apps/runner/test/shift-credential.test.ts`:
  - `restore()` rewrites a deleted `env.json` with mode 0600 and the same content shape;
  - after `revoke()`, `restore()` is false and `liveSessionState` is `ended`.
- `apps/runner/test/session-env-lifecycle.test.ts`:
  - a sweep while a credential is live keeps its dir;
  - after revoke, the sweep removes it;
  - a leftover dir with no live entry is still removed.
- New `apps/runner/test/aom-session-recovery.test.ts`, with a fake IPC (the pattern of `aom-batch.test.ts`) and a real credential:
  - a simulated turn of 24 `aom` calls with `env.json` deleted midway: every call succeeds, stderr has the "restored" line once, and the handler sees each `card.create` exactly once;
  - first call 401, then 200 with the file token: one retry, one handler call;
  - session revoked: exactly two HTTP attempts at most, the `ended` message, exit non-zero, and no token text in stdout or stderr;
  - a file kept unreadable while the session is live (read stub): the live-but-unreadable message;
  - no pointer: today's "only works inside an agent shift", with no retry.
- `apps/runner/test/ipc-*.test.ts` (or a new test): `/v1/session` needs no bearer, answers only `{state}`, and rejects bad bodies.
- Adapter tests (`session-env-policy.test.ts` / `claude-subagents.test.ts` style):
  - the shared settings written for a chat and for a shift contain **no** `session-env/<id>` allow entry;
  - the command has `--settings <sessionEnvDir>/settings.json`, and that file holds only the own dir;
  - two chats of one agent started one after the other: the second write leaves the first session's flag file untouched;
  - the owner-turn plan's read-only binds contain the own env dir.
- `packages/shared/test`: `CEO_RULES_TEXT`, `renderCeoChatSection`, `renderChatInstructions` and the direct prompt contain the board-report rule. Server: `buildOwnerBrief` contains it.
- Regression: `aom-cli-shift-env`, `session-env-lifecycle`, `session-env-policy`, `shift-credential`, `aom-batch`.
- **Leave to testers:** `aom-sandbox-real.test.ts`, which should check the real Claude Code merge of a flag-scope `allowRead` (D1 point 6), and the UAT run of 12 cards.

## Risks

- **Claude Code merge semantics for `--settings` sandbox arrays.** The docs say the sandbox filesystem arrays are merged across scopes. D1 point 6 is the fallback if a version behaves differently. The tester checks it with the real sandbox test.
- **Unauthenticated `/v1/session`.** It reveals only whether a session id is live, and lets anyone trigger a rewrite of a file they cannot read. It never returns a token or a path.
- **Other per-agent collisions.** Concurrent sessions of one agent still overwrite each other's other shared settings (cwd, read dirs). That predates this card and is outside its scope; it is suggested as a backlog follow-up.
- **No token value anywhere.** Messages name only the pointer variable and its path, as today. Restore logs at warn level with the session id, never the content.

## Sources

- Claude Code sandboxing: the filesystem `allowRead`/`denyRead`/`allowWrite`/`denyWrite` arrays are merged across settings scopes. https://code.claude.com/docs/en/sandboxing.md
- Claude Code settings precedence (managed, then command line, then project, then user). https://code.claude.com/docs/en/settings
