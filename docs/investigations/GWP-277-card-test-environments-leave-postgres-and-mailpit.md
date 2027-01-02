# GWP-277: test environments leave Postgres and Mailpit containers running after they stop

## Question

On 2026-12-18 the devbox runner still had 16 containers named `gwp<card>-pg` and `gwp<card>-mail`. They came from
the stopped test environments of GWP-236, 240, 247, 255, 257, 259 and 266 and had been running for 34 to 36 hours.
The app showed those environments as stopped, and the published Postgres ports failed UAT's exposure check. Why do
the containers outlive their environment, and why does hygiene not remove them? How do we make every stop remove
them, and how does hygiene sweep the leftovers without touching anything else?

## Findings

### F1. The named code paths do not stop test environments

- `downTestServices` / `runTestServices` (`apps/runner/src/box/test-services.ts`) serve the recipe test services
  (`aom test-services up`, `Runner.testServicesUp`). Their containers are named `gw-<instance8>-<project>-<name>`
  and carry `guildwise.runner` + `guildwise.project`. They are not the leftovers and are not involved here.
- A card's test environment is a **run environment**. Every server stop path ends in `requestStopIn`, which sends
  `run.stop` to the runner. That covers the verdict (`endTestEnvironmentIn`), the end of a shift
  (`endTestEnvironmentForShiftIn`, `sweepTestEnvironments`), the hard stop (`testEnvironmentHardStop` → stop) and a
  manual stop. On the runner the stop runs `RunManager.stop` → `doStop` → `teardown` → `stopService`
  (`apps/runner/src/runs/manager.ts` ~595–725, 2498).
- `finish(...)` also calls `teardown` after a failed start and after `runner_restarted` (adopt with the services gone).
- The server marks an environment `stopped` **only** from the runner's `run.status` (`applyRunStatus`,
  `apps/server/src/commands/runs.ts` ~1188). It never does so on its own. So R2 ("status matches reality") is decided
  entirely by what the runner's teardown proves.

### F2. Teardown knows processes and ports, never containers

`teardown` kills step processes, stops each service (its `stopCmd`, then SIGTERM, then SIGKILL to the process group)
and checks that **the env's own allocated service ports** are free. Nothing lists or removes Docker containers:

- `docker_service` (`packages/shared/src/runs/templates.ts` 411) is `docker run --rm -p 127.0.0.1:${port}:<cport>
  <image>` with no `--name`, no labels and no `stopCmd`. A SIGTERM to the docker CLI is passed on to the container.
  A SIGKILL is not, and Postgres treats SIGTERM as a "smart" shutdown that waits for its clients to disconnect.
  The CLI is then SIGKILLed and the container stays up.
- A `docker run -d ...` **setup step** (`aom run step`) returns at once. The run manager never sees that container
  again.
- Only `compose_stack` has a `stopCmd` (`docker compose -p aom-run-<name>-<env8> down`).

### F3. Where the `gwp<card>-pg` names come from (inferred; not checked on devbox)

The string `gwp…-pg` / `-mail` appears nowhere in this repository, in Guildwise-Cloud or in the GWP delivery
recipe. The names were therefore typed by whoever built GWP's test environments: the DevOps engineer serving the
run request (`renderRunSection`, `packages/shared/src/prompt/devops.ts`). They hold the **card number**, which no
template fills in (`expandEnvId` fills in only `${envId}`, 8 hex characters). So each environment was set up by
hand, and the container was created in one of three ways:

| Case | How it was created | Labels on the container | Why it outlived the env |
|---|---|---|---|
| (a) | the DevOps shift via the Docker gatekeeper (`box/docker-proxy.ts`, outside mode) | `guildwise.runner`, `guildwise.devops.request=<R>`, `guildwise.devops.shift`, `guildwise.devops.card=GWP-n`, and very likely `guildwise.keep.until/reason` (the prompt tells DevOps to keep a container "for a test site the card still uses") | the request teardown spares valid keeps (≤14 days), and hygiene skips valid keeps |
| (b) | `aom run step` / `aom run service` with a literal `docker run [-d] --name gwpN-pg -p …` (host Docker, outside the sandbox) | none | teardown never looks at containers (F2) |
| (c) | an unboxed DevOps shell running `docker run` directly | none | nothing owns it |

The evidence points away from a supervised `aom run service` whose port is one of the env's allocated ports. Such a
service's published port would still be held, the port check would fail, and the env would show "could not stop",
not "stopped". So the leftovers published ports **outside** the env's allocated service ports: a setup step, case
(a) or case (c). I could not confirm which: Docker and the runner's data folder are not readable in the design
sandbox, and `aom devops` is not available at this stage. **The builder's first step is to have DevOps run the
read-only inspection in the test plan (Step 0)**. The design below covers (a) and (b) automatically. (c) cannot be
attributed safely, so it is listed rather than removed.

