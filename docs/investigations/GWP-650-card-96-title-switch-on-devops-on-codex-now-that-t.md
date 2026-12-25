# GWP-650: switch on DevOps on Codex for the proven versions 0.163.0 and 0.180.0 (design)

Status: design for build. Repository: GuildwiseHQ (`packages/shared`, `apps/runner`, `apps/server`, `apps/web` help, docs;
e2e specs through the tester). Design base: `development` at `378298c96`. Depends on GWP-641 (and through it GWP-636).
Designs followed: GWP-622 (sections 4.2, 4.5, 4.8 and its Step 0 / second-run notes), GWP-576, GWP-509, GWP-449 (refusal
contract). Size: large (shared rule, runner adapter, filter, gate, proxy, server, tests, docs).

## 1. The question

The devbox proof (`apps/runner/test/codex-devops-guard-real.test.ts`) passed on 24 December with the real Codex 0.163.0 and
0.180.0 on top of GWP-622 and GWP-636. DevOps on Codex is still refused everywhere (`devopsBoxRefused` on the shared Codex
row, `CODEX_GUARD_SHELL_PROVEN = []`). What has to change so that:

- exactly 0.163.0 and 0.180.0 run DevOps, and every other version, or an unreadable one, is refused with a clear text by the
  runner **and** the server;
- the Codex filter profile keeps only the `functions` namespace, and the response gate checks `function_call.namespace`;
- `CODEX_DEVOPS_TOOL_FORM_REFUSED` stops saying the route cannot read the form;
- `gatedResponse` never turns an upstream error answer into 200;
- the audit and the guard stay as strong as they are?

## 2. Findings

### 2.1 Where the refusal lives today

| Place | What it does |
|---|---|
| `packages/shared/src/models/runtimes.ts:216` | `CODEX_DEVOPS_TOOL_FORM_REFUSED` ("… which the runner's audited model route cannot read …: use Claude Code, opencode or the Gemini CLI"). |
| `runtimes.ts:240` | Codex row `devopsBoxRefused: CODEX_DEVOPS_TOOL_FORM_REFUSED`. |
| `runtimes.ts:432` `devopsRuntimeProblem` | `if (g.devopsBoxRefused) return devopsGuaranteeProblem(ALL, g.devopsBoxRefused)`. Every DevOps path goes through it: `devopsWorkProblem`, `devopsUnboxedProblem`, `devopsHomeRuntimeProblem`, `runtimeRoleRefusal` (server `assertRuntimeFitsRole`, web dialogs), runner routing (`runner.ts:5179`), the adapter start (`codex.ts:1989` `harnessDevopsRefusal`) and `launchHarnessDevopsBox`. |
| `apps/runner/src/adapters/codex.ts:794` | `CODEX_GUARD_SHELL_PROVEN: readonly string[] = []`; `codexShellCoverage(loginShell, covered, real, verified = PROVEN.length > 0)`: a **boolean**. One proven entry would prove every version (GWP-622 4.8 asked for a version check; it was never built). |
| `codex.ts:1216` `guardShellMissing()` | guard-shell probe, then `host.shellCoverage` hook or `codexShellCoverage(userInfo().shell)`. No version anywhere. |
| `codex.ts:1050` `capabilities()` | runs `cfg.bin --version`, takes `/(\d+)\.(\d+)\.(\d+)/` (a **prefix** match: `0.163.0-alpha.2` reads as `0.163.0`), reports it as `RuntimeInfo.version`; `'unknown'` when the binary does not run. The DevOps path never reads it. |
| `codex.ts:1228` `boxedBin()` | the binary a DevOps box really starts: `lookupBin(cfg.bin, PATH)` with forbidden roots; tests replace it with the `boxedBin` host hook. |
| server `commands/agents.ts:232` `assertRuntimeFitsRole` / `sandboxGate` | refuses moving/hiring DevOps on Codex (`runtime_not_for_role`). `sandboxGate` already loads `workstations.runtimes`, which holds each runtime's reported `version`. |
| server `commands/devops.ts:279` `alignDevopsRuntime` | `accepted(id) = devopsHomeRuntimeProblem(id) === null`: no environment, so Codex is never accepted today. It has the runner's report (`AlignRuntime.version`). |
| server `commands/devops-refusal.ts` | only passes the runner's text on (`runtimeRefusalOf` strips `runtime_role_refused:` / `codex_role_refused:`), and `runtimeRefusalText` adds a fixed suffix. No Codex rule of its own. |

So the server **can** know the version (the runner reports it), and the runner reads it but never uses it for DevOps.

### 2.2 The filter and the gate (GWP-622 as built)

- `model-filter.ts` `stripTools` (line 919): non-`functions` namespaces lose their `function`/`custom` tools, but a
  namespace that still holds another tool type (`web_search`, `mcp`, …) is **kept**, and then the whole request is refused
  by `checkCodexTool`. `checkCodexTool` never checks the namespace **name**.
