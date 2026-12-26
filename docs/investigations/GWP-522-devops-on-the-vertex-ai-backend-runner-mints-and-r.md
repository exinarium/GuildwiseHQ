# GWP-522: DevOps on the Vertex AI backend (GWP-443 step 6b)

Design for the Vertex route of the DevOps safety box: the runner mints and refreshes the Google access token outside the box,
adds it on the box's model route, and the Vertex refusal for DevOps is lifted. Builds on the Bedrock route of GWP-521.

**Revision (2026-12-23, after GWP-521 landed in `c0b14f44a`).** The design was written before GWP-521 merged. Its seven
assumptions were checked against the landed code (section 7). Assumptions 3 and 7 did not hold, and sections 4.3, 4.5 and
6 now follow the landed code:
- the model that limits `allowPaths` travels in the credential (`ModelCredential.model`, as Bedrock does), not in
  `ModelRouteOptions.backendModel`;
- `backendSession` has no `boxed` flag. It returns the stored credential as `bk.config`, and `boxCredential` builds the
  Bedrock credential from it. This card adds `{ boxed }` only to skip the Vertex key file. The Vertex credential is built in
  `boxCredential` from `bk.config`, next to the Bedrock branch.
The other assumptions hold. Sections 4.3 (`baseUrlEnv` is a list), 4.4 (the dialect follows GWP-521's `BEDROCK_DIFF`
pattern) and 4.7/4.8 (the extra text sites GWP-521 touched) were brought in line with the landed code, with no change of
intent.

## 1. Question

Can a DevOps agent run Claude Code on Google Vertex AI inside the runner-built box, with no Google credential (key, access
token, refresh token, key file path) anywhere the box can see? The token must keep working past its one-hour lifetime.
What is the smallest change that reuses the existing model route (`modelProxyPlan`, model filter, model ledger)?

## 2. Findings (base: `development` at `c0b14f44a`, GWP-521 included)

**Where the refusal sits.**
- `packages/shared/src/models/runtimes.ts:73` has `DEVOPS_BOX_BACKENDS = ['gateway', 'bedrock']`.
  `claudeBackendRoleProblem` refuses every backend that is not in this list, naming the three guarantees. `devopsWorkProblem`
  and the runner's `backendRoleProblem` (`adapters/claude-backend.ts`) and `devopsRouteProblem` (`policy/devops-route.ts`)
  all delegate to it. The server (`assertRuntimeFitsRole`) and the web hire and move dialogs use `agentPlacementProblem`, so
  they follow the list automatically.
- In `adapters/claude-code.ts`:
  - `boxModelMissing` (995) already gates on `DEVOPS_BOX_BACKENDS` (GWP-521), with a Bedrock-only ARN check. Adding
    `'vertex'` to the shared list lifts it; a Vertex-only key check goes next to the ARN check.
  - `boxCredential` (1657): Bedrock builds `bedrockModelCredential(bk.config, bk.model, reread)`; the gateway
    `gatewayModelCredential(bk.env, ...)`; everything else throws `runtime_role_refused` naming the guarantees. It is called
    once per boxed start (Linux 1835, macOS 2244).
- `start()` (1687) refuses an *unboxed* DevOps shift on any backend, and `startChat` refuses every DevOps chat on a backend.
  Both stay.

**How a Vertex session gets its credential today (non-DevOps roles).** `backendSession` (1603) always calls
`writeVertexKey` for Vertex: the service-account JSON goes to `<secrets>/vertex-<session>-<random>.json`, and
`backendProcessEnv` sets `GOOGLE_APPLICATION_CREDENTIALS` to it. `backendSession` runs in `start()` (1712) *before* the
boxed branch, so a boxed Vertex start would write the key file. GWP-521 added `config: BackendConfig` to the returned
session (the credential at session start) but no `boxed` option: Bedrock's keys sit in `bk.env` in runner memory and
`boxedBackendEnv` keeps them out of the box. That is not enough for Vertex, whose key is a *file* on disk.

**The route machinery (after GWP-521).**
- `EgressRoute` (`sandbox/egress-proxy.ts`): `dynamicHeaders` is still **synchronous** (`() => Record | null`), called in
  `filterRequest` (413) and in `handle` (542). A `null` gives `503 no credential for the model on this computer`; a throw
  ends in the generic `500 proxy error`. GWP-521 added `signRequest` (sync too, filtered routes only, applied last; null
  or a throw gives the fixed 503 and the error is never shown). Vertex needs no signing over the body: it uses
  `dynamicHeaders`.
