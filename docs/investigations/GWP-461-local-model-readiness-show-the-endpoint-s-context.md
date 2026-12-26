# Local-model readiness: context size, warning and a per-endpoint shift cap

## The question

A workstation can run agents against a model server on the workstation itself or on the LAN: a **gateway** backend
(Claude Code with `ANTHROPIC_BASE_URL`, for example llama-server's Anthropic Messages endpoint) or an **OpenAI-compatible
endpoint** (Ollama, LM Studio, vLLM, llama-server), which the direct-model runtime (office shifts) and opencode use. Two
problems came out of the devbox trial (2026-12-20):

1. Shift prompts are 40k to 70k tokens. A local server that runs with a small window (Ollama's 4k default, llama-server
   `-c 8192`) cuts or fails every shift, and the owner cannot see that in the form.
2. Several agents on one single-slot llama-server thrash its prompt cache: each new prompt evicts the previous one, so every
   turn re-reads 50k+ tokens.

The card asks for: the endpoint's context window in the form (probed, or entered by hand), a warning below 80,000 tokens,
a dispatcher cap of N concurrent shifts per local endpoint (default 1, editable), and documentation.

## Findings

### What the server knows today

- The runner reports per workstation (`runtimes.report`, `RuntimeInfoSchema` in `packages/shared/src/protocol/runner.ts`):
  the Claude Code `backends` (`ReportedBackend.detail` = the gateway's `URL.host`), the direct-model `providers`
  (`endpointHost`), the `keys` (sources, org ids, named accounts) and the `privateEndpoints` allow-list. The server already
  holds the endpoint host; there is no structured, normalized endpoint identity and no context data.
- The shift's model is `agents.model`, overridden per card by `cards.model_override` (`withCardModel`,
  `apps/server/src/runner-gateway/brief.ts:145`). The shift row records `runtime`, `model` (the agent's at claim time),
  `start_model` (the model actually sent, after the override; `ShiftModelRecorded`) and `account_key`.
- `accountScopeOf(runtime, model)` (`packages/shared/src/accounts/provider-accounts.ts:87`) already maps a shift to the key
  scope it spends: `gateway` for a Claude Code `gateway:<model>`, `openai-compatible` for a direct-model or opencode model of
  that provider. That is exactly the "which endpoint does this shift use" question, minus the URL.
- The dispatcher (`apps/server/src/dispatcher/dispatcher.ts`) counts load per workstation (`shiftLoad`, `full`) and
  checks it before every claim in the preferred, main and overflow passes; the question, BA-task and release-prep passes get
  a `workstationFull` callback. The claim creates the shift row; nothing is sent to the runner for a card that is not
  claimed. So a hold in the dispatcher is a plain "not claimed this pass": the card stays `queued`, nothing fails.
- The board's "why is this card waiting" text is computed at read time in `apps/server/src/queries/workability.ts`
  (`level: 'waiting'`, `reason: 'Waiting: ...'`) from the dispatcher's own eligibility clauses. That is where the
  endpoint-limit reason belongs.
- The workstation shift limit (`WorkstationShiftLimitSet` event, `workstations.shift_limit`, `setShiftLimit` in
  `apps/server/src/commands/workstations.ts:397`) is the pattern to copy for an owner-set, event-sourced number that the
  dispatcher reads, and `setShiftLimit` already calls `ctx.services.dispatcher.trigger()` so a raised limit starts waiting
  cards at once.
- `isPrivateEndpointHost` returns `true` for any name, so it cannot decide "local" (a gateway at `litellm.example.com`
  would be capped). But `guardedFetch`/`resolvedEndpointProblem` (`apps/runner/src/direct/guarded-fetch.ts`) refuses a name
  that resolves to a private address unless the owner listed `host:port` in the private endpoints. So a working local
  endpoint is always one of: a loopback/private IP literal, a loopback name (`localhost`, `*.localhost`), or a listed
  private endpoint. That gives a pure, deterministic rule with no DNS lookup.
- `ModelLister` (`apps/runner/src/direct/models.ts`) is the model for a non-blocking probe: a cache with a TTL, one
  in-flight request per key, a generation counter, a capped body read, a timeout, and "report what is cached, refresh in the
  background, re-report through `onModelsChanged`". The runtime report never waits for an endpoint.

### What the servers report (checked 2026-12-22)

| Server | Request | Field | Notes |
|---|---|---|---|
| llama-server | `GET {origin}/props` | `default_generation_settings.n_ctx`, `total_slots` | The per-slot window, which is what one shift gets. With `--parallel N` the window is split over N slots. |
| llama-server | `GET {origin}/v1/models` | `data[].meta.n_ctx_train` | The model's **training** size, not the running window. Last resort only, labelled as such. |
| Ollama | `GET {origin}/api/ps` | `models[].context_length` | The running context of a loaded model. Empty when no model is loaded: then unknown. |
| LM Studio | `GET {origin}/api/v0/models` | `data[].loaded_context_length` (loaded), else `max_context_length` | |
| vLLM | `GET {base}/models` | `data[].max_model_len` | |

`/props` may need the API key when llama-server runs with `--api-key` (only `/health` is documented as public), so the
probe sends the endpoint's own credential, to the endpoint's own origin only, and never follows a redirect.

## Options compared

**Where "local" is decided.** (a) `isPrivateEndpointHost`: wrong for public names. (b) Resolve DNS on the runner: works
but is not pure, and the server could not re-check it. (c) The pure rule above (IP class, loopback name, or listed
private endpoint), in shared: deterministic, matches what the egress check lets through, testable. **Choose (c).**

**Where the limit and the manual size live.** (a) On the runner (like the private-endpoint list), reported back: needs
a new runner command, apply latency, and the dispatcher still reads it from the report. (b) On the server, event
sourced, like the workstation shift limit: takes effect at once, works while the workstation is offline, no runner
change for saving. **Choose (b).** The probe result stays runner-reported (only the runner can reach the endpoint).

**Where the running count comes from.** (a) A new `shifts.endpoint` column set at claim: robust but touches seven
`INSERT INTO shifts` projections. (b) Derive at pass time from non-ended slot-taking shift rows (`runtime`,
`COALESCE(start_model, model)`, `account_key`, `org_id`) mapped through the workstation's reported endpoints: no schema
change on `shifts`, and the same function serves the dispatcher and the board. **Choose (b).** A shift whose endpoint
changed mid-run (the owner edited the gateway URL) is counted against the new mapping; acceptable.

**How the hold is shown.** (a) An in-memory map in the dispatcher: lost on restart, wrong on a server instance that does
not hold the dispatch lock. (b) A per-pass event: floods the stream. (c) Computed at read time in `workability.ts`, like
every other waiting reason. **Choose (c).**

**Endpoint identity.** Per workstation and normalized `host:port` (default port from the scheme, IPv6 in brackets,
lower case). Not global: two organisations can both have `192.168.1.12`, and `127.0.0.1` on two machines are two
servers. Consequence: one LAN server used by two workstations gets one cap per workstation. Documented; good enough for
2.0.

## Design

### 1. Shared (`packages/shared/src/models/local-endpoints.ts`, new; export from the models index)

```ts
export const MIN_SHIFT_CONTEXT_TOKENS = 80_000;        // the one shared constant
export const DEFAULT_LOCAL_ENDPOINT_SHIFTS = 1;
export const LOCAL_ENDPOINT_SHIFTS_MAX = 16;
export const LOCAL_ENDPOINT_SCOPES = ['gateway', 'openai-compatible'] as const;

/** `http://LocalHost:8080/v1` -> `localhost:8080`; `https://[fd00::5]/x` -> `[fd00:0:0:0:0:0:0:5]:443` (use the
 *  existing hostKey form; export it from private-endpoints.ts). Null for an unparsable URL. */
export function endpointKeyOf(baseUrl: string): string | null;

/** Loopback or private IP literal (classifyIp), a loopback name (isLoopbackHost), or an exact listed private endpoint
 *  (endpointListed). A public IP or an unlisted name is not local. Pure. */
export function isLocalEndpoint(host: string, port: number, privateEndpoints: readonly string[]): boolean;

/** The warning text when tokens is known and below the minimum, else null. */
export function contextWarning(tokens: number | null | undefined): string | null;
// 'Shift prompts are 40k to 70k tokens; this model's window is 32,768 tokens, so shifts will fail or be cut.
//  Give the server or model a window of at least 80,000 tokens.'

export const ReportedEndpointSchema = z.object({
  endpoint: z.string().min(3).max(130),               // endpointKeyOf
  uses: z.array(z.object({
    scope: z.enum(LOCAL_ENDPOINT_SCOPES),
    account: z.string().max(32).optional(),           // a named account; absent = main
    orgId: z.uuid().optional(),                       // an organization's key slot
  })).max(40),
  context: z.object({
    tokens: z.number().int().min(1).max(100_000_000),
    source: z.enum(['llama-server', 'ollama', 'lm-studio', 'vllm', 'model-metadata']),
    slots: z.number().int().min(1).max(1024).optional(),   // llama-server total_slots
  }).optional(),
  /** `pending`: never probed yet; `unknown`: probed, nothing usable (timeout, error, no field). */
  probe: z.enum(['ok', 'unknown', 'pending']),
});

/** The local endpoint a shift would use on that workstation, or null (cloud, or not a local scope). */
export function shiftEndpoint(
  shift: { runtime: string; model: string; accountKey?: string | null; orgId?: string | null; authVia?: 'login' | 'key' },
  endpoints: readonly ReportedEndpoint[],
): ReportedEndpoint | null;
// scope = accountScopeOf(runtime, model, authVia); not gateway/openai-compatible -> null.
// accountKey named -> use.account === key; 'org' -> use.orgId === orgId;
// 'main'/null -> a use with neither account nor orgId, else the use with orgId === orgId (the org key stands in).

/** The card's model choice wins when meant for the agent's runtime (moved here from brief.ts withCardModel, which then
 *  calls it). The dispatcher and the board use the same rule. */
export function shiftModelFor(runtime: string, model: string, override: { model: string; runtime?: string } | null): string;
```

`RuntimeInfoSchema` gets `endpoints: z.array(ReportedEndpointSchema).max(20).optional()` (direct-model runtime only, next to
`privateEndpoints`). Only **local** endpoints are reported: a cloud gateway is never listed, never probed.

API types (in `packages/shared/src/api/workstations.ts` or next to `PrivateEndpointsSetSchema`):

```ts
export const LocalEndpointSettingSchema = z.object({
  endpoint: z.string().min(3).max(130),
  maxShifts: z.number().int().min(1).max(LOCAL_ENDPOINT_SHIFTS_MAX),
  contextTokens: z.number().int().min(1024).max(100_000_000).nullable(),  // the owner's manual size
});
// WorkstationDto gains localEndpointSettings: LocalEndpointSetting[] (default []).
```

Event (`packages/shared/src/events/workstation.ts`): `WorkstationEndpointSettingsSet { workstationId, endpoint,
maxShifts, contextTokens: number | null, changedBy }`.

### 2. Runner

- **`apps/runner/src/direct/context-probe.ts`** (new), class `ContextProbe`, built like `ModelLister`: cache per
  endpoint key (TTL 10 minutes), one in-flight probe per key, generation counter, `invalidate()`, `peek(key)`,
  `refresh(target)`. Each request: `AbortSignal.timeout(3000)`, `redirect: 'error'`, body read capped at 256 KB (reuse
  `readCapped`; export it from `models.ts`), the whole probe under 10 s. Order: `/props`, `/api/ps`, `/api/v0/models`,
  then `{base}/models` (or `{origin}/v1/models` for a gateway base without `/v1`); stop at the first usable number. Keep
  the parsing in a pure `parseContextAnswer(kind, json)` so it is unit-tested without HTTP. When several models are
  loaded, take the smallest window. Every failure becomes `probe: 'unknown'`, never an exception, and the problem text is
  never logged with the credential (use `redact`).
- The HTTP goes through `guardedFetch` with the store's private endpoints (same rules as the model list), and carries
  the endpoint's own credential: gateway `authToken` as Bearer or `x-api-key` per `authStyle`; OpenAI-compatible
  `apiKey` as Bearer.
- **`ProviderStore.localEndpoints()`** (`apps/runner/src/direct/store.ts`): every slot (own main, named accounts, each
  org slot) of `gateway` and `openai-compatible` with a `baseUrl`, grouped by `endpointKeyOf`, kept only when
  `isLocalEndpoint(host, port, this.endpoints())`. Returns internal targets (origin, base, headers) plus the `uses` list.
- **`DirectModelAdapter.capabilities()`** (`apps/runner/src/adapters/direct-model.ts:165`): for each local endpoint,
  `peek` the probe and refresh in the background when stale, calling `onModelsChanged` when the answer changed (same as
  the lister); return `endpoints` with `probe: 'pending'` until the first answer. `runtimeInfos()`
  (`apps/runner/src/runner.ts:2832`) copies `c.endpoints`. Invalidate the probe wherever the lister is invalidated
  (key set or cleared, private endpoints set).
- The runner does **not** enforce the cap and does not reject shifts for it.

### 3. Server

- **Migration** `apps/server/migrations/<next>_workstation_endpoint_settings.sql`:
  `workstation_endpoint_settings(workstation_id uuid REFERENCES workstations(id) ON DELETE CASCADE, endpoint text,
  max_shifts int NOT NULL CHECK (max_shifts BETWEEN 1 AND 16), context_tokens int NULL, updated_at timestamptz NOT NULL,
  updated_by uuid NULL, PRIMARY KEY (workstation_id, endpoint))`.
- **Projection** (`apps/server/src/projections/workstations.ts`): upsert on `WorkstationEndpointSettingsSet`.
- **Command** `setLocalEndpointSettings(ctx, user, workstationId, body)` (`apps/server/src/commands/provider-keys.ts`
  or `workstations.ts`): owner only (`ownWorkstation`, as `setPrivateEndpoints`); the endpoint must be one the
  workstation's runner reported (`422 unknown_endpoint` otherwise); append the event; then
  `ctx.services.dispatcher.trigger()` (a raised limit starts waiting cards at once).
- **Route** `PUT /api/workstations/:id/local-endpoints` (`apps/server/src/routes/providers.ts`), body
  `LocalEndpointSettingSchema`. No step-up needed (no secret; same level as private endpoints).
- **DTO**: `workstationDtos` (`apps/server/src/queries/misc.ts:719`) adds `localEndpointSettings`.
- **Dispatcher gate** `apps/server/src/dispatcher/endpoint-load.ts` (new):

  ```ts
  export class EndpointLoad {
    static async load(db: Queryable): Promise<EndpointLoad>;
    // reads: connected workstations' runtimes -> endpoints; workstation_endpoint_settings; non-ended shifts with
    // takesSlotSql() (runtime, COALESCE(start_model, model), account_key, org_id, workstation_id, card ref, agent name)
    // mapped with shiftEndpoint() into counts per `${ws}|${endpoint}`.
    endpointOf(wsId: string, s: ShiftIdentity): { key: string; limit: number } | null;
    held(wsId: string, s: ShiftIdentity): boolean;    // local endpoint and running >= limit
    add(wsId: string, s: ShiftIdentity): void;        // after a successful claim / dispatch
    holders(wsId: string, endpoint: string): Array<{ ref?: string; agent: string }>;
  }
  ```

  In `pass()`: build it next to `shiftLoad()`. In the preferred loop, `firstPickOf`, the main loop and `overflowPass`:
  before `claim()`, compute the effective model (`shiftModelFor(row.runtime, row.model, c.model_override)`; add
  `c.model_override` to `CANDIDATES_SQL` in `candidates.ts:194`, and read it for the preferred card), and `continue` when
  `held(...)` with that model and `acct.key`; after a claim, `add(...)`. Pass the gate to `questionPass`, `baTaskPass`
  and `releasePrepTaskPass` (an optional parameter next to `workstationFull`, default "never held"), checked right
  after `workstationFull` with the agent's model and the resolved account, and `add()` after each dispatch. `devopsPass`
  needs nothing (DevOps never runs on a backend, `backendRoleProblem`). Cloud shifts: `shiftEndpoint` returns null, so
  only the workstation capacity applies.
- **Board reason** (`apps/server/src/queries/workability.ts`): select `a.runtime, a.model, ws.runtimes` in `AGENTS_SQL`,
  load an `EndpointLoad` once per call, and add a step between 6 (online) and 7 (busy): among online agents that are not
  busy, when every one is `held` for this card (account `main`; a named account is not resolved here), return at once
  (no 10-minute delay):
  `Waiting: the local model endpoint 127.0.0.1:8080 on <workstation> runs 1 shift at a time (its limit), and GWP-12
  (Ada) is using it. Raise the limit under Workstations, Model providers, Local model endpoints.`
  The card stays `queued`; nothing is marked failed.

### 4. Web (`apps/web/src/components/workstations/LocalEndpoints.tsx`, new; rendered in `ModelProviders` after
`PrivateEndpoints`)

- `endpointsOf(w.runtimes)` (direct-model runtime `endpoints`); nothing rendered when empty or not reported.
- Per endpoint (`data-testid="local-endpoint-<i>"`): the `host:port`, what uses it (Gateway / OpenAI-compatible endpoint),
  and **Context window**: `131,072 tokens (reported by llama-server)`, with `per slot, N slots` when `slots > 1`;
  `model-metadata` reads "(the model's training size; the server may run with less)". `probe: 'pending'` reads
  "checking...". When unknown: "unknown" and a number field **Context window (tokens)** (`local-endpoint-context`) for the
  manual value; a saved manual value shows "(entered by hand)". Reported wins over manual.
- **Warning** (`local-endpoint-context-warning`, `Callout tone="warning"`) from `contextWarning(effective)`: shown when
  the effective size (reported, else manual) is below `MIN_SHIFT_CONTEXT_TOKENS`, none at or above, none when unknown.
- **Shifts at once on this endpoint** number field 1 to 16 (`local-endpoint-limit`), default 1, with the hint "More than
  1 only when the server has as many parallel slots (llama-server `--parallel`); otherwise the shifts evict each other's
  cache."
- **Save** (`local-endpoint-save`) for the owner (`canEdit`), via `useSetLocalEndpointSettings(w.id)` in
  `apps/web/src/api/queries/providers.ts` (PUT, then `refreshSoon`). Saving never waits for a probe.

### 5. Docs

- `docs/USER-GUIDE.md` 4.25: a paragraph **Local model endpoints**: the 80,000-token minimum and why, where the size
  comes from (llama-server, Ollama, LM Studio, vLLM; else enter it), the warning, the per-endpoint limit (default 1, per
  workstation, cloud backends never capped, chats not counted), and the board's waiting reason.
- `apps/web/src/help/articles/workstations-and-installer.md`: a short section after **Shifts at once**
  (`## Local model endpoints {#local-endpoints}`).
- `docs/RUNNER.md` (gateway section) one line on the probe if the file covers backends.

## Risks and traps

- **GWP-460** (same group, built first) edits `backends.ts` and `private-endpoints.ts` (keyless gateway, base URL ending
  in `/v1`). Merge on top of it; derive the probe URLs from the URL origin, so a `/v1` base works either way.
- **GWP-462** (investigate, queued) plans a workstation-wide model switch. Its build must go through `shiftModelFor` so
  the cap sees the switched model. No order needed now; noted for its design.
- The count is per workstation: one LAN server shared by two workstations is capped per workstation. Documented.
- Chats are not dispatched and not counted; a chat can still share the endpoint with a shift.
- An older runner reports no `endpoints`: no cap and no size until it is updated (the form shows nothing for it).
- Privacy: endpoint addresses and probe data go only to the organisation's server, which already holds the host.
  Never put them in telemetry, platform reports, logs with credentials, or shift prompts. Only local endpoints are probed.
- The probe sends a credential: same origin only, `redirect: 'error'`, through `guardedFetch`.
- The dispatcher must check the card's model override, or a card raised to a gateway model slips past the cap.

## Acceptance criteria mapped

| Criterion | Where |
|---|---|
| Reported size shown; else "unknown" with a manual field | Runner probe + `endpoints` report; `LocalEndpoints.tsx`; manual value in `workstation_endpoint_settings` |
| Warning below 80,000, none at or above | `MIN_SHIFT_CONTEXT_TOKENS`, `contextWarning`; web test |
| Limit 1: two shifts on one local endpoint never overlap; second starts when the first ends | `EndpointLoad.held` before every claim/dispatch; `ShiftEnded` already triggers a pass |
| Limit 2: two run at once | `max_shifts` from the setting; dispatcher unit test |
| Cloud backends not capped; workstation capacity still applies | `isLocalEndpoint` + only local endpoints reported; `shiftEndpoint` null; `full()` unchanged |
| Held shift shows as waiting with the endpoint-limit reason | `workability.ts` endpoint step; card stays `queued` |

## Tests

- Shared: `isLocalEndpoint` (loopback IP and name, private IP, listed name, unlisted name, public IP, IPv6),
  `endpointKeyOf` normalization, `contextWarning` at 79,999 / 80,000, `shiftEndpoint` (gateway, openai-compatible via
  direct-model and opencode, Claude subscription model -> null, named account, org slot).
- Runner: `parseContextAnswer` for each server's JSON; the probe returns unknown on timeout, HTTP error, bad JSON and an
  oversized body; the store groups two scopes on one `host:port`; a public gateway is not reported.
- Server: dispatcher with two ready cards whose agents use the same local endpoint, limit 1 -> one claim; limit 2 -> two;
  a gateway on a public host -> both (subject to workstation capacity); a card model override onto the gateway is held;
  workability returns the endpoint reason; the route refuses a non-owner and an unknown endpoint.
- Web: warning below 80,000 and not at or above; the manual size and the limit fields save.
- Left for the tester / manual: a workstation with llama-server shows its `n_ctx`, and two agents queued on it run one
  after the other.
