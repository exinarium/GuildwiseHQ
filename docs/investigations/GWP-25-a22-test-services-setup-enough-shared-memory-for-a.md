# A22. Test-services setup: enough shared memory for a test Postgres, checked by doctor

## The question

On 2026-12-02, E2E global setup failed on the local test service `postgres-test` (`127.0.0.1:5433`) with
`could not resize shared memory segment "/PostgreSQL.*" to 33554432 bytes: No space left on device`. The cause was
Docker's default 64 MB `/dev/shm`. It was fixed by hand by recreating the container with `--shm-size=1g`. This change
makes the fix permanent and lets the doctor detect the problem. The open questions were:

1. Which path starts `postgres-test` on `127.0.0.1:5433`, and which other paths can create a Postgres test container?
2. How can `guildwise-runner doctor` find the container behind a declared service and read its shared-memory size,
   while staying read-only, fast and free of false warnings?
3. How is Postgres recognised: by the service name or by the image?
4. Where do the docs go? `docs/RUNNER.md` has no "Local test services" heading.

## Findings

### Paths that create a Postgres test container

| Path | Where | Creates Postgres on 5433? | Shared memory today |
|---|---|---|---|
| Dev compose | `docker-compose.dev.yml`, service `postgres` (image `postgres:18`, container `aom-postgres`, `127.0.0.1:5433:5432`) | **Yes.** This is `postgres-test`. `apps/server/src/config.ts` and `apps/server/vitest.config.ts` default to `127.0.0.1:5433`, and RUNNER.md "Handoff checks" > "Setup for a workstation or project" step 1 tells users to run `docker compose -f docker-compose.dev.yml up -d postgres` and declare it as `postgres-test`. | Not set, so Docker's default of 64 MB |
| Runner recipe | `apps/runner/src/box/test-services.ts` `planTestServices` / `runTestServices`, called only from `Runner.testServicesUp` (`runner.ts:3687`), which runs on a DevOps-outside RPC (`supervisor.ts:3011`) | Only when a project's recipe lists a Postgres image. The recipe service is reached through the port bridge container on its `hostPort`. The service container itself publishes nothing. | `HostConfig` is `{ NetworkMode, CapDrop, ReadonlyRootfs }` with no `ShmSize`, so 64 MB |
| DevOps box via the Docker gatekeeper | `box/docker-proxy.ts` | Only when DevOps runs compose or `docker run` through the gatekeeper. `ShmSize` is already on the gatekeeper's `HostConfig` allow list (`docker-proxy.ts:225`), so `shm_size: 1g` in the compose file gets through unchanged. | Whatever the compose file or command says. Fixing the compose file covers this path. |

Conclusion: the production failure came from the compose path. The recipe path can produce the same 64 MB default and
must be covered too. The gatekeeper needs no change.

### The doctor today

- `cli.ts doctor` (around line 676) reads the recorded test services from `status.json` (`recordedTestServices`),
  probes each port live (`probeLocalPort`, 1 s), and passes them to the pure `sandboxDoctorLines` →
  `testServiceDoctorLines` / `handoffCheckDoctorLines` in `adapters/claude-policy.ts`.
- A declared service is only `{ name, host, port }` (`LocalTestService`, `packages/shared/src/projects/test-services.ts`).
  There is no container name and no image. The doctor therefore has to find the container from the published host port.
- The runner deliberately does not run the `docker` CLI from `PATH` in process, because a planted shim could run with
  the runner's rights (see the comment on `pingDockerDaemon` in `policy/docker-env.ts`). It talks to the Engine API over
  the Unix socket instead (`dockerApi` in `box/test-services.ts`, `pingDockerDaemon`). The doctor's T12 check does use
  the CLI, but the new check should follow the in-process socket pattern.
- A probe query cannot be the detection method: the doctor has no database credentials, which stay in the project's
  test configuration. A port probe says only that the service is up. The only reliable observation is the container's
  `HostConfig.ShmSize` from `GET /containers/{id}/json`.

### Docker facts that matter

- `HostConfig.ShmSize` is in bytes. A container created without `--shm-size` reports `67108864` (64 MB). `0` means
  "daemon default" and its real size is unknown (a daemon can set `default-shm-size`).
