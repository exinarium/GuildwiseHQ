# GWP-521: DevOps on the Bedrock backend (GWP-443 step 6a)

Design for the build. Base commit `ca800b065`. It follows the GWP-443 design
(`docs/investigations/GWP-443-part-of-2-0-repository-guildwisehq-apps-runner-app.md`, sections 2.4, 4.4 and 4.8 T8),
which is now built for the gateway. This card adds the Bedrock route next to the gateway route and lifts the Bedrock
refusal for DevOps only.

## 1. The question

How can a DevOps agent run Claude Code on Amazon Bedrock inside the runner-built box without an AWS credential ever
being in the box (environment, arguments, files)? Requests must still be filtered, audited and streamed. Temporary
credentials must keep working when they change during a shift. The subscription and gateway boxes must stay unchanged.

## 2. Findings (what is there today)

| Piece | Where | State |
|---|---|---|
| Shared rule | `packages/shared/src/models/runtimes.ts:74` `DEVOPS_BOX_BACKENDS = ['gateway']`; `claudeBackendRoleProblem` (:403) and `devopsWorkProblem` (:336) read it | Data driven. Adding `'bedrock'` lifts the refusal in the hire and move dialogs, the server (`assertRuntimeFitsRole`, `sandboxGate`, `patchAgent`, `delegate-grants`) and the runner routing (`devopsRouteProblem` → `devopsWorkProblem`). No logic change in server, web or `policy/devops-route.ts`. |
| Runner role check | `adapters/claude-backend.ts:31` `backendRoleProblem` | Already a thin wrapper over the shared rule. No change. |
| Box credential | `adapters/claude-code.ts:1683` `boxCredential` | Throws for anything but a gateway. |
| Box probe | `adapters/claude-code.ts:967` `boxModelMissing` | Says "cannot carry a bedrock credential yet" for anything but a gateway. |
| Unboxed DevOps on a backend | `claude-code.ts:114` `devopsBackendUnboxed`, the check at :1721 | Correct as it is: a backend DevOps shift outside the box (scan, prep, chat without a box) stays refused. **Keep.** |
| Model route | `box/launch.ts` `ModelCredential` (api_key, oauth_token, login, gateway), `modelProxyPlan`, `gatewayProxyPlan`, `boxedClaudeEnv` | The template for the Bedrock route. `boxedClaudeEnv` sets only `ANTHROPIC_BASE_URL`. |
| Egress proxy | `sandbox/egress-proxy.ts` `EgressRoute`, `filterRequest` (:285), route handling (:451-509), upstream send (:559-581) | Bearer check, `allowPaths`, filter, `headers`/`dynamicHeaders`/`requiredHeaders`, and the response is piped back unchanged (streams too). There is **no signing hook**. `safeRoutePath` refuses `%2F`, `%2E`, `%5C` and `%00` in a path, but `%3A` passes. The route's upstream host is allowed automatically (`harness-session.ts:103 routeHosts`), and the box can never reach `bedrock-runtime.*` directly (`isModelApiHost`, `refuseHost`). |
| SigV4 | `storage/s3-sign.ts signV4` | Header form. The caller passes the **already canonical** path. It always signs `x-amz-content-sha256` and adds `x-amz-security-token` when a session token is given. Usable for service `bedrock` without change. |
| Request filter | `box/model-filter.ts anthropicRequestFilter` | Built for the Anthropic body (`model`, `stream` in the body, betas in the `anthropic-beta` header). A Bedrock body has `anthropic_version`, `anthropic_beta` (array) and no `model`/`stream`. A variant is needed. |
| Ledger | `box/model-ledger.ts` | Reads usage and **the DevOps Bash audit** (`proxy:requested`) from `text/event-stream` or JSON. A Bedrock stream is `application/vnd.amazon.eventstream` (binary frames), so today it would record **no usage and no audit**. It needs an event-stream sink. |
| Bedrock credential fields | `packages/shared/src/models/backends.ts:57` | `region`, `bearerToken` **or** `accessKeyId`+`secretAccessKey`, optional `sessionToken` (it already exists, hint "Only for temporary credentials"), optional `baseUrl`. The planner's note that no session-token field exists is out of date. |
| Credential store | `direct/store.ts:774 getBackend(id, orgId, account)` | Synchronous; it opens the sealed credential on each call. A re-entered workstation key, or a new generation of an organization key, is visible on the next call. |
| Unboxed Bedrock env | `claude-backend.ts:56 backendProcessEnv` | Puts `AWS_*` into the claude process for **unboxed** sessions (other roles). It stays as it is (AC 8). `bk.env` holds these values in runner memory only. `boxedBackendEnv` copies only the pins (`BOXED_BACKEND_ENV_KEYS`), so they never reach the box. |
| Session env | `claude-code.ts:263 sessionEnv` → `claude-policy.ts agentEnv` | It inherits only an allowlist (`INHERITED_ENV`, plus `DEVOPS_INHERITED_ENV` for unboxed DevOps). No `AWS_*` from the runner's own environment reaches a box. The guard test pins this. |
| Regression pins | `apps/runner/test/devops-subscription-box-snapshot.test.ts` + `fixtures/devops-subscription-box.json` | The subscription route, env, mounts and grant lines are snapshotted. The **gateway** route is pinned only by assertions in `devops-gateway-box.test.ts`, not by a snapshot. |

