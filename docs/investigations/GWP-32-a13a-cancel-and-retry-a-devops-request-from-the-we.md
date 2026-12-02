# Cancel and retry a DevOps request from the web app (design)

## The question

A DevOps request that is held on the workstation (waiting for a local yes), waiting for an approval on the Desk or
queued can today only be ended with `guildwise-runner deny <id>` / `guildwise-runner devops deny <id>` in a terminal on
the workstation. A failed request cannot be retried at all. The owner's case (request 701eaef3a9, postgres-test
container): the problem was already fixed on the host, but every new shift of the request asked again ("held
devops.task 701eaef3a9 still waits for your yes (the same request, a new shift)") and the held shift kept the DevOps
engineer's only slot, so the next environment step (Chromium for the testers) waited behind it.

This card adds **Cancel** and **Retry** in the web app (card page, Desk item, DevOps requests list, approvals page),
makes the terminal deny end in the same server state as a web cancel, and updates the hold texts. The
head-of-line fix (GWP-33) and "re-check before running, close as no longer needed" (GWP-34) are separate cards in the
same group; this design gives GWP-34 the close path it reuses (see "Hand-over to GWP-33 and GWP-34").

## Findings (how it works today)

### Server

- `devops_requests.status` is `queued | running | needs_approval | done | failed`
  (`packages/shared/src/events/devops.ts` `DevOpsRequestStatus`, DB CHECK in `apps/server/migrations/0301_devops.sql`).
  There is no `cancelled`.
- Projection `apps/server/src/projections/devops.ts`: `DevOpsShiftDispatched` sets `running` + `shift_id`;
  `DevOpsApprovalNeeded` sets `needs_approval` (shift cleared); `DevOpsApprovalResolved` sets `queued` or `failed`;
  `DevOpsRequestRequeued` sets `queued`; `DevOpsRequestCompleted` sets `done|failed`.
- Dispatcher `apps/server/src/dispatcher/devops.ts` `devopsPass`: dispatches only `queued` requests, at most one open
  DevOps shift per engineer (plus the express slot). It commits `DevOpsShiftDispatched`, **then** awaits
  `buildDevopsShiftStart` and sends `shift.start` (a cancel can commit between the two: race to cover).
- A shift the runner holds is, for the server, an accepted (`shift.accepted`), open DevOps shift: request `running`.
  It occupies the engineer's slot until it ends. When the reaper ends it (timeout/lost), `devopsShiftEndEvents`
  (`apps/server/src/commands/devops.ts:1267`) **re-queues** the request; the next dispatch reaches the runner, which
  finds the same held item and logs "still waits for your yes (the same request, a new shift)". That is the loop the
  owner saw.
- A local deny: runner `refuseHeld` -> `supervisor.refuseStart(..., {refusedLocally: true})` -> `shift.rejected
  refusedLocally` -> `applyShiftRejected` -> `endDevopsShift(..., {refusedLocally})` -> `DevOpsRequestCompleted failed`
  "Refused on the workstation: denied on the workstation. The request is closed; ask again if it is still needed."
  If the server shift was already ended (re-queued between shifts), the rejection is ignored (`applyShiftRejected`
  returns on `status = 'ended'`) and the request stays `queued`.
- Rights: `resolveDevOpsApprovalIn` accepts the workstation's own user or an Owner/Admin of the request's organization
  (G-Q8: approving needs both parties; **rejecting needs either one**). `VISIBLE_SQL` (list/get) is the same set.
  Callers outside it get 404 today.
- Desk items about a request: (1) the approval item (`kind 'approval'`, `subkind 'devops'`, raised with
  `context.requestId`; the switch variant also has `data.requestId`); (2) the held-item notice
  `workstation_local_step` keyed `local_step:<ws>:held:<heldId>` (raised by `syncLocalStepNotices` from
  `approvals.held`), which carries `data.command` and `data.denyCommand` but no request id.
- Durable server -> runner commands: `enqueueRunnerCommand(tx, ws, name, payload)` + `deliver(ctx, [ws])`
  (`apps/server/src/runner-gateway/commands-queue.ts`), delivered on reconnect, answered with `command.result`. Model:
  `requestSessionCancel` in `apps/server/src/commands/integrations.ts:779`.
- `applyShiftEnded` and `applyShiftRejected` are idempotent for a shift the server already ended (usage is recorded
  once). `devopsRetireEvents` already appends `ShiftEnded` server-side for open DevOps shifts.

### Runner

- `Approvals` (`apps/runner/src/policy/approvals.ts`) keeps one held item per request (`requestKey devops:<requestId>`,
  `requestKeyOf`), on disk under `<policy dir>/held/` (survives restarts), publishes `approvals.held` (full list) on
  change and ticks every 2 s. `withdraw(match, why)` drops held items (used for `shift.stop` by shift id and for
  `chat.cancel`). Approve/deny are written by the CLI or the local Approvals page (`HeldStore.decide`), the tick acts.
- `runner.ts` `startShiftGated` routes DevOps starts (`routeDevopsShift`), `holdDevopsShift` holds and sends
  `shift.accepted`. `refusedRequests: Map<requestId, time>` refuses a request denied locally for 24 h
  ("refused on this workstation earlier") and blocks the B1 cross-request adoption.
- `shift.stop` -> `approvals.withdraw` by **shift id** + `supervisor.handleStop` (returns at once for a shift that is
  only held, so nothing is reported back).
- R2 remembered yes (`approved-requests.ts`): an exact job approved locally runs outside the box without a hold when
  the same request (same id) is sent again; `approved().drop(requestId)` forgets it.
- CLI `deny` (`apps/runner/src/policy/cli.ts:230`) and the local Approvals page `held.deny`
  (`apps/runner/src/window/api.ts:418`) both end in `HeldStore.decide(id, 'denied')`.

### Web

- DevOps requests list: `apps/web/src/components/DevOpsPanel.tsx` (`RequestRow`, `RequestThread`, on the Workstations
  page), hooks in `apps/web/src/api/queries/devops.ts`.
- Desk: `apps/web/src/pages/Desk.tsx` (devops approval items, `DevopsSwitchBlock`, local-step notices with
  `LocalCommand`).
- Approvals page: `apps/web/src/pages/WorkstationApprovals.tsx` (`HeldRow`), fed by the runner's last `approvals.held`
  (`ApprovalItemDto` = `HeldItem` + `passkeyApprovable`). (`apps/web/src/api/queries/approval.ts` is the *card*
  approval step and is not involved.)
- Card page `CardDetail.tsx` lists no DevOps requests today (only "Ask DevOps" and the parked/waiting banner).

## Options compared

### A. What "Retry" creates

| | A1. Same request, new attempt (chosen) | A2. New request row linked by `retryOf` |
|---|---|---|
| Matches the card text ("new shift for the same request") | yes | no (a new request) |
| Card parked on the request, Desk links, thread | unchanged, history continues in the same thread | must be moved to the new id |
| Request folder on the workstation | reused (the work of earlier attempts stays) | new, empty |
| Runner refusal memory (`refusedRequests`, the new cancel memory) | needs an attempt number to let a retry through | no conflict |
| R2 remembered yes | must be dropped so a retry asks again | the B1 cross-request adoption could still run it outside without a new yes |

A1 is chosen. The runner learns the attempt from a new `devops.attempt` field on the shift start.

### B. How the cancel reaches the runner

| | B1. `shift.stop` only | B2. new live message | B3. durable runner command `devops.cancel` (chosen) + `shift.stop` |
|---|---|---|---|
| Works when the request has no open shift (queued between shifts, after a restart) | no (matches by shift id) | yes | yes |
| Survives the runner being offline | no | no | yes (`runner_commands` queue) |
| Older runners | yes | ignored | the command fails harmlessly; the extra `shift.stop` still withdraws by shift id |

B3: one command keyed by **request id**, enqueued in the same transaction as the cancel, plus a `shift.stop` for the
open shift (backward compatible). The runner also refuses a late `shift.start` of a cancelled attempt (the dispatch race).

### C. Who ends the open shift

The server appends `ShiftEnded` (outcome `stopped`) for the request's open shift inside the cancel transaction, as
`devopsRetireEvents` already does. The engineer's slot is free at once (no wait for the runner, which for a held shift
never reports), and the runner's later `shift.ended`/`shift.rejected` for it is absorbed by the existing idempotency.
Because the request is no longer `running`, `devopsShiftEndEvents` adds nothing (no re-queue).

