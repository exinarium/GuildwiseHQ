# GWP-124: each test environment gets its own free ports; fixed-port apps queue

## Question

Two test environments of the same project on one workstation collide on the app's fixed ports (server 4600, web
5173), and an environment that is not torn down blocks the next one. Each environment should get its own free loopback
ports, passed to the app as variables (PORT, WEB_PORT, `<SERVICE>_PORT`), with matching URLs (BASE_URL, API_URL) for
the E2E and test steps. An app that cannot take its port from a variable should wait in a queue instead of failing.
Teardown and the "ports are free again" check come from GWP-123.

> **Revision (after GWP-123 landed, base `141c158d`).** The design was written before GWP-123. Its assumptions were
> checked against the landed code; see "Assumption review" at the end. Changes in this revision: the free-port check
> needs no change (GWP-123 already binds v4 and v6), `wakeQueue()` hooks `finish()` **and** `portsFreed()`, an
> environment that "could not stop" (`failed` + `stopProblem`) is a holder for the queue, the existing `portHolder()`
> names outside holders, and the server's idle rule must skip `queued`. Everything else stands.

## Findings (code as of `dbea0943`, re-checked at `141c158d`)

Per-environment port allocation exists already (design D5 in `docs/design/run-and-integration-tests.md`):

- `apps/runner/src/runs/ports.ts`: `isPortFree(port)` test-binds `127.0.0.1`, `0.0.0.0`, `::1` and `::` (v6-only);
  a v6 bind that fails with `EADDRNOTAVAIL`/`EAFNOSUPPORT` counts as free (GWP-123). `checkPortsFree(ports)` retries
  and names holders through `portHolder(port)` (read-only `/proc/net/tcp*` + `/proc/*/fd`, else `lsof`).
  `PortAllocator.pick(wanted, held, canMove)` uses the default when it is free and no other environment holds it.
  Otherwise it picks a free port from `runPortRange` (default 20000-29999), but only when `canMove`, which means the
  port has an `envVar`.
- `apps/runner/src/runs/manager.ts` `bringUp` (l.1813): picks the ports for each service as it starts. `heldPorts()`
  (l.1747) is every port of every live environment of this runner **plus the `stopProblem` ports of environments that
  could not stop** (GWP-123). A port with no `envVar` that is taken makes the start fail. `serviceEnv` sets the port's
  `envVar` to the allocated port.
- `substitute()` (`runs/text.ts`) expands `${port}`, `${<portname>}` and `${svc.port}` / `${svc.<portname>}` in
  commands, `env` values and http health URLs.
- Testers reach the environment through per-port Unix-socket forwarders that keep the same port numbers
  (`runs/forward.ts`, `bin/aom-env`, D6). So `http://localhost:<allocated port>` works inside the tester's sandbox as it
  does on the host.
