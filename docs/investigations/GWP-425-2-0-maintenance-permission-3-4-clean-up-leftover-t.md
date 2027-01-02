# GWP-425: maintenance permission (3/4): clean up leftover test containers and re-run CI under the grant

Status: design, revised after GWP-423 landed. First read: `development` at 346203f9b. Assumptions checked against
`development` at 691fa191c (GWP-423 merged); see section 8 for what held and what changed.

## 1. The question

With the per-computer maintenance permission ("the grant", GWP-423) on for an organization, a DevOps shift on that
computer should be able to:

1. remove leftover test containers of that organization on that computer, including the ones the routine hygiene keeps
   today because their request still looks active, as long as no shift here uses them; and
2. re-run the CI checks of a card or branch of that organization through the existing CI path,

without an owner session, with each action checked against the grant first, logged in the DevOps command log, and
everything exactly as today when the grant is off.

## 2. Design conflict on container removal (decided)

The card says "where the design and this card differ, the design wins; if the design is silent, ask".
GW2-07 says three things about this:

| Where | Text |
| --- | --- |
| Section 5, "Deleting projects or data" | `leftover_containers` and `devops_card_worktree` stay the owner's (open question 6 for leftover test containers) |
| Section 3 (line 96) | `leftover_containers` stays a prompt at every level because it is a "deletion" item |
| Section 12, follow-up 5 (this feature) | the maintenance permission "is bounded by the computer's ceiling and never covers deletion, secrets or live systems" |
| Open question 6 | leftover test containers: a) stay the owner's at every level; b) Ada at Hands-off. **Recommend b** for leftover test containers only: "they hold no owner data" |

