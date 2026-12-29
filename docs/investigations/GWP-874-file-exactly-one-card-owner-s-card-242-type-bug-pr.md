# GWP-874: Postgres restarts itself when its container health check is slow

## Question

During core CI run 52439777670 (job "Server tests (Postgres 18)", on a busy machine) the Postgres service container logged,
as process 1:

```
LOG:  untracked child process (PID 9859) exited with exit code 2
LOG:  terminating any other active server processes
```

and went into crash recovery. Every connection dropped and the test run died halfway, with no failing test. Is the cause
the `pg_isready` health check, and does an init process in front of Postgres fix it? What has to change, where, and how is
it guarded?

## Findings

### 1. The cause: confirmed by reading the code paths (not reproduced here)

The chain has four links. Each one is backed by source code or a local check:

1. **The health check forks `pg_isready` as a child of a shell.** `--health-cmd "pg_isready ..."` (GitHub Actions) and
   `test: ["CMD-SHELL", "pg_isready ..."]` (compose) both run as `/bin/sh -c "pg_isready ..."`. In the `postgres:18`
   image (Debian trixie) `/bin/sh` is dash 0.5.12-12. dash does **not** exec the last command of a `-c` string; it forks
   it. Checked locally with the same dash version (0.5.12-12ubuntu3):
   ```
   $ bash -c 'echo outer $$ && exec dash -c "cut -d\" \" -f1,4 /proc/self/stat"'
   outer 3
   4 3        # cut is pid 4, child of dash (pid 3): forked, not exec'd
   ```
   So at runtime the tree is `sh (exec process) -> pg_isready`.
2. **On timeout Docker kills only the shell.** When the probe passes `--health-timeout` (3 s in prod compose and in
   ci.yml), moby cancels the exec, which sends SIGKILL to the exec's main process, the shell. `pg_isready` is left
   running as an orphan.
3. **The orphan is reparented to the container's PID 1, which is Postgres.** The exec shell's parent (runc/shim) is
   outside the container's PID namespace, so the kernel gives the orphan to the namespace's reaper, PID 1. The official
   image's entrypoint `exec`s `postgres`, so PID 1 is the postmaster.
4. **`pg_isready` exits 2 and the postmaster treats that as a crash.** `pg_isready` gives up after its own default
   connect timeout of 3 s, which equals the health timeout, and exits 2 ("no response"). In PostgreSQL 18
   `process_pm_child_exit()`, a child that is not in its own list and exits with a status other than 0 or 1 goes to
   `HandleChildCrash(pid, exitstatus, "untracked child process")`. That logs exactly the line above, then
   "terminating any other active server processes", kills all backends and runs crash recovery. A status of 0 or 1 is
   only logged, which is why a fast check never shows the problem.

The timing fits the incident. On a loaded machine a connection to a busy postmaster can take more than 3 s. Docker then
kills the shell at 3 s, and the orphaned `pg_isready` reaches its own 3 s limit at about the same moment and exits 2.

PostgreSQL developers discussed the same effect ("PG in container w/ pid namespace is init, process exits cause
restart", pgsql-hackers, 2021). The advice there and in later threads is to run an init process (`docker run --init`,
tini, dumb-init) as PID 1.

**With an init process**, PID 1 is `docker-init` (tini). Orphans are reparented to tini, which reaps them silently, and
the postmaster only ever sees its own children. That fixes the problem completely: the health check, its timings and
Postgres itself stay as they are.

### 2. Every place in GuildwiseHQ that starts Postgres with a pg_isready health check

I searched every tracked `*.yml`/`*.yaml`, every compose-like file, and every file that mentions `pg_isready`, a
`postgres:` image, or `--health-cmd`:

| File | Service | Health check today | Init today |
|---|---|---|---|
| `docker-compose.prod.yml` | `postgres` (postgres:18) | `CMD-SHELL pg_isready -U aom -d aom`, 3s / 3s / 30 | none |
| `docker-compose.dev.yml` | `postgres` (postgres:18, `aom-postgres`) | `CMD-SHELL pg_isready -U aom`, 2s / default 30s / 30 | none |
| `.github/workflows/ci.yml` | job `server`, service `postgres` (postgres:18) | `--health-cmd "pg_isready -U aom -d aom_test"`, 3s / 3s / 30 | none |

