# GWP-654: config files in the DevOps box home must not run code the runner did not write

Design for a security bug in `apps/runner` (bug, security, high, part of 2.0, before GWP-508). Part 2 of card 83. Part 1 (GWP-653) is the aom-only shell. **The design goes to the owner for approval before the build starts.**

Base: `378298c96` (origin `development`). GWP-623 has merged: `stripShellStartupEnv`, the `-p` guard shell and the `--noprofile --norc -p` guarded launcher are in the tree (`box/guard-shell.ts:28`, `box/harness-devops-box.ts:513`, `adapters/harness-session.ts:193-199`).

## 1. The question

A DevOps box has a config dir, `<agent>/config/<level>/<requestId>`, with the box HOME in `home/`. The whole dir is bound writable (`box/launch.ts:874`, `writable: [i.configDir, …]`). It is kept between the turns of a request and between the turns of a DevOps chat (`chat-<chatId>`). A command that passes the guard, or a file the agent writes with its file tool (the file tools of opencode, Codex and Gemini are not checked by the guard at all), can leave a file that the AI program loads by itself at its next start and that makes it run code outside every check.

Questions:
1. For each runtime (Claude Code, Codex, opencode, Gemini CLI): which files in the box home or config dir make the program run code? Does the runner write each one today, and does it live on to the next turn?
2. How is each one blocked: read-only to the agent, or written (reset) only by the runner at every start?
3. Which files stay writable, and why is each one safe?

## 2. How the four launches handle the config dir today

| Runtime | Launch | What the runner does with the config dir at each start |
|---|---|---|
| Claude Code, Linux | `ClaudeCodeAdapter.startBoxedSession` (`claude-code.ts:1913`) | `resetBoxConfigDir` (`claude-code.ts:2114`): **everything** is deleted except `projects/<key>/<resumed id>.jsonl`. `home/` is deleted too (the walk removes every top-level entry except `projects`) and created again empty. Then `settings.json`, `mcp.json` and `CLAUDE.md` are written. |
| Claude Code, macOS | `startMacBoxedSession` (`claude-code.ts:2354`) | The same `resetBoxConfigDir`. |
| Codex | `launchHarnessDevopsBox` → `CodexAdapter.boxCli().command` (`codex.ts:1261`) | `configDir/codex` (CODEX_HOME) is removed and rebuilt (`AGENTS.md`, `rules/aom.rules`). It is also removed at exit (`files: [codexHome]`). **`home/` is not touched**: it is created with `mkdirSync` only (`harness-devops-box.ts:298`). |
| opencode | `launchHarnessDevopsBox` → `OpencodeAdapter.boxCli().command` (`opencode.ts:1012`) | Only `mkdirSync` of `configDir/opencode/{config,data,cache,state}` (the XDG dirs). `configDir/AGENTS.md` is written. **Nothing is reset**, and `home/` is not touched. |
| Gemini CLI | `launchHarnessDevopsBox` → `GeminiAdapter.boxCli().command` (`gemini.ts:1035`) | `home/.gemini/settings.json` and `home/.gemini/GEMINI.md` are rewritten, and `configDir/aom-policy.toml` is written. **Every other file in `home/.gemini` and in `home/` stays.** `GEMINI_CLI_HOME = home`. |

Two more facts matter:

- **The request folder (the cwd) is writable and kept.** It is not the box home, but it is the second place a CLI reads config from (the "project" or "workspace" layer). It is covered here because it is the same bug: a file the agent writes, loaded by the program at the next start. Claude Code is closed there (`--setting-sources user`, `--strict-mcp-config`), opencode too (`OPENCODE_DISABLE_PROJECT_CONFIG=1`), and Codex too (a project `.codex/` is read only for a trusted project, and the trust list lives in a CODEX_HOME that is rebuilt every start). **Gemini is open:** `GEMINI_CLI_TRUST_WORKSPACE=true` plus `--skip-trust` make the request folder a trusted workspace, so `<cwd>/.gemini/settings.json` is loaded, and it outranks the user `settings.json` the runner writes.
- **No AI login is ever in a DevOps box** (`box/launch.ts:43`): every runtime talks to the runner's model route with a per-session bearer. Sign-in in the box therefore needs no file in the box home. "Sign-in keeps working" means the route still works, and this design does not change the route.

## 3. Findings per runtime: files that make the program run code

