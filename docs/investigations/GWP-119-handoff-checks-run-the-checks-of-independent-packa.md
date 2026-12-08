# GWP-119: Run the handoff unit runs of independent packages in parallel

## Question

The handoff checks run one job after another. A slow `apps/server` unit run uses up the deadline, so `apps/web` and
`packages/shared` never run. Can the unit runs of different packages run at the same time? The limits:

- inside the total handoff budget (GWP-116), and each run still inside its own `handoffTimeoutMin`;
- no more runs at once than the workstation can take, and the same sequential run as today on 2 CPUs or fewer;
- suites that need the same exclusive service never run at the same time;
- results in the same order and format as today.

## Findings (code at `dbea0943`)

1. **Scheduling.** `runHandoffChecks` (`apps/runner/src/checks/run.ts:478`) builds `checkJobs` (lint, format and
   typecheck, sorted by `checkOrder`) and `unitJobs` (`handoffUnitRuns`, one per unit suite with changed files). Both go
   through `runGroup` (`run.ts:529`), a plain sequential `for` loop. The checks group runs first under
   `min(CHECKS_BUDGET_MS, total)`, then the units group under `min(UNIT_BUDGET_MS, total left)` (`run.ts:714-721`).
   For each job, `runGroup` computes `remaining = budget - (now() - started)`, refuses it with "not run: ... budget/
   deadline" when 1 s or less is left, and otherwise runs `capture()` with `min(timeoutMin, remaining)`. A cut is marked
   `budgetCut`.
2. **Results** are pushed into `evidence`/`logs` as each job finishes, with `regression_only` rows first (pushed while the
   jobs are built). `refusal` and `summary` are built from `evidence` in that order. So the order is fixed by the job
   order: if results are collected per job index and pushed in job order, the output is the same whatever the
   concurrency.
3. **Shared tmp dir: this blocks concurrency today.** The supervisor's launch closure (`supervisor.ts:4838`) calls
   `runs.checkLaunch({ key: \`${shiftId8}-${key}\` })`, and `run.ts:580` passes the same key to every unit job
   (`u-<sha8>`). `RunsManager.checkLaunch` (`runs/manager.ts:1319`) builds the private tmp dir as
   `aom-check-${slug(key).slice(0, 16)}`. So **every unit run of one handoff gets the same tmp dir**: the same HOME, the
   same `/tmp`, and the same forwarder sockets `/tmp/svc/<port>.sock` (`startServiceForwards(tmp, ...)`). Two runs at
   once would clash on the sockets: the second one's listen fails or replaces the first one's. The key must become
   unique per job.
4. **Isolation each run already has.** With bubblewrap and `--unshare-net` (`network: 'none'`), each check has its own
   network namespace. Ports the tests bind inside are private, and the bridge's `socat TCP-LISTEN:5433` (to the
   declared Postgres) listens inside that namespace, so concurrent runs do not collide on ports. Each unit run also gets
   its own `AOM_TEST_RUN_ID` (`checkRunId`, with random bytes, called on each launch), and `apps/server`'s
   `test/global-setup.ts` then creates its own `aom_test_<id>` database. RUNNER.md already promises: "Two handoffs at
   once, or a handoff during a regression run, never share data". So test services are already used by concurrent
   unit runs (from different shifts) today, and parallel runs inside one handoff add no new kind of sharing.
   **The exception:** when bubblewrap cannot unshare the network (`networkIsolationAvailable()` false), or checks run
   unsandboxed (`sandbox: off`), runs share the host network and fixed ports. Those workstations must stay sequential.
5. **CPU use of the suites.** `apps/server/vitest.config.ts` sets `fileParallelism: false`, so the server suite (the
   slow one, about 600 DB-backed files) runs one file at a time on about one core. `apps/web` and `packages/shared` use
   vitest's default workers. On a 4+ CPU workstation, running web and shared next to server is close to free. That is
   exactly the GWP-78/79/83 failure: server used the deadline while the other two waited.
