# GWP-605 Ada runs the floor (6/6): Ada sends DevOps, follows it and closes it; she repairs herself only when DevOps is stuck, offline or the problem

Status: design, for the owner's approval before the build (the card says each design of Card 71 comes to the owner first).
Repository: GuildwiseHQ, target branch `development`. First read on commit `1a1aac3cd`; revised on `3333f0630` after
GWP-600, GWP-602 and Card 70 part 1 (GWP-597) landed. The revision is listed in section 11.

## 1. The question

When a branch, an environment, CI or the merge check breaks while the owner is at Hands-off, Ada must:

1. open a DevOps request for it, follow it to the end and close it, with the outcome on the card;
2. run a repair action of Card 70 herself only when DevOps is stuck (no progress for a set time), offline, or is itself the
   problem, and record which of the three applies; otherwise the repair is refused;
3. so that a card goes from intake to merged without the owner, also when its branch breaks on the way.

The "stuck" threshold is a decision for the owner (section 6).

## 2. What exists today (findings)

| Piece | Where | What it does now | Gap for this card |
|---|---|---|---|
| Ada files a DevOps request | `apps/server/src/ceo/actions.ts` `devops` (class `devops.request`, ~l.992); `devopsWorkstation` | Picks the workstation, refuses destructive wording (`devops_destructive` reserved key), platform guard (GWP-596), writes a card thread note "Ada asked DevOps (request x)". | It cannot name a GWP-597 repair on the request, although the request model can (`devops_requests.repair`, `commands/devops.ts` ~l.449). |
| Operator files a request for an environment problem | `ceo/operator.ts` detector `environment` + `carryOut` (`devopsRequestOf`, ~l.784) | At Check-ins/Hands-off answers the env question with `env-devops`, which files the request as Ada's. | Nothing after that: the loop never looks at the request again. |
| Queue detectors (GWP-602, landed) | `ceo/operator.ts` `ci_red`; `ceo/operator-queues.ts` `merge_conflict`, `merge_check`, `blocked`, `board_still` ... | `ci_red` is red CI on the *working branch* (`ci_streaks`) and files a fix card (`ci-fix-card`). `merge_check` (finalize failed, handoff check broken, idle finalize card) and `merge_conflict` **wake Ada** with the Desk item (`needsJudgment`). None of them files or follows a DevOps request itself. | Ada decides in that wake to file DevOps (`aom ceo act devops --card`); nothing follows what she filed. |
| Ada learns the result | `ceo/wakes.ts` `DevOpsRequestCompleted/Cancelled` wake `devops_result`; `ceo/brief.ts` shows results of her own requests | Ada is woken with done / failed / cancelled. | Nobody checks that she acted on it; no "closed" state; a request that hangs (queued forever, a running shift with no output) never wakes her. |
| Request states | `devops_requests.status` in `queued, running, needs_approval, done, failed, cancelled`; projection `projections/devops.ts` | Terminal = done/failed/cancelled (`isDevopsRequestTerminal`). | No "closed by the requester, with outcome" field. |
| Ada's own request | `commands/devops-ada.ts` `isAdaRequest` (origin `ceo`, agent requester that is the org's CEO in `ceo_settings`) | Used by routing/holds. | Reused by the follow detector and both new actions. |
| Cancel / retry | `commands/devops-cancel.ts` `cancelDevopsRequestIn`, sources `card, desk, list, approvals, workstation, devops` | Owner/admin or workstation user; the DevOps engineer's own "no longer needed". | Ada cannot cancel a hanging request of her own. |
| Card waits for DevOps | `cards.parked_request_id`, dispatcher unpark | A parked card resumes when its request ends. | Works; this card relies on it. |
| Repair actions (Card 70 part 1, GWP-597, **landed**) | `apps/runner/src/devops/repair/` (`registry.ts` `REPAIR_ACTIONS`, `service.ts` `runRepair(deps, raw)`, `rpc.ts` `repairDepsFor`, `audit.ts`, `backup.ts`); names in `packages/shared/src/devops/repair.ts` `REPAIR_ACTION_NAMES`: `branch-restore, worktree-reattach, clean-stray-files, remove-stale-lock, remove-empty-ref, undo, list`. IPC method `REPAIR_RPC = 'devops.repair'`. Audit kind `repair` reaches `devops_audit.repair` (migration `3070_devops_repair.sql`). | Named, typed params, repo lock + worktree hold, refused while any shift of the card runs, backup before, verify with automatic rollback, audit, undo by id. `runRepair` refuses every caller that is not a DevOps shift (`deps.isDevops`, refusal `not_devops`); the target card comes only from the DevOps shift's `msg.devops.card`. There is **no per-computer repair permission**. | Ada cannot run one (correct today: an `aom repair` from her session is refused `not_devops`), and no rule decides when she may. |
| Card 70 part 2 (GWP-598: reinstall from lockfile, clear a stopped shift, restart a check) | branch `gwp-598-...`, stage finalize | **Not merged.** | Its entries are not on Ada's list in this card (section 4.6). |
| Maintenance permission (GWP-423) | `apps/runner/src/policy/maintenance.ts` `MAINTENANCE_KINDS`, `maintenanceAllowed(store, orgId, kind)`, `maintenanceRefusal` | Per-computer, per-organization owner switch, re-read on every call. | Used as the owner's per-computer switch for Ada's repair (4.7). |
| Web | `apps/web/src/components/devops/DevOpsRequestActions.tsx`, `CardDevOpsRequests.tsx` | Cancel and Retry, from `DevOpsRequestDto.actions`. | Nothing shows "closed by Ada: outcome" or a repair Ada ran. |
| Gate | `packages/shared/src/ceo/operator.ts` `operatorGate`; `policy.ts` classes, `OWNER_RESERVED_KEYS`, `HARD_NEVER`; `engine.ts runAction` (policy, reserved keys, limits, audit; `auditRefusals`); GWP-600 owner-only floor `ownerOnlyOf` / `wokenCall` (engine ~l.572) with `devops_destructive` → `deletion` | The only gate for Ada's actions, owner-only floor enforced server-side for every woken call. | New actions and class must go through it, with no bypass. |