And the parent card (GWP-400, the owner's own scope for 2.0) lists "clean up leftover test containers" as one of the
five things the grant must allow, and its acceptance names "the container cleanup of 2026-12-18/19".

This was asked on the card and **decided: build the cleanup with the limits of 5.1** (section 9, with two conditions).
Part B (CI re-run) had no conflict. GWP-423 has since landed with the plain words "clean up leftover test containers"
and "It never removes your data" (`MAINTENANCE_WORDS` in `apps/runner/src/policy/maintenance.ts`), which match
condition 1 of section 9.

Facts that bear on the decision (from the code):

- Removing containers is already routine and needs nobody today: `scanContainers` removes containers of finished
  requests (`done/failed/cancelled`), expired keeps, and (GWP-277) containers of stopped/failed test environments. What
  is new is only the set the routine keeps: containers of requests that still look open on the server or are held for
  approval here.
- Containers with no Guildwise label are never removed by hygiene today and would stay so (they may be the owner's own
  software).
- `removeOne` deletes a container with its anonymous volumes only (`v=true`); named volumes and images are never
  removed. That stays.
- The Desk item `leftover_containers` (level `deletion`, `packages/shared/src/desk/levels.ts`) is an alert with no
  options: the owner runs `docker rm -f` by hand. It is not resolved by Ada under this card either way; under the grant
  the containers simply stop being found.

## 3. Findings: the code today

### 3.1 Container hygiene (runner)

- `apps/runner/src/devops/containers.ts` `scanContainers(api, o)` (line 322) lists every container, first sweeps
  run-environment containers (`sweepRunEnvContainers`, GWP-277), then for each container of this runner
  (`guildwise.runner=<instance>`) with a request label:
  - request in `o.activeRequestIds` → skipped silently;
  - valid keep not expired → skipped; expired keep → removed;
  - server status `done|failed|cancelled` → removed; any other status (open, working, needs info, unknown) → skipped
    silently, **not even listed**.
  - Containers of this runner with `guildwise.project` / `guildwise.role` labels are skipped (agent boxes, project
    services). Others older than 3 days are listed as `unlabelled` findings only.
- `ShiftSupervisor.activeRequestIds()` (supervisor.ts:1095) = requests held for approval here
  (`deps.heldRequestIds`) ∪ requests of every active shift here. This is the "request still looks active" set.
- `ShiftSupervisor.hygieneContainers(shiftId)` (supervisor.ts:4447) calls `scanContainers` from the fixed hygiene
  routine `runHygieneShift` (supervisor.ts:4372), a DevOps shift with no AI session; its result goes into the
  `devops_done` report (`data.hygiene.containers`) and the server turns findings into the `leftover_containers` Desk
  item (`apps/server/src/commands/hygiene.ts`) and removals of test-environment containers into card lines
  (`removedTestEnvContainerEvents`).
- Organization: containers carry no organization label. The organization is known only on the server, through the
  request (`devops_requests.org_id`) or the run environment (`run_environments` → card/project → org). The
  `hygiene.request_states` and `hygiene.run_envs` RPCs filter by workstation only (handlers.ts:2128, 2146): a computer
  can serve several organizations, and routine hygiene is workstation-wide.
- The hygiene request is created without an `orgId` (`requestHygiene` in `commands/hygiene.ts`), so it is worked by
  the workstation's oldest DevOps engineer and the hygiene shift's `msg.orgId` is that engineer's organization. The
  sweep in the routine therefore covers that one organization per run (see 5.1).

### 3.2 DevOps command log (as landed by GWP-423)

- Runner: `recordDevopsAudit` (`apps/runner/src/devops/audit.ts`) appends hook entries to
  `<data>/logs/devops-audit.jsonl` and sends `devops.audit`. It **drops** every entry with `kind: 'maintenance'` or an
  `orgId` (a session could otherwise forge them). So maintenance entries can only come from the runner itself.
- Runner: the switch on/off lines are written to the policy folder's `window/audit.log` and forwarded by
  `pendingMaintenanceLog` / `Runner.reportMaintenanceLog` (runner.ts:5667) as `devops.audit` entries
  `{ kind: 'maintenance', orgId, sessionRef: 'maintenance', rule: 'maintenance.on|off' }`, only to a server that
  announces `MAINTENANCE_FEATURE` (`maintenance:1`) and only for organizations that pairing offers.
- **There is no runner writer for maintenance *action* entries** (GWP-424, the first action card, has not landed). This
  card adds it (5.3).
- Shared: `DevopsAuditEntrySchema.kind` includes `'maintenance'`, `orgId` is required for it
  (`packages/shared/src/protocol/runner.ts:2386`).
- Server: `applyDevopsAudit` (`commands/runner-telemetry.ts:93`) stores `devops_audit.org_id` for a maintenance entry
  only when the workstation serves that org; `orgDevopsAudit` shows `kind = 'maintenance' AND org_id = $1` rows;
  `workstationDevopsAudit` shows every row of the workstation. So any server-side row with `kind = 'maintenance'` and
  `org_id` set appears in both views.
- Server: `workstations.safety_state->'maintenance'->'<orgId>'` holds the computer's last reported value
  (`orgMaintenance`, runner-telemetry.ts:337).

### 3.3 CI

- Server is the only place a CI run starts: `requestCiRun` (`apps/server/src/delivery/ci-runs.ts`) picks the
  project's CI computer (`ciRunWorkstation`), enqueues `ci.run`, appends `CiRunRequested`; the runner's `CiExecutor`
  runs it and answers; `applyCiRunResult` → `finishRun` → `onCiRunFinished` → `reconcileCiHolds` (release or update a
  deploy held in `waiting_ci`) and `settleManualChecks` (comment on the CI fix cards of the streak).
- A passed/failed result for the same key is reused unless `force`; `ciRequestsFor` never asks again for a `failed`
  result ("the Owner runs it again by hand", ci-gate.ts). That is the owner session this card removes.
- Two owner actions exist today:
  - `runCiNow` (ci-checks.ts:667): one repository on a commit or on the head of its working branch; project owner, org
    Owner or Admin (`canEditCi`).
  - `runEnvCiNow` (ci-manual.ts:73): every covered repository of an environment's next deploy, `force: true`, records a
    `CiManualCheckRequested` that settles into the fix-card comments; project owner or manager (`canRunCiManually`).
    `CiManualCheckRequested.by` is a required user id.

## 4. Options compared

### Part A, who triggers the cleanup

| Option | For | Against |
| --- | --- | --- |
| A1. Only the fixed hygiene routine (`runHygieneShift`) does the extra sweep when the grant is on | No AI decides what to delete; already a DevOps shift; already reports to the Desk; E2E can trigger it with "Run hygiene now" | A DevOps request shift that meets leftovers must wait for the next hygiene run |
| A2. Only a verb for DevOps agents (`aom maintenance containers`) | Fixes the case where an agent is blocked mid-request | An agent chooses when to delete; more surface |
| A3. Both, one runner function | Covers both | Slightly more code |

**Pick A3**: one function `maintenanceContainerSweep()` in `containers.ts`; the hygiene routine calls it after the
routine scan, and a DevOps request shift can call it through one `aom` verb. The agent cannot name containers: the
verb has no arguments beyond `--dry-run`; the runner decides what is a leftover, so the agent gains no new power over
what is removed. A3 also covers a second organization on a shared computer: its own DevOps shift can run the verb.

### Part B, CI target and who the run is "by"

| Option | For | Against |
| --- | --- | --- |
| B1. Reuse `runEnvCiNow` / `runCiNow` cores, `by` = the computer owner's user id, with the same role check as for that user by hand | Same path, same result handling, same fix-card comments; the grant can never do more than the computer's owner could do | Comments say "requested by <owner>" unless marked |
| B2. `by: null` (system) | Clear it was not a person | `CiManualCheckRequested.by` is a required id: an event schema change and a projection change |
| B3. Run CI only on this computer | Strict reading of "this computer" | Changes the CI path (the server picks the CI computer); the card forbids bypassing it |

**Pick B1**, with the run marked as maintenance in the DevOps log. B3 is rejected: the request is made from this
computer; where the CI runs is the project's normal CI computer, exactly as when the owner presses "Run CI now".

## 5. Design

The kind ids are GWP-423's: **`test.container.cleanup`** and **`ci.rerun`** (`MAINTENANCE_KINDS` in
`apps/runner/src/policy/maintenance.ts`). Use the constants' string values exactly; do not add new kinds.

