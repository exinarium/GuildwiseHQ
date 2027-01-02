# GWP-866: cards loop in stage build (code): question after question (recurrence of GWP-163)

## Question

The question-loop alarm fired again for stage `build` of workflow `code` in project GWP (`loop_questions`, 5 counted
question shifts in 2 hours, 2026-12-29). GWP-163 fixed this signature on 2026-12-08, and its fix is in the code
(`card.depend` resolves the question's card through `cardOfShift`, and the question prompt has the `aom block --on
dependency` line). So why does it fire again: is the GWP-163 fix incomplete, or is this a different loop?

## Findings

### 1. This is a different loop. The GWP-163 fix holds.

The GWP-163 loop was "park me until card X merges", answered with "stay parked", which sent the card back to the
queue. The ledger has no build-stage dependency-wait questions since then. The one dependency-wait loop in the ledger
now is GWP-841, and that card is in **design** (`investigate`), not build. It has its dependencies recorded, so the
GWP-163 fix worked there. GWP-841 is a separate design-stage issue; see "Out of scope".

The build-stage questions in the ledger since 2026-12-20 have another shape. Every one is the builder saying "shift
time is up, the card is not finished, send me back to Build":

| Card | Questions of this kind (ledger) | Answer each time |
|---|---|---|
| GWP-834 (Plain words 3/7, large, in build now, 10 shifts used) | fb4fd65d, 654b973b, d79d2ccc ("shift 4"), 5217785e ("shift 5"), ... | "Continue GWP-834 on this branch next shift; no split (ruling stands)" |
| GWP-592 (merge check 2/5) | 0ccaf886, 510b8529, 015751f0, ... | "continue on this branch next build shift" |
| GWP-397 | c8530752, 3e34d3b1 | "keep one card and continue on the same branch" |
| GWP-616, GWP-598, GWP-62, GWP-318 | 163b7896, aef0e9af, 06276b85, 01e25510 | the same |

GWP-834 is the only card of this kind that is still active in build (`aom card facts GWP-834`: stage `build`, status
`claimed`). The detector only reports active cards, so GWP-834 is almost certainly the card behind this occurrence.
The ledger has at least four of these questions from it. Its "see my progress note just before this" shows extra
mid-shift notes too, so 5 counted question shifts in 2 hours is likely.
I could not read the production `shifts` rows from this sandbox, so the exact 5 shifts are not confirmed. The fix
below does not depend on which card it was: GWP-592, GWP-397 and GWP-616 went round the same way before.

### 2. Why it goes round: a builder cannot end an unfinished shift any other way

The loop, step by step:

1. A large card does not fit in one build shift (60 to 90 minutes). The answerers and the CEO have ruled many times
   that a builder must not hand off half a card. A partial handoff goes to review and burns a review round.
2. The shared shift instructions give a builder only two ways to end a shift:
   `packages/shared/src/prompt/instructions.ts:89-117` lists the stage outcomes (for Build: `handoff` only,
   `code-v6.ts:124-133`) and `aom question`. Line 114 says: "Never end the shift without one of these commands ... If
   you are still blocked, commit what you have and run the question command (or the handoff command if the work is
   done) with a note that says what is finished". The builder role text (`roles/builtin.ts`, step 6) only knows
   `aom handoff`.
3. So the builder ends every unfinished shift with a blocking question: "time is up, send me back to Build".
   `raiseQuestion` parks the card and routes the question. An answerer runs a **question shift** (counted by
   `COUNTED_QUESTION_SHIFT_SQL`, `commands/loop-breaker.ts:248`), answers "continue", and the card goes back to the
   queue. The next build shift does the same.
4. Each build shift therefore costs one counted question shift (more with extra progress questions), plus an
   answerer's shift and a card parked as Blocked for nothing. After 5 in 2 hours, `detectLoops`
   (`ceo/detectors.ts:94-123`) and `questionLoopEvents` fire. The platform files this bug, and because it is critical,
   the build stage is paused.

The detector is not wrong: the card really does go "ask, answer, ask again". The gap is that a normal state ("not
finished yet, nothing blocks me, I go on next shift") has no report of its own, so it shows up as a question.

Ending the shift without a report is no way out either. A builder that just lets the time run out ends `timeout`.
That is counted as a failed shift (`FAILED_OUTCOMES`, `loop-breaker.ts:19`; `failedShifts` in the budget), and the
instructions forbid it.

### 3. Paths ruled out

- **GWP-163 path (dependency wait):** fixed. `handlers.ts` resolves `card.depend` through `cardOfShift`, and
  `question.ts` has the `aom block` line. No build-stage dependency-wait questions since.
- **Miscounting:** hops (`peer/ba/ceo/desk` trail steps), refused, failed and lost shifts, system-asked items,
  stop-loss arbitrations and superseded items are excluded (`COUNTED_QUESTION_SHIFT_SQL`). The escalation trail steps
  are unchanged (`EscalationStepSchema`). GWP-615 colleague consultations run as `consult` shifts, not `question`
  shifts, and an item carried by a consultation gets no question shift (`dispatcher/questions.ts:64-65`). So this is
  not a counting bug: each counted shift is a real answer to a real question.
- **Repeat guard / dedup:** each "time is up" question has different wording (a different batch and hit count), and
  a handoff never happens between them. The guard is not meant to catch progress reports, and it should not.

## Options

| | Change | For | Against |
|---|---|---|---|
| **A** | A builder report for "not finished, continue next shift": `aom continue --note "<done / next>"`. It is terminal, posts the note on the thread, releases the claim with the card staying queued in Build on the same branch, and raises no question. The runner refuses it when nothing was committed in the shift. Only offered at a build stage, and only when the server says so in the brief | Removes the cause: no desk item, no question shift, no answerer's shift, no Blocked park. The card's own budget (stop-loss shifts limit) still bounds an endless "continue". The previous builder is already preferred by the dispatcher (`previousBuilderSql`, `candidates.ts:343`) | New report kind across shared, runner and server (about 150 lines of product code plus tests) |
| B | Do not count a question shift when the card has new commits since the previous one | Server-only | Hides the symptom only. Every build shift still costs a question, an answerer's shift and a Blocked park. Needs head-per-question bookkeeping |
| C | Prompt only: "when time runs out, `aom comment` your progress and let the shift end" | Tiny | The shift ends `timeout` or `no_report`, counted as a failed shift. It contradicts "never end without a command", and the loop breaker counts it |
| D | Raise `QUESTION_LOOP` thresholds | | Hides real loops. Ruled out by the card |

## Recommendation

Option **A**.

## Design

### 1. Shared protocol: `packages/shared/src/protocol/ipc.ts`

```ts
/** A builder's unfinished shift: the work so far is committed, the card stays in Build and the next shift goes on. */
export const ContinueReportSchema = z.object({
  kind: z.literal('continue'),
  note: z.string().min(1).max(20000),
});
```

- Add it to `ShiftReportSchema` (the discriminated union) and to `isTerminalReport` (`r.kind === 'continue'`).
- `packages/shared/src/cards/types.ts` `ClaimReleaseReason`: add `'continue'` (additive enum value). Grep every user of
  `ClaimReleaseReason` and of `report.kind` (web labels, exhaustive switches in the runner supervisor, the review
  benchmark `card-run.ts`) and add the case where a switch must be exhaustive.

### 2. Shared brief flag: `packages/shared/src/protocol/runner.ts` `ShiftBriefSchema.shift`

```ts
/** GWP-866: the server takes `aom continue` at this stage (a build stage). Absent: an older server; the line is not shown. */
continueAllowed: z.boolean().optional(),
```

The runner renders the instructions from its own copy of shared (`apps/runner/src/aom/aom-cli.ts`,
`devops/requests.ts`). The flag keeps a new runner on an old server from offering a verb that server would refuse,
and an old runner never sees it.

### 3. Server

**`apps/server/src/runner-gateway/brief.ts:661-680`** (card shift brief): set `continueAllowed: true` when
`stage.claimRole === 'builder'` (the Build stage, and a rework build). Leave it absent elsewhere.

**`apps/server/src/commands/shifts.ts` `applyShiftReport`**, next to the `question` branch (line 328):

```ts
if (report.kind === 'continue') return continueCard(ctx, tx, shift, card, agent, report);
```

`continueCard` (in `shifts.ts` or a small new `commands/continue.ts`):
- Load the workflow stage (`loadWorkflowById` + `getStage`). Refuse with `{ accepted: false, error: '`aom continue`
  is for a build stage: hand off or ask instead' }` when `stage.claimRole !== 'builder'`.
- Events: `cardMessage(card, { kind: 'agent', agentId: agent.id }, 'comment', `Not finished; the next build shift
  goes on on this branch.\n\n${report.note}`)`, then `releaseClaimEvents(tx, card, 'continue', null, null, [message])`.
  The `ClaimReleased` projection already sets `status='queued'` and keeps the stage, branch and worktree. Append them
  and return `{ accepted: true, message: 'The card stays in Build; the next shift continues on this branch.' }`.
- No desk item, no `CardAffinitySet` (the dispatcher already prefers the card's previous builder), no handoff row.

**`applyShiftEnded`** (`shifts.ts:2378-2433`): no change needed. The claim is already released, so the release branch
is skipped and the shift ends `reported`. Optional: record `reportOutcome: 'continue'` for measurement. You can find
it, for example, from the `ClaimReleased` of this shift's claim. Skip this if it needs a new column.

The `card_handoffs` "already reported" guard (line 291) does not apply. A second terminal report in the same shift is
refused by `card.claim_shift_id !== shift.id` and by the runner's `reportState`.

### 4. Runner

**`apps/runner/src/aom/aom-cli.ts`**: verb `continue` (arity 0, `--note` required, the same text-flag helper as
`comment`), sending `{ kind: 'continue', note }`. Usage line: `continue --note "<what is done, what is next>"
builder at Build: the card is not finished; end the shift and go on next shift (nothing is asked)`.

**`apps/runner/src/shifts/supervisor.ts` `submitOnce`**: for `report.kind === 'continue'`, refuse
(`rejected(...)`, not sent) when the card branch has no commit since the shift started (HEAD equals `s.startSha`
after the usual autocommit of pending changes), with: "Nothing was committed in this shift. Commit your work first;
if something blocks you, ask with `aom question`." A shift that made no progress must not be able to say "continue".
Use the same HEAD read the handoff path uses.

### 5. Prompt: `packages/shared/src/prompt/instructions.ts`

Only when `brief.shift.continueAllowed`:
- In "Other commands", add: ``- `aom continue --note "<what is done, what is next>"`: the card is not finished and
  nothing blocks you (for example the shift time is nearly up): commit, then end the shift with this. The card stays in
  Build on this branch and the next shift goes on from your note. Never ask a question just to be sent back to
  Build.``
- In the line-114 paragraph, change "If you are still blocked, commit what you have and run the question command (or
  the handoff command if the work is done)" so that, when the flag is set, it reads "... run the question command if
  something blocks you, `aom continue` if the work is not finished, or the handoff command if it is done ...". Keep
  the text unchanged when the flag is absent, so existing snapshots of the other roles stay the same.

### 6. Docs

- `docs/RUNNER.md`, the `aom` verb list: one entry for `aom continue`, worded like the prompt line.
- `docs/ARCHITECTURE.md`, the report kinds (section 13.4 IPC / the terminal reports list): add `continue`, "builder
  only, releases the claim, the card stays in Build, no question".

Nothing changes in the loop counters, the detector, the workflow definitions or the database schema.

### Regression tests (new files; do not modify existing test files)

**`apps/server/test/build-continue.test.ts`** (DB-backed). Copy the setup from `question-loop-hops.test.ts`
(`createWorld` with `AOM_FIRST_RUN_HIRE_CAP: 'false'`, `connectRunner`, pipeline, `reset`, `cardRow`, `itemsOf`,
`nextShift`), and `questionShiftCount` from `commands/loop-breaker.ts`, `detectLoops` from `ceo/detectors.ts`.

1. **"an unfinished build goes on shift after shift without a question"**: hire builder Bea, card A in build. Five
   times: `nextShift('Bea', 'card')` is card A; send the report `{ kind: 'continue', note: 'batch <n> done; next:
   ...' }` → `accepted`; `r.ended(shiftId, 'reported')`. After each round: card A `queued`, stage `build`, no desk item
   for A (`itemsOf`), `retry_after` NULL. At the end: `questionShiftCount(pool, A.id, new Date(0)) === 0`,
   `detectLoops(pool)` has no `loop:questions:${A.id}`, and the thread has the five notes. **Without the fix the first
   report is refused (unknown report kind), so the only way on is a question. That is the bug.**
2. **"the loop guard still catches a real ask-answer-ask loop"**: Bea asks the old blocking "time is up, send me back
   to Build" question five times, answered by a hired architect in question shifts. Expect `questionShiftCount === 5`
   and the `loop:questions` detection. This keeps the guard honest; it passes before and after.
3. **"continue is refused outside a build stage"**: a reviewer at `review` sends `continue` → `accepted: false`, the
   error names the build stage, and the claim is unchanged.
4. **"the brief offers continue only at build"**: the card shift brief at build has `shift.continueAllowed === true`;
   at review it is absent.

**`apps/runner/test/aom-cli-continue.test.ts`**: the CLI sends `{ kind: 'continue', note }`, and refuses without
`--note`. Plus a supervisor-level test next to the existing report tests: `continue` with HEAD equal to the start
commit is refused and nothing is sent; after a commit it is sent.

**`packages/shared/test/build-continue-prompt.test.ts`**: `renderInstructions` with `continueAllowed: true` contains
`aom continue` and the changed blocked sentence. Without the flag the "How to report" section is byte-for-byte the
current text. `ShiftReportSchema` parses `{ kind: 'continue', note }`, and `isTerminalReport` is true for it.

Run: in `apps/server` `build-continue.test.ts`, `question-flow.test.ts`, `question-loop-hops.test.ts`,
`question-loop-refused.test.ts`, `question-loop-stage*.test.ts`, `question-loop-stop-loss.test.ts`,
`reporter-detectors.test.ts` (with `AOM_TEST_RUN_ID=<unique>`; the server DB tests need the test Postgres at
127.0.0.1:5433). In `apps/runner` the new tests plus the existing `aom-cli-*.test.ts`. In `packages/shared`
`build-continue-prompt.test.ts`, `prompt.test.ts`, `m7.test.ts`, `question-dependency-prompt.test.ts` and the
instruction snapshot tests. Show once that test 1 fails with the server branch removed, and say so in the handoff.

### Callers and users to check

- `ShiftReportSchema` / `isTerminalReport`: runner `supervisor.ts` (9281, 9297, 10020), `review/benchmark/card-run.ts:191`,
  the server `applyShiftReport` and the gateway. A new union member must not fall into an "unknown kind" branch that
  crashes. The consult (`supervisor.ts:9309`), question, devops, BA-task and CEO shift paths refuse anything that is not
  theirs, so `continue` there must be refused (it is: those paths return before the card branch, or only accept their
  own kinds). Check each.
- `ClaimReleaseReason`: event schema, `ClaimReleased` projection (generic, unchanged), any web or report label map.
- `renderInstructions` snapshots: unchanged when the flag is absent.

### Risks

- An agent may say `continue` for ever on a card that is too big. The card's own budget (stop-loss shift limit, for
  example 25 shifts for a large card) still stops it and asks for arbitration, as today. The runner's "a commit is
  needed" rule stops a no-progress continue.
- A builder could use `continue` instead of asking a real question. The prompt line restricts it to "nothing blocks
  you", and a blocked builder gains nothing from it: the next shift faces the same block.
- A new runner on an old server: the line is not shown (no flag). An old runner on a new server: the flag is ignored,
  and behaviour is as today.

### Out of scope (noted, not fixed here)

- GWP-841, the design-stage variant: a design whose card brief says "do not design before X merges" is restarted
  read-only while its dependencies are unmerged (the backlog #80 exception in `candidates.ts:307-313`), and every
  answer starts it again. That is the investigate stage and a different rule. It belongs to its own card. The
  GWP-264/GWP-432 investigate loop investigations are the place to start.
- GWP-834 itself: after this fix lands, its builder will use `aom continue`. Until then it will keep asking. The BA or
  CEO can tell its builder in the thread to hand off nothing and let each shift end with a single question (as now);
  nothing else is needed.

## Acceptance criteria → design

| Criterion | Covered by |
|---|---|
| The failure no longer happens | Design 1-5: an unfinished build shift ends with `aom continue`, which raises no question. No question shift is counted, the card is not parked, and it goes back to Build for the same builder. The prompt tells builders to use it instead of a "send me back to Build" question |
| A regression test reproduces the bug without the fix and passes with it | `build-continue.test.ts` test 1: five unfinished build shifts in a row, no counted question shift, no loop detection. Without the fix the report is refused and only a question is left. Test 2 shows the guard still catches a real ask-answer-ask loop |