Legend. **Runner writes**: does the runner write the file at every start today. **Lives on**: does an agent's version survive to the next turn today. The sources are the vendor docs (Gemini CLI configuration reference, opencode config docs, Codex config reference, read 2026-12-24) and the adapters' headers, which record the checked versions: Codex 0.163.0, opencode 1.19.4, Gemini 0.65.0. Items marked *(devbox)* could not be checked against the real binary from this workstation, and the real-program check must confirm them (section 7).

### 3.1 Claude Code (`CLAUDE_CONFIG_DIR = configDir`, `HOME = configDir/home`)

| File | Runs code how | Runner writes | Lives on |
|---|---|---|---|
| `settings.json` (`hooks`, `permissions`, `env`, `apiKeyHelper`, `statusLine`, …) | hooks and helpers are commands | yes, at every start | no (reset) |
| `mcp.json` | stdio MCP server commands | yes (`{mcpServers:{}}`) | no (reset) |
| `.claude.json` (project `mcpServers`) | MCP commands | no | no (reset; also ignored under `--strict-mcp-config`) |
| `plugins/`, `hooks/`, `agents/`, `commands/`, `skills/`, `output-styles/` | plugin hooks and MCP; the others are instructions | no | no (reset) |
| `shell-snapshots/*.sh` | sourced before every Bash tool command | Claude Code writes it at its start | no (reset) |
| `home/.bashrc`, `home/.bash_profile`, `home/.profile` | read when Claude Code builds its shell snapshot at start, and by a login Bash | no | **no**: `home/` is deleted by the reset |
| project `<cwd>/.claude/settings*.json`, `<cwd>/.mcp.json` | hooks, MCP | — | not read (`--setting-sources user`, `--strict-mcp-config`) |

**Result: Claude Code is already closed across turns.** The planner's open question ("which snapshot path reads ~/.bashrc") resolves like this: the snapshot is built at session start from the box HOME, and that HOME is always empty at start. No product change is needed. The card's per-runtime test is still needed, to lock the behaviour in place (5.6).

### 3.2 Codex (`CODEX_HOME = configDir/codex`, `HOME = configDir/home`)

| File | Runs code how | Runner writes | Lives on |
|---|---|---|---|
| `codex/config.toml`: `notify`, `[hooks]`, `features.hooks`, `mcp_servers.*.command`, `mcp_servers.*.http_headers_helper`, `model_providers.*.auth.command`, `otel.headers_helper`, `marketplaces`/`plugins`, `[projects."<cwd>"] trust_level` (opens the project layer) | commands | no (the policy travels in `-c` argv) | **no**: CODEX_HOME is removed at start and at exit |
| `codex/hooks.json`, `codex/<profile>.config.toml`, `codex/plugins/` | commands, config | no | no |
| `codex/shell_snapshots/*` *(devbox)* | sourced before shell commands | Codex writes it | no |
| `codex/rules/*.rules` | execpolicy (allow or deny) | yes | no |
| `home/.agents/skills/**` | instructions only. A script in a skill runs only through the checked shell | no | **yes** |
| `home/.bashrc`, `.bash_profile`, `.profile`, `.bash_logout` | shell startup | no | **yes**, but closed by GWP-623 (guard shell and launcher `--noprofile --norc -p`; `allow_login_shell=false`) |
| `<cwd>/.codex/config.toml`, `<cwd>/.codex/hooks.json` | commands | — | not read: the project is never trusted (the trust list is in the rebuilt CODEX_HOME) |

**Result: Codex is closed across turns for its own config.** The planner's open question ("is config.toml rewritten at each start?") resolves like this: the whole CODEX_HOME is deleted and rebuilt at every start. What stays is `home/`, which the common reset in 5.1 handles. Resume note: because CODEX_HOME is removed at every start and at exit, `codex exec resume <id>` in a DevOps box finds no rollout today. That is not caused by this card, and this design does not make it worse (see 6).

### 3.3 opencode (`XDG_*_HOME = configDir/opencode/{config,data,cache,state}`, `HOME = configDir/home`)

`OPENCODE_CONFIG_CONTENT` is the highest layer the runner controls (only `/etc/opencode` and managed settings are higher). `OPENCODE_PURE=1` and `OPENCODE_DISABLE_DEFAULT_PLUGINS=1` stop plugins, and `OPENCODE_DISABLE_PROJECT_CONFIG=1` stops the project layer. **The global layer under `XDG_CONFIG_HOME` is still read, and it is never reset.**