6. **Exclusive services.** No suite field declares one (`IntegrationSuiteSchema`, `packages/shared/src/runs/integration.ts:21`).
   Test services are declared per project (`LocalTestServiceSchema`), not per suite. The runner cannot know which suite
   uses which service: every unit run may reach every allowed one.
7. **Checks vs units.** Lint, format and typecheck are only in `checkJobs`, which already runs before the units. The
   regression runner (`checks/regression-units.ts`) uses `capture()` but not `runGroup`, so it is not affected.
8. **Concurrency helpers.** None exist in the runner (no `p-limit`, no `availableParallelism` use). Node 18.14+ has
   `os.availableParallelism()`.

## Options

### A. Where the parallelism applies

| Option | Pros | Cons |
| --- | --- | --- |
| A1. Only the unit jobs run concurrently. Checks stay first and sequential (format, lint, typecheck). | Meets requirement 4 without a judgement call. Checks are short. Same budget structure as today. Smallest change. | Checks time (usually 1-2 min) is not overlapped. |
| A2. One pool: the checks as one sequential lane, next to the unit jobs. | Saves the checks time. | Typecheck (tsc over the monorepo) competes for CPU with the vitest runs. The per-group budgets need rethinking. Changes the start order the builder sees. Requirement 4 says keep the order unless they are independent, and that is not proven here. |

**Recommendation: A1.** The failure being fixed is in the unit group.

### B. How a suite declares an exclusive service

| Option | Pros | Cons |
| --- | --- | --- |
| B1. A new optional suite field `exclusive: string[]` (names of resources: a declared test service name, or any name such as `port-5173`). Suites sharing a name never overlap. Absent means independent. | Matches the acceptance criterion ("two suites declaring the same exclusive service"). Explicit. Small. Flows through the server unchanged (the suites are sent whole in `checksBrief`). | Needs one input on the Environments page. |
| B2. Treat every declared test service as exclusive (serialise all unit runs that get forwarders). | No new field. | Serialises GuildwiseHQ's own units (Postgres is declared), so the card would do nothing for the case that motivated it. It also contradicts the per-run database design (GWP-248). |
| B3. A per-service flag "runs share one instance". | Describes the service. | Still serialises every unit run (any run may use any service), so it is B2 with extra steps. |

**Recommendation: B1, plus the host-network rule from finding 4.** When the checks are not both sandboxed and in their
own network namespace, the concurrency is 1. That is the "when in doubt, sequential" rule for the only case the runner
can detect itself: shared ports.

### C. The concurrency limit

`limit = cpus <= 2 ? 1 : floor(cpus / 2)`, with `cpus = os.availableParallelism()`. Then:

- 1 when the checks are not isolated (finding 4);
- divided by the number of handoffs running checks in this runner at that moment, at least 1. Two builders handing off
  at once on an 8-CPU machine get 2 runs each, not 4 each. This is the "do not overload the workstation" part, and it
  costs one line;
- capped by the number of unit jobs;
- an optional runner config key, `handoffChecksConcurrency` (integer 1 to 16), replaces `floor(cpus / 2)`. Setting it
  to 1 brings back today's behaviour without a release. The isolation rule still forces 1.

A runner-wide token pool shared by all handoffs was considered and rejected. Waiting for a token would use up a
handoff's own deadline because of another shift's work, and it needs fairness rules. The division at start is simpler
and good enough.

## Design

### 1. `packages/shared/src/runs/integration.ts`

```ts
const ExclusiveName = z.string().trim().min(1).max(40).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
// in IntegrationSuiteSchema, after handoffTimeoutMin:
/**
 * A unit suite only: what its handoff run must not share with another handoff run of the same handoff at the same time
 * (a declared test service name that it uses without its own instance, or any name such as `port-5173`). Runs naming
 * the same name run one after another. Absent: independent (each run has its own sandbox, network namespace, tmp dir
 * and AOM_TEST_RUN_ID).
 */
exclusive: z.array(ExclusiveName).max(5).optional(),
```

