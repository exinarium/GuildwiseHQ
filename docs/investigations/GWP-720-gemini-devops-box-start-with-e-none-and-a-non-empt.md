# GWP-720: Gemini DevOps box: start with `-e none` and a non-empty MCP allow-list; remove pins that have no effect

This is the design for item 3 of GWP-718, a security bug in `apps/runner`. It covers only the Gemini DevOps box. opencode is handled in GWP-719.

**Basis.** The first version was written against `development` at `3cc747a7c`, before GWP-698 and GWP-710 landed. This version was **reviewed against the landed code** at `19e56b8b1`, which includes GWP-698, GWP-710 and GWP-665. See §9 for what changed. The Gemini CLI facts come from its source at tags `v0.65.0` and `v0.74.1`, and each one names its file.

## 1. The question

1. What does the Gemini DevOps box rely on today to keep extensions and MCP servers off? Which of those pins does the CLI actually honour?
2. How does the box get the same argv switches that GWP-710 gave normal sessions (`-e none` and a non-empty `--allowed-mcp-server-names`), so that it never relies on a pin the CLI ignores?
3. Which pins are removed, which stay, and which tests change?

## 2. Findings

### 2.1 The box today (`apps/runner/src/adapters/gemini.ts` at `19e56b8b1`)

`geminiBoxSystemSettings()` (line 177) returns these pins:
- `hooksConfig.enabled: false`
- `hooks: {}`
- `tools.{discoveryCommand: '', callCommand: '', sandbox: false}`
- `mcp: { serverCommand: '', allowed: [] }`
- `mcpServers: {}`
- `admin: { mcp: { enabled: false }, extensions: { enabled: false } }`
- `experimental.gemmaModelRouter` off and `experimental.extensionReloading: false`
- `advanced.ignoreLocalEnv: true`
- `policyPaths: []`

Other relevant code:
- `geminiSettings()` (line 579) is the agent's user settings. It has `mcp: { allowed: [] }` (line 594).
- `geminiBoxSettings()` (line 298) is `mergeSettings(geminiSettings(i), geminiBoxSystemSettings())`.
- **GWP-665 (landed):** `boxCli().command` (line 1570) does not write `geminiBoxSettings` as it is. It writes `mergeUnderPins(readComputerGeminiSettings(<computer's system settings>), geminiBoxSettings(...))`, which keeps the computer's `/etc/gemini-cli/settings.json` under the runner's pins. The same merged JSON goes to both `<roDir>/gemini-system.json` and the read-only `<boxHome>/.gemini/settings.json`. A pin therefore does two jobs here: it sets a value for the CLI, and it **removes the computer's value for that key**. This matters for `policyPaths` (§2.2).
- **GWP-710 (landed):**
  - `GEMINI_NO_MCP_SERVER = 'aom-no-mcp-server'` is exported at line 556.
  - `geminiSessionPins()` (line 562) is `mergeSettings(geminiBoxSystemSettings(), {…, mcp: { allowed: [GEMINI_NO_MCP_SERVER], serverCommand: '' }, …})`.
  - `GeminiCommandInput` has the optional fields `noExtensions?: true` and `allowedMcp?: string[]` (lines 833–835).
  - `buildGeminiCommand` (line 842) emits `-e none` only when `noExtensions` is set, and emits `--allowed-mcp-server-names` only when `allowedMcp` is non-empty. Both switches go right after `--skip-trust` and before `--model=`.
  - Normal sessions (`runPrepared`, line 1981) pass both fields. `boxCli` (line 1601) passes neither.
- The box argv is therefore `-p '' --output-format stream-json --approval-mode yolo --skip-trust --model=<m> --admin-policy <file> [--include-directories …] [--resume <id>]`. It has **no** `-e` and **no** `--allowed-mcp-server-names`.
- `box/devops-launch.ts` and `box/harness-devops-box.ts` do not build or change the Gemini argv. `buildGeminiCommand` has exactly two callers: `boxCli` and `runPrepared`.

### 2.2 What the CLI honours (0.65.0 and 0.74.1, the same in both)

