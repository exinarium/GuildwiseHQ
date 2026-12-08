# GWP-163: cards loop in stage build (code): question after question

## Question

The platform filed the question-loop bug for stage `build` of workflow `code` in project GWP (`loop_questions`,
5 question shifts in 2 hours, signature `loop:<GWP project>:code:build:questions`, 2026-12-08). Four fixes for this
signal are already on the branch:

| Fix | What no longer counts |
|---|---|
| GWP-1 | question shifts the runner refused (`rejected`) |
| GWP-5 | routing hops of one question, shifts without an answer, merged items |
| GWP-6/7 | system-asked items (stop-loss arbitrations), `asked_by_kind = 'agent'` only |
| GWP-9 | (stage label) the bug is filed under the stage the questions were asked in |

So which path still produces 5 counted question shifts? Is it a miscount again, or does the card really go round? If
it really goes round, why?

## Findings

### 1. The card behind this occurrence is GWP-152, and it really does go round

The ledger has at least seven answered questions from the GWP-152 builder (stage `build`, card "Support console:
visitor numbers from Google Analytics"), all asked within a few hours on 2026-12-08, all saying the same thing:

> GWP-152 is waiting on core card GWP-162 (AnalyticsReportingChanged) ... not merged. Please park this card until
> GWP-162 merges ... (ledger ed825039, 44465c2e, dcad5595, a08259be, cefd1414, b03e9271, 41d2cb6d, 8705f195)

Each one was answered by an agent in a question shift ("Confirmed: stay parked ... the BA or runner resumes you with the
GWP-162 merge commit"). These are distinct items with different wording (the GWP-162 stage changes: pre_review, review,
test_deploy, test), each answered by an agent, so the GWP-1/5/7 rules count each answer once. That is correct. The
detector is right: the card goes round "ask, answer, ask again".

`aom card facts GWP-152` (before this shift) showed **`"dependencies": []`, no blockers, status `queued`, stage
`build`, 19 of 25 shifts used**. The owner had decided (ledger 3c5746fe) that GWP-152 waits for the core card and
"once the card exists, add the block with `aom block --on dependency` and that card's ref". That dependency was never
recorded. The first answerer wrote: "I cannot see a dependency recorded on GWP-152 in the card facts, so the BA or owner
may need to add it with aom block."

### 2. Why it goes round: an answer cannot make the card wait for another card

The loop, step by step:

1. The builder finds that the dependency has not merged and asks a blocking question ("park me until GWP-162 merges").
   `raiseQuestion` parks the card (`Blocked`) and routes the item to the architect (topic `dependency`,
   `commands/escalation.ts:127`).
2. The architect answers in a **question shift**. `applyQuestionReport` (`commands/escalation.ts:492-594`) appends
   `QuestionAnswered`, and the projector `unblock` (`projections/desk.ts:114-161`) puts the card **back in the queue**.
   The only way an answer keeps the card parked is `--keep-blocked-until "<free text>"`. A person has to release that
   by hand, and the question prompt does not offer it anyway (`packages/shared/src/prompt/question.ts:8`,
   `ANSWER_COMMAND`).
3. Nothing holds the queued card back, because no dependency is recorded. The dispatcher starts the next build shift.
   The builder sees GWP-162 still not merged and asks again. Every round costs one counted question shift plus one
   build shift. The 5th one in 2 hours trips the loop guard and the platform bug.

The platform already has the right tool for "this card waits for that card": a **card dependency**. A card in build
with an unmerged dependency is not dispatched (`dispatcher/candidates.ts:225-241`). When the dependency lands it is
picked up again by itself. The architect, planner and BA may record one with `aom block --on dependency <REF>`
(`DEPEND_ROLES`, `commands/card-facts.ts:155`).

### 3. The bug: `aom block` is refused in a question shift

The answerer is an architect (in `DEPEND_ROLES`), but in a question shift the command cannot work:

- A question shift row has `card_id = NULL` (`projections/intake.ts:96-112`, `QuestionShiftDispatched`). The card is
  only on the desk item (`shifts.desk_item_id` → `desk_items.card_id`).
- `runner-gateway/handlers.ts:1999-2001`: `card.facts` resolves the question's card first
  (`cardFactsRpc(ctx, await cardOfShift(ctx, shift), ...)`). `card.depend` does **not**:
  `cardDependRpc(ctx, shift, msg.params)`.
- `cardDependRpc` (`commands/card-facts.ts:173-178`) reads `own` from `shift.card_id` (NULL), so `own` is undefined,
  and `targetCard` finds no project. The command is refused with "the card to change must be a card of this shift's
  project", even with `--card GWP-152`.

So the one agent asked "please make this card wait for GWP-162", which also holds the role allowed to do it, is
refused by the platform. It can only answer "stay parked", and that answer puts the card back in the queue (finding 2).
`aom card facts` works in the same shift, which makes the gap easy to miss. The CLI (`apps/runner/src/aom/aom-cli.ts`
`block`) does not limit `aom block` by shift kind. The refusal is on the server only.

A second, smaller gap: the question instructions (`renderQuestionInstructions`) tell the answerer "you do not change
anything and you do not work the card". They never mention that the right answer to "wait for card X" is to record
the dependency. The architect's own role text mentions `aom block` only for its own card in a design shift.

### What was done in this shift (operational, not the fix)

The owner's decision for GWP-152 (ledger 3c5746fe) was to record the dependency, and that was still missing. I recorded
it from this design shift, where `aom block` works: `aom block --on dependency GWP-162 --card GWP-152` → "GWP-152 now
depends on GWP-162; only design may run until it has merged." GWP-152 will not be dispatched to build again until
GWP-162 merges, so this occurrence stops. It is add-only; the owner can remove it on the card.

### Paths ruled out

- Refused, failed, hop, merged and system-asked shifts: excluded by `COUNTED_QUESTION_SHIFT_SQL`
  (`commands/loop-breaker.ts:247`). Its tests (`question-loop-*.test.ts`) still match the code.
- A question shift that only comments: `comment` is not a terminal report (`supervisor.ts` `applyTerminalVerdict`
  only runs for terminal ones), so the shift ends `no_report` and counts as a failed attempt (`MAX_ATTEMPTS = 2`).
- Environment questions (`env-questions.ts`, 2026-12-02) go straight to the desk (`nextRoute` returns `desk` for
  `environment`), so they cause no question shift.
- `dedupMatches` / ledger matches (`question-brief.ts:92`, `questions.ts:93`): each GWP-152 question was accepted on
  purpose (a blocking question is refused only when it is a near-duplicate), and the repeat guard did not fire because
  the wording kept changing (the GWP-162 stage in the text). Even if it had fired, it would only have parked the card
  for the owner. The real gap is that the answerer could not record the wait.

### Is it a Guildwise bug?

Yes. A documented command (`aom block --on dependency`, `docs/RUNNER.md:1244, 1256`) that the answering role is allowed
to use is refused in exactly the shift where it is needed. The card then burns shifts (GWP-152: 19 of 25) and trips
the loop alarm, which pauses the build stage. Triage recorded: severity **degraded** (one card burns shifts, the alarm
pauses the stage, nothing lost), size **small**.

## Options

| | Change | For | Against |
|---|---|---|---|
| **A** | `card.depend` resolves the question's card like `card.facts` does (`cardOfShift`). One line in the question instructions: to make the asker's card wait for another card, record `aom block --on dependency <REF>`, then answer | One-line server fix plus one prompt line. Uses the existing dependency mechanism: the card waits by itself and resumes when the dependency lands, with no person needed. Same roles as today | Relies on the answerer using it (the prompt line covers that) |
| B | Tell answerers about `--keep-blocked-until` | No server change | A person has to release the card (free-text condition). For a dependency that is worse than A: the card waits after the dependency has merged too |
| C | Let builders record dependencies themselves | The asker fixes it at the source | Widens a role permission the design keeps for architect, planner and BA (test "a builder may not record dependencies"). That is an owner decision, not a bug fix |
| D | Change the loop thresholds or stop counting such questions | | It hides a real loop. The card brief rules it out |

## Recommendation

Option **A**.

## Design

### 1. `apps/server/src/runner-gateway/handlers.ts` (line ~2001)

```ts
if (msg.method === 'card.depend')
  return reply(...(await cardDependRpc(ctx, await cardOfShift(ctx, shift), msg.params)));
```

`cardOfShift` (same file, line 238) returns the shift unchanged when it has a `card_id` or no `desk_item_id`, so card
shifts behave exactly as today. For a question shift it sets `card_id` to the question's card. `cardDependRpc` then:
- checks the **answering agent's** role (`shift.agent_id`, unchanged): an architect, planner or BA may do it, and a
  builder or reviewer answering as a peer is still refused;
- records the dependency on the question's card (or on `--card <REF>` of the same project), cycle-checked, add-only.

Update the comment above the dispatch line ("... recording a dependency (also from a question shift, on the question's
card) ...").

### 2. `packages/shared/src/prompt/question.ts`, `renderQuestionInstructions`, section "Your job in this shift"

Add one line after "You may read the repository ...":

```ts
'If the asker\'s card has to wait until another card of the project has merged, record that with `aom block --on dependency <REF>` (architect, planner or BA; add only) and then answer. An answer alone sends the card back to the queue, and the asker will only ask again; with the dependency recorded the card waits and resumes by itself when that card has merged.',
```

Keep it unconditional (the role check is on the server). Do not change `ANSWER_COMMAND` or `ESCALATE_COMMAND`.

### 3. Docs (one line each)

- `docs/RUNNER.md:1256`: after "... build, review and test wait." add "It also works in a question shift: it then records
  the wait on the card the question is about (the answer to 'park me until X merges')."
- `docs/ARCHITECTURE.md` section 15 (question shifts), where the answerer's commands are listed: the same sentence.
  Skip it if that section lists no commands.

Nothing changes in the data model, the events, the protocol, the CLI, the dispatcher or the loop counters.

### Regression tests (new files; do not modify existing test files)

The runner flags changes to existing test files that the card does not name. Put the tests in new files.

**`apps/server/test/question-dependency.test.ts`** (DB-backed, like `question-loop-hops.test.ts`). Copy the setup from
`question-loop-hops.test.ts` (createWorld with `AOM_FIRST_RUN_HIRE_CAP: 'false'`, connectRunner, pipeline, `reset`,
`cardRow`, `itemsOf`, `nextShift(name, kind)`) and the `rpc` helper from `question-flow.test.ts:106-115`.

Test "an architect answering a question records that the card waits for another card":
1. `reset()`; hire Bea (builder, junior) and Ari (architect, senior). Create card A first, then card B (the dependency).
   To keep Bea off B, move B out of reach with SQL (for example `UPDATE cards SET stage='review' WHERE id=$1`, with no
   reviewer hired).
2. `nextShift('Bea', 'card')` must be card A. Bea asks a **blocking** question with `topic: 'dependency'`:
   "A has to wait until B has merged; please park it until then". Expect `accepted`, card A `blocked`.
3. `nextShift('Ari', 'question')`. `rpc(ari.shiftId, 'card.depend', { on: B.ref })` → expect `ok: true` and
   `/now depends on/`. **Without the fix this is `ok: false`, "the card to change must be a card of this shift's
   project".** Then check the `card_dependencies` row (A → B) and the thread comment.
4. Ari answers (`kind: 'answer'`), `r.ended(ari.shiftId, 'reported')`; end Bea's shift (`r.ended(bea.shiftId,
   'stopped')` or as the question flow tests do). Card A is `queued`.
5. Run the dispatcher a few times (`await p.dispatcher().run()` with `last_seen_at` refreshed). No `shift.start` of
   kind `card` for card A arrives. `questionShiftCount(pool, A.id, new Date(0))` stays 1.
6. Land B (`UPDATE cards SET status='done' WHERE id=$1`, or set `merged_into_working_at`). The next
   `nextShift('Bea', 'card')` is card A again.

Test "a builder answering as a peer still may not record a dependency": hire Bea and a senior builder Sam, card A and B
as above. Bea asks with `topic: 'code'` (routes to the senior builder). In Sam's question shift `rpc(..., 'card.depend',
{ on: B.ref })` → `ok: false`, `/architect, planner or BA/`. Without the fix the error is the project error, so the
regex shows the role check now runs on the question's card.

Optional, only if cheap: `card.depend` with `{ on: B.ref, card: '<ref of a card of another project>' }` in a question
shift is refused.

**`packages/shared/test/question-dependency-prompt.test.ts`**: build a brief and a `QuestionShift` like
`packages/shared/test/m7.test.ts:200-216` and assert `renderQuestionInstructions(...)` contains
`aom block --on dependency`.

Run (the server tests need the test database at 127.0.0.1:5433; if it is down, say so in the handoff):
`apps/server` `question-dependency.test.ts`, `question-flow.test.ts` (the `card.depend and card.facts` block must still
pass unchanged), `question-loop-hops.test.ts`, `question-loop-refused.test.ts`, `design-before-landing.test.ts`; in
`packages/shared` `question-dependency-prompt.test.ts`, `m7.test.ts`, `lean.test.ts`, `org-text-fencing.test.ts`.
Show once that step 3 fails with `handlers.ts` reverted, and say so in the handoff.

### Callers and users checked

- `cardDependRpc`: called only from `handlers.ts:2001`. Card shifts (with `card_id`) are unchanged by `cardOfShift`.
- `cardOfShift`: already used for `card.facts`. It reads only `desk_items.card_id`.
- CEO shifts never reach this line (`shift.kind === 'ceo'` returns earlier, `handlers.ts:1981`). DevOps, BA-task and
  release-prep shifts return earlier too.
- The CEO answering a question in a question shift has role `ceo`, which is not in `DEPEND_ROLES`. It stays refused.
  This is intended for now; see Risks.

### Risks

- An answerer may still answer "stay parked" without recording the dependency. The prompt line makes that unlikely.
  The loop guard still catches it after 5 rounds, as designed.
- If the CEO is the step that answers such a question, it still cannot record the dependency (role). Adding `ceo` to
  `DEPEND_ROLES` widens a permission, so it is left out. If it shows up, raise it as a backlog suggestion.
- A wrong dependency holds a card back. That is the same risk as today's `aom block` in a design shift: it is visible
  on the card and in `aom card facts`, and the owner removes it.

## Acceptance criteria → design

| Criterion | Covered by |
|---|---|
| The failure no longer happens | Design 1 and 2: the answerer of "park me until X merges" records the dependency in its question shift. The card is held out of build until X lands and resumes by itself, so the builder does not ask again. The live occurrence (GWP-152) was stopped in this shift by recording the dependency the owner had decided |
| A regression test reproduces the bug without the fix and passes with it | `question-dependency.test.ts` step 3 (`card.depend` in a question shift is refused without the fix, accepted with it). Steps 5-6 show the card is not re-dispatched until the dependency lands. The prompt test covers the instruction line |