- `checkCodexItem` (line 1092): a history `function_call` with a namespace other than `functions` is refused; a missing one
  passes.
- `codex-exec-gate.ts:493` `checkItem`: a `function_call` with `namespace` other than `functions` is refused; a **missing**
  namespace passes. `custom_tool_call` is not checked for a namespace at all.
- The ledger (owner answer 8e18421d) shows the real code-mode form: no top-level `tools`; `additional_tools` holds
  namespaces `functions` (with `exec`, `wait`, …), `clock`, `collaboration`. The same answer says `gpt-5` is not in Codex's
  catalogue, **so Codex sends plain top-level function tools for it**, and the proof still has a "gpt-5 (plain function
  tools)" case (`codex-devops-guard-real.test.ts:387`) whose fake API answers `function_call` items **without** a
  namespace (line 219). This matters for requirement 2 (section 3.3).

### 2.3 The status bug in `gatedResponse`

`egress-proxy.ts:814`: every 2xx answer **and every answer that claims `text/event-stream`** goes to `gatedResponse`.
`gatedResponse` then calls `res.writeHead(200, headers)` (line 387) and `refuseNow` writes `200` too (line 356). So an
upstream `429`/`500` with an event-stream body reaches Codex as `200`: Codex would read a rate limit or a server error as a
normal (empty or failed) turn instead of retrying or reporting it, and the ledger's `usageLimit`/`authFailed` view
(proxy-side) and Codex's own view disagree. Non-event-stream errors (JSON `429`) already pass through with their status
(`egress-response-gate.test.ts:151`).

### 2.4 Tests that pin the refusal

- `helpers/codex-tool-form.ts` `liftCodexToolFormRefusal()` deletes `devopsBoxRefused` for a describe block; used by
  `devops-guard-matrix`, `devops-box-messages`, `harness-devops-box`, `harness-devops-runner`, `devops-parity-records`,
  `codex-devops-guard-real`.
- Messages: `devops-box-messages.test.ts:36-62`, `devops-guard-matrix.test.ts:165,212`, `harness-devops-box.test.ts:426-490`
  (also `CODEX_GUARD_SHELL_PROVEN`/`_UNPROVEN`), `packages/shared/test/devops-guarantees.test.ts:276-288`,
  `apps/server/test/devops-runtime-refused.test.ts:136-165,248-262`, `codex-model-filter.test.ts` (`CODEX_GATE_REFUSED`).
- E2E: `e2e/tests/devops-codex-refused.spec.ts` (whole spec is about the refusal; reports Codex `0.163.0`!),
  `e2e/tests/devops-runtimes.spec.ts:96-107` (reports every runtime with `version: '1'`) and `:167-181` (help text).

## 3. Options and decisions

### 3.1 Where the version rule lives

| Option | Verdict |
|---|---|
| A. Only in the runner (`codexShellCoverage`, adapter start) | Rejected: the server would keep refusing (or start allowing every version), and AC2 needs both. Two copies of the list. |
| B. **One list and one text in `packages/shared` (`runtimes.ts`), read by `devopsRuntimeProblem` through a new `RuntimeEnvironment.runtimeVersion`; the runner fills it from the binary it starts, the server from the runner's report** | **Chosen.** Every existing DevOps path (`devopsWorkProblem`, `devopsUnboxedProblem`, `devopsHomeRuntimeProblem`, `runtimeRoleRefusal`) inherits it with no new call sites, and the texts are identical by construction. |
| C. A per-runtime `devopsBoxRefused` computed from the version | Rejected: the row is static data shared by the web; a version is per computer. |

The list goes in `runtimes.ts`, not `models/codex.ts`: `codex.ts` imports `runtimes.ts`, so the reverse would be a cycle.
`models/codex.ts` may re-export it.

### 3.2 Scope of the version rule: the whole DevOps session

GWP-622 4.8 planned the version for outer work, scans and prep only. The card (requirement 1, AC2, "deny by default")
refuses **every** DevOps session on an unproven version, inner box included. That is stricter and simpler, and the
proof covered the outer box, which the inner box is a subset of. Decision: the version rule sits in `devopsRuntimeProblem`,
so it covers box, outer, scan, prep and chats. `codexShellCoverage` checks it as well (AC3), as a second, independent check
on the outer paths.

### 3.3 `function_call.namespace`: literal rule vs. "as offered"

The card: "refuses any function call whose namespace is missing or is not `functions`". Applied literally, a Codex model
that gets plain top-level function tools (the proof's `gpt-5` case; any model outside Codex's code-mode catalogue) has
**every** direct call refused, because a call to a top-level tool has no namespace. That fails the proof's `gpt-5` case
and breaks such models.

