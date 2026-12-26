# GWP-444: the CEO on every runtime (design)

Status: design for build. Repository: GuildwiseHQ (packages/shared, apps/runner, apps/server, apps/web, docs).
Group: runtime-sandbox. Build after GWP-443 (dependency recorded: the full-power turn on a Claude Code backend needs
GWP-443's backend model routes in the box, and both cards edit `runtimes.ts`, `codex.ts` and `claude-backend.ts`).

## 1. The question

Can the CEO be hired (moved) onto, and act from, every runtime the runner has: Claude Code on a subscription, a gateway
(including a local model), Bedrock and Vertex; opencode; Gemini CLI; Codex; the direct-model runtime? It may, provided
that on each runtime it (a) acts only through `aom ceo ...` over the runner IPC, so the server applies the same checks,
and (b) keeps the CEO's sandbox and read-only profile. Which guarantees still justify a refusal, and what must each
refusal say?

### About the investigation this card follows

The card follows "the investigation card of this series". The only investigation in the group is GWP-449, still queued;
no other report exists in `docs/investigations/`, the ledger or the vault (GWP-441 and GWP-443 found the same). Section 2
records the findings the card expects from it. If GWP-449 later decides a point differently, its decision wins for that
point, and the PR says so.

## 2. Findings

### 2.1 The CEO has two profiles, and only one of them is Claude-specific

| Profile | When | Runs as (today) | What it is |
|---|---|---|---|
| **Restricted** (`ceo`) | every wake shift (`kind: 'ceo'`), every chat turn that is not full power (another user's workstation, opt-in off, no local action) | `ClaudeCodeAdapter.start/startChat` with `buildCeoSettings` (`apps/runner/src/adapters/claude-policy.ts:1234`) | reads its scratch and the org vault (read-only), writes only its scratch, the **only shell command is `aom`** (`Bash(aom:*)`, `dontAsk`), no WebFetch/WebSearch, no MCP, no NotebookEdit, network only to the IPC (`extraAllowedDomains: []`), cwd = its scratch |
| **Full power** (`ceo-owner`) | an owner turn opened by a local action on the Owner's machine with `ceo full-power on`, and authorized standing-order turns (`ceo/profile.ts selectChatProfile`) | `ClaudeCodeAdapter.startOwnerTurn` (`claude-code.ts:2744`): Claude Code in the runner-built **outer box**, model through `modelProxyPlan(modelCredential())` (subscription credential only), deny floor settings, the use-the-system `PreToolUse` hook, the permission-prompt relay MCP (`--permission-prompt-tool`), `--resume` across turns | Claude Code features: settings deny floor, hooks, `--permission-prompt-tool`, transcript resume |

The restricted profile is exactly the profile of a **shell-less chat role**: read-only plus its scratch, shell limited to
`aom`, no web, no MCP. Every harness runtime already gives that profile to shell-less roles and to every chat
(`RUNTIME_GUARANTEES.aomOnlyShell`; opencode `opencodePermission` `aomOnly`; Gemini admin policy; Codex's aom-only shim
in the harness box, not in its own macOS sandbox). The role's stored permissions say `['read', 'shell']`, but its real
shell on Claude Code is `aom` only; the harness adapters must therefore treat the CEO as **aom-only**, never as a role
with a shell (otherwise opencode would give it a full shell: a widening).

### 2.2 The CEO's authority is server-side and runtime-blind

- Runner: the IPC `ceo` and `ceo.file_doc` rpcs are answered by the same handler for every runtime: shifts
  (`shifts/supervisor.ts:3820-3833`, needs `msg.kind === 'ceo' && roleKey === 'ceo'`) and chats (`chat/chat.ts:601-641`,
  needs `roleKey === 'ceo'`). Nothing there reads `agent.runtime`.
- Server: `ceo/registry.ts`, `ceo/actions*.ts`, the policy (`evaluatePolicy`), limits, reasons and the origin (from the
  server's own turn record) never read the runtime. So "the same checks on every runtime" holds by construction as long as
  every runtime reaches the server only through that IPC path. The tests in 6.3 pin it.
- `aom ceo` verbs build their rpc in `apps/runner/src/aom/aom-cli.ts` (`ceoVerb`, `ceoBacklog`, `ceoDevops`,
  `ceoReasonedOr`, ...). `runAom(argv, ctx)` is exported and takes an injected `AomContext` (env, fetch, io, readFile),
  so the direct-model runtime can run **the same parser and the same rpc builder** in-process, with no shell.

### 2.3 Where the CEO is refused today (all to change)

| Place | Rule today |
|---|---|
| `packages/shared/src/models/runtimes.ts` `HARNESS_REFUSED_ROLES = ['devops','ceo']`, `runtimeRoleProblem`, `claudeBackendRoleProblem` | CEO refused on Codex, Gemini CLI, opencode and on any backend model ("full workstation access") |
| `packages/shared/src/models/codex.ts` `CODEX_REFUSED_ROLES = HARNESS_REFUSED_ROLES` | follows it |
| `apps/runner/src/adapters/claude-backend.ts:19` `backendRoleProblem` | own copy of the rule (`roleKey === 'ceo'`) |
| `opencode.ts:624,639`, `gemini.ts:1179,1194`, `codex.ts:1447,1508` | blanket `kind === 'ceo'` / `roleKey === 'ceo'` throws in `start` and `startChat` |
| `direct-model.ts:258` `startChat` | `chatToolsFor()` only (skill, ledger): "conversation only"; `start` refuses every kind but `card` |
| `chat/chat.ts:1450` | a `tools` runtime goes to `runDirectChat` before `selectChatProfile`: full power is silently ignored there |
| `apps/server/src/commands/agents.ts:229` `assertRuntimeFitsRole` | `refusedWithoutPermissions` hard-codes `'ceo'` and `'devops'` (a duplicate of the rule) |
| `agents.ts:293` `sandboxGate` | direct runtime: business roles only (the CEO is not one) |
| `apps/server/src/chat/ceo-turns.ts:83` `resolveTurnModel` `known` | hard-codes "no harness runtime, no backend model" for the CEO chat (a third copy) |
| `apps/web/src/components/ceo/ModelChip.tsx:117` | "Conversation only: no tools, cannot take actions." under every direct-model group |
| Docs | USER-GUIDE.md:2194 "Agents and cards always run on Claude Code", :2205; RUNNER.md:1881, 1896, 1928, 1980, 1994; ARCHITECTURE.md:2924; docs/guide/guide.html:902; docs/design/discovery-boardroom-registry.md:112 |

Not a refusal site: `sessions/offer.ts runtimeProblem` judges availability and keys only (no role); unchanged except
that it is now reached for CEO chat choices on harness and backend runtimes too (its existing checks apply).
`HireDialog`/`HireSheet` filter the CEO out on purpose (it is built in, `hireAgent` refuses `invalid_role`); the CEO's
runtime is changed with `patchAgent` (Agents page / agent sheet) and its chat model with the CEO chat's model chip.

### 2.4 What each runtime can hold for the CEO

| Runtime / backend | Restricted profile | Full-power profile | Verdict |
|---|---|---|---|
| Claude Code, subscription | yes (today) | yes (today) | unchanged |
| Claude Code, gateway (incl. local model) | yes: same `buildCeoSettings` and Claude sandbox; credential in the claude process env, scrubbed from Bash (`CLAUDE_CODE_SUBPROCESS_ENV_SCRUB`), exactly as for every other role on a backend | yes once the box has a backend model route (GWP-443 4.4: `ModelCredential` gateway kind); no credential in the box | **allow** |
| Claude Code, Bedrock / Vertex | as above | as above (GWP-443: Bedrock bearer/SigV4 route, Vertex token route) | **allow** |
| opencode, Gemini CLI | yes: harness box, aom-only shell, no web/MCP, model key in the proxy | **no**: no settings deny floor, no hooks, no permission-prompt relay, no Claude transcript resume | **allow**; a full-power owner turn runs **restricted** and says why; an order turn is **refused** naming the guarantee |
| Codex in the runner's harness box (Linux/WSL2) | yes: the box's bash is the aom-only shim | no (as above) | **allow**, as opencode |
| Codex in its own sandbox (macOS, `env.harness === false`) | **no**: it always has a full shell there | no | **refused**: "a shell limited to aom" |
| direct-model | yes: no shell and no files at all; its only actions are typed tools over the same IPC | no (no shell, no tools beyond the typed ones) | **allow** (chat and wakes); full power as opencode |

The remaining refusals are therefore: (1) Codex in its own sandbox (missing guarantee: a shell limited to `aom`);
(2) full-power standing-order turns on any runtime other than Claude Code (missing guarantee: the full-power profile's
deny floor, guard hook and permission relay); a full-power owner turn there is not refused but degraded to restricted.

## 3. Options compared

| | A. Allow only the restricted profile everywhere; full power stays Claude Code (**recommended**) | B. Port full power to every runtime | C. Allow only Claude Code backends (keep harness and direct refused) |
|---|---|---|---|
| Meets the ACs | yes | yes | no (AC1 opencode, AC3 direct-model) |
| Weakens a guarantee | no: the restricted profile is the shell-less chat profile every runtime already enforces | yes: no deny floor or hook exists outside Claude Code | no |
| Cost | large but bounded (shared rule, 4 adapters, one tool, server and web glue) | very large and unsafe | small |

## 4. Design (option A)

### 4.1 Shared rule (packages/shared/src/models/runtimes.ts, codex.ts)

One place, used by runner, server and web. Sketch (texts are the contract; names may vary):

```ts
/** The CEO's guarantees, by the words the refusals use. */
export const CEO_GUARANTEES = {
  aomShell: 'a shell limited to aom',
  fullPower: "the full-power profile (Claude Code's deny floor, guard hook and permission relay)",
} as const;

export const ceoGuaranteeProblem = (where: string, g: keyof typeof CEO_GUARANTEES, why?: string): string =>
  `the CEO cannot run on ${where}: ${CEO_GUARANTEES[g]} is not available${why ? ` (${why})` : ''}`;

/** The CEO's real profile everywhere: read, its scratch, the shell limited to `aom` (buildCeoSettings). */
export const CEO_EFFECTIVE_PERMISSIONS = { allowedTools: ['read'], writableGlobs: [], browser: false } as const;

export const HARNESS_REFUSED_ROLES: readonly string[] = []; // 'ceo' removed here; 'devops' removed by GWP-443

export function runtimeRoleProblem(runtime, role, env = {}) {
  const g = RUNTIME_GUARANTEES[runtime];
  if (!g) return null;
  // GWP-443's DevOps branch stays first
  if (role.roleKey === 'ceo') {
    if (!g.aomOnlyShell) return ceoGuaranteeProblem(g.short, 'aomShell');
    if (g.aomOnlyShellNeedsHarness && env.harness === false)
      return ceoGuaranteeProblem(`${g.short} here`, 'aomShell', `${g.short} runs in its own sandbox on this workstation, not the runner's`);
    return null; // the CEO is aom-only: the browser and path checks below do not apply to it
  }
  // ...the generic checks, unchanged (GWP-441/442 change them for their roles)
}

export function claudeBackendRoleProblem(model, role) {
  if (splitBackendModel(model) === null) return null;
  // GWP-443: DevOps null; CEO: null (restricted: same settings as any role; full power: the box's backend route)
  return null;
}

/** Where a full-power turn (owner or standing order) can run: Claude Code on any backend; nowhere else. */
export function ceoFullPowerProblem(runtime: string): string | null {
  return runtime === 'claude-code' || runtime === 'mock'
    ? null
    : ceoGuaranteeProblem(RUNTIME_GUARANTEES[runtime]?.short ?? runtime, 'fullPower');
}

/** The direct-model runtime as an agent's home runtime (sandboxGate): business roles and the CEO; text unchanged for others. */
export function directRuntimeRoleProblem(role: { roleKey: string; isDevops?: boolean }): string | null;
```

- `HARNESS_REFUSED_ROLES` and `CODEX_REFUSED_ROLES` lose `'ceo'`. If GWP-443 already emptied the list, delete the
  constant and its import sites instead of keeping an empty list (builder's choice; no caller needs it then).
- `RoleForRuntimeCheck` is unchanged. The server and web pass no `env`, so Codex is accepted for hiring (the runner
  decides at start, the same pattern as the shell-less roles).
- **No other role changes.** The CEO branch returns before the generic checks; the direct-model rule keeps today's text
  for every non-business role. `runtimeRoleProblem` for `DIRECT_RUNTIME` stays `null` (there is no guarantees entry), so
  delegates on direct models are untouched.
- `CEO_GUARANTEES`, `ceoGuaranteeProblem`, `ceoFullPowerProblem`, `directRuntimeRoleProblem` are exported from the
  package index.
- Never put a credential, a base URL or a region into any of these texts (they are role/runtime words only).

### 4.2 Runner

**`claude-backend.ts`**: `backendRoleProblem(agent)` becomes a thin wrapper over the shared
`claudeBackendRoleProblem(agent.model ?? 'x:y', agent)` (one rule; GWP-443 makes the same change). The CEO passes.

**`claude-code.ts`**:
- `start`/`startChat`: no change beyond `backendSession` no longer throwing. A restricted CEO session on a backend uses
  the same `buildCeoSettings`, the same Claude sandbox, `assertCanRun`, and the same `writeMcpConfig(..., undefined)`
  as on a subscription; only `bk.env` is added and `.credentials.json` removed, as for every other role. Test 6.2-R2
  pins that the settings, allowed tools and MCP file are identical.
- `startOwnerTurn`: when `backendOfModel(input.agent.model)` is set, build the model route from the backend credential
  (GWP-443's `ModelCredential` gateway/bedrock/vertex kinds and `modelProxyPlan`) instead of `modelCredential()`; the
  box env gets the non-secret part of `backendProcessEnv` (model pins, `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS`,
  `CLAUDE_CODE_USE_BEDROCK/VERTEX`, `*_BASE_URL` = the proxy route, the `SKIP_*_AUTH` switches) and the plain model id for
  `--model`. The credential never enters the box. Usage: `stampBackendUsage` from the proxy ledger. macOS
  (`launchMacBox`) the same. If GWP-443 merged without one of these kinds, that backend's owner turn degrades to
  restricted with `ceoFullPowerProblem`-style text naming the missing model route; it is never started unboxed.

**`opencode.ts`, `gemini.ts`, `codex.ts`** (same change in each):
- `start`: replace `if (input.devopsGuard || input.kind === 'devops' || input.kind === 'ceo') throw` with: DevOps as
  GWP-443 says; `kind === 'ceo'` is accepted only when `input.agent.roleKey === 'ceo'` (and the reverse: a CEO agent only
  in `kind: 'ceo'` shifts), after `assertRole` (Codex: with its real `{ harness }`).
- `startChat`: drop `roleKey === 'ceo'` from the refusal (DevOps per GWP-443).
- A CEO session (shift or chat) runs with the **CEO profile**, never with the role's stored `shell`:
  - shell: aom only (opencode `opencodePermission` gets `aomOnly = !tools.includes('shell') || i.chat || i.roleKey === 'ceo'`;
    Gemini: the admin policy's aom-only rule; Codex: `aomOnlyShell` in the `HarnessLaunch` exactly as for shell-less roles);
  - edit: allowed, and the box makes only the cwd (must be the agent's scratch), home and tmp writable. Assert
    `resolve(input.cwd) === resolve(input.sandbox.scratch)` for a CEO session and refuse otherwise (fail closed). This
    matches Claude's `Edit(<scratch>/**)` and lets `aom ceo report --summary-file` and `act file-doc` work (the Codex
    aom-only shim refuses newlines, so a multi-line inline report cannot be passed there);
  - `webfetch`/`websearch`/`codesearch` denied, no MCP, no skills (chat.ts already passes none for the CEO);
  - network: model routes and the IPC socket only: `extraHosts: []` and no `testServices` for the CEO (Claude uses
    `extraAllowedDomains: []` for it);
  - `readDirs`: what chat.ts / the supervisor pass (the vault), read-only, as today.
- Put the "CEO profile" decision in one helper per adapter family, e.g. `harnessCeoProfile(input)` in
  `apps/runner/src/adapters/harness-ceo.ts`, returning `{ aomOnly: true, edit: true, extraHosts: [], cwdMustBe: scratch }`.

**`direct-model.ts`** (the CEO's actions through the same `aom` code):
- New tool in `packages/shared/src/sessions/tools.ts`:
  ```ts
  export const CEO_AOM_TOOL: SessionToolDef = {
    name: 'aom', cli: 'aom', rpc: 'ceo', family: 'any', via: 'cli',   // new optional field `via`
    description: 'Run one aom command for the CEO: verb is ceo, deploy or runner; args are the words after the verb, ' +
      'exactly as on the command line (one array item per word or quoted value). Text goes inline (--summary, --text); ' +
      'there are no files on this runtime.',
    input: z.object({ verb: z.enum(['ceo', 'deploy', 'runner']), args: z.array(z.string().max(20_000)).min(1).max(64) }),
  };
  export const chatToolsFor = (opts: { playbook?; delegate?; ceo?: boolean } = {}) => [
    ...(opts.ceo ? [CEO_AOM_TOOL] : []), ...COMMON_TOOLS, ...];
  ```
- `apps/runner/src/direct/tools.ts buildToolSet`: a def with `via: 'cli'` executes
  `runAom([input.verb, ...input.args], ctx)` with an in-memory `AomContext`: `env = { AOM_IPC_URL, AOM_SHIFT_TOKEN }`,
  `fetch` = the IPC target's fetch with the abort signal, `io` capturing stdout/stderr, `readFile` throwing
  "files are not available on the direct-model runtime: pass the text inline", `sleep` that rejects on abort. Exit 0
  returns the captured stdout (capped, redacted); any other exit throws `ToolRefused` with the captured stderr (redacted).
  Refuse `args[0] === 'guard'` (hook only) and `deploy`'s `probe` (DevOps only) before running.
  Result: the rpc body is byte-identical to the shell's `aom ceo ...` (same parser, same `ceoReasonedOr` defaults), and
  it goes to the same IPC handler (`chat.ts:624` / `supervisor.ts:3827`) and the same server checks. No new rpc method,
  no side channel.
- `startChat`: `chatToolsFor({ ..., ceo: input.agent.roleKey === 'ceo' })`. Make `runDirectChat` (`chat/chat.ts:1412`)
  compute the tools with the same call, so the system prompt's tool mapping and the real tools cannot differ (one helper,
  e.g. `directChatTools(msg)` in shared or chat.ts, used by both). The CEO's brief must reach `renderDirectSystemPrompt`
  (check that `context.ceo.brief` is rendered for the direct path as it is for `renderChatInstructions`; add it if not).
- `start`: accept `kind === 'ceo'` for the CEO agent: tools `[CEO_AOM_TOOL, ...COMMON_TOOLS]`, `finish` = failed unless
  an `aom ceo done` or `aom ceo report` call returned exit 0 (the office-shift pattern), `timeoutMs` from
  `maxShiftMinutes`. Every other kind stays refused with today's text.
- Full power on direct-model: `chat.ts run()` calls `selectChatProfile` before the `tools` branch; a `full` result
  on a runtime where `ceoFullPowerProblem(runtime)` is set becomes `degraded` (owner) or `refuse` (order) as below.

**`chat/chat.ts` and `ceo/profile.ts`**: `selectChatProfile(msg, local)` gains the runtime: when
`ceoFullPowerProblem(msg.agent.runtime)` is not null, an owner turn returns
`{ kind: 'degraded', degraded: CEO_DEGRADED_FULL_POWER_RUNTIME }` (new constant in shared next to
`CEO_DEGRADED_FULL_POWER_OFF`) and an order turn returns `{ kind: 'refuse', error: 'full_power_runtime' }`; the chat
error text is the `ceoFullPowerProblem` text. Do this before the opt-in check (so it never consumes a local turn).

**`delegate/delegate.ts`** `DelegateRunner.run`: no change (it calls the shared rule). Add a test that a CEO is accepted.

### 4.3 Server

- `commands/agents.ts assertRuntimeFitsRole`: delete `refusedWithoutPermissions` and `NO_SHELL_NEEDED`; when no
  permissions are given, call `runtimeRoleProblem` with `CEO_EFFECTIVE_PERMISSIONS` for the CEO and GWP-443's DevOps
  handling for DevOps (both branches return before the permission checks, so any placeholder is fine). The message prefix
  stays (`${g.label} cannot run this agent: ...`).
- `sandboxGate`: the direct-runtime line becomes `const p = directRuntimeRoleProblem(role); if (runtimeId === DIRECT_RUNTIME && p) throw badRequest('runtime_not_for_agents', p)`.
  Office mode stays as is (business agents only).
- `patchAgent` on the CEO: when `runtime` changes (or `model` changes runtime family, e.g. to `gateway:`), append in the
  same transaction a `CeoSettingsChanged` that sets `models.wake/review/chat/handover.model` to the new agent model (keep
  each effort only when the new runtime's choice has that effort level). Today the settings keep `sonnet`, which an
  opencode, Gemini, Codex or direct session cannot run. No new event type.
- `chat/ceo-turns.ts resolveTurnModel`: replace the hard-coded `known` with the shared rule:
  `runtimeRoleProblem(c.runtime, ceoRole) === null && (c.runtime !== 'claude-code' || claudeBackendRoleProblem(c.model, ceoRole) === null) && isKnownChoice(...)`.
  Keep `runtimeProblem` (availability, keys) as is, and use it for every picked runtime, not only direct (it already
  judges harness and backend availability).
- `ceo/order-turns.ts`: before starting an order turn, `ceoFullPowerProblem(agent.runtime)`; when set, the order turn is
  refused with that text (same refusal path as "full power is off").
- `ceo/actions6.ts raiseModel`, `sessions/delegate-grants.ts`: no logic change (shared rule); update the comments
  that say "no DevOps or CEO".
- `ceo/registry.ts`, the other action files, `evaluatePolicy`: **no change**. They are runtime-blind; do not add any
  runtime branch.
- `ceo/chat-state.ts` (CEO chat DTO): add `model.fullPowerRuntimes` or a per-group flag so the web knows which groups
  can run full power (from `ceoFullPowerProblem`), and drop nothing else.

### 4.4 Web

- `components/ceo/ModelChip.tsx`: remove "Conversation only: no tools, cannot take actions." For a group whose runtime
  has a `ceoFullPowerProblem`, show instead: "Acts through Guildwise only; full power needs Claude Code." (`data-testid="restricted-note"`).
  Harness and backend groups become selectable (the server's `modelChoicesFor` already lists them when reported).
- `pages/CeoChat.tsx`: show the new `degraded` value like `full_power_off` ("This turn ran restricted: full power needs
  Claude Code").
- `HireDialog.tsx`, `HireSheet.tsx`: the CEO stays out of the role list (built in). They already show
  `runtimeRoleProblem` text, so any refusal they show is the shared text. The agent sheet / Agents page runtime picker
  for an existing agent (wherever `patchAgent` is called with a runtime; check `pages/Agents.tsx` and the agent sheet)
  must call the same `runtimeRoleProblem`/`claudeBackendRoleProblem` and show its text; for the CEO it now offers
  opencode, Gemini CLI, Codex, backends and direct models.
- Help text: `apps/web/src/help/articles/*` mentions of "the CEO needs your own Claude login" (grep), and a What's new
  entry (`apps/web/src/whats-new/entries.ts`, the existing pattern).

### 4.5 Docs (one table)

There is exactly one role x runtime table today: `docs/RUNNER.md`, "Roles each runtime may take" (around line 1986).
GWP-441 (writer/architect row) and GWP-443 (DevOps row) edit the same table. This card:

- splits the "DevOps, CEO" row into two rows (the DevOps row is GWP-443's) and rewrites the header so the backends and
  the two Codex modes are columns:
  `Role kind | Claude Code (subscription) | Claude Code (gateway, Bedrock, Vertex) | Codex (runner box, Linux/WSL2) | Codex (own sandbox, macOS) | Gemini CLI | opencode | Direct-model`;
  each refused cell says "no: <missing guarantee>". CEO row: yes | yes (full power through the box's model route) | yes,
  restricted | **no: a shell limited to aom** | yes, restricted | yes, restricted | yes, restricted (typed `aom` tool);
  plus a footnote "restricted: full-power turns need Claude Code; an owner turn runs restricted and says so, a
  standing-order turn is refused".
  For the other rows keep today's values; the Direct-model column is "no: shell and edit tools" except business roles
  (office work) and the CEO.
- `docs/USER-GUIDE.md`: replace "Agents and cards always run on Claude Code" (2194) and the backend sentence (2205);
  add the **same table**, preceded by `<!-- same table as docs/RUNNER.md "Roles each runtime may take": change both together -->`.
  Add a unit test (`packages/shared/test/role-runtime-docs.test.ts`) that the two markdown tables are identical, so there
  is one table in content even though both files carry it (the AC asks for the table in both).
- `docs/RUNNER.md`: 1881, 1896, 1928, the parity table row "DevOps guard, DevOps and CEO" (1980), "CEO full power"
  (332ff: full power is Claude Code only, any backend), "The CEO shift" (3363ff: every runtime, restricted).
- `docs/ARCHITECTURE.md` 38.3 (the direct-model runtime: the CEO's `aom` tool runs the CLI parser in-process) and 2924
  (backends: only DevOps per GWP-443; the CEO allowed).
- `docs/design/ceo-front-door.md`: 3.2/3.3 (full power is Claude Code only; other runtimes degrade/refuse with the
  guarantee text), 5.4 (the model switch offers every runtime; the CEO is restricted there).
- `docs/guide/guide.html:902` and `docs/design/discovery-boardroom-registry.md:112` ("Conversation only").
Build GWP-441 and GWP-443 first: rebase this card's table edit on theirs (they are earlier in the group).

### 4.6 Data model and API

No migration, no new event type. New shared exports (4.1), `SessionToolDef.via?: 'cli'`, `CEO_AOM_TOOL`,
`CEO_DEGRADED_FULL_POWER_RUNTIME`, and an optional field on the CEO chat state DTO (4.3). `chat.done.degraded` accepts
the new value (check the shared schema enum).

## 5. Risks

- **R1 Widening by the stored permissions.** The CEO role has `shell` in its permissions; a harness adapter that reads
  them would give a full shell. Every CEO path must go through the CEO profile helper. Test H1 asserts it per adapter.
- **R2 Full power on a backend depends on GWP-443.** If its backend `ModelCredential` kinds are not merged, the backend
  owner turn degrades (never runs unboxed, never puts the credential in the box).
- **R3 The direct-model tool runs CLI code in the runner process.** Only `ceo`, `deploy`, `runner`; `readFile` refused;
  no `process.env`, no real fs, no spawn reach it (inject everything through `AomContext`; check `runAom` paths for the
  three verbs use only `ctx`). `ceo devops --wait` polls up to 600 s: honour the abort signal; the turn timeout applies.
- **R4 Models that follow tools less reliably** (local models behind a gateway, small opencode models). Server checks
  hold whatever the model does; the risk is failed turns, not unsafe ones. Mention it next to the gateway warning.
- **R5 Overlap.** GWP-441/442/443 edit `runtimes.ts`, the harness adapters and the RUNNER.md table. The CEO branch is
  separate from theirs, so conflicts are textual. This card goes last in the group.
- **R6 CEO settings models after a runtime move** (4.3). Without the rewrite every wake fails on the new runtime.
- **R7 E2E on devbox** (AC1-AC3) needs: opencode installed and registered, a gateway in front of a local model
  (for example LiteLLM in front of Ollama) as the workstation's gateway backend, bubblewrap 0.8+, a provider key for a
  direct model. The tester/owner runs them; unit tests cannot.

## 6. Tests (unit only; E2E on devbox left to the tester and owner)

### 6.1 Shared (`packages/shared/test/harness-runtimes.test.ts`, `codex-runtime.test.ts`, new `ceo-runtime.test.ts`)
- S1 Table-driven: every built-in role x {codex (harness true / false / unknown), gemini, opencode} for
  `runtimeRoleProblem`/`runtimeAllowsRole`/`codexRoleProblem`, and every role x {sonnet, `gateway:x`, `bedrock:x`,
  `vertex:x`} for `claudeBackendRoleProblem`. Snapshot the non-CEO results taken **on the base commit** (plus the rows
  GWP-441/443 changed) and assert they are unchanged; the CEO is null everywhere except Codex `harness: false`.
- S2 Every non-null CEO text contains one of the `CEO_GUARANTEES` values and the runtime name, and none contains
  "not supported", "full workstation access", a URL or a credential-looking string.
- S3 `ceoFullPowerProblem`: null for claude-code and mock, the full-power text for the others.
- S4 `directRuntimeRoleProblem`: business roles and the CEO null; every other role today's text.
- S5 `chatToolsFor({ ceo: true })` contains `aom`; without it, unchanged. Docs-table equality test (4.5).

### 6.2 Runner
- R1 `backendRoleProblem` null for the CEO on gateway/Bedrock/Vertex (update `claude-backends.test.ts`).
- R2 `ClaudeCodeAdapter.startChat` and `start` for a CEO with `gateway:<local model>`: the written settings
  (`buildCeoSettings`), the MCP file and the allowed tools equal those of the same CEO on `sonnet`; only the env differs
  by `backendProcessEnv` keys (masked).
- R3 `startOwnerTurn` with a gateway model (after GWP-443): the route upstream is the gateway, the box env has no token,
  `--model` is the plain id.
- R4 opencode/Gemini/Codex `assertRole` accepts the CEO; Codex with `harness: false` refuses with the S2 text.
- H1 Per harness adapter, a CEO shift and chat: aom-only shell (opencode `bash` `{'*':'deny', aom:'allow', ...}`;
  Gemini policy; Codex `aomOnlyShell` in the launch), edit allowed with cwd = scratch, a cwd that is not the scratch is
  refused, `extraHosts` empty, web denied. A non-CEO role's config is unchanged (snapshot).
- D1 `DirectModelAdapter.startChat` for the CEO offers `aom`; for another agent the tools are unchanged.
- D2 Parity of the request: a fake IPC server records the body of `aom ceo backlog add --project P --title T --reason R --confidence 0.8`
  run by `runAom` from the shell path and by the direct-model `aom` tool: identical. A server refusal comes back to the
  model as `ToolRefused` with the same text. `--summary-file` gives the "no files" error.
- D3 `DirectModelAdapter.start` with `kind: 'ceo'`: exits 1 without `ceo done`, 0 with it.
- P1 `selectChatProfile`: owner turn on opencode/direct gives `degraded` with the new value, order turn `refuse`; on
  claude-code (any backend) unchanged.
- G1 `DelegateRunner.run` accepts a CEO target model on opencode (shared rule).

### 6.3 Server
- V1 `assertRuntimeFitsRole`, `sandboxGate`, `patchAgent` accept moving the CEO to opencode, Gemini, Codex,
  direct-model and `gateway:/bedrock:/vertex:` models; extend `test/office-workstation.test.ts` (office mode still
  refuses the CEO). `assertGrantModel` accepts them. Non-CEO roles: the same answers as before (table test against the
  shared rule).
- V2 `patchAgent` on the CEO with a runtime change rewrites the four CEO settings models.
- V3 `resolveTurnModel`/`setThreadModel` accept an opencode, Gemini, backend and direct choice for the CEO when the
  workstation reports it; `runtimeProblem` still refuses a missing runtime or key.
- V4 **Parity of the checks**: the same CEO actions through the CEO rpc (`ceo` op `act`) from sessions whose agent
  runtime is claude-code (`sonnet`), claude-code (`gateway:x`), opencode and direct-model: an allowed backlog add
  (executed, same event and reason), a missing reason (same error), and an action on another organization's project
  (same refusal). Assert results and errors are deep-equal across the four.
- V5 Order turn for a CEO on opencode is refused with the full-power text.

### 6.4 Web
- W1 ModelChip: no "Conversation only" text anywhere; a direct-model group shows the restricted note; harness and
  backend groups are selectable.
- W2 CeoChat renders the new degraded value.
- W3 The agent runtime picker for the CEO offers the new runtimes; Codex on a macOS-only workstation shows the
  guarantee text (if the picker knows the platform; otherwise the server text after save).
- W4 HireDialog/HireSheet: unchanged role list (CEO absent); a refused role shows exactly the shared text.

Suites left for testers and the owner: the browser E2E specs and the devbox runs of AC1-AC3 (R7).

## 7. Acceptance criteria -> design

| AC | Covered by |
|---|---|
| 1 opencode hire + real action on devbox | 4.1, 4.2 harness CEO profile, 4.3 `patchAgent` + settings rewrite; H1, V1, V4; devbox run (R7) |
| 2 Claude Code gateway + local model on devbox | 4.1 `claudeBackendRoleProblem`, 4.2 `backendRoleProblem`, owner turn route (GWP-443); R1-R3; devbox run |
| 3 direct-model not "Conversation only", tools, same path | 4.2 `CEO_AOM_TOOL` through `runAom`, 4.4 ModelChip; D1-D3, W1 |
| 4 Bedrock/Vertex not refused | 4.1, 4.2; S1, R1 |
| 5 remaining refusals name the guarantee; UI shows the same text | `ceoGuaranteeProblem`, `ceoFullPowerProblem`; S2, W3, W4 |
| 6 same rejection from every runtime | 2.2 runtime-blind server, the same IPC handler, D2, V4 |
| 7 server and web agree with the shared rule | 4.3 (duplicates removed), 4.4; V1, V3, W3 |
| 8 other roles unchanged | CEO branch first, `directRuntimeRoleProblem` keeps texts; S1 snapshot, H1, V1 |
| 9 docs + one table | 4.5 and the docs-table test |
| 10 typecheck, lint, suites | builder runs them per package |

## 8. Recommendation

Build option A in this order, after GWP-443 has merged (rebase on it):

1. Shared rule and its tests (4.1, S1-S5), with the non-CEO snapshot taken on the base commit first.
2. Server duplicates removed and `patchAgent` settings rewrite (4.3, V1-V3, V5).
3. Harness adapters with the CEO profile helper (4.2, H1, R4).
4. Claude Code backends: `backendRoleProblem`, then the owner-turn backend route (R1-R3).
5. Direct-model `aom` tool, chat and wake (D1-D3), `selectChatProfile` (P1), parity tests (V4).
6. Web (W1-W4), then docs and the table (4.5).

The change is large (four packages, five adapters, a shared tool type, more than 200 lines); the risk tier is already large.