### F4. Hygiene cannot see them

`scanContainers` (`apps/runner/src/devops/containers.ts` 287) removes only containers that carry
`guildwise.runner=<instance>` and a request label, and only when that request has ended and has **no valid keep**.
It skips every container with `guildwise.project`/`guildwise.role`, and it lists an unlabelled container only after
`DEVOPS_CONTAINER_REPORT_AGE_MS` (3 days). The leftovers were 1.5 days old: either kept (a) or unlabelled and too
young (b, c). The server shows only `findings` on the Desk; `removed` reaches only the one-line shift summary.

## Options

1. **Per-environment Docker gatekeeper socket** (`DOCKER_HOST` = a proxy that labels everything the env creates).
   This is the most complete, but it changes how services start: proxy policy limits on binds, ports and egress
   apply, and an attached `docker run --rm` client would lose its socket on a runner restart, which breaks re-adopt.
   It goes against "do not change how test services are started". Rejected.
2. **Name-pattern sweep** (`^gwp\d+-(pg|mail)$`). This hard-codes one project's habit into the product and is the
   loose matching the constraints forbid. Rejected.
3. **Ownership by label and by exact facts the runner already holds (recommended).** The run manager adds labels
   to the `docker run`/`docker create` commands it launches, and recognises compose containers by their working
   directory label. Legacy containers are recognised by the exact `--name` values in the env's own recorded
   commands, and gatekeeper containers by the env's DevOps request id. Stop removes what the env owns, and hygiene
   removes what a non-live env still owns after asking the server.

## Recommendation and design (option 3)

### D1. Ownership: when a container belongs to run environment E (on this runner)

A container belongs to E if **any** of these hold (`instance` = the runner instance hash already used by
`dockerGate`):

- **O1, label (new containers).** `guildwise.run.env=<E full uuid>` and `guildwise.run.runner=<instance>`.
- **O2, compose.** The label `com.docker.compose.project.working_dir` lies inside one of E's run worktree paths
  (`env.sources[].path`, unique per env: `…/run-<env8>/…`). Compose v2 sets this label on every container.
- **O3, gatekeeper.** `guildwise.runner=<instance>` and `guildwise.devops.request=<R>`, where R is E's DevOps request
  (`env.requestId` on the runner, or `run_environments.devops_request_id` on the server). **Keep labels do not
  protect these containers once E has ended**: a keep made by an environment's own DevOps request lasts only as long
  as that environment. Keeps of any other request are left as they are (R4).
- **O4, legacy exact name.** The container's name equals a `--name X` / `--name=X` value parsed from E's own recorded
  docker argv (`env.steps[].cmd`, `env.services[].def.cmd`). Its `Created` time must also lie within
  [E.createdAt − 60 s, (E.endedAt ?? now) + 60 s]. This is an exact match against facts the runner recorded, not a
  prefix. It is what removes case (b) leftovers made before this change.

Never: containers with `guildwise.run.runner`/`guildwise.runner` of another instance; recipe test services and CI
services (`guildwise.project`, `guildwise.role` labels, `ci/postgres.ts` `sweepCiServices`); and any container
publishing a host port in `runs.ownedPorts()` of a **live** env other than E. That last guard is a safety net that is
already used by `scanContainers`.

### D2. New module `apps/runner/src/runs/run-containers.ts` (pure parts plus Docker calls)

```ts
export const RUN_ENV_LABEL = 'guildwise.run.env';
export const RUN_RUNNER_LABEL = 'guildwise.run.runner';
export const RUN_CARD_LABEL = 'guildwise.run.card';

/** `docker|podman [global opts] (run|create|container run|container create) …` → labels inserted right after the
 *  subcommand; any other argv (compose, exec, build, ps, a shell) is returned unchanged. */
export function withRunLabels(argv: string[], labels: Record<string, string>): string[];

/** Exact `--name X` / `--name=X` values of docker run/create argv (empty for anything else). */
export function dockerNames(argv: string[]): string[];

export interface RunOwner { envId: string; createdAt: number; endedAt?: number; worktrees: string[];
  names: string[]; requestId?: string | null; cardRef?: string }

/** O1–O4 for one container (ListedContainer from devops/containers.ts); null when not owned. */
export function ownerOf(c: ListedContainer, owners: RunOwner[], instance: string): { envId: string; by: 'label'|'compose'|'request'|'name' } | null;

/** List once (GET /containers/json?all=true), pick E's containers, remove each (stop t=10, DELETE force=true&v=true;
 *  404/409 = success). Never throws. */
export async function removeRunContainers(api: DockerCall, owner: RunOwner, o: { instance: string; log: ContainerLog;
  activeRequest?: (id: string) => boolean }): Promise<{ removed: Removal[]; failed: Removal[]; listError?: string }>;
```