| Option | Verdict |
|---|---|
| L. Literal: missing → refused, always | Meets the text; breaks plain-tool models and the `gpt-5` proof case (needs a test change and an owner decision to drop that form). |
| **P. "As offered": the gate gets the set of (namespace, name) pairs the request actually offered upstream, and a `function_call` must match one exactly. In the code-mode form (tools only in `additional_tools`/`functions`) a missing namespace is not offered, so it is refused, exactly as the card says. In the plain form (top-level tools, no namespaces) a namespace on a call is refused, and a missing one must name an offered top-level tool.** | **Recommended.** Strictly tighter than today in both forms, satisfies AC4 for the Codex code-mode form, keeps the proven `gpt-5` case. Costs one extra argument through the proxy (the sent body). |

The builder implements **P**. A non-blocking question to the owner asks to confirm P over L (section 10). If the owner picks
L, the change is local: `codexDeclaredFunctions` returns only `functions/*` keys and the plain-form proof case is dropped by
the tester; nothing else in this design moves.

### 3.4 Error answers in `gatedResponse`

| Option | Verdict |
|---|---|
| a. Do not gate non-2xx at all; pipe them raw with their status | Simple, but drops the defence GWP-622 added for "anything that claims to be an event stream". |
| **b. Keep gating whatever the gate gates today, but `gatedResponse` writes the upstream status, never an invented 200** | **Chosen.** Error answers keep their status and, where the body is an event stream, still pass through the gate (a tool item in an error body is still checked). Successful answers behave exactly as today. |

## 4. Design

### 4.1 Shared: the one list, the one text (`packages/shared/src/models/runtimes.ts`)

```ts
/**
 * The Codex versions whose real program passed the DevOps proof on a devbox (codex-devops-guard-real.test.ts, 24 Dec 2026:
 * every command through the guard shell and the audited route, a refused command without effect). Exact versions only: a
 * new version needs a new proof and a change here.
 */
export const CODEX_DEVOPS_PROVEN_VERSIONS: readonly string[] = ['0.163.0', '0.180.0'];

/** A version string the refusal may show (x.y.z with an optional pre-release/build part); anything else reads as unknown. */
const SHOWN_VERSION = /^\d{1,6}\.\d{1,6}\.\d{1,6}(?:-[0-9A-Za-z.-]{1,40})?(?:\+[0-9A-Za-z.-]{1,40})?$/;

/** Why DevOps cannot run on this version of a runtime with proven versions, or null for a proven one (exact match only). */
export function devopsVersionProblem(
  short: string,
  proven: readonly string[],
  version: string | null,
): string | null {
  if (version !== null && proven.includes(version)) return null;
  const list = proven.join(' and ');
  const what =
    version !== null && SHOWN_VERSION.test(version)
      ? `${short} ${version} is installed here`
      : `the ${short} version here is unknown (the runner could not read it)`;
  return `${what}, but DevOps runs only on ${short} ${list}, the versions proven to send every command through the runner's guard: install one of them or pick another runtime for the DevOps engineer`;
}
```

- `RuntimeGuarantees` gets `devopsProvenVersions?: readonly string[]` ("DevOps runs only on these exact versions; any
  other, or an unreadable one, is refused"). The Codex row: `devopsProvenVersions: CODEX_DEVOPS_PROVEN_VERSIONS`, and
  **`devopsBoxRefused` is removed** from it (the field stays in the type: it is the generic mechanism and tests use it).
- `RuntimeEnvironment` gets:
  ```ts
  /**
   * The runtime's version as this computer read it (`RuntimeInfo.version`); null when it could not be read. Absent: the caller
   * does not know (the web picker, a server path without the workstation's report); the runner always sets it for a runtime
   * with `devopsProvenVersions`. Exact comparison, no ranges.
   */
  runtimeVersion?: string | null;
  ```
- `devopsRuntimeProblem`, after the `devopsBoxNeedsHarness` check and before `devopsBoxRefused`:
  ```ts
  if (g.devopsProvenVersions && env.runtimeVersion !== undefined) {
    const v = devopsVersionProblem(g.short, g.devopsProvenVersions, env.runtimeVersion);
    if (v) return devopsGuaranteeProblem(ALL_DEVOPS_GUARANTEES, v);
  }
  ```
  Full text example: `DevOps needs its approval ceiling, worktree protection, grant folders, which cannot be held here:
  Codex 0.170.0 is installed here, but DevOps runs only on Codex 0.163.0 and 0.180.0, the versions proven to send every
  command through the runner's guard: install one of them or pick another runtime for the DevOps engineer`.
  The version shown is only ever a string that matched `SHOWN_VERSION` (a report from a computer is never echoed raw).
- `CODEX_DEVOPS_TOOL_FORM_REFUSED` is rewritten (requirement 3) to describe the refusal that still exists, a tool call the
  gate or the filter will not let through, and becomes the one prefix of that refusal (4.6):
  ```ts
  /**
   * GWP-650: a Codex DevOps session that asked for a tool, a namespace or an exec script the runner does not allow: the call
   * did not run, and the session ends with this text and the reason (the ledger and the DevOps audit hold the detail).
   */
  export const CODEX_DEVOPS_TOOL_FORM_REFUSED =
    "the runner refused a Codex tool call in a DevOps box because it is not on the allow list (a tool or namespace other than the allowed tools in functions, or an exec script outside the checked form), so it did not run";
  ```
  No "cannot read", no "use …" advice (GWP-449 contract).