## 3. Options compared

**A. Ada-side "follow" by prompt only** (tell Ada in her wake prompt to close requests and decide when to repair). Cheap, but
nothing enforces the "only when stuck/offline/problem" rule and nothing proves every request ends closed. Fails AC 2 and 3.

**B. Server-verified follow-up + a gated repair action (recommended).** The server measures each of Ada's open requests
(progress, DevOps availability, failure streak) with one pure function; the operator loop follows them and wakes or acts;
a new CEO action `devops-close` records the close with its outcome; a new CEO action `repair` runs a Card 70 repair on the
workstation only when that same function says a ground holds. The ground is computed by the server, never taken from
Ada's words, so card text cannot unlock it.

**C. Let the DevOps engineer self-escalate to Ada** (DevOps says "I am stuck"). Does not cover offline or a broken DevOps
runtime, which are exactly the cases where DevOps cannot speak. Useful as one more signal later, not as the mechanism.

Recommendation: **B**.

## 4. Design

### 4.1 Shared: the follow-up rule (pure) — `packages/shared/src/ceo/devops-follow.ts` (new)

```ts
export const DEVOPS_FOLLOW = {
  /** No progress on an open request for this long: DevOps is stuck. OWNER DECISION (section 6), proposed 30. */
  stuckMinutes: 30,
  /** Queued with no DevOps shift started for this long while the runner is connected: DevOps is offline. */
  queuedOfflineMinutes: 15,
  /** Failed attempts of the same job (job_ref or problem_key) in 24 h that make DevOps itself the problem. */
  failedAttempts: 2,
  /** A terminal request of Ada's not closed after this long wakes her (or is closed mechanically, 4.3). */
  closeWithinMinutes: 15,
} as const;

export type RepairGround = 'stuck' | 'offline' | 'devops_problem';

export interface DevopsFollowFacts {
  status: 'queued' | 'running' | 'needs_approval' | 'done' | 'failed' | 'cancelled';
  /** max(updated_at, last thread message, last shift output/heartbeat of the request's shift) */
  lastProgressAt: Date;
  createdAt: Date;
  runnerConnected: boolean;
  /** an active, unpaused DevOps agent of the org on the workstation whose runtime is not paused (runtimePaused) */
  devopsAvailable: boolean;
  /** failed attempts of this job in 24 h, and whether the latest failure is a runtime refusal (context.runtimeRefusal) */
  failedAttempts24h: number;
  runtimeRefusal: boolean;
  /** the request waits for a yes (needs_approval): it is the approver's turn, not DevOps' */
  waitingForApproval: boolean;
}

/** Which ground (if any) lets Ada repair herself. Order is part of the spec: offline, devops_problem, stuck. */
export function repairGround(f: DevopsFollowFacts, now: Date): { ground: RepairGround; why: string } | null;

/** What the operator does with one of Ada's requests this pass. */
export function followVerdict(f: DevopsFollowFacts & { closed: boolean; conditionCleared: boolean }, now: Date):
  | { do: 'nothing' }                       // open and progressing, or already closed
  | { do: 'close'; outcome: 'fixed' }       // done, and the card's condition cleared (4.3)
  | { do: 'wake'; cause: 'devops_ended' | 'devops_unclosed' | RepairGround; urgent: boolean };
```

Rules of `repairGround`:

- `offline`: `!devopsAvailable`, or (`status==='queued'` and `now - createdAt >= queuedOfflineMinutes` and `runnerConnected`).
  If the runner itself is not connected nothing can run there: the ground is null and Ada is told "the workstation is
  offline: only the owner can bring it back" (the existing workstation-offline notice is the owner's).