- `HostConfig.IpcMode` of `host` or `container:<id>` means `/dev/shm` is not the container's own, so `ShmSize` says nothing.
- A mount with `Destination: /dev/shm` (tmpfs or bind) overrides `ShmSize`, so the size is unknown.
- `docker update` cannot change the shm size. The only fix for an existing container is to recreate it. Compose
  recreates a service on `up -d` when its configuration hash changes (adding `shm_size` changes it), and
  `--force-recreate` forces it. The named volume `aom-pgdata` keeps the data.
- Compose accepts `shm_size: 1g`, which becomes `HostConfig.ShmSize = 1073741824`.
- Postgres puts parallel-query dynamic shared memory in `/dev/shm` (`dynamic_shared_memory_type = posix`, the default
  on Linux). Parallel E2E workers running migrations and queries concurrently fill 64 MB.

## Options compared

### Detection in the doctor

| Option | Read-only | Works without credentials | Works for compose and recipe | Risk |
|---|---|---|---|---|
| A. Engine API over the Unix socket: list containers, match the published host port, inspect `ShmSize` | yes (GET only) | yes | compose: yes; recipe: needs a label (below) | low |
| B. `docker` CLI from `PATH` (`docker ps`, `docker inspect`) | yes | yes | same as A | runs a binary from `PATH`, which the runner avoids |
| C. `docker exec <c> df /dev/shm` | no (exec creates a process in the container) | yes | yes | breaks "doctor stays read-only" |
| D. SQL probe (parallel query or `pg_shmem_allocations`) | yes | **no** (needs a password) | yes | no credentials available |

**Choice: A.**

### Recognising Postgres

The service name is free text chosen by the Owner, and Mailpit or Redis services also live on loopback. The **image**
is the reliable signal for both the recipe plan and the doctor. A small shared helper `isPostgresImage(image)` drops the
`@sha256:…` digest and the `:tag`, takes the last path segment, and matches
`/^(postgres|postgresql|postgis|pgvector|timescaledb|timescaledb-ha)$/i`. That covers `postgres`,
`docker.io/library/postgres`, `postgis/postgis`, `pgvector/pgvector`, `timescale/timescaledb(-ha)`, `bitnami/postgresql`
and `supabase/postgres`. The declared name is used only to decide whether a "not checked" line is worth printing when
no container is found (below).

### Postgres-side workaround instead of more shm (not chosen)

Setting `dynamic_shared_memory_type=mmap` or lowering `max_parallel_workers_per_gather` avoids `/dev/shm`, but it changes
database behaviour and hides the cause. The card asks for shm.

## Recommendation and design

### 1. `docker-compose.dev.yml`

Add one key to the `postgres` service, with a short comment:

```yaml
  postgres:
    image: postgres:18
    container_name: aom-postgres
    # Parallel E2E workers need more than Docker's default 64 MB /dev/shm
    # ("could not resize shared memory segment"); see docs/RUNNER.md "Local test services".
    shm_size: 1g
```

Do not touch `docker-compose.prod.yml` or Guildwise-Cloud.

### 2. Recipe path: `apps/runner/src/box/test-services.ts`

- Export `POSTGRES_SHM_BYTES = 1024 * 1024 * 1024` and `MIN_POSTGRES_SHM_BYTES = 512 * 1024 * 1024`, plus
  `isPostgresImage(image: string): boolean`. Put them in this module, or in a tiny `box/postgres-shm.ts` that both
  modules import, so the doctor does not pull in policy imports. The builder chooses.
- In `planTestServices`, per service:

```ts
const pg = isPostgresImage(s.image);
body: {
  Image: s.image,
  ...(s.cmd ? { Cmd: s.cmd } : {}),
  Env: …,
  Labels: { ...labels, [HOST_PORT_LABEL]: String(s.hostPort) },
  HostConfig: {
    NetworkMode: net, CapDrop: ['ALL'], ReadonlyRootfs: false,
    ...(pg ? { ShmSize: POSTGRES_SHM_BYTES } : {}),
  },
}
```

- `HOST_PORT_LABEL = 'guildwise.test-service.host-port'`. The service container publishes no port (the bridge does), so
  without this label the doctor cannot tell which recipe container sits behind `127.0.0.1:<hostPort>`. It is
  metadata only and does not change the gatekeeper. The scope check uses `LABEL`, which stays.
