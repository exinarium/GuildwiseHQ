# GWP-237: 2.0 B7, test copy with an address (design)

Status: design, checked again after GWP-232 (A1) and GWP-239 (B5) landed (see section 10). Risk: large (server, runner,
shared, web, docs).

Decided since the first draft:

- Addresses use one DNS level under a configurable domain (`AOM_COPY_DOMAIN`, hosted value `guildwise.run` once DevOps
  has registered it, set up wildcard DNS and a wildcard certificate). The domain is never hard-coded.
- Release: step 5, together with D3 and D6 (Desk and project page).

## 1. The question

The starter project and every card's test copy run on the owner's computer. Each running copy needs one web address
that:

- only the organization's owner can open, through their signed-in Guildwise session, also from a phone on a mobile network;
- stays the same while the copy runs, and stops serving as soon as the copy stops or is removed;
- shows on the ready screen (np-08), the project page (w-12) and the Desk items of a card with a test copy, with a copy
  action and the drawn states.

The server may relay and check access. It never calls a model, never stores a git, AI or database sign-in, and never runs
or builds the copy.

Sources read: GW2-01-SPEC (s3 rules G1 to G7, s4 words, s5.5 P6, s5.6 B1r and B4r), GW2-02-SCREENS (np-06, np-07, np-08,
w-12, w-15, p-07), GW2-04-BUILD-CARDS (B5, B7, D3, D6) and GW2-prototype.html. These now live in `docs/design/v2/` and are
byte-identical to the vault copies the first draft read (section 10).
Code: the GuildwiseHQ sources (webhook relay, runner gateway, run environments, test environments, sessions, Desk DTO,
web Desk and run panels, help articles, self-host Caddyfile, and since B5 the bootstrap job).

## 2. Findings

### 2.1 What the boards actually draw

