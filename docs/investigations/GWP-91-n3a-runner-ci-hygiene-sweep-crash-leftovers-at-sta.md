# GWP-91: Runner CI hygiene (start-up sweep, one secret hold per secret, unregister job passwords)

Scope: `apps/runner/src/ci/` (plus a few lines in `apps/runner/src/runner.ts`), runner unit tests, `docs/RUNNER.md`
"CI runs". No server change (the server-side follow-ups #34.4 and #38.x belong to GWP-92).

## Questions

1. Where must `sweepCiServices` run so it is guaranteed to finish before the first CI run starts, and with which
   arguments?
2. What identity should a `ci.secret_release` hold have, and where should the dedupe live, so one secret produces one
   pending Desk item?
3. How are per-job Postgres passwords removed from the process-wide redact set without un-masking anything already
   written or still being built into the job result?

## Findings

### 1. Start-up sweep

- `sweepCiServices(api, instance, label)` (`ci/postgres.ts:181`) has no caller. The runner start-up sweeps
  (`runner.ts` `start()`, ~1902-1960) do not include it, and `docs/RUNNER.md:2513-2514` says crash leftovers are "not
  removed automatically yet" (the card text says the doc promises it; the doc actually says the opposite. Both get fixed).
- CI runs only reach the executor through `client` (`runner.ts:5167`, `command === 'ci.run'` calls `this.ciExec.run`),
  and `this.client.start()` is called at `runner.ts:1969`. Anything awaited before that line runs before any run is
  accepted. Ordering in `start()` alone is hard to unit-test, though (a full `Runner` is needed).
- **Wrong label in the brief.** The filter is `{ label: ["<label>=<instance>"] }`. The instance label is
  `LABEL = 'guildwise.runner'` (`box/docker-proxy.ts:35`; `planTestServices` sets `{ [LABEL]: instance,
  'guildwise.project': projectKey }`). The third argument must be `LABEL`, **not** `'guildwise.project'`. With
  `'guildwise.project'` the filter matches nothing, so the sweep silently does nothing.
- The instance is `createHash('sha256').update(this.paths.root).digest('hex').slice(0, 16)`, the `instance()` closure in
  `createCiExecutor` (`runner.ts:4240`). The same value is used for `servicesUp`, so the sweep must use it too.
- **The ownership check is too loose.** It keeps any container or network whose `guildwise.project` label
  `startsWith('ci')`. The recipe test services of a shift use the same instance label with `projectKey` = the project
  key (`runner.ts:4333`), and `runs.adopt()` keeps those running across restarts. A project whose key starts with
  "ci" (lower case) would have its live test services deleted. CI keys have a fixed shape:
  `ciServiceKey(runId, ix) = 'ci' + first 8 hex of the uuid + 'j' + ix` (runId is `z.uuid()`), so
  `/^ci[0-9a-f]{8}j\d+$/` matches exactly what the CI executor creates.
- **The port bridge is missed.** The bridge container (`box/port-bridge.ts:51`) has labels
  `{ 'guildwise.runner': instance, 'guildwise.role': 'port-bridge' }` and no `guildwise.project`, so the sweep skips
  it. The bridge then keeps the host port bound, and the network delete fails because a container is still attached. Its
  name is `${prefix}-bridge` with `prefix = gw-<instance[0..8]>-<ciKey>` (`test-services.ts:137`), so it can be matched by
  name: `/^\/gw-[0-9a-f]{8}-ci[0-9a-f]{8}j\d+-bridge$/` (Docker's `Names` entries start with `/`).
- `dockerApi` (`box/test-services.ts`) has no request timeout. If the daemon hangs, the sweep would hang with it.

### 2. Secret holds

- `ciJobSecrets` (`ci/secrets.ts:85`) calls `d.hold(...)` every time `approvals.get(release) !== d.sha256`. The runner
  wiring (`runner.ts:4260`) passes it to `Approvals.hold` with no `commandId` and no `requestKey`, so every run of a job
  whose secret is not yet released adds a new held item and a new Desk item. With automatic CI (GWP-62) that means one
  item per merge until someone approves. Approving one of them leaves the others pending (approving them again is
  harmless but noisy).
- Once approved, `CiSecretApprovals.get` returns the sha256 and no hold is raised. That part already works.
- **What `sha256` means.** `CiSecretRelease.sha256` / `d.sha256` is the **CI definition** hash (the approved CI checks
  file), not a hash of the secret value. The approval rule is "this secret, this job, exactly this CI checks version"
  (RUNNER.md:2516-2517, `secrets.ts:9-13`). The card's Requirements say "sha256 of the secret value", but the parent
  card and backlog #34.2 say `(project, path, job, secret, sha256)`, which is exactly the `CiSecretRelease` tuple.
  Keying on a hash of the value would (a) change the approval rules (a re-stored value would ask again), which the
  constraints forbid, (b) need a new field in the approvals file, and (c) put an unsalted hash of a possibly
  low-entropy secret into a held record that goes to the server. **Decision: the identity is the existing tuple with the
  definition sha256.** "A changed sha256 raises one new hold" then means a changed CI checks version.
- `Approvals.hold` already has two dedupe paths, and neither fits:
  - `commandId` matches any record and is published to the server as the item's `commandId`
    (`approvals.ts:870`). The server treats it as a `runner_commands` id (`workstation-holds.ts:98`, stored as
    `command_id`). A synthetic id would leak into that path.
  - `requestKey` is matched through `requestKeyOf(r)`, which only understands `shift.start` replays (`devops:<id>`). The
    same function feeds the published `requestId` (`approvals.ts:837, 866` via `.slice('devops:'.length)`), and the
    match branch rewrites the record and logs DevOps wording ("the same request, a new shift"). Extending it would change
    the DevOps paths.
- Held records are removed from the store as soon as they are approved, denied or expired (`Approvals.tick`,
  `approvals.ts:725-752`), so "a pending hold" means `state === 'held'` in `approvals.list()`. Records survive a runner
  restart (`<policy dir>/held/`), so a dedupe that reads the held list also survives a restart.
- `ciJobSecrets` makes no `await` between the approval check and `d.hold` (its first await is `valuesFor` after the
  loop), and `Approvals.hold` / `HeldStore.put` are synchronous. A check followed by a hold in the same turn cannot race
  with a second concurrent CI run.
- When the CI checks change while an older hold is pending, the older hold stays on the Desk for 24 h. Approving it later
  calls `CiSecretApprovals.approve(old)`, which **overwrites** the entry with the old sha256 and so withdraws the
  release of the current version. Withdrawing the older pending hold of the same slot when a newer version is held keeps
  the Desk to one item and removes that trap.

### 3. Redact set

- `redact.ts` keeps one process-wide `Set<string>` with no reference counting. `ciPostgresUp` (`postgres.ts:117-118`)
  registers a fresh random password per job and nothing unregisters it.
- Timing matters. In `runJob` (`run-jobs.ts:337-347`) the `finally` calls `services.down()` **before** `finish()`, and
  `finish()` runs `redactSecrets` over `result.summary` (the log text was masked when written). Unregistering inside
  `down()` would drop the password before the summary is masked. The summary can carry error text (for example
  `the test Postgres could not start: <docker error>`, and a Docker error can echo the create body, which holds
  `POSTGRES_PASSWORD`). The executor sends `jobs` without masking them again (`executor.ts:245-253`), so the result
  must be final before the password is dropped.
- Failure path: when `ciPostgresUp` throws after `registerSecret` (run fails, not ready in time), `runJob` never gets a
  `services` object, so it cannot release anything. The function has to clean up itself, and it must mask the error text
  before it drops the password.
- Secret values given by `ciJobSecrets` (`secrets.ts:122`) are the workstation's stored deploy secrets. `delivery/exec.ts:231`
  registers the same values for deploys and never unregisters them, and two CI jobs of one project can hold the same
  value at once. Unregistering them at job end would un-mask them for a concurrent deploy or job. They also do not grow
  the set: it is a `Set` of a bounded number of stored values, while the password is new on every job. **Decision:
  leave the `ciJobSecrets` registrations alone.** The brief's "if they are not in use elsewhere" condition is not met:
  they are in use elsewhere.

## Options compared

| Point | Option | Verdict |
| --- | --- | --- |
| Sweep | A. `await sweepCiServices(...)` inline in `Runner.start()` before `client.start()` | Correct ordering, but only testable through a whole `Runner`; a hanging daemon delays start-up |
| Sweep | **B. `CiExecutor.prepare()` runs an injected `sweep` once (memoised, time-capped); `queued()` awaits it before any run executes; `Runner.start()` kicks it off before `client.start()`** | Ordering holds even if a run arrives early; unit-testable in `ci-executor.test.ts`; start-up never blocks. **Chosen** |
| Hold identity | `commandId` | Leaks into the server's `runner_commands` link. Rejected |
| Hold identity | Extend `requestKeyOf` / `Approvals.hold` requestKey path | Changes DevOps request paths and the published `requestId`. Rejected |
| Hold identity | New stored field on `HeldRecord` | Schema change for persisted held files. Not needed |
| Hold identity | **Key derived from the replay body (`ci.secret` tuple); dedupe in `ciJobSecrets` via an injected `isHeld(key)`; runner implements it over `approvals.list()`** | No schema or approvals-file change; testable; survives restart. **Chosen** |
| Passwords | Unregister in `down()` | Drops the password before `finish()` masks the summary. Rejected |
| Passwords | **`CiJobServices.release()` called by `runJob` after the result is final (outer `finally`); `ciPostgresUp` cleans up itself on its own failure path** | All end paths covered (pass, fail, timeout, abort, error). **Chosen** |

## Design

### 1. Start-up sweep (`ci/postgres.ts`, `ci/executor.ts`, `runner.ts`)

`ci/postgres.ts`:

```ts
/** The project label of a CI job's services: exactly what ciServiceKey makes (runId is a uuid). */
export const CI_SERVICE_KEY = /^ci[0-9a-f]{8}j\d+$/;
const CI_BRIDGE_NAME = /^\/gw-[0-9a-f]{8}-ci[0-9a-f]{8}j\d+-bridge$/;

export async function sweepCiServices(api: Api, instance: string, label: string): Promise<number> {
  // containers: a CI service (project label is a CI key) or a CI job's port bridge (by its name)
  //   c.Labels?.['guildwise.project'] matches CI_SERVICE_KEY
  //   || (c.Labels?.['guildwise.role'] === 'port-bridge' && c.Names?.some((n) => CI_BRIDGE_NAME.test(n)))
  // networks: project label matches CI_SERVICE_KEY (unchanged otherwise)
}
```

Keep the containers-then-networks order and the per-item `.catch(() => undefined)`. Count bridges in `removed`. Also
make the sweep check the bridge name's instance part against `instance.slice(0, 8)` (the label filter already narrows
to this instance, so this is belt and braces).

`ci/executor.ts`, new deps and method:

```ts
export interface CiExecutorDeps {
  // ...
  /** At start: removes the CI services a crashed run left behind (resolves to how many containers went). */
  sweep?: () => Promise<number>;
  /** Cap on the sweep, so a hanging Docker daemon never holds CI runs back (default 30 s). */
  sweepTimeoutMs?: number;
}

private ready?: Promise<void>;

/** Runs the start-up sweep once; every run waits for it. A failure or a timeout is logged and runs go on. */
prepare(): Promise<void> {
  this.ready ??= (async () => {
    if (!this.deps.sweep) return;
    try {
      const n = await withTimeout(this.deps.sweep(), this.deps.sweepTimeoutMs ?? 30_000);
      if (n) this.log.info(`CI sweep: removed ${n} container(s) a stopped CI run left behind`);
    } catch (err) {
      this.log.warn(`CI sweep failed: ${errText(err)}`);
    }
  })();
  return this.ready;
}

private async queued<T>(fn: () => Promise<T>): Promise<T> {
  await this.prepare();          // first line: no run executes before the sweep settled
  // ... unchanged slot logic
}
```

(`withTimeout` is a small local `Promise.race` with a cleared, `unref`'d timer that rejects with "timed out after N s".)

`runner.ts` `createCiExecutor()`:

```ts
sweep: async () => {
  const policy = this.authority.policy();
  const socket = daemonSocket(policy, process.getuid?.() ?? null);
  if (!socket || !policy.ceiling.docker) return 0;   // Docker off here: nothing of ours can be left, and no access
  return sweepCiServices(dockerApi(socket), instance(), LABEL);   // LABEL = 'guildwise.runner'
},
```

`runner.ts` `start()`: right before `this.client.start()` (line ~1969) add `void this.ciExec.prepare();` with a short
comment ("CI services a crash left behind go before the first ci.run can arrive; every run waits for it"). No
`await`: the executor gate ensures the order, and start-up does not wait for Docker. Imports: `sweepCiServices`
from `./ci/postgres.ts`, `LABEL` from `./box/docker-proxy.ts`, `dockerApi` from `./box/test-services.ts` (check
what `runner.ts` already imports).

### 2. One hold per secret (`ci/secrets.ts`, `runner.ts`)

`ci/secrets.ts`:

```ts
/** The identity of a release request: project, CI file, job, secret and the CI checks version (never the value). */
export const ciSecretHoldKey = (r: CiSecretRelease): string =>
  `ci.secret:${createHash('sha256').update(`${keyOf(r)}\0${r.sha256}`).digest('hex').slice(0, 32)}`;

/** The identity of a held record, if it is a CI secret release (read from its replay body). */
export function ciSecretHoldKeyOf(r: { kind: string; replay?: { type: string; body: unknown } }): string | undefined {
  if (r.kind !== CI_SECRET_RELEASE_KIND || r.replay?.type !== 'ci.secret') return undefined;
  const b = r.replay.body as Partial<CiSecretRelease> | null;
  if (!b || [b.projectId, b.path, b.job, b.secret, b.sha256].some((v) => typeof v !== 'string')) return undefined;
  return ciSecretHoldKey(b as CiSecretRelease);
}

/** True when a release with this identity already waits for a yes. */
export const ciSecretHeldIn = (list: ReadonlyArray<{ state: string; kind: string; replay?: ... }>, key: string) =>
  list.some((r) => r.state === 'held' && ciSecretHoldKeyOf(r) === key);

export interface CiSecretHold { /* as now */ requestKey: string; }

export interface CiSecretsDeps {
  // ...
  /** A release with this identity already waits for a yes (do not raise another). */
  isHeld: (requestKey: string) => boolean;
}
```

In `ciJobSecrets`, in the not-approved branch:

```ts
const requestKey = ciSecretHoldKey(release);
if (!d.isHeld(requestKey)) d.hold({ ...same fields..., requestKey });
// the report and blocked lines are unchanged: the job still waits for the yes
```

Keep `isHeld` and `hold` in the same synchronous turn (no `await` between them). The approved path and the
approvals file (`ci-secret-approvals.json`, `keyOf` without the sha) are unchanged: no migration.

`runner.ts` `createCiExecutor()` `secretsFor` wiring:

```ts
isHeld: (key) => ciSecretHeldIn(this.approvals.list(), key),
hold: (h) => {
  // a newer CI checks version replaces the older held release of the same slot (approving the old one would
  // overwrite the newer release)
  const b = h.replay.body;
  this.approvals.withdraw(
    (r) => r.kind === CI_SECRET_RELEASE_KIND && r.replay.type === 'ci.secret' &&
      sameSlot(r.replay.body as CiSecretRelease, b) && (r.replay.body as CiSecretRelease).sha256 !== b.sha256,
    'replaced by a newer version of the CI checks',
  );
  this.approvals.hold({ decision: { ... as now ... }, replay: h.replay });   // no commandId, no requestKey
},
```

`sameSlot` compares `projectId, path, job, secret` (export a small helper next to `keyOf` in `secrets.ts`, for example
`ciSecretSlotOf(r) === ciSecretSlotOf(b)` built on `keyOf`). Do **not** pass `requestKey` to `Approvals.hold`: its
requestKey path is for DevOps requests only.

Behaviour (the card's cases):

| Case | Result |
| --- | --- |
| Run 1, not approved | one hold (key K) |
| Runs 2..10, same definition, K still pending | `isHeld(K)` true: no new hold, the job reports "waiting for your yes" |
| Approved (`approvals.get === sha256`) | value released, no hold (unchanged) |
| CI checks changed (sha256 S2) | one new hold K2; the pending K1 (if any) is withdrawn; later runs reuse K2 |
| Denied or expired after 24 h | the record is gone; the next run raises one new hold (unchanged rule) |

### 3. Unregister job passwords (`ci/run-jobs.ts`, `ci/postgres.ts`)

`ci/run-jobs.ts`:

```ts
export interface CiJobServices {
  env: Record<string, string>;
  forwards: CiServiceForward[];
  report: CiJobResult['services'];
  down(): Promise<void>;
  /** Drops the job's own secrets (its database password) from the redact set; called once the job result is final. */
  release?(): void;
}
```

`runJob`: hoist `let services: CiJobServices | null = null` to the top and wrap the body from just after the hoist to the
final `return finish();` in an outer `try { ... } finally { services?.release?.(); }`. In
`try { return finish(); } finally { release() }` the `finish()` (which masks the summary and the tail) runs first,
then `release()`. The existing inner `finally` (`down()`, tmp removal) stays as it is. This covers pass, fail,
timeout, abort, step errors and an exception thrown out of the loop. A throwing `release` must not replace the result:
wrap it in `try/catch` and ignore the error.

`ci/postgres.ts` `ciPostgresUp`:

- Success: return `release: () => unregisterSecret(password)` with the services.
- Own failure path (the existing `catch (err)` after `run`/readiness): mask first, then drop, then throw:

  ```ts
  } catch (err) {
    await teardown().catch(() => undefined);
    const masked = new Error(redactSecrets(err instanceof Error ? err.message : String(err)));
    unregisterSecret(password);
    throw masked;
  }
  ```

  Also move `registerSecret(password)` to right before the `recipe` is built (it already is; keep nothing that can throw
  between register and the `try`). `resolvePostgresImage` and `freePort` run before the password exists, so they need
  nothing.
- The no-Postgres early return (`{ env: {}, ..., down }`) needs no `release`.

`ci/secrets.ts` registrations of stored values: unchanged (see Findings 3).

`secrets/redact.ts`: the API stays as it is. For the acceptance criterion "the redact set size returns to its value",
add one read-only export, `export const registeredSecretCount = () => secrets.size;`. It is additive and changes no
behaviour. If the builder prefers no change there, assert with `redact(password) === password` after release instead.

### 4. Docs (`docs/RUNNER.md`, "CI runs")

- Replace "Containers left by a runner crash are not removed automatically yet." with: at start the runner removes
  the CI job containers, port bridges and networks that a stopped or crashed run left behind (only its own: labelled
  with this runner's instance and named after a CI job). CI runs wait until that sweep has finished, at most 30 s. A
  failure is logged and does not stop the runner.
- Secrets bullet: add that a release waits as **one** held `ci.secret_release` item per project, CI file, job, secret
  and CI checks version. Further runs while it waits do not ask again, and a newer CI checks version replaces the older
  waiting item.
- Add that the job's database password is masked in its logs while the job runs and is dropped from the mask list
  when the job ends (what was written stays masked).

## Acceptance criteria mapping (unit tests)

| AC | Test (file) |
| --- | --- |
| Sweep once at start, before the first run; error logged, start-up goes on | `ci-executor.test.ts`: `sweep` spy resolving after a delay. Two `run()` calls at once: `sweep` called once, and `checkLaunch`/`checkout` only after it resolved (record order in an array). A second test: `sweep` rejects, `log.warn` called with "CI sweep failed", the run still completes. Optional: `sweepTimeoutMs: 10` with a never-resolving sweep, the run still completes. `ci-postgres.test.ts`: `sweepCiServices` with a fake `api` removes `ci0b6c9c3ej1` containers, the CI bridge by name and the CI network; keeps a container with project label `cicd` / `ci-tools` and a non-CI bridge; the filter uses `guildwise.runner=<instance>` |
| Two runs, one hold; approved, no hold; changed value (CI checks version), exactly one new hold | `ci-secrets.test.ts`: in-memory store (`hold` pushes, `isHeld` = `held.some(h => h.requestKey === k)`). Run twice → 1 hold; `approvals.get` → SHA → 0 holds; sha256 → S2 → exactly one more, a third run with S2 → still 2. Plus `ciSecretHeldIn([{ state: 'held', kind, replay }], ciSecretHoldKey(release))` is true, false for `state: 'approved'`, and false for another sha256 (anchors the runner wiring) |
| Password registered during the job, unregistered after pass and fail/abort; set size back to before | `ci-postgres.test.ts`: after `ciPostgresUp`, `redact(pw) === '***'`; after `s.release()`, `redact(pw) === pw` and `registeredSecretCount()` equals the count before. Failure path (`run` throws, or not ready): after the rejection the count equals before, and the error text is masked. `ci-run-jobs.test.ts`: `services.up` stub that registers a value and returns a `release` spy; `release` called once for a passing job, a failing step (exit 1), an aborted job and a timed-out job; a launch error containing the value gives `result.summary` with `***` (shows `release` ran after `finish`) |
| Ten automatic CI runs on UAT, at most one hold | Manual UAT (follows from the dedupe; the held list survives restarts) |
| Existing runner CI tests pass | `ci-executor`, `ci-postgres`, `ci-run-jobs`, `ci-secrets`, `ci-sources`, `ci-write`, `policy-passkey` (it lists `ci.secret`), run per file |

## Risks

- **Brief corrections the builder must follow:** the sweep label is `LABEL` (`'guildwise.runner'`), not
  `'guildwise.project'`. The hold `sha256` is the CI definition hash, not the secret value. Do not unregister the
  `ciJobSecrets` values.
- Tightening the sweep filter means a leftover from a run id that is not a uuid would not be swept. That fails safe
  (it never deletes foreign resources).
- `withdraw` of an older pending release publishes the held list. The server closes that Desk item as withdrawn
  (existing behaviour for withdrawn holds).
- Textual overlap with GWP-74 in `run-jobs.ts` `runJob` (planner note): the outer `try/finally` wraps the function body,
  so a merge may need care, but there is no logic conflict.
- No change to what CI may access: same grants, same approval rule and file format, same container and network policy.
