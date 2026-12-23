# GWP-568: the runner reports per runtime whether path-limited write enforcement works; the server places architects and writers only where it does

## Question

Today the runner finds out only at shift start whether an architect's or writer's write limit (the "path-limited edit"
guarantee) can be enforced on a computer, for example on a Mac whose Seatbelt box is broken. The server cannot tell, so it
hires or moves an architect or writer onto a computer that will refuse every one of its shifts. How should the runner
report this per runtime, how should the server and the web use it, and what is the rule when nothing is known?

## Findings (code as of `081e77a82`)

### Runner

- The decision is one function: `pathLimitedEnforcement()` in `apps/runner/src/sandbox/path-limited.ts`. It returns
  `runner-box` (Linux/WSL2, probe passes), `seatbelt` (macOS, `probeMacScopedBox` passes) or `refused` with the full text
  `path-limited edit cannot be enforced on this workstation: <reason>` (`pathLimitedEditRefusal`). `runProbe` turns a
  throwing probe into a failed one, so the function never throws. `harnessWriteScope()` calls it at shift start and throws
  `runtime_role_refused: ...` on `refused` (the second line of defence that must stay).
- Each adapter calls it with its own probe inputs:
  - **claude-code** (`pathLimitedScope`, l.1735, and the chat scope, l.2861): `probe = host.scopedProbe ?? scopedBoxProbe(platform)`
    (bubblewrap version check + `probeHarnessSandbox`), `seatbeltProbe = host.seatbeltProbe ?? probeMacScopedBox(platform)`.
  - **codex** (`start`, l.1631): `codexSandbox = sandboxKind()`, `probe = sandboxKind()==='harness' ? await probeSandbox() : not probed`,
    `seatbeltProbe = this.seatbeltProbe()`. On Linux with `sandbox: 'native'` the answer is always `refused`
    (`NOT_RUNNER_SANDBOX_REASON`). `assertRole` (l.982) runs the shared `codexRoleProblem` with `osWriteLimit` on macOS first.
  - **gemini** (l.1218) and **opencode** (l.1103): `probe = this.sandboxProblem()` (`host.sandboxProbe ?? probeHarnessSandbox`), no
    `seatbeltProbe` (so the default `probeMacScopedBox`).
  - **direct-model** has no edit tool and refuses card work; **mock** is the simulation runtime. Neither runs the probe.
- The probes are synchronous `spawnSync` calls with module-level 10-minute caches: `probeHarnessSandbox`
  (`adapters/harness-session.ts`, `cached`), `probeMacScopedBox` (`box/macos-launch.ts`, `scopedProbeCache`). Codex's native
  probe has its own instance cache (`this.probe`), but the path-limited code uses the harness probe.
- The report: `Runner.runtimeInfos()` (`runner.ts` l.3283) maps each adapter's `capabilities()` to `RuntimeInfo`;
  `buildHello()` (l.3513) sends it and stores the JSON in `lastRuntimes`; `reportRuntimes()` (l.3311) sends
  `runtimes.report` only when the JSON changed. `rescan()` (l.3668, every 10 minutes in code mode, also after clones) and
  `installRuntimeFromApp()` (l.2082, also registers a late Codex adapter) both end in `reportRuntimes()`.

### Shared

- `RuntimeInfoSchema` (`packages/shared/src/protocol/runner.ts` l.267) is a plain `z.object`: unknown keys are stripped, all
  later additions are optional and "absent from older runners". The flat pair `sandbox` + `sandboxReason` is the
  convention for a state with a reason.
- `packages/shared/src/models/runtimes.ts` already has the whole vocabulary: `PATH_LIMITED_EDIT`, `pathLimitedEditRefusal`,
  `OS_WRITE_LIMIT_MISSING_REASON`, `isPathLimitedEdit`, and `runtimeRoleRefusal(runtime, role, env)` whose first branch refuses a
  path-limited role (not DevOps, not CEO) when `env.osWriteLimit === false`. The server never passes `osWriteLimit` today.
- Built-in roles that are path-limited (`isPathLimitedEdit`): the **architect** (`docs/**`, `**/*.md`) and the **writer**. The
  tester is excluded by name, business roles have `writableGlobs: []`. A custom role with a non-empty `writableGlobs` is
  path-limited too, and the runner refuses it at shift start in exactly the same way.

### Server

