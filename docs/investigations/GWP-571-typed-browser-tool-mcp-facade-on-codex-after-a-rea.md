# GWP-571: Typed browser tool (MCP facade) on Codex, behind a real-program gate

Base: `081e77a82` (origin `development`). Runner code under `apps/runner`.

## The question

Can the runner's typed browser tool (`aom browser-mcp`, served by `browser/mcp.ts` and `browserMcpServer` in
`aom/aom-cli.ts`) be offered on the Codex runtime under the approval policy and sandbox the runner already uses for
Codex, with no setting loosened? If it can, how is it wired so that roles, schema and refusals match Claude Code exactly?
If it cannot, the card ends with the finding and nothing ships.

The gate needs the real `codex` binary. This design workstation has none (`which codex` finds nothing). So this report
says what to check, how to check it, what result I expect, and what to build if the gate passes. The gate is the first
build step. If it fails, the build stops.

## Findings

### 1. Codex runs in three sandbox modes today, and a tester can reach two of them

| Mode | When | Codex settings today (unchanged by this card) | Where an MCP child Codex starts would run |
| --- | --- | --- | --- |
| **Harness box** | Linux and WSL2 by default (`sandboxKind() === 'harness'`) | `buildCodexHarnessCommand`: `approval_policy=never`, `sandbox_mode=danger-full-access` *inside* the runner's bubblewrap box. Network only through the egress proxy. The IPC socket's folder is bound (`harnessSpec`, `ipcSocket`). | Inside the runner's box, like the `aom` the shell runs today (the box needs no `aom` allow rule: `codexRules(..., harness=true)`). |
| **Native profile** | macOS by default, or `runtimes.codex.sandbox: "native"` on Linux | `buildCodexCommand`: `approval_policy=never`, `default_permissions=aom`, `permissions.aom` with `network.enabled=false`, no `sandbox_mode`. `aom` runs outside the sandbox through the execpolicy rule `prefix_rule(["aom"], allow)`. | Expected: **outside** Codex's sandbox. Codex wraps its shell tool, not stdio MCP servers. GWP-524 section E says so for macOS, and third-party write-ups agree. OpenAI's docs say nothing about it, so the gate must check it. |
| **Runner Seatbelt box** | macOS, path-limited edit roles only | `buildCodexHarnessCommand` inside `launchMacScopedBox` | Not reachable for a browser role. `isPathLimitedEdit` is false for the tester and for any role with `browser`, so a Codex tester on macOS always runs in the native profile. |

So the real cases are: **Linux tester → harness box**, and **macOS tester → native profile**.

The card brief says "the harness path uses danger-full-access; that is NOT an option for this tool". To be precise: the
harness command is the runner's *current* Codex setting on Linux, and adding an MCP entry to it changes nothing else.
What is forbidden is moving a native-profile session onto the harness command or onto `danger-full-access` to make the
tool work. Each mode is gated against its own current settings.

### 2. Approval: `approval_policy=never` alone does not let an MCP call run

- `codex exec` with `approval_policy=never` cancels MCP tool calls ("user cancelled MCP tool call", openai/codex#24135
  on 0.130), or refuses them before dispatch ("MCP tool call requires approval, but approval policy is never", seen on
  0.160; both strings are in the 0.163.0 binary).
- In Codex 0.163.0 the fix is **per server or per tool**, inside the `mcp_servers.<name>` table:
  `default_tools_approval_mode` or `tools.<tool>.approval_mode`, with values `auto | prompt | writes | approve`. Both are
  accepted by `--strict-config` on 0.163.0. Top-level `mcp_approval_policy`, `trusted_mcp_servers` and similar keys are
  refused as unknown.
- A Codex PR says that in `auto` mode a custom tool *without* annotations skips the approval path. Our tool has no
  annotations (`browser/mcp.ts`). So the zero-key config may already work, and the gate tries it first.