### 5.0 How the supervisor reaches the grant check (new deps)

`ShiftSupervisor` has no policy store; the runner owns `this.authority` (a `LocalAuthority`, whose `FileAuthority`
implements `maintenanceAllowed(orgId, kind)` by calling `maintenanceAllowed(this.store, orgId, kind)`, re-reading the
policy each call). Add to `SupervisorDeps` (supervisor.ts:496), wired in `runner.ts` next to the other deps
(around runner.ts:1360):

```ts
/** The maintenance permission check (re-reads the policy on every call). Absent: never allowed. */
maintenanceAllowed?: (orgId: string, kind: string) => boolean;
/** Why it is refused (null: allowed), for the refusal line. Absent: treated as refused. */
maintenanceRefusal?: (orgId: string, kind: string) => string | null;
/** Whether this pairing's server stores maintenance log entries (MAINTENANCE_FEATURE). */
serverTakesMaintenance?: () => boolean;
```

Runner wiring: `maintenanceAllowed: (o, k) => this.authority.maintenanceAllowed?.(o, k) === true`;
`maintenanceRefusal` via `maintenanceRefusal(store, o, k)` from `policy/maintenance.ts` on the same store the authority
uses (or add `maintenanceRefusal?` to `LocalAuthority` beside `maintenanceAllowed?`; either is fine, test doubles leave
both absent = refused); `serverTakesMaintenance: () => serverTakesMaintenance(this.serverFeatures)`. Callers always
use `this.deps.maintenanceAllowed?.(org, kind) === true`.

