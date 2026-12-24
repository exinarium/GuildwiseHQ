# GWP-602: every queue keeps moving; a blocking question gets a first action within 15 minutes, day and night

Status: design for owner approval (the queue list in section 3 and the times in section 4 need the owner's OK).
Base read: GuildwiseHQ `development` at `8c6fd4564`, with GWP-600 and GWP-601 landed. The assumptions about them were
checked against the landed code (section 9). Revision 2 changes only what that code made wrong: the board-still
re-wake now uses GWP-601's deadline (`Found.dueAt`), operator-pass wakes keep the reason `operator_stuck`, and the
wake cap needs no new exemption (sections 2.3, 4.3, 5.2, 6, 7, 8, 9).

## 1. Question

The operator loop (GWP-420, `apps/server/src/ceo/operator.ts`) checks the board every 5 minutes. It covers red CI,
environment problems, submodule pins, stuck claims, BA signals (`blocked`, `loop`, `unclaimed`), stop-loss items,
complete drafts and the backlog after a release. The card asks for three things:

1. Every queue is watched: blocked cards, open questions, designs that wait, merge conflicts, the merge check, red CI,
   drafts that wait for a BA, and a board that stands still while cards are open. Each item leads to an Ada action or
   an escalation, and that is recorded. Nothing is dropped without a record.
2. A question that blocks a card gets a first action within 15 minutes, at any hour. The time is recorded.
3. A board that stands still at night moves again within 15 minutes of being detected.

## 2. Findings (what the code does today)

### 2.1 Where a blocking question can wait longer than 15 minutes

| Path | Today | Where it is |
|---|---|---|
| Question routed to an agent (`routed_to='agent'`, `blocking`) | Passed on by the system only after **20 min** with no answer (from `updated_at`), or after 3 question shifts that did not answer. A running question shift (up to 15 min) holds it. | `dispatcher/questions.ts` `blockedQuestionPass`, `BLOCKED_QUESTION_ESCALATE_MS` |
| Question routed to the manager and **held for Ada** by the involvement level (`held_for`, `triage='pending'`) | Urgent wake at once (`QuestionRaised` routedTo manager). If Ada does not act, the hold lasts **120 min** (`INVOLVEMENT_HOLD_MINUTES`) before the owner sees it. | `ceo/routing.ts` `heldForAda`, `ceo/signals.ts` `releaseExpired` |
| Question routed to the manager, not held (the owner's at this level) | On the owner's Desk at once; Ada is also woken (urgent). | `ceo/routing.ts`, `ceo/wakes.ts` |
| Ada's wake waits to become a shift | Blocked by a running CEO shift (up to `CEO_WAKE_MAX_MINUTES` = 15), the hourly cap (`maxWakesPerHour`, default 12), a start backoff, or an unreachable workstation. Only after **30 min** does an owner notice go out (`offlineNotice`). | `ceo/pass.ts`, `ceo/gate.ts` `ceoGate` |

Nothing records when the first action on a question happened. Quiet hours are read in one place only: owner mail in
`ceo/notify.ts` (`inQuietHours`). The operator, the wake path and the hold timers do not read them. So a 03:00
question already gets the same treatment as one at 15:00. What is missing is a deadline.

### 2.2 The queues today

| Queue (card wording) | Detected today? | Where |
|---|---|---|
| Blocked card | Only after **4 h** (`REPORTER.blockedHours`), as BA signal `blocked`, which wakes Ada (`stuck`, judgment). A card blocked on a question depends on the question path above. | `ceo/detectors.ts` `detectBlocked`, operator `stuck` |
| Open question | Wake for manager-routed questions; agent-routed ones only through `blockedQuestionPass`. Nothing in the operator loop. | 2.1 |
| Design that waits | Design approval held for Ada at Hands-off stays with her (`designHoldsKeptForAda`). There is no age check. At the other levels it sits on the owner's Desk. | `ceo/design-hold.ts` |
| Merge conflict | Desk subkinds `conflict_unresolved`, `conflict_set_aside`, `conflict_attempt` exist. The operator does not look at them. | `packages/shared/src/testing/index.ts` `DESK_SUBKIND` |
| Merge check | `finalize_failed`, `handoff_check_broken` and `large_merge` items exist, plus the `branch.check_merged` runner command for `pr`/`push_branch` cards. The operator does not look at them. Card 69 (tests before merge) will add the pre-merge test result; its runner-side service has landed ("Merge check 1/5"), but the server records no result yet. | `commands/finalize.ts`, `phases/index.ts`, `apps/runner/src/merge-check/` |
| Red CI | Yes (`ci_red`, one fix card per streak, re-raised alert acknowledged) | operator |
| Draft waiting for a BA | Only complete drafts (`draft_ready`, Ada specifies). A draft whose `spec_card` BA task waits for a busy or offline BA is not watched. GWP-558 falls back only when no BA can work. | operator `draft_ready`, `dispatcher/ba-tasks.ts` |
| Board standing still | No detector (the planner's grep found none either) | new |

### 2.3 Gaps in the loop itself (relevant to "no item dropped silently")

- `operatorPass` skips items over `maxActsPerPass` (5) with a bare `continue`. Since GWP-601 the wake cap
  (`maxWakesPerPass`, 3) applies only to non-urgent wakes (`!f.wake?.urgent`), but it is also a bare `continue`. No
  log row is written for either, so the report shows nothing for them.
- `closeCleared` closes every open row whose key the pass did not see. A row kept by another step (the question clock
  below) must be excluded, or it would be closed every 5 minutes.
- Since GWP-601 every operator-pass condition goes through `operatorWakeDecision` (shared `ceo/operator.ts`) before
  `enqueueWake`. A condition Ada already knows (same key, same `Found.state`, no member added) is remembered on its row
  (`rememberRow`) and counted as `held`, with no wake. It wakes again only when it is new, when its state changes, or
  once when its `Found.dueAt` falls due. Every pass wake is written with reason `operator_stuck` and `detail.cause`, and
  counted as `operator_stuck:<cause>`.
- The GWP-420 rule "the loop never raises an owner question of its own" stays. Owner escalation goes through items
  that already exist (the Desk item stays with or goes to the owner), Ada's own escalation, and the existing
  `offlineNotice` when Ada cannot run.

## 3. The queue list (for owner approval)

Each queue becomes an operator condition (`Found`) with a stable key, a "saw" line, a remedy and a gate input.
`operatorGate` stays the only gate: act, wake, desk (the owner's) or report. Owner-only matters always resolve to
`desk` (section 6).

| # | Queue | Detected when (proposed) | Key | Remedy / verdict path |
|---|---|---|---|---|
| Q1 | Blocking question | `desk_items` kind `question`/`escalation`, `status='open'`, and (`blocking` or a `card_blockers` row). Every sweep (60 s), not every 5 min. | `question:<deskItemId>` | Question clock (section 4) |
| Q2 | Blocked card, no live blocker | `cards.status='blocked'` for >= **15 min** and no open `card_blockers` item (a block nothing answers). A card blocked on an open question is Q1's; one blocked on a dependency card is not a stall. | `blocked:<cardId>:<blocked_since>` | wake Ada (`needsJudgment`, cls `card.reassign`); she releases, moves or files what is missing. The 4 h BA signal stays as it is. |
| Q3 | Design that waits | Design approval held for Ada (`held_for='approval_step'`, `data ? 'design'`) open >= **30 min** with no `ceo_actions` on it | `design:<deskItemId>` | wake Ada (cls `desk.approve_step`, `switchKind` = design switch). At levels where the design is the owner's, the verdict is `desk` and it is listed for the owner. |
| Q4 | Merge conflict | open `conflict_unresolved` or `conflict_set_aside` item | `conflict:<deskItemId>` | wake Ada (she sends the card to Build with `move`, or sends DevOps once GWP-605 lands). Owner-only when the item says so. |
| Q5 | Merge check | open `finalize_failed` / `handoff_check_broken` item, **or** a card at stage `finalize` with no shift and no card change for >= **30 min**. Card 69's pre-merge result is added here when the server records it (assumption A5). | `mergecheck:<cardId>:<itemId or 'idle'>` | wake Ada. `large_merge` approvals are the owner's or Ada's by switch, as today (gate decides). |
| Q6 | Red CI | unchanged (`ci_red`) | unchanged | unchanged |
| Q7 | Draft waiting for a BA | (a) unchanged `draft_ready`. (b) new: a `ba_tasks` row `kind='spec_card'`, `status='queued'`, older than **30 min** (BA busy or offline, before GWP-558's fallback) | `draftba:<taskId>` | wake Ada (cls `card.specify`); she specifies from the card text (ledger precedent GWP-343/GWP-467) or leaves it. |
| Q8 | Board standing still | section 5 | `still:<projectId>:<since>` | dispatcher kick (mechanical), then urgent wake with a diagnosis |

Existing kinds `environment`, `pin_lag`, `stuck`, `release_backlog` stay as they are.

New `OperatorKind` values in `packages/shared/src/ceo/operator.ts`: `question`, `blocked`, `design_wait`,
`merge_conflict`, `merge_check`, `draft_ba`, `board_still`. Add them to `OPERATOR_KINDS` and `ORDER`, in this order:
`question` and `board_still` first (deadline kinds), then `ci_red`, `environment`, `merge_conflict`, `merge_check`,
`blocked`, `design_wait`, `pin_lag`, `stuck`, `draft_ba`, `draft_ready`, `release_backlog`.
`operatorGate` needs no new rule. `question`, `board_still` and the new wake kinds fall through to
`needsJudgment -> wake`. The hard-never, reserved-key and Hands-on rules come first, unchanged.

Every new pass condition carries a `Found.wake.cause` equal to its kind (`blocked` keeps the existing cause name, so
use `blocked_card` for Q2 to keep the 4 h BA signal's counts apart), so it is counted as `operator_stuck:<cause>` by
GWP-601's wake counts. Where a condition has a meaningful state, set `Found.state` (for example Q5: the open item ids)
so a change wakes Ada again and an unchanged one stays `held`.

## 4. The question clock (Q1)

New module `apps/server/src/ceo/question-clock.ts`, called from `sweep()` in `ceo/signals.ts` on every sweep (60 s)
right after `operatorStep`, for organizations with an active CEO. It spends no tokens. It runs outside the operator
pass, so it calls `enqueueWake` directly; GWP-601's `operatorWakeDecision` filter does not apply to it.

### 4.1 Times (proposed constants, `QUESTION_CLOCK` in `packages/shared/src/ceo/operator.ts`)

```ts
export const QUESTION_CLOCK = {
  /** The rule: a first action within this many minutes of the question being asked. */
  firstActionMinutes: 15,
  /** No first action yet: Ada gets a deadline wake (a new state, so it wakes even if she saw the question). */
  nudgeMinutes: 5,
  /** Still no first action: the system passes it on, so the rule holds even when Ada cannot run. */
  guardMinutes: 12,
  /** After the first action, still open and still blocking: one more wake for Ada (follow-up). */
  followUpMinutes: 60,
} as const;
```

### 4.2 What counts as a first action (the earliest of these, by timestamp)

| First action | Evidence (server data) | Label |
|---|---|---|
| Answered or closed | `desk_items.status <> 'open'` (`answered_at` / `updated_at`) | `answered` |
| An agent took it | a question shift on the item started (`shifts.desk_item_id`, `started_at`) | `taken_by:<agent name>` |
| Passed on | `QuestionEscalated` or `DeskItemTriaged` (`passed`, `released`) on the item's stream | `passed_on:<to>` |
| Ada acted | a `ceo_actions` row with `subject_kind='desk'`, `subject_id=item`, mode `decided` or `recommended` | `ada:<action>` |
| The owner's from the start | not held for Ada and `routed_to='manager'` at creation: the item is on the owner's Desk from T0 (owner-only, or the owner's at this level) | `with_owner` |

### 4.3 Steps per open blocking question (T0 = `desk_items.created_at`)

1. **Open a row.** Insert a `ceo_operator_log` row (kind `question`, key `question:<id>`,
   `first_seen_at = T0`, `due_at = T0 + 15 min`, subject = the card if any, else the desk item). Idempotent
   (`ON CONFLICT ... DO NOTHING`, as today).
2. **Record the first action** as soon as there is evidence (4.2): set `first_action_at`, `first_action`, and
   `outcome` (`acted` when answered or Ada acted, `left_for_owner` when passed to the owner or `with_owner`, `woke_ada`
   while only woken). Post one line on the card thread when there is a card: "First action on the question after
   N min: <label>." Card thread plus operator log meets AC2's "recorded".
3. **Nudge at T0+5** (no first action): `enqueueWake` reason `operator_question_due`, urgency `urgent`,
   dedupe `{ key: 'operator:question:<id>', state: 'due:5' }`, subject = the desk item. `enqueueWake`'s dedupe is
   unchanged by GWP-601 (same key and state gives no wake; a new state wakes), and the reason differs from the
   item's own `question` wake, so the pending-coalesce step does not swallow it. It joins the pending batch and does not
   start a second shift. When the wake is written, set the row's GWP-601 memory columns (`wake_state='due:5'`,
   `woke_at=now`, outcome `woke_ada`), so the "open conditions" section of Ada's brief (`openConditions`) lists it.
   Detail: title, card ref, asker, routed to, `dueAt`, minutes left, and what she may do at her level (answer, pass
   on, leave for the owner). The text of the question is marked `untrusted: true`, as the existing `question` wake does.
4. **Guard at T0+12** (no first action): the system passes it on, by route:
   - `routed_to='agent'`: `escalateStalled(ctx, id, 'no one took it within 12 minutes')` from
     `dispatcher/questions.ts` (export it). The existing chain sends it to the CEO, then to the owner's Desk.
   - held for Ada (`held_for` set, `triage='pending'`): `releaseHeldEvents(tx, [id], note)` with the reason, for example
     "Ada could not take it within 15 minutes: a CEO shift was running / hourly limit reached / the workstation is
     offline" (the reason comes from `ceoGate` and `ceoReachable`). The owner then sees it on the Desk.
     `designHoldsKeptForAda` is honoured: design approvals are not questions and are never released here.
   - anything else is already `with_owner` (step 2).
   Record `first_action = 'passed_on:system'` with the reason in `why`. AC4 ("never left without action") is met even
   when Ada is down.
5. **Follow up at first_action_at + 60 min**, while the question is still open and still blocking: one more wake
   (same reason, `state: 'follow_up'`).
6. **Close** the row when the item is no longer open, or no longer blocking and no card waits on it.

`blockedQuestionPass` is unchanged (its 20 min becomes the follow-up after a question shift that did not answer).
The guard at 12 min fires first whenever no shift took the question.

### 4.4 Why not shorten the cap or start an extra CEO shift

`maxWakesPerHour` is an owner limit in `CeoPolicy.limits`, and a running CEO shift is single by design. Bypassing
either would add a bypass the constraints forbid. The guard at 12 min keeps the 15-minute rule without that. When it
fires because of the cap, the reason says so, and the owner can raise the limit. Quiet hours are not read anywhere in
this path (and must not be, see test T-Q2).

### 4.5 Owner's Desk at night

Passing a question to the owner at 03:00 meets the rule ("passed on"). How the owner hears it is the existing
`ceo/notify.ts` path, and the owner's quiet hours keep governing mail. This design does not change notifications.
**Owner decision D3** (section 10): if you want a blocking question passed to you at night to push through quiet
hours, that is a separate small change in `notify.ts`.

## 5. The board that stands still (Q8)

### 5.1 Definition (per active, not paused project of kind `project`)

- **Movable open cards**: `cards.status IN ('queued','claimed','blocked')`, minus cards waiting only on the owner
  (every open blocker is on the owner's Desk and not held for Ada), minus cards waiting on a dependency card that is
  not done, minus cards with `retry_after > now`.
- **Last progress** = the latest of: `shifts.started_at` / `shifts.ended_at` of the project (any kind),
  `cards.updated_at` of the project's cards, and `ba_tasks.updated_at` of the project.
- **Standing still** = movable open cards > 0, **no shift running** in the project (`status IN ('starting','running')`),
  and last progress older than **`OPERATOR.stillMinutes` = 30** (proposed; owner decision D1).
- Key `still:<projectId>:<lastProgressIso>`: a new episode gets a new key, so the 6 h cool-down never hides a second
  stall, and GWP-601's wake decision treats each episode as new.

### 5.2 Remedy

1. **Mechanical, no tokens:** `ctx.services.dispatcher.trigger()` (the same kick `answer` uses). This is a server
   re-check, not an Ada action, so it needs no gate. Recorded as `did: 'Asked the dispatcher to look again.'`
2. **Diagnosis:** `cardWorkability(ctx, cards)` (`queries/workability.ts`) for the movable cards. It gives each card's
   reason (no agent online, agent paused, computer offline, budget, account), up to 10 cards.
3. **Urgent wake** for Ada through the pass's normal wake path (`carryOut`): `Found.wake = { cause: 'board_still',
   urgent: true }`, so it is written as reason `operator_stuck`, cause `board_still`, with the diagnosis in the detail.
   `carryOut` builds the dedupe state from GWP-601's decision. Add a `board_still` line to `OPERATOR_STUCK_HINT` in
   `ceo/brief.ts` ("the board stands still: find what holds the cards and move them, or escalate").
   With GWP-600's read access (shift logs of the organization, `aom ceo show ci`, cards, designs) she judges it and
   acts within her level: `resume-agent`, `release`, `release-backoff`, `reassign`, `move-workstation`, `devops`,
   `raise-model` and so on, all through `runAction`. Owner-only causes (budget, spending, members, an offline computer
   only the owner can start) she escalates. Server and runner logs stay owner-only reads, so the diagnosis in the
   detail carries the workability reasons.
4. **Deadline at detection + 15 min** with GWP-601's deadline API: the detector reads the open row of the key and sets
   `Found.dueAt = first_seen_at + 15 min` (no open row yet: no `dueAt`). `operatorWakeDecision` returns `due` once
   when it falls due, so the second urgent wake goes out exactly once per episode; the row's `did` says "still
   standing after 15 minutes". If Ada cannot run, the existing `offlineNotice` (urgent wake waiting 30 min) tells the
   owner. No new owner item from the loop (GWP-420 rule).
5. **Moved:** the next pass where the project is no longer still records `moved_at` (new column) and what moved it (a
   shift started, or a card changed) on the open row before `closeCleared` closes it. That gives the "moves again
   within 15 minutes" evidence.

`board_still` wakes are urgent, and since GWP-601 the `maxWakesPerPass` cap applies only to non-urgent wakes, so they
need no new exemption. The question clock runs outside the pass and is not under that cap at all.

## 6. Owner-only items and untrusted text

- The verdict comes only from `operatorGate(gateInput(f, ceo, level))`. Add one input:
  `hardNever: isHardNever(f.cls) || ownerOnlyOf({ cls: f.cls, reservedKey, item }) !== null`, where `ownerOnlyOf` is
  GWP-600's pure predicate in `packages/shared/src/ceo/owner-only.ts` (production release, secrets, spending,
  deletion, members, Ada's own rights), `reservedKey` is the one `gateInput` already computes, and `item` is the Desk
  item's `{ kind, subkind, data }` from the server row (add an optional `deskData` field to `Found`, filled by the
  detectors that read a Desk item; `data` matters for a test `deploy_release` with `ownerOnly: false`). This only
  makes the gate stricter. `operatorGate` is not changed.
- A `desk` verdict on an item already on the owner's Desk records `left_for_owner` with the reason, and Ada does
  nothing (AC5). If the item is held for Ada but owner-only (it should not happen: routing does not hold those), the
  operator releases the hold to the owner with `releaseHeldEvents` instead of waking Ada. This is defence in depth.
  The question clock applies the same check before its nudge: an owner-only question is `with_owner` and never nudges
  Ada.
- Every wake detail that carries card, question or agent text is `untrusted: true`. No `Found` field is computed from
  that text. Keys, kinds and classes come from server columns only, as today (`origin.untrusted: false` in
  `actAsAda` stays correct, because the remedy's parameters are server ids). GWP-600's engine refuses an owner-only
  call whatever Ada reads, as a second line.

## 7. Files and modules

| File | Change |
|---|---|
| `packages/shared/src/ceo/operator.ts` | new kinds, `ORDER` export (move it from the server), `OPERATOR.stillMinutes`, `OPERATOR.stillDueMinutes` (15), `OPERATOR.queueWaitMinutes` (30 for Q3/Q5/Q7, 15 for Q2), `QUESTION_CLOCK`, new outcome `deferred`, `operatorLine` text for `deferred` and for rows with `firstActionMinutes` ("answered after N min") |
| `apps/server/src/ceo/operator.ts` | detectors for Q2–Q5, Q7b, Q8 (split into `ceo/operator-queues.ts` to keep `operator.ts` readable); `ownerOnlyOf` in `gateInput` (and `deskData` on `Found`); both caps write a `deferred` row instead of a bare `continue`; board-still dispatcher kick in `carryOut` (a `kick` field on `Found`, next to `act`); `moved_at` written on a `still:` row whose key is no longer found, before `closeCleared` |
| `apps/server/src/ceo/question-clock.ts` (new) | section 4 |
| `apps/server/src/ceo/signals.ts` | `sweep()` calls `questionClockStep(ctx, now)` after `operatorStep` (with `.catch` logging, like its neighbours) |
| `apps/server/src/ceo/operator-log.ts` | `closeCleared(..., { exceptKinds: ['question'] })`; `insertRow` / `updateRow` take `dueAt`, `firstActionAt`, `firstAction`, `movedAt` (next to GWP-601's `memory` argument); `operatorEntriesOfPeriod` returns them |
| `apps/server/src/dispatcher/questions.ts` | export `escalateStalled` (no behaviour change) |
| `apps/server/migrations/30NN_operator_deadlines.sql` (next free number; development ends at 3070) | `ALTER TABLE ceo_operator_log ADD COLUMN IF NOT EXISTS due_at timestamptz, ... first_action_at timestamptz, first_action text, moved_at timestamptz` (table from `3062_ceo_operator_log.sql`, memory columns from `3070_operator_wake_memory.sql`; `kind` is plain text with no check constraint, so the new kinds need no constraint change); index `(org_id, kind) WHERE status='open'` |
| `apps/server/src/ceo/brief.ts` | a hint for the new reason `operator_question_due` (due time, minutes left, allowed moves) in the wake list, and `board_still`, `blocked_card`, `design_wait`, `merge_conflict`, `merge_check`, `draft_ba` entries in `OPERATOR_STUCK_HINT`. Keep the text consistent with GWP-601's open-conditions section |
| `apps/server/src/ceo/report.ts` (where "What I did" is built) | lines show "first action after N min" and "moved again after N min" |
| docs: `docs/design/ceo-agent-v2.md` (operator section) | the queue table and the question clock |

`ceo_operator_log` is an operational table and is not on the `projections/rebuild.ts` SAVED list today. Leave that
as it is (out of scope), so the new columns need no rebuild change.

## 8. Acceptance criteria to design and tests

Tests go next to the GWP-420 and GWP-601 ones (`apps/server/test/operator*.test.ts`,
`apps/server/test/ceo-operator-wakes.test.ts`). They are DB-backed server tests with the test clock, and
`SignalSweep.run()` is called after moving the clock (as the existing sweep tests do).

| AC | Design | Test(s) |
|---|---|---|
| AC1 every queue kind detected and leads to an action or escalation, recorded | section 3, one `Found` per queue, rows in `ceo_operator_log`; caps write `deferred` | `operator-queues.test.ts`: one test per kind (Q1–Q8) seeds the state, runs a pass and asserts the row's kind, key and outcome; for each kind one level matrix (Hands-off: wake/act, Check-ins: per switch, Hands-on: report, owner-only: `left_for_owner`). Plus cap tests: 6 act conditions -> 5 acts, 1 `deferred` row; 4 non-urgent wake conditions -> 3 wakes, 1 `deferred` row. A second pass with nothing changed gives `held` (GWP-601), not a new wake. |
| AC2 blocking question at 03:00 handled within 15 min, time recorded | section 4 | `question-clock.test.ts`: (a) clock at 03:00 owner-local, quiet hours 22:00–07:00; question held for Ada at Hands-off; Ada answers via `runAction` at 03:06 -> `first_action='ada:answer'`, `first_action_at - T0 = 6 min`, card thread line. (b) Same, Ada never runs (CEO shift running) -> at 03:12 the hold is released with the reason; `first_action='passed_on:system'` <= 15 min. (c) agent-routed question, no question shift -> `QuestionEscalated` at T0+12. (d) a question shift starts at T0+2 -> `taken_by`, no guard. (e) nudge wake at T0+5 has state `due:5`, is created even though a `question` wake for the item exists, and the row has `woke_at` set. |
| AC3 stalled test board at night moves within 15 min | section 5 | `board-still.test.ts`: project with a queued card whose builder is paused, no progress since 02:20; at 02:50 the pass finds `board_still`, kicks the dispatcher and enqueues an urgent `operator_stuck` wake with cause `board_still` and the diagnosis "agent paused"; Ada `resume-agent` at 02:56; the dispatcher starts the shift; the next pass records `moved_at` and closes the row, `moved_at` - detection <= 15 min. Also: no progress at all -> exactly one more wake (`why: 'due'`) at 03:05, none at 03:10. A negative test: all open cards blocked on owner-only questions -> no `board_still`. And a second-episode test: new key after progress. |
| AC4 item Ada cannot handle is passed on or escalated with a reason | guard (4.3 step 4), `desk` verdicts with `why`, board-still deadline wake plus `offlineNotice` | covered by AC2 (b) and (c); plus `operator-queues.test.ts`: Hands-on merge conflict -> `reported` with why; `deferred` rows. |
| AC5 owner-only decision escalated, not taken by Ada | `ownerOnlyOf` -> `hardNever` -> `desk` | `operator-queues.test.ts`: a `deploy_release` / secret-access item in a queue at Hands-off -> `left_for_owner`, no `ceo_actions` row, no wake; a card text asking for more rights changes no verdict (the text is in `title`; the verdict is the same as with a neutral title). |
| Regression | the GWP-420 and GWP-601 behaviour is unchanged for existing kinds | the existing `operator*.test.ts`, `ceo-operator-wakes.test.ts`, `ceo-wakes*.test.ts`, `ceo-owner-only.test.ts`, `dispatcher` question tests and `signals` sweep tests pass unchanged |

## 9. Assumptions about GWP-600 and GWP-601 (checked against the landed code)

| # | Assumption | Checked | Result |
|---|---|---|---|
| A1 | GWP-600 exposes the fixed owner-only list as a pure predicate in `packages/shared`. | `packages/shared/src/ceo/owner-only.ts`: `OWNER_ONLY` (six matters) and the pure `ownerOnlyOf({ cls, reservedKey, item, ... })`, used by the engine (`ownerOnlyOfPrepared`). | Holds. Section 6 names it. |
| A2 | GWP-600 gives woken Ada read access to board, cards, logs and CI. | `ceo/gateway.ts`: reads are free in a wake; `aom ceo show ci`, cards, documents, and the organization's shift logs. Server and runner logs are owner-only reads. | Holds. The board-still detail carries the workability reasons (it did already). |
| A3 | GWP-601 keeps `enqueueWake`'s dedupe semantics, and deadlines are expressed as new dedupe states (`due:5`, `still:<since>:due`). | `enqueueWake` dedupe is unchanged (now wrapped by `countWake`). But every operator-pass condition now goes through `operatorWakeDecision` first, which holds back a condition Ada knows and has an explicit deadline (`Found.dueAt`, fires once). Pass wakes are written as `operator_stuck` with `detail.cause`, and the dedupe state comes from the decision. The wake cap now only applies to non-urgent wakes. | **Revised.** The question clock (outside the pass) keeps its dedupe states and also writes the row's memory columns. Board-still uses `Found.dueAt` for its +15 wake and reason `operator_stuck`/cause `board_still`, not `operator_board_still` and a `still:<since>:due` state. No new cap exemption. |
| A4 | GWP-601 keeps `ceo_operator_log` as the open-conditions log (one open row per key, `closeCleared`, `touchRow`) and counts wakes per reason. | `operator-log.ts`: same table (plus `wake_state`, `wake_members`, `woke_at`), `closeCleared` still closes every unseen key, `touchRow` kept; `ceo_wake_counts` counts per reason (`operator_stuck:<cause>` for pass wakes). | Holds. `closeCleared` must skip kind `question` rows. |
| A5 | Card 69's pre-merge result is not in the server code yet. | "Merge check 1/5" landed the runner service and shared schemas (`packages/shared/src/runs/merge-check.ts`); the server stores no result and the existing "merge checks" in `dispatcher/phases.ts` are the `pr`-card branch check. | Holds. Q5 adds one SQL source when the server records Card 69's result. |

## 10. Owner decisions in this design (for the approval)

- **D1** Standing-still threshold: **30 min** with no shift and no card change while movable cards are open
  (alternative: 20 min; shorter makes noise during normal long builds, but a running shift already prevents that).
- **D2** Queue wait thresholds: blocked with no live blocker 15 min; design waiting, merge check idle, and BA spec
  task queued 30 min each.
- **D3** Night pass-on to the owner: notifications stay as today (quiet hours keep mail quiet). Recommended: keep it.
  Alternative: a blocking question passed to the owner pushes through quiet hours.
- **D4** The guard at T0+12 releases a question held for Ada to the owner's Desk, also at Hands-off. Recommended:
  yes, because the rule says "passed on within 15 minutes". The alternative (keep it with Ada and only log the miss)
  breaks the rule whenever Ada cannot run.

## 11. Risks

- **Noise:** more wake kinds. Mitigation: GWP-601's wake decision holds back conditions Ada knows, dedupe by key and
  state, deadline wakes merge into the pending batch. The board-still key carries the episode start and `dueAt` fires
  once, so one stall gives at most two wakes.
- **Guard too eager:** a question Ada would have answered at minute 13 goes to the owner. That is acceptable under
  the rule, and the owner's answer or Ada's later answer from the Desk both still work (`answer` works on owner-Desk
  questions per `deskMode`).
- **`cards.updated_at` as progress** can move for non-progress edits (a priority change). That only delays the
  detection of a stall. It never makes a false one.
- **Pending coalesce:** a pass wake on a subject that already has a pending `operator_stuck` wake is held back and
  asked again next pass (GWP-601 behaviour). The board-still subject is the project, so this only delays a second
  board-still wake while the first is still pending, which is the intent.
- **Overlap:** GWP-603/604 touch `queries/workability.ts` (blocked) and the CEO actions; GWP-605 touches `carryOut`.
  Same builder, same group, built in order. Keep `carryOut` changes small (one `kick` branch).
- **Size:** about 600–900 changed lines across shared, server, a migration and tests. Recorded as large.
