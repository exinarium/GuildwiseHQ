# GWP-524: Typed MCP facade for the runner browser tool

Design for offering the runner's browser tool (`aom browser`) as one typed MCP tool as well. The typed tool gives the same
results and refusals as `aom browser`. No general MCP is opened in the sandboxes and no project or role MCP grant changes.

## The question

How can a tester shift call the runner's browser through a typed tool (an MCP tool with a JSON input schema) while:

- every call goes through the same browser RPC as `aom browser`, so scope checks, validation, refusals, screenshots and
  evidence are not implemented a second time;
- the schema comes from `BROWSER_OPS` / `BrowserParamsSchema`, so the schema and the RPC cannot drift;
- the tool is offered only to browser shifts where the tool is available, only on harnesses and models configured for it,
  and nothing changes for any other shift;
- no MCP is opened in the sandboxes, no project or role grant changes, and the sandboxed agent gets no extra file or network
  access;
- calls show in the shift's progress like other tool calls.

## Findings (code as of `56e2b70d5`)

### How `aom browser` works today

1. `apps/runner/src/aom/aom-cli.ts` `browserVerb` turns argv into a params object (`{ op, url | selector | value | text | key | name | fullPage | attach | asText | all | timeout }`).
   It refuses some input itself, before any RPC, always with the same text `BROWSER_USAGE`:
   - an unknown or missing op;
   - a missing required argument (open without a URL; click, fill or type without a selector; fill without a value; type
     without text; press without a key; wait without `--text` or a selector);
   - a timeout that is not a finite number above 0.

   A timeout above 60 is clamped to 60 (`Math.min(n, 60)`), not refused.
2. It sends `rpc(ctx, 'browser', params)`: `POST /v1/rpc` on the shift's IPC with the shift token. On `{ ok: false, error }`,
   `rpc()` throws `Error(error)`. `runAom` prints `aom browser: <message>` on stderr and exits 1. On success the verb prints
   the result string and a newline on stdout.
3. The supervisor (`shifts/supervisor.ts` ~4191) refuses the `browser` method unless `browserShift(msg)` holds and a
   `ShiftBrowser` exists. Otherwise it calls `BrowserService.rpc(shiftId, params)`.
4. `BrowserService.rpc` (`browser/service.ts`) refuses a shift that `open()` did not set up, queues the calls of one shift,
   launches the boxed Chromium on first use and calls `browserRpc(ctx, params)` (`browser/rpc.ts`). `browserRpc` does the
   zod validation (`usage: aom browser open|...|close ... (<zod issue>)`), the per-op "needs a URL/selector/key" refusals,
   the `urlProblem` scope refusal, the `<op> failed: ... Reachable: ...` wrapper, the screenshot cap, `writeScreenshot`,
   the attach line, the output cap and redaction.

The browser's whole behaviour, apart from the CLI's own argv checks, is behind one IPC method that already authenticates
the shift. A second front end that sends the same IPC request gets the same behaviour by construction.

### Precedents in the runner

- **`aom ceo-permission-mcp`** (`ceo/permission-relay.ts`, `ceo/turn-files.ts`): a stdio MCP server that is the runner's own
  `aom` binary (`selfCommand('aom')`). Claude Code starts it from `--mcp-config`, and it calls the runner over the
  session's IPC (`rpc(ctx, 'ceo', ...)`). It has its own small JSON-RPC loop (`serve`, `handle`: `initialize`, `ping`,
  `tools/list`, `tools/call`). This is exactly the shape needed here.
- **Hooks under the env scrub** (`claude-code.ts` `hookPrefix`): with `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB` on (the default),
  Claude Code strips `AOM_SHIFT_TOKEN` from its children. `aom` then reads the token from the session's 0600 env file
  named by `AOM_SHIFT_ENV_FILE`. Hooks run as `cd <configDir> && AOM_SHIFT_ENV_FILE=<file> <aom...> <verb>`. The `cd` is
  needed because a Node started with a `tsx` preload refuses the empty `package.json` placeholder in the worktree. A stdio
  MCP child of Claude Code faces the same two problems.
