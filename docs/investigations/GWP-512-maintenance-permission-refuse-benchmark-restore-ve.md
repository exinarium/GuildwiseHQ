# Maintenance permission: refuse the benchmark and restore verbs in a read-only DevOps scan, before the grant check

Part of GWP-482 (read-only shifts). Scope: `apps/runner` only. Base commit `ca800b065`.

## 1. The question

A "Scan with DevOps" shift is read-only (T3). Can it start the review benchmark or put back a tool folder through
the maintenance permission (GWP-426) when this computer holds a valid grant for the organization? If it can, how do we
close that at the one maintenance dispatch point, so the read-only check runs before the grant check?

## 2. Findings (code read on the base commit)

### 2.1 The dispatch order today

`ShiftSupervisor.handlerFor().rpc` in `apps/runner/src/shifts/supervisor.ts` (about lines 3999-4034):

1. **Maintenance grant branch (GWP-426 section 4.1, "grant first").** The runner answers the request itself when
   all of these hold: `isMaintenanceRpc(req.method)`, `kind === 'devops'`, `isDevops`, an `orgId` is set, and
   `this.deps.maintenance.allowed(orgId, method) === true`. It then returns `this.deps.maintenance.handle(...)`.
2. **T3 scan gate.** `isReadOnlyScan(s.msg) && !SCAN_RPC_ALLOWED.has(req.method)` returns
   `` `<method>` is not available in a read-only scan ``.
3. `maintenance.containers` / `maintenance.ci_rerun` / `maintenance.container_scope`, then the box allowlist and the
   rest.

`isReadOnlyScan` (`src/devops/requests.ts:83`) is `msg.kind === 'devops' && !!(msg.devops?.scan || msg.devops?.scanKind)`.
A scan shift is still `isDevops`, so with the grant on it passes step 1 and reaches `MaintenanceService.handle`:

- `maintenance.benchmark.start`: `BenchmarkService.start` fetches, makes a worktree, runs the dependency install and
  starts the harness with the main sign-in.
- `maintenance.restore`: `MaintenanceService.restore` swaps a guarded tool folder back to a recorded point.

**The gap is real.** Defence in depth already exists one layer out: the scan's shell guard (`AOM_SPECS` /
`scanAom` in `src/devops/guard.ts:2791`) does not allow `aom maintenance ...`. But T3's rule is that the supervisor
IPC must hold "whatever its shell managed to run" (for example a session that talks to the socket directly), and
here it does not.

### 2.2 The four maintenance verbs (`src/maintenance/rpc.ts`)

| RPC | `aom` command | Changes the machine | Today in a scan, grant on | Today in a scan, grant off |
|---|---|---|---|---|
| `maintenance.benchmark.start` | `aom maintenance benchmark` | yes (worktree, install, harness run) | **handled (gap)** | T3 refusal |
| `maintenance.restore` | `aom maintenance restore` | yes (swaps a tool folder) | **handled (gap)** | T3 refusal |
| `maintenance.benchmark.status` | `aom maintenance benchmark-status` | no (reads a job; `enforceGrant` may only *stop* a run) | handled | T3 refusal |
| `maintenance.restore.list` | `aom maintenance restore-points` | no | handled | T3 refusal |

Requirement 4 ("read-only maintenance verbs keep working in a scan") means **the status and list rows stay exactly
as today**. That is the trap the brief names: they are not in `SCAN_RPC_ALLOWED`, so moving the T3 gate above the grant
branch as it is would break them with the grant on.

### 2.3 The other `maintenance.*` verbs (planner's observation, confirmed)

`maintenance.containers`, `maintenance.ci_rerun`, `maintenance.container_scope` (answered just after the T3 gate) and
`maintenance.vault_file` (line ~4150) are not in `isMaintenanceRpc`. None of them is in `SCAN_RPC_ALLOWED`, so the T3
gate refuses them in a scan before they are reached. `recipe.save` (delivery with a maintenance scope) is refused the
same way. No change is needed for them on this card.

### 2.4 How maintenance refusals are logged today

There are two writers. Both append one `kind: 'maintenance', decision: 'refused'` entry to
`<data dir>/logs/devops-audit.jsonl` (mode 600) and send it to a server that stores maintenance entries:

- **`MaintenanceService` / `BenchmarkService`** (via `logMaintenance` in `src/maintenance/log.ts`) write
  `rule: <kind>`. These are the refusals *inside* a verb, after the grant was found on (`refuseRestore`,
  `BenchmarkService.refuse`).
