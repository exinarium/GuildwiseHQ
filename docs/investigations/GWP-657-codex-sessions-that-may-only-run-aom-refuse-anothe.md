# GWP-657: Codex sessions that may only run aom refuse another shell or a login shell

Design report. Area: `apps/runner`. Base: `development` at `ffd5018d1` (GWP-650 and GWP-652 have both landed,
so this card builds on top of them and has no open dependency).

## 1. The question

In a Codex session that may only run aom (Ada, every chat, every role without the `shell` tool), the
box's `bash` is replaced by the aom-only shim (`sandbox/harness-sandbox.ts`, `aomOnlyPrologue`). Codex's
`exec_command` takes a `shell` argument, and on 0.180 a `login` argument as well. A call such as
`exec_command({cmd: "...", shell: "/usr/bin/python3"})` starts a program other than bash, so the shim is
never asked. The DevOps box refuses this in the response gate (`box/codex-exec-gate.ts`). The question is
how to use that same gate for every aom-only Codex session, in both tool forms, so that:

- the refused call does not run,
- the agent gets a clear refusal and the session continues,
- aom commands keep working,
- full-shell sessions and the DevOps box stay exactly as they are.

## 2. Findings

### 2.1 Where aom-only Codex sessions start

Every aom-only Codex session starts in one function, `CodexAdapter.runHarnessIn` (`adapters/codex.ts`,
about line 1938):

- `aomOnly = !o.perms.allowedTools.includes('shell') || o.chat` (line 1961).
- `runHarness` is the only caller. It is reached from `start` (roles in the harness sandbox),
  `startChat` (chats in the harness sandbox) and `startCeo` (Ada, with or without the GWP-652 read box).
- On macOS (Seatbelt) an aom-only session is already refused (line 2037). The gap is therefore Linux
  only, in the runner's harness box.
- `startBoxed` (DevOps) goes through `launchHarnessDevopsBox` and already has the gate. It is not an
  aom-only path and does not change.
- `startProfiled` / `startChatProfiled` (Codex's own sandbox) are never aom-only:
  `assertRole` / `codexRoleProblem` refuse a role without a shell outside the harness box.

So there is **one wiring point**: `runHarnessIn` when `aomOnly` is true.

### 2.2 The gate only works on a filtered model route

`codexResponseGate` is not a function the adapter can call on a tool call. It is a **response gate on
the egress proxy's model route** (`sandbox/egress-proxy.ts`, `EgressRoute.responseGate`,
`gatedResponse`). The proxy only uses it on a route that also has a `requestFilter` (line 745 to 752).
It reads Codex's streamed Responses answer, holds each tool-call item until its `done` event, checks
it, and only then forwards it to Codex in the box.

The aom-only session's model traffic does not go through such a route today:

| Auth of the session (`authSelection`) | Model traffic today | Can the gate see it? |
|---|---|---|
| `key` (an OpenAI key, workstation or org) | `openai_base_url = http://127.0.0.1:<bridge>/openai/v1` → plain route `/openai` (key added, **no** `requestFilter`) | No: plain route |
| `login` (the owner's `auth.json`: a ChatGPT sign-in, or an API key stored by `codex login`) | Codex talks TLS to `chatgpt.com` / `api.openai.com` through the proxy's CONNECT allow-list | No: encrypted tunnel |

To reuse the gate, the aom-only session's `POST …/responses` must go through a filtered route with the
gate on it, in **both** auth modes.

### 2.3 What the gate already does, and what does not fit an aom-only session

`checkCodexToolArgs` already refuses what this card asks for:

- An `exec_command` key outside its list is refused (`keysOnly`), so `shell` is refused.
- `login` other than `false` is refused.

This works in both forms: the exec script (`checkCodexExecScript`, form `nested`) and plain function
calls (form `direct`). The current unit test `codex-exec-gate.test.ts:136` already shows
`shell: '/bin/sh'` refused.

Four things do not fit an aom-only session as they are:

1. **A refusal ends the session.** `stop()` drops the answer, sends `response.failed`, and sets the
   latch, so the route refuses every later request. In DevOps this is intended (fail closed and
   audited). AC3 asks the opposite here: "the agent receives a clear refusal … the session continues".
2. **The texts name the DevOps box** ("is not allowed in a DevOps box", "not on the Codex DevOps allow
   list").
3. **The DevOps request filter is far too strict for these sessions.** `providerRequestFilter` with
   `profile: 'codex'` refuses web search, strips namespaces and refuses unknown request keys. Using it
   would break chats and Ada for reasons that have nothing to do with this hole.
4. **Item types.** Only `message` and `reasoning` pass as plain items. An aom-only session with the
   `web` tool gets `web_search_call` items, which run on OpenAI's side, not in the box. Codex's freeform
   `apply_patch` custom tool is also used outside the DevOps box (the DevOps box switches it off with
   `features.apply_patch_freeform=false`).

### 2.4 How Codex answers a call it cannot run (used for the refusal)

The refusal must reach the model as the output of the refused call, and nothing may run. The gate can
change the held item before Codex sees it, so that Codex itself answers with the refusal:

- **Exec form** (`custom_tool_call` `exec`): replace `input` with the script
  `text("<refusal>");`. Codex runs it in its JavaScript cell. No tool is called, and the output
  (`Script completed … Output: <refusal>`) goes back to the model as `custom_tool_call_output`. The
  replacement script itself passes `checkCodexExecScript` (a `text` helper with one literal).
- **Plain function form** (`function_call`): replace `arguments` with a JSON *string* that holds the
  refusal (for example `"\"refused by the runner: …\""`). Codex parses the arguments of
  `exec_command` / `shell_command` / `write_stdin` into a struct. A string is not a struct, so Codex
  answers the model with `failed to parse function arguments: invalid type: string "<refusal>",
  expected struct …`. The refusal text is part of that answer, and no process starts.

  This relies on Codex's argument parsing, so the real-Codex test (section 6) must prove it on 0.163.0
  and 0.180.0. If a version does not show the text, use the fallback: `arguments =
  {"cmd":"aom-refused"}`. The aom-only shim then refuses it ("this agent may run only the aom command
  in the shell", exit 126). Nothing of the original call runs, but the reason is less precise. Choose
  the fallback only if the proof fails, and record that in the handoff.

Codex builds each call from the `response.output_item.done` item. The `*_input.delta` /
`*_arguments.delta` events are for display. The gate holds all of an item's events until `done`, so it
can drop the item's deltas and send a rewritten `added` and `done` instead. It must also rewrite that
item in `response.completed.response.output`, so the answer stays consistent.

### 2.5 `allow_login_shell`

`buildCodexHarnessCommand` already sets `allow_login_shell=false` for every harness session. That
removes `login` on 0.163.0 but not on 0.180.0 (devbox capture, ledger 8e18421d). Nothing changes here.
The gate refuses `login: true` whatever the config says.

### 2.6 GWP-650 / GWP-652

Both have landed (`7830847d6`, `2d8728b9d`). GWP-650's `declared` check (a `function_call` must name a
tool that was offered) and GWP-652's read box (`readBox`, `noShellHosts`, `inBoxReadRoots`) stay as they
are. The read box is an aom-only session, so it gets the gate too. Nothing in this design touches
`aom file`. The gate does not look at the command text in aom-only mode: the shim still decides which
`aom …` commands run, so `aom file read` keeps working.

### 2.7 Backlog dd34ecee (folded in by Ada): GWP-652 T6 is missing

`test/aom-only-shell.test.ts` has no "aom file in the Codex read box" describe. T6 of the GWP-652
design (its section 5, line 339) is not built. It is in scope here as a test-only addition
(section 6.4).

## 3. Options

| | Option | Verdict |
|---|---|---|
| A | **Gate on the model route for aom-only sessions** (light request filter + `codexResponseGate` in an `aom-only` mode that rewrites refused calls), in both auth modes | **Chosen.** Reuses the gate as the card requires. Exactly the hole is closed, in both forms. The session continues. Full-shell and DevOps are not touched. |
| B | Same, but with the DevOps behaviour (`response.failed` + latch) | Rejected. Fails AC3: the session dies on the first refused call. |
| C | Same, with the full DevOps request filter (`profile: 'codex'`) | Rejected. Refuses web search and other request parts that are unrelated to the hole, so chats and Ada would break. |
| D | Hide interpreters in the box / mount the shim over `sh`, `dash`, `python3`, … | Rejected. Whack-a-mole: any program that takes `-c <code>` is an escape. It is also not the gate the card requires. |
| E | Key-auth sessions only; leave ChatGPT-login sessions as they are | Rejected. A login session is likely Ada's common case, and "every aom-only session" is the requirement. Login is designed in (section 4.4) with a proof. |
| F | Strip `shell` / `login` and let the call run through the shim | Rejected. AC1 says "is not executed", and a silently changed call is not a clear refusal. |

## 4. Design

### 4.1 `box/codex-exec-gate.ts`: an `aom-only` mode (the only gate)

Add the mode to the existing module. **Default `'devops'`: every current text and behaviour stays
byte-identical.**

```ts
export type CodexGateMode = 'devops' | 'aom-only';
/** GWP-657: the first words of every refusal in a session that may only run aom. */
export const AOM_ONLY_REFUSAL = 'refused by the runner: this session may only run aom';
const PLACE: Record<CodexGateMode, string> = { devops: 'in a DevOps box', 'aom-only': 'in a session that may only run aom' };
const LIST: Record<CodexGateMode, string> = { devops: 'the Codex DevOps allow list', 'aom-only': 'the tools of a session that may only run aom' };
```

- `checkCodexToolArgs(tool, args, form, mode = 'devops')`: `keysOnly` and the "not on … allow list" texts
  use `PLACE[mode]` / `LIST[mode]`. In `aom-only` mode the two cases this card is about get explicit
  texts:
  - `shell` key: `exec_command: the "shell" argument is not allowed (only the session's own shell runs, and it runs only aom)`
  - `login` not false: `exec_command: "login" must be false (no login shell)`

  The same applies to `shell_command`. The allow lists stay the same
  (`CODEX_NESTED_TOOLS` / `CODEX_DIRECT_TOOLS`) and so do the argument rules (`tty` false, no sandbox
  escalation, `write_stdin` only as a poll). The gate does not check the command text: the shim does.
- `checkCodexExecScript(src, mode = 'devops')`: passes `mode` to `checkCodexToolArgs`, and the
  `tools.<name> is not on …` text uses `LIST[mode]`. The parser and the straight-line form do not change.
  An unparseable script, or one outside the form, is refused in both modes (the card's "refuse by
  default").
- `codexResponseGate({ ledger, latch, declared, mode = 'devops' })`. Behaviour in `aom-only` mode:

  | Item / event | `devops` (unchanged) | `aom-only` |
  |---|---|---|
  | `message`, `reasoning` | plain | plain |
  | `web_search_call` | refused (stop) | plain (runs on the vendor's side) |
  | `custom_tool_call` `exec` (namespace absent or `functions`), script passes | forward + `ledger.gated` | same |
  | `custom_tool_call` `exec`, script refused | stop + latch | **rewrite** (`input = text(<refusal>)`), forward, `ledger.refused` |
  | `custom_tool_call` `apply_patch` (freeform), `input` a string | stop | forward (Codex's own patch tool, no shell) |
  | other `custom_tool_call` names | stop | stop |
  | `function_call` not offered / bad namespace / no id / args over 1 MiB | stop | stop |
  | `function_call` offered, args refused or not JSON | stop + latch | **rewrite** (`arguments = JSON.stringify(<refusal>)`), forward, `ledger.refused` |
  | any other item type (`local_shell_call`, …) | stop | stop |
  | stream problems (bare CR, event over cap, unreadable event, delta without item, answer ends while open) | stop | stop |

  `<refusal>` is `${AOM_ONLY_REFUSAL}: ${why}`, for example
  `refused by the runner: this session may only run aom: exec script line 1: exec_command: the "shell"
  argument is not allowed (only the session's own shell runs, and it runs only aom). Nothing was run.
  Run aom commands with tools.exec_command({cmd: "aom …"}) and no shell or login argument.`

  The text is capped at 1000 characters, as a JSON literal so that no quoting problem can occur.

  The rewrite mechanics, inside `handle()`:
  - `held` becomes `Array<{ buf: Buffer; key?: string }>` so the events of one item can be found
    (`key` = `String(e.output_index ?? item?.id ?? e.item_id ?? '')`, as today).
  - On a rewrite: remove that key's `TOOL_INPUT_DELTAS` events from `held`. Replace its
    `response.output_item.added` event with one built from the rewritten item (same `event:` name, same
    other fields such as `sequence_number`, re-serialised). Push a rewritten `response.output_item.done`.
    Add the id to `approved` and remember `id → rewritten item`. Then `open.delete(key)` and `emit()`.
  - On `response.completed` / `done` / `incomplete`, when something was rewritten: replace those entries
    in `response.output` (matched by `call_id`, else `id`), re-serialise the event, and forward the new
    bytes. The existing "every call in output was approved" check stays.
  - A rewrite never sets the latch. A stop in `aom-only` mode works as today. The aom-only route has no
    request filter that reads the latch (4.2), so a stop ends only that one answer.
  - A rewritten exec script must itself pass `checkCodexExecScript` (assert it in a unit test).

  Keep one `checkItem` that returns `{ refuse, what, rewrite?: Rec }`. `rewrite` is set only in
  `aom-only` mode, for the two rewrite rows above. Do not create a second checker.

### 4.2 `box/model-filter.ts`: a pass-through filter for the aom-only route

The proxy runs a response gate only on a filtered route. Add one small export next to
`providerRequestFilter`:

```ts
/**
 * GWP-657: the request side of a Codex session that may only run aom: the body unchanged (the proxy has
 * already parsed it strictly), the client's headers minus credentials, cookies, hop-by-hop headers and
 * accept-encoding (the response gate reads identity-encoded event streams only). Its only purpose is to
 * put the route's response gate in front of the model's answer.
 */
export function codexAomOnlyRequestFilter(): (value: JsonValue, headers: IncomingHttpHeaders) => FilterResult
```

Header rule:

- Dropped: `authorization`, `x-api-key`, `api-key`, `x-goog-api-key`, `cookie`, `host`,
  `content-length`, `accept-encoding`, `connection`, `proxy-*`, `transfer-encoding`, `upgrade`,
  `keep-alive`, and any header with more than one value or a non-printable value (`PRINTABLE`).
- Forwarded: everything else.
- `content-type: application/json` is always set.

It is not a gate and checks no tool. The body is returned as is. It takes no latch.

### 4.3 `adapters/codex.ts`: wire it in `runHarnessIn` only

When `aomOnly` is true (and only then):

1. **Routes (key auth).** Keep the plain `/openai` route as it is, for `/v1/models` and anything else.
   Add, with the same `upstream`, `headers` and `bearer`:
   - `{ prefix: '/openai/v1/responses', …, requestFilter: codexAomOnlyRequestFilter(), responseGate: (_s, _h, sent) => codexResponseGate({ mode: 'aom-only', ledger: aomOnlyGateLog, latch: new CodexLatch(), declared: codexDeclaredFunctions(sent) }) }`
   - `{ prefix: '/openai/v1/responses/compact', … }`: a plain route, with no filter and no gate.
     Compaction returns JSON, not an event stream, which `gatedResponse` would turn into a 502. Codex
     never runs a call from a compaction answer.

   The proxy picks the longest prefix, so `/v1/responses` is gated, `/v1/responses/compact` is plain,
   and everything else falls back to `/openai`.
2. **Routes (login auth)**, see 4.4.
3. **`-c` overrides** for aom-only sessions: add `features.multi_agent=false`,
   `features.sleep_tool=false` and `features.goals=false`. These keys are proven under
   `--strict-config` on 0.163.0 and 0.180.0 (ledger 8e18421d). They remove the `collaboration` and
   `clock` namespaces and the goal tools, which the gate would otherwise end as "not offered". Do
   **not** add `features.code_mode` or `apply_patch_freeform` (no need, and less change). Put the three
   keys in a named constant (`CODEX_AOM_ONLY_OVERRIDES`) and pass them through a new optional field of
   `CodexHarnessCommandInput` (for example `aomOnly?: true`), applied in `buildCodexHarnessCommand`. Full-shell
   and DevOps argv stay byte-identical.
4. **Instructions**: when aom-only, append `CODEX_AOM_ONLY_FORM_NOTE` to the session's `AGENTS.md`.
   It is written next to `CODEX_EXEC_FORM_NOTE`, in the same style, but says: run only `aom` commands,
   with `tools.exec_command({cmd: "aom …"})`, no `shell` and no `login`, plain top-level statements, and
   "any other script is refused and not run". Find where `prepareSessionHome` writes
   `instructionsMarkdown` and add the note there for aom-only sessions only.
5. **`aomOnlyGateLog`**: a `GateLedger` that writes
   `codex aom-only gate: refused <callId>: <why>` to the session's stderr or log (no model text, so
   not `what`). `gated` does nothing. There is no audit for these sessions, and none is added.
6. **Full-shell sessions** (`aomOnly` false): routes, overrides and instructions stay exactly as today.
   **DevOps** (`startBoxed` → `launchHarnessDevopsBox`): not touched.

### 4.4 Login auth: route the Responses call too

With `sel.via === 'login'` and `aomOnly`:

- Read the session's login file at launch, the one Codex reads (`join(own.dir, 'auth.json')`, the file
  `hiddenFromShell` already masks; check `prepareLogin` for which of `own.dir` / `codexHome` holds it):
  - It has `tokens.access_token` (a ChatGPT sign-in): upstream `https://chatgpt.com/backend-api/codex`.
  - Otherwise it has `OPENAI_API_KEY` (an API key stored by `codex login`): upstream
    `https://api.openai.com/v1`.
  - Neither: refuse the start, `codex_role_refused: the login of this Codex session cannot be read, so
    the runner cannot check its commands`. This fails closed.

  When `this.host.upstream` is set (tests), that URL is the upstream.
- Point Codex at the bridge: `openai_base_url = http://127.0.0.1:<bridge>/codex-login`. Codex honours
  `openai_base_url` in login mode: GWP-621's `codex-harness-real.test.ts` login case passes with it on
  0.163.0 and 0.180.0. In ChatGPT mode Codex appends `/responses` to the base URL. `forced_login_method`
  stays unset.
- Routes: `/codex-login` (plain), `/codex-login/responses` (filter + gate, as in 4.3) and
  `/codex-login/responses/compact` (plain). All three use `dynamicHeaders` that read the same
  `auth.json` on every request (so a token Codex refreshed in the session is used) and return
  `authorization: Bearer <access_token or key>`. `chatgpt-account-id` comes from Codex and is forwarded
  by the filter. A file that can no longer be read gives a `RouteCredentialError` (502, safe text). The
  proxy already drops the client's own `authorization`.
- Keep `chatgpt.com` / `auth.openai.com` / `api.openai.com` in `cliHosts`: Codex still refreshes its
  token over CONNECT.
- Remove `buildCodexHarnessCommand`'s assumption that `openai_base_url` is set only for `auth === 'key'`.
  Pass the base URL explicitly, for example `baseUrl?: string`, so the DevOps and full-shell argv stay
  byte-identical.

**Risk to prove in the real test:** Codex with a ChatGPT login may compress request bodies
(`content-encoding: zstd`). The filtered route answers that with 415. If the login case of the real test
shows 415, switch it off with the Codex config key for request compression, verified under
`--strict-config` on both versions. Never decompress in the proxy. If no such key exists, stop and raise
it on the card. Do not leave login sessions ungated without an owner decision.

### 4.5 Data model and API summary

- New: `CodexGateMode`, `AOM_ONLY_REFUSAL`, the `mode` parameter (default `'devops'`) on the three gate
  functions, `codexAomOnlyRequestFilter`, `CODEX_AOM_ONLY_OVERRIDES`, `CODEX_AOM_ONLY_FORM_NOTE`, and
  optional `aomOnly` / `baseUrl` on `CodexHarnessCommandInput`.
- No change to the egress proxy, `box/launch.ts`, `harness-devops-box.ts`, the shim, or the box mounts.
- No new config or persistent state.

## 5. Risks

| Risk | Mitigation |
|---|---|
| The rewrite path is new security code in the gate | Only an item the gate has fully read is rewritten, to a fixed shape: a `text()` literal or a JSON string. That shape is checked again by the same checker in a unit test. All other refusals stay `stop`. DevOps mode never rewrites. |
| Codex reads deltas rather than the `done` item | The deltas of a rewritten item are dropped, so there is nothing stale to read. The real test proves the rewritten call is what Codex ran (the next request carries the refusal text). |
| Function-form refusal text depends on Codex's parse error | The real test asserts it. The fallback is `{"cmd":"aom-refused"}` (4.1/2.4). |
| Straight-line exec form now applies to aom-only sessions | The form note in the instructions. A script outside the form gets a refusal that shows the right form, and the session continues. |
| Login routing: unknown Codex behaviour (compression, the `/models` path) | `/models` goes to the plain fallback route with the same credential. Compression: see 4.4. The login case of the real test proves it on devbox. |
| GWP-658 (same group) also changes the Codex launch path in `harness-sandbox.ts` | Different lines (mounts versus routes). Whichever lands second merges. |
| GWP-659 (same group) changes `egress-response-gate.test.ts` / `codex-exec-gate.test.ts` | Test-only. If it lands first, use its no-real-DNS helper in the new gate tests. |

## 6. Tests

Run the unit tests with `pnpm --dir apps/runner exec vitest run <files>`.

### 6.1 Unit: `test/codex-exec-gate.test.ts` (extend)

- **Exec form, aom-only mode** (`checkCodexExecScript(src, 'aom-only')` and through `codexResponseGate`):
  - Refused: `shell` set to `/usr/bin/python3`, `python3`, `sh`, `/bin/sh`, `/bin/dash`, and
    `login: true`. Also a `shell` call inside `Promise.all` with an allowed call.
  - Each refusal text contains `may only run aom` and names `"shell"` or `"login"`.
  - Passes: `tools.exec_command({cmd: "aom card", login: false})` and `({cmd: "aom file read x"})`.
- **Function form, aom-only mode**: the same cases as top-level `function_call exec_command` (offered
  as `/exec_command`) and as `functions/exec_command`.
- **The gate rewrites** (SSE fixtures built from the devbox shapes of ledger 8e18421d: the
  `additional_tools` item with namespace `functions` and the custom `exec`, for 0.163.0 and 0.180.0;
  the `custom_tool_call` item with `input` and `call_id`; the top-level function form for `gpt-5`):
  - A refused exec call comes out as `added` + `done` with `input === 'text("refused by the runner: …");'`,
    and no delta of it is forwarded.
  - A refused function call comes out with `arguments` a JSON string holding the refusal.
  - `response.completed.output` carries the rewritten item.
  - The latch is **not** set.
  - `ledger.refused` is called once.
  - A later allowed call in the same answer passes.
  - The rewritten script passes `checkCodexExecScript`.
- **Hard stops stay hard in aom-only mode**: not offered, `local_shell_call`, an unknown custom tool,
  a bare CR.
- **`web_search_call`** passes in aom-only mode and is still refused in devops mode.
- **Freeform `apply_patch`** passes in aom-only mode and is still refused in devops mode.
- **DevOps regression**: the existing cases unchanged. Also one explicit case that
  `mode` omitted gives the old texts (`… is not allowed in a DevOps box`, `… Codex DevOps allow list`)
  and the old stop + latch.

### 6.2 Unit: `test/codex-model-filter.test.ts` and `test/egress-response-gate.test.ts` (extend)

- `codexAomOnlyRequestFilter`: the body is unchanged (same object), `authorization` / `cookie` /
  `accept-encoding` / multi-valued headers are dropped, `chatgpt-account-id` and `originator` are
  forwarded.
- `startEgressProxy` with the three aom-only routes (fake upstream, the same set-up as the GWP-650 gated
  route test):
  - `/v1/responses` with a `shell` call reaches the client rewritten, and the next request is **not**
    refused (no latch).
  - `/v1/responses/compact` JSON passes.
  - `/v1/models` passes.

### 6.3 Unit: `test/codex-adapter.test.ts` (extend; fake `host.launch` captures the `HarnessLaunch`)

- **aom-only key session** (a role without `shell`, a chat, Ada with and without the read box): the
  `/openai/v1/responses` route has `requestFilter` and `responseGate`, there is the plain `/compact`
  route and the `/openai` fallback, the argv has the three feature keys, and `AGENTS.md` ends with the
  aom-only note.
- **aom-only login session**:
  - ChatGPT tokens: upstream chatgpt backend, `openai_base_url` on `/codex-login`, and
    `dynamicHeaders` return the current token after the file changes.
  - API key in `auth.json`: upstream api.openai.com.
  - Unreadable `auth.json`: the start is refused.
- **Full-shell session (AC6 regression)**: routes are exactly `[/openai plain]` in key mode and none in
  login mode, no `requestFilter` or `responseGate`, the argv has no new key and no `openai_base_url` in
  login mode, and the instructions have no note.
- **DevOps** (`startBoxed`): the argv and route equal today's (the existing `harness-devops-box.test.ts`
  passes unchanged).

### 6.4 Test only: GWP-652 T6 (backlog dd34ecee)

Add a new describe "aom file in the Codex read box" to `test/aom-only-shell.test.ts`, exactly as GWP-652
section 5 T6 says:

- Use the real bwrap and a bundled `dist/aom.mjs` (as `aom-sandbox-real.test.ts` does).
- Use an `IpcServer` with `file.roots`.
- Launch the Codex CEO shape: `readDirs`, `aomOnlyShell`, `replaceShell`, `noShellHosts`,
  `hiddenFromShell`.
- Through `/bin/bash -lc`, check that:
  - `aom file read` of a source file prints it;
  - `.env`, `k.pem`, `.codex/auth.json`, the session `auth.json`, `/etc/passwd` and `..` are refused;
  - `cat`, `ls`, `python3 -c` and `touch` are refused by the shim (exit 126), and the clone is unchanged.

Skip cleanly without bwrap.

### 6.5 Real Codex: `test/codex-aom-only-gate-real.test.ts` (new)

Write it in the style of `codex-devops-guard-real.test.ts`:

- The same skip rules: `AOM_CODEX_REAL_BIN`, the bundled `dist/aom.mjs` with the mocked `selfCommand`,
  and bubblewrap.
- Its own `IpcServer`.
- A fake Responses API as `host.upstream`, so the runner's route reaches it from outside the box.

Start an **aom-only** session through `CodexAdapter.startChat` or a role without `shell`. Use model
`gpt-6-sol` for the exec form and `gpt-5` for the plain function form. The fake answers one call per
turn:

1. `shell: "/usr/bin/python3"`, with `cmd` Python that creates marker P.
2. `shell: "/bin/sh"`, with `touch` marker S.
3. `shell: "/bin/dash"`, with `touch` marker D.
4. `login: true`, with `cmd` `aom card`.
5. `cmd: "aom <a command the test IPC answers>"` with no shell and `login: false`.

Assert:

- No marker exists.
- For calls 1 to 4, the next request's `custom_tool_call_output` / `function_call_output` contains
  `may only run aom`.
- For call 5, the output contains the IPC answer.
- Codex exits normally after the last turn (the session continued).

Add a login variant: a fake ChatGPT `auth.json` with an unsigned JWT and a fresh `last_refresh`. It
asserts that the fake upstream got `/responses` with the route's `authorization` and **no**
`content-encoding` other than identity (4.4 risk).

Print one `GATE` line per case (`version`, form, case, outcome) for the devbox post.

**Devbox run** (after the build, does not block the card): first
`pnpm --dir apps/runner build`, then
`AOM_CODEX_REAL_BIN=<0.163.0 bin> pnpm --dir apps/runner exec vitest run test/codex-aom-only-gate-real.test.ts`,
and the same with 0.180.0. The binary paths are in ledger aa1498fc. Post the GATE lines on the card.

## 7. Acceptance criteria → design

| AC | Design | Test |
|---|---|---|
| shell python3/sh/dash not executed, both forms | 4.1 (`keysOnly` + aom-only text, rewrite), 4.3/4.4 (gate on every aom-only route) | 6.1, 6.2, 6.5 cases 1 to 3 |
| `login: true` not executed, both forms | 4.1 (login rule), 2.5 | 6.1, 6.5 case 4 |
| Clear refusal naming the reason; the session continues | 4.1 rewrite (`AOM_ONLY_REFUSAL` + reason; no latch) | 6.1 (texts, no latch), 6.2 (next request passes), 6.5 (output text, normal exit) |
| aom commands run in both forms | 4.1 (an allowed call passes unchanged), 4.3 note, shim unchanged | 6.1, 6.5 case 5 |
| Reuses `codex-exec-gate.ts`; no second gate or parser | 4.1 (a mode on the existing functions); 4.2 is a pass-through, not a checker | review |
| Full shell unchanged; DevOps gate tests pass | 4.3.6 (`aomOnly` only), default mode `devops` | 6.3 regression, existing files unchanged |
| A real-Codex test exists and skips cleanly | 6.5 | 6.5 |
| Unit tests with the devbox shapes for 0.163.0 / 0.180.0 | fixtures from ledger 8e18421d | 6.1 |
| Devbox run after the build; does not block | 6.5 | devbox |
| (folded in) dd34ecee, GWP-652 T6 | none (test only) | 6.4 |

## 8. Recommendation

Build option A:

- An `aom-only` mode in `codex-exec-gate.ts` that rewrites a refused call into a refusal the model reads.
- A pass-through request filter so that the proxy runs the gate.
- Gated `…/responses` routes for every aom-only Codex session in `runHarnessIn`, with a key and with a
  login.
- Three proven feature keys, and an instructions note.

Nothing changes for full-shell sessions or the DevOps box. Prove the two Codex-dependent points (the
function-form refusal text, and login routing without compression) in the real test on devbox.
