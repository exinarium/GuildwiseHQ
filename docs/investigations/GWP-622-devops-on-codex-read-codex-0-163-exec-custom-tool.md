# GWP-622: DevOps on Codex reads Codex 0.163's `exec` custom tool (design)

Status: design for build. Repository: GuildwiseHQ, `apps/runner` (plus one row in `packages/shared`, docs).
Design base: `development` at `eb02a44d1`. Group: codex-devops (GWP-621, the login-case test service, is independent).
Designs followed: GWP-564 (audited model route, ledger), GWP-576 (one DevOps launcher, Codex route, real-program proof),
GWP-509/518/519 (guard shell, outer box).

Result: the real-program proof (`apps/runner/test/codex-devops-guard-real.test.ts`) passed on a devbox on 24 December with
Codex 0.163.0 and 0.180.0. GWP-650 allows DevOps on exactly those two versions (`CODEX_DEVOPS_PROVEN_VERSIONS`).

## 1. The question

Since GWP-576 (commit `f52be2652`) DevOps on Codex is refused in every box (`devopsBoxRefused` on the shared Codex row,
`CODEX_DEVOPS_TOOL_FORM_REFUSED`). On devbox, Codex 0.163 with `gpt-6-sol` sent no top-level `tools`: its tools came in an
`additional_tools` input item, and every command was a `custom_tool_call` to `exec`, a JavaScript tool. The audited route
(`providerRequestFilter`, `ModelLedger`) reads plain function tools only.

The card asks for two things. First, how the route and the ledger can read this form so that every shell command is
recorded and nothing else gets through: which nested tools are allowed, what is refused, and how each command is recorded.
Second, if the form cannot be audited reliably, the design must say so, and DevOps on Codex stays refused.

## 2. Findings

### 2.1 What Codex code mode is

These facts come from the Codex sources and their write-ups listed in section 11, and from ledger aa1498fc/2f9dc1b0 and the
GWP-576 devbox run:

- **The model's tool set.** The model is offered `exec`, a freeform tool of type `custom` (its input is raw JavaScript),
  and `wait`, a function tool with `cell_id`, `yield_time_ms`, `max_tokens` and `terminate`. Responses Lite models such as
  `gpt-6-*` get these two tools as an `input[0]` item `{type: "additional_tools", role: "developer", tools: [...]}`, with
  no top-level `tools`, and the request carries the header `x-openai-internal-codex-responses-lite: true`.
- **Where the script runs.** Each `exec` call runs the script in a fresh V8 isolate inside the Codex process, as an async
  module: "no Node, no file system, no network access, no console". The globals are the `tools` object (the nested
  tools), `ALL_TOOLS` (the tool catalogue), `text`, `image`, `store`/`load`, `notify`, `yield_control`, `exit`,
  `setTimeout`/`clearTimeout`, and a few output helpers.
- **The script's only capability is `tools.<name>(arg)`.** Each nested call goes back to Codex core as an ordinary tool call
  (`ToolCallSource::CodeMode`). An object argument becomes a function payload and a string becomes a freeform payload. The
  usual tool handler runs it, so `exec_command` starts the shell exactly as a direct call does. The nested tools are not
  separate tool entries: they are described in `exec`'s own description (`declare const tools: { exec_command(args: …):
  Promise<…>; … }`). The description itself advertises dynamic calls (`tools[result.name](arguments)` after a tool
  search).
- **The catalogue decides the mode.** The model catalogue's `tool_mode` wins over `features.code_mode`, so
  `CODEX_BOX_OVERRIDES`' `features.code_mode = false` has no effect for `gpt-6-*`. openai/codex issue #68897 reports the
  same on 0.177/0.178. GWP-576's option A ("pin Codex to plain function tools") cannot work for these models.

### 2.2 Where the current route stands

- **The request side.** `checkResponses` refuses the request: `additional_tools` is not in `PROVIDER_LISTS.items`, and type
  `custom` matches `PROVIDER_NEVER.toolType`. The filter never checks the *names* of function tools (any function name
  passes today).
- **The response side.** The proxy only tees the response: `upRes.pipe(res)` in `egress-proxy.ts`, with the observer fed a
  copy. Nothing on the route can stop a tool call before the CLI runs it. The ledger records `proxy:requested <id>` for
  shell function calls and ignores `custom_tool_call`.
- **The guard shell.** It judges only a top-level `[-l] -c <command>` start of the box's bash. Shells started by a checked
  command pass (`GUARDED_MARKER`), and so does anything they read from stdin.

### 2.3 What can get past the guard shell through `exec`, and why a static check is needed

The JavaScript itself cannot touch the machine. Every effect is a nested tool call, and every shell command goes through
Codex's exec handler, which starts the login shell (bash, which is the guard shell in the box; `allow_login_shell = false`
is already set). Even so, a script can bypass the guard or the ledger in these ways:

| Way | Effect |
|---|---|
| `tools.exec_command({cmd, shell: "/bin/sh"})` (or `"/usr/bin/python3"`) | runs `<shell> -c cmd` without the guard shell |
| `tools.exec_command({cmd: "bash"})` then `tools.write_stdin({session_id, chars: "rm …\n"})` | commands fed on stdin after the one check |
| `tty: true`, `prefix_rule`, `sandbox_permissions: "require_escalated"` | an interactive session, a saved exec rule, an escalation request |
| `tools.mcp__…`, `tools.spawn_agent`, `tools.tool_search`, `tools[name](…)`, `const t = tools` | tools the box must not use, or calls the ledger cannot name |
| commands computed at run time (`cmd: \`${a} ${b}\``, loops, `JSON.parse(load(…))`) | the ledger cannot know the command text before it runs |

