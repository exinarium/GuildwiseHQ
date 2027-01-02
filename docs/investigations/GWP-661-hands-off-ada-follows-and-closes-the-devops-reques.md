# GWP-661: At Hands-off, Ada follows and closes the DevOps request of a card's merge conflict

## Question

When a card's branch conflicts with the working branch, the server opens a DevOps request with origin `conflict`
(`cardConflictAttemptEvents`, `apps/server/src/commands/conflict-attempts.ts`). Ada does not follow it today: the follow
detector, her snapshot, her DevOps wakes and `devops-close` only cover the requests she filed (origin `ceo`). The owner's
decision of 25 December is that at Hands-off Ada follows and closes these requests too. Five questions follow from that:

- How are conflict requests followed at Hands-off without changing their origin?
- When can the server close one as Ada's without starting an Ada shift?
- How does Ada get exactly one wake per failed attempt?
- How is the "DevOps is resolving a conflict" Desk item closed when the request ends?
- How are two DevOps shifts on the same conflict prevented?

## Findings (current code, base c74b4403d)

1. **Who follows what.** `followDevopsRequests` (`ceo/operator-devops.ts:36-44`) and the snapshot section
   (`ceo/snapshot.ts:390-421`) select `origin='ceo' AND requested_by_kind='agent' AND requested_by_id=<Ada>`.
   `devops-close` and `repair` (`ceo/actions15.ts:35-42`, `adaRequest`) refuse any request with `requested_by_id` other
   than Ada's. A conflict request has `requested_by_kind='system'` and `requested_by_id=NULL`, so neither the follow nor
   the close can see it.
2. **The follow mechanics are reusable.** `devopsFollowFacts` (`commands/devops-follow.ts`) measures progress, DevOps
   availability and failures from the database only. `repairGround` / `followVerdict` (`packages/shared/src/ceo/devops-follow.ts`)
   hold the existing time limits (`DEVOPS_FOLLOW.stuckMinutes` 30, `queuedOfflineMinutes` 15, `closeWithinMinutes` 15).
   Every operator `Found` is idempotent per key: `operatorStep` (`ceo/operator.ts:192-251`) keeps one log row per key and
   wakes again only when the `state` changes. A key that is no longer found is closed (`closeCleared`).
3. **The server already sees the result of a card conflict attempt.** When DevOps reports, `applyDevopsReport`
   (`commands/devops.ts:1571-1660`) calls `conflictResult` (`commands/conflict-result.ts`):
   - the runner's `conflictMove.status === 'applied'` gives `done`, and the move is stored in `context.conflictMove`;
   - a move that was set aside or not applied gives `failed`;
   - "Not resolved: ..." with no move gives **`done`**.

   The dispatcher's `unparkPass` (`dispatcher/bottleneck.ts:73-214`) then moves the card on: to Rework, or to merge review
   at finalize. It also posts the outcome on the card and clears `cards.parked_request_id`. So "done" alone does not mean
   "fixed": only an applied move does.
4. **Attempt limit.** The attempt number is `count(*)` of the card's origin `conflict` requests
   (`conflict-attempts.ts:71-76`), whatever their status (cancelled ones count). Above `MAX_CONFLICT_ATTEMPTS` (2) no
   request is opened and a `conflict_unresolved` escalation is raised. At Hands-off and Check-ins that escalation is held
   for Ada (`SECTION3_SUBKINDS`) and the operator's `merge_conflict` condition wakes her (`ceo/operator-queues.ts:93-115`).
   Ada's own `devops` action always files origin `ceo` (`ceo/actions.ts:1156`). Only an origin `conflict` request makes
   the runner move the card branch (`runner-gateway/brief.ts` `conflictCardOf`/`conflictChecksOf`, `conflict-ff`). Ada has no
   retry action: `retryDevOpsRequest` is a user route only.
5. **The Desk item.** `cardConflictAttemptEvents` creates a `conflict_attempt` alert titled "DevOps is resolving a
   conflict on <REF>": non-blocking, no options, no `data`.
   - **Waiting on you.** It is never "Waiting on you" at any level: `DESK_WAITING_SQL` (`queries/desk-attention.ts:80`)
     needs `blocking` or a decision subkind.
   - **Closed by routing.** At Hands-off and Check-ins, `REPORT_ONLY_SUBKINDS` makes the routing interceptor close it at
     once (`ceo/routing.ts:100-106`), but only while Ada is active and reachable (`ceoHolds`).
   - **Otherwise it lingers.** At Hands-on, or with Ada offline or paused, nothing ever closes it. A grep for
     `conflictAttempt` finds only its creation. That is the lingering item the card describes.
   - **Cancel.** `cancelDevopsRequestIn` closes Desk items whose `data->>'devopsRequestId'` names the request, which this
     item does not have.