## Design

### 1. Data model (shared + migration)

- `packages/shared/src/events/devops.ts`:
  - `DevOpsRequestStatus` gains `'cancelled'`. Add and export
    `DEVOPS_REQUEST_TERMINAL = ['done', 'failed', 'cancelled'] as const` and `DEVOPS_REQUEST_OPEN = ['queued', 'running', 'needs_approval'] as const`.
  - `DevOpsCancelSource = z.enum(['card', 'desk', 'list', 'approvals', 'workstation', 'devops'])` (`devops` is for GWP-34).
  - New event `DevOpsRequestCancelled`:
    ```ts
    defineEvent('DevOpsRequestCancelled', z.object({
      requestId: Id,
      by: z.object({ kind: z.enum(['user', 'workstation', 'system']), userId: Id.optional(), name: z.string().max(200) }),
      source: DevOpsCancelSource,
      /** GWP-34 uses 'no_longer_needed'; a person's cancel leaves it out. */
      reason: z.enum(['no_longer_needed']).optional(),
      note: z.string().max(2000).optional(),
    }))
    ```
  - New event `DevOpsRequestRetried`: `{ requestId: Id, by: Id, byName: z.string().max(200), source: DevOpsCancelSource, attempt: z.number().int().min(2) }`.
- Migration `apps/server/migrations/30xx_devops_cancel_retry.sql` (next free number; 3028 at the time of writing):
  ```sql
  ALTER TABLE devops_requests DROP CONSTRAINT IF EXISTS devops_requests_status_check;
  ALTER TABLE devops_requests ADD CONSTRAINT devops_requests_status_check
    CHECK (status IN ('queued','running','needs_approval','done','failed','cancelled'));
  ALTER TABLE devops_requests
    ADD COLUMN attempt integer NOT NULL DEFAULT 1,
    ADD COLUMN cancelled_at timestamptz,
    ADD COLUMN cancelled_by_kind text,
    ADD COLUMN cancelled_by_id uuid,
    ADD COLUMN cancelled_by_name text,
    ADD COLUMN cancel_source text;
  ```
  Check the real name of the constraint in a dev DB first (Postgres names an inline column CHECK `devops_requests_status_check`).
