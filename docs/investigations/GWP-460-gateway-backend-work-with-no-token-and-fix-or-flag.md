# Gateway backend: work with no token, and strip a trailing /v1 from the base URL

## Question

A gateway backend (Claude Code with `ANTHROPIC_BASE_URL`) failed in two ways in a live trial against a local llama-server:

1. Saved with no token, every shift stopped within about 3 seconds with `Not logged in - Please run /login`. The runner sets no
   `ANTHROPIC_AUTH_TOKEN` when the credential has no token, and Claude Code then looks for a login.
2. The base URL was entered as `http://localhost:8080/v1`. Claude Code appends `/v1/messages` itself, so requests went to
   `/v1/v1/messages`.

How do we fix both in a small, backwards-compatible way, with one shared normaliser and without breaking stored sealed keys?

## Findings

### Where the gateway credential lives

- The gateway credential is a JSON object of fields (`baseUrl`, `authToken`, `authStyle`), sealed in the browser to the runner
  (`apps/web/src/components/providers/CredentialFields.tsx` `secretOf`). The server never sees the plain fields. **The stored
  `baseUrl` is inside the sealed blob and cannot be rewritten by the server or the runner without the plain text.**
- The sealed blob is bound (AES-GCM associated data) to an endpoint: `providerKeyAad` in
  `packages/shared/src/models/key-seal.ts` runs `normalizeEndpoint(b.endpoint)`. The runner rebuilds it:
  - when a key is stored, from the command's `baseUrl` (`ProviderStore.set` / `setBackend`, `apps/runner/src/direct/store.ts:513`);
  - every time a key is used, from the stored slot's `endpoint` (`aadOf`, `store.ts:206`), which goes through `normalizeEndpoint` again.
- So **`normalizeEndpoint` must not change.** If it began stripping `/v1`, a blob stored with endpoint `http://host/v1` would be
  opened with a different associated data string and would no longer open. This rules out "fix it in normalizeEndpoint".
- `setBackend` also checks `normalizeEndpoint(fields.baseUrl) !== endpoint` (`store.ts:529`): the URL inside the blob must
  match the endpoint the command names.

### The two save paths

| Path | Browser | Server | Runner |
| --- | --- | --- | --- |
| Workstation's own key | `useSetProviderKey` (`apps/web/src/api/queries/providers.ts`): endpoint = `normalizeEndpoint(fields.baseUrl)` from the secret JSON; seals with it; sends it as `baseUrl` | `setProviderKey` (`apps/server/src/commands/provider-keys.ts:62`): relays `body.baseUrl` unchanged, no URL check | `setBackend`: opens with it, stores `endpoint` |
| Organization key | `SetKeyDialog` (`apps/web/src/pages/OrgProviders.tsx:552`) sends `draft.fields.baseUrl.trim()` as `baseUrl`; `useSetOrgProviderKey` seals with it | `setOrgProviderKey` → `checkBaseUrl` (`org-provider-keys.ts:61`) normalises (URL parse, trailing slash off), stores `org_providers.base_url`, relays it | same |
| Org key shared again to one workstation | `ShareKeyDialog` (`OrgProviders.tsx:432`): admin types the fields again, seals bound to the **stored** `p.baseUrl` | `shareOrgProviderKey` relays `row.base_url` | `setBackend` compares the typed `fields.baseUrl` with that endpoint |

### Where the URL and the token are used

`backendProcessEnv` (`apps/runner/src/adapters/claude-backend.ts:67-76`), the gateway branch (the `else`, reached only for
`cred.id === 'gateway'`): `ANTHROPIC_BASE_URL = baseUrl` with trailing slashes stripped; `ANTHROPIC_AUTH_TOKEN` (or
`ANTHROPIC_API_KEY` for `authStyle: x-api-key`) only when a token is stored. No token → no variable → Claude Code asks for /login.
Its only caller is `ClaudeCodeAdapter.backendSession` (`claude-code.ts:1660`), which merges the env into the claude process only.
Bedrock and Vertex have their own branches; the Anthropic default and account logins never reach this function.