- Services that are not Postgres keep exactly the `HostConfig` they have today, with no `ShmSize` key. The only change
  for them is the extra label. If the builder prefers "unchanged" to be byte-identical, the label may be added only for
  Postgres services, because the doctor only needs it for those. **Recommended: add it only for Postgres services**, so
  the AC "non-Postgres services are unchanged" holds literally.
- `TestService` and `parseRecipe` do not change (no new recipe field).

### 3. Doctor: new module `apps/runner/src/box/test-service-shm.ts`

The module has two layers: a pure decision, which is unit tested, and a small reader. `testServiceDoctorLines` stays
pure and unchanged.

```ts
export interface ShmContainer {
  id: string; name: string; image: string;
  labels: Record<string, string>;
  publicPorts: number[];                       // from GET /containers/json Ports[].PublicPort (tcp)
  shmSize?: number;                            // HostConfig.ShmSize
  ipcMode?: string;                            // HostConfig.IpcMode
  shmMounted?: boolean;                        // some Mounts[].Destination === '/dev/shm'
}

/** Pure: one line per declared loopback service that is (or looks like) Postgres. */
export function shmDoctorLines(
  seen: Record<string, TestServicesSeen> | undefined,
  containers: ShmContainer[] | null,          // null: no Docker daemon could be read
): Array<{ ok: true | 'warn'; name: string; detail: string }>;

/** IO: read running containers from the daemons this user can reach. GET only, 2 s per request, never throws. */
export async function readShmContainers(sockets: string[], timeoutMs = 2000): Promise<ShmContainer[] | null>;

/** The sockets to try, deduplicated, only those that exist. */
export function shmSockets(o: { policySocket: string | null; env: NodeJS.ProcessEnv; uid: number | null }): string[];
```

**Sockets** (`shmSockets`), in this order, deduplicated, each kept only when `existsSync`:

1. `daemonSocket(policy, uid)`, the runner's own daemon (rootless, shared or host).
2. The operator's `DOCKER_HOST` when it is `unix://…`. Ignore `tcp://` and `ssh://`.
3. `/run/user/<uid>/docker.sock`.
4. `/var/run/docker.sock`.

The doctor is a hand-run command executed as the operator's user. It sends only `GET /containers/json` and
`GET /containers/{id}/json`, so it reads only metadata that this user can already see. The compose Postgres runs on
whichever daemon the operator's `docker compose` used, so the runner's own socket alone is not enough. An `EACCES` or
missing socket is skipped silently.

**Reader** (`readShmContainers`):

- One GET helper with a hard timeout (`req.setTimeout(timeoutMs, () => req.destroy(...))`, and resolve `null` on error,
  timeout or a non-2xx status). The existing `dockerApi` has no timeout, so either add an optional `timeoutMs` to it or
  write a local `dockerGet`. Never POST or DELETE.
- Query all sockets in parallel. Per socket, `GET /containers/json` (running only), then `GET /containers/{id}/json`
  only for candidates: containers whose `PublicPort` matches a declared port, or that carry `HOST_PORT_LABEL` with a
  declared port. This needs the declared ports, so pass them in, or filter in the caller. Typically there are one or two
  inspects.
- Return `null` when no socket answered. Return `[]` when sockets answered but nothing matched.
- Total doctor cost is bounded at about 2 × timeout (list, then inspect), in parallel across sockets.

**Decision** (`shmDoctorLines`), per project and per decision whose `host` is in `TEST_SERVICE_HOSTS` (allowed or
refused). Name every line `test service shm`:

1. Find the container. First look for one whose `labels[HOST_PORT_LABEL] === String(port)` (recipe service). Otherwise
   look for one with `publicPorts.includes(port)` that is not a port bridge (`labels['guildwise.role'] !== 'port-bridge'`).
2. A container was found and `isPostgresImage(image)` is true:
   - `ipcMode` is `host` or starts with `container:`, or `shmMounted` is set: `ok`, "shared memory not checked: /dev/shm
     is not the container's own (…)".
   - `shmSize` is missing or `0`: `ok`, "shared memory not checked: daemon default size (…)".
   - `shmSize < MIN_POSTGRES_SHM_BYTES`: **`warn`** (text below).
   - Otherwise `ok`: "`<project> <name> <host:port>` shared memory 1024 MB (container aom-postgres)".