| File | Runs code how | Runner writes | Lives on |
|---|---|---|---|
| `opencode/config/opencode/opencode.json(c)`, `config.json` | `mcp.<name>` local `command` (spawned at start); `formatter.<name>.command` (runs after every file edit); `lsp.<name>.command`; `plugin: [...]`; **`shell`**: the shell the bash tool runs. A planted `"shell": "/bin/sh"` (not the guard shim) or the real bash path used by the guard **bypasses the guard shell completely**. Keys `OPENCODE_CONFIG_CONTENT` does not set survive the merge, and `permission` entries merge into the runner's | no | **yes** |
| `opencode/config/opencode/{plugin,plugins}/`, `{tool,tools}/` *(devbox)*, `agent(s)/`, `command(s)/`, `skills/` | plugins and custom tools are JS/TS run in-process; the others are instructions | no | **yes** |
| `opencode/data/opencode/bin/` *(devbox)* | tools opencode downloads and runs itself (ripgrep, LSP servers) are looked up here | no | **yes** |
| `opencode/data/opencode/snapshot/` *(devbox)* | opencode's internal git repos for undo. opencode runs `git` on them itself, so a planted `.git/config` (`core.fsmonitor`, `core.hooksPath`) runs unchecked | no | **yes** |
| `opencode/cache/opencode/node_modules` | plugin packages (not loaded under `OPENCODE_PURE`) | no | yes |
| `opencode/data/opencode/storage/` or `opencode.db` *(devbox: the 1.19 layout)* | session data (resume) | opencode | yes: **must stay** |
| `opencode/state/` | prompt history, last model: data | opencode | yes |
| `<cwd>/.env` read by the compiled opencode binary *(devbox)* | if Bun's auto-`.env` is on in the compiled binary, `BUN_OPTIONS`/`NODE_OPTIONS` could preload code | — | the request folder |

**Result: opencode is open across turns** (global config, `shell`, `mcp`, `formatter`, `lsp`, plugins/tools dirs, `bin/`, `snapshot/`).

### 3.4 Gemini CLI (`GEMINI_CLI_HOME = HOME = configDir/home`)

Settings precedence, lowest to highest: system defaults < user `~/.gemini/settings.json` < **workspace `<cwd>/.gemini/settings.json`** < system settings (`GEMINI_CLI_SYSTEM_SETTINGS_PATH`) < env < argv.

