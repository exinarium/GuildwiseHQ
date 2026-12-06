# GWP-77. Per-session agent configuration for every adapter (instructions, MCP, skills; Gemini, Codex, OpenCode)

## The question

GWP-49 made Claude Code's `settings.json` per session. When a second session of one agent starts (a chat during a shift, two
chat turns, a delegate), it still rewrites files in the agent's shared folders that the first session reads:

- Claude Code: `CLAUDE.md`, `mcp.json` and `skills/`;
- Gemini: `GEMINI.md`, `settings.json`, the policy file and `skills/`;
- Codex: `AGENTS.md`, `rules/aom.rules` and the skills;
- OpenCode: `AGENTS.md` and the skills.

This report lists every such write, decides per file how each session gets its own copy (or shows that one is not needed),
and designs the change, the cleanup and the tests.

Checked against: Claude Code 2.1.332 (installed on this workstation, `claude --help`), Gemini CLI 0.65.0, Codex 0.163.0 and
opencode 1.19.4 (the `*_VERIFIED_VERSION` constants; those three CLIs are not installed here, so their facts come from the
adapters' own doc comments, docs/RUNNER.md and the vendors' docs).

## Findings

### F1. Where each write happens today

| Adapter | File (shared per agent and account) | Written by | When |
|---|---|---|---|
| Claude Code | `<configDir>/CLAUDE.md` | `writeInstructions` (`claude-code.ts:1550`), called by the **caller** before `start`/`startChat`: `supervisor.ts:2245`, `chat.ts:1166`, `chat.ts:1401`, `delegate.ts:416`, `review/run.ts:246` | every session |
| Claude Code | `<configDir>/mcp.json` (`--mcp-config`, `buildClaudeCommand:419`, `buildClaudeChatCommand:489`) | `writeMcpConfig` (`:2797`) from `startShiftSession:2349` and `startChatSession:2485` | every session |
| Claude Code | `<configDir>/skills/` (wiped, then rewritten) | `prepareSkills` → `materializeSkills(skillsDirOf(dir))` (`:1423`) | every session with `grantedSkills` |
| Claude Code | `agents.json`, `skill-guard.json`, `subagent-guard.json`, `subagent-live/`, settings | `prepareSkills` / `prepareSubagents` / `writeSessionSettings` | **already per session** (GWP-49, in `own.dir`) |
| Gemini | `<ghome>/.gemini/GEMINI.md` | `writeInstructions` (`gemini.ts:752`), from the callers above | every session |
| Gemini | `<ghome>/.gemini/settings.json` (user scope) | `prepareHome` (`:786`). Varies by `auth` (login or key) | every session |
| Gemini | `<ghome>/.gemini/aom-policy.toml` (`--admin-policy`) | `prepareHome` (`:790`). Varies by role, permissions and chat or shift | every session |
| Gemini | `<ghome>/.gemini/skills/` (wiped) | `prepareHome` (`:793`) | every session |
| Codex | `<codexHome>/AGENTS.md` (global instructions; `AGENTS.override.md` removed) | `writeInstructions` (`codex.ts:916`), from the callers above | every session |
| Codex | `<codexHome>/rules/aom.rules` (execpolicy). Varies by permissions, role and harness | `prepareHome` (`:1070`) | every session |
| Codex | `<sandbox.home>/.agents/skills/` (USER scope, wiped) | `prepareHome` (`:1073`) | every session |
| Codex | config, profile, MCP | none: everything is passed as `-c key=value` in argv (`buildCodexCommand:378-413`) | already per session |
| OpenCode | `<ohome>/config/opencode/AGENTS.md` | `writeInstructions` (`opencode.ts:387`), from the callers above | every session |
| OpenCode | `<ohome>/config/opencode/skills/` (wiped) | `run` (`:452`) | every session |
| OpenCode | config, permissions, providers, MCP | none: inline `OPENCODE_CONFIG_CONTENT` env (`:214`), no MCP | already per session |

Shared state that must **stay** shared (requirement 5, out of scope):

- Claude: `.credentials.json` and transcripts (`projects/`);
- Gemini: the login files and `tmp/` (chats, `--resume`);
- Codex: `auth.json` and `sessions/` (rollouts, `resume`);
- OpenCode: `data`, `state` and `cache`.

### F2. Instructions travel outside the start call

Every caller writes the instructions file with `adapter.writeInstructions(...)` and then awaits other work before it calls
`start` or `startChat`: it issues the credential, builds the env, and Gemini and Codex take login locks. Two sessions of one
agent can therefore interleave, as A writes, B writes, then A's CLI starts and reads B's instructions. This race exists even
for a CLI that reads the file only at launch, so "read once at launch" (option b) cannot fix it by itself. The text must
travel with the start input, and the adapter must write it into the session's own place.

