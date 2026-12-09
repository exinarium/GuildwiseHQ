# GWP-183: containers a DevOps shift starts are labelled, torn down at request end, and reported by hygiene

## Question

DevOps shifts start containers (test sites, release checks) that nobody removes. On the devbox three of them ran for
two weeks with `restart=unless-stopped`, holding ports 4710, 4715 and 4725. How do we make sure that:

1. every container a DevOps shift creates is labelled with its request, shift, card and creation time,
2. those containers are stopped and removed when the request ends, unless a time-limited keep was given,
3. the hygiene run reports old unlabelled, leftover and expired-keep containers on one Desk item, without ever
   removing an unlabelled container?

## Findings

### Where DevOps containers come from

- Since quiet approvals, a DevOps request shift never runs unboxed. Only the **outer box** (`devopsMode === 'outside'`)
  reaches Docker, and only through the gatekeeper `apps/runner/src/box/docker-proxy.ts` (`DockerGate`). The
  supervisor passes `dockerGate` to the adapter (`supervisor.ts` ~2623, `s.docker.gate`). `adapters/claude-code.ts`
  starts the proxy in two places (Linux ~1964 and macOS ~2314) with `policy: { instance, bindRoots, roBindRoots,
  containerEgress }`. The proxy knows nothing about the request yet.
- `DockerGate.createContainer` already rebuilds the body and sets `Labels: labelsOf(b.Labels, instance)`. That merges
  the shift's labels and then forces `guildwise.runner=<instance>`. So the runner already wins on that one key, and
  this is the place to add more runner keys.
- The guard's `scanDocker` (`devops/guard.ts`) only allows read verbs (`ps`, `inspect`, ...). It does not need a change.
- Other containers on the same daemon, which this card must not touch:
  - **Run manager** (`runs/manager.ts`): runs the project's own `docker`/`docker compose` commands outside the sandbox.
    These containers have no runner label. `RunManager.ownedPorts()` gives the host ports of live environments.
  - **CI services / port bridges** (`ci/postgres.ts`, `box/port-bridge.ts`): `guildwise.runner=<instance>` plus
    `guildwise.project` or `guildwise.role`. They are swept by `sweepCiServices`.
  - **Test services** (`aom test-services up`, `box/test-services.ts`): `guildwise.runner` plus `guildwise.project`.
  - On a **shared daemon** (`--docker shared`, the devbox), other runners' containers (`guildwise.runner=<other>`)
    and the owner's own (for example `aom-postgres`).
- All gate objects of one runner share one `instance` label (`sha256(paths.root)`), so the label alone cannot tell
  one request's containers from another's.

### Docker cannot add labels to an existing container