No other file qualifies:
- `ci.yml` has only one Postgres service container, in job `server`. The other workflows (`codeql.yml`, `dco.yml`,
  `desktop-release.yml`) have no `services:`.
- `scripts/check-prod-compose.sh` runs `docker-compose.prod.yml` and is covered by that file.
- `packages/shared/src/runs/templates.ts` (`DOCKER_IMAGE_PRESETS` postgres:16) is a `docker run` preset with no health
  check.
- `packages/shared/test/fixtures/ci-import/*.yml`, runner test fixtures (`apps/runner/test/fixtures/docker-cli/*.json`,
  `fake-*.sh`), web mocks and e2e video seeds are test data. They are not started as services and stay unchanged.
- `docs/SELF-HOSTING.md` uses `docker-compose.prod.yml`. No other compose template exists in the repository.

Low dev-compose exposure: with no `timeout:` set, the default 30 s applies, so a timeout is much rarer there. It still
gets the init process, as the card asks.

### 3. The runner's own CI Postgres (report only, no change in this card)

- `apps/runner/src/ci/postgres.ts` (`ciPostgresUp`) sets **no Docker health check**. It polls readiness from the runner
  with `dockerExec(api, container, ['pg_isready', '-h', '127.0.0.1', ...])` once a second for up to 90 s. The exec runs
  `pg_isready` directly as an argv list with no shell, and the runner never kills it on a timeout; it waits for the exit
  code. So `pg_isready` is the exec's main process and is never orphaned to PID 1. **Not exposed to this problem.**
- `apps/runner/src/box/test-services.ts` (`planTestServices`) creates the containers with no `Healthcheck` and no `Init`.
  The postgres image has no `HEALTHCHECK` of its own. **Not exposed.**
- Related, also not exposed: `apps/runner/src/delivery/move.ts:154` runs `docker compose exec -T "$DB" sh -c 'pg_isready ...'`
  on a deploy target, without a timeout that kills the shell.
- Hardening the runner with `HostConfig.Init: true` on test Postgres containers would be cheap. It is not needed for
  this bug and is out of scope.

### 4. The hosted repository (Guildwise-Cloud): must change there, not here

| File | Service | Change |
|---|---|---|
| `docker-compose.prod.yml` | `postgres` (postgres:18, `command: postgres -c log_connections=on ...`, healthcheck `pg_isready -U aom -d aom` 3s/3s/30) | add `init: true` |
| `.github/workflows/ci.yml` | job `hosted`, service `postgres` (options `--health-cmd "pg_isready -U aom -d aom_test" --health-interval 3s --health-timeout 3s --health-retries 30`) | add `--init` to `options` |

Its `server/test/hosted-compose-ports.test.ts` is the natural home for the same guard there. The `core/` submodule picks
up this card's change through the usual core bump. The hosted prod stack has `log_connections=on`, so every probe logs a
connection line; that is unrelated and unchanged.

### 5. Stop behaviour with an init process

The postgres image sets `STOPSIGNAL SIGINT`. With an init process, `docker stop` / `docker compose stop|down` sends that
signal to PID 1 (tini), and tini forwards it to its child, the postmaster. SIGINT is Postgres's fast shutdown, the same
signal Postgres receives today. The grace period is unchanged: the compose default is 10 s and no `stop_grace_period` or
`stop_signal` is set anywhere. When Postgres exits, tini exits with the same code. The GitHub Actions teardown removes
service containers with `docker rm --force`, before and after this change alike; that database is throwaway. **Expected:
no change in stop behaviour.** The builder or tester still has to show it (section "Evidence to collect").

The CI importer (`packages/shared/src/delivery/ci-import-github.ts`) already skips a service's `options` as a whole
("health options ... are not used"). Adding `--init` changes nothing in an import of this repository's `ci.yml`.

## Options compared