**My reading:** `tools.browser.approval_mode = "approve"` on the runner's own `aom_browser` server is the Codex form of the
allow rule `mcp__aom_browser__browser` that Claude Code shifts already get (`claude-code.ts` around line 2522). It does
**not** widen `approval_policy`, `sandbox_mode`, the permission profile, network or write grants, and it is no bypass
flag. Whether that counts as "not loosened" is the owner's call. I asked it as a non-blocking question on the card
(recommended: parity; ship for every mode that passes). Until it is answered, the builder treats the gate as passing only
if (a) the call runs with no approval key, or (b) the owner has said the per-tool key is parity.

### 3. Reaching the runner from the MCP child

- `aom browser-mcp` needs `AOM_IPC_URL`, `AOM_SHIFT_TOKEN` (or the env-file pointer `AOM_SHIFT_ENV_FILE`),
  `AOM_SHIFT_ID`, and in the box `AOM_IPC_SOCKET`.
- Codex starts a stdio MCP server with a **filtered** environment: its defaults (HOME, PATH, USER, TMPDIR, LANG, ...),
  plus `env` (values written in config) and `env_vars` (names forwarded from Codex's own environment).
- The codex process already has those variables. `codexProcessEnv` / `agentEnv(shellEnv, ...)` copies the session env,
  which holds `AOM_*` (types.ts line 140).
- **Recommended:** forward by name with `env_vars = ["AOM_IPC_URL", "AOM_IPC_SOCKET", "AOM_SHIFT_TOKEN", "AOM_SHIFT_ID",
  "AOM_SHIFT_ENV_FILE"]`. Then the token never appears in argv (`-c` values show in `ps`) or in any file, matching
  Claude's "never the token itself".
- Do **not** reuse Claude's `/bin/sh -c 'cd <dir> && AOM_SHIFT_ENV_FILE=... exec aom browser-mcp'`. Inside the harness
  box the session env folder is not bound (only `claude-code.ts` binds it), so the pointer alone would fail there.
  Binding it would be a new read grant. Fallback if `env_vars` is refused by 0.163.0's `--strict-config`: stop and record
  it. Do not add a bind or put the token into `env`.
- Native profile: if Codex does sandbox the child (`network.enabled=false`), `connect()` fails with EPERM (codex.ts line
  289, the same reason `aom` needs its allow rule). Then the native mode **fails the gate**. The fix would be a network or
  socket grant, which is forbidden.
- Harness box: the child is in the same box as the shell's `aom`, which works today. The shell's shim masks `auth.json`
  for shell commands only. A child Codex starts directly is not masked, so it can read the login. That matches Claude Code
  (MCP servers and hooks run with the runner user's rights, docs/RUNNER.md "Security"). The child is the runner's own code
  with fixed argv, and the model controls only the JSON arguments, which `browserCallParams` and the IPC check.

### 4. Roles and refusals are already shared; only the wiring is per adapter

- **Who gets the tool:** `typedBrowserTool` (supervisor.ts line 1238). It requires a card shift whose agent is not
  DevOps and has `permissions.browser`, `aom browser` available, `adapter.browserMcp === true`, and the runner config
  `browserMcp` naming the runtime and model. The adapter then receives `ShiftStartInput.browserMcp`. This is
  runtime-independent, so if Codex reads the same input the same way as Claude Code (`input.browserMcp &&
  !input.agent.isDevops`), the role set is identical by construction.
- **Refusals:** all in `browser/params.ts` (`browserCallParams`) → IPC `browser` rpc → `browser/service.ts`, `scope.ts`
  and `rpc.ts`. The facade (`BrowserMcpServer` and `browserMcpServer(ctx)`) is the same process on both runtimes:
  `[...selfCommand('aom'), 'browser-mcp']`. Nothing Codex-specific is needed or allowed.
- **Progress:** `CodexStreamParser` already maps `mcp_tool_call` items to `mcp__<server>__<tool>` (GWP-524 findings), so
  calls show as `mcp__aom_browser__browser`, as on Claude.
- **Config switch:** unchanged. `browserMcp.runtimes` must list `codex` (off by default). Before this card,
  `browserMcpIgnored` warns that Codex cannot serve the tool.

### 5. macOS browser box (GWP-523)

The facade is only an IPC client. Where the runner runs Chromium (the sandbox-exec box on macOS, the existing box on
Linux) is the browser service's concern and does not change here. Requirement 4 is met if `aom browser` works on that
machine, which is already the `tool.available` gate.

## Options

| | A. MCP entry via `-c mcp_servers.aom_browser=...` in both Codex command builders (recommended) | B. Write a `config.toml` into the session's own `CODEX_HOME` | C. Keep `aom browser` only |
| --- | --- | --- | --- |
| Fits the adapter | Yes: every per-session setting already travels as `-c` (codex.ts header) | Second config source; in the harness box `own.dir` is writable by the agent | n/a |
| Tamper surface | argv the runner builds; the agent cannot change it | The agent could edit it before a resume | none |
| Token exposure | names only (`env_vars`) | same | none |
| Parity with Claude | one server, one approval for one tool | same | no typed tool |

**A.** C is the outcome if the gate fails.

## Recommendation and design

### Step 0: the gate (binding; do it before any wiring is merged)

Add an **opt-in real-binary test** in the style of `test/codex-real.test.ts` (`AOM_CODEX_REAL_BIN`, fake Responses API
on localhost, no tokens, no login): `test/codex-browser-mcp-real.test.ts`, skipped without the variable. Per mode it
runs a real `CodexAdapter.start` tester shift with `browserMcp: true`:

1. A fake API. The first response reads the request's `tools` list, finds the tool whose name contains `aom_browser`
   (Codex's exposed name; take it from the request, do not hard-code it), and returns a `function_call` to it with
   `{"op":"status"}`. Later responses return a plain `done` message.
2. A real `IpcServer` with a registered shift whose `rpc` answers `browser` with a fixed text. Use the `world()` fixture
   from `browser-mcp.test.ts` with a `BrowserService` and fake page, so `open http://127.0.0.1:5173/` returns the page.
3. Assert: an `mcp_tool_call` item completed with the fixed text; no "cancelled" or "requires approval" text in the
   JSONL; the argv still has exactly today's overrides plus one `mcp_servers.aom_browser=...` entry (compare with the same
   shift with `browserMcp` off).
4. Run it twice per mode: **config A** without any `approval_mode` key, **config B** with
   `tools.browser.approval_mode="approve"`.
5. Modes: Linux harness box (default; needs bubblewrap, like `codex-harness-real.test.ts`), Linux native
   (`sandbox: 'native'`) and macOS native (on a real Mac, by the tester or DevOps).

If the builder's sandbox cannot run the real binary, ask DevOps with `aom devops` to run exactly this test file with
`AOM_CODEX_REAL_BIN` set, and post the output.

**Record on the card** (`aom comment`): `codex --version`, the mode, the exact `-c mcp_servers.aom_browser=...` value and
the other overrides (from the test's argv dump), which config (A or B) ran the call, and the result. Then:

- A mode where neither A nor B runs the call (cancelled, refused, EPERM on the socket, `env_vars` refused by
  `--strict-config`) **fails**. Its fix would loosen something.
- Every mode fails, or B is needed and the owner rules per-tool approve as loosening: **stop**. Merge nothing. Revert any
  wiring on the branch so only the gate test and this report remain. If the owner prefers, drop the gate test too. Hand
  off with the finding.
- Some modes pass: follow the owner's answer to the open question. Recommended: ship for passing modes only, through the
  capability getter below. The failing modes keep `aom browser`.

**Expected:** Linux harness box passes (with B, possibly A). macOS native passes if Codex leaves stdio MCP servers
unsandboxed, as reported; the Mac run decides.

### Files and modules (if the gate passes)

**`src/adapters/codex.ts`**

```ts
import { BROWSER_MCP_SERVER, BROWSER_MCP_TOOL_NAME } from '../browser/mcp.ts';

/** Variables the typed tool's child gets from the codex process, by name: never a value in argv. */
export const CODEX_BROWSER_MCP_ENV_VARS = ['AOM_IPC_URL', 'AOM_IPC_SOCKET', 'AOM_SHIFT_TOKEN', 'AOM_SHIFT_ID', SHIFT_ENV_POINTER] as const;

/**
 * The typed browser tool's `mcp_servers.aom_browser` table (docs/RUNNER.md "Typed tool"): the runner's own
 * `aom browser-mcp`, the same program Claude Code starts. Its one tool is approved by name; approval_policy,
 * the sandbox and every grant stay as they are. Pure; unit tested.
 */
export function codexBrowserMcpServer(cwd: string): Record<string, unknown> {
  const [command, ...args] = [...selfCommand('aom'), 'browser-mcp'];
  return {
    command,
    args,
    cwd,                                   // the session's own CODEX_HOME dir (never the worktree)
    env_vars: [...CODEX_BROWSER_MCP_ENV_VARS],
    enabled_tools: [BROWSER_MCP_TOOL_NAME],
    startup_timeout_sec: 30,               // tsx start from source is slow
    tool_timeout_sec: 120,                 // a browser op may wait 60 s (clamp) plus the rpc
    tools: { [BROWSER_MCP_TOOL_NAME]: { approval_mode: 'approve' } }, // only if the gate needed config B
  };
}
```

- `CodexCommandInput` and `CodexHarnessCommandInput` get `browserMcp?: Record<string, unknown>`. Both builders push
  `[`mcp_servers.${BROWSER_MCP_SERVER}`, input.browserMcp]` **after** the existing overrides when it is set. Nothing else
  changes. `tomlValue` already writes nested inline tables. Check that `-c mcp_servers.aom_browser={...}` parses under
  `--strict-config` in the gate.
- `CodexAdapter`: replace "no capability" with a getter (types.ts declares `readonly browserMcp?: true`, so a getter
  fits):
  ```ts
  /** The typed browser tool, in the sandbox modes that passed the real-binary check (docs/RUNNER.md). */
  get browserMcp(): true | undefined {
    return this.sandboxKind() === 'harness' /* && native if the gate passed there */ ? true : undefined;
  }
  ```
  Encode exactly the modes that passed: `'harness'` only, `'native'` only on the platforms that passed, or all.
- `start()`: compute `const typed = input.browserMcp === true && !input.agent.isDevops && this.browserMcp === true;`
  and pass it on:
  - `runHarness(input, { ..., browserMcp: typed })` → `runHarnessIn` → `cmdFor` → `buildCodexHarnessCommand({ ...,
    ...(o.browserMcp ? { browserMcp: codexBrowserMcpServer(own.dir) } : {}) })`. This covers the Seatbelt branch through
    the same `cmdFor` (not reachable for browser roles, but consistent).
  - `startProfiled(...)` → `buildCodexCommand({ ..., browserMcp })` the same way.
  - `startCeo`, `startChat` and the chat paths: never (`ChatStartInput` has no `browserMcp`, and the CEO has no
    browser).
- No change to `codexRules` (the execpolicy is for shell commands), `codexPermissions` or `codexFilesystem`, the probe,
  or `buildCodexHarnessCommand`'s other overrides. The `aom` allow rule stays, so `aom browser` keeps working
  (requirement 5).

**Not changed:** `browser/mcp.ts`, `browser/params.ts`, `service.ts`, `rpc.ts`, `scope.ts`, `aom-cli.ts`,
`claude-code.ts` (behaviour), `supervisor.ts`, `config.ts`, `mcp/plugins.ts` (`mcpConfigFor` is for plugin servers;
the typed tool is not one).

### Data model and API

No protocol, server or config-schema change. The `browserMcp` runner config already takes `"codex"` in `runtimes`.
After this card, `browserMcpIgnored` stops warning for Codex in the modes that passed.

### Tests (all unit tests, plus the opt-in real-binary gate)

1. **`test/codex-adapter.test.ts`** (or a new `codex-browser-mcp.test.ts`):
   - `buildCodexCommand` and `buildCodexHarnessCommand` with `browserMcp` add exactly one `-c
     mcp_servers.aom_browser=...`. Without it, argv is byte-identical to today's. Snapshot the TOML value: command,
     args ending in `browser-mcp`, `env_vars` names, `enabled_tools`, no `AOM_SHIFT_TOKEN` *value* anywhere in argv.
   - `CodexAdapter.start` through the existing fake launch hooks (`host.launch`, `extraArgs`): a tester shift with
     `browserMcp: true` gets the entry. The same shift with `browserMcp` absent, a DevOps agent (refused anyway), a
     chat and a CEO turn get none. The getter is `true` or `undefined` per mode as decided by the gate.
   - The overrides `approval_policy`, `default_permissions`, `permissions.aom` (with `network.enabled=false`) and
     `sandbox_mode` are equal with the tool on and off.
2. **`test/browser-mcp-switch.test.ts`**: a "roles" table over `BUILTIN_ROLES`: `typedBrowserTool(msg, ...)` with a
   Claude Code adapter and with a Codex adapter whose getter is true gives the same answer per role (only browser roles,
   never DevOps). Then the Codex adapter's argv carries the entry exactly when Claude's `mcp.json` carries
   `aom_browser`. `browserMcpIgnored` no longer lists `codex` in a passing mode.
3. **Shared refusal test (AC 4)** in `test/browser-mcp.test.ts`: a `describe.each` over the two wirings, `claude-code`
   (`browserMcpServerEntry(dir, env)`) and `codex` (`codexBrowserMcpServer(dir)`, its env built from the forwarded
   names). For each, **spawn the child the wiring names**. Claude: `/bin/sh -c ...` with an env file written by the test
   in the 0600 layout `issueShiftCredential` uses. Codex: `command` + `args` in `cwd`, env = only the `env_vars` names
   taken from the `world()` shift's env. Then speak newline JSON-RPC (`initialize`, `tools/list`, `tools/call`) to the
   `world()` IPC. Same cases for both: refused URL (`http://example.org/`, `file:///etc/passwd`), refused action
   (unknown op `hover`, `open` without URL, `timeout 0`), a shift not set up for the browser (the "role without browser
   access" case at the runner side), and a valid `open` and `status`. Expect results equal across wirings and equal to
   `aom browser`. Also assert `tools/list` returns the same `browserToolSchema()` and `browserToolDescription()` for both.
   The role case "no tool at all" is covered by test 2.
4. Existing: `browser-mcp.test.ts`, `browser-mcp-switch.test.ts`, `codex-adapter.test.ts`, `codex-hardening.test.ts`,
   `codex-resume.test.ts`, `codex-shield.test.ts` must pass unchanged. The `*-real` files are opt-in.

### Docs

- `docs/RUNNER.md` line ~600 (`browserMcp` config): Codex can be listed, in the modes that passed.
- "Typed tool (MCP facade)" (~3558): "only Claude Code for now" becomes "Claude Code, and Codex in <modes>". Add a
  **Codex** bullet: `-c mcp_servers.aom_browser={command, args, cwd, env_vars, enabled_tools, tools.browser.approval_mode}`;
  `approval_policy=never`, the permission profile (native) or the harness box command unchanged; the token is forwarded
  by name, never written; Codex starts the child outside its own sandbox (native) or inside the runner's box (harness).
  Give the Codex version the gate ran on.
- "Codex CLI runtime" (~1906 table, "MCP servers | granted per role | none"): add "the typed browser tool only (runner's
  own server)". Line ~1913 still lists "roles with `browser` (the tester)" among the refused roles, but shared
  `runtimeRoleProblem` no longer refuses browser roles (runtimes.ts line 232). Correct that sentence while editing.
- `docs/investigations/GWP-524-...md` section E and "Out of scope": Codex now gets the typed tool (GWP-571), under which
  settings, and the gate outcome per mode.

## How each acceptance criterion maps

| Criterion | Design | Evidence |
| --- | --- | --- |
| Card records the real-program check | Step 0 gate test + `aom comment` with version, exact `-c` value, overrides, config A/B, outcome per mode | Card thread |
| Loosening needed → stop, no wiring merged | Step 0 decision rules; revert wiring | Branch diff holds only gate test and report |
| Codex tester sees and uses the tool, no prompt | Entry in both builders; per-tool approve only if needed | Gate test (fake API) + tester real run Linux and Mac (test plan 3–4) |
| Same refusals on both adapters | One program (`aom browser-mcp`), shared `browserCallParams` and service; spawn-both-wirings test | Test 3 |
| Roles without the tool on Claude don't get it on Codex | Same supervisor gate; same `input.browserMcp && !isDevops` in the adapter | Tests 1, 2 |
| `aom browser` still works on Codex | `codexRules` / profile / harness box untouched | Existing codex tests + tester run (test plan 5) |
| Existing browser-mcp, switch and Codex tests pass | Additive changes only; argv byte-identical when off | Test 4 |
| Backlog item released with this card | BA or finalize | n/a for build |

## Risks and traps

1. **The gate is binding.** No `sandbox_mode`, `approval_policy`, network, socket or write grant, `--dangerously-*`
   flag, or bind of the session env folder into the box may be added to make it pass. Do not move a native-profile
   session onto the harness command for this tool.
2. **`--strict-config`.** An unknown key fails the whole session start. Every key of the table must be checked by the
   gate on 0.163.0 (`env_vars`, `cwd`, `enabled_tools`, `tool_timeout_sec`, `startup_timeout_sec`, `tools`). Drop the
   timeouts rather than fail if one is refused, and say so on the card.
3. **Tool name.** Codex may expose the tool to the model under a qualified name. Read it from the fake API's request; do
   not hard-code it. The stream parser's progress name stays `mcp__aom_browser__browser`.
4. **Lazy start.** Codex may start an optional stdio server on first use (`features.mcp_lazy_stdio_startup`). The first
   call then pays the start time (hence `startup_timeout_sec`). Do not set `required = true`: a failed start must not
   fail the shift, since `aom browser` still works.
5. **Not masked in the harness box.** The child can read files the shell's shim hides (the login). This is accepted
   because it is the runner's own fixed program, as on Claude Code. The facade must keep reading no files and taking no
   path or command from input (unchanged).
6. **Pre-existing, not this card:** in native mode a worktree-level `.codex/config.toml` could declare other MCP
   servers. Codex loads project config only for trusted projects, and `-c` wins for the same key. Worth a separate
   check; not widened here.
7. **Overlap:** GWP-570 and GWP-568 (same group) touch `box/macos-launch.ts` and runtime reporting, not the Codex command
   builders. GWP-509 may touch `CodexAdapter.start`: merge carefully.

## Open question (asked on the card, non-blocking)

Does `tools.browser.approval_mode = "approve"` on the runner's own server count as parity (my recommendation) or as a
loosened approval setting? And if only some modes pass, should the tool ship for those (my recommendation) or not at all?
The build follows the answer. Without an answer, only a config-A pass (no approval key) may ship.

## Sources

- docs.openai Codex MCP config reference: https://learn.chatgpt.com/docs/extend/mcp.md?surface=cli (`env_vars`, `cwd`,
  `enabled_tools`, `default_tools_approval_mode`, `tools.<tool>.approval_mode`, timeouts)
- openai/codex#24135 (MCP calls cancelled in `codex exec`)
- https://braindetox.kr/posts/codex_exec_mcp_call_cancelled.html (0.163.0 `--strict-config` check of the approval keys)
- https://apidog.com/blog/sandbox-mcp-server-codex/ (stdio MCP servers are not sandboxed by Codex)
- Runner code: `adapters/codex.ts` (lines 88–91, 288–289, 320–366, 412–539, 784–789, 1461–1709),
  `adapters/claude-code.ts` (379–399, 2518–2534), `shifts/supervisor.ts` (1230–1250, 3070–3077),
  `browser/mcp.ts`, `aom/aom-cli.ts` (1145–1167), `session/shift-credential.ts` (123–175),
  `packages/shared/src/models/runtimes.ts` (141–163).
