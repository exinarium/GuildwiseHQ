# GWP-493: keep the full-power CEO session between turns (status check and remaining work)

Base: `development` at `ca800b065`. Design followed: `docs/investigations/GWP-407-resume-full-power-ceo-sessions-across-turns-keep-t.md`
(GWP-407), which closes R4 of `docs/investigations/GWP-306-ada-keeps-the-context-of-earlier-messages-part-of.md`.

## Question

Is this card a duplicate of the work merged in `9fcdd7e18` ("Resume full-power CEO owner sessions per conversation")? If not,
what is still missing against the card's acceptance criteria, and what is the smallest change that closes it without changing
the GWP-407 layout or resume mechanism?

## Findings

### Already built (GWP-407, commit `9fcdd7e18`, an ancestor of the base)

| Piece | Where |
| --- | --- |
| Kept dir per CEO agent and thread: `<root>/ceo-conversations/<agentId>/<threadId>/{config,work}`, chain made 0700, symlinks replaced | `apps/runner/src/ceo/conversation-dir.ts` (`conversationDirOf`, `openConversationDir`) |
| Resume: `resumeFor` checks the kept `config/` keyed by the stable `work/` path; `--resume <sid>` added by `buildClaudeOwnerTurnCommand` | `apps/runner/src/chat/chat.ts` `runOwnerTurn` (~855-935), `adapters/claude-code.ts:682` |
| Only the resumed transcript survives the per-turn config reset; `work/` emptied every turn | `adapters/claude-code.ts` `startOwnerTurn` (~2935-2954), `box/config-dir.ts resetBoxConfigDir` |
| Secrets stay in the per-turn dir `ceo-turns/<chatId>`, removed in `handleStart`'s `finally` | `chat.ts:419` |
| Fallback: missing transcript → fresh + WARN "session … not resumed (the session is not on this workstation)"; corrupt chain → WARN "was not a plain folder: made again"; Claude rejects the resume before any output → one fresh retry + WARN | `chat.ts` `noResume` (~1098), `claimConversation` (~1056), `chat/resume-fallback.ts` |
| Profile change: a restricted CEO turn drops every kept full-power dir of that agent | `chat.ts` `dropFullPowerConversations` (~1072), called at ~1464 |
| Cleanup: "New chat" (first full-power turn of another thread) drops the old dir; start + hourly sweep (24 h idle, newest per agent) | `conversation-dir.ts`, `runner.ts` |
| Symlink-safe transcript lookup/copy (`lstat`) | `sessions/registry.ts` `findTranscriptAnywhere`, `copySessionTranscript` |
| `chat.done.usage` carries `cacheReadTokens` for owner turns (box model-proxy ledger reads `cache_read_input_tokens`) | `box/model-ledger.ts:95,158`, `chat.ts:1240-1251` |
| Tests | `owner-turn-resume.test.ts` (10 cases), `conversation-dir.test.ts`, `resume-fallback.test.ts` |
| Docs | `docs/RUNNER.md`, `docs/design/ceo-front-door.md`, GWP-306 "Fixed by GWP-407" note |

So requirements 1, 2, 5 and most of 3 are in place. **The card is not a pure duplicate**: the gaps below are real but small.

### Gaps against the acceptance criteria

1. **AC 3, files 0600 (real gap).** Only directories are forced to 0700 (`ensureRealDir`). The transcript
   `config/projects/<key>/<sid>.jsonl` and the `projects/<key>/` folder are created by Claude Code inside the box with Claude's own
   mode (umask dependent, typically 0644/0755). `resetBoxConfigDir` keeps the transcript as it is; `copySessionTranscript` uses
   `copyFileSync`, which copies the source mode. Nothing ever forces 0600. (The planner's "copy at 0600, line ~80" is the
   registry JSON file, not the transcript.) The files are still unreachable for other users because `ceo-conversations/` is 0700,
   but the AC asks for 0600 explicitly, and a file mode is the second line if a parent mode is ever loosened.
2. **AC 3, Windows ACL (not applicable, document it).** A full-power turn cannot run on native Windows: `startOwnerTurn` calls
   `boxMissing()`, which returns `sandboxMissing('win32')` = "the Claude Code sandbox is not available on this platform (use
   WSL2)" (`adapters/claude-policy.ts:1409`), so the turn throws before any dir is made. Under WSL2 the runner is Linux and the
   POSIX modes apply. No ACL code is needed; say so in `docs/RUNNER.md` and in the handoff.
3. **AC 2, restricted → full-power has no test, and full-power → restricted only checks the dir removal.** The behaviour is right
   by construction (see "Profile key" below), but the AC wants it shown: no transcript of the other profile is restored or
   readable.