- GWP-123 lifecycle (runner): `doStop` → `teardown()` (stops each service's whole process group with `stopGroup`, then
  `checkPortsFree` on the environment's own ports) → `finish(env, 'stopped')`, or `finishHeld()` when ports are still
  held: state `failed` with `env.stopProblem`. A held environment becomes `stopped` later through `portsFreed()`, called
  from `stopAgain()` ("Stop again") and from `tick()` (re-check every 30 s, `STOP_PROBLEM_RECHECK_MS`). A failed start
  also runs `teardown()` inside `finish()`.

Gaps that explain the prod incidents and the acceptance criteria:

1. ~~**The free-port check misses IPv6 loopback.**~~ **Closed by GWP-123.** Vite's default host `localhost` often
   listens on `[::1]:5173` only; the old check (127.0.0.1 + 0.0.0.0) missed it, which explains the "web exited with code
   1" of 2026-12-06 14:24. GWP-123's `isPortFree` binds `::1` and `::` as well. This card does not change `isPortFree`.
   (Its momentary test bind on `0.0.0.0`/`::` only detects holders on other interfaces; it never serves anything, so the
   "bind to loopback only" constraint, which is about the app's ports, is kept.)
2. **Health checks can probe the wrong environment.** A health URL written with a literal port
   (`http://localhost:5173/`) instead of `${port}` is probed as written. When the second environment's web moved to 2xxxx,
   its health check hits the first environment's web and reports healthy. The same applies to `tcp:5173`.
3. **Services do not learn each other's moved ports unless the plan wires them.** For example, this repository's web
   (vite.config.ts) proxies `/api` to `API_PROXY_TARGET`, which defaults to `http://127.0.0.1:4600`. If the server moved
   and the plan does not set `API_PROXY_TARGET: http://127.0.0.1:${server.http}`, the second environment's web serves the
   **first** environment's API. Nothing tells the owner about this. Standard variables (`API_URL`, `<SVC>_PORT`) plus a
   rewrite of literal loopback URLs in `env` values close this.
4. **No standard variables.** Only the port's own `envVar` is set. There is no `PORT`, `WEB_PORT`, `<SERVICE>_PORT`,
   `BASE_URL` or `API_URL`. Setup steps of a replayed plan get none at all (`runStep(..., {})`), because ports are
   picked only when each service starts.
5. **A port written into a start command is not detected.** If a command says `vite --port 5173`, Vite ignores the
   injected `envVar` and still binds 5173. The runner believes the port moved and health fails or probes the wrong
   environment.
6. **No queue.** A port with no variable fails `bringUp`. In a replay this becomes `replayFailed`, which files a
   DevOps request to "repair" a plan that is not broken.
7. **Testers get no URLs as variables.** `environmentNote` (`apps/runner/src/testing/environment-note.ts`) lists ports
   in prose. `s.env` in `supervisor.ts` has `AOM_ENV_FORWARDS` but no `BASE_URL` or `API_URL`.
8. **The cap.** `maxRunEnvironments` defaults to 2 (`apps/runner/src/config.ts`, shared
   `DEFAULT_MAX_RUN_ENVIRONMENTS`). "Two cards in Test at once plus a manual try" means 3 live environments. With the
   default, the third start is refused, though not by a clash.
9. Not relevant: `healthUrlCheck` in `packages/shared/src/delivery/setup-compile.ts` (the planner's graph lead) belongs
   to the generated deploy script, not to run environments. It needs no change.

## Options

### A. Where the queue lives

| Option | For | Against |
|---|---|---|
| **A1 Runner (recommended)** | The runner is the only party that can test a port (`isPortFree`). It knows every environment's held and reserved ports in one event loop, so two starts that arrive together cannot both take 5173. It also sees ports held by processes outside any environment. It reuses the replay and restart paths. | Queue state must be reported to the server (new state + `waitingFor`). |
| A2 Server (hold `run.start`) | The env row is `queued` from the start, and no worktree is made while it waits. | The server's view of ports lags `run.status`. It cannot see foreign processes. It needs plan port analysis on the server, and the runner still needs a last-line check, so the logic is duplicated. |

### B. Allocation policy

- **B1 default port first, else from the range (today, keep).** The first environment keeps the familiar ports (manual
  use, bookmarks, cookies). Later ones move.
- B2 always allocate. This breaks apps that cannot move, and gives the owner's manual environment random ports.
- B3 OS ephemeral port (`listen(0)`, like `freeLoopbackPort` in `ci/postgres.ts`). These ports land in 32768-60999
  and can clash with outgoing connections later, and they cannot be predicted. `freeLoopbackPort` is fine for a one-shot
  Postgres container but not for long-lived services.

### C. What PORT means

- **C1 (recommended): `PORT` is the service's own first port** (the Heroku/Next/Express convention), set in each
  service's environment. `WEB_PORT` and `API_PORT` are environment-wide.
- C2 `PORT` is always the server's port. A web dev server that reads `PORT` (Next.js, CRA, Remix) would then bind the
  server's port. Rejected.

## Recommendation and design

A1 + B1 + C1. Keep `PortAllocator` and GWP-123's `isPortFree`. Reserve every port of a replayed plan **before** its
setup steps run, queue in the runner when a fixed port is held, inject the standard variables into steps, services and
health checks, and give the tester BASE_URL and API_URL.

### 1. Shared: `packages/shared/src/runs/port-vars.ts` (new, exported from the runs index)

Pure functions, used by runner, server and web:

```ts
/** `web-ui` -> `WEB_UI`; a leading digit gets `_`. */
export function serviceVarPrefix(service: string): string;

type SvcPorts = { name: string; ports: Array<{ name: string; port: number }> };

/** The web service: named web|ui|frontend|client|site|app, else the first service with a port named web|ui|frontend|site|app|http(s) that is not the API. */
export function webServiceOf<T extends SvcPorts>(services: T[]): T | undefined;
/** The API service: named server|api|backend, else the first service with a port named api. */
export function apiServiceOf<T extends SvcPorts>(services: T[]): T | undefined;

/** Environment-wide: <SVC>_PORT (first port), <SVC>_<PORT>_PORT (every named port), WEB_PORT, API_PORT, BASE_URL, API_URL. */
export function envPortVariables(services: SvcPorts[]): Record<string, string>;
/** For one service's process: envPortVariables + PORT (its own first port). */
export function servicePortVariables(own: SvcPorts, services: SvcPorts[]): Record<string, string>;
/** BASE_URL = web URL (falls back to the API when there is no web service); API_URL = API URL (falls back to the web). */
export function envUrls(services: SvcPorts[]): { baseUrl: string | null; apiUrl: string | null };

export interface HardcodedPort { service: string; where: 'command' | 'env' | 'health'; port: number; text: string; hint: string }
/** Literal ports in start commands, env values and health checks of plan services (or declared services). */
export function detectHardcodedPorts(services: Array<Pick<RunService,'name'|'cmd'|'env'|'ports'|'health'>>): HardcodedPort[];
/** Ports of a service that cannot move: no envVar, or a command hard-codes that port's default. */
export function fixedPorts(svc: Pick<RunService,'name'|'cmd'|'ports'>): RunPort[];
/** For the Your app page: each variable, what it holds, which service reads it. */
export function describePortVariables(services: Array<Pick<RunService,'name'|'ports'>>): Array<{ name: string; meaning: string }>;
```

URLs are `http://localhost:<port>` (no trailing slash), the same host form the existing port `url`s use. Use `https`
only when the port is named `https`.

Detector rules (unit-tested, no false hits on templates):

- command args: `--port N`, `--port=N`, `-p N` only when N is a declared port's default, `PORT=N` /
  `<anything>_PORT=N` in an arg (also inside `sh -c` strings), `(localhost|127.0.0.1|0.0.0.0|[::1]):N`, and a bare arg
  equal to a declared default port.
- `env` values: a bare number equal to a declared default when the key is not that port's own `envVar` (the runner
  overrides that key anyway); a loopback URL with a declared default port.
- health: an http URL with a literal loopback port, `tcp:<number>`. The hint says "the runner probes the allocated
  port; write `${port}`".
- Not flagged: `${port}`, `${svc.port}`, `${PORT}`, `$PORT`, `${WEB_PORT}`, and so on.

Edits to `plan.ts`: correct the comment on `RunPort.envVar`. It is always set to the port in use, not only when the
port moved, and that is already how the code behaves. The port must have an `envVar` (or use a template in the command)
to be movable. **Leave `DEFAULT_RUN_TTL_HOURS` and the idle timeout alone: they belong to GWP-123.**

`types.ts`:

- `RUN_ENV_STATES`: add `'queued'` after `'preparing'`, and to `LIVE_RUN_STATES` (it holds a worktree and counts
  against the cap). Also update the runner's `LIVE_ENV_STATES` in `runs/state.ts`.
- `RunStatusSchema.waitingFor?: { envId?: uuid; label: string; ports: number[]; external?: boolean; pid?: number }`.
- `RunStartPayloadSchema.cardRef?: string` (for the runner's waiting text).
- `RunEnvironmentDtoSchema`: `urls: { baseUrl: string|null; apiUrl: string|null }` (default nulls), and
  `queue: { label: string; envId: string|null; ports: number[]; since: string } | null` (default null). Add them next
  to GWP-123's `origin`, `stopCause`, `stopProblem`, `inUse`, `idleMinutes`, `canTouch`.
- `DEFAULT_MAX_RUN_ENVIRONMENTS` 2 → 3, together with `apps/runner/src/config.ts` `maxRunEnvironments` default 3.
  This is needed for "two cards in Test plus a manual try"; a workstation can still set 2.

### 2. Runner

**`runs/ports.ts`**

- `isPortFree`: **no change** (GWP-123 already binds `127.0.0.1`, `0.0.0.0`, `::1` and `::`, with the no-IPv6 rule).
  Do not drop the wildcard binds: they also catch a holder on a non-loopback interface.
- `PortAllocator.pick(wanted, held, canMove, exclude?: ReadonlySet<number>)`: `exclude` is for retries after
  `EADDRINUSE`.
- Reuse `portHolder(port)` (GWP-123) to name an outside holder; do not write a second `/proc` lookup.

**`runs/manager.ts`**

- `EnvState` (`runs/state.ts`): add `reserved?: Record<string /* svc/port lower */, number>`,
  `waitingFor?: {...}`, `queuedAt?: number`, `cardRef?: string` (next to GWP-123's `stopProblem`).
- `heldPorts()`: keep GWP-123's `stopProblem` ports and also add `reserved` ports of every live environment (including
  `queued` ones that already reserved, see below).
- **`admit(env, defs)` (new), called at the top of `replayPlan` before the setup steps** (it covers start, restart and
  revive):
  1. For each service in start order and each port: `movable = !!port.envVar && !fixedPorts(def).includes(port)`.
  2. Loop: for each fixed port, find the holder, in this order:
     - another **live** environment whose services or `reserved` hold it;
     - an environment that **could not stop** (`env.stopProblem` lists the port; its state is `failed`, not live).
       Label: "the environment of GWP-77 (it could not stop: port 5173 is still held by node (pid 1234))". The process
       that holds the port is outside that environment's group, so treat it like an outside holder for the time limit
       below; it frees through GWP-123's `portsFreed()` (Stop again, or the 30 s re-check);
     - a process outside every environment (`!isPortFree`), named with `portHolder()`.
     FIFO: an older `queued` environment that wants the same fixed port goes first.
  3. Nothing blocks: pick every port now (fixed = default; movable = `alloc.pick(...)` with `held` including what was
     just reserved), store `env.reserved`, clear `waitingFor`, and set state back to `starting`.
  4. Something blocks: `env.state = 'queued'`, `env.waitingFor = {envId, label, ports}`, and
     `env.activity = 'waiting for the environment of <GWP-77 | manual (branch)> to stop'`. Save and report, then await
     `this.queueWake` (a promise renewed by `wakeQueue()`) or `sleep(superviseMs)`. Return `aborted` if the
     environment is stopped meanwhile (`gone()`).
  5. Holder outside any environment, or a could-not-stop environment: same wait, `label = 'a process outside the
     environments (node, pid N)'` (or the could-not-stop label above). Give up after `timing.queueExternalMs` (default
     10 min) with `replayFailed(env, 'port 5173 is held by ... outside every environment ...')`.
  6. A queued environment never signals or stops anything. It only reads state (`isPortFree`, `portHolder` and the
     other environments' saved state are all read-only).
- `wakeQueue()`: called from **`finish()`** (the environment is now `stopped` or `failed` after GWP-123's port check in
  `teardown()`) **and from `portsFreed()`** (a could-not-stop environment whose ports freed, reached from `stopAgain()`
  and from `tick()`'s 30 s re-check). Also call it once per `tick()` as a safety net. Waking on a `finishHeld()` result
  is harmless: `admit` re-checks and keeps waiting.
- `bringUp`: use `env.reserved[svc/port]` when present. Just before spawn, re-check `isPortFree(port)`. If it is taken
  and the port is movable, re-pick; if it is fixed, return the existing error naming the holder (a rare race; it falls
  into `replayFailed`). DevOps path (`aom run service`, no reservation): unchanged allocation. A fixed port held by
  another **environment** now names it ("held by the environment of GWP-77; it stops at its verdict. Give the port an
  environment variable, or wait for it and run the command again"). The DevOps path does not queue in this card, see
  Risks.
- **EADDRINUSE retry**: when a service fails before it was ever healthy, its log tail matches
  `/EADDRINUSE|address already in use|port \d+ is (already )?in use/i`, and the port is movable, then stop it (its group,
  through GWP-123's `stopService`), pick a new port with `exclude` = the failed one, and respawn. Do this at most twice,
  then fail as today.
- `serviceEnv`: order is env file → plan `env` (after `substitute` + `rewriteLoopbackPorts`) → `servicePortVariables`
  → each port's own `envVar`. Standard variables do not override a plan `env` key of the same name. Document that the
  plan wins.
- `rewriteLoopbackPorts(text, env)` (new, in `runs/text.ts`): in a loopback URL
  (`localhost|127.0.0.1|0.0.0.0|[::1]`), replace `:<wanted>` by `:<port>` for every port of **this** environment whose
  allocation moved (`wanted !== port`). Apply it to plan `env` values and to http health URLs. Never apply it to
  commands; the detector flags those, and a hard-coded command port makes the port fixed.
- `substitute()` (`runs/text.ts`): an unmatched `${NAME}` falls back to the standard variables map (`PORT`, `WEB_PORT`,
  `API_PORT`, `<SVC>_PORT`, `BASE_URL`, `API_URL`). It needs an optional third argument `vars`, and all callers pass it.
- `probe()`: http health uses `substitute(..., vars)` then `rewriteLoopbackPorts`. For a tcp health check with a number,
  map a number equal to a service port's `wanted` to its allocated `port`.
- Replay setup steps: `runStep(env, step, cwd, envPortVariables(reservedAsServices))`, so build steps can bake URLs.
- `testEnvironment(envId)`: add `urls: envUrls(...)` and `queue` (from `waitingFor`).
- `report()`: send `waitingFor` with `run.status` (next to GWP-123's `stopProblem`). Add `queued` handling wherever the
  code switches on env state (`recompute` must not turn `queued` into `starting` while waiting).
- `tick()`: a `queued` environment is live, so the runner's TTL safety net still applies to it (the server's longest
  run); that is the intended upper bound. It must not be treated as an unhealthy start.
- `startEnv`: store `p.cardRef`.

**`shifts/supervisor.ts`** (where `AOM_ENV_FORWARDS` is set): from `runs.testEnvironment(envId).urls`, set
`s.env.BASE_URL` and `s.env.API_URL` (only when not null). The forwarders keep port numbers, so the same URLs work
inside `aom-env`.

**`testing/environment-note.ts`**: add the line "`BASE_URL=<...>` (the web app) and `API_URL=<...>` (the server) are
set in your shell and point at this card's own environment; pass them to your tests (for example Playwright `baseURL:
process.env.BASE_URL`)." **`testing/tester-env.ts`** (`aom env info`): print the same two lines.

### 3. Server

- **Migration `apps/server/migrations/3039_run_env_queue.sql`** (the next free number after GWP-123's `3037` and
  `3038`; take the next free one if another card took 3039 first). GWP-123 added no states, so the CHECK list is the one
  from `1900_run_environments.sql` plus `queued`. The constraint is inline and unnamed, so Postgres named it
  `run_environments_state_check`:
  ```sql
  ALTER TABLE run_environments DROP CONSTRAINT IF EXISTS run_environments_state_check;
  ALTER TABLE run_environments ADD CONSTRAINT run_environments_state_check CHECK (state IN
    ('requested','preparing','queued','starting','healthy','degraded','stopping','stopped','failed'));
  ALTER TABLE run_environments ADD COLUMN IF NOT EXISTS waiting_for jsonb;
  ALTER TABLE run_environments ADD COLUMN IF NOT EXISTS queued_at timestamptz;
  ```
- `commands/runs.ts` `applyRunStatus`: store `waiting_for` (null when absent). Set `queued_at` on entering `queued`,
  and clear both on leaving. The first time an environment enters `queued`, post a card or system message: "The test
  environment for GWP-80 waits for the environment of GWP-77 to stop: the app has a fixed port (5173). It starts by itself
  afterwards." **On leaving `queued` for `starting`**, set `started_at = now` and, for a manual environment,
  `expires_at = now + ttlHours`, so the time spent queued counts neither against GWP-123's idle ceiling
  (`idleCeilingOf` = `started_at` + longest run) nor against the pre-ready longest run.
- **`pastPurpose()` (GWP-123, `commands/runs.ts` ~l.1547)**: the `idle` rule skips the pre-ready states
  `('requested','preparing','starting')`; add `'queued'` to that list, so a queued manual environment is never stopped
  as idle (its purpose has not started). The `ttl` rule (the longest run) still applies, as the upper bound of a wait.
  The `card_left_test` rule must keep applying to a queued test environment (its card left Test: stop it, which also
  takes it out of the queue). The `not_ready` replay rule names `('preparing','starting')` and so does not fire while
  queued; leave it that way.
- DTO mapping (`ENV_SQL` → `RunEnvironmentDto` in `commands/runs.ts`): `urls = envUrls(services_status)`,
  `queue = waiting_for && state==='queued' ? {...} : null`.
- `startTestRunIn` and `startRun`: pass `cardRef: card.ref` in the `run.start` payload.
- `test-environments.ts`: `LIVE` already counts `queued` (`state NOT IN ('stopped','failed')`), so a queued card is not
  provisioned twice, and `shiftEnvironmentFor` still needs `healthy`, so the tester does not start early. A claimed
  test environment is never `ttl`-stopped (GWP-123), so the queue time does not use up its lifetime.
- `runner-gateway/brief.ts`: no change needed. The runner adds the live URLs to the tester's instructions, because it
  owns the allocation. Do not add a second source of truth.

### 4. Web

- `apps/web/src/components/runs/RunPanel.tsx` (card page, project board, Environments page; GWP-123 already added the
  purpose label, time left, "Could not stop" with Stop again and the keep-alive here): add `ENV_STATE_LABEL.queued =
  'Queued'` and `ENV_TONE.queued = 'neutral'` (both are exhaustive `Record<RunEnvState, …>`). While queued, show
  `env.queue.label`, the activity text "waiting for the environment of GWP-77 to stop" and the ports it waits for, in the
  same place as GWP-123's expiry line. Show `env.urls.baseUrl` and `apiUrl` as "App: …" and "API: …" links. Do not add
  a second panel.
- `apps/web/src/components/environments/YourAppCard.tsx`: under `RunStepsCard`, add `PortVariablesNote` (new,
  `components/runs/PortVariablesNote.tsx`) fed by `o.projectPlan?.plan`:
  - a table "Variables your app can read": `PORT` (each service's own port), `WEB_PORT`, `API_PORT`, `<SVC>_PORT`,
    `BASE_URL`, `API_URL`, plus each port's own variable (from `describePortVariables`);
  - for each `detectHardcodedPorts` hit, a warning `Callout`: "web: the start command sets port 5173 (`--port 5173`).
    Two test copies can't run at once, so the second waits. Use `${port}` or read `WEB_PORT`." Ports without a
    variable get the same warning ("this port has no variable: …").
  - The same warnings appear in the guided step editor when a step is saved (`RunStepsEditor`), if that is cheap. It is
    optional.
- Help text (`apps/web/src/help/...` for environments, if an article covers ports) links to the docs section.

### 5. Docs

- `docs/RUNNER.md` (the "Services. … Ports:" paragraph and `maxRunEnvironments`): reservation before setup, standard
  variables, health rewrite, EADDRINUSE retry, the queue (it waits for the holder's own teardown and port check, including
  a "could not stop" holder) and its outside-holder limit, default cap 3. Mention that the free check covers v4 and v6
  (GWP-123).
- `docs/USER-GUIDE.md` (environments / Your app section): "Make your app read its port": the variables table, BASE_URL
  and API_URL for tests, examples (Node `process.env.PORT`, Vite `server.port: Number(process.env.WEB_PORT ?? 5173)` with
  `strictPort: true`, proxy target `process.env.API_URL`), and what "Queued" means.
- `docs/design/run-and-integration-tests.md` D5: replace "Starting a second one offers 'Stop <branch> and start'" with
  the queue (GWP-123's lifecycle section stays as it is).

### Data model summary

`run_environments`: `state` gains `queued`, plus `waiting_for jsonb` and `queued_at timestamptz` (migration 3039).
Runner `EnvState`: `reserved`, `waitingFor`, `queuedAt`, `cardRef`. Protocol: `run.start.cardRef`,
`run.status.waitingFor`. DTO: `urls`, `queue`.

## Acceptance criteria → design

| Criterion | Where |
|---|---|
| Two environments run at once on different ports; each E2E reaches its own app | `admit` reserves distinct ports (held + reserved + could-not-stop ports, GWP-123's v4+v6 check). Standard variables plus `rewriteLoopbackPorts` wire web→API inside the environment. `BASE_URL` and `API_URL` in the tester's shell come from its own environment. |
| Start steps and health checks receive PORT, WEB_PORT, `<SVC>_PORT`; health probes allocated ports | `servicePortVariables` in `serviceEnv`, `envPortVariables` for replay setup steps, `substitute(vars)` + `rewriteLoopbackPorts` + tcp mapping in `probe()`. |
| Allocated ports are free loopback ports no other environment holds | `isPortFree` (GWP-123), `heldPorts` incl. reservations and `stopProblem`, re-check before spawn, EADDRINUSE retry. |
| Your app page lists variables and warns on hard-coded ports | `PortVariablesNote` + `describePortVariables` / `detectHardcodedPorts`. |
| Fixed-port app: second environment queues, shows the waiting text, starts by itself | `admit` → `queued` + `waitingFor` + activity text. `wakeQueue()` from `finish()` and `portsFreed()` (both after GWP-123's port check). Never touches the holder. Not idle-swept while queued. RunPanel shows Queued. |
| Prod: two cards + a manual try, no clash | Cap 3, allocation for movable ports, queue for fixed ones, GWP-123's v6 free check (root cause of the Vite crash). Verify the prod plan declares `AOM_PORT` / `AOM_WEB_PORT` and wires `API_PROXY_TARGET`; the new warnings make it visible. |
| Docs | Section 5. |

## Tests

Unit tests (builder):

- `packages/shared/test/port-vars.test.ts`: prefixes, web/API resolution, variables, URLs, detector hits (`--port
  5173`, `--port=4600`, `PORT=4600 node`, `localhost:5173` in env, `tcp:5173`) and non-hits (`${port}`, `$PORT`,
  `${WEB_PORT}`, an unrelated number), `fixedPorts`.
- `apps/runner/test/run-ports.test.ts` (or the existing ports test): distinct ports across picks, held and excluded
  ports skipped, reserved ports skipped. (`isPortFree`'s v6 case is GWP-123's.)
- `apps/runner/test` manager tests with a fake `isPortFree`, `checkPorts` and `launcher` (GWP-123's
  `run-teardown.test.ts` shows the hooks): two replays of the same plan get different ports and the right
  `PORT`/`WEB_PORT`/`API_URL`. A literal-port health URL is probed on the allocated port. A fixed port queues the second
  environment with the waiting text, starts after the first `finish()`, and never stops the first. A holder that could
  not stop (`stopProblem`) keeps the second queued; it starts after `portsFreed()`. The outside holder times out into
  `replayFailed`. Retry after `EADDRINUSE`.
- `rewriteLoopbackPorts` and `substitute(vars)` in a `runs/text` test.
- Server: `applyRunStatus` stores and clears `waiting_for`, and resets `started_at`/`expires_at` on leaving `queued`;
  `pastPurpose` does not return a queued manual environment as `idle`; DTO `urls` and `queue`.
- Web: RunPanel shows Queued + the text + URLs; the Your app note shows variables and the warning.

For the testers: the two-sample-app integration (one app reads PORT/WEB_PORT, one hard-codes its port), the E2E on the
Environments page and the card, and prod UAT (two GWP cards in Test plus a manual try).

## Risks

- **Prod plan wiring.** The GWP plan on the prod workstation is not visible from here. If its web service has no
  `envVar` (AOM_WEB_PORT) or its server none (AOM_PORT), environments queue (correct, but serial). If `API_PROXY_TARGET`
  is not wired, `rewriteLoopbackPorts` only helps when the plan sets it to a literal loopback URL. If the plan does not
  set it at all, Vite's built-in default 4600 is invisible to the runner. The Your app page then needs to warn "web has
  no way to reach the moved server". The detector cannot see vite.config defaults, so DevOps or the owner must add
  `API_PROXY_TARGET: ${API_URL}` to the web service's env. Call this out in the docs and the DevOps run instructions
  (`aom run` brief text in manager.ts: "wire cross-service URLs with `${svc.port}` or `${API_URL}`").
- **Vite `strictPort`.** Without `strictPort`, Vite silently moves to the next port when the given one is taken, and
  health then fails. The docs recommend `strictPort: true`, and the EADDRINUSE retry does not see this case.
- **The DevOps path does not queue.** While DevOps builds a plan by hand, a fixed port held by another environment is
  still an error, but it names the holder. Once a plan exists every start goes through `admit`. Keeping a DevOps shift
  blocked in a queue would hold the shift for an unknown time.
- **`localhost` vs `::1` in URLs.** The tester's socat forwarders bind 127.0.0.1. Node ≥ 20 (autoSelectFamily) and
  Chromium fall back between families, so `localhost` works. If a tool does not, the tester can use `127.0.0.1`. The note
  says so.
- **Cap 3** means more memory use on small workstations. It stays configurable.
- **Standard variable names** (`PORT`, `BASE_URL`) can clash with an app that uses them for something else. The plan's
  own `env` wins, and the docs say how to override.
- **This repository's own E2E harness** (`e2e/support/env.ts`) reads `AOM_E2E_PORT` (4601) and starts its own stack,
  so two testers running it at once still collide there. This is outside this card (and E2E files are the tester's);
  it is suggested as a backlog item.

## Assumption review against the landed GWP-123 (base `141c158d`)

| # | Assumption | Result | What the landed code does / what changed |
|---|---|---|---|
| 1 | `stopped` only after the port-free check, in or just before `finish()`; `wakeQueue()` hooks there | **Revised** | `teardown()` runs `checkPortsFree` and `doStop` then calls `finish()`, as assumed. But a could-not-stop environment becomes `stopped` later in `portsFreed()` (from `stopAgain()` and `tick()`), not in `finish()`. `wakeQueue()` is called from `finish()` **and** `portsFreed()`. |
| 2 | A "failed to stop" state keeps the env a port holder | **Revised** | There is no new state: it is `failed` + `env.stopProblem`. `heldPorts()` already adds the `stopProblem` ports (so allocation is safe), but such an env is not live, so `admit`'s holder search must look at `stopProblem` explicitly; otherwise it would mislabel it as an outside process. It waits with the outside-holder limit, since the holding process is outside that env's group. |
| 3 | GWP-123's check uses `isPortFree`, which this card changes to v4+v6 | **Revised** | `checkPortsFree` does use `isPortFree`, but GWP-123 already made `isPortFree` bind `127.0.0.1`, `0.0.0.0`, `::1` and `::` with the no-IPv6 rule. This card no longer changes `isPortFree` (finding 1 is closed); it reuses `portHolder()` to name outside holders. |
| 4 | GWP-123 adds a migration; this card's comes after and merges the CHECK list | Holds | GWP-123 added `3037_run_env_lifecycle.sql` and `3038_run_env_started_at.sql` (columns only, no new states). This card takes `3039` and recreates `run_environments_state_check` with `queued`. |
| 5 | Idle and purpose timers do not run while queued | **Revised** | `pastPurpose()`'s `idle` rule skips only `('requested','preparing','starting')`, so a queued manual env would be idle-stopped. Add `'queued'` to that list. Also reset `started_at` (and a manual env's pre-ready `expires_at`) on leaving `queued`, so the queue time does not count against `idleCeilingOf`. |
| 6 | GWP-123 adds time left and Stop to RunPanel; merge, do not duplicate | Holds | RunPanel has GWP-123's purpose label, expiry/idle line, "Could not stop" + Stop again and keep-alive. Queued and URLs go into the same component. |
| 7 | Teardown stops only the env's own process group | Holds | `stopGroup(pgid, startTime, …)` signals only the group, and only while it is still the runner's (`ownGroup`). The queue adds no killing. |