- **`ShiftSupervisor.recordMaintenance`** (via `maintenanceActionEntry`, `src/policy/maintenance-log.ts`) writes
  `rule: maintenance:<kind>`. These are the refusals at the supervisor's dispatch level
  (`maintenanceContainersRpc`, `maintenanceCiRerunRpc`). They are already tested in
  `test/maintenance-verbs.test.ts` ("the refusal is logged").

## 3. Options

| | A. Refuse at the dispatch point, log with `recordMaintenance` (recommended) | B. Refuse at the dispatch point, log through a new `MaintenanceService.refuseInScan` | C. Move the T3 gate above the grant branch and add the read verbs to an allowlist |
|---|---|---|---|
| Where | `handlerFor().rpc`, first branch | same | same |
| Grant lookup reached | never | never | never |
| New surface | one helper in `rpc.ts`, one private supervisor method, one message helper | also a new optional `SupervisorDeps.maintenance.refuseInScan`, runner wiring and a fallback when it is absent | changes T3 for every verb |
| Works with `deps.maintenance` absent (older wiring, test doubles) | yes | needs a fallback | yes |
| Log shape | same as the other dispatch-level refusals (`maintenance:<kind>`) | same as the in-verb refusals (`<kind>`) | no maintenance log entry (T3 does not log) |
| Risk | lowest | more wiring for the same result | widens T3 and does not meet AC 4 (log) |

C fails the logging criterion. It also mixes the maintenance read verbs into `SCAN_RPC_ALLOWED`, which
`scan-ipc.test.ts` pins to exactly the guard-allowed set. B works, but it adds an interface member and runner wiring
only to choose the other `rule` prefix. **A** keeps the change inside the one dispatch point the constraint names, and
it logs the same way as the other refusals made at that point.

Deviation from the card brief, on purpose: the brief suggested logging through the `MaintenanceService` log. The
refusal is made by the supervisor, before any maintenance service is involved, so it uses the supervisor's own
maintenance logger. Both write the same file and the same server entry kind, with `decision: 'refused'`.

## 4. Design (option A)

### 4.1 `apps/runner/src/maintenance/rpc.ts`: which verbs only read

Fail closed. List the read verbs; every other maintenance verb counts as a change, so a future verb added to
`KIND_OF` is refused in a scan until someone lists it as read-only on purpose.

```ts
/** The maintenance verbs that only read (a run's state, the restore points): a read-only scan keeps them as today. */
export const MAINTENANCE_READ_RPC: ReadonlySet<string> = new Set([
  MAINTENANCE_RPC.benchmarkStatus,
  MAINTENANCE_RPC.restoreList,
]);

/** A maintenance verb that changes the machine: every one not listed as read-only (a read-only scan never reaches it). */
export const isMaintenanceChangeRpc = (method: string): boolean =>
  isMaintenanceRpc(method) && !MAINTENANCE_READ_RPC.has(method);
```

### 4.2 `apps/runner/src/devops/requests.ts`: one wording for scan refusals

Next to `SCAN_RPC_ALLOWED`:

```ts
/** T3: the answer to a verb a read-only scan may not call. */
export const scanRpcRefusal = (method: string): string => `\`${method}\` is not available in a read-only scan`;
```

Use it in the existing T3 gate as well. The text stays byte-identical, so `scan-ipc.test.ts` keeps matching
`/not available in a read-only scan/`. The message names the verb (the RPC the `aom` command sends) and says it is not
available in a read-only scan (AC 4).

### 4.3 `apps/runner/src/shifts/supervisor.ts`: the new first branch

In `handlerFor().rpc`, **above** the maintenance grant branch:

```ts
rpc: async (req: IpcRpcRequest) => {
  // a read-only scan never changes the machine under the maintenance permission: its change verbs (benchmark start,
  // tool folder restore) are refused here, before the grant is looked up, so no grant can open them. The read verbs
  // (status, restore points) take the path below as today.
  if (isReadOnlyScan(s.msg) && isMaintenanceChangeRpc(req.method))
    return this.refuseMaintenanceInScan(s, req.method);
  // the maintenance permission: ... (unchanged)
  if (isMaintenanceRpc(req.method) && ... this.deps.maintenance?.allowed(...) === true) ...
  // T3 (unchanged behaviour, now through scanRpcRefusal)
  if (isReadOnlyScan(s.msg) && !SCAN_RPC_ALLOWED.has(req.method))
    return { ok: false, error: scanRpcRefusal(req.method) } as IpcRpcResponse;
```

Put a private method next to `maintenanceContainersRpc` / `maintenanceCiRerunRpc`:

```ts
/**
 * A maintenance verb that changes the machine, asked by a read-only scan: refused and logged like the other refusals at
 * this dispatch point. The permission is never read (neither `maintenance.allowed` nor `maintenanceAllowed/Refusal`).
 */
private refuseMaintenanceInScan(s: ActiveShift, method: string): IpcRpcResponse {
  const kind = KIND_OF[method];
  if (kind && s.msg.orgId)
    this.recordMaintenance({
      orgId: s.msg.orgId,
      kind,
      sessionRef: s.msg.shiftId,
      decision: 'refused',
      command: `${method} refused: not available in a read-only scan (the maintenance permission was not checked)`,
    });
  return { ok: false, error: scanRpcRefusal(method) } as IpcRpcResponse;
}
```

Notes for the builder:

- Import `KIND_OF` and `isMaintenanceChangeRpc` from `../maintenance/rpc.ts`, and `scanRpcRefusal` from
  `../devops/requests.ts`. Both modules are already imported.
- Do **not** require `isDevops` or `deps.maintenance` in the new branch: any read-only scan is refused for these
  verbs (fail closed). `isReadOnlyScan` already implies `kind === 'devops'`.
- The log text is built from the method only, never from `params` (no agent free text in the log, as GWP-426 4.1
  asks). `recordMaintenance` redacts and caps it anyway.
- `orgId` missing: refuse and do not log. `maintenanceActionEntry` would throw on `undefined.toLowerCase()`, and an
  entry without an org is not valid.
- Box mode: the new branch is before the box checks, so a scan in the box gets the scan refusal for these two verbs
  instead of `boxRefusal`. That is intended: the scan reason is the stronger one, and nothing is opened.
- Do not touch `src/policy/grants.ts`, `src/policy/authority.ts`, `MaintenanceService`, `BenchmarkService`,
  `runner.ts` wiring, `SCAN_RPC_ALLOWED` or the server.

### 4.4 Behaviour table after the change

| Shift | Verb | Grant | Result | Grant looked up | Log |
|---|---|---|---|---|---|
| scan | benchmark start / restore | on | scan refusal | **no** | 1 refused entry |
| scan | benchmark start / restore | off | scan refusal | **no** | 1 refused entry (new; today: T3 text, no log) |
| scan | benchmark status / restore list | on | handled (as today) | yes | as today |
| scan | benchmark status / restore list | off | T3 refusal (as today) | yes | none (as today) |
| DevOps request (no scan) | any of the four | on | handled (as today) | yes | as today |
| DevOps request (no scan) | any of the four | off | box: `boxRefusal`; outside: forwarded to server (as today) | yes | none (as today) |

### 4.5 Coordination with the group

GWP-511 edits `supervisor.ts` around shift start and `sameClone`, and GWP-513 edits `src/sandbox/scratch-git.ts`.
Neither touches `handlerFor().rpc`, so there is no code dependency. If GWP-511 merges first, expect only a trivial
textual merge in `supervisor.ts`.

## 5. Files to change

| File | Change |
|---|---|
| `apps/runner/src/maintenance/rpc.ts` | `MAINTENANCE_READ_RPC`, `isMaintenanceChangeRpc` |
| `apps/runner/src/devops/requests.ts` | `scanRpcRefusal(method)` |
| `apps/runner/src/shifts/supervisor.ts` | new first branch in `handlerFor().rpc`; `refuseMaintenanceInScan`; T3 gate uses `scanRpcRefusal` |
| `apps/runner/test/maintenance-dispatch.test.ts` | scan cases (below) |
| `apps/runner/test/maintenance-verbs.test.ts` | logging and no-grant-read cases for `refuseMaintenanceInScan` |

Estimated diff: about 40 lines of product code and 120 lines of tests. Not a large card.

## 6. Tests

### `test/maintenance-dispatch.test.ts` (real `ShiftSupervisor`, `handlerFor`)

Extend `setup` and `handler`:

- `handler({ scan: true })` sets `msg.devops.scan = true`. Also try `scanKind: 'run_scan'`: both forms count as a
  scan.
- Wrap `maintenance.allowed` so it records each call in `allowedCalls`.
- Add a `local()` reader for `join(paths.logs, 'devops-audit.jsonl')`, the same shape as in `maintenance-verbs.test.ts`.

Cases:

1. **Scan, grant on, change verbs refused before the grant.** For `benchmarkStart` and `restore`, in modes `box`,
   `outside` and unset: answer `{ ok: false, error: scanRpcRefusal(m) }`. Then check that `handled`, `forwarded` and
   `allowedCalls` are all `[]`, and that `local()` has one entry per call with `decision: 'refused'`,
   `rule: 'maintenance:<KIND_OF[m]>'`, `orgId: ORG`, and a `command` that contains `m` and `read-only scan`.
2. **Scan with a real `MaintenanceService` (no job, nothing restored).** Wire `maintenance.allowed` / `handle` to a
   real `new MaintenanceService({...})`. Give it spy deps: `allowed` always returns `true` and records calls;
   `benchmark: { start: spy, status: spy }`; `points: { find: spy, restore: spy, list: () => [] }`; `busy: () => null`;
   `withNoWriter: (fn) => fn()`; `log: spy`. Call start and restore in a scan, then assert that `benchmark.start`,
   `points.find`, `points.restore` and the service's `allowed` were never called, and that the service `log` stayed
   empty (the refusal is the supervisor's line). This covers "no benchmark job" and "nothing on disk changes" with a
   valid grant.
3. **Scan, read verbs keep working.** Grant on: `benchmarkStatus` and `restoreList` give `{ ok: true, result: {
   handled: m } }`, and they are in `handled`. Grant off: the T3 refusal, exactly as today.
4. **Scan, grant off, change verbs.** The answer is the scan refusal, `allowedCalls` is `[]`, and one log entry is
   written.
5. **Regression, no scan.** The existing cases stay unchanged and must keep passing: grant on gets `handled`, grant
   off gets `boxRefusal` / forwarded. Add one assertion that a non-scan shift writes no `devops-audit.jsonl` line
   through the dispatcher.

### `test/maintenance-verbs.test.ts` (prototype harness)

6. `refuseMaintenanceInScan` with `serverTakes: true` writes one local `refused` entry and sends one `devops.audit`
   entry with the same `rule`. With `serverTakes: false` it writes the local line only. Set
   `deps.maintenanceAllowed` and `deps.maintenanceRefusal` to functions that throw, which proves no grant read.
7. No `orgId`: it refuses, writes no log line and does not throw.

Run: `pnpm --filter @aom/runner exec vitest run test/maintenance-dispatch.test.ts test/maintenance-verbs.test.ts`.
Both passed on the base commit (14 tests). `test/scan-ipc.test.ts` starts a harness runner; leave it to the testers,
but it must still match `/not available in a read-only scan/`.

## 7. Acceptance criteria to design and tests

| Acceptance criterion | Design | Test |
|---|---|---|
| Scan: benchmark start refused, no job, even with a valid grant | 4.3 first branch | 1, 2 |
| Scan: restore refused, nothing on disk changes, even with a valid grant | 4.3 first branch | 1, 2 |
| Grant check not reached (no grant lookup, prompt or log) | branch before the grant branch; `refuseMaintenanceInScan` reads no permission | 1 (`allowedCalls` empty), 2 (service `allowed` not called), 6 (throwing grant deps) |
| Message names the verb and says not allowed in a read-only scan; logged like other maintenance refusals | `scanRpcRefusal`; `recordMaintenance` refused entry | 1, 4, 6 |
| Non-scan: benchmark and restore as before (allowed with grant, refused without) | grant branch unchanged | 5 (existing cases) |
| Automated tests cover each case | section 6 | 1-7 |
| Requirement 4: read verbs keep working in a scan | `MAINTENANCE_READ_RPC` excluded from the new branch | 3 |

## 8. Risks

- **A future change verb added to `KIND_OF`** is refused in a scan by default (fail closed). A future read verb must
  be added to `MAINTENANCE_READ_RPC`.
- **Log entries for scan attempts with the grant off are new.** Today such an attempt gets the T3 refusal with no log.
  The criterion asks for the attempt to be logged, and a scan trying to change the machine is worth an entry. Volume
  is bounded by the scan's own calls.
- **Two `rule` shapes** (`<kind>` and `maintenance:<kind>`) already exist in the DevOps log. This card does not unify
  them (the constraints forbid server-side changes); suggest it as a follow-up if the Desk filters by rule.

## 9. Recommendation

Build option A: one fail-closed check at the top of `handlerFor().rpc`, the supervisor's existing maintenance logger,
a shared scan-refusal text, and the tests in section 6. No grant, storage, runner-wiring or server change.