3. A container was found and it is not Postgres: no line, because Mailpit and others are not this check's business.
4. No container was found (`containers === null`, or no match): print a line only when the declared name looks like
   Postgres (`/postgres|pg/i`), and make it `ok`: "`<project> <name> <host:port>` shared memory not checked: no
   container publishing this port on a Docker daemon this user can read (check with `docker inspect -f
   '{{.HostConfig.ShmSize}}' <container>`)". Otherwise print no line.
5. No recorded services (`seen` undefined or empty): no lines. The existing "test services: none declared" line already
   covers that.

A stopped container does not appear in `GET /containers/json` (running only), so it falls into case 4: no warning and
no crash, which is what the "stopped" acceptance criterion asks for.

Warning text (the AC needs service name, size and fix):

```
GWP postgres-test 127.0.0.1:5433: container aom-postgres has 64 MB of shared memory (/dev/shm); a Postgres used by
parallel E2E needs at least 512 MB, or it fails with "could not resize shared memory segment". Fix: set shm_size: 1g
on the service and run docker compose -f docker-compose.dev.yml up -d --force-recreate postgres, or recreate the
container with --shm-size=1g (see docs/RUNNER.md "Local test services").
```

Show the size in MB (`Math.round(bytes / 1048576)`). The doctor never changes the container.

**Wiring in `cli.ts doctor`:** after the `sandboxDoctorLines` loop (line 700), and only when `recorded` is defined:

```ts
if (recorded && process.platform !== 'win32') {
  const pol = new PolicyStore().get();
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  const sockets = shmSockets({ policySocket: daemonSocket(pol, uid), env: process.env, uid });
  const containers = await readShmContainers(sockets, 2000, declaredPorts(recorded)).catch(() => null);
  for (const l of shmDoctorLines(recorded, containers)) line(l.ok, l.name, l.detail);
}
```

`PolicyStore` is already used further down in `doctor`, so reuse a single `get()` if that is convenient. Never print
`FAIL` (`ok: false`) from this check.

### 4. Docs: `docs/RUNNER.md`

- Add a new `### Local test services` section. Put it directly after `### Handoff checks`, which ends just before the
  next `###` after line 2029, so it sits next to the setup steps. Content:
  - What a local test service is (declared in Project settings > Local test services), with a pointer to the existing
    "Local test services (GWP-41)" bullet under "Integration tests by the tester", and to "Test services in unit runs
    (GWP-248)".
  - **Shared memory for Postgres.** A Postgres used by parallel E2E (or by parallel unit runs) needs `/dev/shm` of at
    least 512 MB; 1 GB is recommended. With Docker's default 64 MB, global setup and migrations fail with
    `could not resize shared memory segment "/PostgreSQL.…" to 33554432 bytes: No space left on device`. Quote the
    message literally so a search finds it.
  - `docker-compose.dev.yml` already sets `shm_size: 1g`. Check it with `docker exec aom-postgres df -h /dev/shm` (about
    `1.0G`) or `docker inspect -f '{{.HostConfig.ShmSize}}' aom-postgres` (`1073741824`).
  - Fixing an existing container: the size cannot be changed in place (`docker update` has no shm option). After pulling
    the change, run `docker compose -f docker-compose.dev.yml up -d --force-recreate postgres`; the data stays in the
    `aom-pgdata` volume. For a container made by hand: `docker rm -f <name>`, then `docker run` again with `--shm-size=1g`
    and the same volume and port.
  - Test services the runner starts from a recipe get 1 GB for Postgres images automatically.
  - The doctor: `guildwise-runner doctor` prints `warn test service shm: … has 64 MB …` for a small one, an `ok` line
    with the size for a healthy one, and `ok … not checked` when it cannot tell (stopped, not a container, or not
    readable).
- In "Handoff checks" > "Setup for a workstation or project", step 1: add "(it gets 1 GB of shared memory; see
  'Local test services')". In step 5, mention the `test service shm` line.
- In the existing "Local test services (GWP-41)" bullet (around line 3193), add one short sentence pointing to the new
  section for Postgres shared memory.

## Files to change

