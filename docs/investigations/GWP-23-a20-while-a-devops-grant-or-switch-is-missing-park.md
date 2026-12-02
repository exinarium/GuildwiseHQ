# A20. Park DevOps work while the grant or a local precondition is missing (no retry storm)

## Question

On 2026-12-01 the DevOps grant was missing on one workstation for about ten hours. In that time the runner rejected 881
DevOps shifts, about one every 40 s. Each was logged as `shift … rejected (internal): DevOps is not granted to this agent
on this workstation`. This report covers four things:

- How should the runner report that refusal in a form a machine can read?
- How should the server park the affected requests and raise one Desk item?
- How does the server learn that the work can resume?
- What backoff applies to anything that still retries?

The narrow fix only. The approvals redesign (A12) is out of scope.

## Findings (current code)

### Why the loop is 40 s

1. `apps/runner/src/policy/gate.ts:477` `gateDevopsShift` returns `{ action: 'refuse', reason: 'DevOps is not granted …
   The grant is a one-time step in a terminal on the workstation: `<cli> devops grant <org> --agent <agent>`' }` when
   `policy.devops.agents[orgId] !== agentId`. `routeDevopsShift` (`devops-route.ts:94`) passes that on as plain text. It
   also refuses with `boxBrokenText(...)` ("DevOps cannot work on this computer yet: <reason> … run `guildwise-runner
   setup` again") when the runtime builds the DevOps box but cannot build it on this machine (`deps.boxMissing &&
   deps.boxBroken`).
2. `runner.ts:3333` `startShiftGated` reacts to a refusal in three ways:
   - it raises the local step `devops.grant:<orgId>` (`approvals.needStep`), or `devops.box` through `askBoxFix`;
   - it records a setup offer;
   - it calls `supervisor.refuseStart(shiftId, reason)`, which always sends `shift.rejected { reason: 'internal',
     detail }` and logs one warn line per rejection (`shifts/supervisor.ts:1262`, `:1301`).
3. On the server, `runner-gateway/handlers.ts:355` puts the DevOps agent on a 30 s `dispatcher.cooldown`. Then
   `applyShiftRejected` (`commands/shifts.ts:1458`) returns early for `s.kind === 'devops'` through
   `endDevopsShift(..., 'rejected')`. `devopsShiftEndEvents` (`commands/devops.ts:1267`) re-queues the request
   (`DevOpsRequestRequeued`, status `queued`, same `created_at`) and posts one thread message per rejection.
4. `dispatcher/devops.ts:110` `devopsPass` runs every 10 s (`dispatcher.ts:141`) and also on events. It offers the head
   queued request again once the 30 s cooldown is over. **30 s cooldown + 10 s tick = the 40 s loop.** The card-level
   `rejectionBackoffEvents` and `raiseRejectionStormItem` never apply to DevOps shifts because of the early return.
   There is therefore no generic storm item for DevOps today. There is also no backoff at all.

### Pieces that already exist and that we reuse

- **The server-side DevOps switches already park correctly.** These are Install, Docker and Writable paths
  (`DEVOPS_SWITCHES`). They never refuse a whole shift. A blocked request goes to `needs_approval` with
  `approval.blockedBy` and gets a Desk item. `resumeBlockedDevopsIn` (`commands/devops.ts:653`) re-queues it and closes
  the item when the switch is turned on (tested in `apps/server/test/devops-blocked-switch.test.ts`). The local install
  choice is mirrored to the Install switch by `devops.install.local` (`runner.ts:3919`, pushed from the 2 s approvals
  tick, `approvals.ts:124`, `onTick`). **So the only whole-shift refusals that do not fix themselves are the missing
  grant and the broken box.** In this card, "a required local DevOps switch is off" means the box precondition: the
  local setup the DevOps box needs, such as bubblewrap, the harness sandbox or a model credential. Its fix is "fix X,
  then run `<cli> setup`". This answers the planner's open point.
- `PolicyStore.get()` re-reads `policy.json` when the file changes (`policy/store.ts:76`). A grant typed in a terminal
  is therefore visible to the running runner on its next read. The 2 s approvals tick (`onTick`) is already the place
  where the runner pushes local policy changes to the server (`reportInstallChoice`).
- The server announces its features in `welcome.features` (`handlers.ts:1275`, read in `runner.ts:1365` as
  `serverFeatures`). The runner announces its capabilities in `hello.capabilities` (`handlers.ts:1144`, for example
  `conn.reportsShiftLimit`). Both are used for rolling-update compatibility.
- `zod` `z.object` strips unknown keys. Additive optional fields on `shift.rejected` are therefore safe for an older
  server. A **new enum value** for `reason` is not: an older server would fail to parse the whole message.
- Desk: `raiseOrCoalesce` (`commands/desk-coalesce.ts:58`) raises one item per subject and counts repeats
  (`DeskItemRepeated`). It has no `addresseeUserId`. `reconcile` in `workstation-notices.ts` addresses the workstation
  owner, but it replaces the item when its text changes, so it does not update in place.
- The runner's `devops.grant:<orgId>` local step already becomes a Desk notice through `approvals.held` →
  `syncLocalStepNotices` (`handlers.ts:1654`, `workstation-notices.ts:339`). If we do nothing, that notice would be a
  **second** Desk item for the same cause.
- The server clock is `ctx.clock` with `advance()` (`apps/server/src/clock.ts`). Tests use `w.t.clock.advance(...)`,
  see `lease-reaper.test.ts`.

## Options compared

### A. Reporting the cause on the wire

| Option | Old server | Old runner | Verdict |
|---|---|---|---|
| A1. New `reason: 'devops_blocked'` always | **breaks** (parse error, shift stuck until the reaper) | n/a | no |
| A2. Keep `'internal'`, add the optional `devopsBlocked` field | fine (field stripped) | n/a | safe, but the AC says "not a generic internal rejection" |
| **A3. New reason `'devops_blocked'` + `devopsBlocked` field, sent only when `welcome.features` has `devops-park:1`; otherwise `'internal'` + the same field** | fine | n/a | **chosen**: distinct reason where it is understood, nothing breaks |
| Server-side text match on `detail` (for **old runners**) | — | fine | **also needed**, as the compatibility path |

### B. How the server learns the work can resume

| Option | Resume delay | Robust to restarts | Cost |
|---|---|---|---|
| B1. Backed-off probe only (dispatch the head request again) | up to the backoff cap (15–30 min) | yes | breaks AC "within a minute" |
| B2. Runner pushes "block cleared" events | ~2 s | **no**: a restarted runner forgets what it refused, so the park never clears until a probe | small |
| **B3. Runner pushes its *state* (`devops.state`: granted (org, agent) pairs + box state per runtime) on welcome and on change; the backed-off probe stays as the safety net** | ~2 s (grant), ≤30 s (box) | **yes**: the state is always derivable from `policy.json` and the box probe | small; same pattern as `devops.install.local` / `approvals.held` |

**Recommendation: B3 + probe.** The probe also covers old runners, which send no state.

### C. Park key

The grant is `policy.devops.agents[orgId] === agentId` on one workstation. Each organisation has one DevOps engineer per
workstation (`devops_requests.devops_agent_id`). **Key = (workstation_id, org_id, devops_agent_id).** In practice this
is "the same organisation on that workstation". It also matches the grant exactly when an engineer is replaced: a
re-grant for a stale agent id does not resume the park. Box parks use the same key, because the box depends on the
agent's runtime.

### D. Where the park state lives

| Option | Verdict |
|---|---|
| New request status `parked` | touches every reader of `devops_requests.status` (UI, queue position, projections, retire, org removal); risky |
| **New projection table `devops_parks`, written by new events; requests stay `queued`, untouched** | **chosen**: requests keep their place (`created_at`) and their content, and are never failed, cancelled or re-created. The dispatcher only skips them. |

## Design

### 1. Shared (`packages/shared`)

`src/protocol/runner.ts`:

```ts
/** Announced in welcome.features by a server that parks DevOps work on a `devops_blocked` rejection and reads `devops.state`. */
export const DEVOPS_PARK_FEATURE = 'devops-park:1';
/** Announced in hello.capabilities by a runner that sends `devops.state`. */
export const DEVOPS_STATE_CAPABILITY = 'devops-state:1';

export const DEVOPS_BLOCK_CAUSES = ['grant', 'box'] as const;          // narrowed from a wire string, like WireShiftLimitSource
export const DevopsBlockedSchema = z.object({
  cause: z.string().max(40),                 // 'grant' | 'box' today; an unknown cause = handled as before (requeue)
  orgId: z.uuid(),
  agentId: z.uuid(),
  /** What is missing, in plain words: "the DevOps grant for this organisation", or the box probe reason. */
  missing: z.string().min(1).max(300),
  /** The exact local command that fixes it (`<cli> devops grant <org> --agent <agent>`, or `<cli> setup`). */
  command: z.string().max(400).refine(localCommandOk).optional(),
});
// ShiftRejectReasonSchema: add 'devops_blocked'
// ShiftRejectedSchema: add `devopsBlocked: DevopsBlockedSchema.optional()`

export const DevopsStateSchema = msg('devops.state', {
  /** (org, DevOps engineer) pairs granted on this workstation now, limited to organisations this server named. */
  grants: z.array(z.object({ orgId: z.uuid(), agentId: z.uuid() })).max(500),
  /** Per runtime: why the DevOps box cannot start here (null: it can). */
  boxes: z.array(z.object({ runtime: z.string().max(40), missing: z.string().max(300).nullable() })).max(20),
});
// add to the runner->server union and its type list (next to 'devops.install.local')
```

`command` goes through the shared `localCommandOk` grammar, the same check as local steps (`HelloLocalSchema.cli`).
The server builds the Desk sentence itself and never shows free runner text as a command.

`src/testing/index.ts` `DESK_SUBKIND`: add `devopsParked: 'devops_parked'`.

`src/events/devops.ts`: add these events:

```ts
DevOpsWorkParked   { parkId, workstationId, orgId, agentId, cause, missing, command?, deskItemId, nextProbeAt, shiftId }
DevOpsParkProbed   { parkId, shiftId, attempt, nextProbeAt }
DevOpsWorkResumed  { parkId, how: 'runner_state' | 'shift_accepted' | 'cause_changed', resumed: number }
```

### 2. Runner (`apps/runner`)

- `policy/gate.ts`: extend the refusal variant of `GateDecision` with an optional
  `blocked?: { cause: 'grant' | 'box'; missing: string; command: string | null }`.
  `gateDevopsShift` sets it for the missing grant. Use `missing: 'the DevOps grant for this organisation'` and
  `command: localCommand(runnerCli(policy), 'devops grant', [orgId, '--agent', agentId])`. The `reason` text stays
  byte-for-byte the same.
- `policy/devops-route.ts`: `DevopsRoute` `refuse` carries `blocked`. Pass it through from `base` and from `heldTask`.
  The `boxBroken` branch sets `{ cause: 'box', missing: deps.boxMissing, command: <cli> setup }`.
  `routeDevopsShift` stays pure. **No rule changes**: the same inputs give the same `route`.
- `shifts/supervisor.ts` `refuseStart(shiftId, detail, opts)`: add `opts.devopsBlocked` and `opts.parkReason: boolean`.
  Send `reason: opts.parkReason ? 'devops_blocked' : 'internal'`, always with `devopsBlocked` when it is given. Add
  `'devops_blocked'` to `reject`'s reason union.
- `runner.ts`:
  - In `startShiftGated` (the refusal at `:3360`) and `holdOutside` (`:3627`), pass
    `{ devopsBlocked: { ...blocked, orgId, agentId }, parkReason: this.serverFeatures.has(DEVOPS_PARK_FEATURE) }`. Keep
    the existing `needStep`, `askBoxFix` and offer recording.
  - Add `reportDevopsState(force = false)`, called from the approvals `onTick` next to `reportInstallChoice`, and with
    `force` after `welcome`. Send only when the server has `DEVOPS_PARK_FEATURE` and the serialised state differs from
    what was last sent on this connection. Reset that on reconnect.
    - `grants`: the pairs in `policy.devops.agents`, filtered to the organisations this server named:
      `readSetupOffers(this.paths.root)` plus the `orgId`s of DevOps `shift.start` messages seen on this connection. A
      runner paired with two servers must not tell one server about the other's organisations.
    - `boxes`: one entry per registered adapter, with `this.boxMissing({ agent: { runtime } })`. Probe it again at
      most every 30 s, and only while the last value was not null. Otherwise use the value from the welcome and from
      the last refusal. The probes spawn processes, so they must not run on the 2 s tick.
  - Logging (req 6): log one info line when a state entry goes from blocked to OK: "DevOps grant for organisation …
    is present again: parked requests resume". The block start is already logged once by `needStep` (it logs only
    when the command changes). The per-rejection warn line stays: there is now at most one per probe.
- Add `DEVOPS_STATE_CAPABILITY` to the hello capabilities.

### 3. Server (`apps/server`)

**Migration** `migrations/<next free number>_devops_parks.sql` (3028 at the time of writing):

```sql
CREATE TABLE devops_parks (
  id uuid PRIMARY KEY,
  workstation_id uuid NOT NULL REFERENCES workstations(id) ON DELETE CASCADE,
  org_id uuid NOT NULL,
  agent_id uuid NOT NULL,
  cause text NOT NULL,
  missing text NOT NULL,
  command text,
  desk_item_id uuid,
  attempts int NOT NULL DEFAULT 0,
  next_probe_at timestamptz NOT NULL,
  parked_at timestamptz NOT NULL,
  resumed_at timestamptz,
  resumed_how text
);
CREATE UNIQUE INDEX devops_parks_active ON devops_parks (workstation_id, org_id, agent_id) WHERE resumed_at IS NULL;
```

Add the table to the projection-table list in `projections/index.ts` (the list near `'devops_requests'`). Add it to the
TRUNCATE lists in `test/helpers/lean.ts` if tests need it. Add projection handlers in `projections/devops.ts`:

- `Parked` inserts a row.
- `Probed` sets `attempts` and `next_probe_at`.
- `Resumed` sets `resumed_at` and `resumed_how`.

**New module `src/commands/devops-park.ts`.** Keep the pure parts free of the database so they are unit tested without
it:

```ts
export function classifyDevopsRejection(msg, shift): Block | null
//  msg.devopsBlocked with a known cause -> it (orgId/agentId checked against shift.org_id/agent_id; mismatch -> null)
//  else compat (older runner, reason 'internal'):
//    detail starts 'DevOps is not granted to this agent on this workstation' -> cause 'grant', command = the text in backticks
//      (kept only if localCommandOk), orgId/agentId from the shift row
//    detail starts 'DevOps cannot work on this computer yet:' -> cause 'box', missing = text up to '. Nothing was run'
//  refusedLocally -> null (a local "no" still ends the request, as today)
export function devopsParkBackoffMs(attempt: number, runnerPushesState: boolean): number
//  push-capable runner: 4 min doubling, cap 30 min  (probes at +4, +12, +28, +58 min: 4 in the first hour)
//  older runner:        2 min doubling, cap 15 min  (its only way to resume; worst-case resume delay 15 min)
export function parkedText(ws, block): { title; body }
//  title: `DevOps cannot work on ${ws}: ${missing}. Fix: ${fix}`   (fix = grant: "run `<cmd>` once in a terminal on <ws>";
//         box: "fix it on <ws>, then run `<cmd>`"); body lists the parked requests (count + up to 10 summaries) and says they
//         resume by themselves within a minute of the fix
```

DB functions in the same module:

- **`parkOnRejection(ctx, tx, ws, shift, block)`**, called from `applyShiftRejected` in the `s.kind === 'devops'` branch
  **before** `endDevopsShift`. It looks up the active park for the key.
  - **No active park:** raise the Desk item and append `DevOpsWorkParked` with `nextProbeAt = now +
    devopsParkBackoffMs(1, push)`. The Desk item is `kind 'alert'`, `subkind devops_parked`, `subjectKey
    devops_park:<parkId>`, addressed to the workstation owner (`workstations.user_id`) in the request's organisation.
    Add an optional `addresseeUserId` to `CoalescedItem`/`raiseOrCoalesce`, or raise it directly as `raiseDeskItem`
    does. Log at info level once: "DevOps work on <ws> parked: <missing>".
  - **Active park, same cause:** append `DeskItemRepeated` on its Desk item if that item is still open. Never create a
    second item for the same park: if the owner closed it, it stays closed until the park ends. Log one line per probe
    rejection with the next probe time.
  - **Active park, different cause** (the grant was fixed, now the box is broken): resume the old park with
    `how: 'cause_changed'`, then park again with the new cause.
- `endDevopsShift` / `devopsShiftEndEvents` get an option `parked: { first: boolean; text }`. The request is still
  re-queued (`DevOpsRequestRequeued`: same row, same `created_at`, so it keeps its place). The generic thread message
  "did not complete (rejected); back in the queue" is replaced: the first park posts one message ("Parked: DevOps cannot
  work on … It resumes by itself once fixed.") and probe rejections post none. This removes the 881 thread messages.
- An unknown or absent cause takes exactly today's path. This covers an older runner with any other `internal` text,
  and other kinds such as `release_prep`.
- **`resumeParks(ctx, tx, park, how)`:** append `DevOpsWorkResumed { resumed: <queued requests of the key> }` and
  resolve the Desk item with a system actor, resolution `acknowledged`, note "DevOps can work on <ws> again: <n> parked
  requests resumed". Post one thread message on the request that was rejected. Log at info level once. Add
  `'DevOpsWorkResumed'` to `TRIGGER_TYPES` in `dispatcher.ts` so a pass runs at once.
- **Resume triggers:**
  1. `handlers.ts`: add `case 'devops.state'`. Keep it in `conn` and call `resumeFromState(ctx, ws, msg)`. A grant park
     resumes when `grants` has (org, agent). A box park resumes when the `boxes` entry for the agent's runtime
     (`agents.runtime`) has `missing === null`.
  2. `markShiftAccepted` / `applyShiftStarted` (`commands/shifts.ts:1083`, `:1091`): an accepted or started DevOps
     shift on a workstation with an active park for its key resumes that park (`how: 'shift_accepted'`). A held
     `devops.task` is also accepted only after the grant gate passes, so this is proof that the probe succeeded.
- `handlers.ts` hello: `conn.pushesDevopsState = capabilities.includes(DEVOPS_STATE_CAPABILITY)`. Welcome: add
  `DEVOPS_PARK_FEATURE` to `features`.
- **One Desk item, not two:** in `handlers.ts` `syncLocalSteps`, leave out the local steps `devops.grant:<orgId>` (and
  `devops.box`) when an active park covers them on this workstation. In the `shift.rejected` case, after
  `applyShiftRejected` has parked, call `void this.syncLocalSteps(conn)` so the step notice that was already raised is
  closed. Give `reconcile` an optional close note ("Replaced by the DevOps park notice") so it does not say "Fixed".

**Dispatcher** `dispatcher/devops.ts` `devopsPass`:

- Load the active parks of the queued rows' workstations once per pass: `SELECT … FROM devops_parks WHERE resumed_at IS
  NULL`.
- For each queued row with a park on its key:
  - If `next_probe_at > now`, skip it with `continue`. Log nothing: no log line per tick.
  - Otherwise the first row of that key in queue order is the **probe** and the others skip. In the dispatch
    transaction, append `DevOpsParkProbed { attempt: attempts+1, nextProbeAt: now + backoff(attempts+2) }` together
    with `DevOpsShiftDispatched`. The schedule moves forward at dispatch time, so a lost probe never stalls the park and
    two passes never probe twice.
- Other workstations, other organisations and non-DevOps passes are not touched.
- Optional, small: `devopsQueueText` could show "parked: DevOps cannot work on <ws> (<missing>)" for a queued request
  under an active park.

### Order and timing

- Fix applied → the runner sees `policy.json` change → next 2 s tick sends `devops.state` → the park resumes →
  `DevOpsWorkResumed` triggers a pass → the head request is dispatched. The rest follow in `created_at` order: one
  normal slot plus the express slot. The 30 s agent cooldown from the last rejection can add up to 30 s, so resume
  takes **≤ about 35 s**.
- Box fix: the runner re-probes every 30 s while blocked, so resume takes ≤ about 65 s worst case. Lower the re-probe
  interval to 20 s if UAT shows more than a minute.
- Grant revoked for one hour with a new runner: 1 initial rejection, at most 2 if an express-slot shift was already in
  flight, plus 4 probes, so **≤ 6**.

## Risks

- **Desk duplication with the local-step notice.** Handled by filtering in `syncLocalSteps`. Test it explicitly.
- **Cross-server leak of grant pairs.** Filter `grants` to the organisations this server named.
- **Probe cost.** The box probe spawns `bwrap`. Only re-probe while blocked, at most every 30 s.
- **Overlap with GWP-32/33/34** (group devops-hold, also in `dispatcher/devops.ts`). Keep the park filter a small,
  self-contained block at the top of the loop in `devopsPass`, so merges stay simple.
- **GWP-29** (A12.3, same group) describes the same feature as an investigation. It should take this design as the
  baseline and keep only the A12 approvals questions.
- **Migration number** may clash with a parallel card. Take the next free number at build time.
- Out of scope: `release_prep` shifts refused for the grant still use their own path. Possible follow-up.

## Acceptance criteria → design

| AC | Where |
|---|---|
| ≤ about 6 rejections per hour | `devopsParkBackoffMs` (4→30 min with push), dispatcher probe gate, single probe per key |
| Distinct reason naming what is missing and where to fix it | `GateDecision.blocked` → `devopsBlocked` + `reason: 'devops_blocked'` (feature-gated) |
| Exactly one Desk item, no storm item | one item per park (`devops_park:<parkId>`, repeats counted); local-step notice filtered; DevOps never reached `raiseRejectionStormItem` (assert in a test) |
| All same-org requests on that workstation parked, not failed or lost | key (ws, org, agent) filter in `devopsPass`; rows stay `queued`, `created_at` unchanged |
| Resume within 1 min in original order, item auto-closes | `devops.state` push + `shift_accepted` → `resumeParks`, `TRIGGER_TYPES`, ORDER BY unchanged |
| Missing switch (box) behaves the same | `cause: 'box'` through the same path; the server DevOps switches already park (`resumeBlockedDevopsIn`) |
| Isolation | filter keyed on (ws, org, agent); the card/question/BA passes are unchanged |
| No change to what the grant or switches allow | `routeDevopsShift` decisions unchanged (existing gate tests stay green); only data is added to refusals |
| Tests | below |
| Rolling update | feature/capability gating; `classifyDevopsRejection` text fallback for old runners; old servers strip the new field |

## Tests (unit; fake clock through `w.t.clock.advance`; no integration or E2E)

Runner:

- `policy-gate.test.ts`: a missing grant gives `blocked.cause 'grant'` and the exact command. The grant present gives
  an unchanged `run` or `hold`.
- devops-route tests: `boxBroken` gives `cause 'box'`. All existing route results are unchanged.
- supervisor/runner test: with the feature, `reason 'devops_blocked'` + `devopsBlocked`. Without it, `'internal'` + the
  field.
- `reportDevopsState`: sends on welcome. Sends again within one tick after a grant appears in the policy. Does not send
  again when nothing changed. Filters out unnamed organisations.

Server, new `test/devops-park.test.ts` next to `devops-queue.test.ts`:

- `classifyDevopsRejection` (new field, old-runner grant text, box text, `refusedLocally`, unknown → null).
- `devopsParkBackoffMs` growth and cap.
- Repeated grant rejections for W: one park, all same-org requests on W stay `queued` and are not dispatched, exactly
  one `devops_parked` Desk item with a growing repeat count, no `worktree_rejections` item, the local-step notice not
  open.
- Advance one hour (keep the workstation online): ≤ 6 `shift.start` for W's DevOps requests.
- `devops.state` with the grant → requests dispatched in `created_at` order within 60 s of fake time, item resolved with
  the resumed note. The same through a probe `shift.accepted`.
- Box cause end to end.
- Isolation: workstation X DevOps and card shifts on W keep dispatching.
- Old-style `internal` with any other text: today's re-queue path, no park.

Leave for UAT (owner): revoke and re-grant on a real workstation; turn the box precondition off and on.