| Place | Board | What is drawn | States drawn |
| --- | --- | --- | --- |
| Ready screen | np-08 | A browser-like frame: lock icon and `paw-test.sams-pc.guildwise.run` in the bar; inside, the project name and "Your starter app is running. The team builds from here." Next to it: "Atlas is watching the test copy", "Healthy · restarts by itself", chip "Running". | running only |
| Setup steps | np-06 / np-07 (B5) | Step "Start a test copy", sub line "Runs on Sam's PC, only you can open it"; a failed step shows a plain reason and "Try again" (np-07 pattern). | waiting, running, done, failed (B5's step list) |
| Project page | w-12 (and p-07 on the phone) | The same frame as np-08 in the overview. | running only |
| Where it runs | w-15 | "Test copies · Ready · One per card, on Sam's PC. You click through a change before approving it." This is D6's tab, not a Desk item. | Ready only |
| Desk item | prototype `merge` item (D3 lane) | A tile row; the third tile is "Test copy · Open it · Try the change". | running only |

Consequences:

- The card says "Desk items (board w-15)"; w-15 is the "Where it runs" tab. The drawn Desk place is the prototype's merge
  item tile "Test copy / Open it / Try the change". The design uses that tile.
- Only the running state is drawn for the address itself. Waiting and failed are drawn only as B5's setup step
  ("Start a test copy" with the np-07 failed pattern and "Try again"). Following "build only the states that are drawn",
  the design reuses exactly those words and that pattern on the ready screen and the project page, and shows nothing on a
  Desk item unless the copy is running (section 5.6).
- GW2-01-SPEC s4 is the word table (Computer, Guildwise app, Private space, Team, Desk...). So every new sentence says
  "computer" (never workstation) and "Guildwise app" (never runner).
- The prototype's merge tile implies that a card's copy is still running when the owner is asked to merge. Today a card's
  test environment stops at the tester's verdict (`TEST_ENV_TTL_MS`, `endTestEnvironmentIn`). Keeping it alive until the
  merge decision changes the test environment lifecycle and the 2-per-computer cap. That is outside B7 (see 8.2).

### 2.2 Existing code that matters

- Run environments (`packages/shared/src/runs/types.ts`, `apps/server/src/commands/runs.ts`,
  `apps/server/src/commands/test-environments.ts`). A copy is a `run_environments` row: purpose `manual` or `test`,
  states `requested → preparing → starting → healthy/degraded → stopping → stopped/failed`, `services_status` with each
  service's ports and urls (localhost on the computer). `applyRunStatus` is the single place where the runner's state
  reports land. Card test copies come from `startTestRunIn` (purpose `test`, `card_id`).
- The starter copy (B5, landed): the bootstrap step `testcopy` in `apps/server/src/bootstrap/engine.ts` calls
  `startRunIn(ctx, tx, user, {projectId, workstationId}, {testPlan: runPlanForStarter(...), keep: true}, envId)`, so the
  starter is a `run_environments` row with purpose `manual` and origin `try_keep`. When a manual environment of the
  project is already running on that computer, `startRunIn` throws `already_running` with `details.envId` and B5 adopts
  that environment. Either way the env id is recorded on `BootstrapStepStarted {envId}`, and the job DTO
  (`apps/server/src/bootstrap/dto.ts`) exposes it as `ready.testCopyEnvId` when the step is done. Each "Try again" of the
  step is a new attempt with a new env id.
- The runner already connects out to the server over one authenticated WebSocket (`/api/runner/ws`, `Authorization:
  Bearer <runner token>`, `RunnerGateway.authenticate`). A phone can reach the server, and the server can reach the
  computer only over that connection. No inbound port on the user's computer is needed.
- The webhook relay (`apps/server/src/webhook-relay/route.ts`, `hub.ts`) is the precedent for "outside → server →
  runner". It is not fit for this card as it is: the token in the URL grants access (requirement 2 forbids that); request
  and response are buffered, base64 JSON frames over the control socket with a 4 MiB cap; there is no streaming and no
  WebSocket upgrade, which a dev server needs for its live reload; and it is gated to business-mode provider integrations.
  What it does give us: the "nothing of the content is logged or stored" rule, the role cache with invalidation on
  membership events (`RelayHub.onEvent`, `RELAY_ROLE_TTL_MS`), and empty-body error answers.
- `apps/runner/src/runs/forward.ts` is the precedent on the runner side: it pipes a connection to `127.0.0.1:<port>` and
  asks `allowed()` on every connection, so a port that no longer belongs to a live environment is refused.
- `apps/runner/src/sandbox/test-services.ts` is loopback-only and per shift. It is precedent for the rules (exact host:port,
  no wider opening), not a route.
- Sessions: cookie `aom_sid`, host-only (no `Domain`), `HttpOnly`, `SameSite=Lax`, `Secure` when the public origin is
  https (`routes/auth.ts setSessionCookie`). `orgRoleOf(pool, userId, orgId)` and `isOrgOwner` decide the owner. The web
  login honours `?next=` for same-origin relative paths (`pages/Login.tsx`).
- `docs/design/run-and-integration-tests.md` 3.4 says "URLs are localhost on the workstation ... Tunnels are out of
  scope". B7 is the change that brings a route in, for these two kinds of copy only.
- Desk: `DeskItemDto` carries `card {ref, projectKey}` and `projectId`; `pages/Desk.tsx` `DeskItem` renders the body.
  Project page today: `/p/:projectKey/board` (D6 builds the 2.0 overview later).
- The self-host Caddyfile (`deploy/Caddyfile`) terminates TLS for one domain and proxies to `app:4600`.

## 3. Options for "how the address reaches the copy"

| Option | Owner-only by Guildwise session | Phone on mobile network | Extra setup for the user | Fits G1/G2 | Verdict |
| --- | --- | --- | --- | --- | --- |
| A. Relay through the Guildwise server: a separate copy domain, the server checks the session, then pipes bytes to the runner over a connection the runner dials out | yes, checked on every request | yes | none | yes: no sign-in is stored; bytes only pass through | **recommended** |
| B. Third-party tunnel per copy (Cloudflare Tunnel, ngrok) | no: quick tunnels are public by URL; access control needs the provider's own login (Cloudflare Access, ngrok OAuth) | yes | an account and token on the computer, or a Guildwise-held provider credential | weak | rejected |
| C. Tailscale Serve/Funnel | Funnel is public by URL; Serve needs a tailnet login on the phone, not the Guildwise session | only with the Tailscale app on the phone | install and sign in on two devices | weak | rejected |
| D. Direct (port forward, UPnP, dynamic DNS) | no | unreliable (CGNAT), exposes the home IP, no TLS | router changes | no | rejected |
| E. Reuse `/relay/in/<token>` as it is | no (token grants) | yes | none | yes | rejected: token access, buffered 4 MiB frames, no streaming or WebSocket |

Why A: it is the only route where the check is the owner's own Guildwise session, it needs no new account or app, it works
wherever the phone can reach Guildwise, and it reuses the connection the runner already makes. Its cost is bandwidth
through the server (a dev copy viewed by one person; capped, see 5.3) and one wildcard DNS name with its certificate per
server.

## 4. Recommendation (summary)

1. **A separate site for copies.** Copies are served on their own registrable domain (hosted: `guildwise.run`, as the
   boards show; self-hosted: `AOM_COPY_DOMAIN`), never on the app's origin. A copy is code the team wrote; on the app's
   origin its JavaScript could call the Guildwise API with the owner's session. Each copy gets one host label under that
   domain, served by a separate HTTP listener in the server process (`AOM_COPY_PORT`), so no app route exists on a copy
   host and no copy route exists on the app host.
2. **Owner check by the Guildwise session, per request.** A first visit without a copy cookie is redirected to the app
   (`/copy-access`), where the normal sign-in applies (password or passkey, on any device). The app checks that the user
   is the owner of the copy's organization and sends back a single-use, 60-second code. The copy host turns it into a
   host-only copy cookie bound to the address, the user and the app session. Every request re-checks: the app session is
   alive, the user is still the owner (30 s cache, cleared at once on membership events), and the copy is running.
   Anyone else gets the same refusal page and never a byte of the copy.
3. **Bytes go through a dial-back pipe.** For each TCP connection the server needs, it asks the runner over the control
   socket (`copy.dial`). The runner checks against its own record that the environment is live and the port belongs to
   it, connects to `127.0.0.1:<port>`, and opens a fresh WebSocket back to the server (`/api/runner/copy-dial/<dialId>`,
   runner token). The server uses that stream as the socket of an ordinary Node HTTP client request. This gives
   streaming, keep-alive and WebSocket upgrades (dev servers' live reload) with no new dependency and no change to the
   control socket's framing.
4. **The address follows the copy.** One `copy_addresses` row per subject (the project's starter, or one card) holds
   the host label and points at the subject's current environment. The state shown is derived from the environment, the
   computer's connection and the runner's capability, so it cannot drift. A stopped copy stops serving at once, also for
   open keep-alive and WebSocket connections, on both the server and the runner side.

## 5. Design

### 5.1 Address and domain

- Host: `<label>.<AOM_COPY_DOMAIN>`, one DNS label, so a single wildcard certificate `*.guildwise.run` covers every copy.
  - Starter: `<projectkey>-test-<computer>-<tag>`, for example `paw-test-sams-pc-k3f9.guildwise.run`.
  - Card: `<card-ref>-<computer>-<tag>`, for example `paw-12-sams-pc-7xq2.guildwise.run`.
  - `<computer>` is the computer's name slugged (`[a-z0-9-]`, collapsed dashes, at most 20 characters). `<tag>` is 4
    random base32 characters, so labels are unique across organizations (unique index; regenerate on conflict). The
    whole label is cut to 63 characters, keeping the tag.
  - Deviation from the board (decided by the CEO: one level): np-08 shows `paw-test.sams-pc.guildwise.run` (two levels).
    Two levels need a wildcard certificate per computer and still collide between organizations. The one-level form
    keeps the board's reading order (copy, computer, domain). The address is data, not a screen word.
- The address is stable per subject. A card that gets a new test environment later keeps its address, and so does the
  starter when its step is tried again. Between copies the address answers "not running" to the owner (requirement 1: it
  stops working when the copy stops) and refusal to everyone else.
- The label is not a secret and grants nothing (requirement 2). The random tag only avoids collisions.
- Domain safety: at boot the server refuses an `AOM_COPY_DOMAIN` that equals the app host, is a parent or child of it, or
  shares its last two labels. These are configuration errors with a plain message, the same pattern as
  `AOM_EXTRA_ORIGINS`. Copy responses lose any `Domain=` attribute on `Set-Cookie`, so one copy cannot plant cookies on
  its sibling copies. Long term, `guildwise.run` should go on the Public Suffix List (owner/DevOps; noted in 8.2).
- Feature off: with `AOM_COPY_DOMAIN` unset (the default for self-hosters), copies still run as today, and the address
  shows the failed state with reason `no_domain`. Nothing else changes.

### 5.2 Data model (server migration, next free number)

```sql
CREATE TABLE copy_addresses (
  id            uuid PRIMARY KEY,
  org_id        uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  project_id    uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind          text NOT NULL CHECK (kind IN ('starter','card')),
  card_id       uuid NULL REFERENCES cards(id) ON DELETE CASCADE,
  label         text NOT NULL UNIQUE,              -- DNS label, [a-z0-9-]{1,63}
  env_id        uuid NULL REFERENCES run_environments(id) ON DELETE SET NULL, -- the current copy
  workstation_id uuid NULL,                        -- where the current copy runs (for the computer name and the dial)
  created_at    timestamptz NOT NULL,
  updated_at    timestamptz NOT NULL,
  CHECK ((kind = 'card') = (card_id IS NOT NULL))
);
CREATE UNIQUE INDEX copy_addresses_subject ON copy_addresses (project_id, kind, COALESCE(card_id, '00000000-0000-0000-0000-000000000000'));

CREATE TABLE copy_access_grants (                  -- single-use codes, 60 s
  code_hash     text PRIMARY KEY,                  -- sha256 of the code
  address_id    uuid NOT NULL REFERENCES copy_addresses(id) ON DELETE CASCADE,
  user_id       uuid NOT NULL,
  session_id    uuid NOT NULL,                     -- the app session that asked
  path          text NOT NULL,                     -- where to land, relative, validated
  expires_at    timestamptz NOT NULL,
  used_at       timestamptz NULL
);

CREATE TABLE copy_sessions (                       -- the copy cookie
  token_hash    text PRIMARY KEY,
  address_id    uuid NOT NULL REFERENCES copy_addresses(id) ON DELETE CASCADE,
  user_id       uuid NOT NULL,
  app_session_id uuid NOT NULL,                    -- sign-out or expiry of this ends access
  created_at    timestamptz NOT NULL,
  expires_at    timestamptz NOT NULL               -- at most the app session's absolute expiry, max 7 days
);
```

These are operational tables, like `run_environments` and `relay_presence`. No events are needed for the state, because
the state is derived. Add one event `CopyAddressAssigned {addressId, projectId, kind, cardId, envId}` on the project
stream when a row is created or re-pointed, so project feeds and browser invalidation see it. A sweep in the existing
dispatcher pass deletes used or expired grants and expired copy sessions.

No credential of any kind is stored: the grant and the cookie are random values kept only as hashes, and they are
Guildwise's own access tokens, not git, AI or database sign-ins.

### 5.3 Server

New folder `apps/server/src/copy-address/`:

- `addresses.ts`
  - `ensureCopyAddressIn(tx, {orgId, projectId, kind, cardId?, envId, workstationId})`: insert or re-point the
    subject's row, then append `CopyAddressAssigned`. Called (a) from `startTestRunIn` right after the
    `run_environments` insert (card copies), and (b) from B5's `testcopy` step in `bootstrap/engine.ts` (starter copy),
    see the hooks below.
  - `copyAddressView(db, row, ctx)`: builds the DTO with the derived state (5.5).
  - `targetOf(label)`: for the proxy, returns `{address, env, workstationId, port}` or null. The port is chosen from the
    environment's `services_status`: the first port whose service is named `web`, `app` or `frontend` and has an http
    url, else the first port with an http(s) url. Results are cached 5 s per label and dropped by `envChanged(envId)`.
- `access.ts`
  - `authorize(ctx, session, {host, path})` for the app route. It finds the address by host and checks
    `isOrgOwner({orgRole: await orgRoleOf(pool, userId, address.org_id)})` and `isOrgOperational`. Allowed: it writes a
    grant and returns `https://<host>/__guildwise/enter?code=<code>`. Otherwise it returns `refused`. The same answer
    is given for an unknown host, another organization and a non-owner, so nothing can be enumerated.
  - `enter(code, host)`: consumes the grant in one `UPDATE ... WHERE used_at IS NULL AND expires_at > now() RETURNING`,
    checks the host matches, and creates a `copy_sessions` row.
  - `check(cookieToken, label)`: the session row exists, is unexpired and is for this address; the app session is still
    alive (a non-sliding read of `sessions`, respecting the same absolute and idle limits as `lookupSession`); the user
    is still the owner. Owner answers are cached 30 s per (org, user), with the same promise cache as
    `RelayHub.qualifying`. On `OrgMemberRoleChanged`, `OrgOwnershipTransferred`, `OrgMemberRemoved` and
    `UserDeactivated` the cache is cleared and that user's open proxied connections for the organization are destroyed.
    Signing out deletes the app session, so the next request is refused.
- `dial-hub.ts` (`CopyDialHub`, in `ctx.services.copyDial`)
  - `dial(workstationId, envId, port): Promise<Duplex>`: it creates `dialId` (uuidv7), stores a pending entry
    `{workstationId, envId, port, resolve, reject, timer}`, and sends
    `ctx.services.runners.send(ws, 'copy.dial', {dialId, envId, port})`. It rejects after 10 s, on `copy.dial.failed`,
    or when the runner is offline.
  - The route `GET /api/runner/copy-dial/:dialId` (WebSocket, on the main app next to `/api/runner/ws`) authenticates the
    `Authorization: Bearer` runner token exactly like `RunnerGateway.authenticate` (factor out a shared
    `workstationOfToken()`). It accepts the socket only when the dial is pending for that workstation, then resolves with
    `createWebSocketStream(ws)` (from `ws`, binary frames). Any other socket is closed with code 4404.
  - Limits: at most 32 live pipes per address and 256 per server (configurable). Over the limit the proxy answers 503
    with `Retry-After`. Pipes are tracked per envId, so `envChanged(envId)` destroys all of them when the environment is
    no longer live.
- `listener.ts`: a plain `node:http` server on `AOM_COPY_PORT` (default 4601), started in `start.ts` only when
  `AOM_COPY_DOMAIN` is set. It is not Fastify, so no app plugin, CORS, CSRF, cookie or error handler applies to copy
  hosts.
  1. Parse `Host` (trust `X-Forwarded-Proto` and `-For` per `trust-proxy.ts`). If it is not `<label>.<domain>`, answer
     404 with an empty body.
  2. `/__guildwise/enter`, `/__guildwise/refused`, `/__guildwise/not-running`: the handoff and the two small pages
     (5.6). Everything else under `/__guildwise/` answers 404.
  3. Without a valid copy cookie: a GET or HEAD answers 302 to `${publicOrigin}/copy-access?host=<host>&path=<path+query>`.
     Any other method gets the refusal page with status 401.
  4. With a valid cookie but a copy that is not running: the "not running" page (owner only), status 503, auto refresh
     every 10 s while waiting.
  5. Running: proxy. A normal request uses `http.request({createConnection: () => dial(...), agent: perAddressAgent})`
     with keep-alive, one agent per (address, envId), destroyed on `envChanged`. An `upgrade` request dials, writes the
     upgrade request head with the same header rewrite, and pipes both ways.
  - Request rewrite: `Host: localhost:<port>`. `Origin` and `Referer` that start with `https://<host>` are rewritten to
    `http://localhost:<port>`, so frameworks' host, CSRF and dev-origin checks (Vite `allowedHosts`, Next
    `allowedDevOrigins` and server-action origin check, Django and Rails CSRF) see a consistent local request. The copy
    cookie is removed from `Cookie`. Hop-by-hop headers, `x-aom-*` and client `X-Forwarded-*` are dropped; no
    `X-Forwarded-Host` is added (it would contradict the rewritten Origin).
  - Response rewrite: a `Location` that starts with `http://localhost:<port>` or `http://127.0.0.1:<port>` gets
    `https://<host>` instead. `Set-Cookie` loses `Domain=`, and any cookie named like the copy cookie is dropped.
    `X-Robots-Tag: noindex, nofollow` is added. Everything else passes as is; bodies stream unchanged.
  - Nothing of a request or response is logged or stored. One `info` line per request carries only the address id,
    method, status, byte counts, latency and outcome (relay style). Errors answer with the static pages: 502 "not
    reachable" when the dial fails, 504 after a 60 s header timeout.
- Cookie: `__Host-gw_copy` with `Secure; HttpOnly; SameSite=Lax; Path=/` (no Domain). With an http copy domain (local
  dev and E2E on `*.copy.localhost`) it is `gw_copy` without `Secure`, the same switch as `ctx.config.secureCookies`.
  `SameSite=Lax` lets the top-level redirect from the app land with the cookie set.
- Routes on the app (`apps/server/src/routes/copy-addresses.ts`, existing session guards, so a session that must change
  its password or set up 2FA is refused as everywhere):
  - `GET /api/projects/:projectId/copy-addresses` returns `CopyAddressDto[]` (starter first, then cards by ref) to the
    organization's owner, and `403` to anyone else (the web then shows nothing).
  - `POST /api/copy-addresses/:id/retry` (owner): for the starter, the existing `retryRun`/`restartRun` of its
    environment; for an address-only failure (`no_web_page`, `took_too_long`, `computer_offline`), a re-evaluation. Card
    copies are not retried here, because their environments belong to the dispatcher (`handleFailedEnvironments`). While
    the setup job is not finished, the setup page's own "Try again" on the `testcopy` step stays the retry (B5); the
    frame on the ready screen and the project page uses this route.
  - `POST /api/copy-access/authorize {host, path}` returns `{kind:'redirect', url} | {kind:'refused'}`. It is POST
    behind the existing origin/CSRF check.
- Hooks in existing code (small, additive):
  - `applyRunStatus` (`commands/runs.ts`): after the transaction, `ctx.services.copyAddresses.envChanged(msg.envId)`.
  - `startTestRunIn` (`commands/test-environments.ts`): `await ensureCopyAddressIn(tx, {..., kind:'card'})` after the
    insert. No other change to test environments: same TTL, verdict, cap, plans and DevOps requests.
  - Starter (`apps/server/src/bootstrap/engine.ts`, the `testcopy` branch, landed with B5): right before the
    `BootstrapStepStarted {envId: adopted ?? envId}` append, in the same transaction, call
    `ensureCopyAddressIn(tx, {orgId: job.org_id, projectId: job.project_id, kind: 'starter', envId: adopted ?? envId,
    workstationId: wsId})`. This covers a fresh start (`startRunIn` returned `r.wsId`), an adopted environment
    (`already_running`, `wsId` stays `job.workstation_id`) and every "Try again" attempt (a new env id re-points the same
    row, so the address does not change). The not-applicable branch (empty starter or no run plan) creates no row, so
    the ready screen shows no frame. Do not hook `startRunIn` itself: other manual runs get no address.
  - Runner disconnect (`RunnerGateway` close) calls `copyDial.disconnected(workstationId)`: pending dials reject and
    pipes close.
  - `config.ts`: `AOM_COPY_DOMAIN` (optional), `AOM_COPY_PORT` (default 4601), `AOM_COPY_SCHEME` (`https` by default,
    `http` only allowed for a `.localhost` domain), `AOM_COPY_MAX_PIPES` (default 256), and the boot validation from 5.1.

### 5.4 Runner

- `apps/runner/src/runs/copy-dial.ts`
  - Handles the server message `copy.dial {dialId, envId, port}`. It refuses, with
    `copy.dial.failed {dialId, reason: 'not_live'|'port_refused'|'connect_failed'}`, unless the runner's own run state
    (`runs/manager.ts`, `state.ts`) has the environment live and `port` among that environment's service ports. The
    port is never taken on trust from the server, and it is never 3128, 1080 or the runner's own local HTTP port. This
    applies to both kinds of copy (the starter is a `manual` environment of the same run manager).
  - It connects `net.connect({host:'127.0.0.1', port})`, then opens
    `new WebSocket(<server base>/api/runner/copy-dial/<dialId>, {headers:{Authorization:'Bearer <token>'}})` with the same
    URL base, TLS settings and token as `connection/client.ts`, and pipes `createWebSocketStream(ws)` with the TCP socket.
  - Pipes are registered per envId. When the manager reports the environment leaving a live state, every pipe of it is
    destroyed (the second half of "stops serving at once").
  - Nothing is logged except counts and the envId.
- Capability `copy-address:1` goes in the runner's announced capabilities. The server reads it with the existing
  `capsOf` pattern (`workstation_capabilities`).
- Protocol (`packages/shared/src/protocol`): ServerToRunner `copy.dial`, RunnerToServer `copy.dial.failed`. The server
  sends `copy.dial` only to runners with the capability, and a runner without it shows `runner_too_old`.
- No sandbox change: the services already listen on host loopback ports (as for `runs/forward.ts`), and the dial is made
  by the runner process, not by an agent.

### 5.5 Shared types and the state rule (`packages/shared/src/copy-address/index.ts`)

```ts
export const COPY_ADDRESS_STATES = ['empty', 'waiting', 'running', 'failed'] as const;
export const COPY_ADDRESS_FAILURES = [
  'copy_failed', 'no_domain', 'runner_too_old', 'no_web_page', 'computer_offline', 'took_too_long',
] as const;

export const CopyAddressDtoSchema = z.object({
  id: z.uuid(),
  projectId: z.uuid(),
  kind: z.enum(['starter', 'card']),
  card: z.object({ id: z.uuid(), ref: z.string() }).nullable(),
  url: z.string(),            // https://<label>.<domain>; '' when the feature is off
  host: z.string(),
  computerName: z.string().nullable(),
  state: z.enum(COPY_ADDRESS_STATES),
  failure: z.object({ code: z.enum(COPY_ADDRESS_FAILURES), detail: z.string().max(300).nullable() }).nullable(),
  canRetry: z.boolean(),
  updatedAt: IsoTime,
});

/** Pure: the one rule for what the owner sees. */
export function copyAddressState(i: {
  featureOn: boolean; runnerCapable: boolean; computerOnline: boolean;
  env: { state: RunEnvState; createdAt: Date; lastError: string | null; hasWebPort: boolean } | null;
  now: Date;
}): { state: CopyAddressState; failure: CopyAddressFailure | null }
```

Rule, in order:

1. No environment, or `stopped`: **empty**.
2. Environment `failed`: **failed**, `copy_failed`, with the first line of `last_error` (at most 300 characters) as the
   detail.
3. Feature off: **failed**, `no_domain`. Runner without the capability: **failed**, `runner_too_old`.
4. A live environment whose computer is offline: **failed**, `computer_offline`.
5. `requested`, `preparing`, `starting` or `stopping`: **waiting**. After 20 minutes since the environment was created
   it is **failed**, `took_too_long`, so the screen never waits forever (AC 6).
6. `healthy` or `degraded` with no web port: **failed**, `no_web_page`. With a web port: **running**.

Also exported: `copyLabel({kind, projectKey, cardRef, computerName, tag})`, `labelOfHost(host, domain)`, and the
failure sentence per code, `copyFailureText(code, {computer})`, so the web, the help text and the tests share one source.
Where B5 already has a sentence for the same case (`packages/shared/src/bootstrap/words.ts`, `start_failed`: "The test
copy did not start."), reuse that constant rather than writing a second copy of the words.

### 5.6 Web

New `apps/web/src/components/copy-address/`:

- `useCopyAddresses(projectId)` (react-query). It refetches every 5 s while any address is `waiting`, otherwise every
  60 s, and is invalidated on `CopyAddressAssigned`, on project events and on run changes. A 403 means "not the owner",
  and the component renders nothing.
- `CopyAddress` with three variants, all with the link (opens in a new tab, `rel="noopener"`) and a copy action
  (`navigator.clipboard.writeText`, button labelled "Copy", "Copied" for 2 s, with a select-text fallback):
  - `frame` (ready screen np-08, project page w-12/p-07), the prototype's `.preview` with its `.ub` bar:
    - running: lock icon and the host as a link, then Copy. Body: project name, then "Your starter app is running. The
      team builds from here." (np-08 words).
    - waiting: the same bar with the host as plain text and a spinner. Body: "Start a test copy" and "Runs on
      {computer}, only you can open it" (np-06 words).
    - failed: body "Start a test copy", the plain reason from `copyFailureText`, and "Try again" when `canRetry`
      (np-07 pattern and word).
    - empty: nothing (the boards draw no empty frame).
  - `tile` (Desk item of a card): only when the card's address is running. It shows "Test copy", "Open it" (the link)
    and "Try the change" (the prototype's merge tile), plus the copy action. In other states the tile is not shown,
    because the Desk draws no other state.
  - `row` (card detail page): one line with lock, host link and Copy. It is not drawn on a board, so it is optional; build
    it only if the card page needs it for AC 3 testing.
- Places:
  - Ready screen: B5 landed `SetupReady` in `apps/web/src/pages/new-project/SettingUp.tsx` without a preview slot (a
    title, a Code / Built with / Team / Tools list and "Open the project"). B7 adds
    `<CopyAddress variant="frame" address={starter} projectName={job.projectName}>` between the title and the list,
    where np-08 draws the preview, with `starter` from `useCopyAddresses(job.projectId)`. The frame renders nothing when
    there is no starter address (test copy skipped or not applicable) or the viewer is not the owner, so the page then
    looks as B5 left it. Do not add np-08's "Atlas is watching the test copy" / "Healthy · restarts by itself" lines;
    they are not B7's.
  - Project page: today `/p/:projectKey/board` (`pages/Board.tsx`). The starter's `frame` goes at the top of the board
    page header area, only for the owner and only when the starter address exists and is not empty. When D6 builds the
    w-12 overview it moves the same component there.
  - Desk: in `DeskItem` (`pages/Desk.tsx`), for items with `card` and `projectId`, look up that card's address from
    `useCopyAddresses(projectId)` and render `tile` under the body. D3 later moves it into its tile row.
  - New page `/copy-access` (outside the app shell; behind the existing sign-in redirect with `?next=`). On load it POSTs
    `/api/copy-access/authorize` with `host` and `path` from the query. On `redirect` it calls
    `window.location.replace(url)`; on `refused` it shows the refusal page (same words as `/__guildwise/refused`).
- Pages served by the copy listener (static HTML, inline CSS, no script except the waiting refresh, CSP
  `default-src 'none'; style-src 'unsafe-inline'`):
  - refusal: "Only the owner of this organization can open this test copy." with a "Sign in to Guildwise" link to
    `${publicOrigin}/login`.
  - not running: "This test copy is not running." (empty, failed) or "This test copy is starting." (waiting, refresh
    every 10 s), with an "Open the project" link.
  - These sentences are not on any board (the boards do not draw opening the address). They use the s4 words. List them
    in the card thread for the owner.
- Failure sentences (`copyFailureText`, s4 words):
  - `copy_failed`: "The test copy did not start." plus the detail line.
  - `no_domain`: "This Guildwise server has no address for test copies yet. The person who runs it can switch it on."
  - `runner_too_old`: "The Guildwise app on {computer} is too old to give the test copy an address. Update it."
  - `computer_offline`: "{computer} is offline, so the address cannot reach the test copy."
  - `took_too_long`: "The test copy did not start within 20 minutes."
  - `no_web_page`: "The test copy runs, but has no web page to open."

### 5.7 Docs

- Help: `apps/web/src/help/articles/desk.md` (the test copy tile on a card's Desk item, who can open it) and
  `projects.md` (the address of the starter and of each card's copy, owner only, also from a phone; the states empty,
  starting, running and failed, and what each failure means; that it stops when the copy stops). `projects.md` now has
  B5's "Start the project" section; extend its "Start a test copy" and ready-page lines rather than adding a second
  description of setup. Add a short entry in `page-help-content.ts` for the project page if that file lists the board
  page, and a glossary entry "Test copy". Keep `apps/server/src/assistant/pack/topics/projects.md` in step if it repeats
  the help.
- `docs/SELF-HOSTING.md`: a "Test copy addresses" section covering `AOM_COPY_DOMAIN`, `AOM_COPY_PORT`, wildcard DNS
  `*.<domain>` to the server, the TLS options, and why the domain must not share the app's domain.
  - TLS option 1: a wildcard certificate (DNS-01; it keeps copy names out of Certificate Transparency logs).
  - TLS option 2: Caddy on-demand TLS with an `ask` endpoint `GET /api/copy-address/tls-ask?domain=` that answers 200
    only for existing labels. Simpler, but every host name appears in public CT logs.
  - Do not change the default `deploy/Caddyfile`; give the extra site block as an example.
- `docs/RUNNER.md`: `copy.dial`, the capability, and what the runner refuses. `docs/design/run-and-integration-tests.md`
  3.4: one sentence that B7 adds owner-only addresses for the starter and card test copies. `docs/ARCHITECTURE.md`
  (B5 added the bootstrap job there): one line that the `testcopy` step gives the starter its address.
- `docs/USER-GUIDE.md`: a short section next to B5's setup description.

## 6. Acceptance criteria → design

| AC | Where it is met |
| --- | --- |
| Ready screen shows the starter's address; it opens from the owner's phone on a mobile network | 5.3 starter hook in `bootstrap/engine.ts`; 5.6 `frame` in `SetupReady`; 5.3 listener, authorize, dial; the runner's outbound dial (5.4) means no network path to the computer is needed |
| Another member, a signed-out browser, a forwarded link: refusal page, no content | 5.3 `access.ts` (owner per request, same answer for all refusals); the cookie is host-only and bound to the owner's app session; GET without a cookie goes through the app sign-in; other methods get 401 |
| Each card's copy shows its own address on its Desk items and the project page; it opens that card's copy | `copy_addresses` per subject (5.2), `targetOf(label)` → that env's port (5.3), `tile` on the Desk item, board page frame for the starter (5.6). Note: a card's address on the project page is the Desk tile's job; the board draws only the starter there |
| A stopped or removed copy stops serving for everyone | `copyAddressState` rule 1 (5.5); `envChanged` destroys agents and pipes (5.3); the runner destroys its pipes when the env leaves live and refuses new dials (5.4) |
| Empty, waiting and failed states as drawn, s4 words | 5.6 (only np-06/np-07 words and pattern; nothing where nothing is drawn) |
| A failed start or address creation shows failed with a plain reason, never waits forever | 5.5 rules 2 to 6 (20-minute cap, offline, no domain, old app, no web page) |
| The server stores no git, AI or database sign-in and calls no model; the copy runs on the computer | 5.2 (only hashed Guildwise access tokens); the proxy streams bytes and stores nothing; no model call anywhere; the runner pipes to the local port |
| Installer, SSH keys, hire-one-agent and Environments test sites unchanged | No change to those modules; the only hooks are additive (5.3). `startTestRunIn` and B5's `testcopy` step each gain one call; `startRunIn`, manual runs, deploy targets and `ProjectEnvironments.tsx` are untouched |
| Help describes the address, owner only, states | 5.7 |

## 7. Assumptions about dependencies (checked after they landed, section 10)

1. GWP-232 (A1) copied the vault's design files byte for byte to `docs/design/v2/`. Holds.
2. B5 (GWP-239) starts the starter copy as a `run_environments` row and records its id. Holds, with a different shape
   than first assumed: the step is `testcopy` in `bootstrap/engine.ts`, the environment is purpose `manual` (origin
   `try_keep`) via `startRunIn`, an already running environment may be adopted, and the ready screen `SetupReady` has no
   preview slot. The hook (5.3) and the place (5.6) now name the landed code.
3. The starter copy's lifetime is B5's concern. Its environment is `keep` (no idle stop); if it is stopped, the address
   goes to empty, which is correct by requirement 1.
4. D6 (w-12 overview, w-15 tab) and D3 (Desk tiles) have not landed. B7 puts the frame on today's board page and the
   tile on today's Desk item; D3/D6 (same release step) move the same component. Holds.

## 8. Risks, rare cases and open points

### 8.1 Risks

- Security is the main risk. A wrong cookie scope, or serving copies on the app's site, would hand an agent-written page
  the owner's session. Mitigations: a separate registrable domain with a boot check, a separate listener, host-only
  `__Host-` cookie, per-request owner check, header stripping both ways, and identical refusals. A security review of
  `copy-address/` before merge is recommended.
- Bandwidth and load on the hosted server: pipe caps (5.3), keep-alive reuse, and no buffering. Dev servers are chatty
  (HMR); the cap answers 503 rather than starving the app.
- Old runners: they get `runner_too_old` and keep everything else.
- Tests: the dial needs a live runner. Unit-test the hub with a fake runner socket, and the listener against a local
  `http.createServer` "copy". E2E can use `AOM_COPY_DOMAIN=copy.localhost` with `AOM_COPY_SCHEME=http`, because
  Chromium resolves `*.localhost` to loopback.

### 8.2 Not in B7 (for the manager / owner)

- The prototype's merge tile ("Test copy · Open it") assumes a card's copy is still running at merge time. Today it stops
  at the tester's verdict. Keeping it alive until the merge decision is a lifecycle change (cap of 2 per computer, TTL)
  for D3/D6 or a new card. B7 shows the tile whenever the copy is running.
- Hosted service: the domain `guildwise.run` (as drawn), wildcard DNS and a wildcard certificate in the Guildwise-Cloud
  deploy, and an entry on the Public Suffix List. Those are owner and DevOps steps outside this repository.

### 8.3 Rare cases to note in the card thread (no backlog items)

- An app that calls a second local port from the browser (a separate API on `localhost:4000`) cannot reach it through
  the single address.
- Absolute `http://localhost:<port>` URLs inside HTML or JS bodies are not rewritten (only `Location`).
- A service worker registered by a copy stays scoped to that copy's host.
- Self-hosters on on-demand TLS publish copy host names in CT logs.
- `/__guildwise/*` paths of the copy itself are shadowed.
- B5 may adopt a manual environment that was already running for the project on that computer (`already_running`); the
  starter address then points at that environment, which may not be the starter.

## 9. Tests (for the builder; E2E is the tester's)

- Shared: `copyAddressState` (every rule and the 20-minute edge), `copyLabel` (slugging, 63-character cut keeping the
  tag), `labelOfHost`, `copyFailureText` words.
- Server:
  - `access.ts`: owner allowed; admin, member, other org, signed-out, deactivated, removed and ownership-transferred
    refused; sign-out ends access; grant single-use and 60 s; host mismatch; path open-redirect guard (`//evil`,
    `https:`, backslashes).
  - `listener.ts`: 302 without a cookie; 401 for POST without a cookie; cookie stripped upstream; `Set-Cookie` `Domain`
    dropped; reserved cookie dropped; `Location` rewritten; upgrade piped; stopped env answers not-running for the owner
    and refusal for others; envChanged destroys open keep-alive sockets.
  - `dial-hub.ts`: wrong workstation token refused; timeout; `copy.dial.failed`; caps; runner disconnect.
  - `startTestRunIn` creates the card address and nothing else changes.
  - Bootstrap (`apps/server/test/bootstrap.test.ts` style): the `testcopy` step creates the starter address pointing at
    the new env; a retried attempt re-points the same row (same label); an adopted env is pointed at; an empty starter
    creates no row. Existing bootstrap tests pass unchanged.
  - Existing test-environments, runs, relay, installer and Environments tests pass unchanged; the boot config check.
- Runner: `copy-dial.ts` refuses a non-live env, a foreign port and the reserved ports; pipes bytes; destroys pipes when
  the env stops; the capability is announced.
- Web: `CopyAddress` in each variant and state with the exact words; the copy action; the Desk tile only when running;
  403 renders nothing; `SetupReady` with and without a starter address; the `/copy-access` page redirect and refusal.
- Manual (owner): open the starter's address on a real phone on a mobile network; a second person's phone gets the
  refusal.

## 10. Assumption review after GWP-232 and GWP-239 landed

| # | Assumption | How it was checked | Result |
| --- | --- | --- | --- |
| 1 | `docs/design/v2/` is byte-identical to the vault copies read for this design | `cmp` of the nine PDF/ZIP/HTML files and `diff` of the six markdown files against `projects/gwp/docs/` in the project vault | Holds: all 15 identical, so the words in 5.6 stand |
| 2 | B5 starts the starter as a `run_environments` row from "Start a test copy", records the env id, and np-08 has a slot for the frame | Read `apps/server/src/bootstrap/engine.ts` (`testcopy` branch), `bootstrap/dto.ts` (`ready.testCopyEnvId`), `commands/runs.ts` (`startRunIn`, `try_keep`), `apps/web/src/pages/new-project/SettingUp.tsx` (`SetupReady`) | Partly: the row and env id hold (purpose `manual`, `startRunIn`, adoption on `already_running`); there is no preview slot. Revised 5.3 hook, 5.6 place, 7, 8.3 and 9 to name the landed code |
| 3 | The project page is `/p/:projectKey/board`, the Desk item is `DeskItem`, D3/D6 have not landed | `apps/web/src/router.tsx`, `pages/Desk.tsx`, git log of the base commit | Holds |