- `runtimesReport()` (`runner-gateway/handlers.ts` l.1276) stores the parsed array as it is in `workstations.runtimes` (jsonb),
  and `hello` does the same. Every reader (`runtimeReports` in `sessions/offer.ts`, `board-state.ts`, `queries/misc.ts` l.917
  for `WorkstationDto`, `queries/move-targets.ts` l.49 for `MoveTargetDto`) passes the stored objects through. So a new
  optional schema field is **stored and reaches the web with no migration and no mapper change**.
- Every agent placement goes through **`sandboxGate()`** (`commands/agents.ts` l.262), which already loads the workstation's
  `name` and `runtimes` and receives the role:
  | Path | Call site |
  |---|---|
  | Regular hire (`POST /api/agents`, Agents page, Team page HireSheet) | `hireAgent` → `hireAgentIn` (l.460) |
  | Hire from a pack (`HirePackDialog`, `HirePackAgentForm`) | `commands/pack-hire.ts` l.540 → `hireAgent` |
  | Pack team hire | `commands/pack-team.ts` l.434 → `hireAgentIn` |
  | Crew hire (crew includes an architect and a writer) | `commands/crews.ts` l.85 → `hireAgentIn` |
  | Describe-an-agent draft, CEO hire action, compensation hire | `agent-draft.ts` l.225, `ceo/actions2.ts` l.555, `ceo/compensation.ts` l.469 |
  | Move / re-home one agent (`MoveAgentDialog`, `POST /api/agents/:id/rehome`) | `rehomeAgent` → `prepareAgentMove` (`commands/sharing.ts` l.495) |
  | Move all agents of a workstation, CEO `move-agents-off`, workstation retire | `prepareAgentMove` (sharing.ts l.579, workstation-retire.ts l.223) |
  | Runtime change of an agent (`PATCH /api/agents/:id`) | `patchAgent` (l.602) |
  | CEO move | `ceo/home.ts`, `workstation-retire.ts` l.254 (CEO, not path-limited) |
- Two placements do **not** go through `sandboxGate`:
  - `hr/hr.ts` l.297: the HR "split into senior + junior" action hires a junior with the same role, workstation and runtime
    as an existing agent (it can be a writer).
  - `patchAgent` when the role or permissions change but the runtime does not (a builder turned into an architect stays on
    its computer).
- The bulk move turns each single-move refusal code into a `MoveBlockReason` (`moveBlockReason`, sharing.ts l.659); an
  unknown code becomes `other`.
- `workstation-serving.ts` (`serveOnHireIn`) only records "works for"; it places nothing, so it needs no change.

### Web

- Placement pickers that show runtimes of a computer: `components/agents/HireDialog.tsx`, `components/team/HireSheet.tsx`,
  `components/agents/HirePackAgentForm.tsx`, `components/capabilities/HirePackDialog.tsx` (runtime via `ModelSelect`, l.221),
  `components/capabilities/HirePackTeamDialog.tsx`, `components/crew/CrewHireDialog.tsx` (fixed `claude-code`),
  `components/agents/MoveAgentDialog.tsx`. They all read `station.runtimes` (`RuntimeInfo[]`) and already compute
  `isRuntimeUnsandboxed` / `agentPlacementProblem` from `lib/sandbox.ts` and shared.
- `MovableAgent` (MoveAgentDialog) has no `permissions`; its two producers (`pages/Agents.tsx`, `pages/OrgChart.tsx`) map from
  the agent DTO, which has `permissions`.
- `PacksTab.tsx` `WorkstationPicker` is **not** a placement picker: it chooses which computers clone and read a pack
  ("Fetched and read by"). No agent runs there, so it is out of scope (the planning note listed it).

## Options

### A. What the runner reports

1. **Boolean `osWriteLimit`** (matching `RuntimeEnvironment.osWriteLimit`). No room for the reason the AC requires; rejected.
2. **Nested object** `writeLimit: { state, reason? }`. Fine, but unlike the rest of the schema.
3. **Flat pair `writeLimit` + `writeLimitReason`** like `sandbox` + `sandboxReason`. **Chosen**: the schema's convention,
   trivially optional, the web reads it like `sandboxReason`.

### B. How the runner computes it

1. Re-implement the platform rules in the report code. Would drift from shift start; rejected (AC1 says "the same probe").
2. **Each adapter exposes the exact `pathLimitedEnforcement()` call it makes at shift start**, built from one private input
   helper used by both start and report. **Chosen**: one source of truth per adapter.

### C. When to probe