How Claude Code's Bedrock client (the Anthropic Bedrock SDK it bundles) builds a request:

- path `/model/${encodeURIComponent(model)}/invoke`, or `/invoke-with-response-stream` when `stream` was true;
- `model` and `stream` are removed from the body; `anthropic_version: "bedrock-2023-05-31"` is added; the
  `anthropic-beta` header value is copied into the body as `anthropic_beta: [..]`;
- with `CLAUDE_CODE_SKIP_BEDROCK_AUTH=1` it signs nothing and sends no `authorization`. `ANTHROPIC_BEDROCK_BASE_URL`
  replaces `https://bedrock-runtime.<region>.amazonaws.com`;
- non-streaming responses are Anthropic message JSON. Streaming responses are AWS event-stream frames whose `chunk`
  payload is `{"bytes":"<base64 of one Anthropic stream event JSON>"}`.

The builder confirms these points with the real binary (step 6 of section 5). Where the binary differs, the binary wins
and the report's choices below say what to switch to.

## 3. Options compared

| | A. Placeholder credential in the box, the route re-signs | B. Box skips its own auth; route checks a per-session bearer, filters, signs SigV4 or adds the Bedrock API key (**recommended**) | C. Hand the box a short-lived STS credential scoped to InvokeModel |
|---|---|---|---|
| Credential in the box | A fake `AWS_ACCESS_KEY_ID`/secret. It looks like a credential to every scanner, and the guard test gets noisy | None | A real one (short-lived but real). Breaks the card's constraint |
| Request filter and audit | Yes (the route re-signs after the filter) | Yes | No: the box could call Bedrock directly |
| Refresh | Runner side | Runner side, per request | Needs STS and a refresh inside the box |
| Fits the existing machinery | Needs the SDK to sign towards the route, then the route to strip and re-sign | Same shape as the gateway route plus one signing hook | New path |

**B** is chosen. It is the GWP-443 plan. A and C are rejected.