- **Typed `aom` tools on the direct-model runtime** (`direct/tools.ts`): typed tools that send "exactly what `aom <verb>`
  sends". Same principle: the typed front end decides nothing about permissions.

### MCP and Claude Code shifts today

- A card shift runs `claude --strict-mcp-config --mcp-config <own>/mcp.json`. `ClaudeCodeAdapter.writeMcpConfig` writes
  `{ mcpServers: {} }` plus the plugin servers that are granted and allowed (`mcpConfigFor`). The plugin servers it returns
  (`used`) decide which OAuth entries are copied (`linkCredentials`).
- Shift settings use `defaultMode: 'dontAsk'` with an allow list (`buildShiftSettings`). An MCP tool runs only when an allow
  rule names it (`mcp__<server>` from a role's `mcp:` permission). Tester shifts do not deny `mcp__*` (only the CEO,
  mention-work and devops-box profiles do).
- Per `docs/RUNNER.md` "Plugin MCP servers", Claude Code starts stdio MCP servers **itself, outside the Bash tool's OS
  sandbox**. The skill and subagent guard hooks run the same way. The process's rights are set by what it is: here, the
  runner's own `aom` code with fixed argv, reading only the session env file and talking only to the IPC.
- Progress: the Claude stream parser emits `{ kind: 'tool', name: 'mcp__<server>__<tool>', summary }`. The summary is the
  JSON of the input, redacted (`redactSecrets`) and cut to 200 characters. The server's `mcpCallsIn` / `parseMcpToolName`
  (`packages/shared/src/mcp/index.ts`) parses `mcp__aom_browser__browser` as server `aom_browser`, tool `browser`, so no
  server change is needed. The call is also counted under "External tools used" on the card, which is accurate enough.
- Codex: its stream parser already maps `mcp_tool_call` items to `mcp__<server>__<tool>`. The Codex, opencode and Gemini
  adapters write no MCP config at all today (Gemini denies `mcp_*` by rule).

### JSON Schema from zod

The runner uses zod 4.6 (`z.toJSONSchema` is built in and already used in `packages/shared`). I checked in a scratch
script that `z.toJSONSchema(z.object({ op: z.enum([...]), url: z.string().max(4000).optional(), timeout: z.number().positive().max(60).optional() }))`
gives `{ type: 'object', properties: { op: { type: 'string', enum: [...] }, url: { type: 'string', maxLength: 4000 }, timeout: { type: 'number', exclusiveMinimum: 0, maximum: 60 } }, required: ['op'], additionalProperties: false, $schema: '...2020-12...' }`.
That is a valid MCP `inputSchema` once `$schema` is dropped.

The Anthropic tool API does not accept `oneOf`/`anyOf`/`allOf` at the top level of an input schema, so a discriminated
union per op cannot be the root of one tool.

## Options

### A. Where the MCP server runs