### A trap in the card brief: the OpenAI-compatible provider needs /v1

The brief says to apply the normaliser in `validateBaseUrl` (`store.ts:101`). **Do not.** `validateBaseUrl` serves the direct
`openai-compatible` provider, whose base URL is meant to end in `/v1` (its own hint: `https://openrouter.ai/api/v1`,
`http://localhost:11434/v1`). Stripping it there would break every OpenAI-compatible endpoint. Likewise `checkBaseUrl` serves
both `openai-compatible` and `gateway`: the strip applies to `provider === 'gateway'` only.

"Private-endpoint backend" in the card means a gateway on a private endpoint (localhost, a LAN host). The OpenAI-compatible
provider does not run Claude Code and already supports no key (`keyOptional: true`), so the placeholder token is a gateway-only
change.

### The installer

There is no installer code in this repository that sets up a gateway (searched `apps/desktop`, `scripts`, the runner). The shared
helper is exported from `@aom/shared`, so a future installer step uses the same function.

## Options

**Base URL**

| Option | Verdict |
| --- | --- |
| A. Strip `/v1` in `normalizeEndpoint` | Rejected: changes the associated data of stored blobs; existing keys stop opening. |
| B. Server-only strip in `checkBaseUrl` | Not enough: the URL Claude Code uses is the one inside the sealed blob, which the server cannot change; also the own-key path never passes `checkBaseUrl`. |
| C. One gateway-only helper in shared; the browser applies it before sealing, the server applies it on save (org), the runner applies it on use and in the fields/endpoint comparison | **Recommended.** No stored secret is rewritten, the binding string of every stored blob is unchanged, and old `/v1` backends work at once because the runner strips on use. |

**Token**

| Option | Verdict |
| --- | --- |
| Refuse a save without a token | Rejected by the card: a local server needs none. |
| Store a placeholder in the blob from the browser | Rejected: it would be a "saved secret", registered for redaction, and shown as configured with a key. |
| **Set a fixed placeholder at spawn time in `backendProcessEnv` when the gateway has no token** | **Recommended.** Never stored, never sealed, never reported; set only on the gateway branch. |

## Design

### 1. Shared helper (packages/shared/src/models/backends.ts)

Put it next to the gateway definition; `packages/shared/src/models/index.ts` already re-exports everything in `backends.ts`, so
it is available as `@aom/shared` in the server, runner and web.

```ts
/**
 * A gateway's base URL as Claude Code needs it. Claude Code appends /v1/messages to ANTHROPIC_BASE_URL itself, so a URL entered
 * with a trailing /v1 (the OpenAI habit) would call /v1/v1/messages. Removes trailing slashes and one trailing "/v1" (any case);
 * every other path (https://host/proxy/anthropic, https://openrouter.ai/api) is kept as it is. Gateway only: an OpenAI-compatible
 * endpoint keeps its /v1. Pure string work: validation is validateBackendFields' job.
 */
export function normalizeGatewayBaseUrl(raw: string | null | undefined): { url: string; removedV1: boolean } {
  const t = (raw ?? '').trim().replace(/\/+$/, '');
  if (!/\/v1$/i.test(t)) return { url: t, removedV1: false };
  return { url: t.slice(0, -3).replace(/\/+$/, ''), removedV1: true };
}

/** The note the form shows when normalizeGatewayBaseUrl removed /v1. */
export const GATEWAY_V1_NOTE = 'Claude Code adds /v1/messages itself, so /v1 was removed.';
```

Cases (unit test, `packages/shared/test/gateway-base-url.test.ts`):