- `modelProxyPlan` (`box/launch.ts:252`) dispatches `gateway` and `bedrock` to their own plans. `ModelProxyPlan` has
  `baseUrlEnv?: readonly string[]`; `boxedClaudeEnv` sets the route URL on each listed name (default
  `['ANTHROPIC_BASE_URL']`). Bedrock uses `['ANTHROPIC_BASE_URL', 'ANTHROPIC_BEDROCK_BASE_URL']`.
- The Bedrock credential carries `model` (it limits `allowPaths`); `ModelRouteOptions` is unchanged
  (`serverTools`, `observe`, `capture`).
- `anthropicRequestFilter` (`box/model-filter.ts`) has `dialect?: 'anthropic' | 'bedrock'`, with `BEDROCK_DIFF`
  (`dropKeys`, `addKeys`, `dropHeaders`), `bedrockLists(L)`, a `case 'anthropic_version'` that accepts only
  `BEDROCK_ANTHROPIC_VERSION`, and `bedrockBody`. `listsAgainstNever` checks `BEDROCK_DIFF.addKeys` against `NEVER.keys`.
- `ModelLedger` reads usage from JSON and SSE bodies (GWP-521 added an AWS event-stream sink). Vertex's `rawPredict` and
  `streamRawPredict` return the Anthropic message format and SSE, so the ledger works unchanged.
- `safeRoutePath` refuses `%2e`, `%2f`, `%5c`, `%00`; `%40` (an encoded `@` in a Vertex model id) passes.
- `isModelApiHost` matches `aiplatform.googleapis.com` and subdomains, but not `aiplatform.us.rep.googleapis.com` /
  `aiplatform.eu.rep.googleapis.com`.

**Token minting already in the runner.** `direct/google-sa.ts`: `parseServiceAccount` (requires `type:
service_account`), `signAssertion` (RS256 JWT, **scope hard-coded to the Gemini scope**), and `serviceAccountFetch`
(caches the token until one minute before expiry; refuses a token endpoint that is not `oauth2.googleapis.com`; error
texts carry only the HTTP status). The Vertex backend accepts only a service-account JSON (`validateBackendFields` checks
`type === 'service_account'`), so no user credential or refresh token is involved.

