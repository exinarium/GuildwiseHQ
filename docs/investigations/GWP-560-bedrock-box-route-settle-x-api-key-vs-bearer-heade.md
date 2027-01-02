# GWP-560: Bedrock box route: settle the x-api-key vs bearer header, run the bwrap/socket tests on devbox

Design for the build. Base: `development` at `081e77a82` (GWP-521 merged). GWP-522 is not merged yet: its branch was read at
`962bd36b1` (see "Assumptions about unlanded dependencies"). Scope: item 2 of the parent card (GWP-546). Item 1 (the Vertex
us/eu host) is GWP-559 and item 3 (an automatic AWS credential source) is GWP-561. This card does not touch either.

## 1. The question

The box's Claude Code reaches the runner's Bedrock route (`/bedrock`) with `CLAUDE_CODE_USE_BEDROCK=1`,
`CLAUDE_CODE_SKIP_BEDROCK_AUTH=1` and `ANTHROPIC_BEDROCK_BASE_URL` pointing at the route. It holds no AWS credential, only a
per-session bearer (`sk-ant-br-box-<nonce>`). GWP-521 sends that bearer as `x-api-key` through `ANTHROPIC_CUSTOM_HEADERS` and
left one question open (design GWP-521, section 4.2): does the real Claude Code binary send that header on the Bedrock route?
If it does not, a fallback applies. This card must:

1. find out, with the real binary, which header arrives, and record it with the binary version;
2. make the Bedrock route accept exactly that header, strip it and SigV4-sign the forwarded request outside the box;
3. keep refusing or stripping every other credential header;
4. get the bwrap plus Unix-socket tests run on devbox by the owner, with the output attached;
5. keep every AWS credential out of the box.

## 2. Findings

### 2.1 What is in the code today (development `081e77a82`)