| Input | `url` | `removedV1` |
| --- | --- | --- |
| `http://localhost:8080/v1` | `http://localhost:8080` | true |
| `http://localhost:8080/v1/` | `http://localhost:8080` | true |
| `http://localhost:8080/V1` | `http://localhost:8080` | true |
| `  http://localhost:8080/v1//  ` | `http://localhost:8080` | true |
| `http://localhost:8080` / `http://localhost:8080/` | `http://localhost:8080` | false |
| `https://host/proxy/anthropic` | unchanged | false |
| `https://openrouter.ai/api/v1` | `https://openrouter.ai/api` | true |
| `https://host/v10`, `https://host/apiv1`, `https://host/v1beta` | unchanged | false |
| `''`, `undefined` | `''` | false |

`/v1/v1` becomes `/v1` (one suffix only); that is deliberate, the helper is idempotent on its own output only for the normal
case, which is all the UI needs.

Hint texts in the gateway definition (same file):

- `baseUrl` hint: `Without /v1: Claude Code adds /v1/messages itself. A gateway that speaks the Anthropic Messages API (LiteLLM,
  OpenRouter https://openrouter.ai/api, a local server such as http://localhost:8080)`.
- `authToken` hint: `Optional: leave empty for a server that needs none (a local llama-server, Ollama, LM Studio). Sent as
  "Authorization: Bearer <key>"`. (The label already shows "(optional)" because the field is `optional: true`.)

### 2. Web (apps/web)

`apps/web/src/components/providers/CredentialFields.tsx`:

- `secretOf`: for `id === 'gateway'`, replace `fields.baseUrl` with `normalizeGatewayBaseUrl(v).url` before `JSON.stringify`.
  This is the save-time strip for both the workstation form and the organization form (both use `secretOf`), and
  `useSetProviderKey` derives the endpoint from this JSON, so the binding matches automatically.
- Add `export function endpointOf(id, d): string` (gateway: the normalised `fields.baseUrl`; other backends: the trimmed
  `fields.baseUrl`; direct providers: `d.baseUrl.trim()`), and use it in `OrgProviders.tsx` `SetKeyDialog` instead of the
  inline `draft.baseUrl.trim() ? … : draft.fields.baseUrl?.trim()` (line 552), so the org form seals and sends the same URL
  that is in the blob.
- In `CredentialFields`, for the gateway `baseUrl` input: when `normalizeGatewayBaseUrl(value).removedV1`, show
  `GATEWAY_V1_NOTE` plus `Saved as <url>` under the field (an info line, not an error; it must not disable Save).
  `data-testid={`${testPrefix}-gateway-v1-note`}`. The same component serves `ModelProviders.tsx` (`BackendRow`) and both
  org dialogs, so nothing in `ModelProviders.tsx` itself needs to change.
- **Do not** strip in `ShareKeyDialog`'s `baseUrl: p.baseUrl`: the share must stay bound to the endpoint the server stores
  (see 4, legacy keys).

### 3. Server (apps/server/src/commands/org-provider-keys.ts)

`checkBaseUrl`: after validation,

```ts
const url = u.toString().replace(/\/+$/, '');
return provider === 'gateway' ? normalizeGatewayBaseUrl(url).url : url;
```

`setOrgProviderKey` then stores and relays the normalised URL. With the current web app the browser already sealed with the same
normalised URL, so the binding matches. (A page from before this change that sends `/v1` gets a share that the runner refuses
with "sealed for another endpoint … enter it again"; after a reload it works. Acceptable: such a key never worked anyway.)

To unit-test it without a database, export `checkBaseUrl` (it is module-private today) and add
`apps/server/test/org-provider-base-url.test.ts`: `gateway` + `http://localhost:8080/v1`, `/v1/`, `/V1` → `http://localhost:8080`;
`gateway` + `https://host/proxy/anthropic` unchanged; `openai-compatible` + `http://localhost:11434/v1` **keeps** `/v1`; invalid
URL, `ftp://`, user:pass and a query still throw `invalid_base_url`. The DB-backed `org-provider-keys.test.ts` is for the tester.

`setProviderKey` (own key) stays a pass-through: it never stored or checked URLs, the runner is the store, and rewriting the
relayed endpoint there could only break the binding of a blob the browser sealed.

