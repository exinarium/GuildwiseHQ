# GWP-561: Bedrock box route, automatic AWS credential source (profile, SSO, assume-role)

Status: design. Target branch `development`, `apps/runner` (plus small parts of `packages/shared` and docs).
Builds on GWP-521 (landed), GWP-522 (Vertex route, not landed) and GWP-560 (Bedrock header, not landed).

## 1. Question

The Bedrock box route (GWP-521) signs each request outside the box with keys read from the sealed store. The only key
sources today are a Bedrock API key or a static access key pair, with an optional session token. To rotate temporary keys,
the owner has to paste them again. The card asks for three things:

- a credential source that the runner resolves on the host, from a named **AWS profile**, an **AWS SSO** session or an
  **assumed role**, and refreshes before expiry, so a session that runs longer than one key lifetime keeps working;
- no credential, profile file or SSO cache inside a box;
- a clear error for each failure that names the source and the owner's fix;
- static keys keep working unchanged.

Any new dependency for AWS credential resolution needs the architect's agreement. This report gives that decision (§3).

## 2. Findings (code at `081e77a82`, plus the GWP-522 branch `9710a60c4..cfa210729`)

1. **Signer path.** `bedrockModelCredential` (`apps/runner/src/box/launch.ts:124`) builds `keys: () => bedrockKeysOf(reread())`.
   `bedrockSigner` (`launch.ts:146`) calls `cred.keys()` **synchronously** on every request and either returns a bearer or
   runs `signV4` (`storage/s3-sign.ts`). `EgressRoute.signRequest` (`sandbox/egress-proxy.ts:89`) is typed synchronous. It is
   called from `filterRequest` (`egress-proxy.ts:433`), which is already `async`, so awaiting there costs nothing. A throw
   or null gives a 503 with a fixed text.
2. **GWP-522 brings the pattern we need** (branch, not landed):
   - `googleTokenSource` (`direct/google-sa.ts`) is a lazy cache. It mints on demand, keeps the token until 5 minutes before
     expiry, shares one mint between concurrent callers, does not cache a failure, and offers `invalidate()`. Because it uses
     no timer, it stays correct after the computer sleeps.
   - `dynamicHeaders` may be async. `RouteCredentialError` (egress-proxy) turns into a **502 whose text names the reason**.
   - The Vertex observer calls `invalidate()` on an upstream 401.
   - `boxCredentialReady` mints once before the box starts (fail closed with a clear start error).
   - `backendSession(..., o: { boxed })` exists.

   This card copies that pattern for AWS.
3. **Store and form.** A Bedrock credential is a flat field map (`packages/shared/src/models/backends.ts:55`, fields `region`,
   `bearerToken`, `accessKeyId`, `secretAccessKey`, `sessionToken`, `baseUrl`). `validateBackendFields` (`backends.ts:260`)
   requires an API key or a key pair. The web form (`apps/web/src/components/providers/CredentialFields.tsx`) renders whatever
   `fields` lists, so new optional fields appear without any UI code. The runner validates again in `store.ts:543`
   (`setBackend`), where the source (`org`/`workstation`) is known.
4. **Unboxed and path-limited Bedrock sessions** do not use the route: `backendProcessEnv` (`adapters/claude-backend.ts:73`)
   puts the static keys into the claude process env, and `backendModelAccess` (`claude-scoped-box.ts:113`) lets the process
   CONNECT to `bedrock-runtime.<region>`. With a profile or role source and no stored keys, these sessions would start with no
   keys, so the design must say what they get (§4.6).
5. **Nothing AWS-related is mounted into the DevOps box.** The mount plan in `launch.ts:13-30` has no `~/.aws`. The env is
   scrubbed by `BOX_CLOUD_CREDENTIAL_ENV` (`claude-code.ts:122`, which already includes `AWS_PROFILE`, `AWS_CONFIG_FILE` and
   `AWS_SHARED_CREDENTIALS_FILE`). The agent sandbox also denies `~/.aws` reads. Resolving credentials in the runner process
   keeps all of this unchanged.
6. **Dependencies.** The runner has no AWS SDK and signs S3 and Bedrock by hand (`s3-sign.ts`). Its dependency list is short
   and pinned. `@aws-sdk/credential-providers` (`fromIni`, `fromSSO`, `fromTemporaryCredentials`) would pull in about 40
   packages (`@smithy/*`, `client-sso`, `client-sts`, `nested-clients`, `@aws-crypto/*`) into a bundled runner.