- `devops_problem`: `runtimeRefusal`, or `failedAttempts24h >= failedAttempts`.
- `stuck`: open (`queued` or `running`), not `waitingForApproval`, and `now - lastProgressAt >= stuckMinutes`.
- otherwise `null`: DevOps is available and progressing.

`needs_approval` is never "stuck": a yes is pending (the owner's, or Ada's under `approve-devops`); her job then is to
decide or wait, not to go around DevOps.

### 4.2 Server: facts — `apps/server/src/commands/devops-follow.ts` (new)

`devopsFollowFacts(db, ctx, requestId, now): Promise<DevopsFollowFacts | undefined>` builds the facts from
`devops_requests`, `thread_messages` (last message of `thread_id`), `shifts` (the request's `shift_id`, its status and last
output time), `agents` (`is_devops`, `status`, `paused`, runtime pause via `runtimePaused`), `ctx.services.runners.get(ws)`
(connected) and the failed-attempt count over `job_ref`/`problem_key` in 24 h. One function, used by the operator detector,
by `repair` and by the snapshot Ada reads, so the three can never disagree.

### 4.3 Server: following in the operator loop — `ceo/operator.ts` (or `ceo/operator-queues.ts`, next to the GWP-602 queues)

New operator kind `devops_follow` (add to `OPERATOR_KINDS` in `packages/shared/src/ceo/operator.ts` and to `OPERATOR_ORDER`
right after `environment`). Detector (called from `detectOperatorConditions`, like the GWP-602 queue detectors):

```sql
SELECT r.* FROM devops_requests r
 WHERE r.org_id=$1 AND r.origin='ceo' AND r.requested_by_kind='agent' AND r.requested_by_id=$2  -- Ada's own
   AND r.ada_closed_at IS NULL AND r.created_at > now() - interval '14 days'
```

(`isAdaRequest` semantics; `$2` = `ceo.agentId`.) The detector covers **every** request Ada filed, whatever made her file
it: the `env-devops` answer of the `environment` detector, or her own `devops --card` in a `merge_check`,
`merge_conflict`, `blocked` or `board_still` wake (GWP-602 wakes her for those; it does not file or follow requests). So
there is exactly one follow key per request and nothing to merge from GWP-602.

For each, `followVerdict(facts)`:

- `nothing` → no `Found` (no wake; GWP-601 "wake for a change" holds).
- `close` (status `done` and the condition it was filed for has cleared: the card is no longer parked on it / not blocked,
  the env question is resolved, the Desk item of the merge check it answers is closed) → `Found` with `act: { action:
  'devops-close', params: { request, outcome: 'fixed', note: <result_summary first line> } }`, class `devops.request`. This is
  Ada acting through `actAsAda` → `runAction`, so the close is hers, audited, and goes on the card.
- `wake` → `Found` with `needsJudgment: true`, `wake: { cause, urgent, untrusted: true }`, key `devops:<id>:<cause>` and
  `state: <status>:<cause>` (one wake per cause per request; the GWP-601 wake memory and the open-row idempotency apply).
  Causes: `devops_ended` (failed/cancelled, or done but the condition did not clear), `devops_unclosed` (terminal and not
  closed within `closeWithinMinutes`) and the three grounds. The wake detail carries the facts and the ground (request text
  and result summary inside the untrusted block, as GWP-602 does for Desk items); Ada then retries, files a new request,
  closes, runs a repair (4.5) or escalates.

The gate is unchanged: `operatorGate` with `cls: 'devops.request'` (Hands-on → report only; class mode `never` → report).
No new gate rule.

The existing `devops_result` wake stays (it is the change). The follow detector only adds the wakes for things that do not
emit an event (hanging, offline) and the reminder when a result was not closed within `closeWithinMinutes`.

### 4.4 Server: closing — CEO action `devops-close` (new, in a new `ceo/actions15.ts` following the `actionsN.ts` pattern)

```ts
const DevopsCloseP = z.object({
  request: z.uuid(),
  outcome: z.enum(['fixed', 'not_fixed', 'superseded', 'not_needed']),
  note: z.string().trim().min(3).max(1000),
  /** the new request that replaces this one (outcome superseded) */
  by: z.uuid().optional(),
});
```