`listOrgProviders` keeps returning `base_url` as stored: it is the binding endpoint used by the share dialog and the reseal
path. Do not normalise it on read.

### 4. Runner (apps/runner)

`apps/runner/src/adapters/claude-backend.ts`, gateway branch:

```ts
/** Sent when a gateway is saved without a token: Claude Code asks for /login unless it has one. A local server ignores it. */
export const GATEWAY_NO_TOKEN = 'no-token';
...
} else {
  // a backend saved before the /v1 fix still reaches <host>/v1/messages
  env.ANTHROPIC_BASE_URL = normalizeGatewayBaseUrl(FIELD(cred, 'baseUrl')).url;
  const token = FIELD(cred, 'authToken');
  if (token && FIELD(cred, 'authStyle') === 'x-api-key') env.ANTHROPIC_API_KEY = token;
  else env.ANTHROPIC_AUTH_TOKEN = token || GATEWAY_NO_TOKEN;
  env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS = '1';
}
```

A saved token is used unchanged (including `x-api-key`). With no token the placeholder goes in `ANTHROPIC_AUTH_TOKEN` whatever
`authStyle` says. Bedrock, Vertex, the Anthropic default and account logins are untouched (different branches or no call).
Optionally make the branch explicit (`else if (cred.id === 'gateway')`) so a future backend id cannot fall into it.

The placeholder is never sealed, stored, reported or registered with the redaction registry (`secretsOf` registers values from
the blob only; the placeholder is not in it). Do not call `registerSecret` with it. It is a public constant, not a credential.

`apps/runner/src/direct/store.ts`, `setBackend` (line 529): compare the fields with the named endpoint in the gateway form for a
gateway, so a legacy org key stored with `.../v1` can still be shared again from the current web app (which strips `/v1` in the
typed fields while the blob stays bound to the stored `/v1` endpoint):

```ts
const gw = (x: string | undefined) => normalizeGatewayBaseUrl(normalizeEndpoint(x)).url;
const same = id === 'gateway' ? gw(fields.baseUrl) === gw(endpoint) : normalizeEndpoint(fields.baseUrl) === endpoint;
if (opened.bound && !same) return { stored: false, error: '…another endpoint…' };
```

The associated data is still built from the command's endpoint with the unchanged `normalizeEndpoint`, so the binding is as
strict as before; only the semantic check treats `host` and `host/v1` as the same gateway.

**Do not touch** `validateBaseUrl`, `normalizeEndpoint`, `aadOf`, the stored `endpoint`, or any stored file. No migration.

### 5. Docs

- `apps/web/src/help/articles/ai-runtimes.md`: a short "Connecting a local gateway" paragraph: Model providers → Anthropic-compatible
  gateway; base URL without `/v1` (for example `http://localhost:8080`; a `/v1` is removed when you save); the key is optional for
  a server that needs none; add the private endpoint (`localhost:8080`) if the runner asks for it; the model ids the server serves.
- `docs/USER-GUIDE.md` (the gateway bullet near line 2205): the same two facts in one or two sentences.
- `docs/RUNNER.md` "Claude Code on Bedrock, Vertex AI or a gateway" (line 1916): the gateway row gets "with no token saved,
  `ANTHROPIC_AUTH_TOKEN=no-token` (a placeholder, so Claude Code does not ask for a login)" and "a trailing `/v1` in the base URL
  is removed (on save and on use)".
- `CHANGELOG.md`: one line.

## Acceptance criteria → design