| Option | Fixes the cause | Changes timing/behaviour | Cost |
|---|---|---|---|
| A. Init process (`init: true` / `--init`) | Yes: orphans go to tini, never to the postmaster | None | 3 one-line edits |
| B. Raise the health timeout above pg_isready's own timeout (e.g. timeout 5s, `pg_isready -t 2`) | Mostly: the shell is rarely killed, but under heavy load it still can be | Changes health timings, which the card forbids | small |
| C. `exec pg_isready` in the health command (no shell child) | Yes for this check: Docker kills pg_isready itself and nothing is orphaned | Changes the health command, which the card forbids; any future shell check brings the bug back | small |
| D. Leave it | No | none | n/a |

**Recommendation: A**, as the card asks. It is the standard fix, it does not depend on how a future health check is
written, and it leaves data, ports, images, environment, health settings and stop settings alone.

## Design (for the builder)

### Files to change

1. **`docker-compose.prod.yml`**, service `postgres`: add `init: true`. Put it right after `restart: unless-stopped` with a
   one-line comment, for example:
   ```yaml
   services:
     postgres:
       image: postgres:18
       restart: unless-stopped
       # An init process as PID 1 reaps a health check left behind by its timeout; Postgres as PID 1 would treat it as a crash.
       init: true
       environment:
   ```
2. **`docker-compose.dev.yml`**, service `postgres`: the same `init: true` (with the comment), e.g. after
   `container_name: aom-postgres`. `shm_size`, ports, volume and healthcheck stay untouched.
3. **`.github/workflows/ci.yml`**, job `server`, service `postgres`: add `--init` as the first line of the folded `options`:
   ```yaml
           options: >-
             --init
             --health-cmd "pg_isready -U aom -d aom_test"
             --health-interval 3s
             --health-timeout 3s
             --health-retries 30
   ```
   The folded scalar becomes `--init --health-cmd "pg_isready -U aom -d aom_test" --health-interval 3s ...`, which is
   passed to `docker create`. GitHub accepts any `docker create` option there except `--network`. A comment line in the
   service block, above `options:`, is fine; do not put a `#` line inside the folded scalar, because it would become
   part of the string.
4. **New guard test `packages/shared/test/postgres-init.test.ts`** (see below).

Nothing else changes: no image, volume, port, environment, healthcheck, `stop_signal` or `stop_grace_period` edits, and
no runner or hosted repository code.

### The guard test

**Where:** `packages/shared/test/`, not `apps/server/test/`. The repository's existing config-file text checks
(`apps/server/test/ci-audit.test.ts`, `deploy-proxy-config.test.ts`) live in the server suite. That suite's
`globalSetup` needs a running Postgres, and the card requires that the guard does not need Docker. The shared suite needs
no database and already has the `yaml` parser (`packages/shared/package.json`). It already reads repository-root files
(`office.test.ts`, `guide-capture-v6.test.ts`), and it runs in CI job "Shared and web tests"
(`pnpm --filter @aom/shared test`), so it is part of the normal test suite.