| Pin / switch | Effect | Source |
|---|---|---|
| `admin.mcp.enabled`, `admin.extensions.enabled` (any settings file) | **None.** "Any admin settings from files are ignored": `merged.admin` is rebuilt from the schema defaults and the *remote* admin settings only. | `packages/cli/src/config/settings.ts`, `computeMergedSettings` |
| `mcp.allowed: []` | **None, and misleading.** `getConsolidatedAllowedMcpServers()` intersects the lists of every layer. `isBlockedBySettings` blocks a server only when `allowedNames.length > 0 && !allowedNames.includes(name)`, so **an empty list means no limit**. | `settings.ts`; `packages/core/src/tools/mcp-client-manager.ts` |
| `policyPaths: []` | **No effect on the CLI** (an empty list falls back to `Storage.getUserPoliciesDir()`, that is `<home>/.gemini/policies`). **It does have an effect in the box's settings merge:** it replaces a `policyPaths` from the computer's settings (GWP-665 `mergeUnderPins`). Without it, a computer folder of user-tier policies would be loaded in the box. | `packages/core/src/policy/config.ts` `getPolicyDirectories`; `gemini.ts` `mergeUnderPins` |
| argv `-e none` | **Holds.** `extensions` is `type: 'array', nargs: 1` and is comma-coerced. A single override `none` makes `isEnabled()` false for every extension. | `packages/cli/src/config/config.ts`; `cli/src/config/extensions/extensionEnablement.ts` |
| argv `--allowed-mcp-server-names <n>` | **Holds.** It is `type: 'array', nargs: 1` and comma-coerced, and `allowedMcpServers: mcpEnabled ? (argv.allowedMcpServerNames ?? <settings lists>) : undefined`. The argv value replaces every settings list. | `config.ts` |
| `hooksConfig.enabled: false`, `hooks: {}`, `tools.discoveryCommand/callCommand: ''`, `mcpServers: {}`, `mcp.serverCommand: ''`, `advanced.ignoreLocalEnv: true`, `experimental.*` | Honoured from the user layer, and nothing above that layer outranks them in the box: the workspace layer is masked, and the system file is skipped because it is not root-owned. | GWP-654 and GWP-710 reports |

Two more points:
- In 0.74.1 the settings allow-list is an **intersection** across layers. Another layer with a disjoint list can therefore empty a non-empty list in the runner's file, and an empty list means "no limit". This is one more reason the allow-list must be enforced by argv, not by a file.
- Both switches use `nargs: 1`, so neither one takes the next argument as its value. Both are safe in any position.

### 2.3 Is the box unsafe today?

In practice it is not. These protections hold:
- **The box reset.** `geminiBoxKeepState` keeps nothing except the chats and `projects.json`. A planted `extensions/`, `policies/` or `.env` is gone at the next start.
- **The settings.** `mcpServers: {}` is in the user layer and also drops the computer's servers through `mergeUnderPins`. The workspace `.gemini` is masked.
- **The admin policy.** `geminiBoxPolicy` denies `mcp_*` at the admin tier, which outranks the user tier.

The CLI reads extensions, MCP servers and user policies only at start, so one planted during a turn is never loaded in that turn. Still, the card requires that the box does not *rely* on `admin.*` or on `mcp.allowed: []`. The code comment on `geminiBoxSystemSettings` also claims these pins switch off "MCP servers, extensions", and that claim is false.

## 3. Options

