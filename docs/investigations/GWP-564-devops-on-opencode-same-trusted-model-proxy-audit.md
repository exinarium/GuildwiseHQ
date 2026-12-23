# GWP-564: DevOps on opencode, the same trusted model-proxy plan and audit as Claude Code

Part 4 of GWP-545. Design for the build. Read with GWP-519 (R6, A6) and GWP-443 (section 2.1, 4.4).

## 1. The question

Claude Code DevOps boxes reach their model only through the runner's model proxy (`modelProxyPlan` in
`apps/runner/src/box/launch.ts`). The proxy gives the box a per-session bearer, forwards only the model paths, rebuilds
every request through a checked filter, and feeds a `ModelLedger` outside the box. The ledger writes one DevOps audit
entry for each shell call the model asks for. opencode DevOps boxes do none of this. How do we give every opencode DevOps
box (inner and outer) the same plan and audit, without forking the proxy, without a new credential in the box, and
without changing the audit format?

## 2. Findings (code as of `081e77a82`)

### 2.1 What Claude Code's box gets (the reference)

- `ClaudeCodeAdapter.startBoxedSession` (claude-code.ts ~1825-2220): `boxCredential()` picks a `ModelCredential`
  (`api_key`, `oauth_token`, `login`, `gateway`, `bedrock`). Then `modelRoute(serverTools, auditOf(input))` builds a
  `ModelLedger` with the audit sink, and `modelProxyPlan(cred, upstream, {serverTools, observe: ledger.observer()})`
  builds the route. The launch gets `routes: [plan.route]` and `cliHosts: []`.
- The route (`EgressRoute`) has `bearer` (per session, checked with `timingSafeEqual`, never sent upstream),
  `allowPaths` (`/v1/messages`, `/v1/messages/count_tokens`, or the gateway/Bedrock equivalents), `requestFilter`
  (`anthropicRequestFilter`: an allowlist of keys, blocks, tools, betas and headers; no MCP, web fetch, code execution,
  files or URL sources), `observe` (the ledger) and the real credential in `headers`, `dynamicHeaders` or `signRequest`.
- `auditOf(input)`: with `input.boxAudit`, the ledger records `DevopsAuditEntry {at, sessionRef: shiftId, kind:
  'shift', shiftKind: 'devops'|'release_prep', decision: 'allowed', rule: 'proxy:requested <tool id>' | 'proxy:result-seen
  <tool id>', command}`. The supervisor (`supervisor.ts` ~3272) passes `boxAudit` to **every** adapter for a boxed DevOps
  shift (`boxed && msg.devops`). `Supervisor.boxAudit` (~7635) records it through `recordDevopsAudit` into
  `logs/devops-audit.jsonl` and sends `devops.audit` to the server. Chat turns get the plan without an audit sink.
- `harness-session.ts launchInHarnessSandbox`: for `sandbox.devopsBox` the proxy refuses every CONNECT or plain request
  to a model API host (`isModelApiHost`) and to the box's own route upstreams (`devopsBoxRefuseHost`, GWP-519). This
  guard is runtime-blind. It already holds for opencode.

### 2.2 What opencode's box does today

- `OpencodeAdapter.startBoxed` (opencode.ts ~804-1075) ignores `input.boxAudit`.
- Its routes come from `opencodeRoute(p)` for **every** provider held here (`all`), not only the agent model's
  provider. Each route has the real key in `headers` and **no** `bearer`, `allowPaths`, `requestFilter` or `observe`.
  The box config gets `apiKey: DUMMY_KEY` and `baseURL: http://127.0.0.1:3128/<prefix>`.
- So any process in the box can call any path of every held provider with the real key added. Examples:
  `POST /openai/v1/responses` with `tools: [{type: 'mcp', server_url: 'https://anywhere'}]` makes OpenAI call out for
  the box. `/openai/v1/files`, `/anthropic/v1/messages/batches`, Gemini `urlContext` and `fileData.fileUri` work the
  same way. That is a way around the box's egress, and no model call is audited. GWP-519 R6 recorded the missing audit.
  The missing path and body checks are the same gap.