Also export `HANDOFF_CONCURRENCY_MAX = 16`. No migration is needed: the suites live in the project's JSON setting, and
an older runner's zod strips the unknown key.

### 2. New `apps/runner/src/checks/schedule.ts` (pure, unit-testable)

```ts
export interface ConcurrencyInput { cpus: number; isolated: boolean; override?: number; busy?: number; jobs: number }
/** How many handoff unit runs may run at once on this workstation (docs/RUNNER.md "Handoff checks", parallel unit runs). */
export function handoffConcurrency(i: ConcurrencyInput): number {
  if (!i.isolated || i.jobs <= 1) return 1;
  const base = i.override ?? (i.cpus <= 2 ? 1 : Math.floor(i.cpus / 2));
  const share = Math.floor(base / Math.max(1, i.busy ?? 1));
  return Math.max(1, Math.min(share, i.jobs, HANDOFF_CONCURRENCY_MAX));
}

/**
 * Runs `run(job, ix)` for every job with at most `limit` at once. A job waits while another running job holds one of its
 * `keys`. Jobs start in index order whenever they can (the first waiting job whose keys are free). Returns the results
 * by index.
 */
export async function runScheduled<J, R>(
  jobs: readonly J[], limit: number, keys: (j: J) => readonly string[], run: (j: J, ix: number) => Promise<R>,
): Promise<R[]>
```

Scheduler sketch: keep `pending` (indices), a `held: Set<string>` and `running` (a count). `pump()` walks `pending` in
order and starts each job whose keys are all free while `running < limit`. When a job settles, it releases its keys
and calls `pump()` again. The whole thing resolves when nothing is pending or running. Keys are compared
case-insensitively (lower-case them). With `limit = 1` this is exactly the sequential loop in job order. `run` must
never reject: the job function already turns every failure into evidence. Wrap it anyway and turn a throw into an
`error` row, so that the scheduler cannot hang.

### 3. `apps/runner/src/checks/run.ts`