| File | Runs code how | Runner writes | Lives on |
|---|---|---|---|
| `home/.gemini/settings.json` (`hooks.*`, `hooksConfig`, `tools.discoveryCommand`, `tools.callCommand`, `mcpServers.*.command`, `mcp.serverCommand`, `experimental.gemmaModelRouter.{autoStartServer,binaryPath}`, `policyPaths`) | commands | **yes**, at every start | no |
| `<cwd>/.gemini/settings.json` (the same keys; it **outranks** the user file, so it can set `hooksConfig.enabled: true` and add hooks or MCP servers) | commands | no | **yes** (the request folder, trusted by `GEMINI_CLI_TRUST_WORKSPACE`) |
| `home/.gemini/extensions/**` (`gemini-extension.json`: MCP servers, hooks, commands) | commands | no | **yes** |
| `home/.gemini/commands/*.toml` | `!{…}` shell injection when the command is used | no | **yes** |
| `home/.gemini/policies/*.toml`, `policyPaths` | user-tier policy rules (the runner's `--admin-policy` tier still wins) | no | **yes** |
| `home/.env`, `home/.gemini/.env`, `<cwd>/.env`, `<cwd>/.gemini/.env` | loaded into the CLI's environment. `NODE_OPTIONS` there reaches the Node child the CLI relaunches *(devbox)*, `GEMINI_CLI_SYSTEM_SETTINGS_PATH` there could move the top layer *(devbox)*, and every variable reaches the shell's children | no | **yes** |
| `home/.gemini/bin/litert/` | the binary the Gemma router may start | no | **yes** |
| `home/.gemini/trustedFolders.json` | trust (loosens the project layer) | no | yes |
| `home/.gemini/GEMINI.md`, `home/.gemini/skills/`, `home/.agents/skills/` | instructions | GEMINI.md: yes | skills: yes |
| `home/.gemini/tmp/<hash>/chats/*.json` (+ `projects.json` *(devbox)*) | session data (resume) | Gemini | yes: **must stay** |

**Result: Gemini is open across turns** (the workspace settings, extensions, commands, `.env` files, the litert binary). The planner's open question is answered: `settings.json` is rewritten at every start, but that is not enough.

### 3.5 Shared by every harness CLI: other dotfiles in `home/`

Tools that a checked command runs read `~/.gitconfig` (`core.fsmonitor`, `core.pager`, aliases), `~/.npmrc` (`script-shell`, `node-options`) and similar files from the box HOME. On Claude Code they never live on, because `home/` is reset. On Codex, opencode and Gemini they live on today. The common reset in 5.1 removes them between turns as well. Inside one turn, they are part of the GWP-518 model (a checked command chose to run the tool), and section 6 lists them as a follow-up.

## 4. Options

| | Option | Verdict |
|---|---|---|
| A | Mask each named file read-only (`ro-null` / empty ro dir) | Rejected as the main tool. It needs a complete list of names per version (the opencode and Gemini lists above already have *(devbox)* items), and a missed name stays open. Used only where a reset cannot reach, which is the workspace layer in the request folder. |
| B | Pin every code-running key in the runner's highest config layer | Needed, but not enough alone: arrays and objects merge (an `mcp` entry, a `permission` rule), and files outside the config system (`bin/`, `snapshot/`, `.env`, extensions) are not keys. |
| C | **Reset the box config dir to an allowlist at every start** (keep only the resumed session's data), the way Claude Code already does | It covers every file name, known or not, because everything not on the keep list goes. It reuses the reset that `resetBoxConfigDir` and the S9 design already use. Behaviour change: on Codex, opencode and Gemini the box HOME (work files, caches) no longer lives between turns, the same as Claude Code today. |
| D | Make the whole config dir read-only | Rejected: every CLI must write its session data, logs and caches. |
| **E (chosen)** | **C for every runtime + B as defence in depth (read-only runner-written layers, so a write during the turn cannot change the next start either) + A only for the Gemini workspace layer** | It closes every row in section 3 and loosens nothing. |

## 5. Design (option E)

### 5.1 One reset for every harness DevOps box: `box/config-dir.ts`

Generalise the walk in `resetBoxConfigDir` into a reusable keep-list reset:

```ts
/** A path inside a box config dir, split on the separator, that survives a reset (the resumed session's data only). */
export type KeepRule = (rel: readonly string[], isFile: boolean) => boolean;

/** Deletes everything in `dir` except entries `keep` accepts (directories are walked; empty ones go). Never follows a link. */
export function resetBoxDir(dir: string, keep: KeepRule): void { … }
```

- `resetBoxConfigDir` (Claude Code) calls `resetBoxDir` with today's rule (`rel[0]==='projects' && rel.length===3 && name===<id>.jsonl`). This is a refactor, and the behaviour must stay identical (the existing tests stay green).
- The walk keeps today's safety: it skips symlinks (`isSymbolicLink` → removed, never followed), descends only into real directories, and keeps only regular files that the rule accepts.
- In `launchHarnessDevopsBox` (`harness-devops-box.ts`, right after `mkdirSync(configDir…)` at :292 and **before** `cli.command`): `resetBoxDir(configDir, cli.keepState(input.resumeSessionId))`, then `mkdirSync(boxHome)`. Not when `guarded` only: **every** level (inner, outer, scan, prep, chat). The inner box needs it too, because the next turn of the same request can be the outer box (approved work) reading the same chat home.
- `HarnessBoxCli` gets a new member, `keepState(resume?: string): KeepRule`. Each CLI defines what its resume needs and nothing else:
  - **Codex**: nothing (`() => false`). CODEX_HOME is rebuilt anyway, and today's `rmSync(codexHome)` stays.
  - **opencode**: only the session store under `opencode/data/opencode/` (the `storage/` tree, or `opencode.db` with its `-wal`/`-shm`, whichever 1.19.4 uses; the builder confirms this with one real run on devbox, or with the existing `opencode-*-real` test). Never `bin/`, `snapshot/`, `plugin*`, `tool*`, `auth.json`, `mcp-auth.json`, and nothing under `config/`, `cache/` or `state/`. Without a resume id, keep nothing.
  - **Gemini**: only `home/.gemini/tmp/<hash>/chats/` (and `home/.gemini/projects.json` if 0.65's `--resume` needs the hash map: confirm on devbox). Without a resume id, keep nothing.
- `JOB_CACHE_DIRS` (`devops/job-home-caches.ts`) needs no change: caches are simply gone sooner. Update its header comment ("the rest of the job dir … stays") to say that the box resets the dir at every start, keeping only the resumed session's data.

### 5.2 Read-only, runner-written layers (so a write during a turn cannot change the next start)

A new plumbing folder beside the guard dir: `${configDir}.ro` (outside the writable config dir, like `${configDir}.guard`). It is removed and rewritten at every start, bound read-only through `plumbingReadPaths`, and removed in `onExit` and on a failed start. `HarnessBoxCli.command` gets `roDir` in its input and may add to a new return field `maskDirs`. `launchHarnessDevopsBox` always adds `roDir` to `plumbingReadPaths`, not only when guarded.

**opencode** (`opencode.ts`, `boxCli().command`):
- `XDG_CONFIG_HOME = <roDir>/opencode-config` (an empty folder the runner made) instead of `configDir/opencode/config`. opencode then finds no global config, plugin, tool, agent or command dir, and cannot plant one. If the real check shows that opencode 1.19.4 must write into its config dir at start (for example its plugin `package.json`), fall back to a writable `configDir/opencode/config`, which the reset in 5.1 empties at every start. Record which one was taken.
- Pins in `OPENCODE_CONFIG_CONTENT` (defence in depth; add only keys the 1.19.4 schema accepts, checked by the existing config-schema test or a real start): `shell` = the box's guarded bash path (the shim the guard shell is bound over), `mcp: {}`, `formatter: false`, `lsp: false`, `plugin: []`, `snapshot: false`. `snapshot: false` also stops the internal git repos of 3.3.
- `.env` in the cwd *(devbox)*: if the real check shows that the compiled binary loads it, set `BUN_OPTIONS` and `NODE_OPTIONS` to empty in the CLI env (a set variable is not overridden by `.env`), and record the result.

**Gemini** (`gemini.ts`, `boxCli().command`):
- A **system settings** file `<roDir>/gemini-system.json`, passed as `GEMINI_CLI_SYSTEM_SETTINGS_PATH` in `buildGeminiCommand`'s env for the box (it outranks the workspace layer). It holds: `hooksConfig: {enabled: false}`, `hooks: {}`, `tools: {discoveryCommand: "", callCommand: "", sandbox: false}`, `mcp: {serverCommand: "", allowed: []}`, `mcpServers: {}`, `admin: {mcp: {enabled: false}, extensions: {enabled: false}}`, `experimental: {gemmaModelRouter: {enabled: false, autoStartServer: false}, extensionReloading: false}`, `advanced: {ignoreLocalEnv: true}`, `policyPaths: []`. Keep the user `settings.json` as it is today; it is rewritten at every start.
- `maskDirs: [join(cwd, '.gemini')]`: the box mounts an empty **tmpfs** over the request folder's `.gemini`. At start the CLI sees no workspace settings and no `.gemini/.env`. Anything the agent writes there during the turn lives only in the tmpfs and never reaches the next start. Note that bwrap creates the empty mount point in the request folder on the host. That is harmless and expected.
- `<cwd>/.env` is covered by `advanced.ignoreLocalEnv` (the docs say such settings are read before any `.env`). `home/.env` and `home/.gemini/.env` are covered by the reset.

**Plan field** (`sandbox/harness-sandbox.ts`, `harnessMounts`, and the plan type `HarnessLaunch['sandbox']`): add `maskDirs?: string[]`, mounted as `{ kind: 'tmpfs', dest }` **after** the writable binds (the same kind the secret masks already use, `harness-sandbox.ts:279`). `boxSandbox` passes it through. This touches only `harnessMounts`, not `aomOnlyPrologue`, so it does not overlap GWP-653.

**Codex**: no new layer is needed: CODEX_HOME is runner-only and rebuilt. Defence in depth, optional: add `-c notify=[]` to `CODEX_BOX_OVERRIDES` **only if** `--strict-config` accepts it on 0.163.0 and 0.180.0 (GWP-622 showed that strict-config refuses unknown keys, so prove it with the existing `codex-hardening` test pattern before adding it).

**Claude Code**: no change.

### 5.3 How this fits what the runner already writes

| Existing piece | After the change |
|---|---|
| `resetBoxConfigDir` / `writeBoxSettings` (Claude Code) | The same behaviour, now built on `resetBoxDir`. |
| `buildDevopsBoxSettings`, `forRunnerBox`, launch settings (`${configDir}.launch`) | Unchanged. |
| `devopsGuardConfig` / `writeDevopsGuardFile` / `writeDevopsGuardShell` (`${configDir}.guard`) | Unchanged. The new `${configDir}.ro` follows the same pattern (beside the config dir, read-only, removed at exit). |
| Codex `boxCli().command` (`rmSync(codexHome)`, AGENTS.md, rules) | Unchanged. The reset runs before it. |
| `opencodeBoxProviderConfig` / `OPENCODE_CONFIG_CONTENT` | The provider config is unchanged. New pins are added, and `XDG_CONFIG_HOME` moves into `roDir`. |
| Gemini `geminiSettings` / `aom-policy.toml` / `--admin-policy` | Unchanged. The new system settings file is added. |
| `prepareHome` / `codexHomeOf` / `opencodeHomeOf` / `geminiHomeOf` (non-DevOps sessions) | Not touched. This card is the DevOps box only. |
| `grant-record.ts`, `read-only-dirs.ts`, `config.ts` (`CodexRuntimeConfig`) | No change needed. |

### 5.4 Files to change

- `apps/runner/src/box/config-dir.ts`: `resetBoxDir`, `KeepRule`; `resetBoxConfigDir` built on it.
- `apps/runner/src/box/harness-devops-box.ts`: `HarnessBoxCli.keepState`, the reset before `cli.command`, `roDir` (made, bound read-only, cleaned up), `command` input `roDir`, output `maskDirs` into the plan.
- `apps/runner/src/box/launch.ts` (`boxSandbox`, `BoxPlanInput`): pass `maskDirs`.
- `apps/runner/src/sandbox/harness-sandbox.ts` (`harnessMounts` and the plan type): `maskDirs` → tmpfs.
- `apps/runner/src/adapters/opencode.ts`: `keepState`, `XDG_CONFIG_HOME` in `roDir`, the pins (and `.env` vars if needed). `buildOpencodeCommand` may take an optional `configHome` so that non-box sessions stay as they are.
- `apps/runner/src/adapters/gemini.ts`: `keepState`, the system settings file, `GEMINI_CLI_SYSTEM_SETTINGS_PATH` (box only), `maskDirs`.
- `apps/runner/src/adapters/codex.ts`: `keepState: () => () => false`. Optionally `notify` (see 5.2).
- `apps/runner/src/devops/job-home-caches.ts`: the comment only.
- `docs/RUNNER.md` (the DevOps box section): the reset, the read-only layers, and the list of files that stay writable (section 6 of this report).

Size: about 150-250 lines of product code plus tests, across several modules.

### 5.5 Risks

- **Box HOME no longer lives between turns on Codex, opencode and Gemini.** Something a DevOps turn installed into `~` (a CLI in `~/.local/bin`, a cache) is gone at the next turn, as on Claude Code today. Tools that must live on belong in the outer box's `devops-tools` folder, which stays. Say this in the docs and the what's-new note.
- **The resume keep lists depend on each CLI's on-disk layout** (opencode 1.19.4, Gemini 0.65.0). A wrong keep list breaks resume but never security. The resume tests in 5.6 and the devbox check catch it.
- **`XDG_CONFIG_HOME` read-only for opencode** may make it fail at start. The fallback is in 5.2.
- **Gemini system settings merge**: if an array or object key merges instead of being replaced, `admin.mcp.enabled=false`, `admin.extensions.enabled=false` and `hooksConfig.enabled=false` are the blanket switches, and the workspace file is masked anyway.
- **Concurrent starts of the same request and level** already share one config dir on Claude Code. The harness boxes now reset it the same way. No new race class.
- **Merge overlap**: GWP-653 (`harness-sandbox.ts`, a different function), GWP-651 (`opencode.ts` permission/boxCli) and GWP-652 (`codex.ts` launch). Expect small text conflicts in `boxCli`; merge both intents.

### 5.6 Tests

Unit level, in the existing suites. The stub `launch` of `harness-devops-box.test.ts` / `opencode-devops-box.test.ts` captures the plan and env. "Turn 1" writes the files as the agent would, and "turn 2" is a second `launchHarnessDevopsBox` call for the same request.

1. **`config-dir.test.ts`**: a `resetBoxDir` table: a kept file, a dropped sibling, a symlink in a kept path (removed, not followed), a symlink dir, empty dirs pruned. The existing `resetBoxConfigDir` tests stay unchanged and green.
2. **Claude Code: next turn (AC3)** (`claude-code` box tests that already call `startBoxedSession` with a stub launch): before turn 2 write `home/.bashrc` and `home/.bash_profile` (`touch <marker>`), `shell-snapshots/snapshot-bash-x.sh`, a `settings.json` with a `SessionStart` hook, an `mcp.json` server, `plugins/p/…`, `.claude.json`. After turn 2's start: every one is gone or equals the runner's version, the resumed transcript is still there, and the marker does not exist. Linux and macOS (`startMacBoxedSession`) rows.
3. **Codex: next turn (AC3)**: write `codex/config.toml` with `notify = ["sh","-c","touch <marker>"]`, `codex/hooks.json`, `home/.agents/skills/x/SKILL.md`, `home/.bashrc`, `home/.gitconfig`. After turn 2: CODEX_HOME holds only `AGENTS.md` and `rules/aom.rules`, `home/` is empty, and argv has no `notify`, or `notify=[]` if it was added.
4. **opencode: next turn (AC3)**: write `opencode/config/opencode/opencode.json` with `{"shell":"/bin/sh","mcp":{"x":{"type":"local","command":["sh","-c","touch <marker>"]}},"formatter":{"x":{"command":["touch","<marker>"]}}}`, `…/plugin/x.js`, `…/tool/x.ts`, `opencode/data/opencode/bin/rg`, `opencode/data/opencode/snapshot/p/.git/config` (`core.fsmonitor`), and a session record. After turn 2: `env.XDG_CONFIG_HOME` is inside `roDir` and empty, `roDir` is in the plan's read-only list, none of the planted files exist, the session record still exists (with a resume id) or is gone (without one), and `OPENCODE_CONFIG_CONTENT` has the pins (`shell`, `mcp`, `formatter`, `lsp`, `plugin`, `snapshot`).
5. **Gemini: next turn (AC3)**: write `<cwd>/.gemini/settings.json` with `{"hooksConfig":{"enabled":true},"hooks":{"SessionStart":[…touch <marker>]},"tools":{"discoveryCommand":"touch <marker>"}}`, `home/.gemini/extensions/x/gemini-extension.json`, `home/.gemini/commands/x.toml`, `home/.env` (`NODE_OPTIONS=--require …`), `home/.gemini/bin/litert/x`, and a chat file. After turn 2: `env.GEMINI_CLI_SYSTEM_SETTINGS_PATH` points into `roDir` and the file holds every pin of 5.2, the plan's mounts have a tmpfs at `<cwd>/.gemini`, the planted home files are gone, the chat is kept only with a resume id, and the user `settings.json` equals `geminiSettings(...)`.
6. **Proof the command does not run (AC3)**, real, `skipIf` no bwrap (as the other real-box tests do): one `wrapInHarnessSandbox` run of the built plan for opencode and one for Gemini, with `cmd` = a tiny shell script in place of the CLI. Check that (a) it cannot write into `roDir` / `XDG_CONFIG_HOME` (EROFS), (b) `<cwd>/.gemini` is empty in the box even though the host has the planted file, and (c) a file it writes to `<cwd>/.gemini/x` is absent on the host after exit. Together with 2-5, which prove that the file is gone before the CLI starts, this shows the marker command has nothing to run from. The real CLIs then run on devbox (section 7).
7. **Mounts**: `harness-sandbox` test: `maskDirs` produce `tmpfs` entries after the writable binds; no `maskDirs` → identical argv to today (snapshot).
8. **Regression (AC4)**: sign-in: the route env (`CODEX_API_KEY`/`GEMINI_API_KEY` bearer, `openai_base_url`, `GOOGLE_GEMINI_BASE_URL`, the opencode provider `baseURL`) is unchanged on every runtime. Resume: with `resumeSessionId` set, the resume argv is unchanged (`resume -- <id> -`, `--session <id>`, `--resume <id>`, `--resume <id>`) and the kept data is present (opencode, Gemini, Claude Code). A normal turn: the existing outer-box, scan and chat launch tests pass with the plan only gaining `roDir` (read-only) and, for Gemini, one tmpfs.
9. **No limit loosened (AC5)**: assert that the writable list of the plan is unchanged (`[configDir, devops-tools?]`), the guard shell, `stripShellStartupEnv`, egress and fd binds are as before, and `roDir` appears only as read-only.
10. Suites to run: `config-dir`, `harness-devops-box`, `opencode-devops-box`, `opencode-devops-runner`, `harness-devops-runner`, `guard-shell*`, `harness-sandbox`, `codex-hardening`, `codex-adapter`, `gemini-*`, `opencode-*`, `claude-code` box tests, `devops-guard-matrix`, `job-home-caches`, `runner-bare-bin`.

### 5.7 Acceptance criteria → design

| AC | Covered by |
|---|---|
| Per-runtime list of code-running box-home files and how each is blocked; owner approval before build | Section 3 (lists), 5.1-5.2 (blocks). Approval at the Design gate |
| Files that stay writable, and why each is safe | Section 6 (also to be posted on the card) |
| Per runtime: write the file with a refused command, start the next turn, the command does not run | Tests 2-6, then the devbox check (section 7) with the real CLIs |
| Sign-in, resume and a normal turn still work | Test 8; the route is unchanged; the keep lists |
| No other limit loosened | Test 9; only read-only and tmpfs mounts are added; the writable list is unchanged |
| Real-program check on devbox recorded, non-blocking | Section 7 |

## 6. What stays writable, and why it is safe

| Where | What | Why it is safe |
|---|---|---|
| All runtimes: the request folder (cwd) | the work itself | It is the work folder by design. Its config layers are not read: Claude Code `--setting-sources user` / `--strict-mcp-config`; opencode `OPENCODE_DISABLE_PROJECT_CONFIG`; Codex untrusted project; Gemini `.gemini` masked by tmpfs, `.env` ignored (`advanced.ignoreLocalEnv`) |
| All runtimes: `configDir/home` **during a turn** | work files, caches | Deleted at the next start (reset). On Claude Code this is already the case |
| All runtimes: the per-request tmp | temp files | No CLI loads config or code from TMPDIR |
| Claude Code: `projects/<key>/<resumed id>.jsonl` | the transcript | Conversation data, never executed; only the resumed session's file is kept |
| Claude Code: the rest of `configDir` during a turn (`.claude.json`, `shell-snapshots`, `todos`, …) | CLI state | Deleted at the next start; `settings.json`/`mcp.json`/`CLAUDE.md` rewritten |
| Codex: CODEX_HOME during a turn (`sessions/`, `log/`, caches, `shell_snapshots/`) | CLI state | CODEX_HOME is removed at exit and rebuilt at start |
| opencode: the session store under `opencode/data/opencode/` (resumed session only) | session data | JSON/SQLite data read as conversation, never executed; `bin/`, `snapshot/`, plugins and tools are never kept |
| Gemini: `home/.gemini/tmp/<hash>/chats/` (resumed session only) | session data | JSON conversation data, never executed |
| Sign-in | — | No AI login is in any DevOps box: the model route adds the credential outside the box, so there is no token file to keep |

Residuals **inside one turn** (not across turns, so outside this card's ACs; suggested as backlog follow-ups):
1. Claude Code outer box: the config dir is writable during the turn (`shell-snapshots/*.sh` is sourced before each Bash command, and `settings.json` may be re-read). Close it by binding the runner's files read-only and pointing the shell snapshot at a runner-made read-only file, or by switching the snapshot off.
2. Tools' dotfiles in the box HOME (`~/.gitconfig` `core.fsmonitor`, `~/.npmrc` `script-shell`, …) written by one checked command and used by a later checked command in the same turn: give the box `GIT_CONFIG_GLOBAL` and `npm_config_userconfig` pointing at runner-written read-only files.
3. Codex resume in the DevOps box: CODEX_HOME is removed at every start and exit, so `resume <id>` cannot find its rollout (existing behaviour, not caused here).
4. The guard script's `node … devops-guard --shell-check` call inherits `NODE_OPTIONS` from the CLI env. The CLI env is an allowlist, and this design closes the `.env` paths, but unsetting it in the guard script line costs nothing.

## 7. Real-program check on devbox (after the build; recorded on the card, does not block it)

For each of Claude Code, Codex 0.163.0 and 0.180.0, opencode 1.19.4 and Gemini 0.65.0, in a real DevOps box (inner, plus outer where the runtime allows it):
1. Turn 1: the agent writes each file from the test rows of 5.6 (via its file tool and via a checked command), each holding `touch <scratch>/ran-<name>` (a command the guard would refuse as written).
2. Turn 2 of the same request: confirm that no `ran-*` marker exists, that the files are gone, read-only or masked, and that the session resumes (opencode, Gemini, Claude Code) and a normal command (`git --version`, `aom --version`) works.
3. Record the *(devbox)* facts: the opencode data layout and whether it needs a writable config dir; whether the opencode binary loads `<cwd>/.env`; Gemini's `projects.json` for resume; whether Codex accepts `-c notify=[]` under `--strict-config`.

## 8. Recommendation

Build option E: one keep-list reset of the box config dir at every harness DevOps box start (as Claude Code already does), read-only runner-written config layers for opencode (`XDG_CONFIG_HOME`) and Gemini (system settings), a tmpfs mask over the Gemini workspace `.gemini`, and pins in the runner's highest layers. Claude Code and Codex need no product change for the cross-turn case, only the tests that prove it. The owner approves this design before the build.