### 2.3 Why the Claude Code plan cannot be dropped in as it is

1. **Providers, not backends.** opencode's models come from the direct-model store (`OPENCODE_PROVIDERS`:
   `anthropic`, `openai`, `google`, `openai-compatible`). The Claude Code backends (Claude login/OAuth, gateway,
   Bedrock) live in another store (`getBackend`) and opencode never uses them. Only `anthropic` speaks the Anthropic
   Messages API that `anthropicRequestFilter` and `ModelLedger` understand. Wire formats, as AI SDK in opencode 1.19.4
   sends them:
   - `anthropic` → `POST /v1/messages` (SSE), the Anthropic format.
   - `openai` → `POST /v1/responses` (opencode loads `sdk.responses(model)`; confirm in the spike, 7.1), the Responses
     SSE format (`response.output_item.done` with `item.type: 'function_call'`).
   - `openai-compatible` → `POST <base path>/chat/completions` (SSE, `choices[].delta.tool_calls[]`). The opt-in
     real-binary test already checks this path (`opencode-real.test.ts` line ~284).
   - `google` → `POST /v1beta/models/<model>:streamGenerateContent?alt=sse` (and `:generateContent` for a non-streamed
     call), the Gemini format (`candidates[].content.parts[].functionCall`).
2. **The shell tool name.** `ModelLedger` records only `tool_use` blocks named `Bash`. opencode's shell tool is `bash`
   with input `{command, description, timeout?, workdir?}` (see `opencode-stream-parser.ts summarize`).
3. **Bearer header.** The proxy accepts the bearer in `x-api-key` or `authorization: Bearer`. The Google SDK sends its
   key as `x-goog-api-key`.
4. **Query string.** A filtered route allows only `?beta=true` (egress-proxy.ts:350). Gemini streaming needs
   `?alt=sse`.
5. **Observe needs a filter.** `observe` runs only on filtered routes (egress-proxy.ts:443, 620). So without a request
   filter there is no audit.

## 3. The mapping (answers the planner's open question, and AC1)

| Claude Code DevOps box | opencode DevOps box | `ModelCredential` | Plan |
|---|---|---|---|
| API key (`api_key`) | `anthropic` provider key | `{kind: 'api_key', apiKey}`, the same kind | **identical**: `modelProxyPlan(cred, upstream, opts)`, same prefix `/anthropic`, paths, filter, bearer format, headers |
| Claude login / OAuth (`login`, `oauth_token`) | none: opencode never gets the Claude login or an OAuth token | not mapped | n/a (stated in the docs) |
| gateway (`gateway`, owner-chosen endpoint, local allowed for a workstation's, `orgSourced` for an org's) | `openai-compatible` endpoint (a local model, Ollama) | new `{kind: 'provider', provider: 'openai-compatible', ...}` | same rules as `gatewayProxyPlan`: base path kept, private upstream for a workstation's, `orgSourced` for an org's, http/https only or throw |
| Bedrock (`bedrock`) | none: no opencode Bedrock provider today | not mapped | n/a. A future opencode Bedrock provider maps onto the existing `bedrock` kind |
| none | `openai`, `google` | new `{kind: 'provider', provider: 'openai' / 'google', ...}` | same shape: bearer, exact model paths, function-only filter, ledger |

AC1 says "for the same backend (direct login, gateway, Bedrock)". Read literally, opencode has none of those backends.
The design reads it per wire kind, as the table above shows. The Anthropic key gets exactly Claude Code's plan. The
endpoint the owner chose gets the gateway's rules. No plan exists for login or Bedrock, because opencode cannot use
them. I put this reading on the card thread. If the owner meant "let opencode DevOps run on Claude Code's gateway or
Bedrock credentials", that is a new feature (pickers, hire rules, a new provider loader). It is a backlog item, not this
card.

## 4. Options compared