**What Claude Code expects in front of Vertex** (code.claude.com, "Connect Claude Code to an LLM gateway" > "Route to a
cloud provider through a gateway", read 2026-12-22):
- `CLAUDE_CODE_USE_VERTEX=1`, `ANTHROPIC_VERTEX_BASE_URL=<gateway>/vertex`, `ANTHROPIC_VERTEX_PROJECT_ID`,
  `CLOUD_ML_REGION`, `CLAUDE_CODE_SKIP_VERTEX_AUTH=1`.
- "If the gateway also needs its own token ... add `ANTHROPIC_AUTH_TOKEN`. Claude Code sends it to the gateway as an
  `Authorization: Bearer` header ... Keep the skip-auth variable set either way." GWP-521's real-binary run proved the
  other way on Bedrock: `ANTHROPIC_CUSTOM_HEADERS: x-api-key: <bearer>` reaches the route
  (`bedrock-box-guard-real.test.ts`). The route accepts either header.
- Endpoints: `/projects/{project}/locations/{location}/publishers/anthropic/models/{model}:rawPredict`,
  `:streamRawPredict` and `.../models/count-tokens:rawPredict` under the base URL. The Vertex client removes `model` from
  the message body (it goes in the path), keeps `stream`, adds `anthropic_version: "vertex-2023-10-16"`, and keeps the
  `anthropic-beta` header. The count-tokens body keeps `model`.
- Region hosts: `global` uses `aiplatform.googleapis.com`; `us` and `eu` use `aiplatform.<r>.rep.googleapis.com`; a
  region such as `us-east5` uses `<region>-aiplatform.googleapis.com`. The SDK's default base URL ends in `/v1`.
- At startup Claude Code checks that the project can use the pinned models; `CLAUDE_CODE_DISABLE_MODEL_ACCESS_FALLBACK=1`
  stops it switching to a fallback model.

**Tests and docs that assert the Vertex refusal today** (they flip with this card):
- `packages/shared/test/devops-guarantees.test.ts:130,150,157,218`
- `apps/runner/test/claude-backends.test.ts:367-372`, `devops-gateway-box.test.ts:236`, `devops-guard-matrix.test.ts:113`
- `e2e/tests/devops-runtimes.spec.ts:114` (the `vertex` refusal loop; tester, via `aom e2e-change`)
- `docs/RUNNER.md` 1943, 2013, 2056-2069, 4325; `docs/USER-GUIDE.md`; `docs/guide/guide.html`; `docs/ARCHITECTURE.md:2926`;
  `apps/web/src/help/articles/devops-and-hygiene.md:42`; `apps/web/src/help/articles/workstations-and-installer.md:343`;
  `apps/web/src/components/workstations/WorkstationModelSwitch.tsx:87` ("not on Vertex AI") and its test
  `apps/web/src/test/workstation-model-switch.test.tsx`; the comment in `apps/server/src/commands/agents.ts:271`.

## 3. Options

### 3.1 Where the Vertex route lives

| Option | For | Against |
|---|---|---|
| **A. A `vertex` `ModelCredential` and `vertexProxyPlan` in `box/launch.ts`, dispatched by `modelProxyPlan`** (as the gateway and Bedrock) | One path for every boxed backend; the filter, ledger, bearer check and snapshot tests apply as they are; the constraint "no parallel path" holds | None beyond the plan itself (`baseUrlEnv` already exists) |
| B. Extend `backendModelAccess` in `claude-scoped-box.ts` | Already knows Vertex hosts | It is the path-limited-edit (architect, writer) box, not the DevOps box; it gives Vertex a CONNECT host and the key file. Mixing both would change the other roles' Vertex sessions |

**A.** `claude-scoped-box.ts` stays as it is, so the other roles keep their Vertex behaviour (AC 8).

### 3.2 How the token reaches the route and stays fresh

| Option | For | Against |
|---|---|---|
| A. Keep `dynamicHeaders` synchronous; a timer refreshes the cached token about 5 minutes before expiry | No proxy change | Timers drift or stop when the computer sleeps; the timer must be stopped at session end; a refresh failure can only return `null` ("no credential") |
| **B. `dynamicHeaders` may return a Promise; the proxy `await`s it. The token source refreshes on demand (single flight) when the cached token is within 5 minutes of expiry; one mint before launch fails the start early. A typed `RouteCredentialError` becomes a clear 502** | Correct after sleep and on any long job; no timers; exact, safe failure text; fake-clock tests are simple | Two `await`s and one `catch` in `egress-proxy.ts`. Awaiting a plain value changes nothing for the login route |
| C. Use GWP-521's `signRequest` | Already exists | Synchronous; its failure is a fixed 503 that hides the reason (by design, for SigV4); making it async touches Bedrock's path |

**B.** The subscription and Bedrock route objects do not change, and `await` on a sync return value behaves the same.

### 3.3 Token scope: per session or per credential

**Per boxed session (one token source per route).** The token dies with the session's proxy, no state is shared between
agents, and it is one mint per session per hour. A shared per-credential cache would outlive sessions and need
invalidation when the owner changes the key.

## 4. Recommendation and design

Add a `vertex` model credential and route plan next to the gateway and Bedrock plans, mint the token in runner memory with
an on-demand refreshing token source, let `dynamicHeaders` be async, and add `'vertex'` to `DEVOPS_BOX_BACKENDS`. A boxed
Vertex session never writes the key file. Unboxed and path-limited Vertex sessions (other roles) are untouched.

### 4.1 `apps/runner/src/direct/google-sa.ts`: a reusable token source

- Add `export const CLOUD_PLATFORM_SCOPE = 'https://www.googleapis.com/auth/cloud-platform'`.
- `signAssertion(sa, nowSec, scope = GEMINI_SCOPE)`: the scope becomes a parameter with the old default.
- Extract the mint and cache code of `serviceAccountFetch` into:

```ts
export class GoogleTokenError extends Error {}   // its message never holds a key, assertion or token

export interface GoogleTokenSource {
  /** A valid access token; mints when none is cached or the cached one expires within `marginMs`. One mint in flight. */
  token(): Promise<string>;
  /** Forget the cached token (an upstream 401): the next `token()` mints. */
  invalidate(): void;
}

export function googleTokenSource(
  sa: ServiceAccount,
  base: FetchFn,
  o: { scope: string; now?: () => number; marginMs?: number; onToken?: (t: string, old?: string) => void },
): GoogleTokenSource
```

  - Cache `{ value, until }` with `until = issuedAt + expires_in*1000`. Refresh when `now() >= until - marginMs` (default
    5 minutes; Gemini keeps its 60 seconds by passing it).
  - Single flight: concurrent callers share one pending promise. A failed mint clears it, so the next request retries.
  - Errors are `GoogleTokenError` with fixed texts: "the token endpoint is not Google's", "Google refused the service
    account (<status>)", "Google returned no access token", "the service account key could not sign the request" (wrap
    any `createSign` throw; never pass its message on). Never include the response body.
  - `onToken` lets the caller `registerSecret(new)` and `unregisterSecret(old)` (`secrets/redact.ts`).