**Shape** (a sketch; follow the file's local conventions and biome):

```ts
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

// Postgres as PID 1 treats a health check orphaned by its timeout (pg_isready exits 2) as a crashed child and restarts
// every connection; an init process in front of it reaps such left-overs.
const ROOT = join(import.meta.dirname, '../../..');
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');
const COMPOSE_FILE = /^(docker-)?compose(\.[\w-]+)*\.ya?ml$/;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isPostgres = (image: unknown, health: string) =>
  /(^|\/)(postgres(ql)?|postgis)([:@]|$)/i.test(String(image ?? '')) || /\bpg_isready\b/.test(health);

/** Postgres services with a health check and no init: true in a compose file. */
export function composeWithoutInit(text: string): string[] { /* services.* : healthcheck present and not disable:true,
  isPostgres(image, JSON.stringify(healthcheck.test)), init !== true -> name */ }
/** Same for workflow service containers: jobs.<job>.services.<svc> whose options contain --health-cmd and lack --init. */
export function workflowWithoutInit(text: string): string[] { /* -> `${job}/${svc}`;  --init matched as a whole token:
  /(^|\s)--init(\s|$)/ */ }
/** Every Postgres service with a health check (with or without init), for the "covers the known services" check. */
// ... same walkers returning all matches
```

(Keep the helpers local to the test file; `export` is not needed if biome or the repo style objects.)

**Tests:**
- *Every Postgres service with a health check runs behind an init process*: scan every repository-root file matching
  `COMPOSE_FILE` and every `.github/workflows/*.y{a,}ml`, and expect each `...WithoutInit` result to be `[]`. Report the
  file and service names in the failure message.
- *It covers the known services*: the set of Postgres services with a health check includes
  `docker-compose.prod.yml:postgres`, `docker-compose.dev.yml:postgres` and `.github/workflows/ci.yml:server/postgres`, so
  the guard cannot pass by finding nothing (for example after a rename or a parse change).
- *It fails when the init process is removed* (built-in mutation check, AC5): take the real file text and remove the
  line, then expect the helper to report it.
  - `read('docker-compose.prod.yml').replace(/^[ \t]+init: true\n/m, '')` → `composeWithoutInit` returns `['postgres']`.
  - The same for `docker-compose.dev.yml`.
  - `read('.github/workflows/ci.yml').replace(/^[ \t]+--init\n/m, '')` → `workflowWithoutInit` returns `['server/postgres']`.
  - Also assert that each `replace` changed the text, so the check is not vacuous.
- Optional negative cases on inline YAML: a non-Postgres service with a health check, a Postgres service without a
  health check, `init: false`, and `--initial` (not a match for `--init`).

### Risks

- **Low.** `init: true` is a long-standing Compose option (Docker 17.06+). GitHub runners use a current Docker, where
  `--init` uses the bundled `docker-init` (tini).
- With the init process, PID 1 inside the container is `docker-init`, not `postgres`. Nothing in the repository relies
  on PID 1 being postgres: I searched for `/proc/1`, `docker top` and `kill 1` near these services and found none.
  `docker exec aom-postgres psql ...` keeps working.
- The comment in the CI `options` must not go inside the folded scalar (see above).

## Evidence to collect (builder; the tester if the builder has no Docker)

My sandbox cannot reach the Docker socket (`permission denied ... /var/run/docker.sock`), so I could not run the
reproduction here. If the builder's sandbox cannot either, ask DevOps to run the commands below with
`aom devops "<request>"`. If no one can run them cheaply, say so plainly in the handoff; the change is safe either way.
All containers are throwaway, use their own names and anonymous volumes, and are removed afterwards.

### Reproduction (AC "before and after logs")

The health command forks a subshell that outlives the killed shell. After 3 s it runs `pg_isready` against a closed
port, so it exits 2. Ending on `exit 0` keeps the subshell from being the shell's last command.

```bash
# before: Postgres is PID 1
docker run -d --name gwp874-noinit -e POSTGRES_PASSWORD=throwaway \
  --health-cmd '(sleep 3; pg_isready -h 127.0.0.1 -p 1); exit 0' \
  --health-interval 5s --health-timeout 1s --health-retries 3 postgres:18
sleep 40
docker exec gwp874-noinit cat /proc/1/comm            # expect: postgres
docker logs gwp874-noinit 2>&1 | grep -E 'untracked child|terminating any other|interrupted|automatic recovery|ready to accept'
docker rm -f gwp874-noinit

# after: an init process is PID 1
docker run -d --init --name gwp874-init -e POSTGRES_PASSWORD=throwaway \
  --health-cmd '(sleep 3; pg_isready -h 127.0.0.1 -p 1); exit 0' \
  --health-interval 5s --health-timeout 1s --health-retries 3 postgres:18
sleep 40
docker exec gwp874-init cat /proc/1/comm              # expect: docker-init
docker logs gwp874-init 2>&1 | grep -E 'untracked child|terminating any other|interrupted|automatic recovery|ready to accept'
docker rm -f gwp874-init
```

Expected before: `LOG: untracked child process (PID n) exited with exit code 2`, then `terminating any other active
server processes`, `all server processes terminated; reinitializing`, `database system was interrupted ...` / recovery
lines, repeating. Expected after: only `database system is ready to accept connections`. The container shows as
unhealthy in both runs; that is intended and irrelevant.

A closer-to-life variant, which needs a network where TEST-NET-1 packets are dropped rather than refused:
`--health-cmd 'pg_isready -h 192.0.2.1 -t 3' --health-timeout 1s`. Here the orphan is `pg_isready` itself.

### Clean stop with the init process (AC "normal stop")

Use the **prod** compose file under its own project name. The dev file has a fixed `container_name: aom-postgres` and
host port 5433, which would collide with the developer's real dev database. The prod `postgres` service publishes no
port, and its volume is scoped to the project.

```bash
export POSTGRES_PASSWORD=throwaway AOM_PUBLIC_ORIGIN=https://localhost AOM_SECRET_KEY=throwaway-throwaway-throwaway
docker compose -p gwp874 -f docker-compose.prod.yml config --services >/dev/null       # valid
docker compose -p gwp874 -f docker-compose.prod.yml up -d postgres
sleep 20
docker inspect -f '{{.HostConfig.Init}}' gwp874-postgres-1                              # expect: true
docker compose -p gwp874 -f docker-compose.prod.yml stop postgres
docker inspect -f '{{.State.ExitCode}}' gwp874-postgres-1                               # expect: 0
docker compose -p gwp874 -f docker-compose.prod.yml logs postgres | tail -n 8
#   expect: received fast shutdown request / shutting down / database system is shut down
docker compose -p gwp874 -f docker-compose.prod.yml start postgres
sleep 5
docker compose -p gwp874 -f docker-compose.prod.yml logs postgres | tail -n 5
#   expect: database system was shut down at <time> / ready to accept connections
#   and NOT: was interrupted / not properly shut down / automatic recovery in progress / redo starts
docker compose -p gwp874 -f docker-compose.prod.yml down -v
```

Also check that `docker compose -f docker-compose.dev.yml config` is valid and shows `init: true`. Compare
`docker compose -f docker-compose.prod.yml config` before and after (same env): the only difference should be
`init: true` under `postgres`.

### CI

Push the branch. In the "Server tests (Postgres 18)" job log, the "Initialize containers" step prints the
`docker create` line for the postgres service, which must contain `--init`. The job must pass.

## Acceptance criteria → design

| AC | Covered by |
|---|---|
| prod compose `init: true` | File change 1 |
| dev compose `init: true` | File change 2 |
| every CI Postgres service has `--init` | File change 3 (the only one: job `server`) |
| every other compose file/template found and listed | Findings §2: none other exists; the builder repeats the search and lists the three files in the handoff |
| guard test exists, runs in the normal suite, fails on removal | `packages/shared/test/postgres-init.test.ts`, runs in `pnpm --filter @aom/shared test` (CI "Shared and web tests"); the mutation tests show it failing |
| nothing else changes | Design "Files to change" (the builder confirms with `git diff` and the `compose config` diff) |
| clean stop evidence | "Clean stop with the init process" |
| reproduction result or a plain statement | "Reproduction"; not run in design (no Docker access) |
| hosted files named, runner exposure stated, nothing changed outside | Findings §3 and §4 |
| CI green with `--init` | "CI" |

## Sources

- PostgreSQL 18 `src/backend/postmaster/postmaster.c`, `process_pm_child_exit()`: untracked child with an exit status
  other than 0/1 → `HandleChildCrash`.
- pgsql-hackers, "PG in container w/ pid namespace is init, process exits cause restart" (2021):
  https://www.postgresql.org/message-id/20210503201234.atro24bdnzcybqiw%40alap3.anarazel.de
- pgsql-general, "untracked child process (PID XXXXX) exited with exit code 120" (Postgres 18 in Docker; advice: `--init`):
  https://www.postgresql.org/message-id/c2fff6388d6634531d025c5af7f88779138792b9.camel%40gmail.com
- `pg_isready` exit codes: 0 accepting, 1 rejecting, 2 no response, 3 no attempt; default `-t` 3 s.
