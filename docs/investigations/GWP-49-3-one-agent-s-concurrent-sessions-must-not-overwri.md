# GWP-49. One agent's concurrent sessions must not overwrite each other's Claude settings

## The question

Every Claude Code session of an agent (shift, chat, session turn, @mention work, review run, DevOps shift and chat) writes the
agent's shared `agents/<id>/claude/settings.json` when it starts. That file holds the session's whole policy: cwd, read dirs,
worktree and git fences, sandbox lists, hooks. Claude Code watches the file and applies changes to a running session. So when a
second session of the same agent starts, it replaces the policy of the first session while that session is still running.

GWP-40 moved one value, the session env dir, into a per-session `--settings` file. Everything else still collides. This report
decides how each session gets its own policy that nothing else can change, and designs the change.

## Findings

### F1. Where the shared file is written today

| Start path | Config dir | Writes the shared `settings.json`? |
|---|---|---|
| `startShiftSession` (`claude-code.ts:2276`). Card shifts, CEO wakes, DevOps shifts (unboxed), scans, release prep, delegates (`delegate.ts:434`), role smoke | `agents/<id>/claude` or `claude-acct-<key>` (`sandboxFor`, `sandbox.ts:275`) | **Yes**, `:2330` |
| `startChatSession` (`:2449`). Chats, session turns (`chat.ts:1134/1222/1291`), mention work, review runs (`review/run.ts:249`), DevOps chat, DevOps box chat | same | **Yes**, `:2523` |
| `startBoxedSession` / `startMacBoxedSession` (`:1687`, `:2095`). DevOps request boxes | `agents/<id>/config/<level>/<requestId>` (`boxConfigDir`, `box/config-dir.ts:16`). One per request | No. Already per session (`writeBoxSettings`, plus `writeLaunchSettings` into `<configDir>.launch`) |
| `startOwnerTurn` | `<turnDir>/config` | No. Per turn |

So the collision is limited to `startShiftSession` and `startChatSession`, but every non-box role goes through them. Session turns
and mention work need no change in `chat.ts`: they all reach `adapter.startChat`.

### F2. Claude Code's settings semantics (official docs, `code.claude.com/docs/en/settings`)

- **Precedence**, highest first: managed, then the command line (`--settings <file>`), then local, project, user. Our command
  line has `--setting-sources user`, so only user (`$CLAUDE_CONFIG_DIR/settings.json`) and flag settings load. The boxes'
  `blockFileToolReadsOutsideWorkingDirectories` already relies on flag settings working with `--setting-sources user`.
- **"Lists merge instead of overriding."** `permissions.allow/deny`, `additionalDirectories` and the sandbox filesystem and
  network arrays from user settings are **added** to those from `--settings`.
- **Hot reload:** "Claude Code watches your settings files and reloads them … including edits to `permissions`, `hooks` …. The
  reload covers user, project, local, and managed settings." The flag file is not listed. Either way, nobody but the session's
  own start ever writes that file.

Consequences:

1. The fix is **not** "add a flag file". Any per-session list entry left in the shared user file is still merged into **every**
   session of the agent, and a later rewrite still changes it live. The shared file must hold **no per-session lists at all**.