1. In `capabilities()` (every 10 min and at every report). Runs on every account change too; too often, and `hello` waits.
2. **A per-runtime cache in the runner, filled in the background after start, re-filled with fresh probes on rescan and on
   runtime install.** **Chosen**: startup is not slowed (`hello` carries what is cached, the result follows in a
   `runtimes.report`), the probe runs at the three moments the card names.

### D. The unknown rule (the card asks for one stated decision)

1. Unknown blocks like "not working". Every older runner, every runner in the seconds after start, the simulation (mock)
   runtime and every hire on a computer that has not been upgraded would be refused: existing computers stop working.
2. **Unknown does not block; the web shows a short note.** Not working is refused everywhere; proven is silent.
3. Unknown needs an acknowledgement like an unsandboxed runtime. Adds a second consent flow for a transient state.

## Decision: the unknown rule

**Unknown does not block a hire or a move; the server accepts it with no acknowledgement, and the web pickers show a
non-blocking note for the architect and writer roles. "Not working" is refused on every path, server and web alike. The
shift-start refusal stays and is what catches an unknown computer that turns out not to work.**

Unknown means: the field is absent (an older runner, the runner has not finished its first probe, a runtime without the
check), or `writeLimit: 'unknown'` (the check itself could not run). The card's constraint recommends this default; it is
recorded on the card thread before build. It keeps every existing computer working until it reports.

Role scope decision: the rule applies to the roles `isPathLimitedEdit` names, with the same exclusions as the shared
`osWriteLimit` branch (not DevOps, not the CEO). For the built-in roles that is exactly the architect and the writer. A
custom role with a non-empty write scope is treated the same, because the runner refuses its shifts on that computer in
exactly the same way; placing it there "as before" would re-create the bug this card fixes. Every other role (builder,
reviewer, tester, BA, planner, business roles, DevOps, CEO) is placed as before.

## Design

### 1. Shared (`packages/shared`)

`src/protocol/runner.ts`, `RuntimeInfoSchema`, after `sandboxReason`:

```ts
/**
 * Path-limited edit (the architect, the writer): whether the runner's own write limit was proven to start on this computer
 * for this runtime, by the same check a shift start makes. `not_working` comes with the refusal text in `writeLimitReason`.
 * Absent from older runners and from runtimes without the check (direct-model, mock): read as `unknown`.
 */
writeLimit: z.enum(['proven', 'not_working', 'unknown']).optional(),
writeLimitReason: z.string().max(500).optional(),
```

`src/models/runtimes.ts`, next to `pathLimitedEditRefusal` (one rule for server and web):

```ts
export type WriteLimitState = 'proven' | 'not_working' | 'unknown';

/** The runtimes whose shifts check the write limit at start (the CLI runtimes). */
export const WRITE_LIMIT_RUNTIMES: readonly string[] = ['claude-code', CODEX_RUNTIME, GEMINI_RUNTIME, OPENCODE_RUNTIME];

/** A role the write-limit rule applies to: path-limited edit, never DevOps or the CEO (same test as the osWriteLimit branch). */
export const needsWriteLimit = (role: RoleForRuntimeCheck): boolean =>
  !role.isDevops && role.roleKey !== 'devops' && !isCeoRole(role) && isPathLimitedEdit(role);

/** What a runtime report says; absent (older runner, not checked yet) is unknown. */
export function writeLimitOf(r: { writeLimit?: WriteLimitState; writeLimitReason?: string } | undefined):
  { state: WriteLimitState; reason?: string } { ... }

/**
 * Placing `role` on a runtime with this report: `refused` (with the reason) when the write limit does not work, `unknown`
 * when nothing is known (not blocking: the shift start decides), null when it is proven or the role does not need it.
 */
export function writeLimitPlacement(role: RoleForRuntimeCheck, report: {...} | undefined):
  { kind: 'refused'; reason: string } | { kind: 'unknown' } | null

/** "<computer>: <runtime label> cannot run this agent: <reason>"; reason defaults to pathLimitedEditRefusal(OS_WRITE_LIMIT_MISSING_REASON). */
export function writeLimitRefusal(workstation: string, runtime: string, reason?: string): string

/** The non-blocking note for unknown. */
export const WRITE_LIMIT_UNKNOWN_NOTE =
  "This computer has not reported yet whether it can keep this agent's writes inside its allowed paths. The hire goes ahead; if it cannot, the agent's shifts are refused when they start.";
```