- class `devops.request` (closing one's own request is part of asking DevOps; no new class needed).
- `prepare`: the request must be Ada's own (`isAdaRequest`) and not closed yet; refused otherwise.
- If the request is still open (queued/running/needs_approval): `cancelDevopsRequestIn(..., by: { kind: 'system', name: <Ada> },
  source: 'ceo')` first (add `'ceo'` to `DevOpsCancelSource` in `packages/shared/src/events/devops.ts` and to `PLACE` in
  `devops-cancel.ts`: "by Ada"). Only `not_needed` and `superseded` may close an open request; `fixed` needs `done`.
- `execute`: append a new event `DevOpsRequestClosed { requestId, by: { kind:'agent', id, name }, outcome, note, by?, at }` on
  the request stream, plus `cardThreadNote(card, "Ada closed DevOps request x: <outcome>. <note>")` when it has a card.
- Projection (`projections/devops.ts`): `UPDATE devops_requests SET ada_closed_at, ada_close_outcome, ada_close_note`.
- Migration `apps/server/migrations/<next free>_devops_ada_close.sql` (3070 and 3071 are taken; use the next free number at
  build time, at least 3072):
  `ALTER TABLE devops_requests ADD COLUMN IF NOT EXISTS ada_closed_at timestamptz, ADD COLUMN IF NOT EXISTS ada_close_outcome
  text CHECK (ada_close_outcome IN ('fixed','not_fixed','superseded','not_needed')), ADD COLUMN IF NOT EXISTS ada_close_note text;`
  plus a partial index `(org_id) WHERE origin='ceo' AND ada_closed_at IS NULL`.
- Add `'devops-close'` and `'repair'` to `CEO_ACTIONS` (`packages/shared/src/ceo/ipc.ts`) and the `aom ceo act` help text.

`not_fixed` is the honest close when DevOps could not fix it and Ada took another route (repair, escalation): the card
still shows what happened.

### 4.4a Server: Ada names a repair for DevOps (small addition, uses landed GWP-597)

The normal route stays DevOps. Ada's `devops` action gains an optional `repair: { action, params }` (validated with the
existing `RepairRequestSchema` / the check at `commands/devops.ts` ~l.449, `list` refused, card required), passed to
`createDevOpsRequestIn` as `repair`. DevOps then sees "The requester asks for: aom repair <action>" in its prompt
(`renderRepairSection`, already landed). This keeps her first choice inside DevOps; her own `repair` (4.5) is the fallback.

### 4.5 Server: Ada's repair — CEO action `repair` (new) and class `devops.ada_repair` (new)

The class is named `devops.ada_repair`, not `devops.repair`: `devops.repair` is already the runner IPC method of
`aom repair` (`REPAIR_RPC`), and the two must not be confused in audit rows or policy text.

```ts
const RepairP = z.object({
  /** the DevOps request of Ada's this repair is for (required unless no DevOps can take a request: then --card) */
  request: z.uuid().optional(),
  card: z.string().max(40).optional(),
  /** a name from ADA_REPAIR_ACTIONS (4.6) */
  action: z.string().min(1).max(60),
  params: z.record(z.string(), z.unknown()).default({}),
}).refine((p) => p.request || p.card, { message: 'name the --request (or the --card when no DevOps can take a request)' });
```

- New class `devops.ada_repair` in `ACTION_CLASSES` with label "Run a repair when DevOps is stuck, offline or the problem".
  Default mode `decide` at Hands-off, `recommend` otherwise, using the same defaulting as `devops.request` in the policy
  module. It goes through `runAction` like every action: policy, limits, audit, involvement, and the GWP-600 owner-only
  floor (`ownerOnlyOfPrepared`). Not in `HARD_NEVER`. No entry on Ada's list deletes without a restorable backup, so no
  entry maps to `devops_destructive` (which GWP-600 makes owner-only for a wake).
- `auditRefusals: true`, so each refused attempt is recorded (`refusalAudit`).
- `prepare`, in this order:
  1. `action` must be in `ADA_REPAIR_ACTIONS`, and the params must parse with the action's landed schema
     (`RepairRequestSchema`), else refuse "not a repair Ada may run". `undo` is allowed only with the id of a repair Ada
     herself ran (looked up in her `CeoRepairRequested` events), never a DevOps repair's id.
  2. Load the request (must be `isAdaRequest`, must have a card: GWP-597 repairs only touch a card's own worktree and
     branch) or, with `--card` only, check that `devopsWorkstation` finds no DevOps available for the card's project
     (ground `offline`).
  3. `const g = repairGround(await devopsFollowFacts(...), now)`; `if (!g) return refuse("DevOps is available and progressing
     on request x (last progress N min ago): follow it; a repair is for when DevOps is stuck, offline or the problem")`.
  4. The runner of the card's workstation must be connected, else refuse "the workstation is offline".
  5. Return `subjectKind: 'card'`, `reservedKey: null`, `data: { ground: g, action, params, ws, card }`.
- `execute`: `enqueueRunnerCommand(tx, ws.id, 'repair.run', { repairRef, action, params, card: <RepairCard built from the
  card row exactly as runner-gateway/brief.ts builds the DevOps brief's card: ref, project key, branch_name, worktree_path,
  repo remote_url_normalized, working branch>, orgId, requestId, by: { kind: 'ceo', agentId, name }, ground: g.ground,
  why: g.why })`; event `CeoRepairRequested` on the request stream (or card stream when no request); card thread note
  "Ada ran repair <name> because DevOps <ground words>: <why>"; result `{ repairRef, ground }`. The reason Ada gives
  (`reason` of every CEO act) is kept with the ground in the action audit, so the record says both what the server
  measured and why she chose this repair. The target is always taken from the server's card row, never from params.