- `devopsHomeRuntimeProblem`'s comment: the server passes the version when it has the report.

### 4.2 Runner: the version of the binary that really starts (`apps/runner/src/adapters/codex.ts`)

- New pure helper (exported, unit-tested): `codexVersionToken(stdout: string): string | null`: the first non-empty line,
  trimmed, must match `/^codex(?:-cli)?\s+(\S{1,60})$/`; returns group 1 (the **whole** token, so `0.163.0-alpha.2` stays
  that and is refused), else null.
- New module-level cache and reader: `codexBinaryVersion(real: string): string | null`. `statSync(real)`; cache key
  `${real}\0${dev}\0${ino}\0${size}\0${mtimeMs}`; on a miss `execFileSync(real, ['--version'], { timeout: 10_000, stdio:
  ['ignore', 'pipe', 'ignore'], encoding: 'utf8' })` → `codexVersionToken`. Any throw (missing, not executable, timeout,
  non-zero exit) → null, cached under that key too. The stat key re-reads the version after an upgrade (`npm i -g`).
- `private devopsVersion(): string | null { try { return codexBinaryVersion(this.boxedBin().real) } catch { return null } }`
  — the version of the binary a box would start (`boxedBin` throws when it cannot be resolved → null → refused).
- `devopsEnvironment(): Pick<RuntimeEnvironment, 'harness' | 'runtimeVersion'>` returns
  `{ harness: this.sandboxKind() === 'harness', runtimeVersion: this.devopsVersion() }`. Widen the interface in
  `adapters/types.ts:498` and `runner.ts` `devopsEnvOf` the same way. `devopsEnv()` spreads it, so `harnessDevopsRefusal`
  (`codex.ts:1989`), `boxCli().guardShellEnv()` (every `devopsWorkProblem` in `launchHarnessDevopsBox`), runner routing
  (`runner.ts:5179`, `5226`, `5688`) and `devopsUnboxedProblem` (`codex.ts:2075`) all see it with no new call sites.
- **Launch-time recheck** in `boxCli().bin()`: resolve `boxedBin()`, read `codexBinaryVersion(real)`, and if
  `devopsRuntimeProblem(CODEX_RUNTIME, { harness: true, runtimeVersion: v })` is not null throw
  `new Error(\`runtime_role_refused: ${problem}\`)`. This closes the window between the early check and the start (the cache
  makes it a stat).
- `capabilities()`: report `version = codexVersionToken(stdout) ?? m[0]` (the full token when the output has the normal
  form), so the server compares the same string the runner does; the minimum-version check keeps using the numeric groups.
  Also prime the cache for the resolved binary there (optional, saves the first sync spawn).
- `codexShellCoverage(loginShell, covered = guardShellPaths(), real = realShellPath(), version: string | null | undefined)`:
  the boolean `verified` is replaced by the version, **no default** (undefined → refused). After the login-shell check:
  `return devopsVersionProblem(CODEX_SHORT, CODEX_DEVOPS_PROVEN_VERSIONS, version ?? null)`. `guardShellMissing()` passes
  `this.devopsVersion()`. Remove `CODEX_GUARD_SHELL_PROVEN` and `CODEX_GUARD_SHELL_UNPROVEN` (the shared list is the only
  source); update the comment on the `shellCoverage` host hook.
- The existing `shellCoverage` and `boxedBin` host hooks stay. Neither bypasses the version rule: `devopsEnvironment` and
  `bin()` always read the version **from the binary** (`boxedBin` only says which binary). There is no hook that supplies a
  version. Tests give a fake `codex` script that prints `codex-cli 0.163.0` (the pattern `codex-adapter.test.ts` already
  uses), which is "the fix for the test is in the test" (GWP-622 decision).

### 4.3 Runner: request filter, Codex profile (`apps/runner/src/box/model-filter.ts`)

- `stripTools`: at the top level (`!nested`), a `namespace` whose `name !== 'functions'` is **dropped whole**, whatever it
  holds (`clock`, `collaboration`, a namespace with `web_search` or `mcp`). Inside `functions` the current rule stays
  (function tools off the allow list removed; other types stay so the checks refuse them; a `functions` namespace left empty
  is dropped). Applies to top-level `tools` and to `additional_tools.tools` (both already go through `stripTools`).
- `checkCodexTool`: a top-level `namespace` whose `name !== 'functions'` is refused (`namespace "<name>" is not allowed from
  a DevOps box`). Unreachable after the strip; it keeps the check fail-closed if the sanitize step ever changes.