| | A1: stdio server `aom browser-mcp` (recommended) | A2: HTTP MCP endpoint in the runner's IPC server |
| --- | --- | --- |
| Transport | Harness spawns the runner's `aom` binary; newline-delimited JSON-RPC on stdio | Claude Code `type: http` to the runner |
| Reaches the runner via | The same IPC request and shift token as `aom browser` | A new route; needs TCP (Claude's HTTP transport cannot use the Unix IPC socket) and the token in a header in `mcp.json` |
| New listener or network | None | A new route on the IPC listener; on Unix-socket IPC it does not work at all |
| Precedent | `aom ceo-permission-mcp` | None |
| Parity | Same `rpc()` helper (including the credential retry) as the CLI | Second request path |

**A1.** Calling the facade "served by the runner" holds in the sense that matters: the runner's IPC handler answers every
call. The stdio process is only the runner's own pipe, the same binary the agent already runs as `aom`.

### B. Tool shape (requirement 3: the builder picks; I decide it here so the builder does not have to)

| | B1: one tool `browser`, typed `op` enum (recommended) | B2: one tool per op (11 tools) |
| --- | --- | --- |
| Schema source | `z.toJSONSchema(BrowserParamsSchema)` as is: zero hand-written schema | Needs a per-op field table (which fields each op takes and which are required), a second source next to `browserRpc`'s switch |
| Drift | The op enum *is* `BROWSER_OPS`; properties *are* the schema's keys | Possible between the table and the RPC (guarded only by a test) |
| Required fields per op | Not in the schema; refused with the CLI's own text | In the schema |
| Allow rule | One: `mcp__aom_browser__browser` | Eleven, or a server-wide `mcp__aom_browser` |
| Context cost | One tool definition | Eleven |
| Harness limits | Plain object root: fine for Claude, Codex and opencode | Same |

**B1.** It is the thinnest adaptor: the tool arguments are the RPC params. The per-op guidance (which fields each op
uses) goes into the tool description, from a typed `Record<BrowserOp, string>` table. A new op then fails to compile until
it is described, and the guard test fails until the schema shows it (it does automatically, because the enum is
`BROWSER_OPS`).

### C. Parity of refusals the CLI makes before the RPC

The acceptance criteria want the same refusal text for invalid parameters and an unknown op. `aom browser` refuses those in
`browserVerb` with `BROWSER_USAGE`, before any RPC. If the facade sent them straight to the RPC, the text would differ
(`usage: aom browser open|... (Invalid option ...)` or `aom browser open needs a URL`).

- C1, copy the CLI checks into the facade: a second implementation. Rejected.
- C2, translate typed args into argv and run `runAom(['browser', ...])`: the output is the CLI's, but a value that starts
  with `--` would be read as a flag, and the argv quirks (`wait --text true`) leak into a typed tool. Rejected.
- **C3, recommended: move the CLI's pre-RPC checks into one shared function on a params object**, used by both front ends.
  `browserVerb` keeps only the argv syntax (positionals, switches, `rest.join(' ')`, the `--text true` switch case), then
  calls the shared function. The typed tool calls the same function. Output of `aom browser` stays byte-identical; a table
  test pins it before and after the move.

### D. Where the switch lives (requirement 4)

- Role permission (`AgentPermissions`): a server, shared and role-editor change, and it would look like a grant. Rejected
  (the card expects no server change and forbids grant changes).
- Harness capability alone: not a switch; the owner could not turn it off.
- **Recommended: a runner setting, gated by a harness capability.** `config.json` key `browserMcp`
  (`{ runtimes: string[], models: string[] }`, default `runtimes: []`, so off everywhere). The adapter must also declare
  `browserMcp: true` (only Claude Code in this card). The workstation owner decides, per runtime and optionally per model
  (exact id or `prefix*`).

### E. Which harnesses in this card

- **Claude Code**: yes. It is where testers run, it has `--mcp-config` and the allow list, and progress parsing already
  works.
- **Codex**: not in this card. It would need `-c mcp_servers.aom_browser=...` in both command builders. The aom shim and the
  IPC socket are reachable in the harness box, and MCP children run outside Codex's own sandbox on macOS. Codex's handling
  of MCP tool approval under `approval_policy=never` must be checked on the real binary without loosening any approval.
  I am filing a backlog suggestion; the config will warn when it lists a runtime whose adapter lacks the capability.
  **Update (GWP-571):** Codex now has the wiring: `-c mcp_servers.aom_browser=...` in both command builders, with the one tool
  approved by name (`tools.browser.approval_mode = "approve"`), `approval_policy`, sandbox, profile, network and write grants
  unchanged, and the same refusals (shared runner-side code). The adapter reports the capability only for the sandbox modes
  where the real `codex` ran a call (test/codex-browser-mcp-real.test.ts); the other modes keep `aom browser` only.
- **opencode, Gemini**: no (no MCP path today; Gemini denies `mcp_*` on purpose).

## Recommendation and design

### Flow

```
aom browser <argv>           ─ argv → raw params ─┐
                                                  ├─ browserCallParams(raw)  [shared: the CLI's pre-RPC checks + timeout clamp]
MCP tools/call browser {args} ────────────────────┘        │ refused → BROWSER_USAGE
                                                           ▼
                                   rpc(ctx, 'browser', params)   [aom-cli's own rpc(), same token and credential retry]
                                                           ▼
                     supervisor 'browser' gate → BrowserService.rpc → browserRpc   [unchanged]
CLI: stdout "<result>\n" | stderr "aom browser: <message>\n"
MCP: { content: [{ type: 'text', text: <result> }] } | { content: [{ type: 'text', text: <message> }], isError: true }
```

### Files and modules

1. **`apps/runner/src/browser/params.ts` (new).** Exports:
   - `BROWSER_USAGE`, moved verbatim from `aom-cli.ts`, which imports it from here.
   - `browserCallParams(raw: Record<string, unknown>): { ok: true; params: Record<string, unknown> } | { ok: false; error: string }`.
     These are exactly the CLI's current rules, on a params object. The result holds only the fields the op uses, as the
     CLI sends them:
     - `op` not in `BROWSER_OPS`: error.
     - `timeout` given: `n = Number(timeout)`. If `!Number.isFinite(n) || n <= 0`, error; else `timeout = Math.min(n, 60)`.
     - `open`: `url` must be a non-empty string.
     - `snapshot`: `asText: true` only when `=== true`.
     - `click`: non-empty `selector`.
     - `fill`: non-empty `selector`, and `value` a string (it may be `''`).
     - `type`: non-empty `selector`, and `text` a string (it may be `''`).
     - `press`: non-empty `key`.
     - `wait`: `text` a string gives `{ text }` (also `''`; the RPC then refuses it as today). Else a non-empty
       `selector` gives `{ selector }`. Else error.
     - `screenshot`: `name` when it is a non-empty string, `fullPage: true` when `=== true`, `attach: false` when `=== false`.
     - `console`: `all: true` when `=== true`.
     - `status`, `close`: no fields.
     - A wrong type counts as missing. Lengths and types stay the RPC's (zod) business: a 3000-character selector reaches
       `browserRpc` from both front ends and gets its `usage: ... (Too big ...)` text.
2. **`apps/runner/src/aom/aom-cli.ts`.**
   - `browserVerb` builds the raw params from argv with no checks. It keeps today's argv rules: positional `a` per op,
     `rest.join(' ')` for fill and type with `rest.length === 0` meaning absent, the `wait --text` switch value `'true'`
     meaning absent, and the switches. It then calls `browserCallParams`, throws `UsageError(BROWSER_USAGE)` on error, and
     otherwise calls `rpc()` as today. Output is unchanged.
   - Add a shared `browserCall(ctx, raw): Promise<string>` (normalise, then `rpc`) that both front ends use, so parity holds
     by construction.
   - New hidden verb **`browser-mcp`**, like `ceo-permission-mcp`: not in `USAGE`, not for the model. It serves
     `BrowserMcpServer` (below) on stdin/stdout. Its `call` is `browserCall(ctx, args)`; it maps a thrown error to
     `{ ok: false, error: err.message }` (the same message `runAom` prints after `aom browser: `).
3. **`apps/runner/src/browser/mcp.ts` (new): `BrowserMcpServer`.**
   - `BROWSER_MCP_SERVER = 'aom_browser'`, `BROWSER_MCP_TOOL_NAME = 'browser'`,
     `BROWSER_MCP_TOOL = 'mcp__aom_browser__browser'` (the allow rule and the progress name).
   - `browserToolSchema()`: `z.toJSONSchema(BrowserParamsSchema)` without `$schema`, with each property's `description`
     filled from `BROWSER_PARAM_HELP: Record<keyof BrowserParams, string>` (typed, so a new field must be described).
     Do not add `.describe()` to `BrowserParamsSchema`: `rpc.ts` stays unchanged, which also keeps it clear of GWP-523.
   - The tool description is built from `BROWSER_OP_HELP: Record<BrowserOp, string>`, one line per op with the fields it
     uses (wording aligned with `browserNote`). It adds: it reaches only what `status` lists; screenshots are saved under
     `$AOM_E2E_DIR/browser` and attached to the card.
   - `handle(msg)`:
     - `initialize` (echo the protocol version, `capabilities: { tools: {} }`, `serverInfo: { name: 'aom_browser' }`);
     - `ping`;
     - `tools/list` (the one tool);
     - `tools/call` for `browser`: `call(arguments ?? {})`, giving text content, with `isError: true` on a refusal;
     - an unknown tool: JSON-RPC error `-32602`;
     - other methods: `-32601`;
     - notifications: no reply.
   - The line loop: extract `PermissionRelay.serve`'s newline-delimited JSON-RPC loop into
     `apps/runner/src/mcp/stdio.ts` (`serveJsonRpcLines(input, write, handle)`), used by both. `permission-relay.test.ts`
     must pass unchanged; if the extraction gets awkward, keep the relay untouched and use the helper only here.
4. **`apps/runner/src/config.ts`.** Top-level
   `browserMcp: z.object({ runtimes: z.array(z.string()).default([]), models: z.array(z.string()).default([]) }).default(...)`.
   Add a pure helper `browserMcpWanted(cfg, runtime, model)`: the runtime is listed, and `models` is empty or matches
   (exact id, or a pattern ending in `*` as a prefix).
5. **`apps/runner/src/adapters/types.ts`.**
   - `RuntimeAdapter.browserMcp?: true`: the adapter can serve the typed browser tool. Absent means it cannot.
   - `ShiftStartInput.browserMcp?: true`: serve it in this shift.
6. **`apps/runner/src/shifts/supervisor.ts`**, in the `browserShift(msg)` block after `this.deps.browser?.open(...)`:
   `typed = tool.available && adapter.browserMcp === true && this.deps.browserMcpWanted?.(msg.agent.runtime, msg.agent.model) === true`.
   Store it on the shift, pass `browserNote({ tool, shell, typed })` and pass `...(typed ? { browserMcp: true } : {})`
   to `adapter.start`. Never set for anything but a browser card shift. Wire `browserMcpWanted` in `runner.ts` from
   config. At runner start, warn once for each listed runtime whose adapter lacks the capability:
   `browserMcp: <runtime> cannot serve the typed browser tool; ignored`.
7. **`apps/runner/src/browser/note.ts`.** `browserNote` takes an optional `typed?: boolean`. When true and the tool is
   available, add one line: "The same browser is also a typed tool, `browser` (`mcp__aom_browser__browser`): same actions,
   reach and refusals as `aom browser`." Without `typed` the note is byte-identical to today (existing tests).
8. **`apps/runner/src/adapters/claude-code.ts`** (card shift start, `startShiftSession`, only when `input.browserMcp`):
   - Add to `<own>/mcp.json`, after the plugin servers, the entry
     `aom_browser: { command: '/bin/sh', args: ['-c', `${hookPrefix(own.dir, input.env)}exec ${[...selfCommand('aom'), 'browser-mcp'].map(quote).join(' ')}`] }`.
     This is the skill-guard hook pattern. **Never put `AOM_SHIFT_TOKEN` in `mcp.json`**: only the env-file pointer travels,
     inside the command. Either give `writeMcpConfig` an optional `runnerServers` argument, or add the key in a second write
     (file mode 0600 as today). `used` (plugin servers, OAuth copy) must not include it.
   - Add `BROWSER_MCP_TOOL` to `settings.permissions.allow` before `writeSessionSettings`. Nothing else in the settings
     changes: no `sandbox` change and no deny change.
   - Set `readonly browserMcp = true as const` on the adapter.
   - Chats, the owner turn, the devops box, review runs and every non-browser shift never get it: the supervisor only sets
     the flag in the browser block.
9. **`docs/RUNNER.md`.**
   - Section "Runner browser tool (`aom browser`)": a paragraph "Typed tool (MCP facade)" covering the tool name, that it
     is one tool with a typed `op`, that it shares the scope, refusals, screenshots and evidence (the same RPC, the same
     pre-RPC checks), how to switch it on (`"browserMcp": { "runtimes": ["claude-code"], "models": [] }` and a restart;
     only Claude Code for now), that it is offered only where `aom browser` is available (macOS included once GWP-523
     lands), and that it is not a plugin server, so it needs no grant and appears in no MCP report.
   - "Configuration keys": the key.
   - "Plugin MCP servers" and "Security": one sentence each. The facade is the runner's own `aom` process with fixed argv,
     started by Claude Code like the guard hooks; it reads only the session env file and talks only to the IPC; the
     sandbox's file and network rules are unchanged.

### Data model and API

- No server, shared or event change. `RpcMethodSchema` already has `browser`.
- New runner config key `browserMcp` (default off).
- New hidden CLI verb `aom browser-mcp`.
- New MCP tool `mcp__aom_browser__browser`, with input `BrowserParams` as JSON Schema.

### How each acceptance criterion maps to the design and its test

| AC | Design | Test (all unit, `apps/runner/test`) |
| --- | --- | --- |
| 1. Parity per op | Both front ends call `browserCall` and then the same IPC method | `browser-mcp.test.ts`: one `IpcServer` whose `rpc` hands `browser` to a `BrowserService` with a fake `launch` (the `fakePage` of `browser-rpc.test.ts`) and `vi.setSystemTime` fixed. Use a fresh service, tmp root and fake page per front end. For every op in `BROWSER_OPS` (a table keyed `Record<BrowserOp, …>`, so a new op fails to compile until listed), run `runAom(['browser', ...argv])` and `BrowserMcpServer.handle(tools/call)` with the same input. Expect CLI stdout without the final newline to equal the MCP text, and the fake page's call log to be equal. For `screenshot`, the saved path relative to its root is equal, the file exists in both, and the attach line is equal (stub `attach`). |
| 2. Refusals | The scope refusal is the RPC's; invalid params and an unknown op go through the shared `browserCallParams`, so both give `BROWSER_USAGE`; zod errors are the RPC's | Same file: an out-of-scope URL (`http://example.org`), `open` without a URL, `timeout: 0`, a 3000-character selector, and op `hover`. The CLI's stderr after `aom browser: ` equals the MCP text, and the MCP result has `isError: true`. Add one case where the browser is not set up for the shift (`rpc` before `open`). |
| 3. Schema from types | `browserToolSchema()` = `z.toJSONSchema(BrowserParamsSchema)`; `Record<BrowserOp, …>` and `Record<keyof BrowserParams, …>` tables | Same file: `tools/list` schema `properties.op.enum` equals `[...BROWSER_OPS]` and its property keys equal `Object.keys(BrowserParamsSchema.shape)`; no `$schema`; root `type: 'object'` and no top-level `oneOf`/`anyOf`; every op is named in the description. A separate `aom-cli` table test pins `browserVerb`'s refusals and params for argv cases, including `fill sel ''`, `wait --text ''`, `wait --text` with no value, `--timeout 90` (clamped to 60), `--timeout x`, and no op. Write it against today's code first, then do the move. |
| 4. Seen only when both on | Supervisor gate plus adapter capability plus `browserMcp` config | Supervisor-level test (pattern of the existing browser-shift tests): a tester card shift with a ready fake `ShiftBrowser`, config on for the runtime → `adapter.start` input has `browserMcp: true` and the note has the typed line. Not passed when: the browser is unavailable (`open` returns `available: false`); the config is off; the model does not match; the adapter lacks the capability; or it is a non-browser shift. Claude adapter test (`plugin-mcp.test.ts` pattern): with `browserMcp`, `mcp.json` has `aom_browser` with `sh -c … AOM_SHIFT_ENV_FILE=… … browser-mcp` and no `AOM_SHIFT_TOKEN` anywhere in the file, and settings allow `mcp__aom_browser__browser`. Manual (test plan 5): a real tester shift on Claude Code opens the app and takes a screenshot through the tool; attach the screenshot and the progress lines. |
| 5. Grants, files, network unchanged | Plugin path (`mcpConfigFor`, `writeMcpConfig`'s grant logic, `linkCredentials`) untouched; one allow rule and one `mcp.json` key added | Claude adapter test: start the same tester shift twice (facade off and on, plus a granted plugin server) and diff. `settings.sandbox` is deep-equal (filesystem and network); `permissions.deny` is equal; `permissions.allow` differs by exactly `['mcp__aom_browser__browser']`; `mcp.json` `mcpServers` differ by exactly the key `aom_browser`; `used` is equal. `plugin-mcp.test.ts` passes unchanged. Paste the before/after into the PR. |
| 6. Docs | RUNNER.md as in point 9 | Review |
| Progress (req. 6) | Claude stream parser already emits `mcp__aom_browser__browser: <redacted JSON>` | `claude-stream-parser` test: a `tool_use` block named `mcp__aom_browser__browser` gives a `tool` event with that name, and `parseMcpToolName` gives `{ server: 'aom_browser', tool: 'browser' }`. |

Run the full `apps/runner` suite on Linux (test plan 4).

## Risks and traps

1. **Behaviour of `aom browser` must not change.** The move of the pre-RPC checks is the only edit to it. Write the argv
   table test first, against today's code, then refactor. Watch three edge cases: `wait --text` with no value (the
   `'true'` switch is still argv-only); fill or type with no value (`rest.length === 0` means absent, but `''` is present);
   and the clamp above 60.
2. **The scrub and the working directory.** Start the MCP child exactly like the guard hooks (`hookPrefix`, which does
   `cd <configDir>` and passes `AOM_SHIFT_ENV_FILE`). Otherwise the token is missing, or tsx refuses the empty
   `package.json` in the worktree. Check this in the manual run with the scrub on (the default).
3. **Claude Code may defer MCP tools behind tool search.** The model then has to look the tool up before it can call it.
   The note line names the tool so the model can find it. Check in the manual run that the tester can call it under the
   tester settings (`dontAsk`); if tool search is blocked there, say so in the PR rather than widening any rule.
4. **Outside the Bash sandbox.** Claude Code starts MCP servers outside the Bash sandbox, as it does the hooks. The
   facade's argv is fixed by the runner in `mcp.json`, in the agent's own config dir. More precisely: the agent cannot edit that dir (`Edit(<configDir>/**)` is denied), and the file holds no secret, only the
   env-file path. The model controls only the JSON arguments, which are checked and then go through the IPC. The facade must not
   read files, log arguments, or accept any path or command from the input.
5. **Screenshot names have a timestamp** (`<name>-<base36 ms>.png`, `O_EXCL`). Parity tests need a fixed clock and a
   separate service and tmp root per front end, or the second write fails or the names differ. No change to
   `service.ts` is needed (`vi.setSystemTime`).
6. **Overlap with GWP-523 (same group).** This design does not touch `status.ts`, `service.ts`, `rpc.ts` or the box. It
   touches `note.ts` (one optional line) and the browser block of the supervisor; merge carefully if GWP-523 lands first.
   On macOS the gate is `tool.available`, so the facade follows `aom browser` exactly.
7. **"External tools used"** on the card will list `aom_browser`. That is accepted: it shows the calls. No server change.

## Out of scope / follow-ups

- Codex wiring (`mcp_servers.aom_browser`, both modes), after a check of MCP approval under `approval_policy=never` on the
  real binary. Backlog suggestion filed.
- Returning the screenshot as an MCP image block as well. That would differ from `aom browser`'s output, so it is not
  done here.
