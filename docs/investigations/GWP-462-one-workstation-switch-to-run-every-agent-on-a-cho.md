# GWP-462: one workstation switch to run every agent on a chosen backend and model, and a non-Claude provider in the installer and Settings

Design report. Base: `development` at 6c6aafc4e (read-only checkout; GWP-460 not landed yet). Revised on 2026-12-22 against
858eae1b7, after GWP-460 landed (see section 9).

## 1. Question

1. Where is a workstation-wide "run every agent on backend B / model M" stored, so that turning it off gives every agent
   back its own model and no agent row ever changes?
2. How does it rank against a card's model override (`cards.model_override`, `CardModelRaised`)?
3. Which code paths choose the model of a shift (and of a chat), and can one helper cover all of them?
4. How do the installer and Settings register a non-Claude backend (API-key provider, gateway or local endpoint) and turn
   the switch on, with secrets sealed as today and the Claude path still the unattended default?
5. What has to change so a workstation with no Claude account never starts Claude's login?

## 2. Findings (verified in code)

### 2.1 How a shift's model is chosen today

- The server sends an `AgentRuntimeSpec` (`packages/shared/src/protocol/agent-runtime.ts`: `runtime`, `model`, `effort`,
  ...) in every `shift.start` and chat start. The runner reads only that. A model `gateway:<id>`, `bedrock:<id>` or
  `vertex:<id>` on runtime `claude-code` makes the runner run Claude Code against that backend
  (`apps/runner/src/adapters/claude-code.ts` `backendSession` → `claude-backend.ts` `backendProcessEnv`), with **no Claude
  token** (`noClaudeToken`, `account` cleared). So **the switch can be done fully on the server by rewriting
  `runtime`/`model` in the spec that is sent**. No runner change is needed to run an agent on a backend.
- Every spec is built by `agentSpecFor(ctx, agentRow)` (`apps/server/src/runner-gateway/brief.ts:124`). Its callers:
  | Caller | What it is | Model logic after `agentSpecFor` |
  | --- | --- | --- |
  | `runner-gateway/brief.ts:1004` `buildShiftStart` | card shifts | `withCardModel(spec, cardModelOverride)`: the card wins when `o.runtime` is absent or equals the agent's runtime |
  | `runner-gateway/brief.ts:1556` `buildDevopsShiftStart` | DevOps shifts | none |
  | `runner-gateway/ba-task-brief.ts:216` | BA tasks | none |
  | `runner-gateway/question-brief.ts:59` | question shifts | none |
  | `release/docs-prep-tasks.ts:552` | docs-prep writer | none |
  | `ceo/pass.ts:81` `buildCeoShiftStart` | CEO wake/review | the CEO's `modelFor(ceo, purpose)` is applied afterwards |
  | `chat/relay.ts:390` | agent chats and mentions | chat choice (`resolveTurnModel`: message, thread, default) |
  | `chat/ceo-turns.ts:367` | owner ↔ CEO turns | `{...spec, runtime: choice.runtime, model: choice.model}` |
  | `sessions/turns.ts:657` | multi-party sessions | `{...spec, runtime: choice.runtime, model: choice.model}` |
  | `ceo/actions6.ts:162,208` | role checks for `card.raise_model` | reads `roleKey`/`isDevops` only; not a start |
- `recordShiftModel` (`runner-gateway/shift-start.ts:42`) records the model the shift **was started with**, so an
  overridden shift shows `gateway:<id>` in history and usage without extra work.

### 2.2 The dispatcher decides with the agent row, not the spec

Before a spec exists, the dispatch gates read `agents.runtime` / `agents.model` joined with `workstations.runtimes`:
`dispatcher.ts:250` (`runtimeUsable`), `:293` (`accountForAgent`, per card), `dispatcher/devops.ts:184` (`mainUsable`),
`dispatcher/ba-tasks.ts:167`, `dispatcher/questions.ts:77`, `release/docs-prep-tasks.ts:406`, `cloud/tick.ts:32`,
`ceo/state.ts:119`, `ceo/chat-state.ts:74`, `chat/relay.ts:1235`. On a workstation with no Claude login an agent whose own
model is `sonnet` gets scope `claude-code` (`accountScopeOf`), the main login is not usable, and **the card is never
claimed**. So the switch must also change what these gates see, or nothing is dispatched at all. The shift's account key
(`shifts.account_key`, sent as `account`) is chosen there too; for a `gateway:` model the scope is the key scope
`gateway` and `main` means the workstation's own gateway credential.

(Line numbers are from the design base; GWP-461 has since moved some dispatcher lines. Grep again when building.)

### 2.3 What the workstation reports

`workstations.runtimes[claude-code]` carries `backends: ReportedBackend[]` (`packages/shared/src/models/credentials.ts:24`:
`id`, `label`, `models`, `detail`, `keySource`, `problem`) from `ProviderStore.reportBackends()`. Claude Code is reported
`available` when **any** Claude account is usable **or** a backend exists (`claude-code.ts`). So a no-Claude
workstation with a gateway already reports `claude-code` available, with `backends: [{id:'gateway', ...}]`.