6. **Duplicates.** Nothing links Ada's `devops --card X` request to a conflict request of X today. Ada can file while X
   waits on its conflict request. A conflict can also be opened for X while Ada's own request for X is still open (a card
   that is not parked keeps moving and can hit a rebase conflict).
7. **Existing tests.**
   - `apps/server/test/devops-conflict.test.ts:94` asserts the `conflict_attempt` item is open *while* the request is open.
     That stays true.
   - `housekeeping.test.ts:381` is the repository (hygiene) conflict alert, which has no card. It is out of scope and
     must stay unchanged: hygiene updates that item in place across attempts.
   - `ceo-devops-follow.test.ts` covers Ada's own requests and must pass unchanged.

## Options compared

| Decision | Option A | Option B | Choice |
|---|---|---|---|
| Where conflict requests are followed | Widen `followVerdict` and the existing SQL for every origin | A separate verdict for origin `conflict`, selected only at Hands-off, in the same follow pass | **B**: Ada's own-request behaviour stays byte-for-byte the same, and Check-ins cannot be affected |
| Who closes an applied or failed attempt | Wake Ada and let her close it (like her own failed requests) | The operator closes it mechanically through `devops-close` (operator gate, no Ada shift); a failure also gives one wake | **B**: with A, an unclosed request wakes her a second time after 15 min (`devops_unclosed`), which breaks "exactly one wake" |
| Close directly in `unparkPass` instead of the operator | Fast (same transaction) but bypasses the operator gate, the ceo_actions audit and "What I did" | Through the operator, exactly as her own requests | **Operator**: the card asks for "as with her own requests". The cost is up to one operator interval (5 min) of latency |
| Which terminal conflict requests are followed | All in 14 days | Open ones, plus terminal ones that ended in the last 24 h | **B**: switching an organization to Hands-off must not close and wake on two weeks of old attempts |
| Desk item close | Resolve it in each terminal path (report, cancel, retire, timeout, approval reject) | One dispatcher sweep: an open card `conflict_attempt` item whose card has no open conflict request is resolved | **Sweep**: one place, covers every path and items created before the deploy |
| Duplicate, conflict second | Open the conflict request but hold it from dispatch | Do not open it: the card goes to Rework (today's no-DevOps path) with a reason on the card; no attempt is used | **B**: no dispatcher change, no attempt is used, and exactly one DevOps shift works on the card |
| Duplicate, Ada second | Let her file and serialize | Refuse her `devops --card X` while X has an open conflict request | **B** |

## Recommendation and design

### 1. Shared pure verdict (`packages/shared/src/ceo/devops-follow.ts`)

Add a verdict for a followed conflict request next to `followVerdict`, and leave `followVerdict` unchanged.

```ts
export type ConflictFollowVerdict =
  | { do: 'nothing' }
  | { do: 'close'; outcome: 'fixed' | 'not_needed' }
  | { do: 'close_failed' }                                   // close as not_fixed AND one wake
  | { do: 'wake'; cause: RepairGround; urgent: true; why: string };

export function conflictFollowVerdict(
  f: DevopsFollowFacts & { closed: boolean; conditionCleared: boolean; applied: boolean },
  now: Date,
): ConflictFollowVerdict {
  if (f.closed) return { do: 'nothing' };
  if (isDevopsFollowTerminal(f.status)) {
    if (!f.conditionCleared) return { do: 'nothing' };      // the unpark pass has not moved the card yet
    if (f.status === 'cancelled') return { do: 'close', outcome: 'not_needed' };
    if (f.status === 'done' && f.applied) return { do: 'close', outcome: 'fixed' };
    return { do: 'close_failed' };                           // failed, set aside, or "Not resolved:" (done, no move)
  }
  const g = repairGround(f, now);                            // the existing time limits, no new knob
  return g ? { do: 'wake', cause: g.ground, urgent: true, why: g.why } : { do: 'nothing' };
}
```

`applied` means `context.conflictMove.status === 'applied'`. It is strict: the runner's measurement, never the text.

### 2. Helpers (`apps/server/src/commands/devops-ada.ts`, `devops-follow.ts`)

- `isFollowedConflictRequest(req, level)` returns `req.origin === 'conflict' && !!req.card_id && level === 'hands_off'`.
  Card conflicts only: hygiene conflicts have no card and are out of scope.
- `conflictConditionCleared(db, req)` returns true when `cards.parked_request_id !== req.id`, or when the card is gone.
  Unlike `followConditionCleared`, it ignores `status='blocked'`: a later block of the card has nothing to do with this
  request.
- `conflictAttemptApplied(req)` returns `(req.context?.conflictMove?.status === 'applied')`.
- Leave `isAdaRequest` **unchanged**. `devops-routing.ts` uses it to hold DevOps questions for Ada, and that stays
  limited to her own requests.

### 3. Follow detector (`apps/server/src/ceo/operator-devops.ts`)

At `involvementOf(ceo.policy).level === 'hands_off'`, run a second query after the existing one, which stays unchanged:

```sql
SELECT r.*, c.ref AS card_ref, c.project_id AS card_project_id FROM devops_requests r
  JOIN cards c ON c.id = r.card_id
 WHERE r.org_id=$1 AND r.origin='conflict' AND r.ada_closed_at IS NULL
   AND r.created_at > $2::timestamptz - interval '14 days'
   AND (r.status IN ('queued','running','needs_approval') OR r.updated_at > $2::timestamptz - interval '24 hours')
 ORDER BY r.created_at
```

For each row, compute the facts with `devopsFollowFacts` and the verdict with `conflictFollowVerdict`, then push:

- **`close`.** A `Found` with key `devops:<id>:close`, kind `devops_follow`, cls `devops.request`, and act `devops-close`.
  Its params are `{ request, outcome, note }`. The note is the first line of `result_summary`, or "DevOps resolved the
  conflict and the runner applied it." / "Cancelled: <cancelled_by_name>".
- **`close_failed`.** Two `Found`s:
  - A wake: key `devops:<id>:conflict_failed`, `needsJudgment: true`, `wake.urgent: true`, `untrusted: true`.
    Its `state` is `"<status>:conflict_failed"`.
  - A close: key `devops:<id>:close`, act `devops-close`, outcome `not_fixed`.

  Urgent wakes sort first in `operatorStep`, and urgent wakes are not capped, so the wake is written before the close
  removes the request from the follow list. A close deferred by `maxActsPerPass` reappears on the next pass. The wake key
  is then unchanged, so the open row holds the wake back. The result is exactly one wake per failed attempt; each attempt
  is its own request id.
- **`wake`.** A stuck, offline or problem request gets a `Found` with key `devops:<id>:<ground>`. It works like her own
  requests, but `next` must **not** offer `repair` (see 5).

Add `conflict_failed` to `CAUSE_WORDS`. The wake `detail` carries:

- `request`, `card`, `attempt` ("n of 2", from the ordinal among the card's conflict requests), `status`;
- the first 500 characters of `result`;
- `next`. For a failure: "Attempt n of 2 failed; the server closed the request as not fixed and the card goes on to
  Rework. On its next conflict DevOps tries again (attempt n+1); after 2 it comes to you as 'a conflict DevOps could not
  resolve'. Decide with what you already may do (let it run, re-prioritise, cancel the card per the existing rules). You
  cannot merge, push or start another DevOps attempt." For stuck or offline: "Let it run, or close it with
  `devops-close --outcome not_needed`. That cancels it, the card goes to Rework, and it still counts as one of the two
  attempts."

### 4. Snapshot (`apps/server/src/ceo/snapshot.ts`)

At Hands-off only, add a section after "Your DevOps requests not closed yet" and leave that section's text and query
unchanged: `## Conflict requests you follow (Hands-off: the server opens them, you close them)`. Use the same select as 3,
open requests first, `LIMIT 20`. One line per request:
`request=<id> status=<s> card=<REF> attempt=<n>/2 age=… last_progress=… ground=<g or none>; repair: not for conflict requests`.
The conflict brief texts are not printed.

### 5. Ada's actions (`apps/server/src/ceo/actions15.ts`, `ceo/actions.ts`)

- **`devops-close`.** Resolve `p.request` with a new `followedRequest(db, env, id)`. It returns Ada's own request as
  today, or a conflict request when `isFollowedConflictRequest(r, involvementOf(env.ceo.storedPolicy ?? env.ceo.policy).level)`
  holds. Otherwise it refuses: "request X is a conflict request the server opened: you close those only at Hands-off".
  The rest of `prepare` and `execute` stays the same:
  - an open request closes only as `not_needed` or `superseded`, which cancels it through `cancelDevopsRequestIn`;
  - `fixed` needs `done`;
  - `--by` must still name her own request (keep `adaRequest` for `--by`).
- **`repair`.** Keep `adaRequest` (own only) and give a specific refusal for origin `conflict`: "a repair is not run on
  a conflict request: the runner moves the branch after DevOps's resolution; close it as not_needed to send the card to
  Rework". No new right.
- **`devops` (Ada second, duplicate guard).** In `prepare`, after the card lookup (around `actions.ts:1074-1075`): when
  `card` has an open origin `conflict` request (`status IN ('queued','running','needs_approval')`), refuse with: "DevOps is
  already working on the conflict of <REF> (request <id8>, attempt n of 2): follow it; file again after it ends". This
  applies at every level. It only refuses a second DevOps shift on a card that already waits on DevOps, and it does not
  change who is woken or what the owner sees.

### 6. Conflict second (`apps/server/src/commands/conflict-attempts.ts`, `cardConflictAttemptEvents`)

After the `attempt > MAX_CONFLICT_ATTEMPTS` branch and before `createDevOpsRequestIn`, check for an open Ada request:

```sql
SELECT id FROM devops_requests WHERE card_id=$1 AND origin='ceo'
   AND status IN ('queued','running','needs_approval') AND ada_closed_at IS NULL
 ORDER BY created_at DESC LIMIT 1
```

If one exists, return only a card message: "DevOps is already working on request <id8> for <REF> (filed by Ada); no
second DevOps attempt is started on this conflict. The card goes to Rework and the builder combines the branches."
Pass `{ requestId }` as data.

There is no `ConflictAttemptStarted`, so both callers fall back to today's behaviour: `shifts.ts:1983-1994` gives Rework,
and `finalize.ts:1436-1462` is not held and goes back to Build. No conflict request is opened, so no attempt is used.
Origin, attempt counting and the brief are otherwise unchanged.

### 7. Desk item (`apps/server/src/dispatcher/bottleneck.ts`)

- Add `conflictNoticePass(ctx)` to `testingPass`, after `unparkPass`. It selects
  `desk_items d WHERE d.status='open' AND d.subkind='conflict_attempt' AND d.card_id IS NOT NULL AND NOT EXISTS (open
  origin 'conflict' request of d.card_id)`. Each item is re-checked `FOR UPDATE` in its own `withAppendTx`, the pattern of
  `testerBottleneckCheck`, and resolved with `DeskItemResolved { resolution: 'acknowledged', note: 'The DevOps conflict
  attempt ended.', by: { kind: 'system' } }`.
- The pass applies at every level and covers done, failed, cancelled, retired and timed-out requests, as well as items
  created before the deploy. Repository (hygiene) alerts have no `card_id` and are untouched.
- Also add `data: { devopsRequestId: requestId }` to the card `conflict_attempt` `DeskItemCreated`. That lets the existing
  cancel path close it in the same transaction. The field is not read by routing or levels.
- "Not waiting on the owner at Hands-off" needs **no code change**. The item is a non-blocking alert, so
  `DESK_WAITING_SQL` is false at every level, and with Ada holding it is closed at once as report-only. Pin it with a test.

### Data model and API

- No migration and no new origin value. The duplicate checks use `card_id` and `origin`. If the builder finds the check
  slow, an index on `devops_requests (card_id, origin, status)` may be added by a normal migration after
  `3072_devops_ada_close.sql`; it is not expected to be needed.
- No public API change.

### Must not change

- `runner-gateway/brief.ts` (`conflictCardOf`, `conflictChecksOf`), `apps/runner/src/devops/conflict-ff.ts`, the runner's
  branch moves.
- The origin and the requester of conflict requests.
- `followVerdict`, the existing follow SQL and `isAdaRequest`.

## Acceptance criteria → design

| AC | Covered by |
|---|---|
| d-hands-off-repair: repaired and finished; origin `conflict`, `ada_closed_at` set, outcome on the card thread | 1, 3 (close `fixed` via `devops-close` → `DevOpsRequestClosed` + `cardThreadNote` "Ada closed DevOps request …: fixed"). E2E extension by the tester (recorded as an e2e-change) |
| Open conflict request in her snapshot at Hands-off | 4 |
| Exactly one wake per failed attempt; second attempt or her decision on the card | 1 `close_failed`, 3 (urgent wake first, stable key/state, request leaves the follow list after the close); the second attempt posts "attempt 2 of 2" on the card (existing), her decisions post through her actions |
| Over the time limit: one wake | 1 `repairGround` (existing 30/15 min), 3 key `devops:<id>:<ground>` |
| Server-visible result closed as Ada's without an Ada shift | 3 (operator act through the gate, like her own) |
| No merge, push or third attempt | 5 (no new action; `repair` refused; `devops` refused while a conflict is open), 6, attempt count unchanged (closed or cancelled requests still count) |
| Other levels unchanged; not in her snapshot, not closed as hers | 3 and 4 gated on `hands_off`; `devops-close` refuses below Hands-off; existing SQL untouched |
| Hands-off: item not "waiting on you" | 7 (existing classification, pinned by a test) |
| Every level: no open item after the request ends | 7 sweep |
| Ada request + conflict request: one DevOps shift | 5 (Ada second refused), 6 (conflict second not opened) |

## Tests for the builder (apps/server, unit, per file)

- New `apps/server/test/ceo-devops-follow-conflict.test.ts`, following the setup of `ceo-devops-follow.test.ts`:
  - At Hands-off, an open conflict request is followed and listed in the snapshot. At Check-ins and Hands-on it is not,
    and `devops-close` on it is refused.
  - Applied: one operator pass closes it `fixed` (`ada_closed_at`, `ada_close_outcome`, card note) and starts no CEO
    shift.
  - Failed, and done with "Not resolved:": the first pass gives one `operator_stuck` wake with cause `conflict_failed`
    and closes `not_fixed`. Three more passes add no wake.
  - Stuck 31 min: one wake, and a second pass adds none.
  - Cancelled by the owner: closed `not_needed` with no wake.
  - The `repair` action on a conflict request is refused.
  - After two attempts that Ada closed, a third rebase conflict still raises `conflict_unresolved` and opens no
    request.
- The duplicate guard, in both orders:
  - Ada's `devops --card X` is refused while X has an open conflict request.
  - An open Ada request for X plus a rebase conflict opens no conflict request, posts the message, sends the card to
    Rework, and dispatches only one DevOps shift.
- Desk: after the request ends (done, failed, cancelled), `testingPass` resolves the card's `conflict_attempt` item. The
  hygiene `conflict_attempt` item is untouched. At Hands-off the item is not in `DESK_WAITING_SQL`.
- Pure: `conflictFollowVerdict` table test in `packages/shared`.
- Run unchanged: `ceo-devops-follow.test.ts`, `devops-conflict.test.ts`, `rebase-conflict.test.ts`,
  `housekeeping.test.ts`, `ceo-operator*.test.ts`, `conflict-result-unit.test.ts`.

E2E (tester, Test stage):

- Extend `e2e/combined/specs/d-hands-off-repair.spec.ts`. Its header comment says Ada neither opens nor closes the
  conflict request, so it must be rewritten.
  - D13: wait for `ada_closed_at`, then check `ada_close_outcome='fixed'`, the card note, and no open `conflict_attempt`
    item. The operator runs every 5 minutes of server time, so either advance the test clock if the combined host allows
    it, or allow for up to about 6 minutes.
  - D14: check exactly one `conflict_failed` wake for the first request, and that "attempt 2 of 2" (or an Ada note) is on
    the card.
- `e2e/tests/ada-devops-follow.spec.ts` must pass unchanged.

## Risks

- **Latency.** The close comes on the operator pass (up to 5 min). The card moves on without waiting for it, because the
  unpark pass is independent.
- **Ordering inside one pass** decides "one wake". The urgent sort and the stable key/state make it hold even when the
  close is deferred. The tests above pin it.
- **The 24 h window for terminal requests** is a bound against old work, not a knob. A failed attempt left unclosed for
  over 24 h (Ada paused) drops out of her list quietly. The card had already moved on.
- **The duplicate guard on `devops --card` applies at every level.** It changes no wake and no Desk behaviour, but it
  does refuse an action it used to allow. The refusal text says why.
- **Shared files.** `ceo/operator.ts` is also touched by GWP-606 and GWP-609. This design keeps changes in
  `operator-devops.ts`, so `operator.ts` should not need editing.
