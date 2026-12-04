# CI runs: run a repository's approved CI checks on an exact commit in the runner sandbox and record the results

Part 3 of 5 of "CI in Guildwise". Part 1 (GWP-59, merged) defined the CI checks file (`delivery/ci/<slug>.yml` in the
project vault), approved by sha256 and edited on the Environments page. This part runs that definition on a commit,
in the sandbox, and keeps the result. Part 4 (the `checksPassed: 'ci'` gate and blocking UAT) and part 5 (manual mode and
the "create one card" flow) use the engine and the store from this part. Nothing here changes the gate.

## The question

How does a run of a repository's approved CI checks get from a request (repository, exact commit) to a stored result,
running each job's steps in the runner sandbox exactly like the handoff checks, with a throwaway test Postgres, secrets
only by local consent, results keyed by (project, repository, commit, definition hash), and a "Run CI now" action on the
Environments page? And how do we do that without changing the handoff checks or the deploys?

## Findings

### What exists and can be reused

| Need | Where it is today | Fit |
| --- | --- | --- |
| Run one command sandboxed, capped output, timeout, kill the process group | `capture(l, cwd, timeoutMs, signal, spawn)` in `apps/runner/src/checks/run.ts:128` (exported) | Reuse as is |
| Build the sandboxed command line (bubblewrap, scrubbed env, offline package managers, own netns, shared caches, test-service forwarders into the netns) | `RunsManager.checkLaunch` (`apps/runner/src/runs/manager.ts:1278`) | Reuse, with one **additive** option (`requireSandbox`, below) |
| `runHandoffChecks` | `checks/run.ts:466` | **Not** a fit: it is built around handoff semantics (lint/typecheck attribution, "files this card changed", the deferral to a tester, refusal text, a per-head cache, check ordering by kind). Generalising it would put the handoff behaviour at risk, which the card forbids. The CI runner is a new small module that reuses `capture` and `checkLaunch`. |
| Read the CI file at the approved vault commit, sha256, parse | `readCiAtCommit` / `readCiFromDir` (`apps/runner/src/delivery/bundle.ts:175,216`, GWP-59) | Reuse |
| Detached checkout of an exact commit + fill submodules at their pins | `DeployExecutor.prepareCheckout` (`apps/runner/src/delivery/exec.ts`) + `fillDeploySubmodules` (`delivery/submodules.ts`) | Extract into a shared helper; same behaviour |
| Secret values by name on the workstation | `deploySecrets.valuesFor(projectId, names)` (the workstation's project secrets, `deploy.secret.set`) | Reuse |
| Masking | `registerSecret` + `redactSecrets` in `apps/runner/src/secrets/redact.ts` (process-wide registry plus common shapes; this is what deploy logs use) | Reuse. `apps/runner/src/redact.ts` is the variant for tool summaries; do not use it here. |
| Test Postgres on the runner's own Docker, internal network, port bridge to `127.0.0.1:<hostPort>`, 1 GB `/dev/shm` | `planTestServices` / `runTestServices` / `downTestServices` (`apps/runner/src/box/test-services.ts`, A22) | Reuse, with a unique plan name per job (trap below) |
| Local consent for something a server could ask for | Held kind + sealed local record, like `test.recipe_egress` / `RecipeApprovals` (`box/recipe-approval.ts`, `policy/passkey-kinds.ts`) | Same pattern for secret release |
| A durable command to a workstation, its answer in `command.result` | `enqueueRunnerCommand` + the gateway handlers (`ci.inspect`/`ci.write` from GWP-59, `deploy.exec`) | Same pattern |
| Read the tip of a working branch on a workstation | `ctx.services.commitProbe.probe(ws, { remoteUrlNormalized, branch })` (`apps/server/src/delivery/commit-probe.ts`) | Reuse for "Run CI now" |
| Approved definitions and secret grants | `approvedCiDefinitions(db, projectId)`, `ci_secret_grants` (`apps/server/src/delivery/ci-checks.ts`) | Reuse |
| What the gate (card 4) needs | `facts.checks.ci = { id, passedAt, commit }` (`packages/shared/src/delivery/gate.ts:75`) | Our run row gives all three |

### Traps found

1. **`checkLaunch` falls back to the host.** `sandboxKind()` returns `'off'` when the runner's sandbox mode is `off`, or
   when bubblewrap is missing and the mode is `best_effort` with `allowUnsandboxed`. Handoff checks accept that. CI must
   not (AC4). Add `requireSandbox?: boolean` to `checkLaunch`: when true and the kind is not `sandboxed`, it throws
   `"CI checks run only in the sandbox, and the sandbox (bubblewrap) is not available on this workstation"`. The default
   is false, so the handoff checks, the worktree preparation and the regression units behave as today. The CI runner also
   checks `launcher.sandboxAvailable()` **before** it checks anything out, so a run without a sandbox fails at once with
   a run-level `error`, and no step starts.
2. **Test-service plan names collide.** `planTestServices` names the network and containers
   `gw-<instance8>-<projectKey>-…`, and `runTestServices` first calls `downTestServices` on those names. Two CI jobs of one
   project (or a CI job and DevOps' recipe services) would tear each other down. The CI runner must pass a unique key per
   job: `projectKey: \`ci${runId.slice(0, 8)}j${jobIndex}\``. The prefix stays under 40 characters. `planTestServices`
   lower-cases the key and strips anything that is not a letter or digit.
3. **Images must be pinned by digest.** `parseRecipe` and `bridgeContainer` accept only `name@sha256:…`. The bridge
   image comes from `config.json testServicesBridgeImage`, which is optional and unset on most workstations today. The
   Postgres image needs a digest too (the CI file only says `version: '16'`). See §3.4 for the design.
4. **Why the bridge, and not just a published port.** A sandboxed step has no network. If the Postgres container sat on
   a normal network with a published port, a step could use the database (`COPY … FROM PROGRAM` as superuser) to run
   commands in a container that **has** internet. That is an exfiltration path. The internal network plus the bridge is
   what A22 built to close it, so we keep it.
5. **Runner restarts.** `Runner.isIdle()` (`runner.ts:1767`) counts deploys in flight but would not count CI runs. An
   update restart would kill a run halfway. Add the CI runner's `inFlight()`.
6. **Event size.** The log tails of 20 jobs × 200 lines would make a very large event. Cap a tail at 200 lines and
   16 KB, and keep only a 20-line tail for passed jobs (§2).
7. **Offline installs.** Steps run with the offline package-manager environment (`OFFLINE_ENV`) and the shared caches,
   like the handoff checks (the card's constraint: "no network beyond what the sandbox policy allows for test runs"). A
   `pnpm install --frozen-lockfile` works when the shared store has the lockfile's packages. That is usually true, because
   the card worktrees of the same repository fill it. A new dependency that is not yet in the store fails with
   `ERR_PNPM_NO_OFFLINE_META`, `ENOTCACHED` or similar. Such a job is recorded as `error` ("could not run here"), not
   `failed`, so a missing package on the workstation is not reported as broken code (§3.3).

## Options compared

| | A. New CI runner module that reuses `capture` + `checkLaunch` (+ `requireSandbox`) | B. Generalise `runHandoffChecks` | C. Run CI as a run environment (`run.start` steps) |
| --- | --- | --- | --- |
| Handoff checks unchanged | Yes (one opt-in flag) | No: the core loop is shared, so every change risks handoff | Yes |
| Same sandbox as the handoff checks | Yes (the same launch) | Yes | No: the run-step sandbox has the host network and long-lived services |
| Stop on the failing step, other jobs continue, per-job timeout | Simple, written for it | Needs new modes in a function that already has three | Not modelled |
| Test Postgres per job, torn down | Fits | Awkward | Partly |
| Effort | Medium | Medium, high risk | High |

**Recommendation: A.**

## Design

### 1. Shared (`packages/shared`)

New file `packages/shared/src/delivery/ci-run.ts`, exported from `delivery/index.ts`. Keep it apart from `ci.ts`
(GWP-60 may touch that) and from `gate.ts` / `recipe.ts` (GWP-62 edits those).

```ts
export const CI_RUN_CAPABILITY = 'ci-run:1';          // announced by a Linux runner that can run CI (bubblewrap)
export const CI_JOB_TIMEOUT_MIN_DEFAULT = 30;          // a job without timeoutMin
export const CI_LOG_TAIL_LINES = 200;
export const CI_LOG_TAIL_BYTES = 16_000;
export const CI_PASSED_TAIL_LINES = 20;

export const CiJobStatusSchema = z.enum(['passed', 'failed', 'timed_out', 'error', 'skipped']);
export const CiRunOutcomeSchema = z.enum(['passed', 'failed', 'error']);

export const CiStepResultSchema = z.object({
  name: z.string().max(80),
  status: z.enum(['passed', 'failed', 'timed_out', 'error', 'not_run']),
  exitCode: z.number().int().nullable(),
  durationMs: z.number().int().nonnegative(),
});
export const CiJobResultSchema = z.object({
  name: z.string().max(60),
  status: CiJobStatusSchema,
  durationMs: z.number().int().nonnegative(),
  summary: z.string().max(500),                         // "step 2 \"Test\" failed (exit 1)", "passed", "could not run here: …"
  failingStep: z.object({ index: z.number().int(), name: z.string().max(80), command: z.string().max(4000) }).nullable(),
  steps: z.array(CiStepResultSchema).max(50),
  logTail: z.array(z.string().max(500)).max(CI_LOG_TAIL_LINES),   // masked
  logPath: z.string().max(500).nullable(),              // the full masked log on the workstation
  services: z.array(z.object({ kind: z.literal('postgres'), version: z.string().max(4), image: z.string().max(300) })).max(3),
  secrets: z.array(z.object({ name: z.string(), supplied: z.boolean(), reason: z.string().max(200).optional() })).max(20),
});
export const CiRunPayloadSchema = z.object({
  runId: z.uuid(),
  projectId: z.uuid(),
  projectKey: z.string().max(40),
  repo: z.object({ id: z.uuid(), name: z.string().max(400), remoteUrlNormalized: z.string().max(500),
                   workingBranch: z.string().max(250).nullable() }),
  commit: z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/),   // a full sha only: never a branch, never short
  vault: DeployVaultRefSchema,
  vaultCommit: z.string().regex(/^[0-9a-f]{7,64}$/).nullable(), // the approved commit (null for a local vault)
  path: z.string().regex(CI_FILE_PATH),
  sha256: z.string().length(64),                                // the approved definition hash: the runner re-checks it
  grants: z.array(z.object({ job: z.string().max(60), secret: z.string().regex(SECRET_NAME) })).max(400),
});
export const CiRunResultSchema = z.object({
  runId: z.uuid(),
  outcome: CiRunOutcomeSchema,
  error: z.string().max(500).nullable(),                 // run level: no sandbox, hash mismatch, commit unavailable, interrupted
  commit: z.string().max(64),
  sha256: z.string().length(64),
  jobs: z.array(CiJobResultSchema).max(20),
  durationMs: z.number().int().nonnegative(),
});
export function ciRunOutcome(jobs: CiJobResult[]): CiRunOutcome  // failed if any failed/timed_out; else error if any error; else passed
```

- `packages/shared/src/protocol/runner.ts`: add `'ci.run'` to the command list and `CommandPayloadSchemas['ci.run'] = CiRunPayloadSchema`.
- `packages/shared/src/security/index.ts`: add `'ci.secret_release'` to `PASSKEY_APPROVABLE_KINDS`.
- `packages/shared/src/events/delivery.ts`: `CiRunRequested` and `CiRunFinished` (§4).
- `packages/shared/src/api/delivery.ts`: `CiRunDto`, `CiResultState`, `RunCiRequestSchema`, and a `lastRun` field on
  `CiRepoChecksDto` (§4).

### 2. Runner: `apps/runner/src/ci/` (new folder)

**`ci/run-jobs.ts`** is pure orchestration with injected `launch` and `services`, so unit tests need no bubblewrap and no
Docker:

```ts
export interface CiJobsInput {
  runId: string;
  checkout: string;                 // the detached checkout
  definition: CiDefinition;         // re-read from the vault, sha256 checked
  env: (job: CiJob) => Record<string, string>;  // CI=true, GUILDWISE_CI_*; the job's granted secrets added by the caller
  secretsFor(job: CiJob): { env: Record<string, string>; report: CiJobResult['secrets']; blocked?: string };
  services: {
    up(job: CiJob, ix: number): Promise<{ env: Record<string, string>; forwards: Array<{ name: string; host: string; port: number }>;
                                        report: CiJobResult['services']; down(): Promise<void> }>;
  };
  launch(argv: string[], key: string, o: { services: Array<{ name: string; host: string; port: number }>; extraEnv: Record<string, string> })
    : Promise<CheckLaunch>;         // RunsManager.checkLaunch with requireSandbox: true, network 'none'
  logDir: string;                   // <paths.logs>/ci/<runId>
  signal?: AbortSignal;
  spawnImpl?: typeof spawn; now?: () => number;
}
export async function runCiJobs(i: CiJobsInput): Promise<CiJobResult[]>
```

Behaviour:

- **Jobs in declaration order**, one after the other. A job that fails, times out or errors does **not** stop the next
  job (AC3).
- Per job:
  1. `secretsFor(job)`. If `blocked` is set (a secret granted on the server but not yet released on this computer, or
     its value is missing here), the job is `error` with that reason and no step runs.
  2. Bring up its services (`services.up`). If that fails, the job is `error`: "the test Postgres could not start: …",
     and no step runs.
  3. Each step runs `['bash', '--noprofile', '--norc', '-eo', 'pipefail', '-c', step.run]` (GitHub's default `run:`
     shell), with cwd `checkout/<workdir>` (`isSafeRelativeDir`; a workdir that does not exist makes the job `error`).
     It goes through `launch(argv, \`ci-${runId8}-${ix}\`, { services: forwards, extraEnv })`. The same key for every
     step of a job means one private `/tmp` and HOME per job, shared by its steps and separate from other jobs.
     `capture(l, cwd, remaining, signal, spawnImpl)` runs it, under the **job's** time limit (`timeoutMin` or 30 min,
     shared by its steps).
  4. **Stop on the first step that does not pass.** Exit 0: the next step. A non-zero exit: the job is `failed`, and
     `failingStep` names that step. A timeout: `timed_out`. A launch error, a spawn error, exit 126/127, or an
     offline-install failure (`ERR_PNPM_NO_OFFLINE_META|ERR_PNPM_NO_OFFLINE_TARBALL|ENOTCACHED|EAI_AGAIN|getaddrinfo`
     with no other failure, plus `MISSING_TOOL` from `run.ts`, exported for this): the job is `error` with "could not
     run here: …". The steps after the failing one are `not_run`.
  5. In `finally`: `forwards.close()`, `services.down()`, and remove the job's tmp dir.
- **Log.** `<logDir>/<ix>-<slug(job)>.log` (mode 600), appended per step: a header line
  `## step 2/3 "Test": pnpm test`, then the output and `## exit 1 after 12.3 s`. **Every byte goes through
  `redactSecrets`** before it is written. The tail is the last 200 non-empty lines (ANSI stripped, each line at most
  500 characters, 16 KB in all), also masked. A passed job keeps 20 lines.
- The abort signal (runner stopping) makes the running job `error` "stopped: the runner stopped". The jobs after it are
  `skipped`.

**`ci/postgres.ts`** turns a `CiPostgres` declaration into a `TestRecipe` and runs it with the A22 functions:

- Host port: a free loopback port. Bind `127.0.0.1:0`, read the port, close it, and skip `runnerPorts` and
  `RESERVED_RUN_PORTS`.
- Recipe: `{ services: [{ name: 'postgres', image, port: 5432, hostPort, env: { POSTGRES_USER: 'postgres', POSTGRES_PASSWORD: <random 24 chars>, POSTGRES_DB: database } }] }`,
  with no egress. Register the password with `registerSecret` (it is masked like a secret).
- `planTestServices({ instance, projectKey: \`ci${runId8}j${ix}\`, recipe, recipeText, bridgeImage, ceilingEgress: false })`,
  then `runTestServices(socket, plan)`.
- Ready: poll `pg_isready -h 127.0.0.1 -U postgres -d <db>` through the Engine API exec (`POST /containers/{id}/exec`,
  then `/exec/{id}/start`, then `/exec/{id}/json` for the exit code), up to 90 s. Use `-h 127.0.0.1`: the image's init
  server listens only on the Unix socket, so a TCP check passes only on the final server. Add a small `dockerExec` helper
  next to `dockerApi`. Do not run the `docker` CLI (see the note on `pingDockerDaemon`).
- Job env: `<urlEnv>=postgres://postgres:<pw>@127.0.0.1:<hostPort>/<db>` plus `PGHOST/PGPORT/PGUSER/PGPASSWORD/PGDATABASE`.
  Forwards: `[{ name: 'postgres', host: '127.0.0.1', port: hostPort }]`. `checkLaunch` bridges that one port into the
  step's own network namespace (GWP-248); nothing else is reachable.
- `down()` is `downTestServices(socket, plan)`.
- Preconditions, each a job `error` with plain words:
  - no Docker socket, or `policy.ceiling.docker` off: "a test Postgres needs Docker, which is off on this computer (local
    limit)";
  - no `testServicesBridgeImage`: "a test Postgres needs the port bridge image: set testServicesBridgeImage in the runner's
    config.json (docs/RUNNER.md, CI runs)".
- Start-up sweep: when the runner starts, remove the containers and networks labelled with this instance whose
  `guildwise.project` label starts with `ci`. These are leftovers of a run a crash interrupted.

**Postgres image (trap 3).** Use, in order:

1. `config.json ciPostgresImages: { "16": "postgres@sha256:…" }`, if set (new optional config, digest regex as for the
   bridge);
2. else the official `postgres:<version>`, resolved **through the runner's own daemon**: `POST /images/create?fromImage=postgres&tag=<v>`
   (pull), then `GET /images/postgres:<v>/json` → the `RepoDigests` entry `postgres@sha256:…`. The container is created
   from that digest.

The digest used goes into the job record (`services[].image`), so a result says exactly what it ran against. This is no
weaker than the dev compose (`postgres:18`). The container has no internet (internal network, `CapDrop ALL`) and runs
no project code, so a moving tag cannot reach out. A pinned table hard-coded in the runner was rejected: builders cannot
read registry digests from the sandbox, and the five tags move with every minor release.

**`ci/secrets.ts`**: local consent for releasing a value (GWP-59 risk: "a server grant alone must not be enough").

- `CiSecretApprovals` follows `RecipeApprovals`: a sealed `ci-secret-approvals.json` in the policy dir, keyed by
  `projectId\0path\0job\0secret`, with the value `{ sha256 }` (the definition hash it was approved for).
  `approve()` calls `assertNotAgentSession()`.
- A secret goes into a job only when **all** of these hold:
  1. the job declares it;
  2. `payload.grants` has `{ job, secret }` (the server grant);
  3. the local approval matches `(projectId, path, job, secret)` **and** the current definition `sha256`;
  4. `deploySecrets.valuesFor(projectId, [name])` has a value.
- Not granted on the server: the secret is not supplied (`supplied: false, reason: 'not granted'`), and the job runs
  without it (AC5).
- Granted but not released here: hold `ci.secret_release` (summary "give NPM_TOKEN to CI job \"test\" of acme/web
  (exactly this CI checks version)", detail with the path, sha256, job and secret; replay
  `{ type: 'ci.secret', body: { projectId, path, job, secret, sha256 } }`). The job is `error`: "waiting for your yes on
  <computer> to give NPM_TOKEN to this job (Desk, passkey)". The next run after the yes gets it.
- Granted and released, but no value here: the job is `error`: "NPM_TOKEN is not stored on <computer>".
- `registerSecret(value)` for each supplied value, before anything runs. The value goes only into that job's
  `extraEnv`, never into another job's.
- Runner wiring:
  - `policy/passkey-kinds.ts`: add `'ci.secret_release'` to `PASSKEY_KINDS`;
  - `runner.ts`: in the replay of approved holds (next to `test.recipe` at `:4611`), `'ci.secret'` calls
    `CiSecretApprovals.approve(...)`;
  - `policy/held-groups.ts`: the label "a secret for CI".
  - Any definition change asks again (the sha256 changes).

**`ci/executor.ts`**: `CiExecutor`, the `ci.run` command, modelled on `DeployExecutor`.

- Deps: `paths`, `vaults` (exclusive and syncNow), `findRepo`, `deploySecrets`, `runs` (`checkLaunch`), `launcher`
  (`sandboxAvailable`), the Docker socket and policy, `testServicesBridgeImage`, `ciPostgresImages`, `approvals` (hold),
  `log`, `maxConcurrent`.
- **Concurrency:** its own queue with `maxConcurrentCiRuns`, a new runner config field, default 2, clamped to
  `1..maxConcurrentShifts`. CI runs never take shift slots, so card work never waits for CI, and at most N runs (of
  different repositories) run at once (AC7). Requests beyond N wait in FIFO order.
- `run(p)`: idempotent per `runId`.
  - An in-flight run returns its promise.
  - `<root>/ci/<runId>/result.json` present: return it.
  - `started.json` without a result: answer `error` "interrupted: the runner restarted while this CI run was running".
    It is not re-run on a redelivery; `error` is never reused, so the next request runs again.
- `execute(p)`, where each refusal is a run-level `error` with no jobs:
  1. `launcher.sandboxAvailable()` is false: "CI checks run only in the sandbox, and the sandbox (bubblewrap) is not
     available on this workstation. Nothing ran on the host" (AC4).
  2. Read the CI file: `readCiAtCommit(dir, folder, p.vaultCommit)` (git vault, with one `syncNow` retry on
     `no_commit`), or `readCiFromDir` (local vault). Find `p.path`. Its `sha256` must equal `p.sha256`: "the CI checks
     in the vault are not the approved version". Parse it: "the CI checks file cannot be read: …".
  3. Checkout. Extract `prepareCheckout` from `delivery/exec.ts` into `delivery/checkout.ts`:
     `detachedCheckout({ findRepo, remoteUrlNormalized, branch, commit, dest })`, with the same steps as today:
     `findRepo`; fetch `origin <branch>` when the commit is missing; `git worktree add --detach`;
     `fillDeploySubmodules`; and a cleanup that removes and prunes. `DeployExecutor` calls it with unchanged behaviour.
     CI passes `dest = <root>/ci/<runId>/checkout` and always an exact commit. If the commit is still missing after the
     branch fetch, try `git fetch origin <sha>` once: a pinned submodule commit (card 4) need not be on the branch tip.
     Errors: "no clone of acme/web on this computer", "commit abc1234 is not in acme/web", "the submodule core (…) could
     not be checked out: …".
  4. Write `started.json`, then `runCiJobs(...)`, then the cleanup of the checkout and the run dir, but **not** the
     logs (`<paths.logs>/ci/<runId>/`). Keep the logs of the last 50 runs and prune older folders at start.
  5. `outcome = ciRunOutcome(jobs)`.
- `runner.ts`:
  - construct `CiExecutor`;
  - in `runCommand`, `else if (command === 'ci.run') done(true, await this.ciExec.run(CommandPayloadSchemas['ci.run'].parse(payload)))`;
  - `isIdle()` also requires `this.ciExec.inFlight() === 0`;
  - announce `CI_RUN_CAPABILITY` in hello **only on Linux** (bubblewrap is the only sandbox a CI step may use).
  - `ci.run` is **not** in `ALWAYS_HELD`. The steps are sandboxed, the definition is the Owner-approved hash re-checked
    here, and the only sensitive release (secrets) has its own local consent.
- `runs/manager.ts` `checkLaunch`: the `requireSandbox` option (trap 1). Nothing else changes.
- `config.ts`:
  - `maxConcurrentCiRuns: z.number().int().min(1).max(8).default(2)`;
  - `ciPostgresImages: z.record(z.enum(CI_POSTGRES_VERSIONS), digestImage).optional()`.
- `RUNNER_VERSION` bump (`apps/runner/src/version.ts`).

### 3. Job env

```
CI=true
GUILDWISE_CI=1
GUILDWISE_CI_REPOSITORY=acme/web
GUILDWISE_CI_COMMIT=<sha>
GUILDWISE_CI_JOB=<name>
+ the service variables (§2), + supplied secrets
```

The base is `checkLaunch`'s scrubbed sandbox env (HOME=/tmp/home, offline package-manager variables, the shared caches,
registered toolchains on PATH). `$GITHUB_ENV`, `$GITHUB_OUTPUT` and `uses:` actions do not exist here. The help text says
so, and GWP-60 already lists `uses:` as skipped.