### 2.4 The CEO and DevOps refuse backend models today

> **Update 2026-12-23 (GWP-443, GWP-444, GWP-519):** no longer true as written. The CEO runs restricted on every
> backend (full power needs Claude Code on a Claude model). DevOps runs on a gateway in the runner's safety box (requests
> in the inner and outer box; chats, scans and release prep refused) and is still refused on Bedrock and Vertex. With the
> switch on, DevOps follows it only where the box can carry the backend (docs/USER-GUIDE.md, "Run every agent on one
> backend"). The finding below is kept as the state at design time.

`backendRoleProblem` (`apps/runner/src/adapters/claude-backend.ts:19`) throws `runtime_role_refused` for `ceo` and
DevOps: "the owner's own Claude login and full workstation access, which a backend credential cannot give". The server
has the same rule for hiring, moving and `card.raise_model` (`claudeBackendRoleProblem`, `actions6.ts:217`), and
`resolveTurnModel` (`ceo-turns.ts:83`) refuses backend choices for the CEO. On a workstation with no Claude account the
CEO and DevOps therefore cannot run at all today. The card needs "every agent" and "a working team with no Claude
account at all", so the switch has to cover them (decision D4).

### 2.5 Storage precedents

Workstation settings are event-sourced columns on `workstations`, projected from `Workstation*` events on
`streamId.workstation(id)`: `WorkstationShiftLimitSet` → `shift_limit` (`commands/workstations.ts:397` `setShiftLimit`,
`projections/workstations.ts:39`, route `routes/workstations.ts:77`). A local choice that the person at the machine made
in the installer is sent by the runner and applied as a workstation switch: `devops.install.local` →
`applyLocalInstallChoice` (`commands/devops.ts:680`, actor `{kind:'runner'}`, `changedBy` = the workstation's user;
runner side `runner.ts:5735` `reportInstallChoice`, sent once per value).

### 2.6 Installer

`apps/server/src/installer/templates/common.sh`: `sign_in_to_claude` (`:1384`) / `sign_in_runner_user` (`:1333`). With
a newer runner it calls `runner connect ai --terminal`. Otherwise it shows the menu "1) Claude subscription 2) Anthropic
API key, s) later". `GUILDWISE_AI=api-key` and `GUILDWISE_SKIP_CLAUDE=1` already exist. No terminal (`interactive` false)
means a warning and no question. That is the unattended path and it must stay as it is. Secrets typed in the installer
go to the runner (`runner auth api-key` on stdin), never to the server. The local key page (`direct/office-key.ts`) is
the precedent for a secret sealed with the runner's own key straight into `ProviderStore`.

### 2.7 Web

`apps/web/src/components/workstations/ModelProviders.tsx` already has `BackendsSection` (add, edit or remove a
Bedrock, Vertex or gateway credential, sealed in the browser with `CredentialFields`). `backendsOf(w.runtimes)` gives the
reported backends. Agents are listed in `apps/web/src/pages/Agents.tsx` (`AgentCard`, line 458: `{a.runtime} ·
{a.model}`). The workstation card is in `apps/web/src/pages/Workstations.tsx`.

## 3. Options

### 3.1 Storage of the override

| Option | Verdict |
| --- | --- |
| A. Rewrite `agents.model` for every agent and keep a backup | Rejected: breaks AC3 ("no agent's own model changes in storage") and the "way back" is lossy if an agent is edited meanwhile. |
| B. JSON in an existing workstation column (`ai_plan_choices`, `devops_access`) | Rejected: those have other owners and validation. |
| **C. New nullable column `workstations.model_override jsonb`, projection of a new `WorkstationModelOverrideSet` event** | **Chosen.** Same shape as `shift_limit`. The event log is the audit trail. Null = off. |
| D. A new table `workstation_model_overrides` | Not needed: one row per workstation, no history beyond the events. |

### 3.2 Where the override is applied

| Option | Verdict |
| --- | --- |
| A. On the runner (rewrite the model when a shift starts) | Rejected: the dispatcher would still not claim cards for a no-Claude workstation (2.2), the account scope would be wrong, and the server's recorded model would lie. |
| B. In each of the 10 builders and the dispatcher gates separately | Rejected: easy to miss one, and that one would start a shift on Claude, which is exactly the trial bug. |
| **C. One pure resolver in shared code plus two server entry points: an effective agent row for the gates, and the spec in `agentSpecFor` for the starts** | **Chosen.** One rule, unit-tested once, used everywhere. |

### 3.3 Ranking with the card override (requirement 6)

| Option | Verdict |
| --- | --- |
| A. The card always wins | Rejected: a card raised to `opus` would start Claude's login on a no-Claude workstation (AC7). |
| B. The switch always wins | Rejected: the card says the card wins when it is reachable. |
| **C. The card wins only if its route is reachable on this workstation now; otherwise the switch wins** | **Chosen; it confirms requirement 6.** Reachable is defined in D2. |

