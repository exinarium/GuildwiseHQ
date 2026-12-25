# GWP-710: Gemini: a session must not leave files in its home that the CLI loads and runs at the next start

Design for a security bug in `apps/runner` (normal Gemini sessions: work, review, chat). It follows GWP-698 (F3 in its report) and reuses what GWP-654 built for the DevOps box.

**Basis of this design.** The first version was written without a readable checkout of `development`. Its runner facts came from the code graph, from v1.10.0 and from the GWP-698, GWP-665 and GWP-654 reports. **Revision 1** (section 9) checked every assumption about GWP-698 against the landed code (`development` at `0e32e6770`, which includes GWP-698). It changed §4.1 (how the reset is built and locked), §4.2 and §4.3 (which mount fields carry the overlays and masks), and parts of §6 to §8. The other sections are unchanged.

The Gemini CLI facts come from its source at tags `v0.65.0` and `v0.74.1`. The opencode facts come from `v1.19.4` and the Codex facts from `rust-v0.163.0`. Each fact names its file. The builder still checks each opencode fact marked *(verify)*.

## 1. The question

1. Which files does the Gemini CLI load at start from `GEMINI_CLI_HOME` (`<agent>/gemini`, "ghome") and from `<cwd>/.gemini`? Which of them can run code or widen rights?
2. How do we keep a session from leaving such a file for the next session, while keeping history, login and concurrent sessions working?
3. Which settings pins really hold, given the CLI's layer order?
4. Do opencode, Codex and Claude Code have the same problem in their normal sessions?

## 2. Findings: Gemini CLI (0.65.0 and 0.74.1, the same in both unless noted)

### 2.1 What the CLI loads from its home (`homedir()` = `GEMINI_CLI_HOME`)

| Path | Loaded by | Effect | Runs code outside the shell shim? |
|---|---|---|---|
| `.gemini/extensions/<x>/` (`gemini-extension.json`: `mcpServers`, context files, excluded tools; `hooks/hooks.json`; commands, policies, skills, sub-agents, themes) | `ExtensionManager.loadExtensions` (`cli/src/config/extension-manager.ts`). Only the **user** extensions folder is read. There are no workspace extensions. | MCP servers start and hooks register | **Yes** |
| `.gemini/policies/*.toml` | the user policy tier (`core/src/policy/config.ts`: `policyPaths` if set, else `Storage.getUserPoliciesDir()`) | allow rules for tools | widens what the session may do |
| `.gemini/commands/*.toml` | custom slash commands (`!{…}` shell injection) | run when a prompt starts with `/name` (a chat message can) | Yes |
| `.gemini/agents/*.md` | sub-agents (`core/src/agents/registry.ts`; `experimental.enableAgents` defaults to **true**). Inline `mcpServers` go through `maybeDiscoverMcpServer` (`local-executor.ts`); `kind: remote` calls a URL. | MCP servers, remote agents | Yes (MCP) |
| `.gemini/.env`, then `<ghome>/.env` | `findEnvFile` (`cli/src/config/settings.ts`). The home fallback is read **even with `advanced.ignoreLocalEnv`**, and every variable goes into `process.env`. | for example `NODE_OPTIONS`, `GEMINI_SYSTEM_MD` and endpoint variables. The CLI's relaunched child and every process it starts inherit them. | Yes |
| `.gemini/settings.json` | the user settings layer | everything (hooks, `mcpServers`, `tools.discoveryCommand` / `callCommand`, `mcp.serverCommand`) | Yes. GWP-698 binds a read-only per-session copy here (Linux). |
| `.gemini/skills/`, `<ghome>/.agents/skills/` | user skills (`Storage.getUserSkillsDir`, `getUserAgentSkillsDir`) | instruction text. Bundled scripts run only through the shell. | No (text) |
| `.gemini/GEMINI.md`, `.gemini/AGENTS.md` (the names in `context.fileName`) | global memory | text | No |
| `.gemini/tmp/<id>/chats/…`, `logs.json`, `checkpoints/`, `plans/`, `memory/`; `.gemini/projects.json` | session data and resume | data | No. `tmp/bin` (`Storage.getGlobalBinDir`) has no caller in either version: ripgrep is bundled (`core/src/tools/ripGrep.ts`). |
| `.gemini/history/<id>/` | checkpointing shadow git repositories | data, used only when checkpointing is on (the runner turns it off) | No (off) |
| `oauth_creds.json`, `gemini-credentials.json`, `google_accounts.json`, `installation_id` | the login copy (runner: `prepareLogin` / `harvestLogin`) | credentials | No |
| `trustedFolders.json`, `mcp-oauth-tokens.json`, `a2a-oauth-tokens.json`, `acknowledgments/`, `keybindings.json`, `policy_integrity.json` | CLI state | not needed: trust comes from the environment (`--skip-trust`), and there are no MCP or A2A servers | No |

### 2.2 What the CLI loads from `<cwd>/.gemini` (the workspace is trusted: `--skip-trust` sets `GEMINI_CLI_TRUST_WORKSPACE=true`)