| Piece | Where | State |
|---|---|---|
| Box env of the Bedrock route | `apps/runner/src/box/launch.ts:357` `bedrockProxyPlan` | `CLAUDE_CODE_USE_BEDROCK=1`, `CLAUDE_CODE_SKIP_BEDROCK_AUTH=1`, `AWS_REGION`, `AWS_EC2_METADATA_DISABLED=true`, `ANTHROPIC_CUSTOM_HEADERS: x-api-key: <bearer>`; `baseUrlEnv` = `ANTHROPIC_BASE_URL`, `ANTHROPIC_BEDROCK_BASE_URL` |
| Bearer admission | `apps/runner/src/sandbox/egress-proxy.ts:529-536` | **Any route** accepts the bearer from `x-api-key` **or** `authorization: Bearer` (`x-api-key` is read first; a wrong `x-api-key` with a right Bearer is a 401). Timing-safe compare. No per-route choice of header. |
| Stripping of client credentials | `egress-proxy.ts:539` | `authorization`, `x-goog-api-key`, `x-api-key`, `api-key`, `cookie` are deleted from the unfiltered header set. On a filtered route (Bedrock) the upstream header set is **rebuilt** by the filter (`model-filter.ts:222 filterHeaders`): only `content-type`, `accept`, `user-agent`, `x-app` and `x-stainless-*` pass (the Bedrock dialect also drops `anthropic-version` and `anthropic-beta`). The signer's `authorization`, `x-amz-date`, `x-amz-content-sha256` and `x-amz-security-token` are added last (`egress-proxy.ts:433-442`). |
| Signer | `launch.ts:146 bedrockSigner` | SigV4, service `bedrock`, signs `host` and `x-amz-*` only, double-encoded canonical path; a Bedrock API key goes upstream as `authorization: Bearer <key>`. Known-answer tests in `test/bedrock-route.test.ts`. |
| Box env assembly | `apps/runner/src/adapters/claude-code.ts:138 boxedModelEnv` | Deletes `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, and `ANTHROPIC_AUTH_TOKEN` (through `boxedBackendSessionEnv`), **then** applies `plan.env`, **then** deletes every name in `BOX_CLOUD_CREDENTIAL_ENV`, **`AWS_BEARER_TOKEN_BEDROCK` included**. |
| bwrap tests | `test/bedrock-box-guard-real.test.ts` | (a) Stand-in `claude` in the inner and the outer box: no sentinel credential in env, argv or any readable file. Skipped without bwrap. (b) Opt-in real binary (`AOM_CLAUDE_REAL_BIN`), against a fake Bedrock behind the route. It asserts the fake saw a SigV4 request and no `x-api-key`, but it **cannot tell which header the box sent**: the proxy accepts either and strips both before the fake sees anything. |
| Socket tests | `test/bedrock-route.test.ts:506 boxProxy` | The proxy on a Unix socket against a fake Bedrock; the client sends only `x-api-key`. |

### 2.2 What the real binary sends (vendor documentation)

I could not run the binary: my design sandbox refuses it, and bwrap cannot nest here. The current Claude Code documentation is
explicit about the Bedrock gateway route
([Connect Claude Code to an LLM gateway, "Route to a cloud provider through a gateway"](https://code.claude.com/docs/en/llm-gateway-connect.md),
[gateway compatibility guide](https://code.claude.com/docs/en/llm-gateway-protocol)):

- "The skip-auth variables ... tell Claude Code not to sign requests with the cloud provider's credentials, since the gateway
  holds those. If the gateway also needs its own token ... **add `ANTHROPIC_AUTH_TOKEN`** after the block. Claude Code sends it
  to the gateway as an **`Authorization: Bearer`** header. **For a credential in a different scheme or header, use
  `ANTHROPIC_CUSTOM_HEADERS` instead.** Keep the skip-auth variable set either way, since without it Claude Code removes any
  `Authorization` header that `ANTHROPIC_AUTH_TOKEN`, an `apiKeyHelper`, or `ANTHROPIC_CUSTOM_HEADERS` would add."
- "Leave `AWS_BEARER_TOKEN_BEDROCK` unset when the gateway issues its own credential. If you set it, Claude Code sends that
  Amazon Bedrock API key as the `Authorization` header instead of your gateway token, even with
  `CLAUDE_CODE_SKIP_BEDROCK_AUTH` set."
- "If your developers set `ANTHROPIC_CUSTOM_HEADERS`, those headers appear on requests as well. With company sign-in, Claude
  Code drops a custom `Authorization` or `x-api-key` header." (No company sign-in in the box.)
- A Bedrock-format gateway also gets best-effort startup traffic, which it may reject: `GET /inference-profiles?type=SYSTEM_DEFINED`
  and, for an inference-profile model, `GET /inference-profiles/{profile}`. The `count-tokens` path is optional.

Cloudflare's and Portkey's Bedrock guides use the same pairing (`CLAUDE_CODE_SKIP_BEDROCK_AUTH` with the gateway key in
`ANTHROPIC_CUSTOM_HEADERS`).

**Expected result:** the GWP-521 configuration (skip-auth plus `ANTHROPIC_CUSTOM_HEADERS: x-api-key: <bearer>`) sends
`x-api-key`. That is documented, not yet observed. The devbox run (section 5) turns it into an observation with a version
number.

### 2.3 The GWP-521 §4.2 fallback, as written, does not work

GWP-521 §4.2 says: if the custom header is not sent, drop `CLAUDE_CODE_SKIP_BEDROCK_AUTH` and set
`AWS_BEARER_TOKEN_BEDROCK = <bearer>`. That fails three ways:

1. **It is stripped.** `boxedModelEnv` applies `plan.env` and then deletes `AWS_BEARER_TOKEN_BEDROCK`
   (`BOX_CLOUD_CREDENTIAL_ENV`). The box would send no header, and every call would get a 401.
2. **It breaks the guard.** Both guard tests (`bedrock-route.test.ts` "the guard", `bedrock-box-guard-real.test.ts`) fail on
   any env name that matches `^AWS_(…|BEARER|…)`. An exception would weaken the rule "no AWS credential name in a box".
3. **It is the path the vendor tells gateways to avoid** (quoted above). Without skip-auth, Claude Code also runs its AWS
   auth path inside the box.

## 3. Options compared

| | A. Keep `x-api-key` (custom header); the route accepts only `x-api-key` | B. Fallback: `ANTHROPIC_AUTH_TOKEN = <bearer>` with skip-auth kept; the route accepts only `authorization: Bearer` | C. GWP-521 fallback: `AWS_BEARER_TOKEN_BEDROCK = <bearer>`, no skip-auth | D. Send both (as GWP-522's Vertex route does); the route accepts either |
|---|---|---|---|---|
| Vendor support | Documented ("a credential in a different header: `ANTHROPIC_CUSTOM_HEADERS`") | Documented (the primary Bedrock-gateway recipe) | Documented as the thing to avoid behind a gateway | Works, but nothing is settled |
| Credential names in the box | None (`ANTHROPIC_CUSTOM_HEADERS`) | None (`ANTHROPIC_AUTH_TOKEN`, the gateway route's own placeholder) | `AWS_BEARER_TOKEN_BEDROCK`: needs a guard exception and an exception in `boxedModelEnv` | None |
| Fits "accept exactly that header" (card) | Yes | Yes | Yes | No |
| Change size | Route option plus tests | One env line plus the same route option | Guard exceptions plus env-order changes | None |

**Recommendation:** A as the shipped mode, B as the fallback, built and unit-tested together behind one constant, so the
devbox result only picks the mode. **C is withdrawn** (this replaces the fallback text of GWP-521 §4.2; the architect owns
that change, as the card's constraint asks). D does not settle anything and is rejected for Bedrock. Vertex keeps D under
GWP-522 (see section 8).

## 4. Design

### 4.1 One switch for the box's bearer header (`apps/runner/src/box/launch.ts`)

```ts
/** GWP-560: which header the boxed Claude Code puts its Bedrock route bearer in (settled on devbox; see docs/RUNNER.md). */
export type BedrockBoxAuth = 'x-api-key' | 'bearer';
export const BEDROCK_BOX_AUTH: BedrockBoxAuth = 'x-api-key';