- Projection (`projections/devops.ts`):
  - `DevOpsRequestCancelled`: `status='cancelled', shift_id=NULL, result_summary=<"Cancelled by X" | "Closed: no longer needed">,
    cancelled_* = ..., approval = approval || {"resolution": "cancelled"}` when an approval was open (keep the rest of the approval for the record), `updated_at`.
  - `DevOpsRequestRetried`: `status='queued', attempt=$attempt, shift_id=NULL, approval=NULL, result_summary=NULL,
    cancelled_*=NULL`. Clearing `approval` is what keeps a retry from carrying an earlier server-side approval into the
    next shift start (never auto-approve). The history stays in the thread and the event stream.
- `DevOpsRequestDto` (`packages/shared/src/api/devops.ts`) gains:
  ```ts
  attempt: z.number().int().min(1).default(1),
  cancelled: z.object({ byName: z.string(), at: IsoTime, source: DevOpsCancelSource, reason: z.string().nullable() }).nullable().default(null),
  /** The runner reports this request as held for a local yes right now (live, from approvals.held). */
  held: z.boolean().default(false),
  /** What the viewer may do (server-computed: status and rights; the web only reads it). */
  actions: z.object({ cancel: z.boolean(), retry: z.boolean(), retryBlocked: z.string().nullable() }),
  ```
  The `approval.resolution` enum accepts `'cancelled'` too. `DevOpsRequestsQuerySchema` gains `cardId: z.uuid().optional()`.