- Result: the runner answers the command (existing `runner_commands` result path, `completeCommand`) with the
  `RepairResult` (`id`, `decision`, `report`, `refusal?`). A handler appends `CeoRepairFinished { repairRef, repairId,
  decision, report }`, a line on the request thread, and enqueues a wake `repair_result` (normal when `done`/`nothing_to_do`,
  urgent when `refused`/`failed`/`failed_rolled_back`). The card thread note of the result is the runner's own `comment`
  (as for DevOps repairs). After a successful repair Ada closes the request with `devops-close --outcome not_fixed|superseded`
  or retries it; the follow detector keeps reminding her until it is closed.
- Add `repair.run` to the command list and `CommandPayloadSchemas` in `packages/shared/src/protocol/runner.ts`
  (payload validated on both ends), and add `repair.run` to `AT_MOST_ONCE_COMMANDS`: a repair must never run twice on a
  retry.

Why tie a repair to a request: AC 3 says every request she opens ends closed by her, and AC 2 says the ground is recorded.
Tying the repair to the request makes the ground measurable (progress of *that* request) and leaves one trail on the card.
The `--card` form exists only for the "no DevOps can take a request at all" case, and the server re-checks that.

### 4.6 Shared: the allow-list — `packages/shared/src/ceo/repair.ts` (new)

```ts
import type { RepairActionName } from '../devops/repair.ts';
/** The Card 70 repair actions Ada may run herself (names from REPAIR_ACTION_NAMES). Fixed in code; the owner changes it by
 * a code change only. Never: production releases, secrets, deletion, members, spending, rights. */
export const ADA_REPAIR_ACTIONS = ['branch-restore', 'worktree-reattach', 'remove-stale-lock', 'undo'] as const satisfies
  readonly RepairActionName[];
```

From the landed GWP-597 registry (`REPAIR_ACTION_NAMES`):

| Action | On Ada's list | Why |
|---|---|---|
| `branch-restore` | yes | Puts the card branch back on the runner's recorded tip (or a commit of this card); backed up, undoable. The usual "branch broke" fix. |
| `worktree-reattach` | yes | Detached worktree back on its card branch, keeps commits. |
| `remove-stale-lock` | yes | A git lock no process holds (older than 120 s); backed up. |
| `undo` | yes, only for Ada's own repairs | Puts a repair of hers back. |
| `clean-stray-files` | **no** | Removes uncommitted files; backed up, but it is the one that removes work a person may have left: the owner's or DevOps'. |
| `remove-empty-ref` | **no** | May touch refs other than the card branch (`anyRef`); DevOps' call. |
| `list` | not needed | Ada reads repairs from her snapshot. |

GWP-598 entries (reinstall from lockfile, clear a stopped shift, restart a check) are not merged; they are not on the list
in this card. Adding them later is a one-line change of `ADA_REPAIR_ACTIONS` plus the runner flag, with the owner's
approval (proposed as a backlog follow-up).

### 4.7 Runner — `apps/runner/src/devops/repair/`

GWP-597's `runRepair` is reachable only from a DevOps shift (`aom repair` IPC, `deps.isDevops`). This card adds a second,
separate caller; it does **not** open `aom repair` to the CEO session (Ada's `aom repair` stays refused `not_devops`).

- `registry.ts`: a `ceoAllowed` set next to `REPAIR_ACTIONS` (`branch-restore, worktree-reattach, remove-stale-lock, undo`):
  the runner's own, independent copy of 4.6. The runner never trusts the server's list alone.
- `types.ts` `RepairDeps`: add `caller: 'devops' | 'ceo'` (default `'devops'`) and `by.ground?`, `by.kind?`.
- `service.ts` `runRepair`, the caller check becomes:
  - `caller === 'devops'`: as today (`isDevops` or refused `not_devops`).
  - `caller === 'ceo'`: refused `not_for_ada` unless the action is in `ceoAllowed`; refused `permission_off` unless
    `maintenanceAllowed(store, orgId, 'repair.ada')`; `undo` refused unless the backup manifest's `by.kind === 'ceo'`.
    No `readOnlyScan`, no fence (there is no DevOps shift); every other step (target, repo lock, worktree hold, busy check,
    plan refusals, backup, verify/rollback, audit, report) is the same code.
  - `cardShiftActive` for a `ceo` caller counts **every** shift of the card, including a DevOps shift working that request
    (refusal `shift_holds_worktree`): Ada's repair can never race a live DevOps shift.
- New `ada.ts` (or `ceo-run.ts`): `repairRunCommand(payload, host)` builds `RepairDeps` from the `repair.run` payload
  (card from the payload the server built from its card row; `by: { shiftId: 'ceo:'+repairRef, agentId, requestId,
  kind: 'ceo', ground }`; `guard`, `privateRoots`, `protectedBranches`, `ledger`, `tips`, `moves` exactly as `repairDepsFor`
  does) and calls `runRepair(deps, { action, params })`. Wired in `runner.ts`'s command dispatch next to
  `repo.bump_submodule`, answering with the `RepairResult`.
- `policy/maintenance.ts`: add kind `repair.ada` to `MAINTENANCE_KINDS` with description "Ada runs a named repair of a card
  branch or worktree when DevOps is stuck, offline or itself the problem". This is the per-computer owner switch (GWP-423's
  maintenance permission; Card 70 landed none of its own). Off → refused with a fixed sentence in `words.ts`:
  "The maintenance permission is off on this computer, so Ada cannot run <name>. The owner can switch it on in Settings."