- `ShiftStartInput.instructionsMarkdown` already exists (required; `supervisor.ts:2376`, `delegate.ts:437`).
- `ChatStartInput` has no such field. It only has `instructions?`, which is reserved for the direct-model runtime.

### F3. Claude Code: what is read when (2.1.332)

- **CLAUDE.md (user memory, `$CLAUDE_CONFIG_DIR/CLAUDE.md`).** The hooks reference lists the `InstructionsLoaded` load reasons
  `session_start, nested_traversal, path_glob_match, include, compact`. Memory files are therefore **re-read from disk after
  compaction**, and long shifts autocompact. A chat that starts during a shift would replace the shift's instructions at its
  next compaction. **Option (b) is disproved for CLAUDE.md.**
- **Ways to point a session at its own CLAUDE.md** without a per-session `CLAUDE_CONFIG_DIR` (GWP-49 rejected that, option B):
  - No environment variable or flag names the user memory path. The binary's `CLAUDE_*` names include
    `CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD` and `CLAUDE_CODE_DISABLE_CLAUDE_MDS`, but no path override.
  - `--add-dir <dir>` plus `CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD=1` would load the CLAUDE.md of **every** added dir,
    including reference repositories, which changes what the agent sees. It also opens the dir to the sandbox, which widens
    access. Rejected.
  - `--append-system-prompt-file <file>` (it exists, and the owner turn already uses it, `claude-code.ts:551`) delivers the
    same text per process. It is the only per-session channel. Its catch is `--system-prompt-snapshot`, which is `on` by
    default: a resumed conversation reuses the first launch's recorded system prompt, appended text included, "even when a
    later launch passes different text". Chat turns resume, and their instructions change per turn. So the command must also
    pass `--system-prompt-snapshot off`. Each launch then sends its own text, which is today's behaviour, because CLAUDE.md is
    read fresh at every launch.
- **mcp.json.** Passed by path (`--mcp-config`, `--strict-mcp-config`). Moving the path into `own.dir` is trivial, so option
  (b) is not needed.
- **skills/.** The skills docs say: "Claude Code watches skill directories for file changes … picks up the change within the
  current session". Skills are therefore hot-reloaded, and today's wipe-and-rewrite also deletes a running session's skill
  files. **Option (b) is disproved.**
  - No flag points at a skills folder. Skills in an `--add-dir`'s `.claude/skills` need the `project` setting source, and we
    pass `--setting-sources user` on purpose.
  - Plugin skills (`--plugin-dir`) are renamed `plugin:skill`, which changes what the agent sees.
  - A per-session skills folder is therefore impossible without a per-session config dir. See D3 for the design.
- **Subagents.** Already per session (GWP-49). `--agents <own>/agents.json` is read at launch, and the file stays until exit.
  No change.

### F4. Gemini (0.65)

- **Settings.** Gemini merges layers in this order, lowest first: system defaults (`GEMINI_CLI_SYSTEM_DEFAULTS_PATH`), user
  (`$GEMINI_CLI_HOME/.gemini/settings.json`), workspace, system (`GEMINI_CLI_SYSTEM_SETTINGS_PATH`, default
  `/etc/gemini-cli/settings.json`).
  - Of `geminiSettings`, only `security.auth.selectedType` varies per session. Everything else is constant per agent.
- **Global instructions.** These are `<ghome>/.gemini/<name>` for each name in `context.fileName` (today
  `['GEMINI.md', 'AGENTS.md']`). The same names are also looked up in the workspace hierarchy.
  - `context.fileName` is a list of **names**, so a per-session, uniquely named file in the global folder is picked up by the
    normal lookup, with no new flag.
- **Policy.** The policy file is passed by path (`--admin-policy`), so moving it is trivial.
- **Skills.** User-scope skills live in `<ghome>/.gemini/skills`. No flag points elsewhere, so they get the same treatment as
  Claude (D3).
- **Protection today.** `ghome` is in the harness sandbox's `writable` list (`launchSpec:923`), so the agent's shell can write
  today's shared settings, policy and GEMINI.md. The harness binds parents before children (`harness-sandbox.ts:177`), so a
  read-only bind inside `ghome` makes a per-session file **stricter** than today with no new path exposed.

### F5. Codex (0.163)