- `RunChecksInput` gains `concurrency?: number` (absent: 1, today's behaviour; tests set it explicitly).
- Turn the body of `runGroup`'s loop into `runJob(job, ix, group): Promise<{ ev: CheckEvidence; log: string }>`.
  `group` is `{ started, budget, deadlineCut }`, fixed once when the group starts. The local `fail()` returns a row
  instead of pushing one. `remaining` is still `budget - (now() - group.started)`, computed when the job really starts,
  after it has waited for a slot or a key. So a job that waited too long gets the same "not run: the handoff deadline
  was reached" / "budget was used up" row as in a sequential run. Each job still gets
  `min(job.timeoutMin * 60_000, remaining)` and `budgetCut` works as before. **Every suite stops at its own timeout,
  and all of them stop at the group deadline.**
- `runGroup(jobs, budget, deadlineCut, limit)` calls `runScheduled(jobs, limit, (j) => j.suite.exclusive ?? [],
  (j, ix) => runJob(j, ix, group))`, then pushes the results into `evidence`/`logs` **in job order**, and sets the
  cache entries as today (never for `error`/`timeout`).
- The checks group is called with `limit = 1` (requirement 4: format, lint, typecheck, then the units). The units group
  is called with `i.concurrency ?? 1`.
- **Unique launch key per job** (finding 3): ``i.launch(job.argv, `${job.kind === 'unit' ? 'u' : 'c'}${ix}-${sha8}`, ...)``.
  The manager keeps the first 16 characters of the slug of `<shift8>-<key>`: `abcd1234-u0-1234` and
  `abcd1234-u10-123` are still unique per job. A test must pin this (two unit jobs, two different tmp dirs).
- The log file name already includes the suite slug, so it is unique per suite. Keep it.
- Update the doc comment of `runHandoffChecks` ("one after the other" no longer holds for the units).

### 4. `apps/runner/src/runs/manager.ts`

```ts
/** Do handoff checks get the sandbox and a network namespace of their own here (concurrent runs then share no ports)? */
async checksIsolated(): Promise<boolean> {
  const cfg = this.deps.sandboxMode?.();
  if (!cfg || cfg.mode === 'off') return false;
  return (await this.launcher.sandboxAvailable()) && (await this.launcher.networkIsolationAvailable());
}
```

Both launcher answers are already cached probes. Do not call `sandboxKind`: it throws when bubblewrap is missing.

### 5. `apps/runner/src/shifts/supervisor.ts` (`handoffChecks`)

- New dependency `checksConcurrency?: () => number | undefined`. `runner.ts` fills it from the config key, the same way
  the other options are wired at `runner.ts:1284`.
- Before `runHandoffChecks`, when there are unit runs (after `s.checksRunning = true`):

```ts
const busy = [...this.active.values()].filter((x) => x.checksRunning).length; // this shift included
const isolated = runs ? await runs.checksIsolated().catch(() => false) : false;
const concurrency = handoffConcurrency({
  cpus: availableParallelism(), isolated, override: this.deps.checksConcurrency?.(), busy, jobs: units.length,
});
if (concurrency > 1) this.addProgress(s, 'status', `handoff unit runs: up to ${concurrency} at a time`);
```

  Then pass `concurrency` to `runHandoffChecks`. Any status line used for this must not land in the evidence or the
  refusal (requirement 5).
- The launch closure is safe under concurrency: `svcProbed` is set before its first `await`; `tmps.push` is synchronous;
  `checkRunId` gives each launch a different id.

### 6. `apps/runner/src/config.ts`

Add `handoffChecksConcurrency: z.number().int().min(1).max(16).optional()` to `RunnerConfigSchema`, documented in
RUNNER.md next to the other config keys.

### 7. Web: `apps/web/src/components/runs/IntegrationTestsSettings.tsx`

For a unit suite row, add an optional text input "Never at the same time as" (comma-separated names, saved as
`exclusive`, empty means absent). Add one helper sentence: "Unit runs of one handoff run in parallel. Runs that name the
same resource here (for example a test service without its own database per run) run one after another." Put the
validation errors from the shared schema under the input, the same way the other suite fields show them.

### 8. Docs

`docs/RUNNER.md` "Handoff checks":

- Change the opening sentence: the checks run one after the other (format, lint, typecheck); then the unit runs, **in
  parallel where the workstation allows**.
- Add a bullet **Parallel unit runs (GWP-119)**. It covers: the limit (half the CPUs, 1 on 2 CPUs or fewer, shared
  between handoffs running at once, the `handoffChecksConcurrency` config key); sequential when the checks have no
  sandbox or network namespace of their own; what each run gets on its own (sandbox, network namespace, tmp dir,
  `AOM_TEST_RUN_ID`); `exclusive` and when to set it (a suite that uses a declared service without a per-run instance,
  or anything else shared); that each run still stops at its own `handoffTimeoutMin` and all stop at the total
  deadline; and that the results stay in the same order and format, with each run's duration.
- In "Isolation", note that this now also covers runs of the same handoff.

Add a short What's new entry under `apps/web/src/whats-new/entries` for the new field and the parallel run.

## Risks

- **Slower runs from CPU contention.** A CPU-bound suite (web, shared) may run slower next to another one. It can then
  reach its own `handoffTimeoutMin` sooner. The limit of half the CPUs and the server's single-file mode keep this
  small. GWP-118 then reports a timeout with no failures as "not finished". A workstation owner can set the config key
  to 1.
- **Memory.** Three vitest processes at once use more RAM. `floor(cpus / 2)` keeps it bounded. Mention it in the docs.
- **A suite that ignores `AOM_TEST_RUN_ID`** and writes to a shared database could interfere with itself. The same
  already happens today between two shifts. The fix is `exclusive`, and the docs say so.
- **Merge conflicts.** GWP-117 (narrowed scope in the unit job) and GWP-118 (verdict for a timeout with no failures)
  edit the same loop body that this card moves into `runJob`. Build this card last in the group (planned order) and move
  their changes into `runJob` unchanged.
- **The shell cap (GWP-116).** Parallel runs only shorten the handoff, so nothing changes there.

## Mapping to the acceptance criteria

| Acceptance criterion | Covered by | Test (apps/runner) |
| --- | --- | --- |
| Three independent suites run at once; total time is about the slowest one | `runScheduled` with `concurrency: 3` | `check-run.test.ts` (or a new `check-schedule.test.ts`): three unit suites `sh -c 'sleep 1'` (with `handoffCmd` + `{files}`, changed files in each folder). Wall time under 2 s with `concurrency: 3`, about 3 s with 1. Each run writes start and end stamps to a file, and the test asserts they overlap. |
| A workstation reported as 2 CPUs runs them one after another | `handoffConcurrency({ cpus: 2, ... }) === 1` | Pure tests: cpus 1, 2, 3 give 1; 4 gives 2; 8 gives 4; `isolated: false` gives 1; override; `busy: 2`; `jobs` cap. Plus a run with the computed value, where the stamps do not overlap. |
| Two suites declaring the same exclusive service never overlap | `exclusive` keys in `runScheduled` | Two suites with `exclusive: ['pg']` and a third without it, `concurrency: 3`. The pg pair never overlaps, and the third overlaps one of them. Also check case-insensitive matching. |
| A failure in one suite refuses with the same message as a sequential run; other results still reported | Results pushed in job order; `refusalText`/`summary` unchanged | Run the same three suites (one failing with `FAIL x.test.ts`) with `concurrency: 1` and `3`. `refusal` and `summary` are equal, `evidence` is equal apart from `durationMs`, and all three rows are present. |
| Each suite stops at its own timeout; all stop at the total deadline | `remaining` taken from the group start when the job starts; `min(own, remaining)` | Two parallel suites under a short `unitBudgetMs`/`totalBudgetMs`: both are `timeout` with the budget text. With limit 1 and two jobs, the second gets "not run: the handoff deadline was reached" after the first uses up the budget. |
| docs/RUNNER.md describes the parallel run | Docs section above | none |

Also: two unit jobs get different `key`s, so different tmp dirs (`check-services.test.ts`, which already inspects
launches). In `supervisor.test.ts`/`handoff-checks.test.ts`, the supervisor passes `concurrency` based on a stubbed
`checksIsolated()` and dependency.

Suites to run: `check-run.test.ts`, `check-services.test.ts`, `handoff-checks-offline.test.ts`, `handoff-checks.test.ts`,
`supervisor.test.ts`, `minimal-host-env.test.ts` (it calls `runHandoffChecks`), and the shared schema tests.

## Assumptions about unlanded dependencies

1. **GWP-116 keeps the two-group structure in `runHandoffChecks`.** The checks group runs first, then the units group
   whose budget is `min(own budget, total left)`, and the total arrives as `totalBudgetMs` (from the new
   `handoffBudget()`). This design only changes how the units group runs inside its budget. If GWP-116 has a single
   deadline for both groups instead, `runJob` takes that deadline in place of `group.budget`, and the scheduling is the
   same.
2. **GWP-116's total is still the sum of the timeouts, capped.** Parallel runs do not change how the total is computed.
   It is only an upper bound, and parallel runs finish under it more often. If GWP-116 computes the total from the
   longest run instead of the sum, nothing changes here.
3. **GWP-116's "one run in flight, a repeat `aom handoff` joins it"** wraps the whole `runHandoffChecks` call. This card
   works inside that call, so the two do not interact. If GWP-116 instead puts that state inside `run.ts`, the `runJob`
   refactor must keep it.
4. **GWP-117 and GWP-118 change what one job runs and how it is judged, not the loop.** Their changes move into `runJob`.