- `refused` reason = `writeLimitReason` when present (the runner's full `path-limited edit cannot be enforced on this
  workstation: ...` text, so the wording is reused and never names a vendor), else `pathLimitedEditRefusal(OS_WRITE_LIMIT_MISSING_REASON)`.
- `unknown` only for `WRITE_LIMIT_RUNTIMES` (the mock/simulation runtime gets neither a note nor a refusal).
- Runtime label: `RUNTIME_LABEL[runtime] ?? runtime` (`models/choices.ts` l.81).

### 2. Runner (`apps/runner`)

**Adapter API** (`src/adapters/types.ts`, `RuntimeAdapter`):

```ts
/**
 * Path-limited edit: which enforcement an architect's or writer's shift would get here now (`pathLimitedEnforcement`, with the
 * exact inputs the shift start uses). Absent: the runtime does not run path-limited sessions (direct-model, mock).
 */
pathLimitedEnforcement?(): Promise<PathLimitedEnforcement>;
```

Implement in the four CLI adapters. In each, **extract one private helper that builds the `pathLimitedEnforcement` input**
and use it both at shift start (the existing `harnessWriteScope` / `pathLimitedEnforcement` calls) and in the new method, so
start and report cannot drift:

- `claude-code.ts`: `private pathLimitedInput()` → `{ runtime: 'claude-code', platform, probe: () => host.scopedProbe?.() ?? scopedBoxProbe(platform), seatbeltProbe: () => host.seatbeltProbe?.() ?? probeMacScopedBox(platform) }`; used by `pathLimitedScope` (l.1735), the chat scope (l.2861) and the new method.
- `codex.ts`: `private async pathLimitedInput()` → `{ runtime: 'codex', platform, codexSandbox: sandboxKind(), probe: () => probed, seatbeltProbe: () => this.seatbeltProbe() }` where `probed = sandboxKind()==='harness' ? await probeSandbox() : { ok: false, reason: 'not probed' }` (exactly l.1632-1641).
- `gemini.ts`, `opencode.ts`: `{ runtime, platform, probe: () => this.sandboxProblem() }`.

**Cache and refresh** (new `src/sandbox/write-limit-report.ts`, tested on its own):

```ts
export type WriteLimitFact = { writeLimit: 'proven' | 'not_working' | 'unknown'; writeLimitReason?: string };
export const writeLimitFact = (e: PathLimitedEnforcement): WriteLimitFact =>
  e.kind === 'refused' ? { writeLimit: 'not_working', writeLimitReason: e.reason.slice(0, 500) } : { writeLimit: 'proven' };

export class WriteLimitReport {
  get(runtime: string): WriteLimitFact | undefined;
  /** Probes every adapter that has the check; `fresh` drops the probes' 10-minute caches first. One refresh at a time (a second call waits for the running one). */
  refresh(adapters: Iterable<RuntimeAdapter>, opts: { fresh: boolean }): Promise<void>;
}
```

- A thrown error from an adapter's method → `{ writeLimit: 'unknown', writeLimitReason: 'the check could not run: <message>' }`
  (a failing *probe* is already `refused` inside `pathLimitedEnforcement` → `not_working`, exactly what shift start does).
- `fresh`: add `resetHarnessProbeCache()` (harness-session.ts, clears `cached`) and `resetMacScopedProbeCache()`
  (macos-launch.ts, clears `scopedProbeCache`). Dropping a cache only makes the next shift start re-probe: never looser.
- `Runner.runtimeInfos()`: spread `...(this.writeLimits.get(c.runtime) ?? {})` into each entry. Because the facts are inside
  the JSON, `reportRuntimes()` sends a `runtimes.report` when they change, as the planning note required.
- **Startup**: after the client starts (not inside `buildHello`), `void this.writeLimits.refresh(adapters, { fresh: true }).then(() => this.reportRuntimes())`.
  `hello` is never delayed; if the refresh finishes first, `hello` already carries the facts. Log one line per runtime that
  is `not_working` (`warn`, with the reason) so the owner sees it in the runner log.
- **Rescan**: in `rescan()`, `await this.writeLimits.refresh(this.adapters.values(), { fresh: true })` before `reportRuntimes()`.
- **Runtime install**: in `installRuntimeFromApp()`, the same before its final `reportRuntimes()` (after a late Codex adapter is registered).
- Office mode: no rescan runs; the startup refresh still runs (cheap, and the office runner does not host code roles anyway).
- **Do not touch** `harnessWriteScope` or the adapters' start-time refusal. The report is advisory to the server; the shift
  start still probes on its own.

### 3. Server (`apps/server`)

- **Storage**: nothing to add. `runtimesReport` and `hello` already store the parsed array; the new fields pass through.
  Add a test that a report with the fields stores them and one without them stores none (and nothing crashes).
- **Enforcement**, one helper in `commands/agents.ts`:

```ts
/** Refuses a path-limited role (architect, writer) on a runtime whose write limit the computer reported not working. Unknown passes. */
export function assertWriteLimit(
  ws: { name: string; runtimes: unknown },
  runtimeId: string,
  role: RoleForRuntimeCheck | undefined,
): void {
  if (!role?.permissions) return;
  const report = (Array.isArray(ws.runtimes) ? ws.runtimes : []).find((r) => r.id === runtimeId);
  const p = writeLimitPlacement(role, report);
  if (p?.kind === 'refused') throw conflict('write_limit_not_working', writeLimitRefusal(ws.name, runtimeId, p.reason));
}
```

  - Call it in `sandboxGate()` right after `assertRuntimeFitsRole` (before the `sandbox` checks), with the `ws` row the gate
    already loads. That covers regular hire, pack hire, pack team hire, crew hire, draft hire, CEO hire, compensation hire,
    single move/re-home, bulk move, CEO `move-agents-off`, workstation retire moves and runtime changes: all server-side, so a
    request that skips the web is refused too.
  - `hr/hr.ts` (junior split): load the workstation (`name, runtimes`) and call `assertWriteLimit` for the junior before the
    append.
  - `patchAgent`: when the role or the permissions change and the runtime does not, call `assertWriteLimit` on the agent's
    current workstation and runtime with the new role/permissions (skip when there is no workstation).
  - `moveBlockReason`: map `write_limit_not_working` → `sandbox_gate` (bulk move shows "Sandbox" plus the message).
- HTTP 409 (`conflict`) like `sandbox_unavailable`. Message example:
  `Mac mini: Claude Code cannot run this agent: path-limited edit cannot be enforced on this workstation: the runner's macOS sandbox (Seatbelt) cannot start here (the Seatbelt profile was rejected: ...)`
  (computer, runtime, reason, as AC3 asks).
- Known gap, not changed here: `hireAgentIn` passes the role definition's permissions to `sandboxGate`, not a pack seat's
  narrower `extra.permissions`. For this rule it does not matter (a pack seat's narrowing keeps or removes the write scope
  in the same way as the role the pack creates); mention it in the handoff rather than widen the change.

### 4. Web (`apps/web`)

Helper in `src/lib/sandbox.ts`: `writeLimitNote(runtimes, runtimeId, role)` → `{ blocked: string } | { unknown: true } | null`,
built on the shared `writeLimitPlacement` (no rule of its own).

In each placement picker, when the role is path-limited (`needsWriteLimit`):

- **Runtime options** for a `not_working` runtime are rendered **disabled**, with ` (no write limit here)` in the label; the
  reason is shown in an alert under the picker when the effective runtime (for example the role's default) is that runtime.
- **Submit is disabled** while the effective workstation/runtime is `not_working` (`data-testid="write-limit-problem"`, role `alert`).
- **Workstation options**: when every available runtime of a computer is `not_working` for the role, add
  ` (cannot limit this agent's writes)` to its label.
- **Unknown**: a muted note with `WRITE_LIMIT_UNKNOWN_NOTE` (`data-testid="write-limit-unknown"`); the hire goes ahead.

Per component:

| Component | Role source | Notes |
|---|---|---|
| `agents/HireDialog.tsx` | `role.permissions` (also a draft role's) | runtime `<select>` + alert + submit |
| `team/HireSheet.tsx` | `role.permissions` | same |
| `agents/HirePackAgentForm.tsx` | `seatRole` (l.69) | same |
| `capabilities/HirePackDialog.tsx` | the chosen persona's `permissions` + key | `ModelSelect` runtimes (l.221) filter out the disabled ones or pass a disabled set; GWP-567 edits this file first (same group): build on top of it |
| `capabilities/HirePackTeamDialog.tsx` | each ticked agent's seat role | block submit while any ticked path-limited agent lands on a `not_working` runtime; the alert names those agents |
| `crew/CrewHireDialog.tsx` | crew preset (contains an architect and a writer) on `claude-code` | the whole crew is one transaction: block with the reason |
| `agents/MoveAgentDialog.tsx` | new `MovableAgent.permissions?: AgentPermissions`, filled in `pages/Agents.tsx` and `pages/OrgChart.tsx` | runtime options + alert + submit |

The bulk move dialog needs no change: the server preview already returns the per-agent block reason and message.
`PacksTab` `WorkstationPicker` is out of scope (pack cloning, not agent placement).

### 5. Docs

- `docs/RUNNER.md`, "Path-limited edit": a bullet **"Reported to the server"** (the fields, when they are refreshed, that the
  shift start still probes on its own), and in "Role checks" replace "the runner decides at session start" by the
  placement rule and the unknown decision.
- `docs/ARCHITECTURE.md`, where the runtimes report is described: the two new optional fields.

## Acceptance criteria → design

| AC | Covered by | Test |
|---|---|---|
| 1. Report carries proven / not working + reason / unknown per runtime, same probe as shift start | `RuntimeAdapter.pathLimitedEnforcement()` built from the same input helper the start uses; `writeLimitFact`; `runtimeInfos` | runner: `write-limit-report.test.ts` (seatbelt → proven, runner-box → proven, refused → not_working with reason, throw → unknown); per adapter a test that the report and the start give the same answer for a failing and a passing probe (extend `path-limited-edit.test.ts`) |
| 2. Refreshed on startup, rescan, runtime install | `WriteLimitReport.refresh({ fresh: true })` in start, `rescan()`, `installRuntimeFromApp()`; cache resets | runner: a runner test that a changed probe result after a rescan / an install sends a `runtimes.report` with the new value; `hello` not delayed (refresh pending, hello sent) |
| 3. Mac with a failing scoped probe → not working; server refuses architect/writer naming computer, runtime, reason | darwin + failing `seatbeltProbe` → `refused`; `assertWriteLimit` in `sandboxGate` | runner: `macos-scoped-profile.test.ts` / new test with `platform: 'darwin'` and a failing seatbelt probe; server: message contains workstation name, runtime label and reason |
| 4. Every hire path enforced on the server, also without the web | `sandboxGate` (hire, pack, pack team, crew, move, bulk move, runtime change) + `hr.ts` + `patchAgent` role change | server tests (new `write-limit-placement.test.ts`, pattern of `sandbox-state.test.ts`): architect and writer refused on hire, pack hire, pack team hire, crew hire, rehome, move-all (block reason `sandbox_gate`), runtime change, role change |
| 5. Web hire and move dialogs do not offer / disable not-working computer/runtime for architect/writer | `writeLimitNote` in the seven pickers | web component tests: option disabled + alert + submit disabled for architect and writer; enabled for a builder |
| 6. Other roles placed as before | `needsWriteLimit` (isPathLimitedEdit minus DevOps/CEO) | server: builder, reviewer, tester hired on the same not-working runtime; shared: `writeLimitPlacement` returns null for them |
| 7. Older runner without the field accepted, unknown rule, nothing crashes | optional schema fields; `writeLimitOf(undefined)` → unknown → not blocking | shared schema test (parse with and without the fields, unknown value rejected); server: report without fields stored, architect hire accepted |
| 8. Shift-start refusal still works | `harnessWriteScope` untouched, still probes itself | keep and run the existing `path-limited-edit.test.ts` / `macos-scoped-profile.test.ts` refusal cases |

## Risks

- **Event-loop stalls**: the probes are synchronous (`spawnSync`, 20 s timeout). Running them in the background after start,
  at rescan and at install adds at most what a shift start already costs, on a 10-minute rhythm. Acceptable; do not add a
  probe to `capabilities()`.
- **Drift between report and start**: avoided only if the builder really shares one input helper per adapter; the tests in
  AC1 pin it.
- **A report is a snapshot**: a computer can break after it reported `proven`. The shift-start refusal covers that (AC8).
- **Other shift-start refusals are not reported**: macOS credential refusals (Codex login file without an API key, Claude
  Bedrock/Vertex on macOS, `codex.ts` l.1484 and l.1586, `claude-code.ts` l.2643/2657) depend on the account or the model, not
  only on the computer. They stay at shift start; out of scope.
- **Web overlap with GWP-567** in `HirePackDialog.tsx` (same group, built first).
- **Trust**: the reason text comes from the owner's runner; it is capped at 500 characters and rendered as text.

## E2E

No existing spec needs to change: E2E runners are Linux (proven) or the mock runtime (no note, no refusal by design).
A new E2E for the Mac case is manual UAT (the test plan's "Mac with the scoped sandbox broken").