| File | Change |
|---|---|
| `docker-compose.dev.yml` | `shm_size: 1g` plus a comment on `postgres` |
| `apps/runner/src/box/test-services.ts` (or a new `box/postgres-shm.ts`) | `isPostgresImage`, constants, `HOST_PORT_LABEL`; `ShmSize` and the label in `planTestServices` for Postgres only |
| `apps/runner/src/box/test-service-shm.ts` (new) | `shmSockets`, `readShmContainers`, `shmDoctorLines` |
| `apps/runner/src/cli.ts` | wire the lines after `sandboxDoctorLines` |
| `docs/RUNNER.md` | new `### Local test services` section, two cross-references |
| `apps/runner/test/test-services.test.ts` or a new `test/test-service-shm.test.ts` | unit tests (below) |

`claude-policy.ts testServiceDoctorLines` does not change. A pure function with no container data is the wrong place,
and leaving it alone keeps `tester-sandbox.test.ts` and `sandbox-state.test.ts` untouched.

## Risks

- **Port collision.** Another container on another daemon may publish the same port. The first Postgres match wins,
  and a non-Postgres match prints no line, so the worst case is "not checked", never a false warning.
- **Daemon default shm configured larger.** `ShmSize` of `0` is treated as unknown (no warning). Docker normally writes
  the effective value at create time, so this is rare.
- **Hangs.** Every request has a 2 s timeout and the sockets run in parallel. A socket that accepts but never answers
  must still resolve. Test it with a fake server that never replies.
- **Existing tests:** `quiet-approvals-phase-b.test.ts` checks `toMatchObject({ NetworkMode })` and that services have
  no `PortBindings`. Its recipe uses a `postgres@sha256` image, so it will now get `ShmSize` and the label, and both
  assertions still hold. `quiet-approvals-runner.test.ts` checks only `egress`. Neither breaks.
- **Rootless Docker** reports `ShmSize` the same way. No special case.

## Acceptance criteria → design

| AC | Covered by |
|---|---|
| Fresh compose Postgres has 1 GB (`df -h /dev/shm`, `ShmSize 1073741824`) | §1 `shm_size: 1g`. Manual check from the test plan, step 1. |
| Runner-created Postgres has `ShmSize` ≥ 512 MB; a unit test asserts Postgres ≥ 512 MB and others unchanged | §2. Unit test: plan with a `postgres@sha256` service and a `redis@sha256` service. Postgres `HostConfig.ShmSize === 1073741824` (≥ 536870912). The Redis body equals the old body exactly (`HostConfig` `toEqual({ NetworkMode, CapDrop: ['ALL'], ReadonlyRootfs: false })`, labels without the host-port label). Also test `isPostgresImage` on the variants listed. |
| RUNNER.md states ≥ 512 MB, quotes the error, gives the fix | §4 |
| Doctor warns on a 64 MB container with name, size and fix | §3 case 2. Unit test: `shmDoctorLines` with a container `{ image: 'postgres:18', publicPorts: [5433], shmSize: 67108864 }`. The warning contains `postgres-test`, `64 MB`, `shm_size: 1g`, `--shm-size=1g` and `Local test services`. |
| 1 GB shm: no warning | §3 case 2 healthy. Unit test: `shmSize: 1073741824`. No `warn`, and the line says `1024 MB`. |
| Stopped or not inspectable: completes, no false warning | §3 cases 2 (`0`, ipc host, `/dev/shm` mount) and 4 (no container, `null`). Unit tests for each: no line has `ok: 'warn'`. A `readShmContainers` test against a fake Unix-socket daemon (like `quiet-approvals-phase-b.test.ts`): (a) answers list and inspect, so it returns the container; (b) never answers, so it resolves `null` within the timeout; (c) a missing socket path is skipped. Assert that every request method was `GET`. |
| Unit tests for small, healthy, undeterminable; runner tests and typecheck pass | Above. Run `pnpm -C apps/runner exec vitest run test/test-services.test.ts test/test-service-shm.test.ts test/quiet-approvals-phase-b.test.ts` and `pnpm -C apps/runner typecheck`. No E2E or integration suites. |

## Left for manual UAT

The steps from the test plan that need a real Docker daemon: compose `up` and `df -h /dev/shm`; a `--shm-size=64m`
Postgres declared as `postgres-test`, then the doctor shows the warning; `--shm-size=1g` shows none; with the container
stopped the doctor shows no warning; a recipe-started Postgres shows `ShmSize` ≥ 512 MB.