- New exported `codexDeclaredFunctions(sent: JsonValue): ReadonlySet<string>`: from the body **as sent upstream**, the keys
  `functions/<name>` for every `function` tool inside a `functions` namespace (top-level `tools` or `additional_tools`), and
  `/<name>` for every top-level `function` tool outside a namespace. Pure, unit-tested.
- `checkCodexItem` for history `function_call` items: unchanged (absent or `functions`; the history is the model's own past
  answers, which the gate already checked when they were produced).
- Without the profile nothing changes (AC "other runtimes unchanged").

### 4.4 Runner: response gate (`apps/runner/src/box/codex-exec-gate.ts`)

- `codexResponseGate(o: { ledger; latch; declared?: ReadonlySet<string> })`.
- `checkItem` for `function_call`, before the argument check:
  ```ts
  const ns = it.namespace;
  if (ns !== undefined && typeof ns !== 'string') return { refuse: `the call to ${name || 'a tool'} has a bad namespace`, what };
  const key = `${ns ?? ''}/${name}`;
  const offered = o.declared ?? DEFAULT_DECLARED; // DEFAULT: only `functions/<allowed name>`: the literal rule, fail closed
  if (!offered.has(key))
    return { refuse: ns === undefined
        ? `the call to ${name || 'a tool'} names no namespace, and the request offered it only in functions`
        : `the call to ${name || 'a tool'} is in namespace "${ns.slice(0, 40)}", which the request did not offer`, what };
  ```
  (Pick the first text when `functions/<name>` is offered and the call has none; otherwise a plain "was not offered in this
  request".) `DEFAULT_DECLARED` = `functions/` + each name the gate allows directly, so a gate built without a request
  applies the card's literal rule.
- `custom_tool_call`: a `namespace` that is present and not `'functions'` is refused (the real capture shows none on
  `exec`; absent stays allowed, `exec` is identified by its name and is the only custom tool allowed).
- A refusal goes through the existing `stop()`: `ledger.refused`, the latch, `response.failed`; the held events (the call)
  never reach Codex, so the refused call has no effect (AC4). Unchanged.

### 4.5 Runner: the proxy (`apps/runner/src/sandbox/egress-proxy.ts`)

- `EgressRoute.responseGate?: (status: number, headers: IncomingHttpHeaders, sent: JsonValue) => ResponseGate`.
- `filterRequest` adds `sent: r.body` (the checked value the filter returned) to its result; the `upRes` callback calls
  `gatedResponse(gateOf, upRes, res, up, sink, fail, filtered.sent)`, which passes it to `gateOf`.
- `harness-devops-box.ts`: `responseGate: (_s, _h, sent) => codexResponseGate({ ledger, latch, declared:
  codexDeclaredFunctions(sent) })`.
- **Status (requirement 4):** in `gatedResponse` take `const status = upRes.statusCode ?? 502` and use it in **both**
  `res.writeHead(status, headers)` (line 387) and `refuseNow` (`res.writeHead(status, { 'content-type':
  'text/event-stream' })`, line 356). The entry condition at line 814 stays. Consequences:
  - a 2xx event stream: unchanged (Codex's answers are 200);
  - a 4xx/5xx event stream: same status, body still gated, a refusal still ends it with `response.failed` but keeps the
    status;
  - a 4xx/5xx JSON answer: not gated, piped with its status (as today);
  - a 2xx non-event-stream answer: still the runner's own `502` (fail closed; not an error turned into 200).
  This holds for every route with a gate; routes without one never enter `gatedResponse`.

### 4.6 Runner: session end text (`codex.ts`)

- `exitError`: `${CODEX_DEVOPS_TOOL_FORM_REFUSED}: ${ledger.refusal}` (import from `@aom/shared`). Delete `CODEX_GATE_REFUSED`
  and update `codex-model-filter.test.ts` (its only test user) to the shared constant. This is the one place the constant is
  used now: "where a tool form really is still refused".

### 4.7 Server

- `commands/agents.ts`:
  - `assertRuntimeFitsRole(runtimeId, role, env: RuntimeEnvironment = {})` → `runtimeRoleProblem(runtimeId, {...}, env)`.
  - `sandboxGate`: find `rt` (the workstation's report of `runtimeId`) **before** `assertRuntimeFitsRole` and pass
    `{ runtimeVersion: rt ? rt.version : null }` (a workstation that does not report the runtime gives null: refused for
    a runtime with proven versions; deny by default).
  - The model-only change path (line ~626): when `a.workstation_id` is set, load `runtimes` and pass the same env (cheap,
    one row) so a model change on Codex gets the same verdict.
  - Add a small helper `reportedEnv(runtimes: unknown, id: string): RuntimeEnvironment` in this file for both.
- `commands/devops.ts` `alignDevopsRuntime`: `accepted = (r) => devopsHomeRuntimeProblem(r.id, { runtimeVersion: r.version
  ?? null }) === null`; the "stays" test uses the report of `a.runtime`. Result: an engineer on a proven Codex stays; on an
  unproven or unreadable one it moves to an accepted runtime, as for any refused runtime today; a proven Codex can be a
  target. `runtimeReopenEvents` → `devopsWorkProblem(runtime, model, kind, env)` with the env of the new runtime where the
  caller has the report (alignDevopsRuntime does; other callers pass nothing, and the runner still decides).
- `commands/devops-refusal.ts`: `runtimeRefusalOf` unchanged (the runner's text, whatever its prefix). `runtimeRefusalText`
  suffix becomes: `Switch the workstation's DevOps runtime, install a version of it the runner allows, or update the runner
  to a release that allows it, then press Retry on the request.` (A Codex version refusal is fixed by installing a version.)
- `packages/shared/src/devops/runtime-refusal.ts`: no change (it holds the record, not the text).
- `shifts.ts`: checked, no Codex rule of its own; no change.
- Web (optional, small): `MoveAgentDialog` has the station's runtime report; for a DevOps agent it may show
  `agentPlacementProblem(effRuntime, effModel, devopsRole, { runtimeVersion: report?.version ?? null })` like the CEO
  check. Not required by the AC; the server answer is authoritative.

### 4.8 Docs

- Help `apps/web/src/help/articles/devops-and-hygiene.md` line 37 and 42: DevOps runs on **Codex 0.163.0 and 0.180.0** in
  the runner's own sandbox (Linux, WSL2), inner and outer box, scans and release prep, with an OpenAI key; every other
  Codex version, or one the runner cannot read, is refused with a text naming the installed version and the two proven
  ones; a Codex exec script outside the checked form, or a tool that is not allowed, ends the session with the reason.
  Keep "Codex in its own sandbox" (line 41) and the phrase "the Gemini CLI and Codex in the runner" (the e2e looks for it).
- `docs/RUNNER.md` lines 613, 1941, 1956, 2054, 2070 and `docs/USER-GUIDE.md` 2455, 2467: same facts (replace "refused in
  every box" with the proven versions; the version rule; the namespace rule; error statuses kept).
- GWP-622 report: add a "Result" line that the proof passed on 24 Dec with both versions (the builder commits it with this
  card).

## 5. Data model / API

- No database change, no protocol change (`RuntimeInfo.version` already exists).
- Shared API: `CODEX_DEVOPS_PROVEN_VERSIONS`, `devopsVersionProblem`, `RuntimeGuarantees.devopsProvenVersions`,
  `RuntimeEnvironment.runtimeVersion`, rewritten `CODEX_DEVOPS_TOOL_FORM_REFUSED`.
- Runner API: `codexVersionToken`, `codexBinaryVersion`, `codexShellCoverage(…, version)`, `codexDeclaredFunctions`,
  `codexResponseGate({ declared })`, `EgressRoute.responseGate(status, headers, sent)`. Removed: `CODEX_GUARD_SHELL_PROVEN`,
  `CODEX_GUARD_SHELL_UNPROVEN`, `CODEX_GATE_REFUSED`, `liftCodexToolFormRefusal`.

## 6. Tests (builder: unit and server; tester: e2e)

| # | File | What | AC |
|---|---|---|---|
| T1 | `packages/shared/test/devops-guarantees.test.ts` | Codex row has no `devopsBoxRefused`, has the list; `devopsRuntimeProblem('codex', {harness:true, runtimeVersion})`: null for `0.163.0`, `0.180.0`; refused for `0.162.0`, `0.170.0`, `0.181.0`, `0.163.0-alpha.1`, `0.163`, ` 0.163.0`, `''`, `null`, `'unknown'`, `'blocked'`, `'1'`; known ones name the version, unreadable ones say "unknown"; every text names `0.163.0 and 0.180.0`; a hostile report (`'0.1.0; rm -rf /'`, 5000 chars) is shown as unknown; absent `runtimeVersion` → null (caller does not know); gemini/opencode/claude-code unaffected by any `runtimeVersion`. New constant text has no "cannot read" | 1, 2, 5 |
| T2 | `apps/runner/test/harness-devops-box.test.ts` (+ helper) | Replace `liftCodexToolFormRefusal` with a helper `fakeCodexBin(version)` (a script printing `codex-cli <v>`, passed through the `boxedBin` hook). `codexVersionToken`: normal, `codex 0.180.0`, pre-release, extra words, empty, two lines. `codexBinaryVersion`: cache hit, re-read after the file changes, a missing/failing binary → null. `codexShellCoverage(bash, …, v)`: null for both proven, the version text for `0.170.0`, `0.181.0`, `0.162.0`, `''`, null, undefined; **"one proven version does not prove another"**: with `0.163.0` proven, `0.170.0` and `0.181.0` still refused; zsh text unchanged. Start/chat/scan/outer/prep with `0.163.0` and `0.180.0` start; with `0.170.0` and an unreadable binary each is refused before the route or any folder is built (`launch` never called) with the shared text; the binary swapped to `0.181.0` between check and start is refused by `bin()` | 1, 2, 3 |
| T3 | `devops-guard-matrix.test.ts`, `devops-parity-records.test.ts`, `harness-devops-runner.test.ts` | Same helper. Codex on a proven version: every command allowed or refused has exactly one DevOps audit record; refused ones have no effect (no file written, no remote call — the existing markers); Codex rows equal Claude Code's. Runner routing with an unproven version refuses before any hold (`supervisor.refuseStart`, no Desk item). Gemini/opencode/Claude Code rows byte-unchanged | 1, 6 (audit), 7 |
| T4 | `devops-box-messages.test.ts` | The "refused by default" test becomes "refused on an unproven version": the box messages carry the version text, not the old one; the `codexShellCoverage` cases use versions | 2, 5 |
| T5 | `codex-model-filter.test.ts` | The real 0.163.0 and 0.180.0 shapes (ledger 8e18421d): `clock` and `collaboration` namespaces dropped whole; a non-`functions` namespace holding `web_search`/`mcp` dropped (request passes); `functions` keeps `exec` + allowed functions; a top-level `tools` namespace treated the same; `codexDeclaredFunctions` for the code-mode form, the plain form and both; the constant in `exitError` | 4, 5 |
| T6 | `codex-exec-gate.test.ts` | With `declared` from a code-mode request: `function_call` with `namespace: 'functions'` + allowed tool passes; missing namespace, `'clock'`, `'collaboration'`, `''`, a number → refused, `ledger.refused` written, latch set; with `declared` from a plain request: no namespace passes, `'functions'` refused; no `declared` → literal rule; `custom_tool_call` with `namespace: 'clock'` refused, without passes | 4 |
| T7 | `egress-response-gate.test.ts` | Through `startEgressProxy` with a gated route: upstream 400, 403, 429, 500 with `application/json` → same status and body bytes; the same four with `text/event-stream` and an error body → same status, body byte-equal; a 429 event stream with a refused tool item → 429 and `response.failed`; a refused 200 → 200 + `response.failed` as before; 2xx non-stream → 502 as before; a `function_call` without namespace in a code-mode request never reaches the client (held events dropped) and the next request gets 403 from the latch | 4, 6 |
| T8 | `apps/server/test/devops-runtime-refused.test.ts`, `devops-refusal.test.ts`, server agents tests | Moving/hiring DevOps onto Codex with the workstation reporting `0.163.0` / `0.180.0` → accepted; `0.170.0`, `unknown`, no Codex entry → 400 `runtime_not_for_role` with the shared text; `alignDevopsRuntime` keeps an engineer on proven Codex and moves one on `0.170.0`; a runner refusal with the version text closes the request with that text and the new suffix; lines 136-165/248-262 updated (the row no longer has `devopsBoxRefused`) | 1, 2, 8 |
| T9 | e2e (tester, `aom e2e-change`) | see section 8 | 8, 9 |
| T10 | devbox, after the build, non-blocking | `pnpm --dir apps/runner build`, then `AOM_CODEX_REAL_BIN=<0.163.0 bin>` and `<0.180.0 bin> pnpm --dir apps/runner exec vitest run test/codex-devops-guard-real.test.ts --reporter=verbose`. Remove `liftCodexToolFormRefusal` from it (the real binary is proven, so nothing needs lifting); keep `shellCoverage: () => null` only if the box user's login shell is not bash there. Post the output on the card | 10 |

Regression: the whole `apps/runner`, `packages/shared` and `apps/server` unit suites, typecheck and lint;
`aom graph impact` for `runtimes.ts` (`devopsRuntimeProblem`), `egress-proxy.ts` (`gatedResponse`, `EgressRoute`),
`model-filter.ts`, `codex-exec-gate.ts`, `codex.ts`.

## 7. Acceptance criteria → design

| AC | Design | Tests |
|---|---|---|
| Proven version starts, runs commands through the guard; neither runner nor server refuses | 4.1 (shared rule), 4.2 (runner reads the binary), 4.7 (server reads the report) | T1, T2, T3, T8, T10 |
| Other / unreadable version refused by runner and server, text names version (or unknown) and both proven versions | 4.1 `devopsVersionProblem`, one text for both | T1, T2, T4, T8 |
| `codexShellCoverage` differs by version; one proven version does not prove another (0.170.0, 0.181.0) | 4.2 | T2 |
| Filter drops every namespace but `functions`; gate refuses missing / other namespace; refused call has no effect | 4.3, 4.4, 4.5 (sent body), decision 3.3 | T5, T6, T7 |
| `CODEX_DEVOPS_TOOL_FORM_REFUSED` no longer says the route cannot read the form; message tests updated | 4.1, 4.6 | T1, T4, T5 |
| Error status kept through `gatedResponse` (400, 403, 429, 500) | 4.5 | T7 |
| Refused command has no effect; exactly one audit record per command | unchanged guard and audit; Codex now reaches them on a proven version | T3, T10 |
| Server and e2e tests expect start on proven, refusal with new text on unproven | 4.7, section 8 | T8, T9 |
| Help article names 0.163.0 and 0.180.0 and the refusal of others | 4.8 | T9 (help test) |
| Real-program test on devbox after the build, result posted, not blocking | T10 | T10 |

## 8. End-to-end spec changes (tester; recorded with `aom e2e-change`)

- `e2e/tests/devops-codex-refused.spec.ts`: rewrite around the version. With the workstation reporting Codex `0.163.0`,
  moving the DevOps engineer onto Codex (`gpt-6-sol`) succeeds (no `runtime_not_for_role`). With `0.170.0` (and with
  `unknown`), the move is refused with the new text (contains `0.170.0` / `unknown` and `0.163.0 and 0.180.0`, the three
  guarantees). An engineer put on Codex while the mock runner has no real Codex: the runner's own check reads no binary, so
  its request is refused by the runner with the "unknown" text, closed as failed, nothing held; back on its hired runtime
  it dispatches again. Drop the old `EXEC_FORM` and "use Claude Code, opencode or the Gemini CLI" expectations. Consider
  renaming the spec to `devops-codex-version.spec.ts`.
- `e2e/tests/devops-runtimes.spec.ts`: the runtimes are reported with `version: '1'`; report Codex as `0.163.0` and expect
  the move onto Codex to succeed, plus one move with `0.170.0` refused with the version text (replace the test at lines
  96-107). The help-article test (167-181) keeps its phrases; add one for "Codex 0.163.0 and 0.180.0".

## 9. Risks

1. **R1 Namespace on real answers.** The proof's fake API decides the shapes; no run has shown what the real model service
   puts in `function_call.namespace` for a code-mode tool (`wait`). If it sends none, every `wait` call ends the shift with
   a clear gate refusal (fail closed, not a hole). The first UAT shift on Codex will show it; widening needs a design note.
2. **R2 The version read is a process spawn.** Sync, once per binary change (stat-keyed cache), 10 s cap, only for Codex
   DevOps decisions. Primed asynchronously in `capabilities()`.
3. **R3 A runner path that forgets `runtimeVersion`.** Absent means "caller does not know" (needed by the web and the
   server without a report). On the runner every Codex DevOps decision takes its env from the Codex adapter
   (`devopsEnvironment`/`devopsEnv`), and `codexShellCoverage` plus the launch-time `bin()` recheck refuse independently.
   T2/T3 cover start, chat, scan, outer, prep and routing with an unproven binary.
4. **R4 Server vs. runner on odd version output.** The runner compares the strict token; `capabilities()` reports the same
   token, so both agree except for an output in a new format, where the runner (authoritative) refuses.
5. **R5 Merge overlap.** GWP-652 changes `codex.ts` launch code; GWP-653/654 touch `harness-devops-box.ts`. Small textual
   overlaps; whoever lands second rebases. GWP-641 touches `guard.ts` and its tests only.
6. **R6 Tests that relied on the lift.** Six runner test files lose `liftCodexToolFormRefusal`; they must use the fake
   binary helper, never a product hook (no product switch bypasses the version check).
7. **Size.** About 250-350 product lines (shared ~60, codex.ts ~80, filter ~40, gate ~40, proxy ~20, server ~40) and
   500+ test lines, plus docs. Card already marked large.

## 10. Open point for the owner (non-blocking)

Requirement 2 read literally refuses every Codex `function_call` without a namespace, which also refuses the plain
top-level-tool form (the proof's `gpt-5` case). The design takes "as offered" (3.3, option P): in the code-mode form a
missing namespace is refused exactly as the card says; in the plain form a call must name a top-level tool that was
offered. Asked on the card as a non-blocking question; if the answer is "literal", only `codexDeclaredFunctions` and the
`gpt-5` proof case change.

## 11. Assumptions about unlanded dependencies

- **GWP-641 (and GWP-636 under it)** change only `apps/runner/src/devops/guard.ts` and its tests: `classifyCommand`,
  `guardDecision`, `runGuardShellCheck` and the audit record keep their signatures and call sites. This card does not touch
  the guard; if 641 changes a signature, only the guard-matrix test helpers here adjust.
- With 641 landed, the proof's "denied in a subshell" case passes on devbox (it did on 24 Dec on 622 + 636 + the 641
  fix). If it does not, the AC10 run fails and the version list must not ship: the build keeps the list but the card is not
  finalized until the devbox run passes.
- 641 adds new guard rules (`wrapper_option`, `shell_stdin`, `command_unknown`) that are not approval-lifting; the guard
  matrix rows for Codex here must equal Claude Code's whatever 641's rules are (the rows are compared, not hard-coded).
- 641 does not change `devops-guard-matrix.test.ts`'s structure in a way that removes the per-runtime rows; if it does, the
  Codex rows move to wherever the runtime parity check lives after 641.