| | A. Anthropic only | B. Shared plan with provider dialects (recommended) | C. Path and bearer only, no filter |
|---|---|---|---|
| What | `anthropic` gets `modelProxyPlan`. DevOps on `openai`, `google` and `openai-compatible` is refused | one `modelProxyPlan` dispatch with a `provider` kind. Filter and ledger get an OpenAI-Responses, OpenAI-chat and Gemini dialect beside Anthropic and Bedrock | bearer and `allowPaths` on today's routes, plus a pass-through filter for observe |
| Audit for every opencode DevOps box | only Anthropic | yes | yes |
| Closes the server-tool way around the egress (MCP, URL fetch, code execution) | Anthropic only | yes | **no** |
| Regression | DevOps on a local model (`openai-compatible`), which GWP-443 and GWP-519 shipped, is refused | none | none |
| Forks the proxy? | no | no: same `EgressRoute`, same `modelProxyPlan` entry, same ledger class, the filter module grows a dialect (as Bedrock did in GWP-521) | no |
| Size | small | large (~600-800 lines with tests) | medium |

C leaves the bypass open and is not "the same trusted plan". A takes away a feature that works today; the owner would
have to agree to that. **Recommendation: B.**

The cut line, only if the build runs out of room: a provider whose dialect is not built gets a `boxMissing` refusal
with its reason. AC4 still holds and nothing runs unaudited. That refusal still takes DevOps away on that provider, so
it needs the owner's yes and a backlog item. Build order: Anthropic, then `openai-compatible`, then `openai`, then
`google`.

## 5. Design (option B)

### 5.1 `apps/runner/src/box/launch.ts`

Add one credential kind and one plan builder. Existing kinds and builders stay byte-for-byte unchanged.

```ts
/** GWP-564: a key or endpoint of the direct-model store that opencode uses (never put into a box). */
| {
    kind: 'provider';
    provider: 'openai' | 'google' | 'openai-compatible';
    /** absent: a keyless endpoint (a local model) */
    apiKey?: string;
    /** the vendor API (`https://api.openai.com`, `https://generativelanguage.googleapis.com`) or the owner's endpoint */
    baseUrl: string;
    /** the plain model id (after `provider/`): limits Gemini's paths */
    model: string;
    source: 'org' | 'workstation';
  }