- `serviceAccountFetch` becomes a thin wrapper over `googleTokenSource({ scope: GEMINI_SCOPE, marginMs: 60_000 })`
  (behaviour unchanged; its tests must still pass).

### 4.2 `apps/runner/src/sandbox/egress-proxy.ts`: async credential headers

```ts
/** A credential the route could not get; its message is safe to show (no secret in it). */
export class RouteCredentialError extends Error {}

dynamicHeaders?: () => Record<string, string> | null | Promise<Record<string, string> | null>;
```

At both call sites (`filterRequest` 413, `handle` 542):

```ts
let extra: Record<string, string> | null;
try {
  extra = await route.dynamicHeaders();
} catch (err) {
  const why = err instanceof RouteCredentialError ? err.message : 'the model credential could not be read';
  process.stderr.write(`model route credential: ${why.slice(0, 200)}\n`);
  return fail(502, `the runner's model route could not get the model credential: ${why}`);
}
if (!extra) return fail(503, 'no credential for the model on this computer');
```

(In `filterRequest` return `{ fail: 502, text: ... }`.) `handle` calls `dynamicHeaders` and then `filterRequest` calls it
again for a filtered route; the token cache makes that one mint at most. Leave `signRequest` exactly as GWP-521 left it.

### 4.3 `apps/runner/src/box/launch.ts`: the Vertex credential and route plan

```ts
| {
    kind: 'vertex';
    projectId: string;
    /** `global`, a multi-region (`us`, `eu`) or a region (`us-east5`). */
    region: string;
    /** The backend's own endpoint URL, if set. */
    baseUrl?: string;
    /** The plain model id (`bk.model`): it limits the route's paths (as Bedrock's). */
    model: string;
    source: 'org' | 'workstation';
    /** Mints and refreshes the access token outside the box; never serialised, never in the box. */
    tokens: GoogleTokenSource;
  }

export const VERTEX_MODEL_ROUTE = '/vertex';

/** The Vertex host for a region, as Claude Code picks it. */
export function vertexUpstream(region: string, baseUrl?: string): string {
  if (baseUrl) return baseUrl.replace(/\/+$/, '');
  const r = region || 'global';
  if (r === 'global') return 'https://aiplatform.googleapis.com/v1';
  if (r === 'us' || r === 'eu') return `https://aiplatform.${r}.rep.googleapis.com/v1`;
  return `https://${r}-aiplatform.googleapis.com/v1`;
}

/** The model credential of a Vertex backend session (built in `boxCredential` from `bk.config`, as Bedrock's). */
export function vertexModelCredential(cfg: BackendConfig, model: string, fetch: FetchFn, o?: { now?: () => number }):
  Extract<ModelCredential, { kind: 'vertex' }>