- `CancelDevOpsRequestSchema = z.object({ source: z.enum(['card','desk','list','approvals']), note: z.string().max(2000).optional() })`,
  `RetryDevOpsRequestSchema = z.object({ source: z.enum(['card','desk','list','approvals']) })`,
  `DevOpsRequestActionResponseSchema = z.object({ request: DevOpsRequestDtoSchema, changed: z.boolean(), message: z.string() })`.
- Protocol (`packages/shared/src/protocol/runner.ts` / `security.ts`):
  - `RunnerCommandNameSchema` + `CommandPayloadSchemas['devops.cancel'] = z.object({ requestId: z.uuid(), attempt: z.number().int().min(1), by: z.string().max(200), shiftId: z.uuid().optional() })`.
  - `DevopsShiftSchema` gains `attempt: z.number().int().min(1).optional()` (absent = 1).
  - `HeldItemSchema` gains `requestId: z.uuid().optional()` (the DevOps request of a held shift start).
  - `shift.rejected` gains `cancelled: z.literal(true).optional()` and `requestId: z.uuid().optional()` (a local deny of a held DevOps request).
- `packages/shared/src/api/desk.ts` desk data gains `devopsRequestId: z.uuid().optional()` (do not reuse `requestId`: offline forms use it).

### 2. Server

New file `apps/server/src/commands/devops-cancel.ts` (devops.ts is already 1,400 lines):

```ts
/** Rights: the workstation's user or an Owner/Admin of the request's organization (as for rejecting an approval). */
async function loadForAction(tx, user, id): Promise<{ r: Row; isWsUser: boolean; isManager: boolean }> {
  const r = await one(tx, `SELECT r.*, w.user_id AS ws_user_id, w.name AS ws_name FROM devops_requests r
                            JOIN workstations w ON w.id = r.workstation_id WHERE r.id=$1 FOR UPDATE OF r`, [id]);
  if (!r) throw notFound('request not found');
  const role = await orgRoleOf(tx, user.id, r.org_id);
  const isWsUser = r.ws_user_id === user.id, isManager = isOrgManager({ orgRole: role });
  if (!isWsUser && !isManager) {
    if (role) throw forbidden('only the workstation\'s user or an Owner or Admin can cancel or retry this DevOps request');
    throw notFound('request not found'); // no leak to people outside the organization
  }
  return { r, isWsUser, isManager };
}

/** The close path (also GWP-34's "no longer needed" and the terminal deny). Inside the caller's append transaction. */
export async function cancelDevopsRequestIn(ctx, tx, r: Row, by: CancelBy, source, opts: { reason?: 'no_longer_needed'; note?: string; answeredBy?: string }): Promise<AppendInput[]>
```

`cancelDevopsRequestIn` (status must be one of `DEVOPS_REQUEST_OPEN`; the caller checks):
1. `DevOpsRequestCancelled` on `streamId.thread(r.id)`.
2. A system thread message: `Cancelled by <name> (<from the Desk | from the card page | from the DevOps requests list | from the Approvals page | on the workstation with guildwise-runner deny>). Nothing more runs for this request; Retry asks again.` (GWP-34: `Closed by the DevOps engineer: no longer needed (<why>).`). System kind, so it never enters the runner's R2 job key.
3. When `r.card_id`: a system `cardMessage` on the card with the same sentence and the request summary (so the card thread shows "cancelled by <user>").
4. When the request has an open shift (`r.shift_id` and the shift is not `ended`): `ShiftEnded` (outcome `stopped`, zero usage) for it, built like `devopsRetireEvents`; after commit, `ctx.services.gateway.stopShift(ws, shiftId, 'manager')` (older runners withdraw by shift id; a running session stops).
5. Close the open approval Desk item (`closeDeskItemIn(ctx, tx, ap.deskItemId, {userId}, 'acknowledged', sentence)`), and close the open held-item notices of this request: `desk_items WHERE subkind = workstation_local_step AND status='open' AND data->>'devopsRequestId' = r.id`, answered by the canceller, so `reconcile(..., keepOwnerClosed)` keeps them closed if the runner republishes before it processed the cancel.
6. `enqueueRunnerCommand(tx, r.workstation_id, 'devops.cancel', { requestId, attempt: r.attempt, by: name, shiftId? })`; after commit `deliver(ctx, [ws])` and `ctx.services.dispatcher.trigger()` (the freed slot is used at once).