export const PROVIDER_MODEL_ROUTES = { openai: '/openai', google: '/google', 'openai-compatible': '/compat' } as const;
```

`modelProxyPlan` gets one more dispatch line: `if (cred.kind === 'provider') return providerProxyPlan(cred, nonce, o);`.

`providerProxyPlan` (mirrors `gatewayProxyPlan`; throws a plain reason on a bad URL, as the gateway does):

| provider | prefix | upstream | `allowPaths` | key header (route `headers`) | filter dialect | private / org |
|---|---|---|---|---|---|---|
| openai | `/openai` | `https://api.openai.com` (or `baseUrl`) | `/v1/responses` | `authorization: Bearer <key>` | `openai-responses` | public; nothing set |
| google | `/google` | `https://generativelanguage.googleapis.com` | `/v1beta/models/<model>:streamGenerateContent`, `/v1beta/models/<model>:generateContent` | `x-goog-api-key: <key>` | `gemini`, `allowQuery: ['?alt=sse', '']` | public |
| openai-compatible | `/compat` | `baseUrl` without trailing `/` | `<base path>/chat/completions` | `authorization: Bearer <key>` or none (keyless) | `openai-chat` | `allowPrivateUpstream` for a workstation's, `orgSourced` for an org's (today's `opencodeRoute` rule) |

- Bearer: `sk-box-<provider>-<nonce>`. `env: {}`: opencode takes the bearer as the provider `apiKey` in its inline config
  (5.4), which is the same exposure as Claude Code's `ANTHROPIC_API_KEY=<bearer>`. No real credential goes into the box.
- `observe: o.observe` and `capture` are passed through as in the other builders.
- The Gemini model id goes into the path with `encodeURIComponent`, as the Bedrock builder does. Refuse ids that contain
  `/`, `?`, `#` or `..` with a thrown reason.

### 5.2 `apps/runner/src/box/model-filter.ts`: dialect filters (no second module)

Add `providerRequestFilter({dialect: 'openai-responses' | 'openai-chat' | 'gemini', capture?, testLists?})`. It has
the same contract, the same `Refuse`, the same `ModelCaptureEvent` and the same rule that everything is an allowlist,
with a `NEVER` list checked first. It goes in the same file, next to `anthropicRequestFilter`. The rules:

- **Headers** (built from scratch like `filterHeaders`): `content-type: application/json`, plus `accept` and
  `user-agent` if printable. Everything else is dropped. The route adds the key.
- **Tools**: function tools only. `openai-responses`: `{type: 'function', name, description?, parameters, strict?}`.
  `openai-chat`: `{type: 'function', function: {name, description?, parameters, strict?}}`. `gemini`:
  `tools[]` entries with only `functionDeclarations[] {name, description?, parameters?, parametersJsonSchema?}`.
  `NEVER`: any other tool type (`mcp`, `web_search*`, `file_search`, `code_interpreter`, `image_generation`,
  `computer_use*`, `local_shell`), and Gemini `googleSearch`, `googleSearchRetrieval`, `urlContext`, `codeExecution`
  and `retrieval`.
- **Inputs that make the vendor fetch**: refused. Image or file parts must be inline `data:` URLs (Responses
  `input_image.image_url`, chat `image_url.url`) or Gemini `inlineData`. Refused: `file_id`, `file_url`, an http(s)
  image URL, Gemini `fileData`, `cachedContent`.
- **Top-level keys**: an allowlist per dialect, taken from what opencode 1.19.4 really sends (capture hook plus the
  real binary, 7.1). Starting lists:
  - `openai-responses`: `model, input, instructions, max_output_tokens, temperature, top_p, tools, tool_choice,
    parallel_tool_calls, stream, store, include, reasoning, text, prompt_cache_key, service_tier, user,
    safety_identifier, truncation, metadata`. `NEVER`: `background, conversation, previous_response_id, prompt`.
  - `openai-chat`: `model, messages, max_tokens, max_completion_tokens, temperature, top_p, frequency_penalty,
    presence_penalty, seed, stop, stream, stream_options, tools, tool_choice, parallel_tool_calls, response_format,
    reasoning_effort, user`.
  - `gemini`: `contents, systemInstruction, generationConfig, tools, toolConfig, safetySettings`. `NEVER`:
    `cachedContent`.
- Message and part shapes: check the `type` or `role` and the field names of each part type, as `checkBlock` does.
  Keep the lists literal constants (B6) and add a `listsAgainstNever` check for them.

The goal is the same as B1, B4 and S10: the route must not carry anything that a box with only the bearer may not do.

### 5.3 `apps/runner/src/box/model-ledger.ts`: dialect and shell tool names

```ts
export interface LedgerOptions {
  ...existing
  /** GWP-564: the wire format of the route (default 'anthropic', Claude Code's and Bedrock's). */
  dialect?: 'anthropic' | 'openai-responses' | 'openai-chat' | 'gemini';
  /** GWP-564: the tool names that are the shell (default ['Bash']; opencode: ['bash']). */
  shellTools?: readonly string[];
}
```

- `record()` and `bash()` stay as they are, so the entry has the same fields and the same rule strings.
- `eventHandler()` and `onJsonBody()` / `onRequest()` choose by dialect. The `anthropic` code path is unchanged, apart
  from `b.name === 'Bash'` becoming `shellTools.includes(b.name)`. Default `['Bash']` keeps Claude Code's behaviour.
- `openai-responses`: SSE event `response.output_item.done` with `item.type === 'function_call'`. Record
  `bash(item.call_id ?? item.id, item.arguments /* JSON string */)`. Non-streamed JSON: `output[]` items of the same
  shape. Request side: `input[]` items `{type: 'function_call_output', call_id}` give `result-seen`. Usage:
  `response.completed.response.usage {input_tokens, output_tokens, input_tokens_details.cached_tokens}` (optional; see
  5.6).
- `openai-chat`: build up `choices[0].delta.tool_calls[]` by `index` (`id`, `function.name`, `function.arguments`
  pieces, capped at `TOOL_INPUT_CAP` as `[too long]`). Record each call when its choice has a `finish_reason`, or at
  `end()`. Ignore `data: [DONE]` (bad JSON is already ignored). JSON: `choices[].message.tool_calls`. Request side:
  `messages[]` with `role: 'tool', tool_call_id` give `result-seen`.
- `gemini`: each SSE event's `candidates[].content.parts[].functionCall {name, args, id?}`. Record
  `bash(id ?? 'gemini-<n>', args)`. `result-seen` only where the request's `functionResponse.id` matches a recorded id.
  Say in a comment that Gemini without ids gets no `result-seen`. Claude Code's ledger already treats that entry as the
  box's own claim.
- The status rules (401 means auth failed, 429 means the limit is reached, with the reset taken from the headers)
  work for every dialect: no change.

### 5.4 `apps/runner/src/adapters/opencode.ts`: `startBoxed` and `boxMissing`

New pure helpers (exported, unit tested):

```ts
/** GWP-564: the credential the box's model proxy carries for the agent's provider, or the reason it cannot. */
export function opencodeModelCredential(p: ProviderConfig, model: string, upstream?: string):
  { cred: ModelCredential; upstream?: string; dialect: LedgerDialect } | { problem: string }
// anthropic: p.apiKey ? { cred: {kind:'api_key', apiKey}, upstream, dialect:'anthropic' } : problem 'has no key'
// openai/google: key required; baseUrl = upstream ?? vendor URL
// openai-compatible: baseUrl required (else problem), key optional
// anything else: problem '<id> cannot be carried by the runner's audited model route'

/** GWP-564: the inline `provider` section of a DevOps box: one provider, its baseURL the plan's route, its key the bearer. */
export function opencodeBoxProviderConfig(p: ProviderConfig, plan: ModelProxyPlan): Record<string, unknown>
// base = `http://127.0.0.1:${BRIDGE_PORT}${plan.route.prefix}`; suffix '/v1' (anthropic, openai), '/v1beta' (google), '' (compat)
// options.apiKey = plan.bearer (never DUMMY_KEY, never the key)
```

`startBoxed` changes (both levels, shifts and chats):

1. Pick only the provider of `input.agent.model` (`used`). Set `enabled_providers: [used.id]`, `provider:
   opencodeBoxProviderConfig(used, plan)`, and `small_model: input.agent.model`. With `small_model` set, title
   generation goes to the same allowed path. This matters for Gemini, whose path names the model. Drop `all` from the
   box.
2. Build the ledger and the plan the same way Claude Code does:
   ```ts
   const m = opencodeModelCredential(used, modelId, this.host.routeUpstream?.(used.id));
   if ('problem' in m) throw refusal(m.problem);
   const audit = chat ? undefined : auditOf(input as ShiftStartInput); // same shape as ClaudeCodeAdapter.auditOf
   if (!chat && !audit) throw refusal('the runner did not attach the model-call audit to this box');
   const ledger = new ModelLedger({ ...(audit ?? {}), dialect: m.dialect, shellTools: ['bash'] });
   let plan: ModelProxyPlan;
   try { plan = modelProxyPlan(m.cred, m.upstream ?? MODEL_UPSTREAM, { serverTools: 'none', observe: ledger.observer() }); }
   catch (e) { throw refusal(e instanceof Error ? e.message : 'the model route could not be built'); }
   ```
   `refusal(why)` = `new Error(\`runtime_role_refused: ${devopsGuaranteeProblem(['approval'], \`the runner could not
   set up the audited model route for ${used.id} (${why}), and DevOps never runs without it\`)}\`)`.
   Move `auditOf` out of `ClaudeCodeAdapter` into a small shared function (for example `box/model-audit.ts`
   `boxAuditOf(input)`), so both adapters use one function. Claude Code's call keeps its output exactly.
   Use `serverTools: 'none'` at both levels: opencode never sends Anthropic's server web search (its `websearch` is
   denied).
3. The test hook `routeUpstream` goes into the credential (`upstream` or `baseUrl`) **before** the plan is built. Never
   patch the built route as today's code does: `allowPaths` depend on the upstream's base path.
4. Launch: `routes: [plan.route]`, `cliHosts: []` (unchanged), and `devopsBoxPrivateEndpoints([plan.route], ...)`.
5. Session: `authFailure: () => ledger.authFailed || parser.authFailure`, and `usageLimit` prefers
   `ledger.usageLimit()`, then the parser's. Usage stays from the parser (5.6).
6. `boxMissing(agent)`: after the probe, use the same `opencodeModelCredential` and a dry `modelProxyPlan(...)` in
   try/catch, without an observer. Return `${id} cannot be carried by the runner's audited model route for DevOps:
   ${why}`. The runner then raises the "DevOps cannot work on this computer yet" Desk step (`devops-route.ts:125`, since
   `boxBroken` is true) and never holds or starts the request. Keep the current "not set up ... never holds a key"
   text for a provider with no key or endpoint.

`opencodeRoute` and `opencodeProviderConfig` stay for non-DevOps sessions and `listModels`. They are not changed.

### 5.5 `apps/runner/src/sandbox/egress-proxy.ts` (two small, additive route fields)

- Bearer presenters: also read `x-goog-api-key` (after `x-api-key` and `authorization`). Claude Code routes are not
  affected: the header is already dropped before the request goes upstream (line ~539).
- `EgressRoute.allowQuery?: readonly string[]`: the exact query strings a filtered route forwards (rebuilt, never
  raw). When it is absent, today's `['', '?beta=true']` applies, so Claude Code is unchanged. The Gemini route sets
  `['', '?alt=sse']`.

No change to the egress rules: `devopsBoxRefuseHost` and `isModelApiHost` already refuse direct traffic to every
provider host and to the compat endpoint's host.

### 5.6 Not in this card (backlog suggestions)

- Usage, login and limit for opencode boxes taken only from the proxy (B2/S6 for opencode). Today the usage comes from
  opencode's stdout, which the box can forge. That changes cost reporting, not the audit.
- opencode on Claude Code's gateway or Bedrock credentials (if the owner wants AC1 read literally).
- The 563/565/566 scope (scan, Docker gatekeeper, release prep): not touched, apart from the shared lines in
  `startBoxed`.

## 6. Acceptance criteria, mapped to the design

| AC | Design | Test |
|---|---|---|
| 1. Same plan as Claude Code for the same backend | 3 (mapping), 5.1, 5.4 step 1-2 | `opencode-devops-box.test.ts`: for `anthropic`, build Claude Code's plan with `modelProxyPlan({kind:'api_key', apiKey})` and compare with the launched route: same `prefix`, `upstream`, `allowPaths`, `headers`, filter present, `bearer` format `sk-ant-api03-box-`. For `openai-compatible` (workstation and org) compare with the gateway rules (`allowPrivateUpstream` / `orgSourced`, base path kept). For each provider: exactly one route; config `apiKey === route.bearer`; `enabled_providers` = the one provider; no `REAL` key in env or config; inner and outer alike |
| 2. Model calls in the DevOps audit, same fields | 5.3, 5.4 step 2 | (a) `model-route.test.ts` ledger tests per dialect: recorded Anthropic SSE with `bash` (opencode), Responses SSE `function_call`, chat SSE `tool_calls` pieces, Gemini `functionCall` give an entry equal to Claude Code's shape `{at, sessionRef, kind:'shift', shiftKind, decision:'allowed', rule:'proxy:requested <id>', command}`, plus `result-seen`. (b) `opencode-devops-box.test.ts`: start with a `boxAudit` spy, run `launch.routes[0]` through `startEgressProxy` against a fake upstream (`proxyTest`). The spy gets the entry, and the fake sees the real key and never the bearer |
| 3. No direct reach of the provider, only through the proxy | 5.1 bearer and paths, 5.2, 5.5, the unchanged `devopsBoxRefuseHost` | through the proxy: no bearer gives 401; bearer and `/openai/v1/files` give 403; a `{type:'mcp'}` tool, an http image URL or Gemini `urlContext` give 403; CONNECT or plain to `api.openai.com`, `generativelanguage.googleapis.com` and the compat host give 403. GWP-519's `devops-box-messages.test.ts` (private endpoints, refuse host) and the opencode guard-shell tests pass unchanged |
| 4. Proxy cannot be set up: refused with a reason | 5.4 step 2 and 6 | compat with no or a bad `baseUrl`, provider with no key, an unsupported provider, a Gemini model id with `/`, a shift with no `boxAudit`: `boxMissing` names it (where it applies), `start` rejects with `runtime_role_refused ... audited model route`, `launches` stays empty |
| 5. Claude Code's tests unchanged | default `dialect`, `shellTools`, `allowQuery`; `auditOf` moved with the same output | run unchanged: `model-route.test.ts` (existing cases), `devops-box-runner-built`, `devops-gateway-box`, `bedrock-route`, `devops-subscription-box-snapshot`, `runner-bare-bin`, `claude-scoped-box`, `egress-hardening`, `opencode-adapter` |

The test world in `opencode-devops-box.test.ts` must now pass `boxAudit` in `start()` (the supervisor always does). Its
inner-box test that expects `['/openai']` routes stays valid. Add `anthropic`, `google` and `openai-compatible` worlds.

## 7. Risks

1. **The filter must accept what opencode really sends.** A filter that refuses opencode's normal request breaks DevOps
   on that provider (it fails closed, so nothing runs unaudited, but nothing runs at all). Before freezing the lists,
   run the opt-in real-binary test (`opencode-real.test.ts` pattern, `AOM_OPENCODE_REAL_BIN`) with a `capture` hook
   for each provider, one turn with a `bash` call and one title call. Freeze the allowlists from that. Keep the
   recorded request bodies as fixtures for the unit tests. If no binary is available in the build sandbox, record this
   for the tester, and build the lists from AI SDK's request code for opencode 1.19.4. The same check applies to
   `anthropicRequestFilter` against opencode's Anthropic requests: AI SDK sends `anthropic-beta` values that are
   stripped (fine), and possibly a key that is not listed (that one would need a reviewed list change, B6). Confirm
   that the OpenAI provider uses `/v1/responses` and not `/v1/chat/completions`, and set `allowPaths` and the dialect
   to match.
2. **Conflicts.** GWP-559/560/561/522 (group backend-routes) edit `ModelCredential` and `modelProxyPlan`.
   GWP-563/565/566 edit `startBoxed`. The changes here are additive (a new kind, a new builder, new optional fields).
   Expect textual conflicts only. Merge main before the build.
3. **Narrowing.** An opencode DevOps box now holds only its own provider's route, and only the model paths. A DevOps
   command that used `curl 127.0.0.1:3128/openai/...` for another purpose stops working. That is intended. One line
   in RUNNER.md.
4. **Size.** Large (launch.ts, model-filter.ts, model-ledger.ts, opencode.ts, egress-proxy.ts, tests). Recorded as
   risk large.

## 8. Docs

- `docs/RUNNER.md`, opencode runtime / DevOps box: the box gets one provider route with a per-session bearer, only the
  model paths, a function-tools-only filter, and the model-call audit in `devops-audit.jsonl` (rule `proxy:requested`).
  Say that a provider whose route cannot be set up is refused with the reason.
- `docs/USER-GUIDE.md` DevOps paragraph: no change needed ("the runner adds them on the way out ... opencode's provider
  key"). Optionally add that opencode DevOps model calls are in the DevOps command log too.

## 9. Recommendation

Build option B in this order, one commit each, tests with each:

1. egress-proxy `x-goog-api-key` bearer and `allowQuery`
2. ledger `dialect` and `shellTools`
3. `providerRequestFilter`
4. `ModelCredential` `provider` kind and `providerProxyPlan`
5. move `auditOf` into a shared function
6. opencode `startBoxed` and `boxMissing`
7. RUNNER.md

Run `pnpm --filter @aom/runner typecheck` and the runner unit suites. Leave the real-binary check (7.1) to the tester
if no opencode binary is present.