- **Global instructions.** These are fixed at `$CODEX_HOME/AGENTS.md` (or `AGENTS.override.md`), and the execpolicy is fixed
  at `$CODEX_HOME/rules/*.rules`. No `-c` key renames either:
  - `model_instructions_file` replaces the base prompt, which is a different thing;
  - `developer_instructions` in argv would be visible in `ps` and could exceed `MAX_ARG_STRLEN` (128 KiB) for long card
    instructions (`project_doc_max_bytes` was raised to 1 MiB for that reason).
- **What the shared home holds.** `$CODEX_HOME` only holds `auth.json` (the per-agent login copy, `prepareLogin` /
  `harvestLogin`), `sessions/` (rollouts read by `resume <id>`), `AGENTS.md`, `rules/` and the CLI's own small state.
  Config, profile and MCP are already argv. A **per-session `CODEX_HOME`** is therefore cheap: link `auth.json` and
  `sessions/` to the shared home, and write `AGENTS.md` and `rules/` fresh.
  - This is the per-session config root that GWP-49 rejected for Claude. Claude's config dir holds much more: transcripts,
    `.claude.json`, `linkCredentials` with per-config-dir harvest, and the box copies.
- **Skills.** They live in `$HOME/.agents/skills`, where HOME is the agent's home, which the shell can write. They get the D3
  treatment.

### F6. OpenCode (1.19.4)

- **Config.** It is already per session (inline env). The config key `instructions: [paths]` takes absolute file paths, and
  the adapter already uses it for the repository's `AGENTS.md`. A per-session instructions file can go in that list, with the
  shared global `AGENTS.md` removed.
- **Skills.** They live in `<ohome>/config/opencode/skills` and get the D3 treatment.
- **Protection today.** `ohome` is writable today (`:503`). A read-only bind of the own dir makes the per-session files
  stricter.

### F7. GWP-49 plumbing available

`claude-session-settings.ts` provides:

- `openOwnSessionDir(configDir, id)`, which creates `<configDir>/session-settings/<safe id>.<8 hex>` (0700) and registers it
  in the in-process `live` set;
- `remove()`;
- `isLiveSessionSettings`;
- `writeFileAtomic`;
- `sweepSessionSettings(agentsRoot)` for `claude(-acct-*)?` dirs, called from `Runner.sweepSessionEnv` at start and stop.

Claude's start paths already call `own.remove()` in `onExit` (normal end, `stop()`, spawn failure) and in the start `catch`.

## Options compared (per file)

| File | (a) per session | (b) read once at launch | Choice |
|---|---|---|---|
| Claude `CLAUDE.md` | `--append-system-prompt-file <own>/instructions.md` + `--system-prompt-snapshot off`; shared file removed | Disproved: re-read on compaction (F3); the caller race (F2) | **(a)** |
| Claude `mcp.json` | `--mcp-config <own>/mcp.json` | Not needed | **(a)** |
| Claude `skills/` | Impossible as a folder of its own (F3) | Disproved: hot reload | **D3: shared folder that holds the union of live sessions' skills, never changing or removing a live session's skill**, plus the per-session guard GWP-49 already has |
| Claude subagents | Already (a) | | unchanged |
| Gemini `settings.json` | Per-session file via `GEMINI_CLI_SYSTEM_DEFAULTS_PATH`; shared user file becomes a constant | | **(a)** |
| Gemini `GEMINI.md` | `<ghome>/.gemini/GEMINI.aom-<key>.md`, named in the per-session `context.fileName` | | **(a)** |
| Gemini policy | `--admin-policy <own>/aom-policy.toml` | | **(a)** |
| Gemini skills | | | **D3** |
| Codex `AGENTS.md`, `rules/` | Per-session `CODEX_HOME` with links to the shared login and rollouts | | **(a)** |
| Codex skills | | | **D3** |
| OpenCode `AGENTS.md` | `<own>/AGENTS.md` first in `instructions` | | **(a)** |
| OpenCode skills | | | **D3** |

Why not a per-session config dir for Claude as well? GWP-49 option B gives the reasons: transcripts and `--resume`,
`.claude.json` rewritten by rename, `linkCredentials` and the credential harvest, the `Edit(<configDir>/**)` rules, and the
box copies. A link-overlay would break when Claude Code rewrites `.credentials.json` by rename while refresh tokens rotate.

## Recommendation and design

### D1. Generic session dirs: extend `claude-session-settings.ts` (keep the file; GWP-49 pattern)

```ts
/** A session's own folder under `root` (0700), registered live until remove(). */
export function openSessionDir(root: string, sessionId: string): OwnSessionDir; // mkdir root 0700, <safe>.<8hex>
export const openOwnSessionDir = (configDir: string, id: string) =>
  openSessionDir(join(configDir, SESSION_SETTINGS_DIR), id);              // unchanged behaviour
export const isLiveSessionDir = (dir: string) => live.has(resolve(dir)); // isLiveSessionSettings stays as an alias
/** Folder name of the own dirs under the Gemini, Codex and opencode homes. */
export const AOM_SESSIONS_DIR = 'aom-sessions';
export function sweepSessionDirs(agentsRoot: string, isLive = isLiveSessionDir): number;
```