`cancelDevOpsRequest(ctx, user, id, { source, note })` (web):
- `loadForAction`; a request already in `DEVOPS_REQUEST_TERMINAL` returns `{ changed: false, message: 'This request is already cancelled (by X).' | '... already done.' | '... already failed.' }` with 200 (idempotent no-op, not an error).
- Otherwise `cancelDevopsRequestIn` with `by = { kind: 'user', userId, name: user.displayName }`.
- Returns `{ request, changed: true, message: 'Cancelled. The workstation drops it.' }`.
- No step-up (it approves nothing, like a rejection).

`retryDevOpsRequest(ctx, user, id, { source })`:
- `loadForAction`; status must be `failed` or `cancelled`, else 409 `not_retryable` ("Only a failed or cancelled request can be retried; this one is <status>").
- Refuse with 409 and a clear reason (these also drive `actions.retryBlocked`): the request's DevOps engineer is no longer active or the workstation is not active ("ask again from the workstation's page"); `origin = 'conflict'` (the card's conflict flow starts its own attempts); a request linked to a `run_environments` row ("use Try again on the environment"); a hygiene request (it is scheduled; "Run hygiene now" exists).
- Events: `DevOpsRequestRetried { attempt: r.attempt + 1 }`, a system thread message `Retried by <name> from <place>: attempt N. Nothing was approved by the retry; anything that needs a yes is asked again.`, and a card message when `card_id`. `dispatcher.trigger()`.
- No step-up.

Deny parity (`apps/server/src/commands/shifts.ts` `applyShiftRejected` and `devops.ts` `endDevopsShift`/`devopsShiftEndEvents`):
- `msg.cancelled === true` (a local deny): instead of `DevOpsRequestCompleted failed`, call `cancelDevopsRequestIn` with
  `by = { kind: 'workstation', userId: ws.user_id, name: <workstation user's display name> }`, `source 'workstation'`
  (no runner command and no `shift.stop` needed: the runner already dropped it; `ShiftEnded` with outcome `rejected` as today).
- When the shift is already ended but `msg.cancelled && msg.requestId` names a request of this workstation that is still open: cancel it the same way (the case where the server had re-queued between shifts).
- A refusal that is not a deny (24 h expiry, box broken) stays `failed` (Retry is offered).

Live state and DTO (`devops.ts` `REQUEST_SQL`/`toRequestDto`, `listDevOpsRequests`, `getDevOpsRequest`):
- Select `w.user_id AS ws_user_id` and `EXISTS (... org_members role IN ('owner','admin')) AS viewer_manager`; compute
  `actions.cancel = canAct && status in OPEN`, `actions.retry = canAct && status in ('failed','cancelled') && !retryBlocked`.
- `held` = `ctx.services.runners.get(ws)?.heldItems?.some(h => h.requestId === r.id || h.shiftId === r.shift_id)`.
- `listDevOpsRequests` filter `cardId`: `r.card_id = $x OR EXISTS (SELECT 1 FROM cards c WHERE c.id = $x AND c.parked_request_id = r.id)`.

Routes (`apps/server/src/routes/devops.ts`):
- `POST /api/devops/requests/:id/cancel` body `CancelDevOpsRequestSchema` -> `DevOpsRequestActionResponse`.
- `POST /api/devops/requests/:id/retry` body `RetryDevOpsRequestSchema` -> `DevOpsRequestActionResponse`.
- `GET /api/devops/requests?cardId=`.