4. **AC 2, a CEO chat on a direct-model runtime does not drop the kept dirs.** `run()` returns into `runDirectChat` (line 1462)
   before `dropFullPowerConversations` (line 1464). That turn is restricted (it has no shell and cannot read the dir, so nothing
   crosses), but the full-power dir lingers until the next Claude restricted turn or the 24 h sweep, and the server would later
   send the direct session's id anyway. Call the drop on that path too, for the rule "a restricted CEO turn ends the full-power
   conversation" to hold on every runtime.
5. **AC 1, cache reads are not asserted anywhere.** Unit tests can only show the pass-through (`chat.done.usage.cacheReadTokens`
   from the session's usage); the real proof is the manual check with real Claude (two turns, usage readouts), which is not on
   the card yet.

### Profile key (constraint "tie the storage key to the profile")

The storage key is profile-bound by location, not by a name segment:

- `ceo-conversations/` is only ever computed in `runOwnerTurn` with `mode === 'owner'`, which is reached only when
  `selectChatProfile` returned `full`. The restricted profile's sessions live in the agent's own config dir under
  `<root>/agents/<agentId>/…` (`startChat` sandbox).
- Each profile's `hasSession` / `copySessionTranscript` looks only inside its own config dir (`<configDir>/projects/*`), never in
  the other. The restricted box does not mount `ceo-conversations/`; the full-power box mounts only its own `config/` and `work/`.
- A restricted turn deletes the kept full-power dirs before it runs.

So a crossing is impossible, not merely avoided. Adding a `<profile>` segment would change the GWP-407 layout, which the card's
constraints forbid, and would add no separation. **No layout change.**

## Options for the remaining work

| | A. Close the card as duplicate | **B. Small hardening + tests (recommended)** | C. Re-implement per card text |
| --- | --- | --- | --- |
| AC 3 file modes | not met | met | met |
| AC 2 evidence | partial | tests for both directions | tests |
| Risk | none | low (file-mode walk on a dir no process uses) | high, duplicates merged code |

## Design (option B)

### 1. `apps/runner/src/ceo/conversation-dir.ts`: new `sealConversationDir`

```ts
/**
 * Makes a kept conversation private: every real folder 0700, every regular file 0600. A symlink, fifo or socket inside is
 * removed (never followed, never chmod'ed: chmod follows a link). Never throws; returns false when something failed.
 */
export function sealConversationDir(dir: string): boolean {
  let ok = true;
  const walk = (p: string): void => {
    let st;
    try { st = lstatSync(p); } catch { return; }
    try {
      if (st.isDirectory()) {
        chmodSync(p, 0o700);
        for (const name of readdirSync(p)) walk(join(p, name));
      } else if (st.isFile()) chmodSync(p, 0o600);
      else rmSync(p, { force: true });
    } catch { ok = false; }
  };
  walk(dir);
  return ok;
}
```

Call it in two places:

- **End of every owner turn** in `chat.ts handleStart`'s `finally`, when `chat.conversationDir` is set (the Claude process has
  exited by then; `claimConversation` refuses a second running turn of the same dir, and `dirInUse` is false after
  `this.active.delete`). On `false`: `this.log.warn(\`chat ${id8}: the kept conversation dir could not be made private\`)`.
  Never fails the turn.
- **At the end of `openConversationDir`** (after the chain checks, before `utimesSync`), so dirs kept by a runner from before
  this change are tightened on their next turn. Ignore the result there (the end-of-turn call logs).

Do not call it from the sweeps (they only delete).

### 2. `apps/runner/src/chat/chat.ts` `run()`

Before `return this.runDirectChat(...)` (line 1462), call `this.dropFullPowerConversations(msg)` when `profile.kind !== 'full'`
(always the case on that path today; the guard keeps it right if that ever changes). `dropFullPowerConversations` already
returns early for non-CEO agents.

### 3. `docs/RUNNER.md` ("CEO full power", the profile bullet)

One sentence: the kept dir is 0700 and its files 0600 (forced at the start and end of each turn); full-power turns do not run on
native Windows (WSL2 only), so no Windows ACL is involved.

### Not changed

Server (`apps/server`, `ceo-turns.ts`), web, `harness-ceo.ts`, `cli.ts`, the mock adapter, other harnesses, the restricted
profile's sandbox and the per-turn dir.

## Acceptance criteria → design