Where temporary credentials come from (the planner's open question):

| | B1. Re-read the stored Bedrock credential per request (**recommended**) | B2. A runner-side AWS credential source (profile, SSO, `credential_process`, assume-role) |
|---|---|---|
| Meets AC 4 | Yes. When the workstation owner (or the organization) saves a new key or session token, the next request uses it without a restart | Yes, and it rotates automatically |
| Scope | Small: one getter | New credential types, a new UI, reads of `~/.aws` (the sandbox deny-list already blocks it for agents), STS calls |
| Risk | None new | A large new surface. It is outside this card |

**B1** is chosen. B2 goes to the backlog as a suggestion ("Bedrock: automatic AWS credential source (profile, SSO or
assume-role) for rotating temporary keys").

## 4. Design

### 4.1 Shared rule (packages/shared)

- `runtimes.ts`: `DEVOPS_BOX_BACKENDS = ['gateway', 'bedrock']`. Update its doc comment: Bedrock is signed by the
  runner's route outside the box; Vertex is still refused. Also update the comments of `devopsWorkProblem` and
  `backendRoleRefusal` that say "a gateway".
- Nothing else. For DevOps on `bedrock:…`, `claudeBackendRoleProblem` returns null. `devopsWorkProblem` returns null for
  `box` and `outer`, and keeps refusing `scan` and `prep` with the three guarantees (the same as the gateway).
  `vertex:…` is unchanged. The CEO and the other roles are unchanged.
- Merge note: GWP-519 also edits `runtimes.ts` (the opencode refusals). The conflict is textual only. Keep both sides.

### 4.2 The Bedrock model credential (apps/runner/src/box/launch.ts)

```ts
/** AWS key material, read by the runner per request (never put into a box). */
export type BedrockKeys =
  | { bearerToken: string }
  | { accessKeyId: string; secretAccessKey: string; sessionToken?: string };

export type ModelCredential =
  | …existing kinds unchanged…
  | {
      kind: 'bedrock';
      region: string;                 // fixed for the session (it names the host and the signing scope)
      baseUrl?: string;               // a VPC endpoint or a Bedrock-compatible gateway; else https://bedrock-runtime.<region>.amazonaws.com
      model: string;                  // the plain model id (`bk.model`); it limits allowPaths
      source: 'org' | 'workstation';
      /** Re-read on every request (AC 4): a key or session token saved again during the shift is used at once. Null: none. */
      keys: () => BedrockKeys | null;
    };

export const BEDROCK_MODEL_ROUTE = '/bedrock';
export const BEDROCK_ANTHROPIC_VERSION = 'bedrock-2023-05-31';
```

Add `bedrockModelCredential(cfg: BackendConfig, model: string, reread: () => BackendConfig | undefined)`, beside
`gatewayModelCredential`. It takes `region` and `baseUrl` from the credential at session start. `keys()` calls
`reread()` and returns `{ bearerToken }` when that field is set, otherwise `{ accessKeyId, secretAccessKey,
sessionToken? }`, otherwise null. It ignores a changed region or baseUrl, because the route's host and scope are fixed
for the session (a region change needs a new shift; say so in RUNNER.md).

`modelProxyPlan`: `if (cred.kind === 'bedrock') return bedrockProxyPlan(cred, nonce, o);` goes next to the gateway line.

```ts
function bedrockProxyPlan(cred, nonce, o): ModelProxyPlan {
  const upstream = (cred.baseUrl?.trim() || `https://bedrock-runtime.${cred.region}.amazonaws.com`).replace(/\/+$/, '');
  // http(s) check as gatewayProxyPlan; basePath = new URL(upstream).pathname without the trailing slash
  const id = encodeURIComponent(cred.model);              // exactly what the SDK puts in the path (':' -> %3A)
  const bearer = `sk-ant-br-box-${nonce}`;
  return {
    bearer,
    route: {
      prefix: BEDROCK_MODEL_ROUTE,
      upstream,
      allowPaths: [`${basePath}/model/${id}/invoke`, `${basePath}/model/${id}/invoke-with-response-stream`],
      requestFilter: anthropicRequestFilter({ serverTools: o.serverTools ?? 'none', dialect: 'bedrock', ...capture }),
      ...(o.observe ? { observe: o.observe } : {}),
      headers: {},
      bearer,
      signRequest: bedrockSigner(cred),                   // 4.3
      // the default AWS host is public https; a workstation's own VPC endpoint may be private, an organization's may not
      ...(cred.source === 'org' ? { orgSourced: true } : cred.baseUrl ? { allowPrivateUpstream: true } : {}),
    },
    env: {
      CLAUDE_CODE_USE_BEDROCK: '1',
      CLAUDE_CODE_SKIP_BEDROCK_AUTH: '1',
      AWS_REGION: cred.region,
      AWS_EC2_METADATA_DISABLED: 'true',
      // the route admits only this session's bearer; Bedrock auth is skipped, so the box sends it as a custom header
      ANTHROPIC_CUSTOM_HEADERS: `x-api-key: ${bearer}`,
    },
    baseUrlEnv: ['ANTHROPIC_BASE_URL', 'ANTHROPIC_BEDROCK_BASE_URL'],
  };
}
```

- `ModelProxyPlan` gets an optional `baseUrlEnv?: readonly string[]`. `boxedClaudeEnv` sets the route URL on each name
  it lists; the default is `['ANTHROPIC_BASE_URL']`. With the default, the subscription and gateway output is
  byte-identical (the snapshot test proves it). Do not move the Bedrock URL into `plan.env`: the bridge port is known
  only in `boxedClaudeEnv`.
- `count-tokens` is deliberately **not** in `allowPaths`. Its body wraps the request as a JSON string
  (`{"input":{"invokeModel":{"body":"…"}}}`), which the filter would have to unwrap. A 403 there is safe: Claude Code
  estimates locally. If the real-binary run (section 5, step 6) shows a session failing without it, add it with a
  filter that `strictParse`s the inner string and runs the same Bedrock body check. Do not forward it unfiltered.
- A model named by an ARN (an application inference profile, `…/…`) has `%2F` in the path, and `safeRoutePath`
  refuses that. `boxModelMissing` refuses it plainly ("the safety box carries Bedrock model and inference profile ids,
  not ARNs, for now"). Do not relax `safeRoutePath`.
- Bearer header fallback: if the real binary does not send `ANTHROPIC_CUSTOM_HEADERS` on Bedrock, drop
  `CLAUDE_CODE_SKIP_BEDROCK_AUTH` and set `AWS_BEARER_TOKEN_BEDROCK = bearer` (the per-session nonce, not a credential).
  Claude Code then sends `authorization: Bearer <nonce>`, which the route checks and replaces in the same way. Record
  which one was used in RUNNER.md.
  Superseded by GWP-560: the fallback is `ANTHROPIC_AUTH_TOKEN` with skip-auth kept; `AWS_BEARER_TOKEN_BEDROCK` is never put in a box.

### 4.3 The signing hook (apps/runner/src/sandbox/egress-proxy.ts)

Add to `EgressRoute`:

```ts
/**
 * GWP-521: the upstream auth headers computed over the exact request sent (after the filter): AWS SigV4, or a bearer
 * read per request. Null: no credential here (503). Applied last, over `strictStringify(body)`; filtered routes only.
 */