## 4. Design

### D1. Data model

Migration `apps/server/migrations/3061_workstation_model_override.sql` (take the next free number when building):

```sql
-- Run every agent of this workstation on one Claude Code backend and model (GWP-462). NULL: off, each agent runs on its
-- own model. Projection of WorkstationModelOverrideSet. Never written to agents.
ALTER TABLE workstations ADD COLUMN IF NOT EXISTS model_override jsonb;
```

Shared (`packages/shared/src/models/backends.ts`, next to `backendModelId`/`splitBackendModel`):

```ts
export const WorkstationModelOverrideSchema = z.object({
  backend: BackendIdSchema,                 // bedrock | vertex | gateway
  model: z.string().trim().min(1).max(200), // the plain model id; no backend prefix
  effort: z.string().min(1).max(20).optional(),
});
export type WorkstationModelOverride = z.infer<typeof WorkstationModelOverrideSchema>;
/** The agent model the override stands for: `gateway:qwen3-coder`. Round-trips with splitBackendModel. */
export const overrideModelId = (o: WorkstationModelOverride) => backendModelId(o.backend, o.model);
export const overrideLabel = (o: WorkstationModelOverride) => `${backendDef(o.backend)?.label ?? o.backend} / ${o.model}`;
```

Event (`packages/shared/src/events/workstation.ts`):

```ts
defineEvent('WorkstationModelOverrideSet', z.object({
  workstationId: Id,
  override: WorkstationModelOverrideSchema.nullable(),     // null = switched off
  changedBy: Id,
  source: z.enum(['settings', 'installer']).optional(),
})),
```

Projection (`projections/workstations.ts`): `UPDATE workstations SET model_override=$2 WHERE id=$1`.

Only a backend id, a model id and an effort are stored. These are never secrets. The credential stays in the runner's
sealed `ProviderStore`.

Why Claude Code backends only: card work needs Claude Code's harness (shell, edit, sandbox). Codex, Gemini and opencode
have role limits (`RUNTIME_GUARANTEES`), and the direct-model runtime is office-only. A gateway covers every
Anthropic-compatible provider (OpenRouter, LiteLLM, a company proxy, llama-server, Ollama, vLLM, LM Studio).

### D2. The resolver (shared, pure)

New `packages/shared/src/models/workstation-override.ts`:

```ts
export interface ModelRoute { runtime: string; model: string; effort?: string }

/**
 * The route a shift or chat of this agent runs on.
 * own:      the agent's own route (or the CEO's configured model, or a chat's default choice)
 * explicit: a card's model override, or a chat's message or thread choice (null: none)
 * ws:       the workstation's override (null: switch off)
 * reachable(route): can this workstation run that route now (D2.1)
 */
export function resolveRoute(own: ModelRoute, explicit: (Partial<ModelRoute> & { model: string }) | null,
  ws: WorkstationModelOverride | null, reachable: (r: ModelRoute) => boolean,
): ModelRoute & { source: 'own' | 'card' | 'workstation' } {
  if (!ws) {                                         // today's rule exactly (withCardModel)
    if (explicit && (!explicit.runtime || explicit.runtime === own.runtime))
      return { ...own, model: explicit.model, effort: explicit.effort ?? own.effort, source: 'card' };
    return { ...own, source: 'own' };
  }
  if (explicit) {
    const r = { runtime: explicit.runtime ?? own.runtime, model: explicit.model, effort: explicit.effort ?? own.effort };
    if (reachable(r)) return { ...r, source: 'card' };
  }
  return { runtime: 'claude-code', model: overrideModelId(ws), ...(ws.effort ? { effort: ws.effort } : {}), source: 'workstation' };
}
```

Notes:

- **Switch off = the exact code path of today.** `withCardModel` becomes a thin wrapper of the `!ws` branch, so its tests
  stay valid.
- With the switch on, the agent's own effort is **not** carried over (Claude effort levels mean nothing to a local model
  and may send thinking parameters it rejects). `ws.effort` is used when set.
- **D2.1 reachable** (server, `apps/server/src/workstations/model-route.ts`): `reachable(r) = accountForAgent(undefined,
  null, { runtime: r.runtime, model: r.model, runtimes: ws.runtimes, org_id }, now) !== null`. That is the same test the
  dispatcher uses to start any shift on the main account. In detail: the runtime is reported available, and for a login
  scope (plain `opus` on Claude Code, Codex, Gemini login) the main login is usable; for a key scope (`gateway:`,
  `bedrock:`, a provider key) the key is reported on this workstation and not capped. **"A backend the workstation can
  reach" therefore includes "Claude itself" when the workstation has a usable Claude login.** A card raised to `opus`
  still runs on Opus on a workstation that has both a Claude login and the switch. On a workstation with no Claude login
  the switch wins. Consequence (documented): a Claude usage limit or an expired login makes a raised card fall back to the
  switch for that shift instead of waiting.
- The override itself is **not** tested for reachability: when the switch is on, its backend is used even if it is
  broken. The shift then fails with the runner's clear "gateway is not set up on this workstation" error. It never falls
  back to Claude.