2. A stale shared file from the current version (the last session's full policy) would **widen** every new session through the
   merge. The new code must therefore rewrite the shared file to the agent-wide constant before it starts a session. It cannot
   simply stop writing the file.
3. With the full policy in the flag file and nothing list-shaped in the user file, the session's effective policy is exactly the
   flag file. The GWP-40 open risk ("does Claude Code merge a flag-scope `allowRead` with the user one?", ledger 7a8305a7) no
   longer applies: nothing needs merging.

### F3. Other per-session inputs in the shared config dir that the hooks depend on

The hooks are part of the policy (requirement 1), and two of them point at files in the shared config dir that every start
rewrites:

- `prepareSkills` (`:1410`) writes `<configDir>/skill-guard.json`, the allow-list read by the `Skill` PreToolUse hook.
- `prepareSubagents` (`:1452`) writes:
  - `<configDir>/subagent-guard.json`;
  - `<configDir>/agents.json`, passed as `--agents`;
  - `<configDir>/subagent-live/`, which it **wipes** at every start (`rmSync(liveDir)` at `:1469`).

  A second session's start therefore erases the first session's running-subagent markers, so the deadline hook loses their
  clocks. It can also swap the first session's allowed subagent list.

The DevOps guard file is already per session (`guardFileFor(configDir, kind, sessionRef)`), so it needs nothing.

Not policy, and out of scope (see "Follow-ups"): `CLAUDE.md` (`writeInstructions`), `mcp.json`, `skills/`, `.credentials.json`.

### F4. Today's cleanup and crash recovery

- `spawnSession` (`process-session.ts:154-185`) calls `onExit` on normal end, after `stop()` (SIGTERM, then SIGKILL), and when
  execa reports a failed spawn. A throw between building the policy and `spawnSession` (for example `shielded`,
  `linkCredentials`) is caught in `start` / `startChat` (bk cleanup, `dropGuardFile`) and rethrown.
- Crash recovery today: `Runner.sweepSessionEnv('start'|'stop')` (`runner.ts:2012`) runs `sweepSessionEnvFiles`, which skips the
  dirs in the live-credential registry (`isLiveSessionEnv`). It removes the GWP-40 flag file together with its env dir.

### F5. Protection of the shared file today, which the per-session file must match

Inside the agent's config dir, the shared file is:

- **hidden from the sandboxed shell.** `denyRead` covers the whole runner root, and the config dir is never re-allowed. Only
  home, scratch, tmp and the cwd are.
- **not writable by the shell.** It is not in `allowWrite`.
- **denied to the file tools.** Every profile has `Edit(<configDir>/**)`, including the unsandboxed DevOps profile
  (`claude-policy.ts:752`, `:949`).
- **unreadable to other agents.** Their sandboxes deny the whole runner root.

A file anywhere else in the agent dir (for example `agents/<id>/session-settings/`) would **not** be covered by
`Edit(<configDir>/**)`. The unsandboxed DevOps engineer could then edit its own hook list (the guard). Under the config dir it
inherits every existing rule.

## Options compared

| Option | Isolates the policy | Cost and risk | Verdict |
|---|---|---|---|
| A. Keep GWP-40's minimal flag file and add more fields to it | No: anything left in the shared file still merges into every session and is still rewritten live | Small, but it does not meet AC 1 and AC 2 | Rejected |
| B. A per-session `CLAUDE_CONFIG_DIR` | Yes | Large. Transcripts and `--resume` live in the config dir (chat turns resume across sessions, and `readNativeSubagentUsage` reads them). Credentials are copied and written back per config dir (`linkCredentials`, `harvestAgentCredentials`). Skills, `CLAUDE.md`, the `Edit(configDir/**)` denies and the boxes' `keepSession` copying would all have to follow. GWP-40 rejected it for the same reasons (its option D) | Rejected |
| **C. The whole per-session policy as a per-session `--settings` file in `<configDir>/session-settings/<key>/`, together with the hook inputs (F3). The shared `settings.json` is reduced to a constant agent-wide object** | **Yes** | Medium. One new small module. Two start paths change, plus the hook-file paths, the runner sweep and the tests. No policy builder changes, so the rules stay exactly as they are | **Recommended** |

Why option C puts the file in the config dir and not in the session env dir that GWP-40 used:

- **Protection:** see F5. The session's shell may read its env dir (allowRead), so the whole policy, hooks included, would be
  readable there. The config dir is hidden.
- **Ownership:** the adapter owns the file and can remove it itself. It does not depend on the caller revoking a credential.
  Sessions without a valid `AOM_SHIFT_ENV_FILE` (a failed env write, unit tests) get one too.

## Recommendation and design

### D1. New module `apps/runner/src/adapters/claude-session-settings.ts`

```ts
/** `<configDir>/session-settings/<key>/`: one per Claude Code session. Hidden from the shell and denied to Edit (configDir rules). */
export const SESSION_SETTINGS_DIR = 'session-settings';
/** What every session of an agent shares. No lists: Claude Code merges lists across scopes into every session. */
export const AGENT_WIDE_CLAUDE_SETTINGS = { includeCoAuthoredBy: false, attribution: { commit: '', pr: '' } } as const;

export interface OwnSessionDir {
  dir: string;                 // <configDir>/session-settings/<safe id>.<8 hex>
  settingsFile: string;        // <dir>/settings.json
  remove(): void;              // idempotent, never throws; drops the live entry first, then rm -rf
}
const live = new Set<string>();                       // absolute dirs, this process only
export const isLiveSessionSettings = (dir: string) => live.has(resolve(dir));
export function openOwnSessionDir(configDir: string, sessionId: string): OwnSessionDir; // mkdir 0700 (root and dir), live.add
export function writeOwnSettings(own: OwnSessionDir, settings: ClaudeSettings): string; // atomic tmp+rename, 0600; returns settingsFile
export function writeAgentWideSettings(configDir: string): void; // atomic; only when the content differs
export function sweepSessionSettings(agentsRoot: string, isLive = isLiveSessionSettings): number;
```

- **Key:** `${safeSegment(sessionId)}.${randomBytes(4).toString('hex')}`, with the same `safeSegment` as `shift-credential.ts`.
  Export that helper or copy it. The random part keeps two starts with the same id (two turns of one chat id) apart.
- **`writeAgentWideSettings`:**
  - Read the file. When it is not byte-equal to `JSON.stringify(AGENT_WIDE_CLAUDE_SETTINGS, null, 2) + '\n'`, write a temp file
    with a unique name (`.settings.json.<pid>.<hex>.tmp`) and rename it over the shared file.
  - Equal content means no write, so no reload event in running sessions.
  - Atomic rename means no session ever reads a half-written file. Today's `writeFile` can produce one.
- **`sweepSessionSettings(paths.agents)`:**
  - For each `<agents>/<id>/<cfg>` where `<cfg>` matches `^claude(-acct-[A-Za-z0-9_-]+)?$`, remove each entry of
    `<cfg>/session-settings/` that is not live.
  - Never follow symlinks (`lstat`).
  - Errors are counted and skipped, as in `sweepSessionEnvFiles`.

### D2. `startShiftSession` (`claude-code.ts:2276`)

1. After `mkdir(dir)`, call `const own = openOwnSessionDir(dir, input.shiftId)`. Put everything from here to `spawnSession` in a
   `try { … } catch (e) { own.remove(); throw e; }`.
2. Build `settings` exactly as today, with one difference: `this.policy(...)` keeps `sessionEnvDir`. That is already what
   `policy()` returns; today `scopeSessionEnv` strips it.
3. `prepareSkills(dir, own.dir, …)` and `prepareSubagents(dir, own.dir, …)` write `skill-guard.json`, `subagent-guard.json`,
   `subagent-live/` and `agents.json` into **`own.dir`**. Pass the second dir; skills themselves stay in
   `skillsDirOf(dir)` (native loading).
   - `AOM_SUBAGENT_GUARD` and the hook commands name the new paths.
   - Remove the `rmSync(liveDir)` of the shared dir; the per-session dir starts empty.
   - Hooks keep `cd <configDir>` (`hookPrefix`): only the file paths move.
4. `addInstallRedirect(settings)` as today.
5. Call `writeAgentWideSettings(dir)` and `writeOwnSettings(own, settings)`. **Delete** the `writeFile(join(dir,'settings.json'), …)`
   line and the `scopeSessionEnv` call.
6. `buildClaudeCommand(…, { launchSettings: own.settingsFile, agentsFile: join(own.dir, AGENTS_FILE) })`.
   - In `buildClaudeCommand` and `buildClaudeChatCommand`, add `opts.agentsFile?`. When it is set, `--agents` uses it; otherwise
     it uses `join(configDir, AGENTS_FILE)` as today, so the box paths and pure tests are unchanged.
7. Call `own.remove()` in the `onExit` `finally`, next to `dropPlaceholders()`.

### D3. `startChatSession` (`:2449`)

Same as D2:

- `openOwnSessionDir(dir, input.chatId)`, with a try/catch that removes it.
- Keep `sessionEnvDir` in the policy.
- `prepareSkills` / `prepareSubagents` write into `own.dir`.
- `writeAgentWideSettings(dir)` and `writeOwnSettings(own, chatSettings)`; delete the shared write and `scopeSessionEnv`.
- Pass `launchSettings` and `agentsFile`.
- The `onExit` is currently added only when `bk || releaseRepo || guard`. It must now **always** be added, and call
  `own.remove()` in its `finally`.
- Review runs (`reviewRun`) take the same path: they have no skills or subagents, but still get their own settings file.

### D4. Fail closed

If `openOwnSessionDir` or `writeOwnSettings` throws, the start fails: the catch removes the dir and the error is rethrown as
`could not write the session's own Claude settings: <code>`. There is **no** fallback to the shared file. GWP-40's fallback
"keep the env dir in the shared file" (`scopeSessionEnv` catch) is removed together with its test case.

### D5. Remove GWP-40's separate copy (requirement 5)

- Delete `scopeSessionEnv` (`claude-code.ts:838`) and `sessionScopedSettings` (`claude-policy.ts:1618`), and their import at
  `:147`.
- The session env dir now reaches the sandbox only through `ctx.sessionEnvDir` in the full per-session policy. That is the same
  `allowRead` entry that `sandboxBlock` (`:615`) and `scanSandboxBlock` (`:898`) already produce.
- Update the doc comment at `claude-policy.ts:45-50`. It should say: the session's dir is in that session's own `--settings`
  file (D1), which holds its whole policy; the shared `settings.json` holds only `AGENT_WIDE_CLAUDE_SETTINGS`.
- The legacy `<sessionEnvDir>/settings.json` is no longer written. The session-env sweep still removes any left over.

### D6. Box sessions (`startBoxedSession`, `startMacBoxedSession`)

These are already per session: their config dir and launch dir are per request. Keep `writeLaunchSettings`. Make two changes:

- **Reuse:** `writeLaunchSettings` and `writeOwnSettings` share one atomic 0600 writer. Let `writeLaunchSettings` call the new
  helper.
- **Cleanup at end (requirement 4):** in each box's `onExit`, remove `launchDir` and `<box configDir>/settings.json`. Keep the
  rest of the box config dir: the transcript is kept for `keepSession` / `--resume`, and `resetBoxConfigDir` rewrites the
  settings at the next start anyway.

The boxes never touch `agents/<id>/claude/settings.json`; a test asserts it (AC 2).

### D7. Crash recovery, `runner.ts`

Next to `sweepSessionEnv(when)` at start (`:1922`) and stop (`:2008`), call
`sweepSessionSettings(this.paths.agents)` with the same log lines:

- log `session settings sweep (<when>): removed N leftover session settings dir(s)` at info;
- log a warning on failure.

At start nothing is live (new process), so every entry is an orphan of a crashed runner. At stop, live sessions (whose cleanup
outlived the grace period) are skipped by `isLiveSessionSettings`.

### D8. Docs (small, same commit as the code)

- `docs/ARCHITECTURE.md` §12.2:
  - the Settings bullet: per-session file `<configDir>/session-settings/<key>/settings.json`, passed as `--settings`; the shared
    `settings.json` holds only the agent-wide constant;
  - the argv block: add `--settings <configDir>/session-settings/<key>/settings.json` after `--setting-sources user`.
- `docs/RUNNER.md`, "Claude Code sandbox and permissions": add the same sentence if it describes where `settings.json` is
  written.

### Data model / API summary

- **New:** `claude-session-settings.ts` (D1); `opts.agentsFile` on both command builders.
- **Changed signatures (private):** `prepareSkills(dir, ownDir, input, settings)`, `prepareSubagents(dir, ownDir, input, settings)`.
- **Removed:** `scopeSessionEnv`, `sessionScopedSettings`.
- No change to any policy builder, `ClaudePolicyContext`, `read-only-dirs.ts`, `chat.ts`, the supervisor, the server or the web app.

## Constraints check

- **No rule is wider.**
  - The builders and their inputs are unchanged. Today's effective policy is `shared ∪ flag({allowRead:[envDir]})`. The new one is
    `full policy (envDir inside allowRead) ∪ AGENT_WIDE` (no lists).
  - So the two are list-for-list the same set, and the scalars are equal.
  - AC 7's test enforces this.
- **GWP-40 kept.** The env dir is readable only by its own session: it is only in that session's flag file. No session's file
  ever names another session's dir.
- **File protection:** hidden from the shell, not writable by it, `Edit(<configDir>/**)` for every profile, mode 0600 and dir
  0700, other agents denied (F5). DevOps keeps its guard: it cannot edit the file through the tools.
- **Crash recovery kept and extended (D7).** The session-env sweep is unchanged.

## Acceptance criteria → design → test

All tests are unit tests under `apps/runner/test`, using the fake-`claude` pattern of `session-env-scoped-settings.test.ts`: a
shell script that dumps its argv, `ensureSandbox`, `runnerPaths(tmp)`.

| Acceptance criterion | Design | Test (new file `claude-session-settings.test.ts` unless named) |
|---|---|---|
| 1. Two sessions, different worktrees, each keeps its read dirs and worktree rules | D2, D3, D5 | Start a chat (worktree W1, readDirs R1) and **keep it running**: the fake claude waits until a release file appears. Read A's `--settings` file. Start a shift of the same agent (worktree W2, readDirs R2) and let it finish. Assert A's file is byte-identical. Assert it contains W1/R1 and no W2/R2, and the reverse for B. Repeat for shift + shift |
| 2. No start path writes per-session values into the shared file | D1, D2, D3, D6 | After the starts above, the shared file deep-equals `AGENT_WIDE_CLAUDE_SETTINGS` (no `permissions`, `sandbox` or `hooks`, and neither W1 nor W2 in its text). Pre-seed a stale full-policy shared file and assert it is replaced. For a box session (`devops-box-runner-built.test.ts` style), assert the agent's shared file is not created or changed |
| 3. Each command line points at its own file; two sessions get different paths | D2, D3 | `--settings` paths of A and B differ, both lie under `<configDir>/session-settings/`, and so do the `--agents` paths when subagents are granted |
| 4. Deleted on normal end, start failure, stop | D2, D3 (try/catch, onExit), D6 | (a) Normal exit: the dir is gone after `events()` drains. (b) Start failure: make `linkCredentials` or `shielded` throw (stub), or point the fake bin at a missing file. The dir is gone and the error propagates. (c) `stop()` on a waiting session: the dir is gone. Extend `start-failure.test.ts` with (b) |
| 5. Crash recovery removes dead sessions' dirs and keeps live ones | D1, D7 | Create `session-settings/x.deadbeef` under `claude` and `claude-acct-k` of two agents, plus one live dir from `openOwnSessionDir`. `sweepSessionSettings` removes the three orphans and keeps the live one. A runner start test (where runner start tests exist) logs the sweep |
| 6. GWP-40 and sandbox tests still pass in intent | D5 | Rewrite `session-env-scoped-settings.test.ts`: the env dir is in the session's own `--settings` file's `allowRead`; it is not in the shared file; a second chat's start leaves the first file unchanged; the "flag file cannot be written" case now expects a start failure (D4). `session-env-policy.test.ts` (pure builders) is unchanged. `sandbox-state`, `claude-args`, `chat`, `session-turn` should pass unchanged. Tests that read `<configDir>/settings.json` to inspect the policy (list in "Builder notes") read the `--settings` file named in argv instead: add one helper `ownSettingsOf(args)` in `test/helpers.ts` |
| 7. No rule wider than today | Constraints check | **Golden snapshots taken before the change.** Before touching the adapter, add a test-only script or test (`session-policy-golden.test.ts`) that runs today's adapter for shift (builder, reviewer, tester), CEO wake, chat, CEO chat, mention work, DevOps shift, DevOps chat, DevOps box chat and review run, with fixed inputs. For each it records `merge(shared, flag)`: arrays as sorted sets, scalars as they are, temp paths replaced with placeholders. Commit the snapshots as fixtures. After the change, the same test asserts the per-session file deep-equals the snapshot, using the same normalisation and lists compared as sets. Hook paths that moved (skill and subagent guard) are normalised to `<own>` / `<configDir>` placeholders |

## Builder notes and traps

- **Order of the commits:** golden fixtures first (AC 7), on the unchanged code, then the change.
- **Never leave a list in the shared file.** If the empty constant breaks anything, the fix belongs in the per-session file.
- **`--agents` path:** Claude Code reads the file at launch. It must exist before the spawn and stay until exit; it lives in
  `own.dir`, so that holds.
- **The subagent deadline hook** tests `[ -d <liveDir> ] || exit 2`. `own.dir/subagent-live` must be created with 0700 before
  the spawn, as today.
- **`hookPrefix(dir, env)`** keeps `cd <configDir>`. Do not `cd` into `own.dir`: it is removed at exit while late hooks may
  still run.
- **Do not widen the onExit order:** `own.remove()` goes in the `finally`, after `hooks.onExit` (credential harvest).
- **Tests that read the shared file to inspect the policy** and must switch to the argv `--settings` file:
  - adapter-driven tests: `claude-ipc-url`, `claude-review-chat`, `claude-skills`, `claude-subagents`, `gate-fixes-adapter`,
    `sandbox-stubs-guard`, `session-turn`, `session-env-scoped-settings`;
  - `devops-box-runner-built` reads a box config dir: unchanged.

  The real-sandbox tests (`claude-sandbox-real`, `aom-sandbox-real`, `scan-sandbox-real`, `devops-box-real`,
  `gate-fixes-6-git-common-real`, `claude-backend-real`) write their own settings and start claude themselves, so they are
  unaffected. Testers may add a case to `aom-sandbox-real` that passes the full policy via `--settings` with an empty user file.
- **Unit tests only** in the build. Leave these for testers and manual UAT:
  - `claude-sandbox-real`, `aom-sandbox-real`, and the e2e `a-real-sandbox` spec;
  - the two-session UAT: a chat and a shift of one agent on different worktrees at the same time. Each can read only its own
    worktree and read dirs. After both end, `agents/<id>/claude/session-settings/` is empty and the shared `settings.json`
    equals the constant.

## Risks

- **Flag-scope coverage of every key:**
  - We now rely on `--settings` for `sandbox`, `hooks`, `permissions.blockReadsOutsideWorkingDirectories` and
    `additionalDirectories`. The docs say flag settings sit above user settings with no key exceptions that we use (the
    exceptions are managed/global-config keys).
  - The boxes already depend on a flag-only key. The real-sandbox UAT confirms it.
  - If a key turned out to be ignored from the flag scope, the fix is to move **that constant key** into
    `AGENT_WIDE_CLAUDE_SETTINGS`. It must be constant and not a list.
- **A runner upgraded while sessions run:** a restart kills child process groups, so no old-format session survives. The first
  new start rewrites the shared file.
- **Mid-change gap for other agent-wide files:** `CLAUDE.md` and `mcp.json` remain shared per agent (see follow-ups). They are
  read at launch, not hot-reloaded policy, so they are outside this card's requirement.

## Follow-ups (backlog suggestions, outside this card)

1. `CLAUDE.md` (`writeInstructions`), `mcp.json` and `skills/` are still shared per agent and rewritten at every start. A
   concurrent chat can replace a shift's instructions file before Claude Code reads it, or between a resume and its next read.
   Move them per session too, or prove they are read once at launch.
2. The Gemini adapter (`gemini.ts:787`) writes the agent's shared `settings.json` at every start, which is the same pattern.
   Check the Codex and OpenCode adapters the same way.

Status (GWP-77, checked against Claude Code 2.1.332): follow-ups 1 and 2 are done.

- Read-at-launch (option b) does not hold for Claude Code. `CLAUDE.md` is re-read from disk after compaction (the
  `InstructionsLoaded` load reason `compact`), and skill folders are watched and hot-reloaded. So the instructions now travel per
  process: `--append-system-prompt-file <own>/instructions.md` with `--system-prompt-snapshot off` (both flags exist in
  2.1.332's `claude --help`), and the shared `CLAUDE.md` is no longer written (a leftover is removed at each start). The text
  moved from the user-memory reminder into the appended system prompt; it is byte-identical.
- `mcp.json` is written into the session's own folder and passed with `--mcp-config` (option a).
- Gemini: the auth type and the instruction file names go into a per-session settings layer
  (`GEMINI_CLI_SYSTEM_DEFAULTS_PATH`), the instructions into `~/.gemini/GEMINI.aom-<key>.md`, the policy into the session's own
  folder. Codex: a per-session `CODEX_HOME` (`codex/aom-sessions/<key>`) with relative links to `auth.json`, `sessions` and
  `archived_sessions`. opencode: the session's own `AGENTS.md`, named first in the inline config's `instructions`.
- `sweepSessionDirs` (called as `sweepSessionSettings` at runner start and stop) removes dead per-session folders of all four
  adapters and dead `GEMINI.aom-<key>.md` files, never following a link.
- Skills: no CLI can be pointed at a skills folder of its own, so each adapter's skills folder stays shared but holds the
  union of the live sessions' grants (`capabilities/live-skills.ts`, `leaseSkills`). Each session records what it holds in
  `<own dir>/skills.json`; a start never rewrites or removes a skill a live session holds, refuses a same-named skill with
  other content to the new session (with a warning), and removes everything no live session holds. A session's skills are
  released when it ends (after its own dir is removed); a crashed session's are removed at the next start.

## Sources

- Claude Code settings: precedence, "Lists merge instead of overriding", "When edits take effect" (hot reload of
  user/project/local/managed). https://code.claude.com/docs/en/settings
- Prior design: `docs/investigations/GWP-40-a27-the-ceo-chat-keeps-its-session-token-for-the-w.md` (D1, F4, option D rejected).