signRequest?: (r: { method: string; url: URL; body: Buffer; headers: Record<string, string> }) => Record<string, string> | null;
```

- In `filterRequest`, after `content-length`/`accept-encoding` are set and before `observe.request`:
  `const extra = route.signRequest?.({ method: req.method ?? 'POST', url: target, body, headers: out })`. A null result,
  or a throw, gives `fail: 503, text: 'no credential for the model on this computer'`. Never put the error text in the
  response or the log. Merge the returned headers into `out` with lower-case names.
- `startEgressProxy` throws when a route has `signRequest` but no `requestFilter` (fail closed: a signed route always
  gets the rebuilt body).
- The unfiltered branch (:496-501) does not call `signRequest`.

`bedrockSigner(cred)` in `box/launch.ts` (or a small `box/bedrock-sign.ts`):

```ts
(r) => {
  const k = cred.keys();
  if (!k) return null;
  if ('bearerToken' in k) return { authorization: `Bearer ${k.bearerToken}` };
  return pick(signV4({
    method: r.method,
    host: r.url.host,                      // exactly what the proxy sends as Host (no default port)
    path: uriEncode(r.url.pathname, true), // SigV4 for non-S3 services: encode the wire path once more (%3A -> %253A)
    payloadHash: sha256hex(r.body),
    region: cred.region, service: 'bedrock',
    accessKeyId: k.accessKeyId, secretAccessKey: k.secretAccessKey,
    ...(k.sessionToken ? { sessionToken: k.sessionToken } : {}),
    now: new Date(),
  }), ['authorization', 'x-amz-date', 'x-amz-content-sha256', 'x-amz-security-token']);
}
```

- Pass no other headers into `signV4`: only `host` and the `x-amz-*` headers are signed. That way, `content-type`,
  `accept` or `user-agent` changes from the client cannot break the signature.
- **Trap: double encoding.** The wire path keeps `%3A`. The canonical URI must be `%253A`. That is the rule for every
  AWS service except S3, and the S3 signer's caller does not do it for S3. Without it, every model id with `:` (for
  example `…-v1:0`) fails with `SignatureDoesNotMatch`.
- `signV4` itself needs no change (S3 keeps working).

### 4.4 The Bedrock filter variant (apps/runner/src/box/model-filter.ts)

`anthropicRequestFilter({ …, dialect?: 'anthropic' | 'bedrock' })`. The default `'anthropic'` must not change in any
way (the subscription and gateway routes use it).

For `'bedrock'`:

- Top keys: the same list **without** `model` and `stream`, **plus** `anthropic_version` (required, exactly
  `bedrock-2023-05-31`) and `anthropic_beta` (optional, an array of strings). `NEVER.keys` is still checked first.
- `anthropic_beta[]` goes through the same beta rule as the header: `NEVER.beta` → refuse; listed (`L.betas`, plus
  `webSearchBetas` with web search) → keep; anything else → strip (record it in `ev.betas.stripped`). Return a **new**
  body object with the filtered array (drop the key when it is empty). Do not mutate the parsed value in place.
- Headers: the same allowlist, but do not forward `anthropic-beta` and `anthropic-version` (the betas are in the
  body). `x-amzn-bedrock-*` (guardrail, trace) is not listed, so it is dropped.
- Everything else (messages, blocks, tools, `NEVER`) uses the shared checks, unchanged. `LISTS` stays one literal
  constant (B6). Put the Bedrock key differences in a second literal next to it, also checked by `listsAgainstNever`.

### 4.5 The ledger (apps/runner/src/box/model-ledger.ts)

- Pull `onEvent` out of `sseSink` into `private eventHandler(): (e: Record<string, unknown>) => void` (with its own
  `key`, `model` and `blocks`). `sseSink` behaves exactly as before.
- Add `eventStreamSink()`, used when `content-type` includes `application/vnd.amazon.eventstream`. It buffers bytes and
  reads frames: a 12-byte prelude (total length u32 BE, headers length u32 BE, prelude CRC), the headers (name length
  u8, name, type u8; type 7 is a string with a u16 BE length; skip the other types by their sizes), the payload, and a
  4-byte CRC. For `:message-type` = `event` and `:event-type` = `chunk`, it parses the payload JSON, base64-decodes
  `bytes`, `JSON.parse`s the result and passes it to the handler. Exceptions and unknown events are ignored. A frame
  longer than `EVENT_CAP`, or a bad length, drops the buffer and the sink stops (an observer never breaks the pipe; the
  CRC is the client's job).
- The non-streaming Bedrock response is Anthropic message JSON, so `onJsonBody` covers it.
- Status handling is unchanged: 401 is an auth failure, and 429 is a limit with the default of 5 minutes (as for the
  gateway). An expired AWS token is a **403** (`ExpiredTokenException`) and is deliberately not an auth failure, so the
  session survives until the owner saves a fresh credential (AC 4).
- Never record request headers or credentials: the observer sees bodies and response headers only (as today).

### 4.6 Claude adapter (apps/runner/src/adapters/claude-code.ts)

- `boxCredential(input, bk)`: for `bk.backend === 'bedrock'`, return
  `bedrockModelCredential(cfg, bk.model, () => this.host.providers?.getBackend('bedrock', input.orgId, input.account))`.
  Keep the start-time `BackendConfig` on `BackendSession` (add `config: BackendConfig`) so the region and baseUrl come
  from it, not from `bk.env`. Vertex still throws with today's text (GWP-522 lifts it).
- `boxModelMissing(agent)`: use `DEVOPS_BOX_BACKENDS.includes(b.backend)` instead of `!== 'gateway'`. For Bedrock,
  also refuse a model with `/` (the ARN case above).
- The env lines that both `startBoxedSession` (:2121-2129) and `startMacBoxedSession` (:2398-2405) repeat: extract them
  into one exported pure function, `boxedModelEnv(cmdEnv, plan, port, bk?)`, and call it from both places. It is the
  seam for the guard test. The behaviour stays identical: delete `ANTHROPIC_API_KEY` and `CLAUDE_CODE_OAUTH_TOKEN`, add
  the pins, apply `plan.env`. As a last step it also deletes any `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`,
  `AWS_SESSION_TOKEN`, `AWS_BEARER_TOKEN_BEDROCK`, `AWS_PROFILE`, `AWS_SHARED_CREDENTIALS_FILE`, `AWS_CONFIG_FILE`,
  `AWS_WEB_IDENTITY_TOKEN_FILE` and `AWS_CONTAINER_*` (defence in depth; none should be there).
- `devopsBackendUnboxed`, the start check at :1721, `backendSession`, `backendProcessEnv` and the Vertex key file: **no
  change**. A boxed Bedrock session writes no key file (only Vertex does that, and only unboxed).
- macOS: `startMacBoxedSession` goes through the same `modelProxyPlan` and `boxedClaudeEnv`, so it is covered. Unit
  tests only; there is no Mac.

### 4.7 Server and web

No logic change: everything follows the shared rule. Update the doc comment at `apps/server/src/commands/agents.ts:271`
("the roles that work with the owner's own login" now means the CEO; DevOps runs on a gateway or Bedrock in the box).
Check `apps/server/src/sessions/offer.ts:78` for a hard-coded DevOps-on-Bedrock rule and align its comment.

### 4.8 Docs (in this card's build)

- `docs/RUNNER.md`: "Claude Code on Bedrock, Vertex AI or a gateway" (:1935: DevOps runs on a gateway or Bedrock in the
  box; the route checks a per-session bearer, filters, signs SigV4 or adds the Bedrock API key outside the box; the
  credential is re-read per request; the region is fixed per shift; ARN model ids are not carried yet; count-tokens is
  not forwarded), the role table row (:2005), the GWP-443 summary (:4241, :4246).
- `apps/web/src/help/articles/devops-and-hygiene.md:42`: Bedrock moves from refused to allowed.
- `packages/shared/src/models/backends.ts:93` `dataNote`: add "A DevOps engineer's requests go through this
  workstation's runner, which signs them; the credential never enters its safety box."
- The GWP-443 design doc: mark step 6 "Bedrock: done (GWP-521)". GWP-520 edits the same docs, so expect a textual
  merge.
- What's new: one entry, following `apps/web/src/whats-new/entries/2026-12-22-devops-runtime-refusals.md`.

## 5. Tests (unit only; real-bwrap and real-binary tests skip without bubblewrap or `claude`, as `devops-box-runner-built` does)

1. **Regression first (AC 7), on the base commit before any edit:** extend `devops-subscription-box-snapshot.test.ts`
   with a `gateway` entry in `routes` (`{kind:'gateway', baseUrl:'http://127.0.0.1:4000/llm', token:'gw-REAL',
   authStyle:'bearer', source:'workstation'}`, plus an `org` x-api-key one). Regenerate the fixture with
   `AOM_WRITE_BOX_SNAPSHOT=1` **before** touching `launch.ts`, commit it, and then never regenerate it. The
   subscription keys of the fixture must not change.
2. **Shared** (`devops-guarantees.test.ts`, `role-guarantees.test.ts`): DevOps on `bedrock:…` → null; `vertex:…` is
   still refused with the three guarantees; `devopsWorkProblem('claude-code','bedrock:m', 'box'|'outer')` → null, and
   `'scan'|'prep'` refused; the CEO and the tester are unchanged.
3. **Runner role and routing** (`devops-gateway-box.test.ts` "role check", `devops-guard-matrix.test.ts`,
   `claude-backends.test.ts:359`, `workstation-override.test.ts`): move Bedrock from the refused row to the gateway's
   row (box, outer and held allowed; scan and prep refused). Vertex, Gemini and Codex stay as they are.
4. **SigV4 known answer** (new `bedrock-route.test.ts`). These were computed here with an independent implementation,
   which reproduces the AWS SigV4 test-suite values `post-vanilla` `5da7c1a2…5d6b` and `get-vanilla` `5fa00fa3…bf31`.
   Keys `AKIDEXAMPLE` / `wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY`, time `2015-08-30T12:36:00Z`, region `us-east-1`,
   service `bedrock`, POST to host `bedrock-runtime.us-east-1.amazonaws.com`, wire path
   `/model/us.anthropic.claude-haiku-4-5-20251001-v1%3A0/invoke`, body
   `{"anthropic_version":"bedrock-2023-05-31","max_tokens":10,"messages":[{"role":"user","content":"hi"}]}`:
   - canonical URI `/model/us.anthropic.claude-haiku-4-5-20251001-v1%253A0/invoke`;
     payload SHA-256 `b656fa06254d7d3fb2f9a2995f5faaf841ad5f5b5d64bd8365758def3c70eee5`;
   - without a session token: `SignedHeaders=host;x-amz-content-sha256;x-amz-date`,
     `Signature=3363f81ffb719ccb517e199593ee2ab101c4d8af5b0b63750de2eecfe66cb9c5`;
   - with session token `SESSIONTOKENEXAMPLE`: `SignedHeaders=host;x-amz-content-sha256;x-amz-date;x-amz-security-token`,
     `Signature=3703bfde15f6eb6407b02eaaa913bce2b1c0229c86326c9a55127fb0fcf21d8e`.
   Drive `bedrockSigner` with a fixed clock (inject `now`, or use `vi.setSystemTime`). Also a bearer-key case:
   `authorization: Bearer <key>`, no `x-amz-*`.
5. **Route through the proxy, against a fake upstream on localhost** (the `boxProxy` pattern of
   `devops-gateway-box.test.ts`; `baseUrl` = the fake, source `workstation`): 200, with the upstream seeing the signed
   `authorization` and the box's bearer gone; the wrong bearer → 401; another path (`/model/other/invoke`,
   `/model/<id>/converse`) → 403; a body with `model`, `mcp_servers` or a `NEVER` beta in `anthropic_beta` → 403 with
   nothing forwarded; an unlisted beta is stripped from `anthropic_beta`. **Streaming:** the fake answers
   `invoke-with-response-stream` with a few hand-built event-stream frames (build them in the test helper with
   `zlib.crc32` or a tiny CRC32), and the client receives exactly the same bytes. The ledger then shows the usage and
   one `proxy:requested` entry for a Bash `tool_use` in the stream.
6. **Refresh (AC 4):** `keys` returns A, then null, then B, all on the same route and bearer with no restart. Request 1
   is signed with `Credential=AKID_A/…`, request 2 gets 503 and nothing is forwarded, request 3 has
   `Credential=AKID_B/…` and `x-amz-security-token` B. Also an adapter-level case: with the store stubbed,
   `boxCredential(…).keys()` reflects a re-saved credential.
7. **Guard test (AC 2)**, with sentinel values (`AKIASENTINEL0000`, `SENTINEL-SECRET-…`, `SENTINEL-SESSION-…`,
   `SENTINEL-BEARER-…`). (a) Unit: build `bk` from `backendProcessEnv` and the plan, then `boxedModelEnv`; also take
   `launchInHarnessSandbox(…).command` (args and env) and the written settings and launch files. `JSON.stringify` of
   each contains no sentinel, and no key of the env matches `^AWS_(ACCESS|SECRET|SESSION|BEARER|PROFILE|SHARED|CONFIG|WEB_IDENTITY|CONTAINER)`.
   Also set the sentinels in `process.env` for the test to prove nothing is inherited. (b) Real bwrap (skip without
   it): launch the inner and the outer box with a fake `claude` script as the bin. The script writes
   `/proc/self/environ`, its `$@`, and `grep -rIl -e <each sentinel>` over `/` (skipping `/proc`, `/sys`, `/dev`) to
   stdout. Assert that no sentinel and no grep hit appears. "Box roots" means everything the box can read, so searching
   from `/` inside the box covers every bind (`boundDirsOf`) and the fd grants.
8. **Ceiling hold (AC 5):** in the guard matrix, a Bedrock DevOps agent gets the same verdicts as the subscription for
   `box` and `held`. Also a unit test: for a Bedrock outer box, the guard config and settings hook (`guardConfigFor`,
   the `aom devops-guard` PreToolUse hook in the box settings) equal the subscription's, the model being the only
   input that differs. That is the outer box's per-command check. The inner box has no route out except
   `aom devops-outside`, which the runner holds.
9. **Opt-in real binary** (`claude-backend-real.test.ts` pattern, `AOM_CLAUDE_REAL_BIN`): the real `claude` in the
   inner box with the Bedrock env, against a fake Bedrock upstream behind the route. It captures the path, the headers
   (is the bearer `x-api-key` present?) and the body keys, and confirms what section 2 says about the SDK. If it
   differs, apply the fallbacks in 4.2.
10. Existing suites pass unchanged: `devops-box-runner-built`, `claude-guard`, `devops-guard*`, `model-route`,
    `egress-hardening`, `storage-s3-sign`, `claude-backends` (unboxed Bedrock env unchanged), `opencode-devops-box`.

Left to the tester or owner (not unit): one DevOps shift on a real Bedrock account (a command and a model call,
streamed). Nobody on this workstation has an AWS account.

## 6. Acceptance criteria → design

| AC | Covered by |
|---|---|
| 1 DevOps hired and started on Bedrock, no refusal in the dialog, server or runner | 4.1 (`DEVOPS_BOX_BACKENDS`), 4.6 (`boxCredential`, `boxModelMissing`); tests 2, 3 |
| 2 No AWS credential in the box env, argv or files | 4.2 (box env holds a nonce only), 4.6 (`boxedModelEnv` + strip), no key file; test 7 (unit and real bwrap) |
| 3 Model calls succeed end to end, streaming included | 4.2, 4.3 (signing), 4.4 (filter), 4.5 (ledger); proxy pipes responses unchanged; tests 4, 5, 9; manual on a real account |
| 4 Short-lived credentials refreshed without restarting the box | `keys()` re-read per request (B1); 403 expiry not an auth failure; test 6 |
| 5 Command above the ceiling held on Bedrock | Routing via the shared rule, inner-box hold, outer-box hook unchanged; test 8 |
| 6 Existing and new guard tests pass | tests 7, 10 |
| 7 Subscription box and gateway route unchanged | `dialect` default, `baseUrlEnv` default, `signRequest` only on the Bedrock route; test 1 (snapshot taken first) |
| 8 Other roles on Bedrock keep working | Unboxed path (`backendSession`, `backendProcessEnv`) untouched; `claude-backends.test.ts` unchanged |

## 7. Risks

- **R1 Signature mismatch on real AWS** (double encoding, Host with a port, a VPC endpoint host). Covered by the known
  answer (test 4) and by signing only `host` and `x-amz-*`. A VPC endpoint is signed for its own host with the
  `bedrock` scope, which AWS accepts for `bedrock-runtime` interface endpoints. Manual check on a real account.
- **R2 Claude Code drift** (bearer header, count-tokens, body keys). Test 9 detects it; 4.2 says what to switch to. A
  refused request fails closed (403); it is never forwarded unfiltered.
- **R3 Audit gap.** Without the event-stream sink, Bedrock DevOps shifts would carry no `proxy:requested` audit. Test 5
  pins it.
- **R4 Throttling as a limit.** A Bedrock 429 parks like a gateway's (default 5 minutes). This is the existing gateway
  behaviour; it is kept and documented.
- **R5 Logging.** `signRequest` errors give a fixed text. The deny log line has the path (model id) only. The proxy
  never logs headers. Credentials stay in the redaction registry, as today.
- **R6 Overlaps.** GWP-522 (same group, next) reuses `signRequest` or `dynamicHeaders`, `baseUrlEnv` and the
  `boxModelMissing` change. GWP-519 and GWP-520 have textual conflicts in `runtimes.ts` and the docs.

## 8. Recommendation

Build option B with the per-request re-read (B1), in this order: snapshot (test 1) → shared rule → signing hook and
signer (known answer) → filter variant → ledger event-stream sink → plan and adapter wiring (`boxedModelEnv`) → guard
and refresh tests → docs. The change is large: the security-relevant proxy and box code, and more than 200 lines.
