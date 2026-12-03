# DevOps re-checks a held request before running it and closes it when it is no longer needed (design)

## The question

DevOps request 701eaef3a9 asked for Docker access to recreate `postgres-test` with a larger `--shm-size`. The test
Postgres had already been fixed on the host (~02:15, owner: "This has been fixed. Just rerun the test"), yet the request
was held at 03:06 and was asked again in every new shift ("held devops.task 701eaef3a9 still waits for your yes (the
same request, a new shift)" at 03:56, 04:06, 04:42 ...).

The card asks for this: before a held request runs (after the yes, or when it is picked up again), DevOps checks
whether it is still needed. If it is not, DevOps closes it as **no longer needed**, with a one-line note on what it
checked, without asking anyone and without running the command. If it is still needed, nothing changes. A request closed
this way can be retried like a cancelled one (GWP-32).

## Findings

### How a "held" request comes back today

- A request shift from the server is routed on the runner (`apps/runner/src/runner.ts` `startShiftGated` ->
  `routeDevopsShift` in `apps/runner/src/policy/devops-route.ts`). Usually that route is **`box`**: an AI session in the
  safety box, with no click needed. When the session needs more (Docker, outside writes), it calls
  `aom devops-outside`. The session ends, and `Runner.holdOutside` holds the same `shift.start` as one `devops.task`
  (`holdDevopsShift` -> `Approvals.hold`, one item per request, key `devops:<requestId>`).
  On a computer without the box (`boxMissing`), the start is held at once (`heldTask`). No AI session runs first.
- Before GWP-33, a reconnect ended the held shift `lost` and re-queued the request; the next dispatch ran a new box
  session that asked `devops-outside` again ("still waits for your yes (the same request, a new shift)",
  `apps/runner/src/policy/approvals.ts`). That box session never checks whether the request is still needed.
- A local yes runs the held body outside the box (`runApproved`, `devopsMode: 'outside'`). That is again an AI session,
  and again it has no re-check step.
- A server-side approval (`needs_approval` -> Desk -> approved) re-queues the request with `devops.approval`. The next
  shift runs as a C2 resume outside the box, or in the box.

So in every path except "box missing", an AI session already runs right before the work is done or asked for again.
The re-check belongs in that session. The runner and the server cannot judge "is this still needed?" on their own,
because the request is free text.

### What GWP-33 changes (landed; why this card needs a held re-check session)

GWP-33 added `hello.heldShifts` (`packages/shared/src/protocol/runner.ts`, sent from `Approvals.heldShiftIds()`); the
server passes them to `reconcileDevops` (`runner-gateway/handlers.ts`), so a reconnect keeps held shifts open. A held
request is **no longer re-dispatched** while it waits. That fixes the loop, but it also removes the only moment a fresh
session looked at the request before the owner's yes. The request in the incident would now sit until someone approves
or cancels it. To close it "without asking", the runner must start a short **re-check session in the box** for a request
that has been held for a while. This needs no yes: the box is the no-click mode.

### What GWP-32 gives this card (landed; checked in the working branch)

- `apps/server/src/commands/devops-cancel.ts` `cancelDevopsRequestIn(ctx, tx, r, by, source, { reason?: 'no_longer_needed', note?, notifyRunner? })`
  is the one close path. It appends `DevOpsRequestCancelled` (with `reason` and `note`), adds a thread message and a card
  message (`cancelledSentence(by, source, reason)`; the note is **not** in the sentence yet), and ends the open shift
  (`ShiftEnded stopped`) plus `gateway.stopShift`. It also resolves the approval Desk item (via `switchItemOnLeave`) and
  the Desk items with `data.devopsRequestId` using the same sentence, enqueues the runner command `devops.cancel`
  `{requestId, attempt, by, shiftId?}`, and calls `dispatcher.trigger()`.
- Shared: status `cancelled`, `DevOpsCancelSource` including `'devops'`, `DevOpsRequestCancelled.reason:
  'no_longer_needed'` and `note` (max 2000), `DevopsShift.attempt` (absent = 1). Projection
  (`projections/devops.ts`): `result_summary = 'Closed: no longer needed'`, `cancel_reason`, `shift_id = NULL`.
  The request DTO carries `cancelled: {byName, at, source, reason}`.