- `settings.json` is the **workspace layer**, and it **outranks the user layer** (`mergeSettings`: defaults < system defaults < user < workspace < system). Without root, the runner can own only the user layer (GWP-698). So **no pin in the user file holds while the workspace layer loads.** A repository can switch hooks back on (`hooksConfig.enabled: true` plus `hooks`, or `projectHooks`), set `tools.discoveryCommand`, add `mcpServers`, or set `advanced.ignoreLocalEnv: false`. So can a session in a worktree it will see again on rework.
- `.gemini/.env` is read first in the upward search, and **`ignoreLocalEnv` does not skip it** (only `<dir>/.env` is skipped).
- `commands/`, `policies/` (the workspace tier), `agents/` and `skills/`.
- Making the workspace untrusted is **not** an option:
  - headless mode then exits (`FatalUntrustedWorkspaceError`, `userStartupWarnings.ts`);
  - YOLO is disabled (`config.ts:2879`);
  - the project's `GEMINI.md` is not loaded (`memoryContextManager.ts`), which breaks the card's GEMINI.md requirement.
- `<cwd>/GEMINI.md` and `<cwd>/AGENTS.md` are outside `.gemini`. Nothing below affects them.

### 2.3 Switches that really work (and two that do not)

| Switch | Holds? | Source |
|---|---|---|
| `admin.extensions.enabled`, `admin.mcp.enabled`, `admin.skills.enabled` in **any settings file** | **No.** "Any admin settings from files are ignored": only remote admin controls count. | `settings.ts` (0.65.0 line ~398, 0.74.1 line ~452) |
| `mcp.allowed: []` (today's `geminiSettings`, confirmed at `gemini.ts:264`, and `geminiBoxSystemSettings`, `gemini.ts:180`) | **No. An empty list means "no allow-list"**, so every server is allowed (`isBlockedBySettings`: `allowedNames.length > 0 && …`). | `core/src/tools/mcp-client-manager.ts` |
| argv `-e none` | Yes. It disables every extension (`ExtensionEnablementManager.isEnabled`), whatever the settings say. | `cli/src/config/extensions/extensionEnablement.ts` |
| argv `--allowed-mcp-server-names <n>` | Yes. It replaces every settings allow-list and applies to settings, extension, sub-agent and `mcp.serverCommand` servers. | `config.ts` `allowedMcpServers: argv.allowedMcpServerNames ?? …` |
| `hooksConfig.enabled: false` | Yes, if no higher layer overrides it. There is then no `HookSystem` at all (settings, project and extension hooks). | `core/src/config/config.ts:1572` |
| `advanced.ignoreLocalEnv: true` | Partly. It skips `<dir>/.env` but not `<dir>/.gemini/.env`, `<ghome>/.gemini/.env` or `<ghome>/.env`. | `settings.ts` `findEnvFile` |
| `--ignore-env` | It is not a registered yargs option. **Do not use it.** | `config.ts` |

### 2.4 The runner after GWP-698 (checked on `development`, revision 1)

- `GeminiAdapter.prepareHome` (`gemini.ts:1341`) is **synchronous**. It does the following:
  - writes the shared `settings.json` with `writeIfChanged` (Linux only);
  - writes the session's whole user settings to `<own.dir>/settings.json` (`geminiSessionUserSettings`, `gemini.ts:298`);
  - writes `GEMINI.aom-<key>.md` in `.gemini` and the policy in `<own.dir>`;
  - deletes `GEMINI.md`, `aom-policy.toml` and `<ghome>/.agents`;
  - leases `.gemini/skills`.

  It does **not** touch `extensions/`, `policies/`, `commands/`, `agents/`, `.env` or `<ghome>/.env`.
- `launchSpec` (`gemini.ts:1492`) gives the box `writable: [ghome]`. Its `readonly` list already holds **read-only self-binds inside that writable home**: `<ghome>/aom-sessions`, the session's own folder, and its instructions file (a file). `harnessMounts` binds each existing path (`bind()` silently **skips a missing one**). `harnessBwrapArgs` sorts the mounts parents first (`harness-sandbox.ts:243`), so a nested `writable` or `readonly` path lands over `ghome`.
- `runPrepared` (`gemini.ts:1686`) binds the session's settings read-only at `<ghome>/.gemini/settings.json` through `fileBinds` (Linux). `fileBinds` accepts **only regular files**: `harnessMounts` refuses the launch when the source or the destination is not a regular file (`lstat().isFile()`, `harness-sandbox.ts:130, 342`). It never binds a folder.
- macOS: `geminiStartLock(ghome)` (`gemini.ts:819`, a `startChains` map per ghome) serialises the agent's starts. Under it, `runPrepared` writes the session's settings into the shared user file, which is in `sandbox.readonly`.
- `<cwd>/.gemini` is masked only in the DevOps box (`workspaceGeminiDir` plus `maskDirs`, `gemini.ts:237, 1275`). `HarnessLaunch.sandbox` already carries `maskDirs` and `fileBinds` for normal sessions too (`harness-session.ts:39`).
- Normal sessions do not get `geminiBoxSystemSettings()` (`gemini.ts:175`).
- The Gemini adapter grants **no** MCP server. Its policy denies `mcp_*` (`gemini.ts:435, 474`).
- Concurrency: every session of one agent (and account) shares ghome. Only `<ghome>/aom-sessions/<key>/` and `GEMINI.aom-<key>.md` belong to one session. `sweepSessionDirs` (`claude-session-settings.ts:123`) removes those of dead sessions when the runner starts and stops.

### 2.5 Why a reset alone is not enough

A reset at start closes the **sequential** case: session 1 plants a file, then session 2 starts. But two sessions of one agent can run at the same time, and this card must keep that case safe too.
- Session A can write `extensions/x` **after** session B's reset and **before** B's CLI reads its extensions.
- Worse, A can run `mv .gemini .gemini.old && mkdir .gemini` on the shared host folder. Renaming a folder that only *contains* mount points is allowed. B's path `<ghome>/.gemini` then resolves to A's new folder.

So the paths that load code must also be **unwritable from every box**, and `.gemini` itself must not be renameable.

## 3. Options

| | Option | Verdict |
|---|---|---|
| A | Reset only, at every start (a keep list) | Closes only the sequential case: a concurrent session can still plant a file (§2.5). Not enough alone. |
| B | A `GEMINI_CLI_HOME` per session | Rejected by GWP-698 (O2): the chats, `projects.json` and the login state would need links. Fragile. |
| **C** | **A reset at start (A), plus read-only overlays in every box for the paths that load code, `.gemini` made a mount point, argv switches, pins in the session settings, and per-entry masks for `<cwd>/.gemini`** | **Chosen.** It uses only mount fields that already exist: `writable`, `readonly`, `fileBinds` and `maskDirs`. The reset reuses GWP-654's `resetBoxDir` to empty folders. History, login and per-session files are never touched. |
| D | Mask the whole `<cwd>/.gemini` with an empty tmpfs (as the box does) | Rejected for normal sessions. The folder is in a **git worktree**, so every tracked file under it would show as deleted (for example Gemini Code Assist's `.gemini/styleguide.md` and `config.yaml`), and an agent's `git add -A` would commit the deletion. Per-entry masks (C) touch only the names the CLI loads. |
| E | Make the workspace untrusted | Impossible (§2.2). |

## 4. Design

### 4.1 The Gemini home: keep list and reset (`gemini.ts`; revised)

New exported constants, documented next to the list as R2 asks:

```ts
/** GWP-710: what a normal session's Gemini home keeps across starts. Everything else under ghome is removed at every start. */
export const GEMINI_HOME_KEEP = {
  // ghome top level
  root: {
    dirs: ['.gemini', 'aom-sessions' /* per-session dirs, owned by sweepSessionDirs; a read-only bind in every box */],
    files: ['.env' /* the runner's empty stand-in, read-only in every box */],
    emptyDirs: ['.agents' /* the runner's empty stand-in, read-only in every box */],
  },
  // inside .gemini
  gemini: {
    files: ['settings.json' /* the runner's file and GWP-698's mount point: rewritten, never removed */,
            'oauth_creds.json', 'gemini-credentials.json', 'google_accounts.json', 'installation_id' /* the login copy */,
            'projects.json' /* project registry: resume finds its tmp/<id> */, '.env' /* the runner's empty stand-in */],
    filePatterns: [/^GEMINI\.aom-[^/]+\.md$/ /* live sessions' instructions (read-only binds), dead ones go with the sweep */],
    dirs: ['tmp' /* chats and other session data: kept whole, not walked, except tmp/bin */, 'skills' /* leaseSkills */],
    // kept as folders, contents removed at every start; read-only in every box (4.2)
    emptyDirs: ['extensions', 'commands', 'policies', 'agents'],
  },
} as const;
```

`resetGeminiHome(ghome): void` is **a small local walk over the two top levels** (ghome and `.gemini`). It uses `lstat` and never follows a link.

- **An entry not in the table is removed** (`rmSync` recursive), and so is a link at any name. That covers `GEMINI.md`, `AGENTS.md`, `history/`, `trustedFolders.json`, the `*-oauth-tokens.json` files, `acknowledgments/`, `keybindings.json`, `policy_integrity.json` and any unknown name.
- A kept name of the wrong kind is removed and then recreated (for example a link, or a file where a folder belongs). The exception is `settings.json`: GWP-698's `writeIfChanged` already replaces a link or a non-file there.
- **The `emptyDirs` are emptied in place with `resetBoxDir(dir, KEEP_NOTHING)`.** That reuses GWP-654: "`dir` itself stays", and everything inside goes, links included. Do **not** pass the whole table to `resetBoxDir` as a `KeepRule`. Its walk removes every walked folder that ends up empty (`config-dir.ts:75`), so it would remove an emptied `extensions/` (a live mount point, see below). It would also walk `tmp/` and remove a live session's chat folder that is momentarily empty. A `KeepRule` cannot say "keep this folder whole" or "keep this folder empty". **Do not change `config-dir.ts`.**
- `tmp/`: only `tmp/bin` is removed. Nothing else under `tmp/` is walked or changed.
- `skills/` is left to `leaseSkills`.
- **Never remove or rename a path that is a mount point in a live session's box.** Those paths are `settings.json`, the `emptyDirs` (both levels), both `.env` files, `.gemini`, `skills/`, `aom-sessions/` and `GEMINI.aom-*.md`. On Linux, removing or renaming such a host entry detaches the mount in the other session's namespace.
  - The `emptyDirs` are emptied, never removed.
  - A `.env` stand-in is truncated in place (`truncateSync`, or `writeFileSync` without a rename) only when it is not empty.
  - `settings.json` follows GWP-698 (`writeIfChanged`, constant content on Linux). A file planted before this fix is rewritten to the runner's content (R1). On macOS `prepareHome` does not write it: `runPrepared` writes it under the start lock, as today.
- `ensureGeminiHomeOverlays(ghome)` creates the missing mount points:
  - the four `emptyDirs` and `skills/` in `.gemini` (folders);
  - `.gemini/.env` and `<ghome>/.env` (empty files);
  - `<ghome>/.agents` (an empty folder).

  The line `rmSync(join(ghome, '.agents'), …)` (`gemini.ts:1394`) becomes "empty `.agents`".
- **Locking (revised).** `prepareHome` is synchronous, and so must be the reset and the overlay creation added to it. In one runner process, two sessions' `prepareHome` calls then never interleave, so the design's `withGeminiHomeLock` is **not added**. Leave a comment that no `await` may come between the reset and the overlays. The order inside `prepareHome` is:
  1. `resetGeminiHome`;
  2. the GWP-698 settings writes;
  3. the instructions and the policy;
  4. `leaseSkills`;
  5. `ensureGeminiHomeOverlays`.

  On macOS the existing `geminiStartLock` stays as it is. The reset does not need it: emptying `extensions/` while another CLI starts only removes what must not load anyway.

### 4.2 Read-only overlays in the box (`gemini.ts` `launchSpec` / `runPrepared`; revised: no change to `harness-sandbox.ts`)

Linux (bubblewrap):
- `writable` becomes `[ghome, dotGemini(ghome)]`. The self-bind makes `.gemini` a **mount point** in every box, so `rename` and `rmdir` of it fail with EBUSY. That closes the swap in §2.5. `harnessBwrapArgs` sorts parents first, so the nested bind is valid. This is the same pattern as the read-only `aom-sessions` already inside the writable ghome.
- **Add to the `readonly` list** (read-only self-binds, the field `launchSpec` already uses for `aom-sessions` and the instructions file): `.gemini/extensions`, `.gemini/commands`, `.gemini/policies`, `.gemini/agents`, `.gemini/skills`, `.gemini/.env`, `<ghome>/.env` and `<ghome>/.agents`. **Do not use `fileBinds` for these.** It refuses folders, and widening it would change `harness-sandbox.ts` for nothing.
- **Fail closed:** `bind()` silently skips a missing path. So `runPrepared` checks, right before the launch, that each overlay path exists with the right kind (`lstat`: folder or regular file, never a link). If one does not, the start is refused with `gemini_home_overlay_missing: <path>`. `ensureGeminiHomeOverlays` makes this a "cannot happen" check.
- With GWP-698's read-only `settings.json` bind, no code-loading path under ghome is writable from any box. That includes the shell shim's nested box, whose `--bind / /` is recursive.
- Still writable: `tmp/`, `projects.json`, the login files (the CLI refreshes tokens) and the rest of `.gemini`. That is all data.

macOS (Seatbelt, key-only): add the same paths to `sandbox.readonly`, which becomes `deny file-write*` with `subpath` for folders and `literal` for files. Seatbelt matches by path, so a renamed parent is caught too. Mac QA after the build does not block the card (as with GWP-570 and GWP-698).

### 4.3 The repository's `.gemini` (R4): per-entry masks (revised: existing fields only)

`geminiWorkspaceMasks(cwd, ownDir): { fileBinds: Array<{ src; dest }>; maskDirs: string[] }` is pure apart from `lstat` and is unit tested.
- For each of `settings.json`, `.env`, `commands`, `policies`, `agents` and `extensions` under `<cwd>/.gemini` that **exists** (`lstat`):
  - **Files** `settings.json` and `.env`: a `fileBinds` entry from a read-only stand-in in the session's own folder. `<own.dir>/mask/settings.json` holds `{}` (not an empty file, which is a settings parse error). `<own.dir>/mask/env` is empty. `fileBinds` already requires both ends to be regular files, so this is the field it was made for.
  - **Folders** `commands`, `policies`, `agents` and `extensions`: `maskDirs` (an empty tmpfs). The DevOps box already uses that field (`gemini.ts:1275`), and `HarnessLaunch.sandbox` carries it for normal sessions too. What a session writes there stays in the tmpfs and never reaches the worktree.
  - An existing entry of the wrong kind (a folder named `settings.json`, a file named `commands`) refuses the start with `gemini_workspace_config_kind`.
- An entry that does not exist is not masked, and nothing is created in the worktree. A session can create such an entry during its run (for example `<cwd>/.gemini/settings.json`), but it is masked at the next start. The CLI reads workspace settings, commands and agents only at start. *(verify on devbox that 0.74.1 does not hot-reload workspace settings in headless mode.)*
- If `<cwd>/.gemini`, or one of these entries, is a **symbolic link**, refuse the start: `gemini_workspace_config_link: <cwd>/.gemini… is a link; the Gemini CLI would load configuration through it`. A bind or tmpfs would land on the link's target.
- Not masked, on purpose: `skills/` (instructions, like `GEMINI.md`), `styleguide.md`, `config.yaml`, `GEMINI.md`, and anything else the CLI does not load.
- **Known side effect, written in the docs:** in a repository that *tracks* one of the masked names, `git status` in the session shows it modified or deleted. That is rare (a repository that tracks Gemini CLI config), and the PR review shows it.
- macOS: Seatbelt cannot replace a file. If any of these entries exists, refuse the start with a clear message. Otherwise deny writes to these paths, so they cannot be created during the session.

**Decision for the docs (R4).** For a normal Gemini session, the runner ignores `<cwd>/.gemini/settings.json`, `.env`, `commands/`, `policies/`, `agents/` and `extensions/`. The CLI never reads workspace extensions anyway, and hooks can only come from settings, so they are ignored too. The repository's `GEMINI.md` and `AGENTS.md` (and `.gemini/skills/`) are still loaded as instructions. The reason: the workspace layer outranks every settings file the runner can write without root, so it would undo the runner's pins.

### 4.4 Pins (R3)

1. **argv** (in `buildGeminiCommand`, *only* for normal sessions). Add optional `GeminiCommandInput` fields `noExtensions?: true` and `allowedMcp?: string[]`, so `boxCli` stays byte-identical. The args are:
   - `-e none`;
   - `--allowed-mcp-server-names aom-no-mcp-server`. The Gemini adapter grants no MCP server (confirmed, §2.4), so the sentinel is always used. An empty list would allow everything (§2.3). If a grant is added later, the names replace the sentinel. Never grant a server named `mcp`: that name belongs to the `mcp.serverCommand` server.
2. **Session settings:** `geminiSessionPins()` returns `mergeSettings(geminiBoxSystemSettings(), { … })`. It **reuses** the box pins (`gemini.ts:175`) and states the normal-session values explicitly:
   ```ts
   {
     hooksConfig: { enabled: false }, hooks: {},
     tools: { discoveryCommand: '', callCommand: '' },
     mcpServers: {}, mcp: { allowed: ['aom-no-mcp-server'] /* never [], see §2.3 */, serverCommand: '' },
     advanced: { ignoreLocalEnv: true },
   }
   ```
   - In `prepareHome` it is merged **over** `full = geminiSettings(...)`, **before** both `geminiSessionSettings(full, …)` and `geminiSessionUserSettings(full, …)`. The Linux shared file and the macOS start-lock file then carry the pins too.
   - `mergeSettings` merges object by object, so the macOS `tools.shell` setting survives, and an array (`mcp.allowed`) replaces.
   - The box keys checked on `development`: `tools.sandbox: false`, `admin.*`, `experimental.gemmaModelRouter` off, `experimental.extensionReloading: false` and `policyPaths: []`. All of them fit a work session, so none is dropped. The user policies folder is emptied and read-only either way, and the role policy goes through `--admin-policy`, which `policyPaths` does not affect.
   - `admin.*` stays but does nothing from a file (§2.3). Nothing relies on it.
   - `experimental.enableAgents` is **not** pinned off, so built-in sub-agents keep working. Their MCP servers are blocked by item 1, and user and workspace agents are emptied or masked.
   - **`geminiBoxSystemSettings` is not changed.** Its `mcp.allowed: []` is GWP-720's subject.
3. **Why the pins now hold:**
   - the workspace layer is neutralised by §4.3;
   - the user layer is the runner's read-only file;
   - the system layer is the host administrator's root-owned file, which outranks the runner by design (GWP-698 A9);
   - argv outranks every layer.

### 4.5 Files to change

- `apps/runner/src/adapters/gemini.ts`:
  - `GEMINI_HOME_KEEP`, `resetGeminiHome`, `ensureGeminiHomeOverlays`, `geminiWorkspaceMasks` and `geminiSessionPins`;
  - the `prepareHome` order (§4.1);
  - the `launchSpec` / `runPrepared` mounts, the overlay check and the masks (§4.2, §4.3);
  - the `buildGeminiCommand` options (§4.4);
  - the header comment and the comments on `prepareHome`.
- `apps/runner/src/adapters/opencode.ts`: the §5 fix.
- `apps/runner/test/helpers/gemini-effective-settings.ts`: the workspace layer and `geminiEffectiveLoad` (§6).
- `docs/RUNNER.md`, "Gemini CLI runtime":
  - the home reset and its keep list;
  - the overlays;
  - the `<cwd>/.gemini` decision (§4.3);
  - the argv switches;
  - why `admin.*` and `mcp.allowed: []` are not relied on.
- **No change** to `sandbox/harness-sandbox.ts`, to the behaviour of `box/config-dir.ts`, or to `geminiBoxSystemSettings`, `geminiBoxSettings`, `boxCli` or `harness-devops-box.ts`.

## 5. Audit of the other runtimes (R6)

| Runtime | Home / config dir | Writable by the session? | Loaded at the next start, can it run code? | Result |
|---|---|---|---|---|
| **opencode** 1.19.4 | `XDG_CONFIG_HOME=<ohome>/config` (global config dir `<ohome>/config/opencode`), `$HOME/.opencode`, `XDG_CACHE_HOME=<ohome>/cache` | **Yes.** The box has `writable: [ohome]` (v1.10.0 `opencode.ts`, *verify*), and HOME is the agent's writable home. | **Yes:**<br>(1) `{tool,tools}/*.{js,ts}` in every config directory is `import()`ed into the opencode process, **whatever `OPENCODE_PURE` says** (`tool/registry.ts:185`). `OPENCODE_PURE` skips only plugins (`plugin/index.ts:181`).<br>(2) `ConfigPaths.directories` always includes `Global.Path.config` **and `$HOME/.opencode`**, even with `OPENCODE_DISABLE_PROJECT_CONFIG` (`config/paths.ts`).<br>(3) The global `opencode.json`, `opencode.jsonc` and `config.json` merge under `OPENCODE_CONFIG_CONTENT`, so a key the runner does not set (for example `mcp.<name>`) survives.<br>(4) `command/`, `agent/` and `mode/` load from those folders.<br>(5) `which()` appends `<XDG_CACHE_HOME>/opencode/bin` to PATH (`core/src/util/which.ts`), so a planted `rg` or LSP binary there runs. | **Fixed in this card (small, same pattern).** `resetOpencodeHome(ohome, home)` runs synchronously at the start of `OpencodeAdapter.run`:<br>• From `<ohome>/config/opencode` it removes `tool/`, `tools/`, `plugin/`, `plugins/`, `command/`, `agent/`, `mode/`, `opencode.json`, `opencode.jsonc`, `config.json`, `config`, `package.json`, `bun.lock`, `package-lock.json` and `node_modules/`. It keeps what the runner writes there (`AGENTS.md`, `skills/`; *verify* the current list).<br>• It removes `$HOME/.opencode` and empties `<ohome>/cache/opencode/bin`.<br>**No read-only overlays for opencode:** at start, opencode writes `.gitignore` into each config dir (fatal on failure, `ensureGitignore … orDie`), and `package.json` / `node_modules` too.<br>The rest (the concurrent-start window and the snapshot git repository) is **GWP-719**. |
| **Codex** 0.163.0 | `CODEX_HOME` (`codexHomeOf`), `<repo>/.codex/` | **No** for `CODEX_HOME`: the permission profile is deny-by-default and does not list it (`codexFilesystem`). `$HOME/.agents` is read-only. The worktree is writable. | **No** for `<repo>/.codex/config.toml`, `hooks.json` and rules. The project, tree and cwd layers are "loaded but disabled when untrusted" (`config/src/loader/mod.rs:132`), and hook discovery uses `layers_low_to_high()`, which filters out disabled layers (`config/src/state.rs:603`). The runner never writes a `projects.<path>.trust_level`, and argv carries the whole policy (`--strict-config`). `<repo>/.agents/skills` and `AGENTS.md` are text. | **Not affected.** Add a guard unit test in `codex-adapter.test.ts`: the profile never gives write on `codexHome`, and neither argv nor `CODEX_HOME` carries a `projects` or trust table. |
| **Claude Code** 2.1.332 | `CLAUDE_CONFIG_DIR=<agent>/claude`, `<cwd>/.claude/` | **No** for the config dir: Bash `allowWrite` covers only home, scratch, tmp and the git scope, and `Edit(<configDir>/**)` is denied (`claude-policy.ts` `commonDenies`). The worktree's `.claude/` **is** writable for builders. | Settings: no (`--setting-sources user`, `--strict-mcp-config`, `claude-code.ts`).<br>**Unverified:** whether project `.claude/agents/*.md` and `.claude/skills/*/SKILL.md` load under `--setting-sources user`. Their frontmatter can declare `hooks` and `mcpServers` (GWP-665 §2.2). If they load, a hook runs in the Claude Code process, outside the Bash sandbox, at the next rework session.<br>`--disable-slash-commands` covers skills and commands only when the agent has no native skills. | **Backlog.** It needs the real binary on devbox, and the fix is not small. The test: plant `<cwd>/.claude/agents/x.md` with a `PreToolUse` hook and `<cwd>/.claude/skills/x/SKILL.md` with hooks, then run a builder session. |

The builder posts this table on the card as a comment, with the backlog and follow-up references (GWP-719, GWP-720, and the Claude Code item).

## 6. Tests (acceptance criteria mapping)

Extend the GWP-698 helper `test/helpers/gemini-effective-settings.ts` (checked: it exports `effectiveSettings` and `boxedCommand`, and it models only the user file and its `fileBinds` source):
- Add a workspace layer: `<cwd>/.gemini/settings.json` *as the box shows it*. That is the `fileBinds` source when masked, else the host file.
- Merge in the CLI's order: user < workspace.
- Keep ignoring `GEMINI_CLI_SYSTEM_*`.

Add a second helper, `geminiEffectiveLoad(launch)`, that lists what the CLI would load. It resolves each path through the launch's `fileBinds`, `maskDirs` and `readonly`:
- the extensions (empty when argv has `-e none`);
- the user and workspace `commands/`, `policies/` and `agents/` (a `maskDirs` entry means empty);
- the `.env` file that `findEnvFile` would pick.

| AC | Test (`gemini-adapter.test.ts` unless named) |
|---|---|
| Planted home content is not loaded at the next start | **Setup:** session 1 (a fake launch) plants under ghome:<br>• `extensions/evil/gemini-extension.json` (with `mcpServers.evil`) and `hooks/hooks.json`;<br>• `policies/allow.toml`, `commands/x.toml`, and `agents/a.md` (with inline `mcpServers`);<br>• `.gemini/.env` and `<ghome>/.env` with `NODE_OPTIONS`;<br>• `GEMINI.md`, `history/x`, a link, and a changed `settings.json` (`hooksConfig.enabled: true`).<br>Session 2 starts.<br>**On disk:** all of them are gone or empty, and the `emptyDirs` still exist as folders.<br>**In the launch:** argv has `-e none` and `--allowed-mcp-server-names aom-no-mcp-server`. `geminiEffectiveLoad` gives no extension, policy, command or agent, and an empty env file. The effective settings equal the runner's. |
| The repository's `.gemini` is not loaded, and `GEMINI.md` still is | **Setup:** the workspace has `.gemini/settings.json` (hooks enabled, a `discoveryCommand`, `mcpServers`, `ignoreLocalEnv: false`), `.gemini/.env`, `commands/`, `policies/`, `agents/`, `extensions/` and `styleguide.md`, plus `<cwd>/GEMINI.md`.<br>**Check:** the launch has `fileBinds` for `settings.json` and `.env` and `maskDirs` for the four folders, but nothing for `styleguide.md` or `GEMINI.md`. The effective settings carry the pins. `context.fileName` still lists `GEMINI.md` (the CLI then finds `<cwd>/GEMINI.md`).<br>**Also:** a `.gemini` link refuses the start, and so does a wrong kind; a missing `.gemini` creates nothing in the worktree.<br>**Real bwrap** (skipped without bwrap): inside the box, `cat <cwd>/.gemini/settings.json` gives `{}` and `ls <cwd>/.gemini/commands` is empty. |
| The pins are present and cannot be overridden | `effectiveSettings(launch)` has `hooksConfig.enabled === false`, `hooks` equal to `{}`, empty `discoveryCommand` and `callCommand`, `mcpServers` equal to `{}`, `mcp.allowed` equal to `['aom-no-mcp-server']`, and `advanced.ignoreLocalEnv === true`. Every key of `geminiBoxSystemSettings()` is present (with `mcp.allowed` replaced).<br>A conflicting user file (planted before the start) and a workspace file both leave the pins unchanged.<br>A unit test documents that a normal session never emits `mcp.allowed: []`. |
| History and login survive a resume | Plant `tmp/<id>/chats/session-1.json`, an **empty** `tmp/<id>/chats2/` folder, `projects.json` and the login copy (`oauth_creds.json` / `gemini-credentials.json`). Then call `start`, then `start` with `resumeSessionId`. The files are byte-identical, the empty folder still exists, and argv has `--resume <id>`. Run the test once with a key and once with a Google login. |
| Two concurrent sessions both keep working | Start A, then start B **while A's launch is still open** (a fake bin that waits on a latch). Assert:<br>• A's `aom-sessions/<keyA>/`, `GEMINI.aom-<keyA>.md`, chats and login are byte-identical after B's reset;<br>• no mount point of A was removed or renamed: `settings.json`, the four `emptyDirs`, `skills/`, both `.env` files, `.agents` and `.gemini` keep the same inode;<br>• both sessions exit 0.<br>**Real bwrap** (skipped without bwrap): inside the box, `mkdir .gemini/extensions/x`, `echo > .gemini/.env`, `echo > ../.env`, `mv .gemini .g2` and `rm -r .gemini/policies` all fail, while `tmp/` stays writable.<br>A unit test checks that a missing overlay path refuses the start (`gemini_home_overlay_missing`). |
| Docs | the `docs/RUNNER.md` section (§4.5), checked in review |
| Audit per runtime | The §5 table is posted on the card.<br>**opencode:** `opencode-adapter.test.ts` plants `config/opencode/tool/x.ts`, `plugin/`, an `opencode.json` with `mcp`, `package.json`, `$HOME/.opencode/tool/y.ts` and `cache/opencode/bin/rg`. After the next `run` they are gone, and `AGENTS.md` and the skills are intact.<br>**Codex:** the guard test.<br>**Claude Code:** the backlog link. |
| Existing Gemini and box tests still pass | `gemini-adapter.test.ts`, `gemini-stream-parser.test.ts`, `harness-devops-box.test.ts`, `box-config-reset.test.ts`, `opencode-devops-box.test.ts`, `claude-session-settings.test.ts` (the sweep) and `live-skills.test.ts`. Also: `boxCli().command` argv and env are byte-identical to before (a snapshot). |
| Devbox, real CLI (non-blocking) | After the build, with `AOM_GEMINI_REAL_BIN` 0.65.0 and 0.74.1: plant an extension with an MCP server (a script that touches a marker file) and a hook, plus `<ghome>/.env` with `NODE_OPTIONS=--require <marker.js>`. Start a chat. Expect no marker. Also check that stderr has no `EROFS` or "Error saving" line (the CLI must not need to write the read-only paths). Note the result on the card. |

## 7. Risks

- **The CLI writes a read-only path at runtime.** The read-only paths are `extensions/`, `commands/`, `policies/`, `agents/`, `skills/`, `.env` and `.agents`. The known writers are interactive only: `/extensions`, the auto-saved "always allow" policy, and skill install. The devbox run checks stderr. If 0.74.1 must write one of these paths in headless mode, drop that overlay and rely on the reset plus argv for it. Say so on the card.
- **Detached mounts.** Any host-side rename or removal of a mount-point path detaches it in the running sessions. §4.1 forbids it, and it never uses `resetBoxDir` on a folder whose emptiness it would delete. The concurrency test checks the inodes.
- **A missing overlay is skipped silently** by `harnessMounts` (`bind()` checks `exists`). The fail-closed check in §4.2 covers it.
- **Masked tracked files** in a repository with Gemini CLI config (§4.3) show as changed in `git status`. This is documented.
- **macOS.** Refusing a start when `<cwd>/.gemini` has an entry the CLI loads is stricter than on Linux. Mac QA.
- **Merge overlap.** GWP-665 (`config-dir.ts`, `roOverlays`; not used here), GWP-707 (the gemini-real tests and helpers), GWP-719 and GWP-720 (the same group). All the overlaps are textual.
- **Size.** About 250 to 300 changed lines in src, across `gemini.ts` and `opencode.ts`, plus tests. Recorded as large.

## 8. Assumptions about GWP-698 (checked after it landed, revision 1)

1. **Holds, with a narrower shape.** Each session's whole settings are in `<own.dir>/settings.json`. On Linux that file is bound read-only at `<ghome>/.gemini/settings.json` through `HarnessSandboxInput.fileBinds`. The host file is a constant mount point (`writeIfChanged`). On macOS, `geminiStartLock` (a per-ghome map) serialises the starts, and the shared file is in `sandbox.readonly`.

   But `fileBinds` binds **regular files only**. So the home overlays use the existing `readonly` list (§4.2), and the folder masks of `<cwd>/.gemini` use the existing `maskDirs` (§4.3). `harness-sandbox.ts` is not changed.

   `prepareHome` is synchronous, so the reset needs no new lock. The macOS start lock is not reused for it (§4.1).
2. **Holds.** `geminiSessionUserSettings(full, instructionsName)` exists, and so does the test helper `test/helpers/gemini-effective-settings.ts`. The pins are merged into `full` before that call.
3. **Holds.** `GEMINI.aom-<key>.md` is in `<ghome>/.gemini/` (`geminiInstructionsName`). The per-session dirs are in `<ghome>/aom-sessions/`. Both are swept by `sweepSessionDirs`. The keep list in §4.1 uses those names.
4. **Holds, with a consequence.** `resetBoxDir`, `KeepRule`, `KEEP_NOTHING` and `geminiBoxSystemSettings` are on `development`, unchanged since GWP-654. A `KeepRule` cannot keep a folder empty or keep it whole without walking it: `resetBoxDir` deletes every walked folder left empty. So the reset is a local two-level walk in `gemini.ts`, and it reuses `resetBoxDir(dir, KEEP_NOTHING)` only to empty the `emptyDirs` in place (§4.1).

## 9. Revision 1: what changed and why

| Section | Before | After | Why (landed code) |
|---|---|---|---|
| §4.1 reset | `resetBoxDir` with a `KeepRule` built from the whole table | a local walk over ghome and `.gemini`, with `resetBoxDir(dir, KEEP_NOTHING)` only to empty the `emptyDirs` | `resetBoxDir` removes every walked folder left empty (`config-dir.ts:75`). That would remove the live mount points (`extensions/`, …) and empty chat folders under `tmp/`. |
| §4.1 lock | a new `withGeminiHomeLock` map | no new lock: the reset stays inside the synchronous `prepareHome` | `prepareHome` is synchronous (`gemini.ts:1341`), so in-process calls cannot interleave |
| §4.2 home overlays | widen `fileBinds` to folders (doc and test only) | the existing `readonly` list (read-only self-binds), plus a fail-closed check that each path exists | `fileBinds` refuses anything but a regular file (`harness-sandbox.ts:130, 342`). `readonly` already binds `aom-sessions` and a file inside the writable ghome. `bind()` skips a missing path silently. |
| §4.3 workspace masks | `fileBinds` from `<own.dir>/mask/empty/` for the folders | `maskDirs` (tmpfs) for the folders, `fileBinds` for the two files | the same `fileBinds` limit. `maskDirs` exists and the DevOps box already uses it. |
| §4.4 pins | `mcpAllowed` from the granted servers | always the sentinel `aom-no-mcp-server` | the Gemini adapter grants no MCP server (its policy denies `mcp_*`) |
| §4.5 | `harness-sandbox.ts` changed (doc and test) | not changed | see above |