Held items and notices (`runner-gateway/handlers.ts` `approvalsHeld`/`syncLocalSteps`, `workstation-notices.ts`):
- Each held entry gets `devopsRequestId = h.requestId ?? (SELECT id FROM devops_requests WHERE shift_id = h.shiftId)`, put into the notice `data`.
- Leftovers: for a held item whose request is `cancelled` on the server, enqueue `devops.cancel` again (at most once per connection and request: a `Set` on `RunnerConn`). This covers a runner that was offline or restarted with an old held file, so no "still waits" line ever comes back.
- `raiseDeskItem` for both devops approval items (`devops.ts:1148` and `:1213`) adds `data.devopsRequestId: req.id`.
- `buildDevopsShiftStart` (`runner-gateway/brief.ts`) adds `devops.attempt: req.attempt` when > 1.

Every place that treats a finished request as `done|failed` must include `cancelled` (use the shared constants):
`dispatcher/bottleneck.ts:31` and `:79` (a card parked on a cancelled request is unparked like a failed one),
`dispatcher/regression-loop.ts:234/247`, `commands/runs.ts:1352`, `commands/question-flow.ts:688`, `ceo/gateway.ts:503`,
and review the readers of `status === 'failed'` (`setup-proposals.ts:86`, `phase-followups.ts:469`, `ceo/diagnostics.ts:205`).
`grep -rn "devops_requests" apps/server/src | grep -n "status"` finds the rest; `IN ('queued','running','needs_approval')` sites stay correct.

### 3. Runner

`runner.ts`:
- `private cancelledRequests = new Map<string, { attempt: number; by: string; at: number }>()` (bounded at 1,000 like `refusedRequests`).
- `refusedRequests` stores `{ at, attempt }` so a retry (higher attempt) after a deny is held again instead of refused as "refused on this workstation earlier".
- Command `devops.cancel` (`gateCommand` returns `run`: it is not in `ALWAYS_HELD`; keep it that way and add a gate test) -> `cancelDevopsRequest(p)`:
  1. `cancelledRequests.set(p.requestId, { attempt: p.attempt, by: p.by, at })`.
  2. `approvals.withdrawRequest(p.requestId, \`cancelled by ${p.by}\`)` (new method: `withdraw(r => requestKeyOf(r) === 'devops:' + id, why)`; log line `held devops.task <id> withdrawn: cancelled by <by>`), and `approvals.clearStep('devops.ceiling:' + id)`.
  3. `approved().drop(p.requestId)` (a retry never runs on a remembered yes).
  4. An active shift of that request (the lookup `busyRequest` uses) -> `supervisor.handleStop(shiftId, 'manager')`, logged `DevOps request <id8> cancelled by <by>: stopping shift <id8>`.
  5. `command.result ok { dropped, stopped }`. Idempotent: a second command does nothing.
- `startShiftGated`, before routing a DevOps start: if `cancelledRequests` has the request and `(msg.devops.attempt ?? 1) <= entry.attempt` -> `supervisor.refuseStart(msg.shiftId, \`cancelled by ${entry.by}\`)` and return (covers the dispatch race; the server ignores the rejection of an ended shift). A higher attempt deletes the entry and drops R2 entries of the request recorded at a lower attempt (`approved().ofRequest(id)` bodies carry `devops.attempt`; absent = 1).
- `execute` of an approved held item (`runApproved`): refuse when its request is in `cancelledRequests` (an approval racing a cancel).
- `refuseHeld` on a **deny** (`r.state === 'denied'`, not expiry): send `shift.rejected` with `refusedLocally: true, cancelled: true, requestId`. Pass the cause from `Approvals.tick` (`deps.refuse(r, reason, { denied: true })`).

`policy/approvals.ts`:
- `publish` adds `requestId` to each held DevOps shift start (`requestKeyOf`).
- Hold texts: for a held `devops.task`/`devops.request`, `holdLine` reads
  `held devops.task <id>: <summary>. To approve, run on this computer: <approve cmd> (or open Approvals on this computer: http://127.0.0.1:<port>/). Not needed any more? Press Cancel on the request in Guildwise (Desk, card or Workstations page), or run on this computer: <deny cmd>`.
  The "still waits for your yes" line ends with the same "Not needed any more? ..." sentence.