| Criterion | Where |
| --- | --- |
| No-token gateway runs a shift; no `Not logged in` | Runner 4 (`ANTHROPIC_AUTH_TOKEN=no-token`). Proven end to end by the manual/E2E run (tester). |
| Process has the placeholder; a saved token is unchanged | Runner 4; unit tests in `claude-backends.test.ts` and `provider-accounts-backends.test.ts`. |
| Saving `/v1`, `/v1/`, `/V1` stores the host; the form shows the note | Shared 1 + web 2 (`secretOf`, note) + server 3 (`checkBaseUrl`). |
| Other paths stored unchanged | Shared 1 cases; server test; `openai-compatible` keeps `/v1`. |
| A backend saved before with `/v1` sends to `<host>/v1/messages` | Runner 4: strip on use in `backendProcessEnv`; stored blob and binding untouched. |
| Placeholder never shown as a saved key, not logged or audited as a credential | Set only at spawn; not in the blob, store, report, events or redaction registry. Test: a gateway stored without `authToken` → `providers.json` and `reportBackends()` do not contain `no-token`. |

## Tests for the builder (unit only)

- `packages/shared/test/gateway-base-url.test.ts`: the table in section 1.
- `apps/runner/test/claude-backends.test.ts` (extend the gateway test near line 208, do not replace it):
  - no `authToken` → `ANTHROPIC_AUTH_TOKEN === GATEWAY_NO_TOKEN`, `ANTHROPIC_API_KEY` undefined;
  - no `authToken` with `authStyle: x-api-key` → the placeholder is still in `ANTHROPIC_AUTH_TOKEN`;
  - token `gw-key-777` → unchanged (existing assertion stays);
  - `baseUrl: 'http://localhost:8080/v1'` and `'/V1/'` → `ANTHROPIC_BASE_URL === 'http://localhost:8080'`; `https://host/proxy/anthropic` kept;
  - bedrock and vertex envs have neither `ANTHROPIC_AUTH_TOKEN` nor `ANTHROPIC_BASE_URL`.
- `apps/runner/test/claude-backends.test.ts` or `provider-accounts-backends.test.ts` (store level): a gateway sealed **bound to
  `http://h:8080/v1`** (the legacy form) still opens and yields `ANTHROPIC_BASE_URL=http://h:8080`; a share whose fields say
  `http://h:8080` while the command names `http://h:8080/v1` is accepted for the gateway; a mismatch to another host is still
  refused; a gateway stored without a token leaves no `no-token` in the store files or `reportBackends()`.
- `apps/server/test/org-provider-base-url.test.ts`: section 3.
- `apps/web/src/test/model-providers.test.tsx` (and/or `org-providers.test.tsx`): typing `http://localhost:8080/v1` in the gateway
  URL shows the `backend-gateway-v1-note`; Save stays enabled; the sealed JSON (spy on `sealProviderKey` as the existing tests do)
  has `baseUrl: http://localhost:8080` and the request `baseUrl` is the same; the token label reads "(optional)" and the hint says
  a server that needs none.

Left for the tester: the DB-backed `apps/server/test/org-provider-keys.test.ts`, the opt-in
`apps/runner/test/claude-backend-real.test.ts` (a no-token case against the fake gateway: the request carries
`Authorization: Bearer no-token` and hits `/v1/messages`), and the manual run on a workstation against a local server entered as
`http://localhost:PORT/v1` with no token.

## Risks

- **Binding.** The only risk to stored keys is changing `normalizeEndpoint` or the stored `endpoint`; the design changes neither.
- **OpenAI-compatible.** A strip applied in the shared `validateBaseUrl` or for every provider in `checkBaseUrl` would break
  OpenAI-compatible endpoints. Gateway only.
- **A gateway that really serves at `.../v1/v1/messages`.** Not a real setup; the owner can no longer configure it. Accepted.
- **A gateway that rejects any `Authorization` header when none is expected.** Unlikely (llama-server, Ollama, LM Studio and
  LiteLLM without a master key ignore it). If one does, the owner can set a token the server ignores; not handled here.
- **Out-of-date web page** saving an org gateway URL with `/v1`: the runner refuses it with a clear "enter it again"; reload fixes it.

## Size

Small: about 6 product files (shared backends, CredentialFields, OrgProviders, org-provider-keys, claude-backend, store) plus
tests and docs. Not large.