```

`vertexModelCredential`: `parseServiceAccount(cfg.fields.serviceAccountJson)`; if it does not parse, throw `the Vertex AI
service account key cannot be used (it is not a service account key)` (no key text). Validate `projectId` and region
against `/^[a-z0-9-]+$/` (as `bedrockProxyPlan` checks its region) so neither can inject path segments. Return
`{ kind: 'vertex', projectId, region: region || 'global', baseUrl?, model, source, tokens: googleTokenSource(sa, fetch,
{ scope: CLOUD_PLATFORM_SCOPE, onToken: register/unregister }) }`.

`modelProxyPlan`: `if (cred.kind === 'vertex') return vertexProxyPlan(cred, nonce, o);` next to the Bedrock line.

`vertexProxyPlan(cred, nonce, o)`:

- `prefix: VERTEX_MODEL_ROUTE`, `upstream: vertexUpstream(region, baseUrl)`; http(s) check and `basePath` as
  `bedrockProxyPlan`.
- `allowPaths`: for `p = projectId`, `l = region`, `m` in `[cred.model, encodeURIComponent(cred.model)]` (deduplicated):
  `${basePath}/projects/${p}/locations/${l}/publishers/anthropic/models/${m}:rawPredict` and `...:streamRawPredict`, plus
  `${basePath}/projects/${p}/locations/${l}/publishers/anthropic/models/count-tokens:rawPredict`. Only the pinned model
  generates through the route.
- `requestFilter: anthropicRequestFilter({ serverTools, dialect: 'vertex', capture })` (4.4).
- `bearer = sk-ant-vx-box-<nonce>`; `headers: {}`.
- `dynamicHeaders: async () => { try { return { authorization: \`Bearer ${await cred.tokens.token()}\` }; } catch (e) {
  throw new RouteCredentialError(e instanceof GoogleTokenError ? \`Vertex AI access token: ${e.message}\` : 'Vertex AI
  access token could not be minted'); } }`.
- `observe`: wrap `o.observe` so that an upstream `401` also calls `cred.tokens.invalidate()` before passing the call on.
- `...(cred.source === 'org' ? { orgSourced: true } : cred.baseUrl ? { allowPrivateUpstream: true } : {})` (Bedrock's rule).
- `env`:

```ts
{
  CLAUDE_CODE_USE_VERTEX: '1',
  CLAUDE_CODE_SKIP_VERTEX_AUTH: '1',
  ANTHROPIC_VERTEX_PROJECT_ID: cred.projectId,   // a name, not a secret
  CLOUD_ML_REGION: cred.region,
  ANTHROPIC_AUTH_TOKEN: bearer,                  // the stand-in; sent as Authorization: Bearer with skip-auth on
  CLAUDE_CODE_DISABLE_MODEL_ACCESS_FALLBACK: '1' // stay on the pinned model: another model's path is not allowed
}
```

  If the real-binary run (R1) shows `ANTHROPIC_AUTH_TOKEN` is not sent on Vertex, switch to Bedrock's proven
  `ANTHROPIC_CUSTOM_HEADERS: x-api-key: <bearer>` and record it in RUNNER.md.
- `baseUrlEnv: ['ANTHROPIC_BASE_URL', 'ANTHROPIC_VERTEX_BASE_URL']` (the existing list field; same shape as Bedrock's).
  `boxedClaudeEnv` needs no change; the subscription and gateway output stays byte-identical.
- `isModelApiHost`: also match `^aiplatform\.[a-z0-9-]+\.rep\.googleapis\.com$` (next to Bedrock's regex).
- Never put `tokens`, a token or the key into `plan.env`, the route's static `headers`, the ledger, the audit or a message.

### 4.4 `apps/runner/src/box/model-filter.ts`: a Vertex dialect

Follow GWP-521's pattern; no second mechanism:

```ts
/** The Vertex body format's version (`anthropic_version`), the only one the Vertex route forwards. */
export const VERTEX_ANTHROPIC_VERSION = 'vertex-2023-10-16';

/** GWP-522: how a Vertex body differs: `anthropic_version` added; `model` stays allowed (count-tokens keeps it). Betas stay in the header. */
export const VERTEX_DIFF = { addKeys: ['anthropic_version'] as readonly string[] } as const;

export function vertexLists(L: FilterLists = LISTS): FilterLists { return { ...L, topKeys: [...L.topKeys, ...VERTEX_DIFF.addKeys] }; }
```

- `dialect?: 'anthropic' | 'bedrock' | 'vertex'`; pick `vertexLists` for `'vertex'`.
- `case 'anthropic_version'`: accept `BEDROCK_ANTHROPIC_VERSION` for the Bedrock dialect and `VERTEX_ANTHROPIC_VERSION` for
  the Vertex dialect, each only in its own dialect (the Anthropic dialect never lists the key, so it stays refused there).
- Headers and betas: as the Anthropic dialect (`filterHeaders(..., bedrock=false)`); no body rewrite, so `bedrockBody` is
  not used.
- `listsAgainstNever` also checks `VERTEX_DIFF.addKeys`.
- Pin the version from the R1 capture: if the binary sends another version string, use that exact string.

### 4.5 `apps/runner/src/adapters/claude-backend.ts` and `claude-code.ts`

- `backendSession(agent, sessionRef, orgId, account, o: { boxed?: boolean } = {})` (**new option; GWP-521 did not add
  one**): when `o.boxed && b.backend === 'vertex'`, do **not** call `writeVertexKey`; `env = backendProcessEnv(cred,
  b.model)` (no `vertexKeyFile`, so no `GOOGLE_APPLICATION_CREDENTIALS`); `cleanup` removes nothing. Every other case is
  unchanged (unboxed and path-limited Vertex sessions still write and remove the key file; Bedrock unchanged).
- `start()`: pass `{ boxed: !!(input.agent.isDevops && input.boxRequestId) }` (the same condition as the unboxed-DevOps
  refusal just above it).
- `boxCredential(input, bk)`: next to the Bedrock branch,
  `if (bk.backend === 'vertex') return vertexModelCredential(bk.config, bk.model, this.googleFetch());` where the fetch
  is the runner's plain `fetch` (a test hook may replace it, as the direct providers do). Keep the guarantee-named throw
  for anything else.
- Mint once before launch: right after `boxCredential` in the Linux (1835) and macOS (2244) boxed starts, for a `vertex`
  credential `await cred.tokens.token()`; a failure throws `could not start the DevOps box on Vertex AI: <GoogleTokenError
  message>` (fail closed with a clear reason; not held for approval).
- `boxModelMissing(agent)`: the shared list already lets Vertex through once 4.6 lands; add, next to Bedrock's ARN check,
  `the Vertex AI service account key on this workstation cannot be used` when `getBackend('vertex', ...)` has a JSON that
  `parseServiceAccount` refuses. Never mint here (it runs before routing; it must stay cheap and offline).
- `boxedBackendSessionEnv` keeps only `BOXED_BACKEND_ENV_KEYS` from `bk.env` and `plan.env` is assigned last (unchanged),
  so the box gets the Vertex variables from the plan only. Assert that `GOOGLE_APPLICATION_CREDENTIALS` is absent.
- `boxUsage` stamps with `stampBackendUsage` (unchanged).
- `sweepVertexKeys` (runner start) is unaffected: a boxed Vertex session never writes a file.

### 4.6 `packages/shared/src/models/runtimes.ts` and `backends.ts`

- `DEVOPS_BOX_BACKENDS = ['gateway', 'bedrock', 'vertex']`. Update the doc comments of `DEVOPS_BOX_BACKENDS`,
  `devopsWorkProblem` and `backendRoleRefusal` (Vertex is carried; the token is minted outside).
- Keep the refusal branch of `claudeBackendRoleProblem` and every other refusal: CEO full power on a backend, DevOps chats,
  scans and release prep on a backend, Gemini and Codex.
- `backends.ts`: append to the Vertex `dataNote`, as GWP-521 did for Bedrock: "A DevOps engineer's requests go through this
  workstation's runner, which adds a short-lived access token; the key never enters its safety box."

### 4.7 Server and web

No logic change: `assertRuntimeFitsRole`, `sessions/delegate-grants.ts` and the hire and move dialogs call the shared rule.
Text only:
- `apps/server/src/commands/agents.ts:271` comment: "DevOps runs on a gateway, Bedrock or Vertex AI in the runner's safety box".
- `apps/web/src/components/workstations/WorkstationModelSwitch.tsx:87`: "DevOps works on a gateway, on Bedrock or on Vertex
  AI" and the matching assertion in `apps/web/src/test/workstation-model-switch.test.tsx`.
- Grep `apps/web/src` and `apps/server/src` (including `assistant/pack/topics`) for "not on Vertex", "cannot carry a" and
  "Bedrock or Vertex" and update any hard-coded refusal text.

### 4.8 Docs

- `docs/investigations/GWP-443-...md`: mark step 6 Vertex done (route `/vertex`, per-session token with on-demand refresh,
  async `dynamicHeaders`, no key file for a boxed session); with GWP-519/520/521 and this card all GWP-443 follow-ups are
  covered.
- `docs/RUNNER.md`: "Claude Code on Bedrock, Vertex AI or a gateway" (1938: the key file is for unboxed sessions only;
  1943: DevOps on Vertex in the box, the token minted outside, the bearer variable used), the role table (2013), the
  backend paragraph (2056-2069), "DevOps on every runtime and backend" (4325: remove Vertex from "still refused"), and a
  short Vertex route paragraph (env list, allowPaths, refresh, the 502 text, R1 findings).
- `docs/USER-GUIDE.md`, `docs/guide/guide.html`, `docs/ARCHITECTURE.md:2926`,
  `apps/web/src/help/articles/devops-and-hygiene.md:42` (remove the Vertex bullet from the remaining refusals),
  `apps/web/src/help/articles/workstations-and-installer.md:343`.
- What's new: one entry file `apps/web/src/whats-new/entries/<date>-devops-on-vertex.md`, following
  `2026-12-23-devops-on-bedrock.md`. Do not rewrite older entries.

## 5. Risks

- **R1 Claude Code's Vertex wire details** (path under `ANTHROPIC_VERTEX_BASE_URL` with or without `/v1`, `@` encoding,
  the startup model check's requests, bearer delivery, the exact `anthropic_version`). **First build step: a capture run**,
  opt-in like `bedrock-box-guard-real.test.ts` (`AOM_CLAUDE_REAL_BIN`): the real `claude` in the inner box on Vertex,
  against a fake Vertex upstream behind the route that records path, headers and body keys and returns a canned SSE
  message. Adjust `upstream`, `allowPaths`, the version constant and the bearer variable to what it sends. If the startup
  check calls another path, add that exact read-only path under the pinned model or answer 404 and confirm the session
  stays on the pinned model. Record the findings in RUNNER.md.
- **R2 Filter fit.** A field the Vertex dialect does not list is refused (403). Run the captured body through the filter in
  a unit test.
- **R3 Token leakage.** The token lives only in the token source's closure, the outgoing request headers and the redaction
  registry. Tests assert it is not in the box env, argv, box files, ledger usage, audit lines or error text.
- **R4 Clock and sleep.** On-demand refresh compares with the wall clock on every request; the 5-minute margin covers skew.
- **R5 Merge overlap.** GWP-519 also edits `runtimes.ts`; keep both sides.
- **R6 macOS.** `startMacBoxedSession` uses the same `modelProxyPlan` and the same mint-before-launch. No Seatbelt change.
- **R7 Manual check** (owner or tester): a real Vertex project, a DevOps request running longer than one token lifetime.
  No runtime knob to shorten the lifetime; the fake-clock tests cover refresh logic.

## 6. Acceptance criteria → design → tests

| AC | Design | Tests (builder unless marked) |
|---|---|---|
| 1 DevOps hired and started on Vertex, no refusal | 4.6, 4.5 | shared `devops-guarantees.test.ts` (130-157, 218): Vertex now null for `box`/`outer`, `scan`/`prep` still refused; runner `claude-backends.test.ts:367-372`, `devops-gateway-box.test.ts:236`, `devops-guard-matrix.test.ts:113` flipped; web `workstation-model-switch.test.tsx`; e2e change recorded for the tester |
| 2 No Google credential in env, argv or box files | 4.3, 4.5 | **new `vertex-box-guard.test.ts`** (mirror `bedrock-box-guard.test.ts`) and **`vertex-box-guard-real.test.ts`** (mirror the real-bwrap guard): sentinel `private_key`/`client_email` and `SENTINEL-TOKEN` from a fake token endpoint; none in `/proc/self/environ`, argv or any file the box can read; no `GOOGLE_APPLICATION_CREDENTIALS`; no `vertex-*.json` in the secrets folder; the env has exactly the Vertex keys of 4.3 |
| 3 Model calls succeed end to end, streamed too | 4.2, 4.3, 4.4 | **new `vertex-route.test.ts`** (mirror `bedrock-route.test.ts`): proxy + fake Vertex upstream + fake token endpoint; `:streamRawPredict` SSE relayed unbuffered and byte-identical; `:rawPredict` JSON; upstream sees `authorization: Bearer <minted>`, never the box bearer; wrong bearer 401; another model's path 403; region hosts of `vertexUpstream`; ledger usage counted; the opt-in real-binary run (R1) |
| 4 Token refreshed during a long job | 4.1 | `google-sa` unit tests with a fake clock: reuse before `until - margin`, re-mint after; single flight under 5 concurrent calls; 401 → `invalidate` → next request mints; **long-job test**: one route, fake clock advanced 4 × 50 min between requests, every request 200 with a fresh token each hour, no proxy restart |
| 5 Command above the ceiling held on Vertex | unchanged routing; DevOps guard in the outer box | `devops-guard-matrix.test.ts`: Vertex row equals the gateway and Bedrock rows; `devopsRouteProblem({ route: 'hold' }, vertex msg)` null for a devops kind; `devops-ceiling-steps.test.ts` with `vertex:` as with `gateway:` |
| 6 Guard tests pass; Bedrock tests still pass | | full `apps/runner` and `packages/shared` unit suites (`bedrock-route`, `bedrock-box-guard` green); refresh failure: token endpoint 400 → 502 "Vertex AI access token: Google refused the service account (400)", no sentinel in the text |
| 7 Subscription box and gateway route unchanged | `baseUrlEnv` default untouched; no new fields on other routes | `devops-subscription-box-snapshot.test.ts` and its fixture unchanged and green; `devops-gateway-box.test.ts` gateway cases unchanged |
| 8 Other roles on Vertex keep working | `backendSession` non-boxed path, `claude-scoped-box.ts` untouched | `claude-backends.test.ts` Vertex key-file tests (533-593) and `claude-scoped-box.test.ts` unchanged and green |

Suites left for the testers: `e2e/tests/devops-runtimes.spec.ts` (change recorded) and the manual real-Vertex run (R7).

## 7. Assumptions about GWP-521, checked against the landed code (`c0b14f44a`)

1. **Holds.** `bedrock` `ModelCredential` and `bedrockProxyPlan` dispatched from `modelProxyPlan` (`launch.ts:259`). The
   Vertex plan goes next to it.
2. **Holds**, in list form: `ModelProxyPlan.baseUrlEnv?: readonly string[]`, used by `boxedClaudeEnv`. Vertex uses
   `['ANTHROPIC_BASE_URL', 'ANTHROPIC_VERTEX_BASE_URL']`; no new field.
3. **Did not hold.** There is no `ModelRouteOptions.backendModel`: Bedrock carries `model` in its credential. Vertex does
   the same (`model` in the `vertex` credential, 4.3); `ModelRouteOptions` and the `modelProxyPlan` callers stay unchanged.
4. **Holds.** `anthropicRequestFilter` has `dialect: 'anthropic' | 'bedrock'` with `BEDROCK_DIFF`. Vertex adds
   `'vertex'` with `VERTEX_DIFF`/`vertexLists` and its own version constant (4.4), not a separate `DIALECT_KEYS` mechanism.
5. **Holds.** `dynamicHeaders` is still synchronous; GWP-521 added a synchronous `signRequest`. This card makes
   `dynamicHeaders` async and adds the `RouteCredentialError` branch (4.2); `signRequest` is untouched.
6. **Holds.** `DEVOPS_BOX_BACKENDS = ['gateway', 'bedrock']`, other refusals kept; this card appends `'vertex'`.
7. **Did not hold.** `backendSession` got no `boxed` flag; it returns `config` (the stored credential) and `boxCredential`
   builds the Bedrock credential from it, while the Bedrock keys stay in `bk.env` (runner memory, filtered by
   `boxedBackendEnv`). For Vertex this card adds `{ boxed }` to `backendSession` only to skip the key file, and builds the
   Vertex credential in `boxCredential` from `bk.config` (4.5).

## 8. Follow-ups found (outside this card)

- `claude-scoped-box.ts` maps the multi-region `us`/`eu` to `us-aiplatform.googleapis.com` / `eu-aiplatform.googleapis.com`;
  Claude Code uses `aiplatform.<r>.rep.googleapis.com`, so a path-limited (architect, writer) Vertex session on a
  multi-region cannot reach its host. Suggested on the backlog; `vertexUpstream` (4.3) can be reused there.