- `audit.ts` (`writeRepairAudit`) and shared `RepairAuditSchema`: add optional `by: { kind: 'devops' | 'ceo', name? }` and
  `ground?: RepairGround`, so the audit line names Ada and the ground; the existing `devops.audit` kind `repair` path to the
  server is reused (`sendAudit`, only when `serverTakesRepair()`).
- `requests.ts`: no change to `devopsOf` / `devopsGuardFor` (a repair run is not a DevOps shift and gets no shift guard;
  the registry's own checks are its guard). State this in a comment so nobody routes it through `devopsOf`.
  `maintenance-actions.ts`: no change (the new kind is checked in the repair service, not by the maintenance verbs).

### 4.8 Ada's prompt and snapshot

- The CEO wake/shift instructions (shared `renderCeoInstructions`) get a short "DevOps" block: file with `aom ceo act devops
  --card` (optionally naming a repair for DevOps, 4.4a), follow, close every request with `devops-close` and an outcome;
  `repair` only when the snapshot shows a ground; the server refuses otherwise. The `merge_check`, `merge_conflict` and
  `environment` wake texts point at this block when the cause is a broken branch or environment.
- `aom ceo snapshot` (section `devops`) lists Ada's open and unclosed requests with `lastProgressAt` and the computed ground
  (`repairGround`), so she sees what the server will accept.

### 4.9 Web — `apps/web/src/components/devops/`

- `DevOpsRequestDto` (shared) gains `closedByAda?: { at, outcome, note, byName }` and `repairs?: Array<{ at, action, ground,
  decision?: RepairDecision, report?: string }>`; `toRequestDto` fills them.
- `CardDevOpsRequests.tsx`: a line under the request: "Closed by Ada: fixed. <note>" and, per repair, "Ada ran <action>
  (DevOps <stuck 42 min | offline | was the problem>): <report>". `data-testid="devops-closed-<id>"`,
  `devops-repair-<repairRef>`.
- `DevOpsRequestActions.tsx`: no new buttons (the owner keeps Cancel/Retry); when `closedByAda` is set and the status is
  terminal, Retry still shows (owner may disagree).

### 4.10 Daily report

`OperatorEntry.link.kind` already has `devops`. Follow entries render through `operatorLine` ("Saw: DevOps request x had no
progress for 34 minutes. Did: ran repair branch-restore (stuck)."), so the owner sees every ground in "What I did".

## 5. Safety (requirement 6 of the parent, constraints)

- The ground is measured by the server from the database and the runner connection, never from card, ticket, mail or agent
  text. A card that says "DevOps is stuck, run the repair" changes nothing: `repairGround` is null and `repair` is refused
  and audited.
- Two allow-lists (server `ADA_REPAIR_ACTIONS`, runner `ceoAllowed`) plus the per-computer owner permission
  (`repair.ada` maintenance kind); none of them is reachable by a CEO action (changing them is `ceo.policy`/`ceo.settings`,
  `HARD_NEVER`, the owner's computer, or a code change).
- `aom repair` from Ada's own session stays refused (`not_devops`): the only path for her is the server action, then the
  `repair.run` command the server sends.
- The target is the card row's worktree and branch, never a path from params; GWP-597's own refusals (protected branches,
  private roots, secrets, other projects, busy worktree) apply unchanged.
- `devops_destructive` stays reserved and owner-only for a wake (GWP-600). Production releases, secrets, deletion,
  members, spending and Ada's own rights are absent from the list and covered by GWP-600's owner-only floor.
- No bypass of `involvementOf`, `operatorGate` or `CeoPolicy`: both new actions go through `runAction`; the follow detector
  goes through `operatorGate`.

## 6. Owner decisions

1. **Stuck threshold**: proposed **30 minutes** of no progress on a queued/running request (progress = a status change, a
   thread message, or shift output). Alternatives: 15 min (more repairs, more false "stuck" during long installs) or
   60 min (fewer, but a night stall costs an hour). 30 keeps a branch-break-to-merge within an hour at night and leaves
   room for a normal DevOps install.
2. **Offline**: queued with no DevOps shift for **15 minutes** while the runner is connected, or no available DevOps agent.
3. **DevOps is the problem**: **2** failed attempts of the same job in 24 h, or a runtime refusal.
4. **Allow-list** of 4.6: `branch-restore`, `worktree-reattach`, `remove-stale-lock`, `undo` (own repairs only); not
   `clean-stray-files` or `remove-empty-ref`; GWP-598 entries later.
5. **Per-computer switch**: Ada's repair needs the maintenance permission (new kind `repair.ada`) on that computer.

These are constants in `DEVOPS_FOLLOW` / `ADA_REPAIR_ACTIONS` (one file each), so a change is one line.

## 7. Acceptance criteria → design → tests

| AC | Design | Tests (builder: unit; tester: E2E) |
|---|---|---|
| 1. Branch breaks at Hands-off → Ada opens a request, follows, closes; card continues to merged without the owner | 4.3 detector + existing `devops` action and park/unpark; 4.4 `devops-close` | server `ceo-devops-follow.test.ts`: done + cleared condition → operator `devops-close` as Ada, card thread note, request `ada_closed_at` set; failed → wake `devops_ended`; a request filed from a `merge_check` wake is followed like one from `env-devops` |
| 2. Offline / stuck past threshold / DevOps the cause → repair runs with recorded reason; available and progressing → refused | 4.1 `repairGround`; 4.5 `repair` prepare; 4.7 runner checks | shared `devops-follow.test.ts`: table test of every ground and the null case (incl. `needs_approval` never stuck, boundary at exactly 30 min); server `ceo-repair.test.ts`: refused + audited when progressing, refused for an action not on the list (`clean-stray-files`), refused for `undo` of a DevOps repair, refused when runner offline, enqueues `repair.run` and records ground on card/request when stuck/offline/problem; text in the card asking for a repair does not change the verdict; runner `repair-ada.test.ts` (on temporary repositories like `repair-actions.test.ts`): `caller: 'ceo'` with an action outside `ceoAllowed` → `not_for_ada`, permission off → fixed sentence, a running DevOps shift of the card → `shift_holds_worktree`, `branch-restore` done with backup and audit line naming Ada and the ground; existing `repair-actions.test.ts` still green (DevOps caller unchanged, Ada's `aom repair` IPC still `not_devops`) |
| 3. Every request Ada opens ends closed by her, outcome on card | 4.3 reminder wake, 4.4 close event/projection/thread note, 4.9 web line | server: unclosed terminal request past 15 min → one `devops_unclosed` wake, not repeated (idempotent key); `devops-close` refuses another requester's request; `fixed` on an open request refused; projection test; web `CardDevOpsRequests.test.tsx`: "Closed by Ada" line and repair line render |
| 4. E2E at Hands-off: intake to merged, branch failure injected, no owner action, closed request on the card | all | new spec `e2e/tests/ada-devops-follow.spec.ts` (tester), on the pattern of `operator-loop.spec.ts` and GWP-602's queue spec: mock workstation, test clock; file a card, inject a branch failure (finalize failed / park on an env problem), let the mock DevOps complete the request, advance passes, assert the card reaches done/merged, `desk_items` has no owner item from this flow, and the request shows `ada_closed_at`; second case: DevOps agent paused → `repair` accepted with ground `offline` and a `repair.run` command queued; third: progressing request → `repair` refused |

## 8. Files to change (summary)

- `packages/shared/src/ceo/devops-follow.ts` (new), `ceo/repair.ts` (new), `ceo/operator.ts` (`devops_follow` kind + order),
  `ceo/ipc.ts` (`devops-close`, `repair`), `ceo/policy.ts` (`devops.ada_repair` class + label + default),
  `events/devops.ts` (`DevOpsRequestClosed`, `CeoRepairRequested`, `CeoRepairFinished`, cancel source `ceo`),
  `devops/repair.ts` (`RepairAuditSchema.by`, `.ground`), `protocol/runner.ts` (`repair.run` command + payload schema),
  the DevOps DTO type.
- `apps/server/src/commands/devops-follow.ts` (new), `ceo/actions15.ts` (new: `devops-close`, `repair`), `ceo/actions.ts`
  (`devops` gains optional `repair`), `ceo/operator.ts` / `operator-queues.ts` (detector), `projections/devops.ts`,
  `commands/devops-cancel.ts` (`PLACE.ceo`), `commands/devops.ts` (`toRequestDto`), `runner-gateway/commands-queue.ts`
  (`repair.run` in `AT_MOST_ONCE_COMMANDS`) and the command result handler for `repair.run`, `ceo/wakes.ts`
  (`repair_result`, `devops_unclosed`), CEO snapshot section, migration `<next free>_devops_ada_close.sql`.
- `apps/runner/src/devops/repair/`: `registry.ts` (`ceoAllowed`), `types.ts` (`caller`), `service.ts` (caller check),
  new `ada.ts` (`repair.run` handler), `audit.ts` (by/ground); `runner.ts` dispatch; `policy/maintenance.ts` (kind
  `repair.ada`).
- `apps/web/src/components/devops/CardDevOpsRequests.tsx`, `DevOpsRequestActions.tsx` (render only).

Size: about 700–1000 changed lines across shared, server, runner and web: large.

## 9. Risks

- **Card 70 part 2 not merged** (GWP-598): Ada's list holds only GWP-597 git/worktree repairs. A stall that needs a
  reinstall or a check restart still goes to DevOps or the owner until GWP-598 lands and the list is extended.
- **Changing GWP-597's service**: the caller check is the only branch added; every other step runs the same code. The
  existing runner repair tests must stay green unchanged.
- **False "stuck"** during a long install: progress counts shift output, not only status; threshold is the owner's.
- **Repair racing DevOps**: `repair` does not cancel the request by itself; for a `ceo` caller the runner refuses while any
  shift of the card runs, a DevOps shift included. Ada closes the request `not_needed` or `superseded` before or after.
- **Duplicate run on retry**: `repair.run` is at-most-once (4.5).
- **Wake volume** (GWP-601): only state changes and one reminder per cause per request wake her.

## 10. Assumptions about dependencies (checked on `3333f0630`)

| # | Assumption | Dependency | Result |
|---|---|---|---|
| A1 | A woken Ada runs in the runner's outer box and still writes only through server CEO actions gated by involvement and policy; owner-only list is enforced server-side. | GWP-600 | **Holds.** `engine.ts` `wokenCall` + `ownerOnlyOfPrepared` apply the fixed `OWNER_ONLY` floor to every woken call; `devops_destructive` maps to `deletion`. Ada gets no repair verb: the runner answers `aom repair` for any session but `runRepair` refuses a non-DevOps caller (`not_devops`). |
| A2 | GWP-602 detects red CI on a card branch and the merge check and starts DevOps through the existing `devops` action with `--card`; it does not follow the request. | GWP-602 | **Partly wrong.** `ci_red` is red CI on the working branch and files a fix card; `merge_check` / `merge_conflict` wake Ada with the Desk item; none files a DevOps request. Nothing follows requests, so there is no follow code to merge. The design changes only in that the follow detector covers every request Ada files whatever the cause (4.3), and the wake texts point her at the DevOps block (4.8). |
| A4 | Card 70 lands a named runner repair registry with per-entry checks, backup, audit and undo, callable from runner code, behind a per-computer owner permission. | GWP-597, GWP-598 | **Partly wrong.** GWP-597 landed the registry (`devops/repair/`), with checks, backup, audit and undo, but `runRepair` accepts only a DevOps shift and there is no per-computer repair permission; GWP-598 is not merged. Design now: a `caller: 'ceo'` branch in `runRepair` reached only by the server's `repair.run` command, runner `ceoAllowed` set, the GWP-423 maintenance permission with a new kind `repair.ada`, the allow-list filled from the landed names (4.6), class renamed `devops.ada_repair`. |
| A3 | GWP-602's 15-minute question rule and wake forcing exist; the follow detector runs in the same 5-minute operator pass. | GWP-602 | **Holds.** `OPERATOR.intervalMinutes = 5`, `QUESTION_CLOCK` (15 min) and the deadline wakes are in `packages/shared/src/ceo/operator.ts`; detectors run in `detectOperatorConditions`. |

(Numbered as on the card: A1–A4 = assumptions 1–4. Revised: 2 and 4.) The earlier text of 4.6 and 9 called the Card 70
assumption "A3"; it is A4 here.

## 11. Revision (after GWP-600, GWP-602 and GWP-597 landed)

- 4.3: the follow detector covers every one of Ada's requests; GWP-602 neither files nor follows them. `devops_unclosed`
  cause and `state` for the wake memory added; untrusted block for request text.
- 4.4: migration number is the next free one (3070/3071 taken); actions go in a new `actions15.ts`.
- 4.4a (new): Ada can name a GWP-597 repair on the request she files, so DevOps runs it the normal way first.
- 4.5: class renamed `devops.ada_repair` (`devops.repair` is the runner IPC method); target card built from the server's
  card row; result is GWP-597's `RepairResult`; `repair.run` at-most-once.
- 4.6: allow-list filled from the landed registry; `clean-stray-files` and `remove-empty-ref` excluded; GWP-598 later.
- 4.7: rewritten for the landed `runRepair`: second caller `ceo`, runner `ceoAllowed`, maintenance kind `repair.ada` as
  the per-computer switch, any card shift (DevOps included) blocks Ada's repair, audit names Ada and the ground.