- Held notice sentence (`packages/shared/src/security/local-steps.ts` `LOCAL_STEP_TEXT.held`): add "Not needed any more? Press **Cancel** on this item, or run the deny command shown here on that computer." (the Desk shows `denyCommand` already).
- `blockedText` / the approval Desk texts in `devops.ts` ("If you do not want this, reject the request here.") become "If you do not want this, press Cancel (or Reject) here." and the refusal text in `devopsShiftEndEvents` ("ask again if it is still needed") becomes "press Retry on the request if it is still needed".

The terminal routes stay: `guildwise-runner deny <id>`, `guildwise-runner devops deny <id>` and the local Approvals page Deny all go through `HeldStore.decide('denied')` and now end in `cancelled` on the server.

### 4. Web

- `apps/web/src/api/queries/devops.ts`: `useDevOpsRequests({ workstationId?, cardId? })` (keep the old signature working), `useCancelDevOpsRequest()`, `useRetryDevOpsRequest()` (invalidate `['devops']`, `['desk']`, `['card']`, the workstation approvals query and `['board']`).
- New `apps/web/src/components/devops/DevOpsRequestActions.tsx`: `({ request, source })` or `({ requestId, source })` (then it loads `useDevOpsRequest`; a 404/403 renders nothing). Shows **Cancel** when `actions.cancel` (with `ConfirmDialog`: "Cancel this DevOps request? The workstation drops it and nothing more runs for it. You can retry it later.") and **Retry** when `actions.retry`; `retryBlocked` is shown as a hint; the server `message` after a no-op is shown as a status line. Test ids `devops-cancel-<id>`, `devops-retry-<id>`.
- The four places, all with the same component:
  1. Card page `CardDetail.tsx`: a "DevOps requests" section (only when the list for the card is not empty): summary, status badge, "held on <workstation>" when `held`, "Cancelled by X" line, actions with `source 'card'`.
  2. Desk `Desk.tsx`: any item with `data.devopsRequestId` (the devops approval item and the held-item notice) renders the actions with `source 'desk'`.
  3. DevOps requests list `DevOpsPanel.tsx` `RequestRow`/`RequestThread`: actions with `source 'list'`; `STATUS_LABEL`/`TONE` add `cancelled` ("Cancelled", neutral); show "Cancelled by X, <time>" and "Attempt N".
  4. Approvals page `WorkstationApprovals.tsx` `HeldRow`: when `item.requestId`, actions with `source 'approvals'` next to the local command.
- Other readers of `DevOpsRequestDto['status']` (TypeScript will flag the `Record<status, ...>` maps): `FixWithDevOps.tsx` and its labels ("Cancelled" + **Fix again**), environment and setup panels.

### 5. Docs

- `docs/USER-GUIDE.md` "Held items and approvals" (around line 388) and the DevOps requests part: how to Cancel (the four places, who may, what happens on the workstation, `guildwise-runner deny <id>` as the terminal route that does the same) and Retry (failed or cancelled, same request, asked again if it needs a yes).
- `docs/RUNNER.md` (around line 930): the deny now shows as "cancelled on the workstation" in Guildwise; the `devops.cancel` command.

## Acceptance criteria -> design

| Acceptance criterion | Where |
|---|---|
| Cancel from the Desk sets `cancelled` with the user's name, closes the Desk item, the runner drops the hold within one poll, no further "still waits" | `cancelDevopsRequestIn` (event, desk items closed, `ShiftEnded`, `devops.cancel` command delivered at once); runner `withdrawRequest` (publishes at once); `cancelledRequests` refuses later starts; dispatcher never dispatches `cancelled`; leftover reconcile in `approvalsHeld` |
| Same in all four places | one server command, one `DevOpsRequestActions` component, `source` only differs |
| Waiting shift ends with "cancelled by <user>" in the card thread and the DevOps log | thread message + card message in `cancelDevopsRequestIn`; runner log lines `withdrawn: cancelled by <user>` / `stopping shift` |
| Retry starts a new shift for the same request, linked, original keeps its history | A1: `DevOpsRequestRetried` -> `queued`, `attempt+1`, same id/thread/card; thread keeps every message |
| Retry never auto-approves | projection clears `approval`; runner drops R2 entries on cancel and on a higher attempt; `refusedRequests` by attempt; a held route still holds |
| `devops deny` still works, same server state | `shift.rejected cancelled` -> `cancelDevopsRequestIn` (`by` workstation user, source `workstation`) |
| Hold/refusal texts mention the web Cancel and the terminal command | `holdLine`, "still waits" line, `LOCAL_STEP_TEXT.held`, approval Desk texts, refusal text |
| No rights: no buttons, 403 if called directly | `actions` computed server-side; `loadForAction` 403 for members, 404 for outsiders |
| Automated tests | see test plan below |