- Global flags that take a value and must be skipped before the subcommand: `-H/--host`, `-c/--context`,
  `--config`, `-l/--log-level`, `--tlscacert/--tlscert/--tlskey`. If the subcommand cannot be found, leave the argv
  unchanged: O4 still covers named containers.
- Export the generic part of `removeOne` from `devops/containers.ts` (or move it to a small shared helper) so both
  use one remove routine. `v=true` removes only anonymous volumes; named volumes and networks are not touched
  (constraint).
- O3 in the stop path applies only when `activeRequest(requestId)` is false. While the env's DevOps request is still
  live, its own `teardownRequest` runs at request end, and hygiene removes any kept container later.

### D3. Run manager changes (`apps/runner/src/runs/manager.ts`, `apps/runner/src/runner.ts`)

- New dep `docker?: () => { api: DockerCall; instance: string } | null`. In `runner.ts`, build it like
  `dockerGate`: `daemonSocket(policy, uid)` plus the same instance hash, and wrap it with `dockerApi(upstream)`. The
  run commands already use that daemon through the `DOCKER_HOST` set by `applyDockerEnv`. New dep
  `activeRequest?: (id) => boolean`, answered from the supervisor's active DevOps shifts plus held request ids.
- **Labels at launch.** In `launch()`, when `sandbox === 'docker'`, apply `withRunLabels(argv, { [RUN_ENV_LABEL]:
  env.envId, [RUN_RUNNER_LABEL]: instance, …(env.cardRef ? { [RUN_CARD_LABEL]: env.cardRef } : {}) })` for steps
  and services. Do not apply it to `stopCmd` (it only matters on run/create anyway). The labels are metadata only:
  the image, ports, port allocation (GWP-124) and start order do not change. Keep `def.cmd` as the plan's argv:
  label only the launched copy, so saved plans and `ready` stay free of labels.
- **Teardown.** After the services and steps are stopped and **before** the port check, call
  `removeRunContainers(api, ownerOf(env), …)`. This applies only when the env may use Docker (`env.allowDocker`) and
  some step or service was a Docker command (`isDockerCommand(cmd) || def.docker`). Otherwise skip it at no cost.
  Then:
  - failures (`failed` non-empty, or `listError`) → a stop problem. Extend `finishHeld`/`stopAgain` so that
    `stopProblem = { ports: held, containers: [...], checkedAt }` and
    `env.error = 'could not stop: <ports text>; container gwp255-pg could not be removed: <docker error>'`. The env
    ends `failed` with `stopProblem`, which is the existing failed-to-stop state (GWP-123). "Stop again"
    (`stopAgain`) runs the same teardown again and turns the env to `stopped` once both are clear.
  - Docker cannot be reached (`docker()` returns null) while the env did run Docker commands → the same stop
    problem, with the reason "Docker is not available to check its containers". It is not reported as stopped.
- `finish(failed | runner_restarted)` already calls `teardown`, so a failed start or not-ready environment and the
  restart-with-services-gone case are covered.
- **Runner stop/restart while running:** unchanged by design. Services and containers stay up and are re-adopted.
  If the server stopped the env meanwhile, the existing `run.stop` on reconnect runs the new teardown, and hygiene
  (D4) is the backstop.
- **Keep the record for legacy names.** `cleanOld()` (adopt, 3 days) must not delete the store record of an ended
  env while O2/O4 containers of it still exist. Check once with `removeRunContainers` in a list-only mode, or keep
  such records up to `DEVOPS_KEEP_MAX_MS` (14 days). Otherwise deploying the runner (a restart) could erase the only
  record that proves a legacy leftover belongs to the env.
- Expose `runs.ownersForHygiene(): { live: Set<string>; ended: RunOwner[] }` (the ended envs still in the store).

### D4. Hygiene sweep (`scanContainers` in `devops/containers.ts`, `ShiftSupervisor.hygieneContainers`)

New inputs: `runOwners` (from D3) and `runEnvStates(envIds, requestIds)`, which calls a new server RPC. Before the
current loop, classify each container with `ownerOf` against live + ended owners, and also against O1/O3
containers whose env is no longer in the store (env id from the label, or the request id resolved by the server).
For each container owned by env E:

1. E is in `runs.liveEnvIds()` (read again right before each removal) → leave it alone.
2. Ask the server (one batched call). State `stopped` or `failed` (including failed-to-stop), or **null** (unknown
   for this workstation = gone) → remove it with reason `hygiene: test environment <state|gone>`. Any live state
   (`requested|preparing|starting|healthy|degraded|stopping`) → leave it. If the RPC fails or returns nothing → leave
   it (never remove when unsure: R4).
3. O3 containers: the RPC maps the request id to its env. Remove even with a valid keep when the env is not live
   (D1-O3). A request with no env → the existing request logic, unchanged.

Push each removal into `removed` with new optional fields `envId`, `cardRef` (from `guildwise.run.card`, the
gatekeeper's `guildwise.devops.card`, or the server answer) and `ports` (the published ports that were freed). A
failed removal becomes a finding with the new `why: 'run_env_ended'`. Everything else keeps today's logic. Case (c)
containers (no labels, no record) are still only listed after 3 days. For devbox they are a manual one-off (see the
test plan).

Running it twice is idempotent: the second listing does not find the containers, and 404/409 on delete count as
success.

### D5. Server

- **New RPC `hygiene.run_envs`** (`apps/server/src/runner-gateway/handlers.ts`, next to `hygiene.request_states`;
  DevOps shift only, ids validated as uuids, at most 200 each):
  ```sql
  SELECT e.id, e.state, e.devops_request_id, c.ref
    FROM run_environments e LEFT JOIN cards c ON c.id = e.card_id
   WHERE e.workstation_id = $3 AND (e.id = ANY($1::uuid[]) OR e.devops_request_id = ANY($2::uuid[]))
  ```
  It returns `{ envs: { [id]: { state, cardRef } | null }, requests: { [reqId]: { envId, state, cardRef } | null } }`.
  When a request has several envs, report the live one if there is one. Old runners never call it. A new runner on
  an old server gets an error, which reads as "unknown" and means nothing is removed.
- **Shared types** (`packages/shared/src/hygiene/index.ts`): `removed[]` gains optional `envId`
  (`string().max(80)`), `cardRef` (`max(40)`) and `ports` (`array(string().max(60)).max(20)`). The `why` enum gains
  `'run_env_ended'`. `packages/shared/src/runs/types.ts`: `RunStopProblemSchema` gains optional
  `containers: z.array(z.object({ name: max(200), error: max(300) })).max(20)`, and `stopProblemText` appends
  "container <name> could not be removed: <error>". Keep `ports` required (it may be `[]`), so older servers still
  parse the payload.
- **Report** (`hygieneReportEvents`, `apps/server/src/commands/hygiene.ts`): for removed entries that have a
  `cardRef`, add one system message per card in the card's project ("Hygiene removed the leftover containers of
  its stopped test environment: gwp255-pg (127.0.0.1:55432->5432/tcp), gwp255-mail"). Find the card by ref within
  the workstation's org. Add one summary line to the hygiene notice, and add `WHY_TEXT.run_env_ended = 'its test
  environment ended'` for `leftoverContainersDeskEvents`. Names, images, ports and card refs only: no env, labels
  other than the shown `guildwise.*` ones, or connection strings (constraint). `applyRunStatus`: the message "its
  ports are free again" becomes "its ports are free and its containers are removed" when the previous stop problem
  had containers.
- The web UI shows the stop problem through `stopProblemText`, so nothing else changes.

### Files to change

| Area | File | Change |
|---|---|---|
| runner | `src/runs/run-containers.ts` (new) | `withRunLabels`, `dockerNames`, `ownerOf`, `removeRunContainers` |
| runner | `src/runs/manager.ts` | labels in `launch`, container removal in `teardown`, stop problem with containers, `cleanOld` keeps records, `ownersForHygiene` |
| runner | `src/runner.ts` | `docker` and `activeRequest` deps of `RunManager` |
| runner | `src/devops/containers.ts` | shared remove routine, run-env classification in `scanContainers`, `removed` fields |
| runner | `src/shifts/supervisor.ts` | `hygieneContainers` passes `runOwners` and the `hygiene.run_envs` RPC; summary line counts per card |
| shared | `src/hygiene/index.ts`, `src/runs/types.ts` | schema fields above, `stopProblemText` |
| server | `src/runner-gateway/handlers.ts` | `hygiene.run_envs` |
| server | `src/commands/hygiene.ts`, `src/commands/runs.ts` | card messages for removed containers, `WHY_TEXT`, freed message |

There are no migrations and no E2E spec changes.

### Risks

- **Origin not confirmed (F3).** If the leftovers are case (c), no automatic rule can safely claim them. They
  are then listed, and devbox needs a one-off `docker rm -f`. Step 0 settles this before the builder spends effort
  on O4.
- **Label injection** must never break an argv. Unit-test the argv cases; on any doubt, leave the argv unchanged.
- **Stop takes longer**: `stop?t=10` per container. Containers already stopped by SIGTERM are removed at once. The
  stop grace stays as it is.
- **Removing a keep on O3** narrows what a keep means for run-request containers only. This is deliberate and stated
  in D1. Other DevOps keeps are not affected.
- The runner and server ship separately: every new field is optional and every new RPC failure is treated as
  "unknown, do nothing".

## Acceptance criteria → design

| Criterion | Covered by |
|---|---|
| Normal stop removes the env's pg/mail containers and frees their ports | D3 teardown: O1–O4 removal, then the existing port check |
| Same after a hard stop or not-ready environment, and after a tester shift ends the env | all of these reach `requestStopIn` → `run.stop` → `teardown`; a failed start reaches `finish(failed)` → `teardown` |
| Removal fails → failed-to-stop with reason, not stopped | D3: `stopProblem.containers` + `env.error`; server unchanged (`applyRunStatus` keeps failed + stop_problem) |
| Hygiene removes containers of stopped, failed-to-stop or gone envs and reports each with its card | D4 + D5 (`hygiene.run_envs`, `removed[].cardRef`, card messages) |
| Hygiene leaves running/starting envs and non-test containers alone | D4 steps 1–2, the D1 "never" list, RPC failure = no removal |
| Stopping again, and hygiene twice, without errors | 404/409 = success; an empty list is a no-op |
| Automated tests | test plan below |
| Devbox leftovers gone after deploy + one hygiene pass | O3 (case a) or O4 with records kept (case b); case (c) manual, see Step 0 |

## Test plan

**Step 0 (DevOps on devbox, read-only, before or during build):**
`docker ps -a --filter name=gwp --format '{{.Names}} | {{.Status}} | {{.Ports}} | {{.Labels}} | {{.Command}}'`.
This shows which case (a/b/c) applies. Record it on the card thread.

**Runner unit tests (fake `DockerCall`, no Docker daemon):**
- `test/run-containers.test.ts` (new):
  - `withRunLabels` on `docker run`, `docker container run`, `docker create`, `docker --context x run`, `podman run`
    (labels inserted), and on `docker compose up`, `docker exec`, `bash -c` (unchanged).
  - `dockerNames` with `--name X` and `--name=X`.
  - `ownerOf` for O1–O4, another instance's label (ignored), a recipe service with `guildwise.project` (ignored),
    and a name match outside the time window (ignored).
- `test/run-teardown.test.ts` (extend): a RunManager with a fake docker dep and fake spawn. Start an env whose step
  argv was `docker run -d --name gwp9-pg …` and whose service is a docker one. Then:
  - (1) `stop()` → DELETE for exactly the env's containers, and the env is `stopped`;
  - (2) the `finish('failed', …)` path (hard stop / not ready) and adopt with services gone (`runner_restarted`) →
    the same removals;
  - (3) a second `stop()` (the containers already gone, 404) succeeds;
  - (4) DELETE returns 500 → the env is `failed` with `stopProblem.containers` and a readable `error`; `stopAgain`
    then succeeds → `stopped`;
  - (5) a container of another env and an unrelated container are never removed.
- `test/devops-containers.test.ts` / `test/hygiene.test.ts` (extend `scanContainers`) with these containers:
  a stopped env's labelled pg+mail, a gone env's (RPC null), a kept gatekeeper container of a run request whose env
  stopped, a **running** env's, a **starting** env's, an unrelated container, a CI service, and a recipe test
  service. Assert that only the first three are removed and reported with `cardRef`, and that an RPC failure removes
  nothing. A second scan removes nothing and does not throw.

**Server tests:**
- `apps/server/test/hygiene-containers.test.ts` (extend): a report with `removed` entries that have `cardRef` gives
  a card message per card plus the summary line. No secrets or connection strings appear in the events. The
  `hygiene.run_envs` RPC returns states only for this workstation, and null for unknown ids.
- `apps/server/test/test-env-stop-reliability.test.ts` (extend): a `run.status` of `failed` + `stopProblem` with
  `containers` keeps the env failed-to-stop with the text, and a later `stopped` clears it.

**Manual on devbox after deploy:** run the Step 0 listing before and after one hygiene pass; start and stop one card's
test environment and confirm its containers and ports are gone; rerun UAT's exposure check. If Step 0 showed case
(c), DevOps removes those 16 by exact name once (`docker rm -f -v <name>`), and the owner is told.