- `OwnSessionDir` gains `key` (the `<safe>.<8hex>` basename), so Gemini can name its instructions file after it.
- **`sweepSessionDirs`** replaces the body of `sweepSessionSettings`, which stays as a wrapper. For each `<agents>/<id>/<x>` it
  removes every non-live entry of:
  - `claude(-acct-*)?/session-settings/*` (as today);
  - `gemini(-acct-*)?/aom-sessions/*`;
  - `codex(-acct-*)?/aom-sessions/*`;
  - `opencode/aom-sessions/*`;
  - `gemini(-acct-*)?/.gemini/GEMINI.aom-<key>.md` whose `gemini…/aom-sessions/<key>` is not live.
- The sweep uses `lstat` and never follows a link. This matters because the Codex own home contains links into the shared
  home (D6): removing it must `rm` the links, never their targets. `rmSync(dir, {recursive})` does not follow links inside a
  dir. The test must assert it.
- `runner.ts` keeps the one call at start and stop, now to `sweepSessionDirs`, with the same log line.

### D2. Instructions travel with the start input

- `types.ts`: add `instructionsMarkdown?: string` to `ChatStartInput` ("the rendered instructions for a `cli` runtime; the
  adapter writes them into the session's own place"). Shifts already have it.
- **Callers.** Every caller that calls `writeInstructions` today also passes the same text in the start input:
  - `chat.ts:1166` (session turn) and `chat.ts:1401` (chat) → `startChat({ …, instructionsMarkdown })`;
  - `review/run.ts:246` → `startChat({ …, instructionsMarkdown: renderReviewerInstructions() })`;
  - `delegate.ts`: its `startChat` branch, where the delegate does not work in a worktree. `start` already passes it.
- **`writeInstructions`** in the four CLI adapters becomes a no-op, with a doc comment: "instructions travel with the start
  input (GWP-77); nothing shared is written". The callers may keep calling it: mock and direct-model still use their own
  implementations. The interface stays.
- **Legacy file removal.** Each start removes the legacy shared file **before** the CLI runs: Claude `<configDir>/CLAUDE.md`,
  Gemini `<ghome>/.gemini/GEMINI.md`, Codex `<codexHome>/AGENTS.md` and `AGENTS.override.md`, OpenCode
  `<ohome>/config/opencode/AGENTS.md`. A leftover would be loaded **in addition**, and would carry another session's text.
- **No instructions passed** (tests, an unknown caller): the session gets no instructions file. Never fall back to the shared
  location.

### D3. Skills: a shared folder holding the union of live sessions' skills (new helper, because GWP-49's own-dir pattern cannot work, F3/F4/F5)

New module `apps/runner/src/capabilities/live-skills.ts`:

```ts
export interface SkillLease { granted: string[]; release(): void }
/**
 * Puts this session's granted skills into the runtime's shared skills folder without changing or removing any skill that
 * another live session of the same folder holds. Synchronous end to end, so two starts in this process never interleave.
 */
export function leaseSkills(o: {
  destRoot: string;            // e.g. <configDir>/skills, <ghome>/.gemini/skills, <home>/.agents/skills, <conf>/skills
  trustedRoot: string;         // as materializeSkills
  sessionsRoot: string;        // where the own dirs of this folder's sessions live (holders' manifests)
  ownDir: string;              // this session's own dir: writes <ownDir>/skills.json
  skills: readonly GrantedSkill[];
  isLive?: (dir: string) => boolean;
  warn?: (m: string) => void;
}): SkillLease;
```

1. **Holders.** For every entry of `sessionsRoot` that is live and is not `ownDir`, read `<entry>/skills.json`
   (`[{name, hash}]`). The hash is the sha256 of the sorted `path\0text` pairs of the skill's files.
2. **Each granted skill** (same SAFE_NAME rule as `materializeSkills`, which this module reuses):
   - held by a live session with the **same** hash: keep it, and do not rewrite it;
   - held with a **different** hash: do **not** grant it to this session. Warn: "skill X is in use by another session of
     this agent with different content: not available to this session". It is left out of `granted`;
   - otherwise: remove any stale `destRoot/<name>`, materialize into `destRoot/.<name>.<hex>.tmp` (with the same
     `assertNoSymlinkBelow` checks and `wx` writes), then `rename` it to `destRoot/<name>`.
3. **Stale entries.** Remove every `destRoot/<entry>` that no live holder and not this session holds: old shifts, crashed
   sessions, legacy content. The single-session result is then exactly today's: the folder holds exactly this session's
   grant.
4. **Manifest.** Write `<ownDir>/skills.json` atomically (`writeFileAtomic`).
5. **`release()`.** It is called in `onExit` **after** `own.remove()`, which drops the live entry and the manifest. It runs
   step 3 again (removes what no live session holds). It is idempotent and never throws.

How the adapters use it:

- **Claude** `prepareSkills(dir, own.dir, …)` replaces `materializeSkills(skillsDirOf(dir), …)` with
  `leaseSkills({ destRoot: skillsDirOf(dir), trustedRoot: dir, sessionsRoot: join(dir, SESSION_SETTINGS_DIR), ownDir: own.dir, … })`.
  The skill-guard allow-list (`own.dir/skill-guard.json`) and the deny rules use `lease.granted`. The guard is what keeps
  another session's skill unusable even when it is listed.
- **Gemini, Codex, OpenCode.** They call it with their own `sessionsRoot` (`<home>/aom-sessions`).
- **Never granted.** `grantedSkills === undefined` (Claude: leave the folder alone) keeps today's meaning. `isDevops` keeps
  today's early return.

What an overlapping session may notice: Claude Code and Gemini may list another live session's skill names. Calling one is
refused by that session's own guard (Claude) or is not in its grant. A single, non-overlapping session sees exactly what it
sees today.

### D4. Claude Code changes (`claude-code.ts`)

- **`startShiftSession` and `startChatSession`:**
  - Write `instructions.md` (0600, `writeFileAtomic`) into `own.dir` from `input.instructionsMarkdown`. In the chat path,
    `chatInput.instructionsMarkdown`. For review runs, the reviewer instructions passed by `review/run.ts`.
  - Remove the legacy shared `CLAUDE.md` (D2).
  - `writeMcpConfig(dir, own.dir, …)` writes `join(own.dir, 'mcp.json')`. Add a second dir parameter, or return the path. The
    `base` intake file is unchanged.
  - **Move `openSessionSettings` before `writeMcpConfig`** in `startChatSession`. Today the MCP file is written before the own
    dir exists (`:2485` vs `:2538`). Put the MCP write inside the existing `try`.
- **`buildClaudeCommand` / `buildClaudeChatCommand`:**
  - `opts` gains `mcpFile?: string` and `instructionsFile?: string`.
  - `--mcp-config` uses `opts.mcpFile ?? join(configDir, 'mcp.json')`, so the box paths and pure tests are unchanged.
  - When `instructionsFile` is set, append `--append-system-prompt-file <file> --system-prompt-snapshot off` right after the
    `--settings` pair.
- **Box sessions** (`startBoxedSession`, `startMacBoxedSession`) and **owner turns**: unchanged. They already have per-request
  config dirs and write the instructions there.
- **Protection.** `own.dir` is under `configDir`, so the per-session `mcp.json` and `instructions.md` inherit exactly the
  shared files' rules (F5 of GWP-49):
  - hidden from the shell (runner-root `denyRead`);
  - not in `allowWrite`;
  - `Edit(<configDir>/**)` for every profile;
  - 0600 and 0700.

  Nothing is added to any allow-list.

### D5. Gemini changes (`gemini.ts`)

- **`run()`.** Call `openSessionDir(join(ghome, AOM_SESSIONS_DIR), sessionId)` first: `shiftId` for a shift, `chatId` for a
  chat (add a `sessionId` to `run`'s opts). Wrap everything up to `spawnSession` in `try { … } catch { own.remove(); lease?.release(); throw }`.
- **`prepareHome(sandbox, sel, …, own)`:**
  - **User `settings.json`.** Rewrite it to an agent-wide constant: `geminiSettings` **without** `security.auth` and
    **without** `context`. Write atomically, and only when the content differs, like `writeAgentWideSettings`.
  - **Per-session defaults file `<own>/settings.json`:**
    `{ security: { auth: { selectedType } }, context: { fileName: [`GEMINI.aom-${own.key}.md`, 'GEMINI.md', 'AGENTS.md'] } }`.
    It is passed as env `GEMINI_CLI_SYSTEM_DEFAULTS_PATH`, which is the lowest layer.
    - The relative order against workspace and host system settings is then the same as today: no repository setting gets
      new power, and the host's `/etc/gemini-cli/settings.json` still wins as today.
    - The builder verifies the variable against the 0.65 docs or source. If it is not honoured, use
      `GEMINI_CLI_SYSTEM_SETTINGS_PATH` with the host system file deep-merged **on top** of ours, so that host values win as
      they do today, and with `context.fileName` taken as the union of both lists.
  - **Instructions.** Write `<ghome>/.gemini/GEMINI.aom-<key>.md`. Keeping `'GEMINI.md'` in the list means a repository's
    `GEMINI.md` is still read, as today. The global `GEMINI.md` never exists any more (D2).
  - **Policy.** Write `<own>/aom-policy.toml` and pass it with `--admin-policy`.
  - **Skills.** Call `leaseSkills({ destRoot: <ghome>/.gemini/skills, trustedRoot: ghome, sessionsRoot: <ghome>/aom-sessions, ownDir: own.dir })`.
- **`launchSpec`.** Add `own.dir` and the `GEMINI.aom-<key>.md` file to `readonly`. They are children of the writable `ghome`,
  bound after it, so they become read-only for the CLI and its shell. Add `GEMINI_CLI_SYSTEM_DEFAULTS_PATH` to `unsetForShell`.
- **`onExit` `finally`.** After `harness.cleanup()`: `own.remove()`, remove `GEMINI.aom-<key>.md`, then `lease.release()`.

### D6. Codex changes (`codex.ts`)

- **`start` / `startChat`.** Open `own = openSessionDir(join(codexHome, AOM_SESSIONS_DIR), id)`. The session's `CODEX_HOME` is
  **`own.dir`**.
- **`prepareSessionHome(codexHome, own)`:**
  - Create `<codexHome>/sessions` if it is missing. Make relative links `own/sessions -> ../../sessions` and
    `own/archived_sessions -> ../../archived_sessions` (create that target too). This keeps `resume <id>` across sessions.
  - Login mode: `own/auth.json -> ../../auth.json`. This is a link, not a copy, so no secret is copied (constraint).
    `prepareLogin` keeps writing the shared `codexHome/auth.json` exactly as today.
  - Write `own/AGENTS.md` from the input, and `own/rules/aom.rules` (`codexRules`).
  - Remove the legacy `codexHome/AGENTS.md`, `AGENTS.override.md` and `rules/aom.rules`.
- **`harvestLogin`** reads `own/auth.json`.
  - If Codex rewrote it **by rename**, it is now a regular file and newer: hand it back to the owner (existing checks) **and**
    to the shared `codexHome/auth.json` under the same lock. Otherwise the per-agent copy keeps a used refresh token.
  - If it is still a link: today's code path, applied to the target.
  - Add `own/auth.json` to `hiddenFromShell` next to `authFile`.
- **Sandbox.**
  - Linux harness: `codexHome` stays `writable`, which covers `own` (no new path). Add `own/AGENTS.md` and `own/rules` to
    `readonly`, which is stricter than today.
  - macOS permission profile: give the same paths read-only entries if the profile supports a narrower subpath. Otherwise
    they stay as writable as today's shared files. Say which in the PR.
- **`onExit` `finally`.** `own.remove()` (removes the links, never their targets), then `lease.release()`.
- **Skills.** Call `leaseSkills({ destRoot: codexSkillsDirOf(sandbox), trustedRoot: sandbox.home, sessionsRoot: <codexHome>/aom-sessions, ownDir: own.dir })`.
- **Check in the tester or UAT stage** (real CLI): `codex exec resume <id>` from a **new** own home finds the rollout through
  the linked `sessions/`. If it does not (for example a state index in `CODEX_HOME`), also link that index file. Report the
  file names in the PR.

### D7. OpenCode changes (`opencode.ts`)

- **`run()`.** Open `own = openSessionDir(join(ohome, AOM_SESSIONS_DIR), id)`. Write `own/AGENTS.md` from the input.
- **`configContent.instructions`** becomes `[own/AGENTS.md, …(repoAgents exists ? [repoAgents] : [])]`, keeping today's order
  (global first). Remove the legacy `<confDir>/AGENTS.md`.
- **Skills.** Call `leaseSkills({ destRoot: <confDir>/skills, trustedRoot: ohome, sessionsRoot: <ohome>/aom-sessions, ownDir: own.dir })`.
  Keep `rmSync(<confDir>/skill)`.
- **Sandbox.** Add `own.dir` to `readonly`.
- **Cleanup.** `onExit` `finally` and the start `catch` call `own.remove()` and `lease.release()`.

### D8. Docs

- **`docs/investigations/GWP-49-…md`, Follow-ups.** Mark 1 and 2 as done by GWP-77, and record F3:
  - CLAUDE.md is re-read after compaction (`InstructionsLoaded` reason `compact`) and skills are hot-reloaded, both checked
    against Claude Code 2.1.332;
  - so per-session delivery is used (`--append-system-prompt-file`, own `mcp.json`, the skills union).
- **`docs/ARCHITECTURE.md` §12.2 argv block.** Change the `--mcp-config` path, and add `--append-system-prompt-file <own>/instructions.md --system-prompt-snapshot off`.
- **`docs/RUNNER.md`.** In the Gemini, Codex and opencode sections, say where each per-session file now lives.

### Data model / API summary

- **New:** `capabilities/live-skills.ts`; `openSessionDir`, `isLiveSessionDir`, `sweepSessionDirs`, `AOM_SESSIONS_DIR` and
  `OwnSessionDir.key`; `ChatStartInput.instructionsMarkdown`; `opts.mcpFile` and `opts.instructionsFile` on both Claude
  command builders.
- **Changed:** the four adapters' `writeInstructions` become no-ops; `prepareSkills` uses the lease; `writeMcpConfig` writes
  into the own dir.
- **Unchanged:** policy builders, `ClaudePolicyContext`, box sessions, owner turns, server and web.

## Risks

1. **CLAUDE.md moves from user memory to an appended system prompt.** The text is the same, but the wrapper changes:
   - Claude Code's "Contents of …/CLAUDE.md … OVERRIDE" reminder becomes system-prompt text;
   - the `--system-prompt-snapshot off` flag also means a resumed chat re-renders the base system prompt (today's behaviour
     before snapshots existed).

   This is the only per-session channel that 2.1.332 offers (F3). I asked the owner about it (non-blocking). If the owner
   refuses, the fallback is keeping the shared file, which leaves the compaction collision open.
2. **The Gemini defaults-path variable.** Verify it on 0.65. The fallback is in D5.
3. **Codex `resume` with a fresh `CODEX_HOME`.** Verify it in UAT. The fallback is in D6.
4. **Skill name conflicts** between concurrent sessions with different content: that session is refused the skill, with a
   warning. This is rare, because grants are per agent.
5. **The `--system-prompt-snapshot` flag on older Claude Code.** Check the adapter's minimum version gate. If it is below the
   version that introduced the flag, pass the flag only when `capabilities()` reports a version that has it, or raise the
   minimum.
   Finding (GWP-125): Claude Code's CHANGELOG adds the flag in 2.1.267, while the CLI reference says 2.1.257. Both are above
   the 2.1 floor that applies with the sandbox off, and the changelog's version is above the 2.1.257 sandbox minimum. The
   adapter now passes `--system-prompt-snapshot off` only when `capabilities()` detected 2.1.267 or later. Older or unknown
   versions keep `--append-system-prompt-file` without the snapshot flag. See
   `GWP-125-claude-code-adapter-version-gate-system-prompt-sna.md`.

## Acceptance criteria → design → test

All are unit tests under `apps/runner/test`.

- **Claude:** use the fake-claude pattern of `claude-session-settings.test.ts`. The fake dumps argv and **waits for a release
  file**, so session A keeps running.
- **Gemini, Codex, OpenCode:** inject `host.launch` (as `gemini-adapter.test.ts` does) so nothing really runs. Keep the session
  open with a fake process that waits.

| Acceptance criterion | Design | Test |
|---|---|---|
| Claude: two overlapping sessions (shift, then chat) with different instructions, MCP servers and skills; the first keeps its own until it ends; the second can end first | D2, D3, D4 | New `claude-session-config.test.ts`. Start shift A (instructions IA, MCP grant MA, skill SA) and keep it waiting. Read A's `--append-system-prompt-file`, `--mcp-config` and `--settings` paths and hash their content plus `skills/<SA>`. Start chat B (IB, MB, SB) and let it **finish**. A's three files are byte-identical and `skills/SA` is unchanged. B's paths differ from A's. No `CLAUDE.md` exists in `configDir`. B's own dir is gone; A's is still there. Then end A: its dir is gone and `skills/` holds nothing. A second case: same name SA with different content in B → B's guard lacks SA, there is a warning, and A's copy is untouched |
| Claude: proof for option (b) files | none is kept under (b) | Assert that no shared `CLAUDE.md` or `mcp.json` is written during a session; D8 records why (b) was not usable |
| Gemini overlap | D5 | `gemini-adapter.test.ts`, new case. Two runs of one agent with different `auth` (login, key), roles (shift, chat) and skills. Capture launch A's env and args: `GEMINI_CLI_SYSTEM_DEFAULTS_PATH`, `--admin-policy`, the `GEMINI.aom-<key>.md` name. After B starts and ends, A's files are byte-identical, the shared `settings.json` equals the constant, and no `GEMINI.md` exists |
| Codex overlap | D6 | `codex-adapter.test.ts`. The `CODEX_HOME` env of A and B differ, both lie under `codex/aom-sessions/`, A's `AGENTS.md` and `rules/aom.rules` are unchanged after B, and `auth.json` and `sessions` are **links** to the shared home (lstat). Config and MCP are argv: assert that A's argv is unchanged and that no `config.toml` was written |
| OpenCode overlap | D7 | `opencode-adapter.test.ts`. `OPENCODE_CONFIG_CONTENT.instructions[0]` differs between A and B and each file keeps its text; no shared `AGENTS.md` exists. Config and MCP are inline env: assert that A's env is unchanged |
| Deleted at normal end, cancel and failure; the other session's files stay | D4-D7, `onExit` / catch | Per adapter: (a) normal exit, (b) `stop()` on a waiting session, (c) start failure (make the launch or `linkCredentials` throw). The own dir (and Gemini's instruction file) is gone, the overlapping live session's files are present, and the lease removed only the ended session's skills |
| Orphans removed at next start; live never removed | D1 | `claude-session-settings.test.ts`, extended. Create dead entries under `claude`, `claude-acct-k`, `gemini`, `codex`, `opencode` and a dead `GEMINI.aom-x.md`, plus one live dir per adapter from `openSessionDir`. `sweepSessionDirs` removes exactly the dead ones. For a Codex own dir with links, the link targets (`auth.json`, `sessions/`) survive |
| No wider permission; per-session files protected at least as strictly | D4-D7 | Claude: own `mcp.json` and `instructions.md` lie under `configDir` (so `Edit(<configDir>/**)` covers them), are not in `allowWrite`, and the GWP-49 golden-policy test is unchanged. Gemini, Codex, OpenCode: the launch spec's `writable` list is **equal** to today's, `readonly` contains the per-session paths, and `harnessMounts` puts their `ro-bind` after the writable parent. The existing sandbox tests pass unchanged |
| Existing suites pass | all | `gemini-adapter`, `codex-adapter`, `opencode-adapter`, `claude-*` (skills, subagents, args, review-chat, ipc-url), `claude-session-settings`, `session-env-scoped-settings`, `session-turn`, `chat`. Tests that read `<configDir>/CLAUDE.md` or `mcp.json`, or the Gemini, Codex or OpenCode shared `GEMINI.md`/`AGENTS.md`, switch to the path named in argv or env (one helper per adapter in `test/helpers.ts`) |

## Builder notes and traps

- **Order of work.** D1, then D2 (types and callers), then Claude (D4 + D3), then Gemini, Codex, OpenCode. Commit after each
  adapter.
- **Keep everything between opening the own dir and `spawnSession` inside the start `try`.** In Claude `startChatSession`,
  move the `writeMcpConfig` call into it.
- **`own.remove()` before `lease.release()`**, both in the `finally` after the credential harvest hooks. That is the same place
  GWP-49 put `own.remove()`.
- **Never remove link targets.** Sweep, `own.remove()` and the lease must never follow a link. `rmSync(..., {recursive})`
  removes links themselves. Test it.
- **A single, non-overlapping session must look as it does today:**
  - same instruction text;
  - same MCP servers;
  - same skill folder content;
  - for Gemini, the same effective settings (the constant user file plus the defaults file);
  - for OpenCode, the global file first in `instructions`.
- **Unit tests only.** Leave these for the tester and UAT:
  - the real-CLI checks: Claude compaction with an overlapping chat, Gemini 0.65 defaults path, Codex `resume` from a fresh
    home;
  - the UAT in the card's test plan (shift plus chat of one agent, crash and restart).

## Follow-ups (outside this card)

- Gemini's and OpenCode's whole private home is writable by the agent's shell. That covers the shared skills, Gemini's user
  `settings.json` and the CLI state. This card makes the per-session files read-only, but the rest stays as it is today.
  Worth a separate hardening card.

## Sources

- Claude Code memory ("How CLAUDE.md files load", "Load from additional directories"): https://code.claude.com/docs/en/memory
- Claude Code hooks (`InstructionsLoaded` matcher values include `compact`): https://code.claude.com/docs/en/hooks
- Claude Code skills (live change detection, `--add-dir` skills depend on the `project` source, plugin namespacing):
  https://code.claude.com/docs/en/skills
- `claude --help` of 2.1.332: `--append-system-prompt[-file]`, `--system-prompt-snapshot`, `--setting-sources`, `--bare`.
- GWP-49 design: `docs/investigations/GWP-49-3-one-agent-s-concurrent-sessions-must-not-overwri.md`.