- Runner: `devops.cancel` -> `Runner.cancelDevopsRequest` drops the held item by request id
  (`approvals.withdrawRequest(id, 'cancelled by <by>')`), forgets the remembered yes (`approved().drop`), records
  `cancelledRequests` (a late start of that attempt is refused in `refuseCancelledStart`) and stops the active shift of
  the request (`supervisor.devopsShiftOfRequest(id) ?? p.shiftId`).
- Retry (`retryDevOpsRequest`): `failed` or `cancelled` -> same request, `attempt + 1`. `retryBlockedReason` blocks
  conflict, hygiene and run-environment requests (plus a retired DevOps engineer or an inactive workstation, which are
  passing states, not request kinds).
- Web: `components/devops/DevOpsRequestActions.tsx` renders **only** the Cancel and Retry buttons (on the card page, the
  Desk, the DevOps requests list and the approvals page). The cancelled status line ("Cancelled by X, <time>") is
  rendered separately in `components/DevOpsPanel.tsx` (request row, ~line 349) and
  `components/devops/CardDevOpsRequests.tsx` (~line 40). `DevOpsPanel.tsx` shows `resultSummary` only for `failed`
  (~line 436). The Desk shows the item's resolution note.

### Constraints that shape the design

- **R2/C2 must not move.** The R2 job key covers the whole `brief` and the `JOB_KEY_FIELDS.devops` list
  (`apps/runner/src/policy/held.ts`). C2 (`approved-requests.ts` `c2Resume`) compares the whole body except
  `approval`, `history` and the resume fields. Anything new in the shift start that varies per dispatch must stay out
  of both. Otherwise a remembered yes would stop matching and the owner would be asked again (the GWP-28 note).
- **No new server text in an outside session.** R2 runs the approved body and C2 renders its own text. A new field must
  carry facts only (timestamps, counts), never prose. The runner writes the instructions itself.
- **The box has no Docker and no ledger verb** (`INSIDE_BOX_RPC`). A box re-check can read the request thread, the
  card fields and the last 10 card comments, which already travel in `devops.card.comments`. Question answers and owner
  decisions on the card are posted there. It can also run read-only commands that need no Docker. If the box cannot
  tell, the request stays held. "Cannot tell" never closes anything.

## Options compared

| | A. Prompt only: "check first" in every request session | B. A + runner-scheduled re-check session for long-held items (chosen) | C. Deterministic check by the runner/server |
|---|---|---|---|
| Re-dispatched request (retry, server approval resume, an old runner without `hello.heldShifts`) | closes it | closes it | impossible: the request is free text |
| Held request after GWP-33 (never re-dispatched) | only after the owner's yes | closed without asking (box session after 30 min, then every 2 h) | impossible |
| After the yes | closes it in the outside session | same | - |
| Never approves or runs the command | yes | yes: the re-check session refuses `devops-outside`, `devops-done` and `devops-approval` | - |
| Cost | none extra | one short box session per long-held request every 2 h at most | - |
| Size | small | large (runner session mode) | - |

A alone does not meet AC1 now that GWP-33 has landed, which is the main case. B is the recommendation.

## Recommendation and design

### 1. Shared (`packages/shared`)

`src/devops/index.ts`:

```ts
export const DEVOPS_OUTCOME_NOT_NEEDED = 'devops_not_needed';
/** A request held (or waiting) at least this long is re-checked before it runs or is asked again. */
export const DEVOPS_RECHECK_AFTER_MS = 30 * 60_000;
/** A held request is re-checked in the box at most this often. */
export const DEVOPS_RECHECK_EVERY_MS = 2 * 3_600_000;

export const DevopsNotNeededDataSchema = z.object({
  /** One line: what was checked and what was found ("postgres-test is up with shm 1g; the owner said it is fixed"). */
  checked: z.string().trim().min(1).max(500),
  /** Read-only commands run for the check (the record). */
  commands: z.array(z.string().max(2000)).max(20).default([]),
});
```

- `devopsBriefOutcomes()` always returns a third outcome:
  `{ id: DEVOPS_OUTCOME_NOT_NEEDED, label: 'No longer needed: what the request asks for is already in place (checked; nothing run)', kind: 'success', data: 'devopsNotNeeded' }`.
  The list is **static**, so the brief is the same on every dispatch and R2 keys stay stable from then on. Existing
  remembered yeses (at most 24 h old) stop matching once, at the upgrade. Say so in the CHANGELOG.