### 4. Server (`apps/server`)

**Migration** `apps/server/migrations/3031_ci_runs.sql` (take the next free number at build time). It is a projection
table, with no foreign keys, like `ci_definitions`:

```sql
CREATE TABLE IF NOT EXISTS ci_runs (
  id                uuid PRIMARY KEY,
  org_id            uuid NOT NULL,
  project_id        uuid NOT NULL,
  repo_id           uuid,
  repo_name         text NOT NULL,
  path              text NOT NULL,             -- 'ci/acme__web.yml': the repository's CI file
  commit            text NOT NULL,             -- full sha
  definition_sha256 text NOT NULL,
  vault_commit      text,
  trigger           text NOT NULL CHECK (trigger IN ('manual','auto')),
  status            text NOT NULL CHECK (status IN ('running','passed','failed','error')),
  error             text,
  jobs              jsonb NOT NULL DEFAULT '[]',
  workstation_id    uuid,
  command_id        uuid,
  requested_by      uuid,
  requested_at      timestamptz NOT NULL,
  deadline_at       timestamptz NOT NULL,
  finished_at       timestamptz,
  duration_ms       integer
);
CREATE INDEX IF NOT EXISTS ci_runs_by_key ON ci_runs (project_id, path, commit, definition_sha256, requested_at DESC);
CREATE INDEX IF NOT EXISTS ci_runs_latest ON ci_runs (project_id, path, requested_at DESC);
```