`docker container update` changes only resources and the restart policy, not labels. A label exists only if it is set
at create. So a keep that must show as labels (requirement 3, and the planner's "expiry must come from the container
labels, not memory") has to be stated **when the container is created**. A keep asked for afterwards, in the result,
cannot become a label. This decides the keep design below.

### How a request ends, and what the runner learns

`DEVOPS_REQUEST_TERMINAL` (`packages/shared/src/events/devops.ts`) has only `done`, `failed` and `cancelled`. The card's other names map onto them:

| Card's term | Server path | Status |
|---|---|---|
| done | `devops_done` report (`commands/devops.ts` ~1419; a conflict move can turn it into failed) | done / failed |
| failed, timed out | `devopsShiftEndEvents` (crashed, timeout, no_report, refused locally) | failed |
| failed | approval denied (`DevOpsApprovalResolved`, projection sets `failed`) | failed |
| failed | run environment failure (`commands/runs.ts` ~857) | failed |
| retired | `failDevopsRequestEvents` (workstation unpaired, serving off) | failed |
| cancelled | `cancelDevopsRequestIn`, also "no longer needed" | cancelled |

**Decision: `DEVOPS_REQUEST_TERMINAL` stays as it is.** "Retired" and "timed out" are not statuses. They are reasons
for `failed`.

The runner hears only about cancel (`devops.cancel` command). It does not hear when a request fails on the server
(approval denied, run failure, retire, shift-end failure). The runner cannot copy those server rules reliably.
The server already has:

- a durable server-to-runner queue (`enqueueRunnerCommand` → `runner_commands`, delivered on connect), and
- **reactors** (`store.react(fn)`, `pg-event-store.ts`): hooks inside every live append transaction, after projection,
  that never run on a projection rebuild. `createBacklogLinkReactor` in `app.ts:464` is the precedent.

So one reactor can see every move into a terminal status, at one place, in the same transaction.

### Hygiene today

- The runner runs hygiene as a fixed routine with no AI session (`supervisor.ts` `runHygieneShift` → `runHygiene` in
  `devops/hygiene.ts`). It reports with `devops_done` data `{ summary, commands, hygiene: HygieneReport }`.
- The server turns that into events in `hygieneReportEvents` (`apps/server/src/commands/hygiene.ts`). Desk dedup has
  two existing patterns: `subjectKey` plus `anyItemForSubject` (NOT PUSHED, one per sha), and `DeskItemUpdated` for "an
  open notice now says something else".
- A hygiene shift can already ask the server through shift RPC (`this.deps.rpc(shiftId, 'hygiene.change_state', ...)`;
  runner.ts routes it to `this.rpc` → server). So the runner can ask the server "which of these requests are terminal?"
  during hygiene.

## Options compared

### Telling the runner that a request ended

| Option | For | Against |
|---|---|---|
| A. Runner guesses from its own shift outcome and `devops.cancel` | no server change | misses approval denied, run failure and retire; copies server rules; wrong on requeue |
| B. Server enqueues a new `devops.closed` command at each completion site (5+ places) | explicit | easy to miss a site, now or later |
| **C. One server reactor enqueues `devops.closed` whenever a request row becomes terminal** | one place, transactional, durable, covers future paths | small new reactor |
| D. Only an hourly runner reconcile through RPC | no push | containers live up to an hour or more; needs a shift for the RPC |

**Recommendation: C**, with hygiene (b) as the backstop: hygiene asks the server for request states, which covers a
runner that was offline or too old when the command was sent.

### Keep

| Option | For | Against |
|---|---|---|
| **K1. Keep labels at create (`--label guildwise.keep.until=... --label guildwise.keep.reason=...`), checked by the gate** | real labels; restart-safe with no runner state; expiry read from the container | the engineer must decide when creating the container (recreate it to keep it) |
| K2. `aom devops-done --keep <name> --reason --until`, stored in a runner file | decided at the end | not labels (Docker cannot relabel); a second store to keep in step |

**Recommendation: K1.** The request **result** still lists every kept container: the runner measures them and
attaches them to the `devops_done` data, the same way it attaches `conflictMove`. That meets "the result lists it",
"reason and expiry labels" and "restart-safe from labels". The DevOps note tells the engineer to put the keep labels on
`docker run` / in the compose file.

## Design

### 1. Labels (runner, `box/docker-proxy.ts`)

New exported constants (in `docker-proxy.ts`, or a small `box/devops-labels.ts` both sides import):

```ts
export const REQUEST_LABEL = 'guildwise.devops.request';
export const SHIFT_LABEL   = 'guildwise.devops.shift';
export const CARD_LABEL    = 'guildwise.devops.card';
export const CREATED_LABEL = 'guildwise.devops.created';   // ISO 8601 UTC
export const KEEP_UNTIL_LABEL  = 'guildwise.keep.until';    // ISO 8601, shift-supplied, checked
export const KEEP_REASON_LABEL = 'guildwise.keep.reason';   // 1..200 chars, shift-supplied, checked
export const KEEP_REJECTED_LABEL = 'guildwise.keep.rejected'; // runner-set: why a keep was refused
export const DEVOPS_KEEP_MAX_MS = 14 * 24 * 3_600_000;      // no keep-forever
```

`DockerProxyPolicy` gets `owner?: { requestId: string; shiftId: string; cardRef?: string }` and `now?: () => number`
(for tests).

`createContainer` (and `createNetwork`, `createVolume` for the request label, so teardown can also remove the
request's networks):

- **No `owner` → refuse the create** (403, "a container from a DevOps shift needs its request labels; this session has
  none"). This is the "labels cannot be applied → refused" rule. Network and volume creates may keep working without
  an owner (they hold no ports); only containers are refused.
- Labels are built in this order, so the runner always wins:
  1. the shift's labels, **with every key starting `guildwise.` dropped** except the two keep keys,
  2. the keep check: both keep keys present, `until` parses (`Date.parse`), `now < until <= now + DEVOPS_KEEP_MAX_MS`,
     reason trimmed to 1..200 chars → keep both (`until` normalised to `toISOString()`). Otherwise drop both and set
     `guildwise.keep.rejected=<short why>`: "no reason", "no expiry", "expiry in the past", "expiry more than 14
     days away", "expiry is not a date". **The create still goes ahead**; the container is removed at request end
     like any other.
  3. the runner keys: `guildwise.runner`, `REQUEST_LABEL`, `SHIFT_LABEL`, `CARD_LABEL` (only when there is a card
     ref), `CREATED_LABEL = new Date(now()).toISOString()`.
- A shift value for `guildwise.devops.request` and similar is replaced. That meets "conflicting values end with the
  runner's values".

Wiring: `supervisor.ts` ~2623 passes `dockerGate: { ...s.docker.gate, owner: { requestId: msg.devops.requestId,
shiftId: msg.shiftId, cardRef } }`. The card ref comes from `msg.brief` if the DevOps brief carries one; otherwise
leave it out (it is optional). `adapters/types.ts` `dockerGate` gains `owner?`, and both `startDockerProxy` calls in
`claude-code.ts` pass `policy.owner`.

### 2. Teardown module (runner, new `apps/runner/src/devops/containers.ts`)

The functions take a docker `Api` (the `dockerApi(socket)` shape from `box/test-services.ts`) so tests can pass a
fake daemon. A sketch:

```ts
export const DEVOPS_CONTAINER_REPORT_AGE_MS = 3 * 24 * 3_600_000; // the hygiene age threshold (one constant)

export interface Removal { id: string; name: string; image: string; requestId?: string; reason: string; ok: boolean; error?: string }

/** Every container of this runner labelled with `requestId`; kept ones (valid keep, not expired) are spared. */
export async function teardownRequest(api, o: { instance; requestId; reason; now; log; audit? }):
  Promise<{ removed: Removal[]; kept: KeptContainer[]; failed: Removal[] }>;

/** Kept containers past their `guildwise.keep.until`: removed with reason "keep expired: <reason>". */
export async function expireKeptContainers(api, o: { instance; now; log; audit? }): Promise<{ removed; failed; nextExpiry?: number }>;

/** What a request would leave or remove now (for the devops_done result), no changes made. */
export async function requestContainers(api, o: { instance; requestId; now }): Promise<{ kept; toRemove }>;

/** Hygiene: classify every container on the daemon (section 5). */
export async function scanContainers(api, o: {...}): Promise<HygieneContainers>;
```

Rules for every teardown:

- List with `GET /containers/json?all=true&filters={"label":["guildwise.runner=<instance>","guildwise.devops.request=<id>"]}`.
  Both filters must match (Docker ANDs label filters). This alone keeps run-manager containers (no runner label),
  CI/test services (no request label) and other requests' containers out.
- For each container: `POST /containers/{id}/stop?t=10` (errors ignored), then
  `DELETE /containers/{id}?force=true&v=true`. A force remove also takes out `unless-stopped`/`always` containers; a
  removed container is never restarted. `v=true` removes anonymous volumes only; named volumes stay.
- 404 means already gone → success. 409 "removal already in progress" → success. Anything else → a failure. It is
  logged and never thrown, the request outcome never changes, and the next hygiene run lists the container as (b).
- Then `DELETE /networks/{id}` for networks with the same two labels (errors ignored, for example a kept container
  still on it). Never the gate's shared `gw-<instance>-internal` network (it has no request label).
- **Every removal is logged** (`log.info`): `container teardown: removed <name> (<id12>, <image>) of DevOps request
  <requestId8>: <reason>`. Failures go to `log.warn` with the error. The runner also sends a best-effort
  `devops.audit` entry (`kind: 'shift'`, `sessionRef: requestId`, `decision: 'allowed'`, `rule:
  'container_teardown'`, `command: 'docker rm -f <name>  # <reason>'`) so the owner sees it in the DevOps audit list.
  Reasons are fixed strings: `request done`, `request failed`, `request cancelled`, `keep expired: <keep reason>`,
  `hygiene: request <status>, container left behind`.

### 3. Request end (server reactor → runner command)

**Shared** (`packages/shared/src/protocol/runner.ts`): add the command `'devops.closed'` to the command list and
payload schemas:

```ts
'devops.closed': z.object({ requestId: z.uuid(), attempt: z.number().int().min(1), status: z.enum(['done','failed','cancelled']) }),
```

**Server**, new `apps/server/src/commands/devops-closed.ts`:

```ts
const TERMINAL_EVENTS = new Set(['DevOpsRequestCompleted', 'DevOpsRequestCancelled', 'DevOpsApprovalResolved']);
export function createDevopsClosedReactor(ctx: Ctx): Reactor {
  return async (tx, stored) => {
    const ids = new Set(stored.filter(e => TERMINAL_EVENTS.has(e.event.type)).map(e => (e.event.payload as {requestId:string}).requestId));
    for (const id of ids) {
      const r = await one(tx, 'SELECT id, workstation_id, status, attempt FROM devops_requests WHERE id=$1', [id]);
      if (!r || !r.workstation_id || !isDevopsRequestTerminal(r.status)) continue;   // approval granted → queued: nothing
      await enqueueRunnerCommand(tx, r.workstation_id, 'devops.closed', { requestId: r.id, attempt: r.attempt ?? 1, status: r.status });
      afterCommit(tx, () => deliver(ctx, [r.workstation_id]));   // as devops-cancel.ts does, if available to reactors
    }
  };
}
```

Register it in `app.ts` next to `store.react(createBacklogLinkReactor(ctx))`. Reactors run only on live appends, so a
rebuild never sends commands again. Cancel still sends `devops.cancel` as today (it stops the shift); `devops.closed`
comes as well and does the teardown. Both are idempotent.

Optional, recommended: in the server's `command.result` handling for `devops.closed`, post one system message on the
request thread when something was removed or failed ("Removed 2 containers this request left: a (request done), b
...; could not remove c: <error>").

**Runner** (`runner.ts` command switch, next to `devops.cancel` ~5491):

```ts
} else if (command === 'devops.closed') {
  done(true, await this.closeDevopsRequest(CommandPayloadSchemas['devops.closed'].parse(payload)));
}
```

`closeDevopsRequest`:

- Skip (return `{ skipped: 'a later attempt runs' }`) when `this.startedAttempts.get(requestId) > attempt`, or when
  `this.supervisor.devopsShiftOfRequest(requestId)` names a live shift (a retry already runs here).
- Docker off (`!daemonSocket(...)` or `!policy.ceiling.docker`) → `{ skipped: 'no Docker' }`.
- Otherwise `teardownRequest(dockerApi(socket), { instance, requestId, reason: \`request ${status}\`, ... })`. Return a
  compact `{ removed: [{name, reason}], kept: [{name, until, reason}], failed: [{name, error}] }`.

An older runner answers "command devops.closed is not supported by this runner version": that is harmless, and
hygiene still lists its leftovers.

### 4. The result lists kept containers (runner `submitOnce`, shared `DevopsDoneDataSchema`)

- `packages/shared/src/devops/index.ts` `DevopsDoneDataSchema` gains an optional, runner-only field:

  ```ts
  containers: z.object({
    kept: z.array(z.object({ id: z.string(), name: z.string(), image: z.string(), until: z.iso.datetime(), reason: z.string().max(200) })).max(50),
    removing: z.array(z.object({ id: z.string(), name: z.string(), image: z.string(), keepRejected: z.string().optional() })).max(50),
  }).optional(),
  ```

- In `supervisor.ts` `submitOnce`, next to the `conflictMove` overwrite: for a `devops_done` from a DevOps request
  shift (not hygiene), drop any `containers` the session sent. When the shift had Docker (`s.docker?.state ===
  'gate'`), attach the runner's own `requestContainers(...)` (2 s budget; on error leave it out). Also append one line
  to `summary`/`note`, for example `Containers: kept gwp238-e2e-hosted until 2026-12-12T10:00Z (test site for GWP-238);
  removed at the end of the request: x, y; keep refused for z (no reason).`
- Server `commands/devops.ts`: nothing to validate beyond the schema. The summary line reaches the thread handoff
  message and `result_summary` as it is.
- The removal itself happens on `devops.closed`, after the server accepted the terminal report. A rejected report
  removes nothing.

### 5. Kept containers expire, also across restarts (runner)

- `expireKeptContainers` lists ours with `filters={"label":["guildwise.runner=<instance>","guildwise.keep.until"]}`
  and removes those whose `until <= now`, with reason `keep expired: <keep reason>`. A container whose request has a
  live shift is removed anyway: the keep has run out.
- It is called in `runner.ts`: at start (inside `sweepDevops`, which already runs at start and every hour), and by a
  timer set to the earliest `nextExpiry` (`setTimeout(min(nextExpiry - now, DEVOPS_SWEEP_INTERVAL_MS))`, `unref`,
  re-armed after each run and after each `devops.closed`). Because the expiry is read from labels, a restart between
  keep and expiry changes nothing.
- Tests inject `devopsSweepNow` (it already exists) and a fake api.

### 6. Hygiene listing (runner `runHygieneShift`, shared `HygieneReport`, server Desk item)

**Runner** (`supervisor.ts` `runHygieneShift`, after `runHygiene`): call
`scanContainers(api, { instance, now, activeRequestIds, runOwnedPorts, requestStates })` when Docker is available.
Otherwise set `containers: { skipped: 'Docker is not available on this computer' }`.

- `activeRequestIds`: request ids of live DevOps shifts and of held `devops.task` approvals (as `devopsAgentInUse`
  reads them).
- `runOwnedPorts`: `deps.runs?.ownedPorts()` (do not change `RunManager`).
- `requestStates(ids)`: new shift RPC `hygiene.request_states` → `{ states: Record<id, status | null> }`, at most 200
  ids per call. Add it to the IPC method list (`packages/shared/src/protocol/ipc.ts`, next to `hygiene.change_state`).
  The server handler (`runner-gateway/handlers.ts` rpc switch) answers only for rows `WHERE id = ANY($1) AND
  workstation_id = <this connection's workstation>`. If the RPC fails, the states are unknown and (b) is skipped this
  run.

Classification (`GET /containers/json?all=true`, the whole daemon; inspect only when needed):

| Container | Action |
|---|---|
| `guildwise.runner` = another instance | skip (another runner's) |
| ours, request label, request has a live shift or held task here | skip |
| ours, valid keep, not expired | skip (listed as kept in the summary only) |
| ours, keep expired | **teardown** (c); if it fails → finding `keep_expired` |
| ours, request label, server says terminal, no valid keep | **teardown** (b); if it fails → finding `request_ended` |
| ours, request label, state open or unknown | skip |
| ours, no request label, with `guildwise.project` or `guildwise.role` (CI, test services, bridges) | skip |
| ours without request label and none of those (for example gate containers from before this version), or no runner label at all, **and** a published port in `runOwnedPorts` | skip (run manager) |
| the same, older than `DEVOPS_CONTAINER_REPORT_AGE_MS` (`Created`) | finding `unlabelled`, **never removed** |
| the same, younger | skip |

**Shared** (`packages/shared/src/hygiene/index.ts`): `HygieneReportSchema` gains:

```ts
containers: z.object({
  skipped: z.string().optional(),
  removed: z.array(z.object({ id, name, image, requestId: z.string().optional(), reason: z.string() })).max(100).default([]),
  findings: z.array(z.object({
    id: z.string().max(80), name: z.string().max(200), image: z.string().max(300),
    createdAt: z.iso.datetime(), state: z.string().max(40),
    ports: z.array(z.string().max(60)).max(20),          // "127.0.0.1:4710->3000/tcp"
    labels: z.record(z.string(), z.string().max(300)),   // only guildwise.* and com.docker.compose.project/service, max 20
    why: z.enum(['unlabelled', 'request_ended', 'keep_expired']),
    detail: z.string().max(300),                         // "no owner label, 14 days old" / "request failed 2026-12-01; remove failed: ..."
  })).max(100).default([]),
}).optional(),
```

Only those label keys are copied, so no other label value (which could hold something sensitive) leaves the machine.
`summarizeHygiene` adds one line, for example: `Containers: removed 2 (x: request failed; y: keep expired), 3 listed
on the Desk.`

**Server** (`commands/hygiene.ts`, a new `leftoverContainersDeskEvents(tx, req, report.containers)` called from
`hygieneReportEvents`):

- `DESK_SUBKIND.leftoverContainers = 'leftover_containers'` (`packages/shared/src/testing/index.ts`).
  `subjectKey = leftover_containers:<workstationId>`. An org-scoped alert, `pinned: false`, addressed like the other
  workstation DevOps items. `data = { workstationId, containerIds: [...], findings }`.
- `containers` absent (older runner) or `skipped` → do nothing.
- No findings → if an item for the subject is open, resolve it (`acknowledged`, "The last hygiene run found no leftover
  containers"). No new item.
- Findings and an **open** item: the same set of `(id, why)` as its data → nothing. Otherwise `DeskItemUpdated` (title,
  body, data).
- Findings and **no open** item: read the newest item for the subject in any status
  (`ORDER BY created_at DESC LIMIT 1`). If every finding id is in its `data.containerIds`, the owner has already seen and
  dismissed them: nothing. Otherwise `DeskItemCreated`. This is "reported once, not once per run". Only a new container
  raises a new item.
- Title: `<n> leftover container(s) on <workstation>`. Body: one line each, `name — image — <age> days — <state> —
  ports — why (detail) — labels`, then "Hygiene never removes a container without a DevOps request label. Remove one
  with `docker rm -f <name>` if you do not need it."

### 7. Texts and docs

- The DevOps outer-box Docker note (the text added when `s.devopsMode === 'outside' && s.docker`, `supervisor.ts`
  ~2383, or its shared prompt in `packages/shared/src/prompt/devops.ts`) gets three sentences: containers you create
  are removed when the request ends; to keep one (for example a test site a card still uses), create it with `--label
  guildwise.keep.until=<ISO time, at most 14 days ahead> --label guildwise.keep.reason="<why>"` (in compose: `labels:`);
  a container without both is removed.
- `docs/RUNNER.md`, section "DevOps boxes (quiet approvals)", the gatekeeper bullet, plus a new short subsection "DevOps
  containers: labels, teardown and keep": the label keys, who sets them, refused creates, teardown triggers
  (`devops.closed`), keep rules (both labels, at most 14 days, `guildwise.keep.rejected`), expiry at start, hourly and at
  the next expiry, and the hygiene listing (3-day constant, never removes unlabelled, one Desk item).

## Files to change

| Area | File | Change |
|---|---|---|
| runner | `src/box/docker-proxy.ts` | label constants, `policy.owner`/`now`, `labelsOf` → runner-wins plus keep check, refuse a create without owner, request label on networks/volumes |
| runner | `src/adapters/types.ts`, `src/adapters/claude-code.ts` (2 sites) | pass `owner` into the proxy policy |
| runner | `src/shifts/supervisor.ts` | `dockerGate` with owner (~2623); `submitOnce` attaches `containers` to devops_done; `runHygieneShift` runs `scanContainers`; outer-box Docker note text |
| runner | `src/devops/containers.ts` (new) | teardown, expiry, request listing, hygiene scan |
| runner | `src/runner.ts` | `devops.closed` command; expiry in `sweepDevops` plus the next-expiry timer; `hygiene.request_states` goes to the server (default branch of the rpc router) |
| shared | `src/protocol/runner.ts` | `devops.closed` command and payload |
| shared | `src/protocol/ipc.ts` | `hygiene.request_states` method |
| shared | `src/devops/index.ts` | `DevopsDoneDataSchema.containers` |
| shared | `src/hygiene/index.ts` | `HygieneReportSchema.containers` |
| shared | `src/testing/index.ts` | `DESK_SUBKIND.leftoverContainers` |
| server | `src/commands/devops-closed.ts` (new), `src/app.ts` | reactor, registration; optional thread message on the command result |
| server | `src/runner-gateway/handlers.ts` | `hygiene.request_states` RPC |
| server | `src/commands/hygiene.ts` | `leftoverContainersDeskEvents` |
| docs | `docs/RUNNER.md` | as section 7 |

No migration is needed: `runner_commands`, `desk_items.subject_key` and `desk_items.data` already exist. There are no
new events (the Desk events and `DeskItemUpdated` already exist). The runner version goes up in
`apps/runner/src/version.ts` if the release process asks for it.

## Acceptance criteria → design

| Criterion | Where | Test |
|---|---|---|
| Created container has request, shift and created-at labels; refused when labels cannot be set | §1 | `docker-proxy-labels.test.ts`: `createContainer` with owner → labels present; without owner → 403 |
| A shift cannot override or strip the runner labels | §1 (drop `guildwise.*`, runner last) | same file: body Labels with a wrong `guildwise.devops.request`/`guildwise.runner` → the runner's values |
| No container left after done, failed or cancelled (incl. `unless-stopped`) | §2, §3 | `devops-containers.test.ts` with a fake daemon: two containers (one `RestartPolicy unless-stopped`), `teardownRequest` per status → none left; runner `devops.closed` handler test; server reactor test: Completed(done/failed), Cancelled and approval denied each enqueue `devops.closed`, an approval granted does not |
| Other requests' and run-manager containers untouched | §2 (two-label filter), §6 | fake daemon with request B's container plus an unlabelled container on an owned port: both survive A's teardown |
| A keep without reason or expiry is rejected and removed; a valid keep stays with labels and is listed in the result | §1 (`keep.rejected`), §4 | gate test of the rejected label; teardown skips a valid keep and removes a rejected one; `submitOnce` test: devops_done data carries `containers.kept` and a forged `containers` is replaced |
| A kept container is removed at expiry, also after a restart | §5 | `expireKeptContainers` with a clock past `until` → removed; a "restart" test: a new runner instance or plain function call with only the daemon state → removed |
| Teardown of an already-gone container: no error, outcome unchanged | §2 | fake daemon answers 404 → counted as removed, no throw |
| Hygiene reports an old unlabelled container once and does not remove it | §6 | runner: `scanContainers` lists it as `unlabelled`, no DELETE call, a 2-day-old one is not listed; server `hygiene-containers.test.ts`: first report → one `DeskItemCreated`; same report again (open) → no event; after resolve, the same set → no new item; a new id → new item |
| Leftover-request and expired-keep containers on the same single item with name, image, age, ports and reason | §6 | server test with three findings (`unlabelled`, `request_ended`, `keep_expired`) → one item whose body has each |
| Each removal logged with container, request and reason | §2 | assert the log line and audit entry in `devops-containers.test.ts` |

Suites for the builder: runner unit files above (next to `docker-proxy-cli-bodies.test.ts` and `hygiene.test.ts`),
shared vitest, and the server hygiene and reactor tests (these need Postgres, as CLAUDE.md says; run only those files).
The real-daemon check stays manual on the devbox (card test plan, "Manual").

## Risks and traps

- **Docker CLI and compose bodies.** Compose adds its own `com.docker.compose.*` labels. Only `guildwise.*` keys are
  dropped, so compose keeps working. Existing unit tests build `new DockerGate({...})` / `startDockerProxy` without an
  owner and create containers (`docker-proxy-cli-bodies.test.ts`, `quiet-approvals-phase-b.test.ts`,
  `devops-box-runner-built.test.ts`). They now get a 403, so give them an `owner` in their policy (a unit-test change,
  not an E2E one). Assertions on the exact `Labels` must include the new runner keys.
- **Refusing creates without an owner** affects only proxies started without `owner`. Every outer-box DevOps shift has
  `msg.devops.requestId`, so none should be without one. Check that no other caller starts the proxy (today: only
  `claude-code.ts`).
- **Shared daemon** (devbox, UAT plus production): hygiene sees containers of the owner and of other runners. Other
  runners' labelled ones are skipped. Unlabelled ones (for example `aom-postgres`) are listed once. Removal is never
  automatic.
- **Pre-existing gate containers** (made before this version, `guildwise.runner` only) are listed as `unlabelled` once
  they are older than 3 days. They are never removed automatically, which is the intended way to surface the devbox
  case.
- **Race with a retry**: `devops.closed` of attempt N arriving while attempt N+1 runs is skipped (attempt and live-shift
  check). A container created by N+1 is torn down when N+1 ends.
- **Old runner, new server**: `devops.closed` fails as "not supported". Old server, new runner: no `devops.closed`
  arrives; hygiene (b) via `hygiene.request_states` is not answered by an old server either. Expiry still works
  locally. Note this in the release notes.
- **macOS** (Docker Desktop/colima): only the Engine API is used (`/containers/json`, stop, delete, networks), so it
  behaves the same. `Created` is unix seconds on both.
- **GWP-189** (same group) also edits `docker-proxy.ts` and may start containers or builds from the runner for the
  post-merge run. Keep the label constants in one exported place. Any container GWP-189 makes outside the gate must
  carry `guildwise.runner` plus `guildwise.role` (or be removed by its own run), or hygiene will list it as
  `unlabelled` after 3 days.
- **Out of scope** (possible follow-ups): test services from `aom test-services up` keep their own lifecycle and are
  not torn down with the request; named volumes are not removed.