- `DevopsShiftSchema` gains a facts-only field (server-set, never text):
  ```ts
  /** The request is picked up again: when it was asked and how many shifts it had before. Absent: first run. */
  recheck: z.object({ askedAt: z.iso.datetime(), earlierShifts: z.number().int().min(0).max(1000) }).optional(),
  ```
- `src/protocol/ipc.ts` `outcomeDataSchema`: `case 'devopsNotNeeded': return DevopsNotNeededDataSchema;`.
- `src/prompt/commands.ts` `commandForOutcome`: `case 'devops_not_needed': return 'aom devops-not-needed --checked "<one line: what you checked and what you found>"';`.
- `src/protocol/runner.ts` `CommandPayloadSchemas['devops.cancel']` (today `{requestId, attempt, by, shiftId?}`) gains
  `reason: z.enum(['no_longer_needed']).optional()` and `keepShiftId: z.uuid().optional()` ("the shift that closed the
  request itself: it ends on its own, do not stop it").

### 2. Server

**a. Accept the outcome.** In `apps/server/src/commands/devops.ts` `applyDevopsReport`, add a branch after
`DEVOPS_OUTCOME_DONE`:

```ts
if (report.outcomeId === DEVOPS_OUTCOME_NOT_NEEDED) {
  const data = DevopsNotNeededDataSchema.safeParse(report.data);
  if (!data.success) return { accepted: false, error: `invalid devops-not-needed data: ${data.error.message}` };
  const why = notNeededRefusal(req);  // conflict, hygiene, scan/run_scan/deploy_scan, a linked run environment
  if (why) return { accepted: false, error: why };
  const agentRow = await one(tx, 'SELECT name FROM agents WHERE id=$1', [shift.agent_id]);
  await cancelDevopsRequestIn(ctx, tx, req, { kind: 'system', name: String(agentRow?.name ?? 'The DevOps engineer') },
    'devops', { reason: 'no_longer_needed', note: oneLine(data.data.checked, 500), keepShiftId: shift.id });
  return { accepted: true };
}
```

- `notNeededRefusal` refuses the request kinds `retryBlockedReason` blocks (conflict, hygiene, run environment: the
  `env_id` lookup as in `retryDevOpsRequest`), plus scans. So every request that may close as not needed is a kind Retry
  accepts (AC4). Refusal text: "This request cannot be closed as no longer needed (<kind>); finish it with
  `aom devops-done` instead." Old runners never send the outcome.
- Update the last error ("allowed: ...") so it names the three outcomes.

**b. `cancelDevopsRequestIn` (`commands/devops-cancel.ts`):**
- New opt `keepShiftId?: string`. When `r.shift_id === keepShiftId`, add no `ShiftEnded` and call no `stopShift`. The
  reporting shift ends normally (outcome `reported`, real usage recorded once). `devopsShiftEndEvents` then adds
  nothing, because the projection already set the request's `shift_id = NULL` and status `cancelled`. Pass
  `{ reason, keepShiftId }` into the `devops.cancel` payload.
- `cancelledSentence(by, source, reason, note?)`: today it ignores the note. For `no_longer_needed` with a note:
  `Closed by <DevOps name>: no longer needed. Checked: <note>. Nothing was run for it; Retry asks again.`
  The same sentence already goes on the request thread, on the card (`cardMessage`) and as the resolution note of every
  Desk item about the request (approval item, held-item notice), so threading `opts.note` into the sentence covers AC1
  (card thread and Desk item). A shared switch item kept open by `switchItemOnLeave` keeps today's behaviour.

**c. Projection** (`projections/devops.ts`, `DevOpsRequestCancelled`): for `no_longer_needed`, set
`result_summary = 'Closed: no longer needed. Checked: ' || note` when a note is present (cap at 2000 characters). No
migration is needed. `questionStatus` (GWP-32 already treats `cancelled` as answered) then gives a waiting card agent
that line.

**d. Re-run facts** (`runner-gateway/brief.ts` `buildDevopsShiftStart`). For a plain request (not hygiene, scan, run or
conflict):

```ts
const earlier = Number((await one(ctx.pool,
  `SELECT count(*)::int - 1 AS n FROM events WHERE stream_id=$1 AND type='DevOpsShiftDispatched'`,
  [streamId.thread(requestId)]))?.n ?? 0);   // this dispatch is already committed
const asked = new Date(req.created_at);
const recheck = (earlier >= 1 && now - asked >= DEVOPS_RECHECK_AFTER_MS) || (req.attempt ?? 1) > 1
  ? { askedAt: asked.toISOString(), earlierShifts: Math.max(0, earlier) } : undefined;
```

This covers a re-queue (an old runner, a lost shift), a resume after a server approval or answer, and a Retry.

**e. Web (revised: the label goes where the status is shown, not in the actions component).**
`DevOpsRequestActions.tsx` only renders the buttons; Retry is already offered for `cancelled` and needs no change.
Change the two places that render the cancelled status line:
- `apps/web/src/components/DevOpsPanel.tsx` (request row, `r.cancelled && ...`, ~line 349): when
  `r.cancelled.reason === 'no_longer_needed'`, show "No longer needed (checked by <byName>, <time>)" and, below it,
  `r.resultSummary` (the "Checked: ..." line) instead of "Cancelled by X". The detail block (~line 436) shows
  `resultSummary` only for `failed`; also show it (neutral, not `text-danger`) for a not-needed close.
- `apps/web/src/components/devops/CardDevOpsRequests.tsx` (~line 40): the same label and `resultSummary` line.
- Optionally, the status label maps in both files (`cancelled: 'cancelled'`) may render "no longer needed" for that
  reason; keep the badge tone `neutral`.
- The Desk needs no web change: the resolved item shows the server sentence with "Checked: ...", and
  `DevOpsRequestActions` on the Desk item offers Retry.
Add cases to the existing web tests (`apps/web/src/test/devops-request-actions.test.tsx` style, or a DevOpsPanel /
CardDevOpsRequests test): a not-needed request shows "No longer needed" and the checked line, and Retry is offered.

### 3. Runner

**a. CLI** (`apps/runner/src/aom/aom-cli.ts`, next to `devops-done`):
- `aom devops-not-needed --checked "<one line>" [--command "<read-only command>"]...` ->
  `report(ctx, outcome('devops_not_needed', checked, { checked, commands }))`. This is a terminal report, sent to the
  server.
- `aom devops-still-needed --checked "<one line>"` -> `rpc(ctx, 'devops.still_needed', { checked })`. Runner-local, only
  in a re-check session (below). Add `'devops.still_needed'` to `INSIDE_BOX_RPC` (`devops/requests.ts`). Outside a
  re-check session the supervisor answers: "Only a re-check session uses this; carry on with the request."
- Both go in the help text. The mock agent (`adapters/mock-agent.ts`) gets a "mock: not needed" branch for the testers'
  E2E.

**b. Instructions, written by the runner** (`devops/requests.ts`, next to `DEVOPS_BOX_NOTE`):

```ts
export interface RecheckFacts { askedAt?: string; earlierShifts?: number; attempt?: number; heldSince?: string }
export function devopsRecheckNote(f: RecheckFacts, mode: 'first' | 'only'): string
```

- `first` (a normal session of a request picked up again):
  "# First: is this request still needed?" Then: asked at T. Picked up again because of <an earlier shift did not
  finish / it waited for a yes on this computer since T / this is attempt N>. Before changing anything, read the thread
  and the card comments (a person may have said it is fixed) and look at the current state with read-only commands. If
  it is no longer needed, run nothing it asks for and close it with `aom devops-not-needed --checked "..."`. If it is
  still needed, or you cannot tell, carry on as usual.
- `only` (the held re-check session):
  "# Only check: is this request still needed?" Then: it waits for the owner's yes on this computer since T. This
  session does not do the request. Read and look only: do not install, start, stop or change anything, and write only in
  your scratch folder. If it is no longer needed: `aom devops-not-needed --checked "..."` (it is closed, its hold is
  dropped, nothing it asks for runs). If it is still needed, or you cannot tell from here (for example it needs Docker
  to look): `aom devops-still-needed --checked "..."` (it keeps waiting for the yes). `aom devops-outside`,
  `aom devops-done` and `aom devops-approval` are not used here.
- The supervisor appends the note where it appends `devopsOutsideNote` (`shifts/supervisor.ts`). `first` goes in when
  `msg.devops.recheck` is set or the runner passes `recheck` facts. `only` goes in when `recheckOnly`. Only enum words
  and timestamps from the facts are interpolated: no server prose.

**c. When `first` is added (no extra session):**
- Box route in `startShiftGated`: `recheck = { ...msg.devops.recheck, attempt, heldSince }`. `heldSince` is the held
  item of this request, if one exists here (new `Approvals.heldOfRequest(requestId)`, using `requestKeyOf`). Pass it as
  the `handleStart` option `{ devopsMode: 'box', recheck }`.
- `runApproved` for a DevOps request: when the held record is at least `DEVOPS_RECHECK_AFTER_MS` old
  (`createdAt` stays at the first hold, because merges keep the record) or `msg.devops.recheck` is set, pass
  `recheck: { heldSince: r.createdAt, ... }`. This is the "after approval" re-check. The owner's yes was given, but the
  session still closes the request instead of running it when it is not needed.
- `outside` route (R2/C2): add `['devops','recheck']` to `REBIND_FROM_NEXT` in `policy/held.ts`, and take
  `devops.recheck` out of `resumeInvariant` in `approved-requests.ts`. Then a remembered yes still matches, and the facts
  of the new dispatch reach the session (facts only, schema-validated). `recheck` is **not** added to
  `JOB_KEY_FIELDS.devops`.

**d. The held re-check session (new, the AC1 path now that GWP-33 has landed).** In `runner.ts`, add a timer every 60 s
(or piggyback on `Approvals.onTick` with a 60 s throttle). Pick at most one held record with all of the following:
- `kind === 'devops.task'`, replay `shift.start` of `kind 'devops'` with a request id, and not hygiene, scan, run or
  conflict (the same set as the server refusal);
- `now - createdAt >= DEVOPS_RECHECK_AFTER_MS` and (`recheckedAt` absent or `now - recheckedAt >= DEVOPS_RECHECK_EVERY_MS`);
- `!this.boxMissing(body)`, `!this.busyRequest(body)` (checked without side effects; add a pure `hasRequestShift`),
  and the supervisor has a free slot;
- the request is not in `cancelledRequests`.

Start it with:

```ts
this.approvals.markRechecked(r.id, now);      // HeldRecord.recheckedAt: set BEFORE the start, so a crash never loops
void this.supervisor.handleStart(this.narrowShift(body, 'proxy'), undefined, {
  devopsMode: 'box', recheckOnly: true, startedSent: true,
  recheck: { askedAt: body.devops.recheck?.askedAt, heldSince: r.createdAt },
});
```

Supervisor `recheckOnly` mode (`ActiveShift.recheckOnly`, `recheckVerdict`):
- It sends **no** `shift.accepted`, `shift.started`, `shift.ended` or `shift.rejected`. The server keeps the held
  shift as it is (GWP-33's held-shift handling stays).
- Reports: only `devops_not_needed` (forwarded to the server on the held shift id; `applyShiftReport` accepts reports on
  a non-ended shift) and comments. `devops_done` and `devops_approval` are refused locally with "This session only
  re-checks; report `aom devops-not-needed` or `aom devops-still-needed`." The RPC `devops.outside` is refused the same
  way. `devops.still_needed` sets `recheckVerdict` and stops the session after 1 s (same pattern as `devopsOutside`).
- At the end (same place as the `devopsOutside` early return) call
  `deps.onRecheckDone(msg, { verdict: 'not_needed' | 'still_needed' | 'none', checked? })` and return.
- `maxShiftMinutes` is capped at 15 for this mode.

`Runner.onRecheckDone`:
- `not_needed` (report accepted): call `approvals.withdrawRequest(id, 'no longer needed (re-checked by DevOps)')` at
  once. The server's `devops.cancel` repeats it idempotently.
- `still_needed`: `approvals.annotate(r.id, 'Re-checked by DevOps at <time>: still needed. <checked>')` and log
  `held devops.task <id> re-checked: still needed (<checked>)`. The item stays and its version does not change
  (`annotate` does not touch the replay).
- `none` (no report, crash, timeout, or the report was refused, for example the shift was already ended on the server):
  log it, keep the item. `recheckedAt` was already set.
- Drop R2 for the request, as the `box` route does today (REVIEW B-2: a box run may write the request folder).

Races:
- **A yes during a re-check.** Add a `deps.defer?(r): boolean` hook to `Approvals.tick`. The runner returns true while a
  re-check session of that request is active, and calls `supervisor.handleStop(shiftId, 'manager')` on it. The record
  stays `approved` and runs on a later tick. Without this, `runApproved` -> `busyRequest` would answer busy and the
  owner's yes would be spent.
- **A cancel during a re-check.** GWP-32's `cancelDevopsRequest` stops the active shift of the request
  (`supervisor.devopsShiftOfRequest`, which must also find a `recheckOnly` session) and withdraws the item. The
  `recheckOnly` end path sends nothing.
- **`devops.cancel` with `keepShiftId`.** `Runner.cancelDevopsRequest` does not stop that shift (skip `handleStop` when
  the resolved shift id equals `keepShiftId`). When `reason` is set, the withdraw note and log say
  `no longer needed (checked by <by>)` instead of `cancelled by <by>`, and `cancelledRequests` is still recorded so a late
  start of that attempt is refused.

**e. `policy/held.ts` `HeldRecord`** gains `recheckedAt?: string`, plus `Approvals.markRechecked(id, at)`. Keep it out of
`heldVersion` (check that the version only hashes the replay body). `publish()` may add `recheckedAt` to `HeldItem` (an
optional field). The Desk notice can then say "DevOps re-checked it at T: still needed". This is nice to have.

### 4. Docs

- `docs/USER-GUIDE.md`, the DevOps requests / held items part: a request that waits for a yes is re-checked by DevOps in
  the safety box after 30 minutes, and then every 2 hours, and also right before it runs after a yes. If it is no longer
  needed, it is closed as "No longer needed" with what was checked. Nothing is run. Retry asks again. On a computer
  without the safety box, the re-check happens only after the yes.
- `docs/RUNNER.md`: the re-check session (box, no lifecycle messages, the two commands) and `devops.cancel` `reason` /
  `keepShiftId`.
- `apps/web/src/help/articles/devops-and-hygiene.md`: one paragraph. A What's new entry if the release has one.

## Acceptance criteria -> design

| Criterion | Where |
|---|---|
| A held request whose problem is fixed is closed as "no longer needed" without asking, with what was checked in the card thread and on its Desk item | The held re-check session (3d) or the `first` note in a re-dispatched box session (3c) -> `aom devops-not-needed --checked` -> `applyDevopsReport` -> `cancelDevopsRequestIn(reason no_longer_needed, note)`: thread + card message + Desk items resolved with the "Checked: ..." sentence (2b) |
| A held request that is still needed is not closed and goes through the normal approval | `still-needed` or "cannot tell" keeps the item, which is annotated; a `first` session carries on as before (`devops-outside` -> the same held item); nothing is approved |
| A closed request stops appearing in new shifts | status `cancelled` is never dispatched; runner `withdrawRequest` + `cancelledRequests` (late starts refused); GWP-32's leftover reconcile; R2 dropped |
| It can be retried from the web | GWP-32 Retry on `cancelled` (every not-needed kind is a retryable kind); web label "No longer needed" with the checked line in `DevOpsPanel.tsx` and `CardDevOpsRequests.tsx` (2e) |
| Tests cover both outcomes | below |
| Closing never runs the command | the close path only withdraws (never `execute`); the re-check session is in the box and refuses `devops-outside`, `devops-done` and `devops-approval`; the server outcome triggers no dispatch or approval |

## Test plan for the builder (unit level)

Server (`apps/server/test`, in the style of the devops command tests / `devops-queue.test.ts` FakeRunner world):
1. Not needed: a running request + `shift.report devops_not_needed {checked}` -> `cancelled`, `cancel_reason
   no_longer_needed`, `result_summary` contains the note, a thread message and a card message with "Checked: ...",
   the approval Desk item and the held notice resolved with that note, `devops.cancel` enqueued with `reason` and
   `keepShiftId`, **no** `ShiftEnded` from the cancel; the later `shift.ended reported` records usage and does not
   re-queue.
2. Refused for hygiene, scan, run environment and conflict requests (the request stays `running`).
3. A closed request is not dispatched by later passes, and Retry works (`attempt 2`, `queued`).
4. `buildDevopsShiftStart`: no `recheck` on the first dispatch; `recheck {askedAt, earlierShifts: 1}` after a re-queue
   of a request older than 30 min; set when `attempt > 1`; absent for hygiene, scan and run.
5. `devopsBriefOutcomes()` lists the three outcomes.

Runner (`apps/runner/test`):
6. Held re-check, **not needed**: a held item older than 30 min -> one box session starts with `recheckOnly`, no
   `shift.started`/`accepted`/`ended` sent; the mock reports `devops_not_needed` -> forwarded on the held shift id; the
   item is withdrawn; `execute` is never called.
7. Held re-check, **still needed**: `devops.still_needed` -> the item stays `held`, is annotated, `recheckedAt` is set,
   no message to the server, and no second re-check before 2 h (fake clock).
8. In `recheckOnly`, `devops_done`, `devops_approval` and `devops.outside` are refused locally.
9. A yes during a re-check: the record stays `approved` (deferred), the re-check session is stopped, then the approved
   item runs outside with the `first` note (`heldSince` set).
10. `devops.cancel` with `keepShiftId` does not stop that shift; with `reason` it logs "no longer needed".
11. Box route of a re-dispatched held request: the instructions contain the `first` note; a first dispatch does not.
12. R2/C2 unchanged: `jobProjection` ignores `devops.recheck`; `rebind` copies it from the next message; `c2Resume`
    matches two bodies that differ only in `recheck`.
13. No re-check session when the box is missing, for hygiene, scan, run or conflict items, or for a cancelled request.

Web: a not-needed request shows "No longer needed" and the checked line in the DevOps requests list and on the card,
and Retry is offered.

Shared: `DevopsNotNeededDataSchema` (trim, one line, max 500), `outcomeDataSchema('devopsNotNeeded')`,
`commandForOutcome('devops_not_needed')`, and `DevopsShiftSchema` accepts `recheck`.

E2E (testers): `e2e/tests/devops.spec.ts` can use the mock "not needed" branch. Manual UAT is as in the card: hold a
request (recreate a test container), fix it by hand, wait for the re-check (or set the thresholds low in a dev build),
and check the closure, the note, and that the owner is not asked again.

## Risks

- **Model judgement.** A wrong "not needed" closes a request that was still needed. Mitigations: "cannot tell" means
  still needed, the note shows what was checked, and Retry is one click. A wrong "still needed" only keeps today's
  behaviour.
- **The box cannot see everything** (no Docker). Docker-state questions are settled by the thread or card text (an
  owner decision), or after the yes. This is stated in the docs.
- **Usage of a re-check session is not reported** (it sends no `shift.ended`). The builder checks whether a usage-only
  message exists (runner telemetry). If not, log the usage locally and leave a backlog note.
- **A runner slot the server does not see.** A re-check briefly takes a runner slot: only one at a time, at most
  15 min, and only when a slot is free. A start the server sends meanwhile may get `busy` and is re-queued (today's
  path).
- **One-time loss of remembered yeses** at the upgrade (the static brief gained an outcome). These are at most 24 h old.
  Put it in the CHANGELOG.
- **Size.** Shared, server, runner (a new session mode), small web changes, docs, and about 14 tests: well over 200
  lines. Recorded as large.

## Assumptions about the dependencies (reviewed against the landed code)

1. Holds. `cancelDevopsRequestIn(ctx, tx, r, by, source, {reason, note, notifyRunner})` exists in
   `apps/server/src/commands/devops-cancel.ts`; `DevOpsCancelSource` has `'devops'`; the event has `reason` and `note`.
   The note is not yet in `cancelledSentence` (added by 2b, as designed).
2. Holds. `Runner.cancelDevopsRequest` withdraws by request id, drops R2, records `cancelledRequests` and stops the
   request's active shift. `keepShiftId`/`reason` are this card's additions.
3. Holds. Retry accepts any `failed`/`cancelled` request; `retryBlockedReason` blocks conflict, hygiene and run
   environment (plus passing states: a retired DevOps engineer, an inactive workstation). `notNeededRefusal` refuses
   those kinds plus scans, so every not-needed close is a retryable kind.
4. **Revised.** The shared `DevOpsRequestActions` renders only the Cancel/Retry buttons; the cancelled status line is
   rendered in `DevOpsPanel.tsx` and `CardDevOpsRequests.tsx`, `resultSummary` only for `failed`, and
   `FixWithDevOps.tsx` does not exist. The "No longer needed" label and the checked line go in those two files (2e).
5. Holds. `hello.heldShifts` is sent by the runner and kept open by `reconcileDevops`; held requests are not
   re-dispatched, so the held re-check session (3d) is the main AC1 path.
6. Holds. `DevopsShift.attempt` exists (absent = 1).