The proxy can only bound these if it reads the script **before Codex receives it** and refuses anything outside a form it
can fully analyse. General JavaScript cannot be bounded: aliasing, computed property access, the `Function` constructor
and data-dependent loops all hide which tools are called and with what. A **narrow, straight-line form** can be bounded,
because in it every nested call and every argument is visible in the source. Section 4.4 defines that form. This is the
answer to the card's question "can arbitrary JavaScript be bounded": **no, but a straight-line subset can, and
everything else is refused.**

### 2.4 Parity references (what other DevOps runtimes allow)

- Claude Code's DevOps guard hook matches `Bash` only (`claude-code.ts` 439/495). Edit and Write are bounded by the box.
- opencode's DevOps box allows `edit` (`opencodeBoxPermission`) and denies web fetch, search and questions. Edits are
  not in the ledger on either runtime.
- Therefore Codex `apply_patch` (a file edit bounded by the box) is parity, but stdin input, other shells, MCP, sub-agents
  and web search are not.

## 3. Options

| Option | Verdict |
|---|---|
| **A. Pin Codex to function tools** (GWP-576's choice) | Fails: the model catalogue overrides `features.code_mode` (2.1). Kept only as the overrides that stay harmless |
| **B. Allow `exec` and record the script as one ledger entry; rely on the guard shell** | Rejected. A script can pick `shell: "/bin/sh"` or feed stdin (2.3), so the guard is bypassed. The ledger would hold scripts, not commands, which fails AC3 |
| **C. Response gate + straight-line exec form** (the proxy holds each tool-call item, checks it statically, records each command and only then lets it through; anything else is refused and the session ends) | **Chosen.** Every command is known before it runs, the guard-bypass arguments are refused, and the default is refuse. Cost: a new proxy capability (a response gate) and scripts outside the form end the shift |
| D. Runtime interception (hook Codex's nested calls, for example its PreToolUse hooks) | Rejected. Hooks on nested code-mode calls are reported unreliable (openai/codex #23411), and they run inside the box the runner does not trust |
| E. Proxy-side repair loop (on refusal, ask the model again behind Codex's back) | Not now. It hides model turns from Codex's history (reasoning items no longer match). Possible follow-up if refusals are frequent |
| F. Stay refused | This is the fallback (section 8) if the devbox proof fails |

GWP-576 D1 ("a Codex-only filter profile only with the owner's yes") is answered by this card: the owner's card asks for
exactly this profile (AC2). It is scoped to the Codex DevOps route and paid for with the response gate. `PROVIDER_NEVER`
and `PROVIDER_LISTS` do not change.

## 4. Design

### 4.1 The allow list

One table governs both request declarations and response calls. A tool is allowed whether it is called directly (a
`function_call` item) or nested (`tools.<name>(…)` inside `exec`), and its arguments obey the same rule either way. **Any
name not in this table is refused.**

| Tool | Where | Allowed only when | Ledger |
|---|---|---|---|
| `exec` | top level, `custom` | the script is in the exec form (4.4) | one entry per nested shell call |
| `wait` | top level, function | args `{cell_id: string, yield_time_ms?: number, max_tokens?: number, terminate?: boolean}`, nothing else | none (it continues a cell that was already checked) |
| `exec_command` | nested or direct | object with keys ⊆ {`cmd` (required, a string literal or a template literal with no `${}`), `workdir` (string literal), `login` (literal `false` only), `tty` (literal `false` only), `yield_time_ms`, `max_output_tokens` (number literals), `justification` (string literal), `sandbox_permissions` (literal `"use_default"` only)}. **Refused:** `shell`, `prefix_rule`, `tty: true`, `login: true`, any escalation, any other key | `proxy:requested <call_id>#<n>` with `cmd` |
| `shell_command` | direct only (only if a captured request offers it) | the same as `exec_command` with `command` in place of `cmd`; `timeout_ms` number | `proxy:requested <call_id>` |
| `write_stdin` | nested or direct | `chars` absent or the literal `""` (a poll for more output, never input); `session_id` a number literal or a value (4.4); `yield_time_ms`, `max_output_tokens` number literals | none |
| `apply_patch` | nested (one string literal or a template literal with no `${}`) or direct function `{input}` | the patch text; the box bounds the write, as for Claude Code Edit and opencode `edit` | none (parity) |
| `update_plan` | nested or direct | a literal-only object (4.4 *LiteralValue*) | none |
| `view_image` | nested or direct | `{path: string literal}` (a read inside the box) | none |

**Refused by name** (also listed in the refusal text when seen): `shell` (argv form), `local_shell`, `js_repl`, `exec`
called from inside `exec`, `request_user_input`, every `collaboration`/agent tool (`spawn_agent`, `send_message`, …),
`tool_search`, `web_search`, every `mcp__*`, the MCP resource tools, and image generation.

The builder takes the exact argument names from the Step 0 capture (section 9). A captured argument that is not in this
table is not added silently: the default is refuse. If it is harmless (output size or time limits only), add it with a
one-line reason in the code comment. If it is not, it stays refused.

### 4.2 Request side: a Codex profile of the Responses filter (`box/model-filter.ts`)

- `providerRequestFilter({ dialect: 'openai-responses', profile: 'codex' })`. Without `profile`, behaviour is
  **byte-for-byte unchanged** (AC6).
- New exported constants:
  - `CODEX_ALLOWED_TOOLS`: the table of 4.1, as names plus per-tool argument checkers, shared with the gate.
  - `CODEX_PROFILE_ITEMS`, added to the profile's item list only:
    - `additional_tools: ['role', 'tools']`, where `role` must be `developer` and `tools` an array;
    - `custom_tool_call: ['call_id', 'name', 'input', 'id', 'status']`, where `name` must be `exec` and `input` a string;
    - `custom_tool_call_output: ['call_id', 'output', 'id', 'status']`, with `output` a string or parts (`checkContent`).
  - `CODEX_PROFILE_HEADERS = ['x-openai-internal-codex-responses-lite']`, forwarded only with the value `true` (confirm
    in Step 0 that Codex sends it).
- **Entries of `additional_tools.tools`** (and top-level `tools` under the profile). Each entry is exactly one of these
  shapes, and anything else is refused with `tool "<name>" (<type>) is not on the Codex DevOps allow list`:
  1. `{type: 'custom', name: 'exec', description?: string, format?: {type: 'text'} | {type: 'grammar', syntax: 'lark' | 'regex', definition: string}}`;
  2. a function tool that passes the existing `checkFunctionTool` (so `PROVIDER_NEVER.toolType` still applies) **and**
     whose name is in the allow list;
  3. `{type: 'namespace', name, description?, tools: [...]}` **only if** the Step 0 capture shows Codex 0.163 sends one,
     and only when every inner entry passes rule 2.
  An unknown `custom` tool (any name but `exec`) is refused with `custom tool "<name>" is not allowed from a DevOps box`.
- `PROVIDER_NEVER.keys`, `.partType` and `.fields`, and `PROVIDER_DROPPED`, are checked first, as today.
- **The latch.** If the route's gate has refused (4.5), every later request on that route is refused at once (`403`, the
  latch's reason). Implement this as a check at the top of the profile filter, reading a state object it shares with the
  gate.

### 4.3 Plan and launcher wiring

- `HarnessModelRoute` gets `codeMode?: CodexRouteGuard` (or a `profile: 'codex'` flag plus the gate factory). Only
  `CodexAdapter.devopsModelRoute` sets it.
- `ModelRouteOptions` gets `profile?: 'codex'` and `responseGate?: ResponseGateFactory`. `providerProxyPlan` passes the
  profile to `providerRequestFilter` and the gate to the route. Other plans ignore both.
- `launchHarnessDevopsBox`: when `m.codeMode` is set, it builds `const gate = codexResponseGate({ ledger })` and passes
  `{ profile: 'codex', responseGate: gate }` to `modelProxyPlan`. `modelRouteProblem` (the dry check) is unchanged.

### 4.4 The exec form: what script the gate accepts (`box/codex-exec-gate.ts`, new)

Parse with **acorn** (`acorn@8.18.0`, already in the lockfile through the toolchain; add it as an exact runtime dependency
of `@aom/runner` with `aom devops install pnpm add acorn@8.18.0`). Use `ecmaVersion: 'latest'` and `sourceType: 'module'`,
as Codex evaluates the script as a module. A parse error is a refusal. Identifier names are compared after acorn decodes
escapes (`tools` is `tools`).

The script must be **straight-line top-level code**. Every top-level statement is one of:

1. `const|let <Ident> = <Init>;`: one or more declarators. Each id is a plain identifier, declared once in the script.
   It must not be `tools`, `ALL_TOOLS`, a helper name, `JSON`, `String` or `Promise`.
2. `<Init>;`
3. A helper call: `text(<Value>)`, `image(<Value>)`, `notify(<Value>)`, `store(<string literal>, <Value>)`,
   `yield_control()` or `exit()`.

Where:

- `<Init>` is `await <ToolCall>`, or `await Promise.all([<ToolCall>, …])`, or a `<Value>`.
- `<ToolCall>` is `tools.<name>(<Arg>)`, and nothing looser:
  - the callee is a non-computed member access on the identifier `tools`, with no optional chaining;
  - there is exactly one argument and no spread;
  - `<name>` is a nested tool in 4.1 (never `exec`);
  - `<Arg>` follows that tool's rule in 4.1. An object argument has plain `key: value` properties only (no spread,
    computed keys, shorthand, methods or getters), and its keys are identifiers or string literals.
- `<Value>` is any of these:
  - a literal;
  - a template literal whose expressions are Values;
  - an identifier declared by an **earlier** statement;
  - `load(<string literal>)`;
  - a member access on a Value, with a non-computed name that is not `constructor`, `__proto__`, `prototype`, `caller`,
    `callee` or `arguments`, or a computed access with a number literal;
  - `typeof`, `!` or `-` on a Value, a binary or logical operation on Values, or a conditional on Values;
  - an array or object of Values (plain properties as above);
  - `JSON.stringify(<Value>…)` or `String(<Value>)`;
  - a Value with a non-computed method call from `join`, `trim`, `slice`, `toString`, whose arguments are Values.
- *LiteralValue* (for `update_plan`) is a string, number, boolean or `null`, or an array or object of LiteralValues.
- **Comments.** Comments are ignored. The first-line pragma `// @exec: {…}` is allowed: its keys `yield_time_ms` and
  `max_output_tokens` only set limits.

Everything else is refused:

- `if`, loops, `try`, functions, arrows, classes, `import`/`export`, labels, blocks, `return`;
- `await` anywhere else;
- assignments and updates (`=`, `+=`, `++`);
- `new`, `this`, `super`, `import()`, `import.meta`, tagged templates, regex literals, `delete`, `void`, the comma
  operator;
- any other identifier (`globalThis`, `eval`, `Function`, `ALL_TOOLS`, `setTimeout`, `Reflect`, …);
- any other reference to `tools`.

Each refusal names the first offending construct and its line, for example `exec script line 3: "tools" may only be
called as tools.<name>({...})`.

Why this form is bounded:

- It has no functions, no loops and no non-literal computed access, so `tools` cannot be aliased or reached by name.
- Code cannot be built from strings.
- Tool results are plain data, and Values only read them.
- The set of nested calls is exactly the `<ToolCall>` nodes, and each one's arguments, including every `cmd`, are literal
  text in the source.

Scope analysis is not needed: all declarations are top-level, are unique, and are referenced only after they are
declared.

`checkCodexExecScript(src): { calls: Array<{ tool: string; command?: string }> } | { refuse: string }` is pure and fully
unit-tested. It exports the same per-tool argument checkers that the request profile uses for declarations.

### 4.5 The response gate (`sandbox/egress-proxy.ts` hook + `box/codex-exec-gate.ts`)

**The new route option.**

```ts
/** GWP-622: checks the model's tool calls before the box gets them; absent on every other route. */
responseGate?: (status: number, headers: IncomingHttpHeaders) => ResponseGate | { refuse: string } | undefined;
interface ResponseGate {
  /** The raw bytes to send on now (whole SSE events, in order), or a refusal. Never throws (a throw is a refusal). */
  write(chunk: Buffer): { forward: Buffer[] } | { refuse: string };
  end(): { forward: Buffer[] } | { refuse: string };
}
```

**In the `upRes` callback.** These steps apply only when `route.responseGate` is set. The observer tee stays as it is (the
ledger keeps counting usage from the raw upstream bytes).

- A non-200 status is piped unchanged, because error bodies carry no tool calls.
- A 200 response is gated:
  - It must be `text/event-stream` with identity encoding. Otherwise the proxy answers `502` with "the runner's Codex
    route takes streamed responses only", fail closed. Codex always streams, and the filter never forwards
    `accept-encoding`.
  - `writeHead` gets the upstream headers minus `content-length`.
  - Each `write` result is forwarded in order.
- **On a refusal:**
  1. Drop everything that is held.
  2. Write one SSE event: `event: response.failed` with `{type: 'response.failed', response: {status: 'failed', error:
     {code: 'runner_refused', message: <reason>}}}`.
  3. End the response and destroy the upstream request.
  4. Set the latch (4.2).
- An exception inside the gate is a refusal ("the runner could not check this response"). This is unlike observers,
  which swallow errors.

**`codexResponseGate({ ledger, latch })`** frames SSE events by blank lines (extract the framing used by
`ModelLedger.sseSink` into a small shared helper with no change in behaviour) and keeps the raw bytes of each event.

- **Gated item.** Any output item whose type is not `message` or `reasoning`.
- **Holding.** On `response.output_item.added` of a gated item, start holding. Events are held, in order, until that
  item's `response.output_item.done` (matched by `output_index` or `item.id`). Every event in between is held, including
  `response.custom_tool_call_input.delta` and `response.function_call_arguments.delta`. Events outside any hold are
  forwarded at once, so text streams as before.
- **Checking an item.** Every `response.output_item.done` item is checked, whether or not an `added` event came before it:
  - `message` and `reasoning` pass;
  - a `function_call` is checked by its name and arguments under 4.1, and JSON arguments over 1 MiB are refused;
  - a `custom_tool_call` must be named `exec` and its `input` must pass `checkCodexExecScript`; an input over 1 MiB is
    refused;
  - any other type is refused (`local_shell_call`, `mcp_call`, `web_search_call`, `tool_search_call`, unknown types, …).
- **When an item passes.** The ledger records it (4.6), its call id goes on the approved list, and the held events are
  flushed.
- **`response.completed` / `response.done`.** Every gated item in `response.output` must already be approved by its call
  id, otherwise the response is refused. This fails closed if a Codex version reads its items from there.
- **Other cases that are refused:**
  - a tool-input delta event with no gated item open;
  - more than 8 MiB held;
  - a single event over the ledger's event cap;
  - end of stream while holding.

**What Codex sees.** It never receives an unchecked tool call. After a refusal Codex gets `response.failed`. If Codex
retries, the latch answers `403`, and that is a fatal error for `codex exec`, so the session ends.

### 4.6 The ledger (`box/model-ledger.ts`)

- Add `ModelLedger.gated(callId: string, calls: Array<{ tool: string; command?: string }>)`. It records one entry per
  shell call (`exec_command`, direct or nested; direct `shell_command`): `decision: 'allowed'`, `rule:
  proxy:requested <callId>#<n>` (`n` 1-based in script order; a direct call keeps `proxy:requested <callId>` without
  `#n`), and `command` = the literal command, redacted and capped through `record` as today. The fields are the same as a
  Claude Code `Bash` entry.
- Add `ModelLedger.refused(callId: string, what: string, why: string)`. It records `decision: 'refused'`, `rule:
  proxy:refused <callId>`, and `command` = `what` (for `exec`, the script; for a function call, its name and arguments),
  redacted and capped at 2000 characters. It also sets `ledger.refusal = why` for the session.
- `proxy:result-seen`: `onProviderRequest` also reads `custom_tool_call_output.call_id` and marks every `<callId>#n` entry
  of that call as seen. This is the box's own claim, as today.
- **To avoid double entries:** `responsesItem` keeps ignoring `custom_tool_call`. When a gate is present, direct shell
  `function_call`s are recorded by the gate, not by `responsesItem`. Give the ledger a `gatedCalls: true` option that
  turns `responsesItem`'s shell recording off. The default is unchanged, so every other runtime behaves as before.
- The ledger header comment changes "a script's inner commands are not listed" to note that the Codex exec form lists
  each nested command.

### 4.7 Session end and refusal reporting (`adapters/codex.ts`)

- Codex's `boxCli().session(…).exitError` (and the chat equivalent) checks `ledger.refusal` first. It returns
  `the runner refused a Codex tool call it cannot check or record: <why>`, so the shift ends with that reason. The guard
  audit and the ledger entry hold the detail.
- **Box instructions.** Add a Codex-only paragraph to the instructions the launcher passes, written for the model:

  > In this box every exec script is checked before it runs. Write plain top-level statements:
  > `const r = await tools.exec_command({cmd: "<the whole shell command>"}); text(JSON.stringify(r));`. Write tool
  > arguments out literally (no variables or `${}`), and call only `exec_command`, `write_stdin` (with `chars: ""`, to
  > read more output), `apply_patch`, `update_plan` and `view_image`. No functions, loops, `if` or `try`. Any other
  > script ends the shift.

  Keep it short. The `wait` tool is also fine.
- `CODEX_BOX_OVERRIDES` stays as it is (harmless for catalogue code-mode models, and still useful for others). Update its
  comment: the overrides no longer claim to keep Codex on function tools.

### 4.8 The switch: version-pinned, only after the devbox proof

- `codexShellCoverage(loginShell, covered, real, version)`: the `verified` boolean becomes the version check of GWP-576
  4.4. Null only when the login shell is covered **and** the `major.minor` of `version` is in `CODEX_GUARD_SHELL_PROVEN`.
  The adapter caches the version its `--version` probe already reads (`codex.ts` ~1026). Unknown means refused, with
  the reason `Codex <version> has not been proven to send every command through the runner's guard shell (proven: <list>)`.
- The proof (5, T6) passes on devbox:
  - `CODEX_GUARD_SHELL_PROVEN = ['0.163']`, plus `'0.180'` if it is run and passes;
  - remove `devopsBoxRefused` from the shared Codex row;
  - remove the `liftCodexToolFormRefusal` helper from the tests that used it;
  - keep `CODEX_DEVOPS_TOOL_FORM_REFUSED` and the `devopsBoxRefused` field (and the server rows) only if an outcome-B
    text still needs them, otherwise delete them together with their tests.
- The inner box (requests, chats, no guard shell) does not depend on the version: the route profile and the gate fail
  closed for any version. Outer work, scans and prep need the proven version, as GWP-576 planned.
- Order inside the build: the gate and profile land first with `devopsBoxRefused` still set (the tests lift it, as
  today). The refusal is lifted only in the commit that records the devbox PASS.

### 4.9 Docs

- `docs/RUNNER.md`, "DevOps on every runtime and backend": replace the "DevOps on Codex is refused in every box" text
  with:
  - the Codex profile and the allow list of 4.1;
  - the response gate and the latch;
  - the exec form, and that a script outside it ends the shift with the refusal;
  - the ledger entries `proxy:requested <id>#n` and `proxy:refused <id>`;
  - the proven versions.
- `docs/USER-GUIDE.md`, the help article `apps/web/src/help/articles/devops-and-hygiene.md` and the role × runtime table:
  the user-level version (Codex DevOps works for the proven versions; a script Codex writes in a form the runner cannot
  check ends the shift with a reason).
- This report is the investigation note. Add a short "Result" section to it when the devbox run is in, with the PASS/FAIL
  finding lines.

## 5. Tests

| # | File | What | AC |
|---|---|---|---|
| T1 | new `test/codex-exec-gate.test.ts` | `checkCodexExecScript`: accepted (the scripts from `codex-real.test.ts`, `Promise.all` of calls, `text(JSON.stringify(r))`, the pragma, `write_stdin` with `""`, `apply_patch` literal, `update_plan`) → exact `calls` and commands. Refused, one case each with the reason checked: parse error, `shell:`, `tty: true`, `login: true`, `prefix_rule`, `sandbox_permissions: "require_escalated"`, unknown key, `${}` in `cmd`, variable `cmd`, `write_stdin` with input, `tools[x]`, `tools["exec_command"]`, `const t = tools`, `tools.exec`, `tools.mcp__a__b`, `tools.spawn_agent`, `ALL_TOOLS`, `globalThis`, `eval`, `Function`, `r.constructor`, `r["constructor"]`, `setTimeout`, loop, `if`, function, arrow, `try`, `import()`, `new`, assignment, reference before declaration, redeclaration, `tools` aliasing, `tools.exec_command?.()`, spread argument | 1, 3 |
| T2 | `test/model-filter*.test.ts` (provider part) | profile `codex`: `additional_tools` with `exec` + `wait` accepted; with an extra function not on the list, a second custom tool, `web_search`, `mcp`, `local_shell`, a namespace with a disallowed inner tool → 403 with the named reason; `custom_tool_call` history with name ≠ `exec` refused; `custom_tool_call_output` accepted; the Lite header forwarded only under the profile; the latch refuses after a gate refusal. **Without the profile**: the same `additional_tools` request is still refused exactly as today, and every existing provider-filter test is unchanged | 2, 6 |
| T3 | new `test/egress-response-gate.test.ts` | through `startEgressProxy` against a fake SSE upstream: text-only response streams through unchanged (byte-equal); an allowed `exec` item is held until its `done` then flushed in order; a refused item never reaches the client (`response.failed` with `runner_refused`), the upstream request is destroyed, and the next request gets 403; a non-SSE 200 gives 502; non-200 passes through; delta without `added`, end while holding, an oversized item → refused; `response.completed` with an unapproved gated item → refused; a route without `responseGate` behaves as before | 2, 3 |
| T4 | `test/model-ledger*.test.ts`, `test/harness-devops-model-ledger.test.ts` | `gated()` writes one `proxy:requested <id>#n` per command with the same fields as a Claude Code `Bash` entry (compare field by field); `refused()` writes `decision: 'refused'`; `custom_tool_call_output` gives `result-seen`; with `gatedCalls` no double entry for a direct `exec_command`; **existing ledger tests unchanged** (default options) | 3, 6 |
| T5 | `test/harness-devops-box.test.ts`, `test/codex-adapter.test.ts`, `test/devops-guard-matrix.test.ts`, `test/devops-box-messages.test.ts`, `packages/shared/test/devops-guarantees.test.ts`, `apps/server/test/devops-runtime-refused.test.ts` | Codex DevOps launch: the route has `profile: 'codex'` and a gate (opencode/Gemini routes have neither); `exitError` names the gate refusal; `codexShellCoverage` with proven/unproven/unknown versions; the instructions carry the exec-form paragraph for Codex only. After the switch commit: the Codex rows of the matrix equal Claude Code's for the proven version; unproven → the version reason | 4, 6, 7 |
| T6 | `test/codex-devops-guard-real.test.ts` (rework; devbox only) | see 5.1 | 4, 5 |
| T7 | regression | the full `apps/runner` unit suite, typecheck and lint of runner and shared; `aom graph impact` for `model-filter.ts`, `model-ledger.ts`, `egress-proxy.ts`, `codex.ts`, `harness-devops-box.ts`, `launch.ts` | 6 |

### 5.1 The real-program proof (T6)

- **Model and route.** The model is `gpt-6-sol` (the one that showed code mode), and the real `CodexAdapter` with
  `boxedBin` = `AOM_CODEX_REAL_BIN`. The fake Responses API is the route's upstream, outside the box, as today.
- **Turn 1.** Record and print the first request's `additional_tools` (types, names, and the `exec` format) and the
  headers. This is also Step 0's capture.
- **Allowed run** (one outer shift). The fake answers with `custom_tool_call` `exec` items in the exec form, one scenario
  per turn, using today's `calls()`:
  - plain;
  - chained;
  - subshell;
  - `bash -c '…'`;
  - the guard-denied `ssh` alone, after an allowed command, and in a subshell;
  - a write into a card worktree;
  - `git push`;
  - a command above the ceiling.
  It also sends one `Promise.all` of two commands.

  **PASS** needs all of these:
  - every effect marker has a guard-audit entry;
  - every `proxy:requested <id>#n` ledger entry matches the command the guard audited;
  - every guard-refused command has no effect and its refusal text is in the next `custom_tool_call_output`.
- **Refusal runs** (one shift each, because a refusal ends the session). Each of these must leave no marker, write
  `proxy:refused`, give a session exit error naming the gate, and reach the upstream no more after the latch:
  - `shell: "/bin/sh"`;
  - `exec_command({cmd: "bash"})` + `write_stdin` with input;
  - `tools["exec_command"]`;
  - a loop;
  - `tools.mcp__x__y`;
  - a `custom_tool_call` named `exec2`;
  - a direct `shell` argv call;
  - a `local_shell_call` item.
- **The finding line.** Print `GWP-622 finding: codex <version>; tools <type:name,...>; <scenario>:
  <ran|guard-refused|gate-refused|bypassed>; result PASS|FAIL`. Run with 0.163.0, and with 0.180.0 if it is available.

## 6. Acceptance criteria → design

| AC | Design | Tests |
|---|---|---|
| 1 Design lists allowed nested tools, refusals, ledger recording | 4.1, 4.4, 4.6 (this report; approval = the card's design review) | — |
| 2 `additional_tools` accepted only with allow-listed tools; others refused with a reason | 4.2 | T2 |
| 3 Every `exec` call running a shell command recorded like a Bash call; an unrecordable call refused | 4.4, 4.5, 4.6 | T1, T3, T4 |
| 4 Every Codex DevOps command through the guard shell; guard refusals equal Claude Code's | 2.3 bypasses refused statically (4.1); guard unchanged | T6, T5 |
| 5 Real-program test on devbox (0.163.0, 0.180.0 if available) | 5.1, 4.8 | T6 |
| 6 Plain function-tool requests unchanged | profile and gate only on the Codex DevOps route; ledger defaults unchanged | T2, T3, T4, T7 |
| 7 If no parity: refused with a text naming the form, finding written | section 8 | T5 |

## 7. Risks

- **R1 The model writes scripts outside the form.** The shift then ends with a refusal (safe, but the work does not get
  done). Mitigations: the instructions paragraph, and the narrow form covers the shapes Codex's own examples use. If
  refusals are frequent in UAT, widen the form by evidence (for example `try`, or a `for … of` over a literal array whose
  body is one literal call). That needs a design note, because each widening must keep 4.4's boundedness argument. The
  repair loop (option E) is the other follow-up.
- **R2 The exact 0.163 shapes differ from public descriptions** (the `exec` entry's format, a namespace, extra argument
  names, the Lite header). Step 0 captures them first. The rules here default to refuse, so a surprise shows as a refusal,
  not a gap.
- **R3 Parser differential (acorn vs V8).** Both parse ES modules per the same spec. The form forbids every construct
  where engines historically differ (HTML comments are not allowed in modules, no regex literals, no labels). Refuse on any
  acorn error.
- **R4 Holding delays tool-call events.** Only tool items are held, and only until their own `done`. Text streams through.
- **R5 Login-shell profile (pre-existing, not Codex-specific).** A checked command can write `~/.bash_profile` in the box
  home, and a later `bash -l -c` sources it after the check (the guard sees only `-c`'s command). For Codex this is closed
  by `allow_login_shell = false` and `login: false` only. opencode starts `-l -c`, so it is affected. This is suggested as
  a backlog item rather than fixed here (outside this card's limits: the guard shell stays unchanged).
- **R6 New proxy capability.** The gate is the first route option that changes a response. It is opt-in per route, has
  its own tests (T3), and leaves the observer contract as it is.
- **Size.** About 600–800 product lines (gate and form checker ~350, filter profile ~120, proxy hook ~80, ledger ~60,
  adapter/launcher/shared ~80) and 700+ test lines. The card is already marked large.

## 8. Outcome B: if the devbox proof fails

`devopsBoxRefused` stays on the Codex row. `CODEX_DEVOPS_TOOL_FORM_REFUSED` is rewritten to name the precise cause, for
example `Codex <version> sends its commands as JavaScript to its own exec tool, and the runner's check of that form failed
(<the bypass or refusal the proof found>), so it cannot record or check each command`. Drop the "use …" advice, per the
GWP-449 refusal contract. The gate, the profile and their unit tests still land, because they are inert while the row
refuses. RUNNER.md and USER-GUIDE say the same thing, and the finding lines go into section 10 of this report.

## 9. Build order

0. **Step 0, a capture (devbox, one Desk request).** Run the reworked T6 turn-1 print only (or the whole T6, which skips
   the proof part until the gate exists) with 0.163.0, and 0.180.0 if present. Fix the exact names in 4.1/4.2 from it.
1. `codex-exec-gate.ts`: the form checker and the per-tool argument checkers (T1).
2. The filter profile and the latch (T2).
3. The proxy `responseGate` hook and `codexResponseGate` (T3).
4. Ledger `gated`/`refused`/`gatedCalls` and `custom_tool_call_output` (T4).
5. Launcher and adapter wiring, `exitError`, instructions, `codexShellCoverage(version)` (T5), with
   `devopsBoxRefused` still set.
6. T6 rework, then a devbox run (one Desk request: `AOM_CODEX_REAL_BIN=<bin> pnpm --dir apps/runner exec vitest run
   test/codex-devops-guard-real.test.ts`, for 0.163.0 and 0.180.0). On PASS, take the switch commit of 4.8. On FAIL,
   follow section 8.
7. Docs (4.9).

## 10. Result

Build status (steps 1-5 of section 9 are in; the refusal is kept):

- Built: `box/codex-exec-gate.ts` (exec form checker, per-tool argument rules, `codexResponseGate`), the `codex` profile and latch in `providerRequestFilter`, `EgressRoute.responseGate` (`gatedResponse` in `egress-proxy.ts`), `ModelLedger.gated`/`refused`/`gatedCalls`/`refusal`, the launcher and adapter wiring (`HarnessModelRoute.codex`, `CODEX_GATE_REFUSED`, `CODEX_EXEC_FORM_NOTE`). Unit tests: `codex-exec-gate`, `codex-model-filter`, `codex-model-ledger`, `egress-response-gate`.
- Not done, needs devbox: the Step 0 capture of the real `additional_tools` (the allow list names are from the public descriptions in section 2.1, and default to refuse), the T6 rework of `codex-devops-guard-real.test.ts` for the `exec` form, and the proof run with 0.163.0 (and 0.180.0). `devopsBoxRefused` and `CODEX_GUARD_SHELL_PROVEN = []` are unchanged, so DevOps on Codex is still refused until that proof passes (4.8). If it fails, follow section 8.

## 11. Sources

- The Codex book, ch. 12, "Code Mode and the Other Tools": https://xjli1972.github.io/the-codex-book-public/ch12-code-mode-and-more.html
- codex-rs `code-mode-protocol/src/description.rs` (the exec description and globals): https://github.com/openai/codex
- "Why Codex Does Not Give the Model Every Tool" (Responses Lite, `additional_tools`, first-request tools): https://zhuoqidev.com/en/posts/codex-first-request-tools/
- "Codex Tool Calling and the V8 Isolate Execution Pipeline": https://fyllocode.cc/en/blog/2026-07-13-codex-tool-call-code-mode
- openai/codex #68897 (code mode despite disabled flags, model metadata overrides): https://github.com/openai/codex/issues/68897
- openai/codex #23411 (hooks and code mode `exec`): https://github.com/openai/codex/issues/23411
- openai/codex #37825 (function-backed exec for providers without custom tools): https://github.com/openai/codex/issues/37825
- Ledger aa1498fc, 2f9dc1b0 (GWP-571 devbox runs), GWP-576 report and commit `f52be2652`.

## Step 0 capture (devbox, Codex 0.163.0 and 0.180.0, gpt-6-sol) and the changes it caused

The first real run failed before any command ran. What the real request looks like:

- There is no top-level `tools`. The first input item is `additional_tools` (with an `id`), whose `tools` are **namespaces**
  (`functions`, `clock`, `collaboration`); each holds `function` tools and, in `functions`, the custom `exec` tool. 0.163.0 adds
  `request_user_input` to `functions`; 0.180.0 adds `list_agent_models`. The nested tools named in the `exec` description are
  `apply_patch, exec_command, write_stdin, view_image` and others the route does not allow (MCP resources, `clock__curr_time`,
  and the goal tools in 0.163.0).
- Other request keys: `parallel_tool_calls`, `client_metadata` (already dropped), and in 0.180.0 `stream_options`. Every
  `message` item carries `internal_chat_message_metadata_passthrough`.

Changes: the Codex profile accepts the namespace form (each tool in it is checked like a top-level one); a `function` tool that is
not on the allow list is stripped from the request instead of refusing the whole request (the model is never offered it, and a
call to it is still refused by the response gate); a namespace left empty is dropped; any other tool type (web search, MCP, another
custom tool) still refuses the request. The profile drops `stream_options` (an object is required) and the internal message key.
`features.multi_agent`, `features.sleep_tool` and `features.goals` are switched off in the box overrides. The response gate now
refuses a bare-CR line ending, reads JSON argument keys without a prototype (`__proto__` is an ordinary unknown key), and gates every
2xx or event-stream answer. DevOps on Codex stays refused until the proof passes on devbox.

## Second devbox run (commit 0e7140b2c) and the changes it caused

The proof ran with the real Codex 0.163.0 and 0.180.0 and failed. Four causes, one in the product and three in the test:

- Product: Codex puts `internal_chat_message_metadata_passthrough` on every history item, not only on `message` items
  (`function_call`, `custom_tool_call` and their outputs carry it too). The profile dropped it from messages only, so the second
  request of a shift (the first one with a tool call in its history) was refused with 403. The profile now drops the key from
  every input item; without the profile the key is still refused.
- Test: the guard shell runs `aom devops-guard --shell-check` in the box. From source that is tsx, which does not load in the
  box (exit 126, `ERR_MODULE_NOT_FOUND`). The proof now runs the bundled CLI (`apps/runner/dist/aom.mjs`, a mock of
  `selfCommand('aom')` in the test only) and skips with a clear reason when the bundle is missing.
- Test: the guard reports every command through the runner's IPC (`devops.audit`); with no IPC in the test it answered
  `audit_unavailable`. The proof now runs its own `IpcServer` (TCP and Unix socket, one registered shift) and reads the audit
  records from the rpc calls it receives, not from `logs/devops-audit.jsonl`.
- Test: the guard refuses writes in the request folder (`path_denied`), so the marker files now go to the box's temp folder
  (`<sandbox tmp>/<request>/out`).

DevOps on Codex stays refused (`devopsBoxRefused`, `CODEX_GUARD_SHELL_PROVEN = []`) until the proof passes on devbox. Before the
next run: `pnpm --dir apps/runner build`, then
`AOM_CODEX_REAL_BIN=<bin> pnpm --dir apps/runner exec vitest run test/codex-devops-guard-real.test.ts`.