## Test plan for the builder (unit level)

Server (`apps/server/test`, the existing devops command test style):
- cancel: rights (workstation user ok; Owner/Admin ok; member 403; outsider 404), each open status (`queued`,
  `running` with an open shift -> `ShiftEnded stopped` and the slot free, `needs_approval` -> Desk item closed), the
  second cancel is a 200 no-op with the message, `devops.cancel` enqueued with the attempt, held notice closed and not
  re-raised by a later `approvals.held` that still lists the item, card message written, a parked card unparks.
- retry: only `failed`/`cancelled`; `attempt` + 1, `approval` cleared, `queued`, the next `buildDevopsShiftStart` carries `devops.attempt` and no approved commands; refused cases (conflict, run environment, engineer gone).
- deny parity: `shift.rejected { refusedLocally, cancelled, requestId }` gives the same row state as a web cancel (status, `cancelled_by_name` = workstation user, Desk item closed), also when the shift was already ended.
- DTO `actions` per status and role; `cardId` filter.

Runner (`apps/runner/test`):
- `devops.cancel` withdraws the held item of the request (by request id, also when the held replay names another shift), logs `cancelled by <user>`, drops R2, stops an active shift, is idempotent; `gateCommand('devops.cancel')` is `run`.
- A `shift.start` of a cancelled attempt is refused with `cancelled by <user>`; attempt + 1 is routed normally and, when it needs a yes, held again (no "refused earlier").
- A deny sends `shift.rejected` with `cancelled` and `requestId`; an expiry does not.
- `holdLine` and the "still waits" line contain the Cancel sentence and the deny command; `publish` includes `requestId`.

Web (`apps/web/src/test`): `DevOpsRequestActions` shows Cancel for open, Retry for failed/cancelled, nothing when `actions` is false; the no-op message shows; the Desk, card page, list and approvals page render it.

E2E (testers, if the environment allows): `e2e/tests/devops.spec.ts` can gain cancel/retry from the list. UAT as in the card.

## Risks

- **Dispatch race**: `shift.start` is sent after the dispatch committed; a cancel can commit in between. Covered by the runner's `cancelledRequests` check and the server's idempotent handling of a rejection for an ended shift.
- **Server ends a shift that is really running**: the runner keeps working until `shift.stop`/`devops.cancel` arrives (immediately when connected). Its reports are refused (shift ended) and its usage is recorded once by `applyShiftEnded`.
- **Older runner**: `devops.cancel` fails as an unknown command (harmless); `shift.stop` still withdraws the held item by shift id. The server state is right either way.
- **Status enum change** ripples through server SQL and web maps; TypeScript catches the web maps, the SQL sites are listed above.
- **Migration number**: other cards may take 3028; use the next free number at build time.
- **Size**: server, runner, shared protocol, web (four places), migration and docs: well over 200 lines. Recorded as large.

## Hand-over to GWP-33 and GWP-34

- GWP-33 (no head-of-line blocking) works in `dispatcher/devops.ts` `devopsLane`/`openDevopsShifts`: a shift the runner holds should not count as an open slot. This card already frees the slot on cancel; the `held` flag on the DTO (from `approvals.held`) is the signal GWP-33 can reuse server-side.
- GWP-34 (re-check, close as no longer needed) should call `cancelDevopsRequestIn` with `by { kind: 'system', name: <DevOps engineer> }`, `source 'devops'`, `reason 'no_longer_needed'`, so the status, Desk items, runner drop and texts are the same. GWP-34 therefore builds on this card; the group order (32, 33, 34) already gives that.