| | Option | Verdict |
|---|---|---|
| A | Add the two switches to the box argv only: `boxCli` passes GWP-710's optional fields (`noExtensions`, `allowedMcp`). | Works, but a future caller can still forget them. |
| **B** | **Make `buildGeminiCommand` always emit `-e none` and `--allowed-mcp-server-names <non-empty list>`.** The input may pass granted names. An empty or missing list becomes the placeholder. | **Chosen.** One place covers every caller, and no caller can opt out. GWP-710 made the fields optional only to keep `boxCli` unchanged, and this card removes that constraint. |
| C | Keep `admin.*` and `mcp.allowed: []` with a "no effect" comment. | Rejected. Nothing needs them: `GEMINI_MIN_VERSION` is 0.65.0, so no older CLI is supported, and both supported versions ignore them. A pin that does nothing reads as a guarantee. |
| D | Make `policyPaths` effective by pointing it at an empty read-only folder in `roDir`. | Not needed. Keep `policyPaths: []` with a comment that says what it really does (it drops the computer's `policyPaths` in the merge; the CLI then reads `<boxHome>/.gemini/policies`, which the reset empties) and what enforces the rule (the reset, plus the admin-tier `--admin-policy`). The signature of `geminiBoxSystemSettings()` stays as it is, and GWP-710's `geminiSessionPins` reuses it. |

## 4. Design

### 4.1 Constant (`gemini.ts`)

Reuse GWP-710's exported `GEMINI_NO_MCP_SERVER` (`'aom-no-mcp-server'`, line 556). Do not add a second constant.

It is a module-level `const` declared below `geminiBoxSystemSettings`. Using it inside a function body is safe at runtime, because the call happens after the module has loaded. For readability, the builder may move the constant (with its comment) above `geminiBoxSystemSettings`. Widen its doc comment from "a normal session" to "any session, normal or DevOps box".

### 4.2 argv (`buildGeminiCommand`)

- Remove `noExtensions?: true` from `GeminiCommandInput`. The switch is now unconditional.
- Keep `allowedMcp?: string[]` and change its doc comment to: "the MCP servers the runner grants this session; absent or empty means none (the placeholder goes on argv)".
- Keep GWP-710's position (right after `--skip-trust`, before `--model=`). Make both switches unconditional:

```ts
const mcpNames = (i.allowedMcp ?? []).map((n) => n.trim()).filter((n) => n && !n.includes(','));
const args = [
  '-p', '',
  '--output-format', 'stream-json',
  '--approval-mode', 'yolo',
  '--skip-trust',
  // GWP-710/GWP-720: no extension loads, whatever a settings file or a planted extension says (admin.extensions.enabled in a
  // file is ignored by the CLI); never an empty allow-list (the CLI reads it as "every server")
  '-e', 'none',
  '--allowed-mcp-server-names', (mcpNames.length ? mcpNames : [GEMINI_NO_MCP_SERVER]).join(','),
  `--model=${i.model}`,
  '--admin-policy', i.policyFile,
];
```

- Keep `--admin-policy <file>` where it is: `runPrepared`'s test hook splices `extraArgs` in front of it.
- Keep `--include-directories` and `--resume` at the end. `harness-devops-box.test.ts` and `gemini-adapter.test.ts` assert that `args.slice(-2)` is `['--resume', id]`.
- `runPrepared` (line 1981): remove `noExtensions: true`. Keep `allowedMcp: [GEMINI_NO_MCP_SERVER]`, or remove it as well, because the result is the same. Keeping it is clearer.
- `boxCli().command` passes nothing for `allowedMcp`, because the box grants no MCP server (`mcpServers: {}` and the `mcp_*` deny in `geminiBoxPolicy`). Add a one-line comment there.

### 4.3 Pins (`geminiBoxSystemSettings`, `geminiSettings`)

`geminiBoxSystemSettings()` after the change:

```ts
return {
  hooksConfig: { enabled: false },
  hooks: {},
  tools: { discoveryCommand: '', callCommand: '', sandbox: false },
  mcp: { serverCommand: '', allowed: [GEMINI_NO_MCP_SERVER] },
  mcpServers: {},
  experimental: { gemmaModelRouter: { enabled: false, autoStartServer: false }, extensionReloading: false },
  advanced: { ignoreLocalEnv: true },
  // no effect on the CLI by itself (0.65.0 and 0.74.1: an empty list falls back to <home>/.gemini/policies, which the box reset
  // empties at every start); kept so that the merge with the computer's settings (mergeUnderPins) drops a policyPaths there
  policyPaths: [],
};
```

- **Removed:** `admin`.
- **Changed:** `mcp.allowed` goes from `[]` to `[GEMINI_NO_MCP_SERVER]`. The CLI honours a non-empty list from a file, and this one matches the argv. In the box merge it also replaces a computer allow-list.
- **Kept with a comment:** `policyPaths: []`. See §2.2 and option D. Removing it would load a computer policy folder in the box. That is a change in behaviour, and the card says the box must not be weakened.
- **Rewrite the doc comment.** It must say:
  - what the argv enforces: `-e none`, `--allowed-mcp-server-names`, `--admin-policy`;
  - what the box reset enforces: `geminiBoxKeepState`, so no extension, policy, command or `.env` survives a start;
  - that `admin.*` was removed and must not be added back, because the CLI ignores admin settings from any file (only remote admin controls count);
  - that `mcp.allowed` is never `[]`, because an empty list means no limit;
  - why `policyPaths: []` stays.

  Name the versions, 0.65.0 and 0.74.1. Correct the sentence "none of them can switch on … MCP servers, extensions".
- **Update the `mergeUnderPins` doc comment** (line 281). It uses "`admin.secureModeEnabled` stays next to the pinned `admin.mcp`" as its example of a recursive merge, and the runner no longer pins `admin`. Use another nested key, for example `security.auth.enforcedType` next to the pinned `security.auth.selectedType`, and say that the computer's `admin` keys pass through and the CLI ignores them.

`geminiSettings()` line 594: change `mcp: { allowed: [] }` to `mcp: { allowed: [GEMINI_NO_MCP_SERVER] }`. GWP-710 left it as `[]` and overrides it only through `geminiSessionPins`. With this change no runner settings function returns an empty `mcp.allowed`. `geminiBoxSettings`, `geminiSessionPins` and `geminiNormalSettings` themselves do not change.

**GWP-710 interaction.** `geminiSessionPins` merges over `geminiBoxSystemSettings()`, so normal sessions also lose `admin` and keep `policyPaths: []`. That is consistent with GWP-710's own RUNNER.md note: "Not relied on: `admin.*` …". No GWP-710 test asserts `admin` or `policyPaths`. Two GWP-710 tests assert what this card changes on purpose; see §6.

### 4.4 Unchanged on purpose

- `geminiBoxKeepState`, `workspaceGeminiDir` and the tmpfs mask.
- `geminiBoxPolicy`, which keeps the `mcp_*` deny at the admin tier.
- `mergeUnderPins` and `readComputerGeminiSettings`. Only the `mergeUnderPins` comment changes.
- The box mounts, the guard shell and `harness-devops-box.ts`.
- GWP-710's home reset and overlays for normal sessions, and GWP-698's session settings files.

### 4.5 Docs (`docs/RUNNER.md`)

- **"Box config files between turns (GWP-654)"** (line 4568). The sentence "the Gemini CLI's system settings (…: hooks, tool discovery and call commands, MCP, extensions and the Gemma server off, …)" becomes:
  - hooks, tool discovery and call commands and the Gemma server are off;
  - `mcpServers: {}` and `mcp.allowed: ["aom-no-mcp-server"]` are set;
  - extensions are off through argv `-e none`, and MCP servers are limited through argv `--allowed-mcp-server-names aom-no-mcp-server` plus the `mcp_*` deny in the admin policy;
  - user policies do not survive the reset;
  - `admin.*` and an empty `mcp.allowed` are not used, because the CLI ignores them (0.65.0 and 0.74.1);
  - `policyPaths: []` only drops the computer's value in the merge.
- **"Pins (GWP-710)"** (line 2020). Say that the DevOps box starts with the same two switches (GWP-720). Remove "`admin.*` … not relied on" or reword it: the pin is gone now.
- Also update the argv list in the "Gemini CLI runtime" section, if it lists the argv.

### 4.6 Files to change

- `apps/runner/src/adapters/gemini.ts`:
  - `GeminiCommandInput` (drop `noExtensions`) and `buildGeminiCommand`;
  - `runPrepared` (drop `noExtensions: true`) and a comment in `boxCli`;
  - `geminiBoxSystemSettings` and its comment;
  - the `mcp.allowed` value in `geminiSettings`;
  - the `mergeUnderPins` comment, and the position and comment of `GEMINI_NO_MCP_SERVER` (optional).
- `apps/runner/test/gemini-adapter.test.ts`, `apps/runner/test/box-config-reset.test.ts`, `apps/runner/test/harness-devops-box.test.ts` and `apps/runner/test/devops-box-same-turn.test.ts`: see §6.
- `docs/RUNNER.md`.

The expected size is about 40 lines of product code and 60–90 lines of tests. This is not a large change.

## 5. Out of scope: the opencode DevOps box (parent card item)

The parent card asks for the same gaps to be checked in opencode's DevOps box. GWP-719 owns that audit. For the record, `docs/RUNNER.md` says the following about the opencode box:
- It already pins `snapshot: false`, `plugin: []`, `mcp: {}`, `formatter: false` and `lsp: false` (`opencodeBoxPins`, asserted by `box-config-reset.test.ts`).
- It gets a read-only `XDG_CONFIG_HOME` in `<configDir>.ro`.
- It resets its config dir at every start.

None of the "pin without effect" gaps found here therefore apply to the opencode box. The tool folder of a shared `$HOME/.opencode` in the box is GWP-719's question.

## 6. Tests and acceptance criteria

| AC | Test |
|---|---|
| The box argv holds `-e none` | `harness-devops-box.test.ts`, Gemini runtime: after `w.start({ devopsBox: true })`, `l.cmd.args[l.cmd.args.indexOf('-e') + 1] === 'none'`. Run it for the inner box, the outer box and chat (the `world(runtime)` levels the file already covers). |
| The box argv holds `--allowed-mcp-server-names` with a non-empty name | Same test. The value after the switch is `GEMINI_NO_MCP_SERVER`, and `value.split(',').every((n) => n.trim().length > 0)`. Also check that `--resume <id>` is still the last pair. |
| No empty `mcp.allowed` and no `admin.*` | `box-config-reset.test.ts`, "Gemini system settings…" (line 186):<br>• `s.mcp` is `{ serverCommand: '', allowed: [GEMINI_NO_MCP_SERVER] }`.<br>• `s.admin` is `undefined`.<br>• `s.policyPaths` stays `[]` (documented, §4.3).<br>• Rename the test: it must not claim that settings switch off MCP or extensions.<br>Add a guard test that walks `geminiBoxSystemSettings()`, `geminiBoxSettings(...)`, `geminiSessionPins()`, `geminiNormalSettings(...)` and `geminiSettings(...)`, for both auth types and both `noInteractiveShell` values. At any depth there is no key named `admin`, and no `allowed` value is an empty array.<br>`harness-devops-box.test.ts` (the Gemini branch around line 322) checks the file the box actually wrote. Add: `user.admin` is undefined and `user.mcp.allowed` is the placeholder. |
| `buildGeminiCommand` never emits an empty list | `gemini-adapter.test.ts`, "the Gemini command":<br>(a) with no `allowedMcp`, with `allowedMcp: []` and with `['', ' ']`, the value is the placeholder;<br>(b) with `['a', 'b']` the value is `a,b`;<br>(c) `-e none` is present for `auth: 'login'` and for `auth: 'key'`.<br>Update the exact `toEqual` argv (around line 230) to the new argv. |
| **The GWP-710 tests this card changes on purpose** | `gemini-adapter.test.ts`:<br>• Line 2219, "the DevOps box command is unchanged: no -e and no allow-list on argv unless asked": **rewrite it.** Without the optional fields, the command holds `-e none` and `--allowed-mcp-server-names aom-no-mcp-server`. `allowedMcp: []` gives the placeholder, not a missing switch. Rename it, for example "every Gemini command starts with -e none and a non-empty allow-list".<br>• Line 2198, `expect(geminiBoxSystemSettings()).toMatchObject({ mcp: { allowed: [] } })`: change it to `[GEMINI_NO_MCP_SERVER]`.<br>• Line 2196 (every box pin key is in the session pins) stays as it is. |
| **The GWP-665 test this card changes on purpose** | `devops-box-same-turn.test.ts:596`, `expect(m.admin.mcp).toEqual({ enabled: false })`: the runner no longer pins `admin`. Assert that the computer's `admin` passes through unchanged (the CLI ignores it from files), for example `expect(m.admin).toEqual(computer.admin)`. Add one case: a computer `policyPaths: ['/x']` and `mcp: { allowed: [] }` become `[]` and `[GEMINI_NO_MCP_SERVER]` after `mergeUnderPins`. |
| Normal sessions keep `-e none` and the allow-list (GWP-710) | GWP-710's tests at lines 2094 and 2216–2217 stay green. Also check the macOS `macLaunch` path once (it uses the same `runPrepared` path). |
| `geminiSettings` | Update the `mcp.allowed` assertion in `gemini-adapter.test.ts` (around line 290; search for `allowed`) from `[]` to `[GEMINI_NO_MCP_SERVER]`. |
| Tests of GWP-654, GWP-698 and GWP-710, and the full `apps/runner` suite | Run `box-config-reset.test.ts`, `harness-devops-box.test.ts`, `devops-box-same-turn.test.ts`, `gemini-adapter.test.ts`, `gemini-stream-parser.test.ts` and `opencode-devops-box.test.ts`, then the full unit suite. |
| Real CLI on devbox (does not block the card) | After the build and outside a shift, with `AOM_GEMINI_REAL_BIN` set to 0.65.0 and then to 0.74.1:<br>1. Start a Gemini DevOps box.<br>2. Check that the CLI's debug output lists no extension and no MCP server.<br>3. Check that stderr has no unknown-argument error for `-e` or `--allowed-mcp-server-names`.<br>4. Optionally, add `mcpServers.x` with a marker command to a debug copy of the settings, and check that no marker appears.<br>Note the result on the card. |

## 7. Risks

- **An exact argv comparison elsewhere.** Search `test/` for `toEqual([` on Gemini args and for snapshots. The GWP-710 test that asserts the box command is "unchanged" (§6) must be updated on purpose, because this card changes the box argv.
- **The placeholder collides with a real server name.** No runner path configures an MCP server for Gemini: `mcpServers: {}` is set everywhere, and `grantedMcp` exists only in `claude-code.ts`. The name is specific to the runner.
- **A computer's `admin` keys now reach the box file.** Before this change, the pinned `admin.mcp` and `admin.extensions` overwrote them. The CLI ignores `admin` from every file, so nothing changes in behaviour.
- **A future CLI honours `admin.*` from files.** Adding the pins back would then be harmless, but nothing needs them, because the argv covers the same rules.

## 8. Assumptions about unlanded dependencies (all checked against `19e56b8b1`)

1. GWP-710 adds `-e none` and the allow-list inside `buildGeminiCommand` through optional `GeminiCommandInput` fields. **Holds** (`noExtensions`, `allowedMcp`, lines 833–859). They are placed after `--skip-trust`, and that position is kept.
2. GWP-710's placeholder is `aom-no-mcp-server`, as an exported constant. **Holds** (`GEMINI_NO_MCP_SERVER`, line 556).
3. GWP-710's `geminiSessionPins` merges over `geminiBoxSystemSettings()` and does not rely on `admin` or `policyPaths`. **Holds.** Two GWP-710 tests assert the old box behaviour (`mcp.allowed: []`, no `-e` on the box argv), and §6 names both.
4. GWP-698 does not change `boxCli` or `geminiBoxSystemSettings`. **The premise holds** (GWP-698 changed neither), **but the landed `boxCli` is not the one the design assumed.** GWP-665 added `mergeUnderPins` (§9).

## 9. Revision after the dependencies landed

What changed against the first version, and why:
- **`policyPaths: []` stays, with a comment. It is no longer removed.** GWP-665 merges the computer's `/etc/gemini-cli/settings.json` under the box pins (`mergeUnderPins` in `boxCli`). A pinned key replaces the computer's value. Removing `policyPaths: []` would let a computer `policyPaths` reach the box, so the CLI would load that folder of user-tier policies instead of the box home's folder, which the reset empties. That weakens the box, and the card forbids that. The pin has no effect on the CLI by itself, and the new comment says so and states what it actually does. The guard test checks only that `allowed` is never empty; it no longer requires `policyPaths` to be non-empty.
- **`noExtensions` is removed from `GeminiCommandInput`, and `runPrepared` stops passing it.** The switches stay at GWP-710's position. The constant `GEMINI_NO_MCP_SERVER` is reused.
- **Tests that change on purpose, now named:** GWP-710's "the DevOps box command is unchanged" test (`gemini-adapter.test.ts:2219`), its `geminiBoxSystemSettings()` `mcp.allowed: []` assertion (line 2198), and GWP-665's `m.admin.mcp` assertion (`devops-box-same-turn.test.ts:596`).
- **Docs:** the `mergeUnderPins` comment uses `admin` as its example and must change. The RUNNER.md paragraph is at line 4568, and GWP-710's "Pins (GWP-710)" paragraph at line 2020 is updated as well.