| AC | Status / covered by |
| --- | --- |
| 1. Turn 2 resumes turn 1's session; usage shows cache reads | Built (GWP-407). New unit test: cache-read pass-through. Real proof: manual check (below). |
| 2. Profile change starts fresh; other profile's transcript not restored or readable | Built by location. New tests both directions; drop on the direct-chat path (design 2). |
| 3. Folder 0700, files 0600; outside scratch, worktrees, vault; Windows | `sealConversationDir` (design 1); location already `<root>/ceo-conversations` (not under `agents/`, `worktrees/` or a vault); Windows N/A (documented). |
| 4. Missing/corrupt → fresh, completes, one log line with the reason | Built; covered by existing tests 6a-c in `owner-turn-resume.test.ts` (WARN asserted). |
| 5. Restricted flow and other roles unchanged | Only an extra chmod walk on the full-power dir and a drop call on the CEO direct-chat path. Existing suites. |
| 6. Backlog item released | No code: the BA releases "Resume full-power CEO sessions across turns (keep the transcript between turns)" with this card at finalize. |

## Tests (apps/runner/test, unit only, mock/fake adapters)

1. `conversation-dir.test.ts`, new `describe('sealConversationDir')` (skip on win32 with `it.skipIf(process.platform === 'win32')`):
   files created 0644 and folders 0755 under `config/projects/<key>/` and `work/` end as 0600 / 0700; a symlink inside pointing
   to a file outside is removed and the target's mode is unchanged; a missing dir returns without throwing.
2. `owner-turn-resume.test.ts`:
   - In `TranscriptAdapter.startOwnerTurn`, write the transcript with `{ mode: 0o644 }` and its folder with `mode: 0o755` (as
     Claude may). Extend "turn 2 resumes turn 1": after turn 1 and after turn 2, every folder under `convDir()` is 0700 and every
     file 0600 (`filesUnder` + `statSync`).
   - Cache reads: let the fake's `usage()` return `cacheReadTokens: 900` when `input.resumeSessionId` is set (0 otherwise);
     assert `one.done.usage.cacheReadTokens === 0` and `two.done.usage.cacheReadTokens === 900`.
   - New: **restricted → full-power.** Turn 1 with full power off (restricted `startChat`, session `r-1`); write a transcript
     `r-1.jsonl` into that turn's sandbox config dir (`adapter.chats[0]` input gives it). Then full power on, turn 2 with
     `resumeSessionId: 'r-1'`: `ownerTurns[0].resumeSessionId` undefined, the message holds `<conversation-history>`,
     `done.resumed === false`, and no file named `r-1.jsonl` exists under `convDir()`. Trap: `FakeChatAdapter.startChat`
     reports `sess-1` and `TranscriptAdapter` names its first owner session `sess-1` too, so use a distinct id (`r-1`) and a
     marker in the restricted transcript's content, and assert the marker is in no file under `convDir()`.
   - Extend "full power revoked between turns": the restricted chat input has no `resumeSessionId` (`sess-1` is not in its config
     dir), and no `sess-1.jsonl` exists under the restricted sandbox's config dir.
3. If the test harness has a tools-style (direct-model) fake adapter, add: a CEO turn on it removes `convDir()`. If it has none,
   say so in the handoff; do not build a new fake for it.
4. Regression: run `owner-turn-resume`, `conversation-dir`, `resume-fallback`, `owner-turn-gating`, `chat-history-turn`,
   `runner-bare-bin-box`, `owner-turn-command` and the `chat*.test.ts` files; then the runner unit suite.

AC → test: AC1 → test 2 (cache reads, resume) + manual; AC2 → test 2 (both directions) + 3; AC3 → tests 1, 2 (modes);
AC4 → existing fallback tests; AC5 → test 4.

## Manual check (owner workstation, real Claude; for the tester or owner, not the builder)

1. Grant full power. Turn 1: "Remember the code word HERON." Turn 2 (within 5 minutes): "What was the code word?" Expect the
   answer, the runner log line `full-power turn resumes session <sid>`, and in turn 2's usage a `cacheReadTokens` close to turn 1's
   total context (turn 1 may show some cache reads too, from Claude Code's own tool/system prefix; the difference is what counts).
2. `ls -la` the kept dir: folder `drwx------`, transcript `-rw-------`.
3. Switch full power off, ask "What was the code word?". The runner logs `removed 1 kept full-power conversation(s)` and the dir is
   gone. Note: the server's text `history` still carries the earlier messages to every turn (GWP-306, by design); the check is that
   no full-power *transcript* is resumed, not that the words are unknown.
4. Attach both usage readouts to the card.

## Risks

- **Cache hit depends on a stable prefix.** The appended system prompt is the server's static CEO brief (`msg.context.ceo.brief`;
  per-turn changes go into the message as `briefDelta`) and the cwd is the stable `work/`. If the manual check shows few cache
  reads on turn 2, compare the two turns' `ceo-brief.md` first: a per-turn value in the brief would break the cache from the
  system prompt on. That would be a server follow-up, not part of this card.
- **chmod during a turn**: the seal runs only before the box starts and after it ended; no race with Claude writing.
- **Pre-existing dirs** with loose modes are fixed on their next turn (the `openConversationDir` call) or removed by the sweep.