### D3. Server: two entry points, every call site

`apps/server/src/workstations/model-route.ts` (new):

```ts
export async function workstationRouteContext(db, workstationId): Promise<{ override: WorkstationModelOverride | null; runtimes: unknown }>
/** The agent row as the dispatch gates must see it: runtime/model replaced when the switch is on. Never written back. */
export function effectiveAgentRow<T extends { runtime: string; model: string; effort?: string | null; ws_model_override?: unknown }>(a: T): T
/** spec + explicit + ws → the spec that is sent, with `workstationOverride` set when the switch decided. */
export function routeSpec(spec: AgentRuntimeSpec, explicit, ctx: { override, runtimes, orgId, now }): AgentRuntimeSpec
```

1. **Starts.** `agentSpecFor(ctx, a, opts?: { explicit?: ExplicitRoute | null; own?: ModelRoute })` loads
   `model_override, runtimes` of `a.workstation_id` and returns `routeSpec(...)`. Call-site changes:
   - `brief.ts` `buildShiftStart`: `agentSpecFor(ctx, agent, { explicit: await cardModelOverride(ctx, brief.card.id) })`.
     Delete the outer `withCardModel` call; the `!ws` branch does the same thing.
   - `buildDevopsShiftStart`, `ba-task-brief.ts`, `question-brief.ts`, `docs-prep-tasks.ts`: no change. They get the
     switch through `agentSpecFor`.
   - `ceo/pass.ts:81`: pass `own: { runtime, model: m.model, effort: m.effort }` (the CEO's configured model), so the
     switch replaces the CEO's model and not only the agent row's.
   - `chat/ceo-turns.ts:367`, `sessions/turns.ts:657`, `chat/relay.ts:390`: pass the resolved chat choice as `explicit`
     when its source is `message`/`thread`, and as `own` when it is `default`. Then the chat **does not** overwrite
     `runtime`/`model` afterwards. **Trap:** the session plan (`sessionPlan(..., model, ...)` in `ceo-turns.ts:344`, and
     the matching code in `turns.ts`) must use the **final** route, or a Codex session id is resumed on Claude Code.
     Compute the route first, then plan.
   - `ceo/actions6.ts`: unchanged (role checks only).
2. **Gates.** Every dispatch query that joins `workstations ws` adds `ws.model_override AS ws_model_override`, and the
   gate runs on `effectiveAgentRow(a)`: `dispatcher.ts` `freeAgents` (keep the original row for `claim()`),
   `dispatcher.ts` per-card `accountOf`/`accountScope` (use the effective row, so the shift's `account_key` is the
   gateway's `main`), `dispatcher/devops.ts:184`, `dispatcher/ba-tasks.ts`, `dispatcher/questions.ts`,
   `release/docs-prep-tasks.ts:406`, `cloud/tick.ts:32`, `ceo/state.ts:119`, `ceo/chat-state.ts:74`,
   `chat/relay.ts:1235`. Grep `runtimeUsable(|mainUsable(|accountForAgent(` again when building: every hit gets the
   effective row. A unit test lists these call sites (or a grep test) so a new gate cannot skip it. GWP-461's endpoint
   load cap must also see the final route, so that a switched agent counts against its local endpoint: the dispatcher's
   `identOf` (`dispatcher.ts`, and the `ident` built in `questions.ts`, `ba-tasks.ts`, `docs-prep-tasks.ts`) computes the
   shift's model with `shiftModelFor` (`packages/shared/src/models/local-endpoints.ts`), a second copy of the
   `withCardModel` rule. With the switch on it must use `resolveRoute(...)` (same inputs as the start), so the identity's
   runtime and model are the ones the shift will actually start with. With the switch off `shiftModelFor` stays as it is.
   (The gate sees the override, not a card's raised model. That matches today, where the gate never saw the card's model
   either.)
3. **Command and route.** `commands/workstations.ts` `setModelOverride(ctx, user, id, override | null)`, modelled on
   `setShiftLimit`: the owner of the workstation only (`ws.user_id === user.id`, else 404). It validates with
   `WorkstationModelOverrideSchema`. It also refuses (400) when `ws.mode === 'office'` (no Claude Code there), and refuses
   a backend that the workstation does not report **unless** `allowUnreported: true` (the Settings dialog saves the
   credential and the switch in one go, before the next runner report). It appends `WorkstationModelOverrideSet`, then
   `ctx.services.dispatcher.trigger()`. Route `PUT /api/workstations/:id/model-override` (body `{ override | null }`) in
   `routes/workstations.ts`, with the same auth as `shift-limit`. Turning it on or off **never touches `agents`**.
   Running shifts keep their model; the next shift picks up the change (AC2).
4. **Installer request (runner → server).** New runner message `workstation.override.local`
   (`packages/shared/src/protocol/runner.ts`, next to `DevopsInstallLocalSchema`):
   `{ override: WorkstationModelOverrideSchema, requestId: z.string().max(64) }`. Handler
   `applyLocalModelOverride(ctx, workstationId, msg)` in `commands/workstations.ts`, modelled on `applyLocalInstallChoice`:
   it sets the override with actor `{kind:'runner'}`, `changedBy` = the workstation's user and `source: 'installer'`. It
   applies only when the workstation has **no** override yet. A request id it has already seen is ignored (keep the last
   applied `requestId` in the event payload). Later choices in Settings always win.
5. **Notices.** `syncClaudeAuthNotice` (`handlers.ts:1415`) and `syncClaudeAccountNotices` do not raise the Desk item
   "sign in to Claude" for a workstation whose switch is on (they close it). Otherwise a no-Claude team gets a permanent
   false alarm.
6. **DTOs.** `WorkstationDto` (`packages/shared/src/api/workstations.ts`) gains `modelOverride:
   WorkstationModelOverride | null`. `AgentDto` (`packages/shared/src/api/agents.ts`) gains `workstationOverride?:
   { backend, model, label }`, filled from the agent's workstation in the agents query. The agent's own
   `runtime`/`model` stay as they are.

### D4. Runner

1. `AgentRuntimeSpecSchema` gains an optional field (additive; older runners strip it):
   `workstationOverride: z.object({ backend: BackendIdSchema, model: z.string() }).optional()`. The server sets it only
   when `routeSpec` chose the switch.
2. `claude-code.ts` `backendSession`: skip `backendRoleProblem` when `agent.workstationOverride` is set **and** matches
   `backendOfModel(agent.model)`. Keep the refusal for an agent whose own model (or a card choice) names a backend.
   **This is a deliberate change:** with the switch on, the CEO and the DevOps engineer of that workstation run on the
   chosen backend. Without it a no-Claude team has no CEO and no DevOps (2.4). The DevOps engineer still runs outside the
   agent sandbox with its usual guard; only its model changes. The workstation owner turned this on explicitly, for this
   workstation only. The design, the docs and the switch's help text say so plainly. An older runner without this change
   refuses those two roles with `runtime_role_refused`. That fails closed, and no login is attempted.

   > **Update 2026-12-23 (GWP-443):** DevOps no longer runs outside the sandbox. Its requests run in the runner's safety
   > box, and on a backend model only where the box carries it (see the note in 2.4).

3. **AC7 guard (defence in depth).** In `ClaudeCodeAdapter.start` and the chat start: when the model is **not** a backend
   model and the account to use has no Claude credential at all (`ClaudeAuthMonitor` state `none`, and no
   `apiKey`/`oauthToken` in the config), throw `claude_not_signed_in: this workstation has no Claude sign-in; sign in, or
   turn on "Run every agent on ..." under Workstations` **before** `claude` is spawned. The shift then fails with that
   text instead of Claude's "Not logged in · Please run /login".
4. New CLI `guildwise-runner backend set gateway --base-url <url> [--auth-style bearer|x-api-key] [--token-stdin]
   [--model <id>] [--list-models] [--request-override]` (`apps/runner/src/cli.ts` plus a small `direct/backend-cli.ts`):
   - **Normalise first (revised, see 9.2).** The CLI calls `normalizeGatewayBaseUrl(baseUrl)` itself, before anything
     else. `validateBackendFields` does **not** strip `/v1`, and neither does `ProviderStore.setBackend`. When
     `removedV1` is true it prints `GATEWAY_V1_NOTE` and the URL it will use. The normalised URL is the one that is
     validated, sealed, stored and probed. (The runner also normalises on use in `backendProcessEnv`, so an older
     stored URL still works, but the stored and reported value should be the clean one.)
   - Then it validates with `validateBackendFields('gateway', fields, { endpoints })` (fields `baseUrl`, `authToken`
     (may be empty), `authStyle`), using the normalised URL.
   - It stores like the office key page (`direct/office-key.ts`): seal the JSON of the fields with the runner's own
     public key (`sealProviderKey(publicKey, JSON.stringify(fields), { scope: 'workstation', provider: 'gateway',
     endpoint: <normalised URL>, generation, keyId })`, generation as in office-key), then call the public
     `ProviderStore.set({ provider: 'gateway', keyId, ciphertext, source: 'workstation', generation, models: [model],
     baseUrl: <normalised URL> })`, which routes to the private `setBackend`. A gateway with no token is still sealed (the
     blob holds the URL and auth style), so it is stored and reported like any other. The token is read from stdin only,
     never from argv, never logged, never written in plain text; register it with `registerSecret` as soon as it is read.
   - `--list-models` does `GET <normalised base>/v1/models` (the token is sent if one was given; 5 s timeout; this
     runner's own endpoint rules apply). It prints the ids one per line, or nothing when the endpoint has no list.
   - `--request-override` writes `<data dir>/model-override-request.json` (`{ backend, model, requestId }`, mode 0600,
     no secret). The running runner sends it as `workstation.override.local` once it is connected and reconciled (same
     place as `reportInstallChoice`), then marks it `sentAt`. If the runner is already running, the next report sends it.
5. Usage: a gateway shift already reports `gateway:<model>` with no `costUsd` (`stampBackendUsage`). No change.

### D5. Installer (`apps/server/src/installer/templates/common.sh`)

One new function `choose_ai_provider`, called at the start of `sign_in_to_claude` / `sign_in_runner_user`, after the
`app_install` and `GUILDWISE_SKIP_CLAUDE` early returns:

```
    Which AI should your agents use?
      1) Claude (your Claude subscription or an Anthropic API key)      <- default
      2) Another provider with an API key (an Anthropic-compatible service: OpenRouter, LiteLLM, your company's gateway)
      3) A model server on this computer or your network, no account needed (llama-server, Ollama, vLLM, LM Studio)
    Which one? Type 1, 2 or 3 [1]
```

- **Default and unattended unchanged:** with no keyboard (`interactive` false) and no `GUILDWISE_AI`, the function
  returns "claude" without printing the menu, and the existing flow runs byte for byte as today. Choice 1 continues into
  today's flow (`runner connect ai --terminal` or the old 1/2 menu). `GUILDWISE_AI=api-key` keeps its meaning.
- **2:** ask the base URL (example `https://openrouter.ai/api`), the key (`ask_secret`), the key style (default bearer),
  then the model. For the model, offer the ids from `runner backend set gateway ... --list-models` as a numbered list, or
  ask the user to type one.
- **3:** ask the base URL (default `http://localhost:8080`), an optional token (empty is allowed: GWP-460 runs a
  token-less gateway with a placeholder token), then the model, the same way. Say that `/v1` is not needed; the
  `backend set` command removes it and prints the URL it uses (D4.4).
- Both run `printf '%s' "$token" | runner backend set gateway --base-url ... --token-stdin --model ... --request-override`.
  On success: `step_ok "Agents will run on <host> / <model> (no Claude sign-in needed)"`, and the Claude sign-in is
  skipped. On failure: `step_warn` with the exact command to run later. The install never fails because of this step.
- Unattended non-Claude: `GUILDWISE_AI=gateway GUILDWISE_GATEWAY_URL=... GUILDWISE_GATEWAY_MODEL=...
  [GUILDWISE_GATEWAY_TOKEN=...]` (the token is read from the environment of this run only and piped to stdin; it is never
  written to a file or progress). `validate_flags` checks that URL and model are present when `GUILDWISE_AI=gateway`.
- `runner backend` not supported (older runner, help text check like `connect_supported`): print "Your runner is too old
  for this choice; set it up under Workstations > Model providers after the install" and continue with Claude skipped.
- The `pair_runner` step must run **before** this step (it does: pairing is step 10, sign-in comes later). The
  `found-sign-ins` detection stays as is.
- `doctor --lines` and `summary`: the `sign-in-ai` check must not report "needs you" when a backend is set and an
  override request exists. The runner's doctor check for the AI sign-in counts a configured backend as OK.
- `apps/web/src/lib/installer-guide.ts` and the Add-workstation wizard text: one line saying the installer asks which AI
  to use. `windows.ps1`: forward `GUILDWISE_AI`/`GUILDWISE_GATEWAY_*` into the WSL run where it forwards the other
  `GUILDWISE_*` variables, if it does. Do not add a Windows-native menu in this card.

### D6. Web

1. **`ModelProviders.tsx`** gets a new section above `BackendsSection`: `WorkstationModelSwitch` (owner only, hidden in
   office mode).
   - Off: a switch labelled **"Run every agent on this workstation on one backend and model"**, plus a backend select (the
     reported backends with no `problem`) and a model select (the backend's reported `models`; free text for a gateway with
     none). Save → `PUT /model-override`.
   - On: the text "Every agent on this workstation runs on **Gateway / qwen3-coder**. Each agent's own model is kept and
     comes back when you turn this off." A **Turn off** button. If the backend is not reported, a warning: "not set up on
     this workstation".
   - The help text includes the CEO/DevOps sentence (D4.2) and `GATEWAY_WARNING` for a gateway.
2. **No Claude account callout** (Settings path, requirement 5): on the workstation card, when Claude Code reports no
   usable Claude account (`runtimeUsable` false for login scope / main `auth` none) and no override is set, show the
   callout "No Claude account on this workstation. Use another provider". It opens `NoClaudeSetupDialog`, with the same
   three choices as the installer minus Claude: an API-key provider, or a gateway/local endpoint (Bedrock and Vertex
   offered through the existing `BackendsSection`). It reuses `CredentialFields` for `gateway` (which, since GWP-460,
   already strips `/v1` with a note and accepts an empty token), seals in the browser and saves through the existing
   backend save mutation. Then it calls `PUT /model-override` with `allowUnreported: true`. Same result as the installer.
   No secret goes to the server in clear.
3. **Badges** (AC4): `Workstations.tsx` `WorkstationCard` shows `<Badge tone="amber" data-testid="ws-model-override">
   Workstation override: Gateway / qwen3-coder</Badge>` while it is on. `Agents.tsx` `AgentCard` (line 458) shows the
   agent's own `runtime · model` greyed with the title "own model (not used while the workstation override is on)", and
   the same badge with `data-testid="agent-workstation-override"`. Turning the switch off removes both badges and the
   own model shows normally again (web test).
4. Queries: `api/queries/workstations.ts` adds `useSetModelOverride` and invalidates the workstations and agents queries.

### D7. Docs

- `docs/USER-GUIDE.md`: a section "Run every agent on one backend (workstation override)" covering the switch, the
  ranking rule, what happens to the CEO and DevOps, and that the way back restores the agents' own models. A section
  "Set up a team with no Claude account" covering the installer choice 2/3, the unattended variables, the Settings path,
  and the local-model notes (token optional, no `/v1`; link to GWP-460's note).
- `apps/server/src/assistant/pack/topics/workstations-and-installer.md` and the web copy
  `apps/web/src/help/articles/workstations-and-installer.md`: the same, shorter.
- `docs/RUNNER.md` "Claude Code on Bedrock, Vertex AI or a gateway": the Roles line gets "except DevOps and the CEO,
  unless the workstation override is on (they then run on it too)". Also a section on `guildwise-runner backend set`.

## 5. Acceptance criteria → design

| AC | Where it is met | Proof |
| --- | --- | --- |
| Switch on, B/M: every shift of every agent on that workstation runs on B/M | D2 `resolveRoute`, D3.1 every start through `agentSpecFor`, D3.2 gates, D4.2 CEO/DevOps | unit: buildShiftStart, buildDevopsShiftStart, BA task, question, CEO pass with the switch on → `claude-code` + `gateway:M`; gates: a `sonnet` agent on a workstation with no Claude login and the switch on is claimed |
| Switch off → each agent's own model on the next shift | D2 `!ws` branch = today's code | unit: same builders with `model_override` null → own model; withCardModel tests unchanged |
| No agent's own model changes in storage | D1 separate column; D3.3 never writes `agents` | unit: set on, set off → `agents` rows deep-equal before and after |
| Card and agents show the override | D6.3, D3.6 DTOs | web test: badge on, off |
| Fresh install with a local endpoint, no Claude → Ready, agents complete a shift | D5 + D4.4 + D3.4 + D4.2; Ready (GWP-30) needs no Claude shift (env.ensure is runner code) | installer unit test (choice 3 → `runner backend set ... --request-override`); E2E by the tester |
| Same from Settings | D6.2 | web test; E2E by the tester |
| No Claude account → no shift attempts the Claude login | D2.1 (a Claude route is unreachable without a login, so the switch wins), D3.2, D4.3 guard, GWP-460 no-token placeholder (`GATEWAY_NO_TOKEN`) | unit: card raised to `opus` on a no-Claude workstation with the switch → gateway; runner: plain model + auth `none` → `claude_not_signed_in`, `claude` not spawned |

## 6. Tests (unit, builder)

- `packages/shared`: `resolveRoute` table (off/on × no card/card reachable/card unreachable × CEO own route);
  `overrideModelId` ↔ `splitBackendModel` round-trip, including model ids with `:`, `/`, `@`; schema rejects an empty
  model and an unknown backend.
- `apps/server`: `buildShiftStart` on/off, the ranking both ways (card `opus` with a usable login → opus; without one →
  override; card `gateway:x` with gateway reported → x); DevOps, BA, question, CEO pass and docs-prep each with the switch
  on; `setModelOverride` owner-only, office refused, unreported refused without `allowUnreported`; agents unchanged;
  `applyLocalModelOverride` applies once, ignores a repeat and does not replace an existing override; the Claude sign-in
  notice is closed while the switch is on; the dispatcher claims for a no-Claude workstation with the switch.
- `apps/runner`: `backendRoleProblem` skipped only with a matching `workstationOverride`; the `claude_not_signed_in` guard;
  `backend set gateway` stores sealed, never prints or writes the token, writes the request file, and `--list-models`
  parses `{data:[{id}]}`; **`backend set gateway --base-url http://localhost:8080/v1` stores and reports
  `http://localhost:8080` and prints the /v1 note; with no token it stores and `reportBackends()` lists the gateway**.
- `apps/server/test/installer-*.test.ts` (with `helpers/installer-sh.ts`): no tty → the menu is not shown and the flow
  is unchanged; choice 3 with an empty token calls `backend set` with `--request-override`; `GUILDWISE_AI=gateway` without
  a URL → flag error; the token never appears in progress or report bodies.
- `apps/web`: switch toggle, badge on the card and the agent, turning it off restores the display; the no-Claude callout
  appears only with no login and no override.
- Leave to the tester: the E2E on a clean no-Claude workstation against llama-server or a stub Anthropic-compatible
  server.

## 7. Risks

- **CEO and DevOps on a non-Claude model (D4.2)** is a product change the owner should see at the Design gate. The
  alternative (they stay on Claude) leaves a no-Claude team without a CEO and without DevOps, which contradicts the card.
- **Missed gate.** Any dispatch gate or start path that reads `agents.model` directly brings the trial bug back. Mitigation:
  the two entry points (D3), plus a test that greps the server for `runtimeUsable(|mainUsable(|accountForAgent(` and
  checks that each hit is in the reviewed list.
- **Chat session resume across runtimes** (D3.1 trap).
- **Weak local models**: behaviour quality is not something this card can fix. `GATEWAY_WARNING` is shown with the
  switch. Context size and concurrency for local endpoints are GWP-461's.
- **Overlap**: GWP-460 and GWP-461 have landed; the builder works on top of them. New code goes in new files
  (`workstation-override.ts`, `model-route.ts`, `backend-cli.ts`), and only small call-site edits go in shared hot files.
- Size: well above 200 lines across shared, server, runner, web, installer and docs. The risk tier is already `large`.

## 8. Assumptions about unlanded dependencies (GWP-460)

1. A gateway saved with no token works: the runner sets the placeholder `ANTHROPIC_AUTH_TOKEN` for that backend's shifts
   only, so a no-token local server never triggers Claude's `/login`. **Holds** (9.1).
2. `normalizeGatewayBaseUrl` exists in `packages/shared/src/models/backends.ts` and is applied by `validateBackendFields`
   or `checkBaseUrl` and by the runner on use. **Partly wrong** (9.2): D4.4 now calls `normalizeGatewayBaseUrl` itself.
3. `ProviderStore.setBackend` / `reportBackends` keep their current signatures, and a no-token gateway is still reported
   in `runtimes[claude-code].backends` and in the key reports used by `keyAccountUsable` for scope `gateway`. **Holds**
   (9.3).
4. GWP-460 does not change `backendRoleProblem` or the `AgentRuntimeSpec` shape. **Holds** (9.4).

## 9. Assumption review after GWP-460 landed (2026-12-22, checked at 858eae1b7)

Checked against commit 71945eac9 ("Gateway backend: run without a token and drop a trailing /v1 from the base URL") and
the diff from the design base 6c6aafc4e to HEAD.

1. **Holds.** `apps/runner/src/adapters/claude-backend.ts` `backendProcessEnv`: for a gateway,
   `env.ANTHROPIC_AUTH_TOKEN = token || GATEWAY_NO_TOKEN` (`'no-token'`, a public constant, never sealed or reported)
   unless a token with auth style `x-api-key` is set. A token-less llama-server never hits Claude's `/login`. The
   installer's choice 3 and `backend set` keep the token optional.
2. **Partly wrong; D4.4 and D5 revised.** `normalizeGatewayBaseUrl(raw) → { url, removedV1 }` and `GATEWAY_V1_NOTE` are
   in shared `backends.ts`. It is applied by the server's `checkBaseUrl` (`commands/org-provider-keys.ts`, organization
   keys), by the web `CredentialFields` form, and on use in the runner (`backendProcessEnv`). But
   **`validateBackendFields` does not strip `/v1`** (its doc says it is pure validation, and the helper's doc says
   "validation is validateBackendFields' job"), and `ProviderStore.setBackend` stores the fields as sealed, using the
   helper only to compare a bound endpoint. A URL given to the CLI would be stored and reported with `/v1`. It would
   still work (normalised on use), but the CLI could not print the corrected URL, and the stored value would differ from
   what the web form saves. Change: `backend set gateway` calls `normalizeGatewayBaseUrl` itself before validating,
   sealing and storing, prints `GATEWAY_V1_NOTE` and the URL when `/v1` was removed, and uses the normalised URL for
   `--list-models` and as the sealed endpoint. D4.4 also now names the real store entry point: the public
   `ProviderStore.set(...)` with a blob sealed by `sealProviderKey`, as `office-key.ts` does (`setBackend` is private and
   was so before GWP-460). A unit test for the `/v1` case is added in section 6.
3. **Holds.** `setBackend(p, source, id)` (private) and `reportBackends(): ReportedBackend[]` have the same signatures. A
   gateway credential is always stored as a sealed blob of its fields (URL, auth style, optional token), so a token-less
   gateway has a `ciphertext`, is listed by `reportBackends()` and by `reportKeys()` (which lists `BACKEND_IDS` by slot
   presence, not by token). No change to D2.1 or to the gateway key-scope resolution.
4. **Holds.** `backendRoleProblem` is unchanged, still called in `backendSession` before the credential is looked up
   (`claude-code.ts`), and `packages/shared/src/protocol/agent-runtime.ts` has not changed since the design base. D4.1
   and D4.2 apply as written.

Other landed code the builder should know about (not assumptions, no design change): GWP-461 added
`dispatcher/endpoint-load.ts` (a concurrency cap per local endpoint, keyed by the shift's runtime, model and account
through `shiftModelFor`) and `ProviderStore.localEndpoints()`; the cap must see the switched route too, which D3.2 now
says. The "path-limited edit" change (a87587780, ada281c74) runs
the architect and writer in the runner sandbox for backend models; it does not touch `backendRoleProblem`.