### 5.1 Part A: test-container cleanup under the grant

Decided on the card: build it (section 9). Any user-facing text says "leftover test containers" and nothing wider.

New function in `apps/runner/src/devops/containers.ts`:

```ts
export const MAINTENANCE_LEFTOVER_MIN_AGE_MS = 6 * 60 * 60 * 1000;
export interface MaintenanceSweepOpts extends TeardownOpts {
  orgId: string;
  /** Requests worked by a shift that is running here right now (NOT the held-for-approval ones). */
  inUseRequestIds: ReadonlySet<string>;
  /** Shift ids running here right now (a container with guildwise.devops.shift = one of them is in use). */
  runningShiftIds: ReadonlySet<string>;
  runOwnedPorts: ReadonlySet<number>;
  runEnvs?: Pick<HygieneRunEnvs, 'envOf' | 'liveEnvIds'>;
  /** Server: which request ids / env ids belong to orgId on this workstation. Throws: nothing is removed. */
  scope: (requestIds: string[], envIds: string[]) => Promise<{ requests: string[]; envs: string[] }>;
  /** Grant check, called again right before EACH removal (switch-off takes effect at once). */
  allowed: () => boolean;
  dryRun?: boolean;
}
export async function maintenanceContainerSweep(api: DockerCall, o: MaintenanceSweepOpts):
  Promise<{ removed: MaintenanceRemoval[]; kept: Array<{ name: string; why: string }>; refused?: string }>;
// MaintenanceRemoval = { id, name, image, ageDays, requestId?, envId?, cardRef?, ok, error? }
```

A container is removed only when **all** hold (each rule a unit test):

1. `guildwise.runner` = this runner's instance (a Guildwise test container made on this computer). No runner label,
   or another instance → never touched (AC2: not created by Guildwise).
2. It is a test container: it has a request label (`guildwise.devops.request`, containers DevOps started through the
   gatekeeper) or `runEnvs.envOf(c)` names a run environment. Containers with `guildwise.project` or `guildwise.role`
   (agent boxes, project services) → never.
3. The server confirms its request or environment belongs to `orgId` on this workstation (`scope`). Unknown, other
   organization, or the server cannot be asked → never (AC2: other organization).
4. Not in use: its request is not in `inUseRequestIds`, its `guildwise.devops.shift` label is not a running shift, its
   environment is not in `liveEnvIds()` (read again before each removal), and none of its host ports is in
   `runOwnedPorts` (AC2: running shift).
5. No valid keep (`keepOf(c)` with `until > now`): an approved keep is respected. (Expired keeps are already routine.)
6. Older than `MAINTENANCE_LEFTOVER_MIN_AGE_MS` (6 hours), so a request between two shifts is not stripped of the test
   database it just made.
7. `o.allowed()` is true right before this removal; if it turns false the sweep stops and reports
   `refused: 'maintenance permission switched off'`.

Removal is the existing `removeOne` (stop, `DELETE ?force=true&v=true`: anonymous volumes only). Named volumes and
images are never removed. Networks: `removeNetworks(requestId)` only when every container of that request was removed
(same rule as `teardownRequest`).

The routine part is not changed: `scanContainers` keeps its exact behaviour and output when the grant is off (AC4).

Server RPC (new, `apps/server/src/runner-gateway/handlers.ts`, next to `hygiene.request_states`):
`maintenance.container_scope` `{ requestIds, envIds }` → `{ requests, envs }`, only for `shift.kind === 'devops'`,
filtered by `workstation_id = conn.workstationId AND org_id = shift.org_id` (envs: `run_environments` joined to
`cards`/`projects` for the org). Pure query, in `apps/server/src/commands/hygiene.ts` beside `runEnvStates`.

Supervisor (`apps/runner/src/shifts/supervisor.ts`):