7. **AWS CLI contract.** `aws configure export-credentials --profile <p> --format process` (AWS CLI v2, 2.9 and later) prints
   the credential_process JSON: `{"Version":1,"AccessKeyId","SecretAccessKey","SessionToken","Expiration"}`. It uses the CLI's
   full resolution: static profile, `sso_session` and legacy SSO (with the SSO token refresh), `role_arn` + `source_profile`
   chains, `credential_process` and web identity. Its own caches are under `~/.aws/cli/cache` and `~/.aws/sso/cache`, on the
   host only. An SSO user already needs the CLI for `aws sso login`. Source:
   https://docs.aws.amazon.com/cli/latest/reference/configure/export-credentials.html

## 3. Options compared

| | A. AWS SDK credential providers | B. AWS CLI `export-credentials` for profiles, own STS call for a role ARN | C. Implement everything by hand |
|---|---|---|---|
| Profile (static, chains, credential_process) | yes | yes (CLI) | partly (INI parser, chain logic) |
| SSO with token refresh | yes | yes (CLI) | heavy (OIDC `CreateToken`, portal `GetRoleCredentials`, cache format) |
| Assume-role with stored base key (also an organization's credential) | yes | yes: one signed STS `AssumeRole` call, about 80 lines, reusing `signV4` | yes |
| New npm packages | about 40 (supply-chain surface, bundle size) | **none** | none |
| Host prerequisite | none | AWS CLI v2 2.9 or later, profile source only | none |
| Security-sensitive parsing that we own | none | the small JSON from the CLI and the STS XML (5 fields) | INI files, SSO cache JSON, OIDC |
| Error clarity | SDK error classes | CLI stderr classified into fixed messages (§4.4) | ours |

**Decision (architect): option B. No new dependency.** A runner-wide SDK is not worth the surface for one optional feature.
The CLI is exactly the tool an SSO owner already uses, and it follows every profile type AWS adds. The direct STS call covers
assume-role for credentials that cannot name a host profile (an organization's) and for hosts without the CLI. Option C is
rejected (too much security-sensitive code). Possible later work: a profile type the CLI cannot export would need a
`credential_process` entry, which the CLI exports too.

## 4. Design

### 4.1 Configuration (packages/shared, `backends.ts`)

Add three optional, non-secret fields to the Bedrock `fields` (the form shows them automatically):

| key | label | hint |
|---|---|---|
| `awsProfile` | AWS profile on this workstation | A profile in the runner user's AWS config (SSO, assume-role or credential_process). The runner renews its keys itself. Leave the keys empty. Needs AWS CLI v2. |
| `roleArn` | IAM role to assume | The runner assumes this role with the access key above and renews the temporary keys itself. |
| `externalId` | External id for the role | Only if the role's trust policy asks for one. |

The source is inferred from the fields; there is no selector, so the form needs no UI change. Export
`bedrockSourceOf(fields)` from shared so the web, the server and the runner all read it the same way:

```ts
export type BedrockSource =
  | { kind: 'keys' }                                   // today's behaviour: API key, or key pair (+ session token)
  | { kind: 'profile'; profile: string }
  | { kind: 'role'; roleArn: string; externalId?: string };   // base = the stored key pair
export function bedrockSourceOf(f: Record<string, string>): BedrockSource
```

Changes to `validateBackendFields` for Bedrock, in order:

- `awsProfile` set:
  - It must match `^[A-Za-z0-9_.+@][A-Za-z0-9_.+@-]{0,63}$` (it cannot start with `-`, so it is never an option).
  - It must have no `bearerToken`, `accessKeyId`, `secretAccessKey`, `sessionToken` or `roleArn`. Error: "an AWS profile
    replaces the keys and the role: leave them empty".
- `roleArn` set:
  - It must match `^arn:aws[a-z-]*:iam::\d{12}:role\/[\w+=,.@\/-]{1,512}$`.
  - It needs `accessKeyId` and `secretAccessKey`, and no `bearerToken`. Errors: "assuming a role needs an AWS access key"
    and "a Bedrock API key cannot assume a role".
  - `externalId`, when set, must match `^[\w+=,.@:\/-]{2,1224}$`.
- Otherwise, today's rules. The final message becomes: "enter a Bedrock API key, an AWS access key, or an AWS profile of this
  workstation".
- **An organization's credential cannot name a profile**: a host profile is not the organization's. Add
  `BackendEndpointOptions.orgSourced` handling, "an organization's Bedrock credential cannot use an AWS profile of a
  workstation: use an access key, with a role to assume if you want renewing keys". In the runner, `store.ts` `setBackend`
  must pass `{ orgSourced: source === 'org' }` to `validateBackendFields` (today it passes no options). The web org form
  already passes `orgSourced` where it checks endpoints; check that it does for this too.

`backendDetail` / `detailOf` stay the region only. `dataNote` gets one sentence: "With an AWS profile or a role, the runner
gets and renews the temporary keys on this workstation."

Version skew: an older runner that receives `awsProfile` alone fails its own validation ("enter a Bedrock API key..."). That
is a clean refusal, not a wrong key.

### 4.2 New module `apps/runner/src/direct/aws-credentials.ts` (sibling of `google-sa.ts`)

```ts
export interface AwsKeys { accessKeyId: string; secretAccessKey: string; sessionToken?: string }

/** A credential the runner could not get. Its message is fixed text plus the source label: never a key or token. */
export class AwsCredentialError extends Error {}

export interface AwsCredentialSource {
  /** For messages: "AWS profile 'dev'", "IAM role arn:aws:iam::123456789012:role/bedrock". */
  label: string;
  /** Valid keys; fetches when none is cached or the cached ones expire within the margin. One fetch in flight. */
  credentials(): Promise<AwsKeys>;
  /** Forget the cache (AWS said the token expired): the next call fetches. */
  invalidate(): void;
}

/** The cache, a copy of googleTokenSource's: lazy, no timer, one fetch in flight, a failure is not cached. */
export function cachedAwsSource(
  label: string,
  fetchKeys: () => Promise<{ keys: AwsKeys; expiresAt?: number }>,
  o?: { now?: () => number; marginMs?: number /* 5 min */; staticTtlMs?: number /* 15 min */;
        onKeys?: (k: AwsKeys, old?: AwsKeys) => void },
): AwsCredentialSource
```

Cache rules:

- `until = expiresAt - margin`.
- When the source gives no `Expiration` (static keys in a profile), `until = now + staticTtlMs`, so a rotated profile key is
  picked up within 15 minutes.
- When `until <= now` (keys that are already close to expiry), use them for this call and set
  `until = min(expiresAt - 30 s, now + 60 s)`. This avoids running the CLI for every request.
- `onKeys` registers `secretAccessKey` and `sessionToken` (and `accessKeyId`) with `registerSecret`, and unregisters the old
  values, as the Vertex `onToken` does.

**Profile fetcher**:

```ts
export type RunCli = (file: string, args: string[], o: { env: Record<string,string>; timeoutMs: number })
  => Promise<{ exitCode: number; stdout: string; stderr: string; timedOut?: boolean; notFound?: boolean }>;
export function awsProfileSource(profile: string, run: RunCli = execaRun, o = {}): AwsCredentialSource
```

- It runs `aws configure export-credentials --profile <profile> --format process` with an argv array (no shell) and a
  30-second timeout.
- `aws` is found on the runner's PATH (`onPath` in `browser/status.ts`), else in `/usr/local/bin/aws` or
  `/opt/homebrew/bin/aws`.
- It runs with a **minimal env**: `PATH`, `HOME`, `LANG=C.UTF-8`, `AWS_PAGER=''`, `AWS_CLI_AUTO_PROMPT=off`. It also passes
  `AWS_CONFIG_FILE`, `AWS_SHARED_CREDENTIALS_FILE` and `AWS_SSO_*` if the runner's own env has them. It never passes
  `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN` or `AWS_PROFILE`, so `--profile` decides.
- It parses stdout with `JSON.parse`. It requires `Version === 1`, a non-empty `AccessKeyId` and `SecretAccessKey`, and an
  optional `SessionToken`. `Expiration` is an ISO date; when it is present, it must parse.
- Stdout is never logged or put in an error.

**Role fetcher** (`awsAssumeRoleSource(base: AwsKeys, roleArn, region, fetch, o)`):

- It sends `POST https://sts.<region>.amazonaws.com/` with the body
  `Action=AssumeRole&Version=2011-06-15&RoleArn=..&RoleSessionName=..&DurationSeconds=3600[&ExternalId=..]` and
  `content-type: application/x-www-form-urlencoded`. The request is signed with `signV4` (service `sts`, the Bedrock
  region).
- `RoleSessionName` is `aom-runner-<session ref>`, cut to `[\w+=,.@-]{2,64}`.
- The response is XML. Read `AccessKeyId`, `SecretAccessKey`, `SessionToken` and `Expiration` with anchored regexes inside
  `<Credentials>`. That is enough for a 5-field fixed AWS document; do not add an XML library.
- The base keys are the stored key pair, read at session start. The STS host is AWS's own public https, so the runner's
  normal fetch is used. A test hook (`allowStsUrl`) points it at a local fake, like GWP-522's `allowTokenUri`.

`bedrockCredentialSource(cfg: BackendConfig, deps)` returns `null` for `kind: 'keys'`, otherwise the source above.

### 4.3 Bedrock credential and signer (`box/launch.ts`)

```ts
| { kind: 'bedrock'; ...; keys: () => BedrockKeys | null | Promise<BedrockKeys | null>;
    /** GWP-561: set for a profile or role source: the route invalidates it when AWS says the token expired. */
    renewing?: AwsCredentialSource }
```

- `bedrockModelCredential(cfg, model, reread, source?: AwsCredentialSource | null)`:
  - With no source, it is **byte-for-byte today's behaviour**: `keys: () => bedrockKeysOf(reread())`, re-read per request.
  - With a source, it is `keys: async () => { try { return await source.credentials() } catch (e) { throw new
    RouteCredentialError(`Bedrock credentials (${source.label}): ${msg(e)}`) } }`.
  - The source kind is fixed at session start, like the region. A change to the profile or role takes effect at the next
    shift. A change to a static key is still used at once.
- `bedrockSigner` becomes `async (r) => { const k = await cred.keys(); ... }`. The body is otherwise unchanged (`signV4`, the
  same header list).
- `bedrockProxyPlan`: when `cred.renewing` is set, wrap the observer as `vertexProxyPlan` does. On an upstream **403 whose
  `x-amzn-errortype` starts with `ExpiredToken`** (also on a 401), call `cred.renewing.invalidate()`. A 403 still does not
  end the session (RUNNER.md 4402), and a 429 still parks it.

### 4.4 Errors: fixed texts that name the source and the fix (AC4)

Classify the CLI exit by its stderr (case-insensitive substrings). The message never quotes stdout. It quotes stderr only in
the last case below, redacted (`redactSecrets`), on one line, cut to 200 characters.

| Condition | Message after "Bedrock credentials (AWS profile 'dev'):" |
|---|---|
| `aws` not found (ENOENT) | the AWS CLI v2 is not installed for the runner's user: install it (2.9 or later), or enter an access key instead |
| `Invalid choice` / `export-credentials` unknown | the AWS CLI is older than 2.9 and cannot export credentials: update it |
| `could not be found` + `profile` (ProfileNotFound) | the profile is not in the runner user's AWS config (~/.aws/config): add it with `aws configure sso --profile dev` or fix the name under Model providers |
| `UnauthorizedSSOTokenError`, `Token has expired`, `sso session` + `expired`, `aws sso login` | the AWS SSO login has expired: run `aws sso login --profile dev` on this workstation as the runner's user |
| `AccessDenied` + `AssumeRole` | AWS refused to let the profile assume its role: check the role's trust policy and the caller's sts:AssumeRole permission |
| `Unable to locate credentials` | the profile gives no credentials: check it with `aws sts get-caller-identity --profile dev` |
| timeout (30 s) | the AWS CLI did not answer within 30 seconds |
| bad JSON / missing fields | the AWS CLI returned no usable credentials |
| other non-zero exit | the AWS CLI could not get credentials (exit N): <first stderr line, redacted, at most 200 chars> |

The role source (STS `<Code>` in the error XML):

| STS response | Message after "Bedrock credentials (IAM role <arn>):" |
|---|---|
| 403 `AccessDenied` | AWS refused AssumeRole: check the role's trust policy (and external id) and that the access key may call sts:AssumeRole on it |
| 403 `InvalidClientTokenId` / `SignatureDoesNotMatch` | AWS STS refused the stored access key: enter a valid key under Model providers |
| 400/403 `ExpiredToken` | the stored session token of the base key has expired: enter a long-lived key or a fresh session token |
| network error | AWS STS could not be reached |
| other / unparsable | AWS STS refused the request (status N) |

Where the message appears:

- **At start:** extend GWP-522's `boxCredentialReady`. For `cred.kind === 'bedrock' && cred.renewing`, it awaits
  `cred.keys()` once. On failure it throws `could not start the DevOps box on Bedrock: <message>`, so the shift fails closed
  with the reason. Unboxed sessions resolve at start too (§4.6) and fail with `could not start on Bedrock: <message>`.
- **During the session:** the route answers **502** with the text `the runner's model route could not get the model
  credential: <message>` through `RouteCredentialError`, and writes the same line to stderr (GWP-522 mechanism).

### 4.5 Egress proxy (`sandbox/egress-proxy.ts`)

- `signRequest` returns `Record<string,string> | null | Promise<Record<string,string> | null>`. `filterRequest` awaits it.
- A `RouteCredentialError` becomes a 502 with its message, as GWP-522's `routeCredentialHeaders` does. Reuse that helper or
  share its error mapping.
- Any other throw, and null, keep **today's 503** fixed text, so the existing GWP-521 tests still hold.

### 4.6 Adapter (`adapters/claude-code.ts`)

- **Boxed (DevOps):** `boxCredential` builds the source with `bedrockCredentialSource(bk.config, { sessionRef, fetch, run })`
  and passes it to `bedrockModelCredential`. `boxCredentialReady` warms it (§4.4). The test hook follows GWP-522's
  `googleToken`: an `awsCredentials?: { run?: RunCli; fetch?: FetchFn; allowStsUrl?: boolean; now? }` constructor option,
  which `registry.ts` never passes.
- **Unboxed and path-limited sessions** (every other role on Bedrock; the card's refresh is only for the box route):
  - Resolve once at start. `start` and the chat start (`claude-code.ts:1717`, `:2806`) are async: before `backendSession`,
    when the source is not `keys` and the session is not boxed, `await source.credentials()`.
  - Pass the keys in through a new `backendSession` option (next to GWP-522's `boxed`), which hands them to
    `backendProcessEnv(cred, model, { bedrockKeys })`. That sets `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and
    `AWS_SESSION_TOKEN` exactly as static keys do today.
  - These sessions get no refresh. The keys last as long as the source issues them (an SSO role usually 1 to 12 h, an
    assumed role 1 h). Document this. A role or profile with a session duration longer than the longest shift is the
    owner's fix.
  - Never set `AWS_PROFILE` for any session: the claude process would then read `~/.aws`.
- Defence in depth: add `AWS_DEFAULT_PROFILE`, `AWS_ROLE_ARN` and `AWS_ROLE_SESSION_NAME` to `BOX_CLOUD_CREDENTIAL_ENV`.

### 4.7 What stays out of the box (AC3)

- Resolution runs in the runner process. The CLI is a child of the runner on the host, never of a box.
- The box plan is unchanged: no `~/.aws` mount, the env is scrubbed, and the box gets only the session bearer, the region
  and `CLAUDE_CODE_SKIP_BEDROCK_AUTH` (or whatever GWP-560 settles).
- The temporary keys are in the redaction registry.

## 5. Files to change

| File | Change |
|---|---|
| `packages/shared/src/models/backends.ts` | 3 fields, `bedrockSourceOf`, validation (§4.1), dataNote sentence |
| `packages/shared/test/` (backends test file) | validation cases (§7) |
| `apps/runner/src/direct/aws-credentials.ts` (new) | §4.2 |
| `apps/runner/src/box/launch.ts` | `keys` may be async, `renewing`, `bedrockModelCredential(…, source)`, async `bedrockSigner`, observer wrap |
| `apps/runner/src/sandbox/egress-proxy.ts` | async `signRequest`, `RouteCredentialError` → 502 |
| `apps/runner/src/adapters/claude-code.ts` | source in `boxCredential`, warm-up in `boxCredentialReady`, start-time keys for unboxed sessions, test hook, env scrub list |
| `apps/runner/src/adapters/claude-backend.ts` | `backendProcessEnv(..., { bedrockKeys })` |
| `apps/runner/src/direct/store.ts` | `setBackend` validates with `orgSourced` |
| `docs/RUNNER.md` | 1954 table row, 1960 paragraph, 4402 runner bullet, "Keys are bound" (no change to sealing; the profile name and role ARN are inside the sealed blob) |
| `CHANGELOG`/what's-new entry, if the repository's convention asks for one (GWP-522 added `entries/2026-12-23-devops-on-vertex.md`) | short entry |

Estimate: about 300 lines of product code and 400 lines of tests. This is a large card.

## 6. Risks

- **Runner user vs owner user.** The profile is read from the AWS config of the user the runner runs as, and `aws sso login`
  must be run as that user. The docs and the error say so.
- **macOS / launchd PATH.** `aws` may not be on the runner's PATH. That is why the fallback paths exist and the error names
  the install.
- **CLI stderr wording changes.** Unknown text falls back to the generic message with the redacted first line, which is still
  clear. Tests pin the classifier on today's strings.
- **Concurrency.** Up to 6 in-flight requests per route share one fetch (`pending`). A failing fetch is not cached, so the
  next request retries: no thundering herd, and no stale error.
- **Sleep/wake and clock skew.** The cache is lazy and has no timer, with a 5-minute margin. An `ExpiredToken` 403 also
  invalidates.
- **Unboxed sessions** do not refresh (§4.6). This is documented, and it is not a regression: static session tokens behave
  the same today.
- **GWP-564** (model-proxy audit) also touches `bedrockProxyPlan`. Coordinate on the observer wrap.

## 7. Acceptance criteria → design → tests

| AC | Design | Unit tests (fake CLI `RunCli`, fake STS on 127.0.0.1, fake clock) |
|---|---|---|
| 1. Profile, SSO or assume-role can be configured; static keys unchanged | §4.1, §4.2, §4.6 | shared: profile accepted (workstation), refused for org, refused with keys; role needs a key pair; bad ARN/profile names; the old cases unchanged. Runner: `bedrockModelCredential` without a source still re-reads the store per request (the existing `bedrock-route.test.ts` passes unchanged); with a profile source, the CLI is called with exactly `configure export-credentials --profile dev --format process` and a minimal env (no `AWS_ACCESS_KEY_ID` passed through); the role source sends a signed AssumeRole (`ExternalId` when set) |
| 2. Refreshed before expiry; a session that outlives one key lifetime keeps getting replies | §4.2 cache, §4.3 | Clock tests: keys cached until expiry minus 5 min; refetched after that; the signer signs with the **new** key id (check the `Credential=` in `authorization`) on a request after the refresh; an end-to-end route test through `startEgressProxy` with a fake upstream: request 1 with key A, advance the clock past the expiry, request 2 with key B, both 200; a 403 `x-amzn-errortype: ExpiredTokenException` invalidates; concurrent requests share one fetch; a failure is not cached |
| 3. Resolution outside the box; no credential, profile file or SSO cache in the box | §4.7 | `bedrock-box-guard.test.ts` extended: for a profile source, the box env has no `AWS_*` credential variable and no `AWS_PROFILE`/`AWS_CONFIG_FILE`; no mount source under `~/.aws`; the keys are not in argv or env; the temporary keys are registered for redaction |
| 4. Clear error naming the source and the fix | §4.4 | One test per row of both tables: the message contains the label and the fix, and never the fake secret; the route answers 502 with that text; the start fails with "could not start the DevOps box on Bedrock: …" |
| 5. docs/RUNNER.md | §5 | Review |

Owner run on devbox (from the test plan, optional): a boxed Bedrock DevOps session on an SSO profile whose role session lasts
1 hour (or an assumed role with `DurationSeconds=900`), running across one refresh, with replies continuing. The builder asks
the owner for this run. It needs an AWS account, so it is not a gate for the unit tests.

## 8. Assumptions about unlanded dependencies

1. **GWP-522** lands `RouteCredentialError` and the async `dynamicHeaders` handling in `egress-proxy.ts`, plus
   `boxCredentialReady` and `backendSession(…, { boxed })` in `claude-code.ts`, as on its branch at `cfa210729`.
   - If it changes, the builder adds `RouteCredentialError` here (same semantics: 502 with a safe message) and the warm-up
     call itself.
2. **GWP-522** does not make `signRequest` async; this card does.
   - If GWP-522 already does, skip §4.5's type change and only map `RouteCredentialError`.
3. **GWP-560** changes only how the box authenticates to the route (`x-api-key` or `Authorization: Bearer`, the
   `ANTHROPIC_CUSTOM_HEADERS` / skip-auth env) and possibly a fallback. It does not change `bedrockSigner`'s key path or the
   `keys()` shape.
   - If GWP-560 restructures the signer, apply §4.3 to its new form. The rule stays the same: keys come from the cache, and a
     failure is a `RouteCredentialError`.
4. **GWP-559** (Vertex host for `us`/`eu`) does not touch Bedrock. No assumption.