export interface ModelRouteOptions {
  …existing…
  /** GWP-560 test hook: the Bedrock bearer header (default `BEDROCK_BOX_AUTH`). Never set by production callers. */
  bedrockAuth?: BedrockBoxAuth;
}
```

In `bedrockProxyPlan`:

```ts
const auth = o.bedrockAuth ?? BEDROCK_BOX_AUTH;
route: { …unchanged…, bearer, bearerHeader: auth === 'bearer' ? 'authorization' : 'x-api-key' },
env: {
  CLAUDE_CODE_USE_BEDROCK: '1',
  CLAUDE_CODE_SKIP_BEDROCK_AUTH: '1',          // kept in both modes (vendor: without it the Authorization header is removed)
  AWS_REGION: cred.region,
  AWS_EC2_METADATA_DISABLED: 'true',
  ...(auth === 'bearer'
    ? { ANTHROPIC_AUTH_TOKEN: bearer }          // sent as `authorization: Bearer <bearer>`
    : { ANTHROPIC_CUSTOM_HEADERS: `x-api-key: ${bearer}` }),
},
```

- `boxedModelEnv` needs **no change**. It deletes the inherited `ANTHROPIC_AUTH_TOKEN` *before* it applies `plan.env`, so the
  plan's placeholder survives, exactly as on the gateway route (`gatewayProxyPlan` already ships `ANTHROPIC_AUTH_TOKEN: bearer`).
  No `AWS_*` name is added, so the guard list and the guard tests stay as they are.
- Update the doc comment of `bedrockProxyPlan` (it says "sends the session's bearer as `x-api-key`") to name the switch.

### 4.2 Exactly one bearer header per route (`apps/runner/src/sandbox/egress-proxy.ts`)

Add to `EgressRoute`:

```ts
/**
 * GWP-560: the one header the session's bearer must arrive in. Unset: `x-api-key` or `authorization: Bearer` (as before; the
 * Anthropic, gateway and Vertex routes). Set: only that header is read, and a request that also carries the other one is
 * refused (401). Never sent upstream either way.
 */