- New `inUseRequestIds()`: only `this.active` shifts' `msg.devops.requestId` (NOT `heldRequestIds`), and
  `runningShiftIds()`. Keep `activeRequestIds()` unchanged for the routine.
- `runHygieneShift`: after `hygieneContainers(...)`, if `msg.orgId` and
  `this.deps.maintenanceAllowed?.(msg.orgId, 'test.container.cleanup') === true` → run the sweep with
  `allowed: () => this.deps.maintenanceAllowed?.(msg.orgId, 'test.container.cleanup') === true`; add its removals to
  the report as `data.hygiene.containers.maintenance = { removed, refused? }` and one summary line
  `Maintenance permission: removed N leftover test containers.` Grant off → no call, no field, no line (AC4). The
  hygiene shift's org is the one of the DevOps engineer working it (3.1); other organizations on the same computer use
  the verb below from their own DevOps shift.
- New IPC verb for a DevOps request shift: `maintenance.containers` (`aom maintenance containers [--dry-run]`),
  allowed only when `a.msg.kind === 'devops' && a.msg.agent.isDevops`; runs the same function with the shift's org;
  its own request is in use and so never touched. With the grant off it answers one plain line and removes nothing:
  `The maintenance permission is off on this computer, so DevOps cannot remove leftover test containers. The owner can switch it on in Settings.`
  (The verb is new, so no existing message changes. Words in line with GWP-423's `MAINTENANCE_WORDS`.)

Logging (AC5): each removal → one entry through the new writer (5.3):
`rule: 'maintenance:test.container.cleanup'`, `decision: 'allowed'`, `sessionRef` = shift id, `orgId`,
`command`: `removed leftover test container <name> (<image>, <N> days old)` or
`could not remove leftover test container <name>: <error>`. A refusal (grant off when the verb is called) → one entry
with `decision: 'refused'`. No secret can appear: only name, image, age, and the status line of a Docker API error.

### 5.2 Part B: CI re-run under the grant

Runner:

- New IPC verb `maintenance.ci_rerun` (`aom maintenance ci-rerun (--card <REF> | --env <env> [--project <KEY>] |
  --repo <name> [--project <KEY>] [--commit <sha> | --branch <name>])`), DevOps shifts only.
- First `this.deps.maintenanceAllowed?.(msg.orgId, 'ci.rerun') === true`. Off → refused, nothing sent to the server,
  one `refused` log entry (AC4).
- On → RPC `maintenance.ci_rerun` to the server with the target; the answer (started / joined / reused / refused, per
  repository) is printed and logged: `rule: 'maintenance:ci.rerun'`,
  `command: 'CI re-run <PROJECT>/<repo> at <short sha> (card <REF>, branch <b>): started run <id>'`.
- The runner does not wait for the result; the server appends the final result to the log (below).

Server (`apps/server/src/delivery/ci-maintenance.ts`, new, small):

```ts
export async function maintenanceCiRerun(ctx, conn, shift, params): Promise<[ok, result?, error?]>
```

1. `shift.kind === 'devops'`, `shift.org_id` set; the workstation serves the org (`workstation_org_serving ... AND
   serving`); and `workstations.safety_state->'maintenance'->>'<org>'` is `true` (GWP-423 stores it). Any false →
   refused (defence in depth; the runner check is the one that decides). A value that was never reported (older
   runner) → refused too: a runner that has this verb also reports the state.
2. Resolve the project and target in `shift.org_id` only (a card, project key or repository of another organization →
   `not found`):
   - `--card <REF>`: the card's project. If the card is a CI fix card (`ci_fix_cards`), the target is its streak's
     environment (env path). Otherwise, if a deploy of that project waits for CI for this card, that environment.
     Otherwise refused: `<REF> has no CI checks waiting. Name the environment (--env) or the repository (--repo).`
     (Builder: confirm how a held deploy names its card, e.g. `deploy_runs.origin`; if it does not, only the fix-card
     path applies.)
   - `--env`: env path. `--repo`: repo path (commit, or branch head via the existing commit probe as `runCiNow` does).
3. Who: `by` = the workstation owner's user id (`workstations.user_id`). Refuse unless that user could do it by hand:
   env path `canRunCiManually(project role, org role)`, repo path `canEditCi`.
4. Reuse, by extracting the bodies (no behaviour change for the web routes):
   - `runEnvCiNow(ctx, user, projectId, env)` → `ciActorOrThrow` stays in the route function; the rest becomes
     `startEnvCiCheck(ctx, project, env, byUserId, opts?)` and both call it.
   - `runCiNow(ctx, user, ...)` → `editorOrThrow` stays; the rest becomes `startRepoCiRun(ctx, project, repoId, req,
     byUserId, opts?)`.
   Always `force: true`; `trigger: 'manual'`. Nothing marks a check as passed: the result comes only from
   `applyCiRunResult` (AC3, constraint).
5. Log: insert a `devops_audit` row for the request directly on the server (`workstation_id` = the shift's
   workstation, `kind = 'maintenance'`, `org_id` = shift org, `session_ref` = shift id, `decision`, `rule =
   'maintenance:ci.rerun'`); it then shows in `orgDevopsAudit` and `workstationDevopsAudit` with no change to them.
   When the run finishes, one more row with the outcome, written in `onCiRunFinished` only for runs requested under
   maintenance: `ci_runs.requested_via text` (migration `ALTER TABLE ci_runs ADD COLUMN requested_via text`) set to
   `'maintenance:<workstationId>:<shiftId>:<orgId>'` through the optional `opts` of the two cores, NULL otherwise. The
   finish row: `CI re-run <PROJECT>/<repo> at <short sha>: passed|failed|error (<n> jobs)`. No log text, no job
   output and no secret goes into the row. A small helper `insertMaintenanceAudit(tx, {workstationId, orgId,
   sessionRef, decision, rule, command})` in `runner-telemetry.ts` beside `applyDevopsAudit` is used by both rows.
   The runner does not also send the request line (the server row is the one record; the runner writes its local
   `devops-audit.jsonl` line only).

Gateway: route `maintenance.ci_rerun` and `maintenance.container_scope` next to `hygiene.request_states`
(handlers.ts:2128), DevOps shifts only.

### 5.3 The maintenance action log writer (new on the runner; GWP-424 and GWP-426 reuse it)

GWP-423 landed only the switch forwarder. Add, in `apps/runner/src/policy/maintenance-log.ts`:

```ts
/** One action done (or refused) under the maintenance permission: the local log line and the server entry. */
export function maintenanceActionEntry(a: {
  orgId: string; kind: MaintenanceKind; sessionRef: string; decision: 'allowed' | 'refused'; command: string; at?: string;
}): DevopsAuditEntry  // { at, sessionRef, kind: 'maintenance', orgId, decision, rule: `maintenance:${kind}`, command }
```

and in the supervisor one private method `recordMaintenance(entry)` that (a) appends the entry to
`<paths.logs>/devops-audit.jsonl` (the same file and format `recordDevopsAudit` uses, so the workstation's local log
has it) and (b) sends `devops.audit { entries: [entry] }` through `this.deps.transport` only when
`this.deps.serverTakesMaintenance?.()` is true (an older server rejects the kind). It must NOT go through
`recordDevopsAudit`, which drops maintenance entries on purpose. Commands are short and built by the runner from
container name, image, age and ids only; still pass them through the existing redactor before writing.

Check: if GWP-424 lands first with its own writer, use that one instead and do not add a second.

### 5.4 Files

| Area | File | Change |
| --- | --- | --- |
| runner | `apps/runner/src/devops/containers.ts` | `maintenanceContainerSweep`, `MAINTENANCE_LEFTOVER_MIN_AGE_MS`; `scanContainers` untouched |
| runner | `apps/runner/src/shifts/supervisor.ts` | deps of 5.0; `inUseRequestIds()`, `runningShiftIds()`; sweep call in `runHygieneShift`; IPC verbs `maintenance.containers` and `maintenance.ci_rerun`; `recordMaintenance` |
| runner | `apps/runner/src/runner.ts` | wire the three deps |
| runner | `apps/runner/src/policy/maintenance-log.ts` | `maintenanceActionEntry` (5.3) |
| runner | `apps/runner/src/aom/aom-cli.ts`, `apps/runner/src/devops/guard.ts` (`AOM_SPECS`) | `aom maintenance containers`, `aom maintenance ci-rerun`. NOT in `SCAN_RPC_ALLOWED` (`devops/requests.ts`) |
| shared | `packages/shared/src/protocol/ipc.ts`, `protocol/runner.ts` | the two IPC methods and the two runner→server RPC names; `HygieneReport.containers.maintenance` optional field (`packages/shared/src/hygiene/index.ts`) |
| server | `apps/server/src/commands/hygiene.ts` | `maintenanceContainerScope(db, workstationId, orgId, params)` |
| server | `apps/server/src/runner-gateway/handlers.ts` | route the two RPCs, DevOps shifts only |
| server | `apps/server/src/commands/runner-telemetry.ts` | `insertMaintenanceAudit` helper |
| server | `apps/server/src/delivery/ci-maintenance.ts` (new), `ci-manual.ts`, `ci-checks.ts`, `ci-runs.ts` | extract `startEnvCiCheck` / `startRepoCiRun`; `requested_via`; finish log row |
| server | `apps/server/migrations/<next free>_ci_runs_requested_via.sql` | `ALTER TABLE ci_runs ADD COLUMN requested_via text` |
| docs | `docs/` DevOps page / runner help | two verbs and what the permission covers, in the GWP-423 wording |

### 5.5 Risks

1. Removing a test database a paused request still needs: rule 6 (6 h minimum age) and rule 4 limit it; DevOps can
   recreate test containers; named volumes are never removed.
2. Organization leak on a shared computer: rule 3 asks the server per container, filtered by the shift's org; unknown
   means kept. The log writer sends an entry only with the shift's own org; the server stores `org_id` only when the
   workstation serves it.
3. Grant switched off mid-sweep: `allowed()` is called before each removal.
4. Agent-chosen deletion: the verb takes no container names; the runner decides.
5. CI cost: a re-run is one `force` request through the normal path; an in-flight run of the same key is joined
   (`in_flight`), and each ask is logged.
6. GW2-07 still says the permission never covers deletion until it is updated (section 9 follow-up); reviewers should
   read section 9 of this report as the ruling.

## 6. Acceptance criteria mapped

| AC | Design |
| --- | --- |
| 1. Grant on: DevOps shift removes this org's leftover test containers, no owner; log lists each | 5.1 sweep in the hygiene routine and `aom maintenance containers`; one log entry per removal (5.3) |
| 2. In-use, other-org, non-Guildwise untouched, on or off | rules 1-4; routine untouched; tests with the fake Docker API mix |
| 3. Grant on: DevOps re-runs a card's CI; result is a normal CI result | 5.2: env/repo cores reused, `force`, result only from `applyCiRunResult` → `reconcileCiHolds` / fix-card comments |
| 4. Grant off: refused as today, nothing removed or run | grant checked first in the runner; hygiene unchanged (no field, no line); CI verb refused before any RPC |
| 5. Each removal and re-run in the workstation's and org's log | runner entries `kind: 'maintenance'` + `orgId` (5.3) and server rows (5.2.5); both views already list them |

## 7. Tests (unit only; builder)

Runner (`apps/runner/test/maintenance-containers.test.ts`, fake `DockerCall`):
- mix: this-org leftover (old, request open on server), this-org request held for approval (no shift), this-org in
  use (running shift's request), container with a running shift label, other-org request, foreign container (no
  label), `guildwise.project` container, live run env, valid keep, too-young container → only the first two removed.
- grant off: `scanContainers` output identical to today, sweep not called, no `maintenance` field, no extra line.
- `allowed()` flips to false after the first removal → stops, `refused` set.
- `scope` throws → nothing removed.
- log entries: one per removal, `kind: 'maintenance'`, `orgId`, `rule: 'maintenance:test.container.cleanup'`, with
  name, image, age; not sent when `serverTakesMaintenance()` is false, still written to the local file.
- CI verb: off → refused, no RPC, refused entry; on → RPC sent with the shift's org; deps absent → refused.

Server (`apps/server/test/ci-maintenance.test.ts`, needs the test Postgres like the other server tests):
- env path starts runs with `force` and the computer owner as `by`; other org card → not found; computer owner without
  rights → refused; workstation reports maintenance off or never reported → refused; request row and finish row in
  `orgDevopsAudit` and `workstationDevopsAudit`.
- `runEnvCiNow` / `runCiNow` tests unchanged and green. `apps/server/test/hygiene-containers.test.ts` stays green
  (the GWP-333 SQL cast issue is the tester's, not this card's).

E2E (tester): with the grant on, "Run hygiene now" removes a planted leftover test container and the log lists it;
`aom maintenance ci-rerun --env <env>` starts a run whose result shows on the environment and the fix card; with the
grant off both are refused.

## 8. Assumptions about GWP-423, checked after it landed (691fa191c)

1. **Holds.** `maintenanceAllowed(store, orgId, kind)` is in `apps/runner/src/policy/maintenance.ts`, reads the store
   on every call and returns false when the policy is missing, unreadable, setup not done, the kind unknown or the org
   off. `maintenanceRefusal` gives the reason. The supervisor has no store, so it reaches the check through new deps
   wired to `this.authority.maintenanceAllowed` (5.0): only call sites, as foreseen.
2. **Revised.** The kinds exist but are named `test.container.cleanup` and `ci.rerun` (dotted), not
   `test_container_cleanup` / `ci_rerun`. All call sites and log rules use the dotted ids (5.1, 5.2).
3. **Revised (partly holds).** Holds: the `kind: 'maintenance'` + `orgId` entry shape, `devops_audit.org_id`, and the
   org and workstation views that list those rows. Does not hold: there is no writer for maintenance *action* entries;
   GWP-423 only forwards the on/off switches from `window/audit.log`, and `recordDevopsAudit` drops maintenance
   entries from hooks. So this card adds `maintenanceActionEntry` plus the supervisor's `recordMaintenance` (5.3) and,
   on the server, `insertMaintenanceAudit` for the CI rows (5.2.5); GWP-424/426 reuse them.
4. **Holds.** The runner sends `safety.state.maintenance` (per offered org) to a server with `maintenance:1`, stored in
   `workstations.safety_state`. The server check reads `safety_state->'maintenance'->>'<org>'`.
5. (Not under review.) The DevOps shift start message carries `orgId`.

## 9. Decision on the conflict (asked on the card, 2026-12-20)

**Answer (CEO decision): option 1, build the cleanup as designed.** Reasons given: the parent card GWP-400 is the
owner's later, explicit choice (it names the 2026-12-18/19 containers as an acceptance case); GW2-07's own open
question 6 recommends letting leftover test containers go; the limits in 5.1 keep the "never removes your data"
promise. Conditions, binding on the build:

1. The plain-words text of the permission (GWP-423 wording) says it clears "leftover test containers" and nothing
   else, so its promise that it never removes the owner's data stays true. Any text this card adds uses those words.
2. With the grant off, behaviour stays exactly as today.

## 10. Follow-ups

- Update GW2-07 section 5, section 12 follow-up 5 and open question 6 to match the decision in section 9 (BA or
  design owner; not this card).