**Events** (`packages/shared/src/events/delivery.ts`, audience project, replay-safe, no secret values; log tails are
masked by the runner):

- `CiRunRequested { runId, orgId, projectId, repoId, repoName, path, commit, sha256, vaultCommit, trigger, workstationId, commandId, by: Id|null, deadlineAt }`
- `CiRunFinished { runId, orgId, projectId, outcome, error: string|null, jobs: CiJobResult[], durationMs, workstationId: Id|null }`.
  The server's sweep (below) also appends one, with `outcome: 'error'`.

**Projection** (`projections/delivery.ts`): Requested inserts the row with status `running`. Finished updates it with
status = outcome, `jobs`, `error`, `finished_at` = the event time and `duration_ms`. A Finished event for a run already
finished is ignored, so the first answer wins.

**Logic** in `apps/server/src/delivery/ci-runs.ts` (new). It is the stable surface for cards 4 and 5:

```ts
export type CiResultState =
  | { state: 'not_checked' }                                     // no CI file for this repository
  | { state: 'not_approved'; status: 'awaiting_approval' | 'changed' | 'removed' }
  | { state: 'none'; sha256: string }                            // approved, never run on this commit with this hash
  | { state: 'running' | 'passed' | 'failed' | 'error'; run: CiRunDto };

/** Card 4's input: the newest run for (repo, commit) with the CURRENT approved hash. A run with an older hash does not count. */
export async function latestCiResult(db, projectId, repoId, commit): Promise<CiResultState>;

export type CiRunRequest = { projectId; repoId; commit: string; trigger: 'manual' | 'auto'; force?: boolean; by: string | null };
export type CiRunAnswer =
  | { kind: 'reused' | 'started' | 'in_flight'; run: CiRunDto }
  | { kind: 'not_checked' | 'not_approved'; message: string }
  | { kind: 'unavailable'; message: string };                    // no capable workstation, vault missing, repo not attached
export async function requestCiRun(ctx, r: CiRunRequest): Promise<CiRunAnswer>;
export async function requestCiRuns(ctx, rs: CiRunRequest[]): Promise<CiRunAnswer[]>;   // for card 4: one call, all repositories, dispatched together
export async function applyCiRunResult(ctx, workstationId, commandId, result: unknown): Promise<void>;
export async function sweepStaleCiRuns(ctx): Promise<number>;
export async function ciRunDto(row): CiRunDto;
```