bearerHeader?: 'x-api-key' | 'authorization';
```

Replace the admission block (`:529-536`) with a small pure helper, so it can be unit-tested without a socket:

```ts
/** The bearer a request presents on a route, or null (refused). Header names only ever reach the log, never values. */
export function presentedBearer(route: Pick<EgressRoute, 'bearerHeader'>, h: IncomingHttpHeaders): string | null {
  const key = typeof h['x-api-key'] === 'string' ? h['x-api-key'] : undefined;
  const auth = h.authorization;
  const bearer = /^Bearer (.+)$/.exec(String(auth ?? ''))?.[1] || undefined;
  if (route.bearerHeader === 'x-api-key') return auth === undefined ? (key ?? null) : null;
  if (route.bearerHeader === 'authorization') return h['x-api-key'] === undefined ? (bearer ?? null) : null;
  return key ?? bearer ?? null;                      // unchanged behaviour
}
```

- The caller keeps the timing-safe compare and the `401 'not this session'` text, which is unchanged for the box.
- When a route with `bearerHeader` refuses, write one stderr line with **header names and the auth scheme only**, the same
  way as the existing `deny model route` line: `deny model route <prefix>: bearer expected in <x-api-key|authorization>;
  present: <comma list of x-api-key|authorization(<scheme>)|none>`. The scheme is the first word of `authorization`, cut to
  20 characters. Never log a value. The real-binary test reads this line (section 5) to report what the binary sent when it
  is not what we expect.
- Stripping after admission is unchanged: line 539 deletes the client's credential headers, the filter rebuilds the upstream
  header set from its allowlist, and the signer sets `authorization`/`x-amz-*` last.
- The default (`bearerHeader` unset) must be byte-for-byte today's behaviour. The subscription snapshot
  (`devops-subscription-box-snapshot.test.ts`, fixture never regenerated) and the gateway/Vertex tests prove it.

### 4.3 Recording the finding

- `docs/RUNNER.md` line ~1960 ("Claude Code on Bedrock, Vertex AI or a gateway") and line ~4402 ("Claude Code on Bedrock
  (GWP-521)"): replace "sends a one-session bearer (`ANTHROPIC_CUSTOM_HEADERS: x-api-key: ...`)" with the settled fact:
  "Settled on devbox (GWP-560) with Claude Code `<version>`: the box sends the bearer as `<x-api-key | authorization: Bearer>`
  (`<ANTHROPIC_CUSTOM_HEADERS | ANTHROPIC_AUTH_TOKEN>`); fallback used: `<no|yes>`. The route accepts only that header,
  refuses a request that carries the other one too, strips it, and signs the forwarded request with SigV4 outside the box.
  Startup lookups (`GET /inference-profiles…`) and count-tokens are refused (403) on purpose; Claude Code does without them."
- `docs/investigations/GWP-521-…md` §4.2, last bullet: add one line, "Superseded by GWP-560: the fallback is
  `ANTHROPIC_AUTH_TOKEN` with skip-auth kept; `AWS_BEARER_TOKEN_BEDROCK` is never put in a box." Do not rewrite the rest of that
  report.
- The card thread: the same three facts (version, header, fallback) plus the attached devbox output.
- Commit this report on the card branch (`docs/investigations/GWP-560-bedrock-box-route-settle-x-api-key-vs-bearer-heade.md`).

## 5. Tests

Unit tests run in the builder's sandbox. The two bwrap files are the **owner's devbox run** and are never marked passed from
a sandbox run.

1. **Admission helper** (new `describe` in `test/model-route.test.ts` or a new `test/route-bearer-header.test.ts`):
   `presentedBearer` for each of `bearerHeader` = unset, `'x-api-key'`, `'authorization'` × request headers {x-api-key only,
   Bearer only, both, none, `authorization: AWS4-HMAC-SHA256 …` with x-api-key, `authorization: Basic …`}. Expected:
   unset → today's results (x-api-key first, then Bearer); `'x-api-key'` → only "x-api-key only" yields a value;
   `'authorization'` → only "Bearer only" yields a value.
2. **Bedrock plan, both modes** (`test/bedrock-route.test.ts` "the Bedrock route plan"): the default plan has
   `bearerHeader: 'x-api-key'` and `ANTHROPIC_CUSTOM_HEADERS`, and no `ANTHROPIC_AUTH_TOKEN`. With `{ bedrockAuth: 'bearer' }`
   it has `bearerHeader: 'authorization'`, `ANTHROPIC_AUTH_TOKEN = plan.bearer`, no `ANTHROPIC_CUSTOM_HEADERS`, and
   `CLAUDE_CODE_SKIP_BEDROCK_AUTH: '1'` still set. In both modes, `boxedModelEnv(…)` keeps the placeholder, contains no
   `AWS_(ACCESS|SECRET|SESSION|BEARER|PROFILE|…)` name, and contains no sentinel value (extend the existing guard case to run
   once per mode).
3. **Route through the proxy, both modes** (extend `boxProxy` so `call` takes a headers object). For each mode: the expected
   header → 200, and the fake upstream sees `authorization: AWS4-HMAC-SHA256 Credential=…`, an `x-amz-date`, an
   `x-amz-content-sha256` and no `x-api-key`. The other header alone → 401, both headers → 401, none → 401, and the fake saw
   nothing for those. This is the card's test plan ("x-api-key, Bearer, both/none").
4. **Other credential headers are stripped (AC 3)**: with the right bearer, the box also sends `x-amz-security-token: BOX`,
   `x-amz-date: 19700101T000000Z`, `x-amz-content-sha256: BOX`, `proxy-authorization: Basic BOX`, `cookie: a=BOX`,
   `x-goog-api-key: BOX`, `api-key: BOX`, `x-amzn-bedrock-trace: ENABLED`. The upstream gets none of the `BOX` values. The
   `x-amz-*` it gets are the signer's, and `x-amz-security-token` is absent when the key pair has no session token. Also with a
   Bedrock API key (`bearerToken`): upstream `authorization` is `Bearer <key>`, never the box's.
5. **Defaults unchanged**: the existing gateway, subscription (snapshot) and Vertex (once GWP-522 has landed) route tests pass
   with no edit. Add one assertion that `modelProxyPlan` for `api_key`, `oauth_token`, `login` and `gateway` has no
   `bearerHeader`.
6. **Real binary on devbox** (`test/bedrock-box-guard-real.test.ts`, opt-in `AOM_CLAUDE_REAL_BIN`; skipped without bwrap):
   - Add a ClaudeCodeAdapter host test hook `bedrockAuth?: BedrockBoxAuth`, next to the existing test hooks
     (`proxyTest`, and GWP-522's `googleToken`). It is passed into `modelProxyPlan(…, { bedrockAuth })`; `registry.ts` never
     sets it.
   - Before starting, run `execFileSync(REAL, ['--version'])` **outside** the box and keep the version string.
   - Spy on `process.stderr.write` during the run to collect the proxy's `deny model route … present: …` line.
   - Case 1, **the shipped mode** (`BEDROCK_BOX_AUTH`): as today, a model reply (`BEDROCK-BOX-OK`) and a SigV4 request at the
     fake, plus `seen.length > 0`. With the strict route this proves the binary sent exactly the expected header.
   - Case 2, **the other mode** (informational, fails closed): it asserts only that nothing unsigned reached the fake (every
     `seen` request has SigV4 `authorization` and no `x-api-key`). It records whether a reply came.
   - Each case prints one line: `GWP-560 finding: claude <version>; mode <x-api-key|bearer>; reply <yes|no>; route saw
     <present: … | admitted>`.
   - Stand-in guard cases (inner and outer): also assert that the env holds the placeholder (`sk-ant-br-box-` in
     `ANTHROPIC_CUSTOM_HEADERS` for the shipped mode) and that the placeholder is the only `sk-ant-` value. This covers AC 5,
     "only the placeholder credential is visible".
7. **The owner run.** The builder raises it with `aom question` and attaches the output to the card. Run it on devbox, outside
   any agent sandbox, from `apps/runner`:
   `AOM_CLAUDE_REAL_BIN="$(command -v claude)" pnpm exec vitest run test/bedrock-box-guard-real.test.ts test/bedrock-route.test.ts --reporter=verbose`
   **Decision rule:** if case 1 passes, keep `BEDROCK_BOX_AUTH = 'x-api-key'` (fallback not used). If case 1 fails and case 2
   replied, set `BEDROCK_BOX_AUTH = 'bearer'` (fallback used), update tests 2 and 3 to the new default, and ask for **one more**
   owner run to confirm. If neither replied, stop and send it back to the architect with the output.

Left to the owner or tester, not unit: a shift on a real AWS account. Nobody here has one.

## 6. Acceptance criteria → design

| AC | Covered by |
|---|---|
| 1 Header the real binary sends documented with the binary version | Test 6 prints version, mode and outcome. 4.3 puts them in RUNNER.md and the card. |
| 2 Route accepts that header (fallback when it applies), removes it, forwarded request SigV4-signed outside the box | 4.1 (switch, fallback B), 4.2 (`bearerHeader`, existing strip and signer); tests 2, 3, 6 |
| 3 Any other credential header refused or stripped | 4.2 (other bearer header → 401), filter allowlist and signer-last (unchanged); tests 1, 3, 4 |
| 4 Real-binary bwrap/socket test passes on devbox, owner output attached | Test 6 plus the owner run (7). Never marked from a sandbox run. |
| 5 No AWS credential in a box; only the placeholder visible | No `AWS_*` credential name added (fallback C withdrawn), `boxedModelEnv` unchanged; tests 2, 6 (stand-in guard and placeholder check) |

## 7. Risks

- **R1: the binary drops the custom header.** The strict route turns that into a 401 with a named stderr line, never into an
  unsigned or unfiltered forward. Case 2 of test 6 already shows whether fallback B works, so a flip needs one more owner
  run, not a new design.
- **R2: a future Claude Code adds a second credential header** (for example `x-api-key` from an `apiKeyHelper`). With a
  strict route that is a 401 in the box, which is fail closed and visible in stderr. The box has no `apiKeyHelper`,
  `ANTHROPIC_API_KEY` or inherited `ANTHROPIC_AUTH_TOKEN` (`boxedModelEnv` deletes them), so this is not expected today.
- **R3: regression on other routes.** `bearerHeader` is opt-in and only the Bedrock plan sets it. Test 5 and the snapshot
  pin the rest. GWP-522's Vertex route sends **both** headers with the same nonce and depends on the default staying as it
  is.
- **R4: startup traffic.** `GET /inference-profiles…` is refused with a 403 at `allowPaths`, before the bearer check. The vendor
  says this is harmless. Claude's box does not pass `onDeny`, so it adds no host-approval noise.
- **R5: overlaps.** GWP-522 (same files: the `launch.ts` plan, `egress-proxy.ts` `dynamicHeaders`, the `claude-code.ts`
  host hooks): textual merges only. GWP-561 (credential source: `bedrockKeysOf`, `bedrockSigner`, `boxCredential`): this
  card does not change those functions. GWP-559 (Vertex host): no overlap in the Bedrock code.

Size: about 60 lines of product code (`launch.ts`, `egress-proxy.ts`, `claude-code.ts` hook) and about 200 of tests and docs.
It is security-relevant, but it is not large and does not cross architecture boundaries.

## 8. Follow-ups (not this card)

- Vertex (GWP-522) sends the bearer in both headers and its route accepts either. Once its own devbox run has settled which
  header arrives, it can set `bearerHeader` the same way. Note for GWP-559 or a backlog suggestion; do not do it here.

## Assumptions about unlanded dependencies

Read against GWP-522's branch at `962bd36b1`.

1. GWP-522 does not change the bearer admission block of `startEgressProxy` (`egress-proxy.ts:529-536`). It changes only
   `dynamicHeaders` (now async) and adds `RouteCredentialError`. *If wrong:* apply `presentedBearer` and `bearerHeader` to
   whatever form the block takes. The design stays the same.
2. GWP-522's Vertex route depends on the default admission (it sends `ANTHROPIC_AUTH_TOKEN` **and** `x-api-key`). *If
   wrong* (it set a strict header itself): reuse its field instead of adding `bearerHeader`, with the same semantics.
3. `boxedModelEnv` keeps deleting the inherited `ANTHROPIC_AUTH_TOKEN` before it applies `plan.env`, and applies
   `plan.env` before it strips the cloud credential names. GWP-522 only adds Google names to that list. *If wrong:* fallback
   B's placeholder could be stripped. Test 2 catches it; restore the order.
4. `ModelRouteOptions` and `modelProxyPlan(cred, upstream, o)` keep their signatures, and ClaudeCodeAdapter keeps the test-hook
   bag where GWP-522 adds `googleToken`. *If wrong:* put `bedrockAuth` wherever the hooks are passed then.
5. `bedrockProxyPlan`, `bedrockSigner` and the Bedrock filter dialect are unchanged by GWP-522 (its `model-filter.ts` change
   is the Vertex dialect). *If wrong:* re-check tests 3 and 4 against the new filter lists.