`requestCiRun`, in one transaction:

1. The repository must be attached. Its CI row (`ci_definitions` by `ciFilePath(repo.name)`) is read `FOR UPDATE`,
   which serializes requests per repository.
   - No row, or `present = false` with no approval: `not_checked` ("acme/web has no CI checks: it is not checked").
   - status `awaiting_approval`, `changed` or `removed`: `not_approved` ("the CI checks of acme/web wait for the Owner's
     approval: nothing ran"). Nothing is dispatched (AC8).
2. The key is (project, path, commit, `approved_sha256`).
   - A `running` row with that key: `in_flight` (never two runs of one key).
   - Unless `force`, the newest `passed` or `failed` row with that key: `reused` (AC6). An `error` is never reused.
   - A new approved hash gives a new key, so a new run.
3. Workstation: `ciRunWorkstation(db, projectId)`.
   - A local vault: its workstation.
   - A git vault: the candidates of `workstationForVault` (same audience and `wsServesOrg`), filtered to
     `CI_RUN_CAPABILITY` and connected first.
   - None: `unavailable` ("no computer of the project can run CI checks: it needs Guildwise 1.x on Linux with
     bubblewrap").
   - An offline capable one is accepted. The command waits for it, up to the delivery TTL.
4. `grants` are the `ci_secret_grants` rows for this path whose job and secret the **approved** definition still
   declares.
5. `deadlineAt = now + Σ(job.timeoutMin ?? 30) + 10 min` for start-up and services, + 1 h for delivery.
6. `enqueueRunnerCommand(tx, ws, 'ci.run', payload, now + 1 h)` and `CiRunRequested`. Commit, then
   `gateway.deliverPending(ws)`.

`requestCiRuns` loops `requestCiRun`. Each repository has its own command, so the runner's queue runs them in parallel
up to `maxConcurrentCiRuns` (AC7).

`applyCiRunResult`:

- parse with `CiRunResultSchema`; a malformed result is recorded as `error` "the workstation's answer could not be read";
- `completeCommand`;
- append `CiRunFinished`;
- emit nothing else. The Desk item and "Blocked: CI failing" belong to card 4. Leave a single hook point,
  `onCiRunFinished(ctx, run)`, in `ci-runs.ts`, a no-op today, that card 4 fills in.

The gateway (`runner-gateway/handlers.ts`): `ci.run` → `applyCiRunResult`. A `command.result` with `ok: false` (a
parse error on the runner, or an old runner) → `CiRunFinished` with `outcome: 'error'` and that error.

`sweepStaleCiRuns` runs in the periodic sweep next to `sweepExpiredDeploys`.

- A `running` run past `deadline_at` gets `CiRunFinished` with `outcome: 'error'` and an error that says why: "no answer
  from <computer> in time" or "<computer> never picked it up".
- Its pending `ci.run` command is marked `failed`.

"Run CI now" resolves the head of the working branch:

- `repo.working_branch ?? project.branch`;
- `ctx.services.commitProbe.probe(ws, { remoteUrlNormalized, branch })` on the chosen workstation;
- a failed, offline or timed-out probe gives 409 with the probe's message ("<computer> is offline", "branch development
  not found in acme/web").
- the full sha of the answer goes into `requestCiRun({ trigger: 'manual', force })`.

**Routes** (`routes/delivery.ts`):

| Method | Path | Who | Body / answer |
| --- | --- | --- | --- |
| POST | `/api/projects/:id/ci-checks/:repoId/run` | `canEditCi` (project owner, org Owner/Admin) | `RunCiRequest { commit?: string (full sha), force?: boolean }` → 202 `{ kind, run }`, or 409 `{ code: 'ci_not_checked' \| 'ci_not_approved' \| 'ci_unavailable' \| 'ci_head_unknown', message }` |
| GET | `/api/projects/:id/ci-runs?repoId=&limit=` | project viewer | `CiRunDto[]` (newest first, limit ≤ 50): history, optional in the UI |
| GET | existing `/api/projects/:id/ci-checks` | project viewer | `CiRepoChecksDto` gains `lastRun: CiRunDto \| null` (newest run of that path, any commit) and `canRun: boolean` |

**DTO** (`packages/shared/src/api/delivery.ts`):

```ts
export interface CiRunDto {
  id: string; repoId: string | null; repoName: string; path: string;
  commit: string; shortCommit: string; definitionSha256: string;
  current: boolean;                 // definitionSha256 === the approved hash now
  trigger: 'manual' | 'auto';
  status: 'running' | 'passed' | 'failed' | 'error';
  error: string | null;
  jobs: CiJobResult[];
  workstationName: string | null;   // "Full log on <computer>: <path>"
  requestedAt: string; finishedAt: string | null; durationMs: number | null;
}
export const RunCiRequestSchema = z.object({ commit: z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/).optional(), force: z.boolean().optional() });
```

### 5. Web (`apps/web`)

- `api/queries/ci-checks.ts`:
  - `useRunCi(projectId)` posts to `/ci-checks/:repoId/run` and invalidates `useCiChecks`;
  - `useCiChecks` also refetches every 5 s while some `repos[].lastRun?.status === 'running'`.
- `components/delivery/CiRunResult.tsx` (new), rendered inside `CiRepoSection` of `CiChecksBlock.tsx`:
  - **Run CI now** (`data-testid="ci-run-now"`) is shown for `canRun` on a repository with status `approved`. It is
    disabled while a run of that repository is `running`. A 409 shows its message in a `Callout`. A `reused` answer says
    "This commit already has a result for these CI checks (Run again to run it anyway)", and **Run again** sends
    `force: true`.
  - The **last result** (`data-testid="ci-last-run"`) shows:
    - the short commit;
    - a chip: Passed / Failed / Could not run / Running… (`data-testid="ci-run-status"`);
    - when it ran and how long it took;
    - "for an earlier version of the CI checks" when `!current`;
    - the run-level `error`.
  - **Per job** (`data-testid="ci-run-job"`): name, status, duration, and for a failed job "Failed at step 2 \"Test\":
    `pnpm test`" (`data-testid="ci-failing-step"`). Then the log tail in a collapsible `<pre>`
    (`data-testid="ci-log-tail"`), open by default for a job that did not pass. Then "Full log on <computer>: <path>"
    with a copy button, and the secrets that were not supplied, with their reason.
  - A repository that is not approved says "Not approved: CI does not run until the Owner approves these CI checks".
    One that is not checked says "Not checked". Neither gets a Run button.
- Nothing else on the page changes. `EnvironmentCard`'s "Blocked: CI failing" belongs to card 4.

### 6. Docs

- `apps/web/src/help/page-help-content.ts` (`/p/:projectKey/environments`), two new controls:
  - **Run CI now**: "Runs a repository's approved CI checks on the newest commit of its working branch, in the sandbox
    of one of your computers. A commit that already has a result for the same CI checks is not run again unless you
    choose Run again.";
  - **CI results**: "The last CI run per repository: each job passed or failed, how long it took, the step that failed
    and the end of its log. Secrets are masked."
- `apps/web/src/help/articles/phases.md` `#ci-checks`: replace "Defining CI checks does not run them yet." with a
  **Running CI checks** paragraph. It covers:
  - the sandbox only, never your computer itself, with no network except the test Postgres;
  - jobs run in order, and a failing step stops its job while the other jobs still run;
  - a throwaway Postgres per job, removed afterwards;
  - secrets only when the Owner granted them **and** said yes on the computer, masked in every log;
  - results are kept per commit and CI checks version;
  - `$GITHUB_ENV` and `uses:` do not apply.
- `docs/USER-GUIDE.md` 4.27: one paragraph on the same points.
- `docs/RUNNER.md`: a new `### CI runs` under "Handoff checks". It covers:
  - Linux and bubblewrap only (no host fallback);
  - `maxConcurrentCiRuns`;
  - the test Postgres needs Docker (`ceiling.docker`), `testServicesBridgeImage`, and optionally `ciPostgresImages`;
  - logs in `<data dir>/logs/ci/<runId>/`, the last 50 runs kept;
  - the `ci.secret_release` hold.
- `apps/web/src/whats-new/entries/2026-12-<dd>-ci-runs.md` (`help: /help/phases#ci-checks`).

## How each acceptance criterion maps to the design

| AC | Design |
| --- | --- |
| Run CI now runs the approved jobs on the exact head commit in the sandbox, and records passed/failed, duration, failing step and log tail per job | The POST route → commit probe for the head → `requestCiRun` → `ci.run` with the full sha and the approved sha256 → `CiExecutor` re-reads and hash-checks the file, detached checkout at that sha, `runCiJobs` through `checkLaunch({ requireSandbox: true })` → `CiJobResult[]` → `CiRunFinished` → `ci_runs` → `CiRunResult` view |
| A test Postgres job gets a working Postgres, torn down afterwards | `ci/postgres.ts`: `planTestServices`/`runTestServices` with a per-job unique key, `pg_isready` readiness, URL in `urlEnv`, the port forwarded into the step's netns; `downTestServices` in `finally`; a start-up sweep for crash leftovers |
| A failing step stops its job and names the step; the other jobs still run | `runCiJobs`: stop at the first non-passing step (`failingStep`, `not_run` after it); the job loop continues |
| No step on the host; without a sandbox, a clear error and no fallback | `sandboxAvailable()` check before checkout (run `error`), plus `requireSandbox` in `checkLaunch` (throws instead of `'off'`); the capability is announced only on Linux |
| No secret without a grant; a granted one only in that job and masked | Server grant **and** a local `ci.secret_release` approval bound to the definition sha256 **and** a stored value; the value goes only in that job's `extraEnv`; `registerSecret` + `redactSecrets` on the log file and the tail |
| Same commit and hash: the stored result, no re-run; a changed definition: a new run | `requestCiRun` key (project, path, commit, approved sha256): `reused` for passed/failed, `in_flight` for running; a new approved hash is a new key; `force` for an explicit re-run |
| Two repositories together run in parallel up to the limit, recorded separately | One `ci.run` per repository (`requestCiRuns`), the runner's `maxConcurrentCiRuns` queue, one `ci_runs` row each |
| Unapproved or missing definition: not run, says 'not approved' / 'not checked' | `requestCiRun` returns `not_approved` / `not_checked` before dispatch; `latestCiResult` gives the same states to card 4; the UI shows them |

## Tests (what the builder writes)

- **Shared** `packages/shared/test/ci-run.test.ts`:
  - the schemas: a short sha is refused, the tail is capped;
  - `ciRunOutcome`: failed beats error, timed_out counts as failed, all passed gives passed.
- **Runner**:
  - `test/ci-run-jobs.test.ts` (injected `launch`/`spawnImpl`, the pattern of the `run.ts` tests):
    - jobs in declaration order;
    - stop on the failing step with `failingStep` set and later steps `not_run`;
    - the next job still runs;
    - the job timeout, with `timed_out` naming the step;
    - a launch that throws gives `error`;
    - exit 127 or an offline-install line gives `error`, not `failed`;
    - tail truncation (200 lines, 16 KB, 20 for passed);
    - a registered secret is masked in the log file and the tail;
    - a secret is in job A's env and not in job B's;
    - `services.up`/`down` are called once per job and `down` runs after a failure;
    - abort.
  - `test/ci-postgres.test.ts`: the plan uses a unique key per job, there is no egress, and the URL env is right; a
    missing bridge image, Docker off and a failed readiness check give `error`; `down` uses the same plan (fake
    `dockerApi`).
  - `test/ci-secrets.test.ts`:
    - not granted: not supplied;
    - granted but not approved here: hold raised and the job blocked;
    - approved for another sha256: blocked again;
    - approved but no value: blocked;
    - all four true: supplied.
  - `test/ci-executor.test.ts`:
    - no sandbox gives a run `error` and nothing is spawned;
    - a hash mismatch, and a commit missing after the fetch, give run `error`;
    - `result.json` is replayed;
    - `started.json` gives interrupted;
    - the queue runs two at once and the third waits.
  - `test/check-launch-require-sandbox.test.ts`: `requireSandbox` throws where the default returns `'off'`.
  - The existing `runs-manager`/handoff check tests unchanged and green.
  - The deploy tests green after the checkout extraction.
- **Server** (`AOM_TEST_DB_URL`, CLAUDE.md), `test/ci-runs.test.ts`:
  - not_checked / not_approved not dispatched (no `runner_commands` row);
  - approved gives `ci.run` with the full sha, sha256, grants, and a `CiRunRequested` event;
  - same key after passed gives `reused` with no new command;
  - `force` gives a new run;
  - `running` gives `in_flight`;
  - `error` is not reused;
  - a new approved hash gives a new run and `latestCiResult` ignores the old one;
  - two repositories in one `requestCiRuns` give two commands and two rows;
  - `applyCiRunResult` stores jobs, and a malformed result is stored as `error`;
  - the sweep closes an overdue run;
  - the route: 403 for a member, 409 messages;
  - a mock runner answering both commands records them separately (the integration in the test plan).
- **Web** `apps/web/src/test/ci-run-result.test.tsx`:
  - Run CI now only for approved repositories and `canRun`;
  - per-job status, failing step and tail;
  - the "earlier version" note;
  - the "already has a result" message with Run again;
  - polling while running.
- **E2E** (tester, `e2e/tests/`): on a test project, Run CI now on a repository with one passing and one failing job,
  and check the per-job status, the failing step and the tail. Per the ledger, tester shifts have no Playwright browser.
  The unit and component tests carry the evidence, and the E2E may be waived as for GWP-59.

## Risks

- **Size.** About 1,800–2,400 changed lines: runner (new `ci/` module, executor, checkout extraction, config, passkey
  kind), shared (schemas, events, DTOs), server (migration, events, projection, logic, routes, sweep) and web. This is a
  senior build: recorded with `aom risk large`.
- **The Postgres path needs workstation setup.** Without `testServicesBridgeImage`, a job that declares a test
  Postgres is `error` with the fix in the message. A job without services needs only bubblewrap. QA needs one
  workstation with Docker and the bridge image set.
- **Offline installs** (trap 7). A dependency the shared store lacks makes a job `error`, not `failed`. Card 5's "create a
  card" should treat `error` as "fix the environment", not "fix the code".
- **Masking is best effort.** A step can print a secret transformed (reversed, base64), and no masker catches that.
  That is the same limit as GitHub's. Secrets need two consents (the server grant and the local yes bound to the exact
  definition), which keeps the exposure narrow. The help text says so.
- **Checkout extraction touches deploys.** Behaviour must stay byte-for-byte the same, and the deploy tests must stay
  green. If the builder prefers, copying the 40 lines into `ci/checkout.ts` is acceptable. This design recommends the
  extraction.
- **Load.** Two concurrent CI runs on top of four shifts can be heavy on a small machine. `maxConcurrentCiRuns` is
  configurable (1 is the safe choice for small machines), and RUNNER.md says so.
- **Sibling cards.** Card 4 needs `latestCiResult`, `requestCiRuns` and `onCiRunFinished`. Card 5 needs
  `requestCiRun({ trigger: 'manual' })` and the `CiRunDto` with tails. Keep those signatures. This card does not touch
  `gate.ts`, `gate-text.ts`, `recipe.ts` or `notices.ts`.

## Recommendation

Build option A:

- a new runner module `apps/runner/src/ci/` that reuses `capture` and `RunsManager.checkLaunch` (with an opt-in
  `requireSandbox`), the A22 test services (a unique plan per job), the deploy checkout and submodule fill, and
  `secrets/redact.ts`;
- a durable `ci.run` command dispatched by the server to a Linux workstation of the project vault that announces
  `ci-run:1`, behind a `maxConcurrentCiRuns` queue;
- a `ci_runs` projection keyed by (project, path, commit, definition sha256), with `latestCiResult` / `requestCiRun(s)`
  as the stable surface for cards 4 and 5;
- a results view with Run CI now in the existing CI checks block.

Secret values need the server grant **and** a local `ci.secret_release` yes bound to the definition hash.
