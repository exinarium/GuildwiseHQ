# GWP-349 The planner's "missing fields" question goes to the BA's specify step, not round a question shift

## 1. Question

When the planner finds that a card lacks the fields it needs (requirements, acceptance criteria, affected areas,
constraints, test plan, repository), its question goes to a question-shift agent that cannot write card fields. On
GWP-343 this went round four times. The question should start the BA's specify step for the card, or reach the CEO (Ada)
when the BA cannot specify it. Planning should then resume without the owner, and a repeat must not start another round.
Planner questions that are not about missing fields keep today's route.

Open point from planning: which route is "the question reaches Ada". It is answered in 2.5.

## 2. Findings

### 2.1 Where the loop comes from

1. The planner hands in `aom plan` (outcome `planned` of the `planning` stage, `code` v6 to v8). In
   `apps/server/src/commands/shifts.ts` (about line 343) a success outcome is refused when the stage it leads to lacks
   its `requiredFields`. The refusal says: `... required fields are missing (...); ask the manager or update the card`.
2. The planner can only write the Card Brief, not card fields, so it does what the text says: `aom question`.
3. `raiseQuestion` (`commands/questions.ts`) routes it down the escalation chain (`nextRoute` in
   `commands/escalation.ts`). With an active CEO the route ends at the CEO, as a **question shift**
   (`runner-gateway/question-brief.ts`).
4. A question shift can only `aom answer` or `aom escalate` (`applyQuestionReport`). It cannot run `aom ceo act`, and
   even `aom ceo act specify` only takes **draft** cards (`ceo/actions2.ts` `specify`). A card in planning is `queued`
   or claimed, not a draft. So Ada writes the field values into her answer text (ledger 7ab7ed1a, c368c28a), the answer
   unblocks the card, the planner is dispatched again, `aom plan` is refused again, and the round starts over.
5. The loop breaker (`questionLoopEvents`, `QUESTION_LOOP`) only steps in after several rounds, and `repeatGuard` only
   catches near-identical wording. The planner's wording changed each round, so neither stopped it early.

How the card reached planning without its fields is a separate problem (webhook cards that skip specify, GWP-347).
`specifyCardIn` and `createCardIn({specify:true})` both check `missingForSpecify` over the whole success path, so a card
specified the normal way always has every field.

### 2.2 The BA's specify step already exists, but only for drafts

`commands/spec-card.ts` is a `spec_card` BA task: `queueSpecCardTask` (one open task per card, under the card lock),
`buildSpecCardTask` (the missing keys via `cardMissing` → `missingForSpecify`, with repository scoping when the card has
no repository in a project with several), and `applySpecCardReport`:

- `done`: the fields (and repository) are patched under a savepoint, `cardMissing` is checked again, then `specifyCardIn`
  emits `CardSpecified` and the card enters `planning`. The planner is dispatched again on its own.
- `fail`: `needsSpecifyingItem` creates a `spec_needed` desk alert with the BA's note (`why`). It is pinned for the
  owner, except when it is a repository-scoping card. That one is **unpinned**, so the CEO routing interceptor holds it
  for the CEO's triage.
- `runSpecCardFallback` (no BA took it, or it failed twice) creates the same alert.

`applySpecCardReport` cancels the task when the card is no longer a draft. So a card in planning must first become a
draft.

`commands/ba-intake.ts` `completeDraft(ctx, tx, orgId, owner, cardId, missing)` decides who completes a draft:
`splitMissing` sorts out the keys the BA cannot write (`other`); with repository scoping, `scopingAgentRole` picks the BA
or the architect; without a BA it returns `queued:false` with a plain reason. It always queues with
`userActor(owner.id)`.

### 2.3 The precedent: needs split sends a non-draft card back to the BA from an agent report

`commands/needs-split.ts` `requestNeedsSplitIn` (called from the architect's design report through
`commands/design-size.ts`) already does what this card needs:

1. It appends its own card event (`CardNeedsSplitRequested`), which is also the once-only marker.
2. It moves the card to the workflow's `initialStage` through `moveCardIn`. The stage is manual, so the status becomes
   `draft`, the claim is released and the blockers are dismissed. It runs as `splitOwner(tx, card)` with
   `actor: agentActor(agent.id)`.
3. It queues the `spec_card` task and writes a thread note.
4. The architect's report is **accepted** with no `StageCompleted` (`stopForSplit` in `shifts.ts`) and the message
   "... Finish now."
5. A second time goes to a person, not to the BA again.

This card follows the same pattern for missing fields at planning.

### 2.4 Detection must be structural, not by wording

"Is this a missing-fields question?" cannot be read reliably from the planner's free text. The server already knows the
answer: the card is in the planner's stage, and `cardMissing(card)` (the `missingForSpecify` keys) is not empty. In that
state `aom plan` cannot succeed, so specifying the card is the only useful next step, whatever the question says.

The planner's stage is identified by `stage.claimRole === 'planner'` (`planning` in `code` v6 to v8; the architect works
it as `fallbackRole` when no planner is hired). Older workflows (v3 to v5) have no such stage and are unchanged, and so
are the architect's own design stage and every other stage.

### 2.5 "Reaches Ada" means the CEO's triage of an unpinned alert, not a question shift

There are two ways to the CEO:

- **The escalation chain** (`nextRoute` → `ceoRoute`): this is a CEO question shift, which is the loop. AC3 rules it
  out ("no further question shift starts").
- **Desk triage** (`ceo/routing.ts`): an unpinned, non-blocking alert is held for the CEO's triage and wakes her. There
  she has her full verbs (`specify`, `cancel-card`, `message`, `triage` to the owner, ...). The hold ends at the
  deadline, so the owner sees the item if she cannot decide. With no CEO active or reachable, the item goes straight to
  the owner's desk. Repository-scoping failures already use this (ARCHITECTURE.md, "Repository scoping").

So the CEO route is: the `spec_needed` alert, **unpinned**, carrying the BA's note. No change is needed in
`escalation.ts` or `endQuestionShift`.

## 3. Options

| | Option | For | Against |
|---|---|---|---|
| A | **Act on the plan report.** At the planner stage, a success outcome on a card with `cardMissing` not empty is accepted as "returned to the BA": the card goes to Spec as a draft, a `spec_card` task is queued, and the shift ends. | Deterministic, structural, one place. Follows the needs-split precedent. The planner never needs to ask. | Planning runs once more after the BA (a short Haiku pass). |
| B | **Act on the question.** In `raiseQuestion`, a question from the planner stage on a card with `cardMissing` not empty goes to the same return instead of the chain. | Covers a planner that asks without trying `aom plan` (GWP-343 asked after the refusal, but it might ask first). | Alone it does not stop the refusal → question pattern. |
| C | Let question-shift agents (or the CEO in a question shift) write fields. | Small. | Ruled out by the constraints. |
| D | Detect "missing fields" by the question's wording. | No new state. | Fragile. It already failed: the wording changed every round on GWP-343. |

## 4. Recommendation

**A and B together, sharing one helper.** A is the main path. B covers a planner that asks first: it diverts a
blocking question, and refuses a non-blocking or waiting one with the instruction to hand in the plan, so that A takes
it. Add a once-per-card marker event so the return to the BA happens at most once. Any later case goes to the CEO's
triage alert. The loop breaker stays as the backstop.

## 5. Design

### 5.1 New helper: `returnToSpecIn` (new file `apps/server/src/commands/spec-return.ts`)

```ts
/** The planner found the card incomplete: back to Spec as a draft, to the BA once, else to the CEO's triage. */
export async function returnToSpecIn(
  ctx: Ctx, tx: Tx, cardIn: Row, agent: Row,
  opts: { missing: string[]; note?: string; question?: string },
): Promise<{ route: 'ba' | 'architect' | 'ceo'; taskId?: string; message: string }>
```

Steps, all in the caller's transaction:

1. `card = SELECT * FROM cards WHERE id=$1 FOR UPDATE`.
2. `previous = await specReturnCount(tx, card.id)`, which counts
   `SELECT count(*) FROM events WHERE stream_id=$1 AND type='CardReturnedForSpec'` with `streamId.card(id)`. The same
   pattern is used in `tester-loop.ts`. No migration is needed.
3. Append `CardReturnedForSpec { cardId, fromStage: card.stage, missing, agentId, round: previous + 1 }`. This is a new
   card event in `packages/shared/src/events/card.ts`. A projector is not required: `pg-event-store` skips events that
   have none. If you add one, keep it to `updated_at`.
4. `moveCardIn(ctx, tx, await splitOwner(tx, card), card, def.initialStage, reason, { actor: agentActor(agent.id), by: agent.name })`.
   The reason is `"Missing <missingText(missing)>: back to the BA to be specified before planning"`. Moving to the manual
   initial stage makes the card a `draft`, releases the claim and dismisses blockers that only this card holds, exactly
   as needs split does. `splitOwner` is exported from `spec-card.ts`.
5. Thread note (`cardMessage`, `kind:'system'`). It says what is missing and who it went to. If the planner wrote a
   note, keep it verbatim ("Planning note kept from <agent>: ..."), and the question text when B fired, so the next
   planning shift finds them on the thread.
6. Route:
   - `previous === 0`: call `completeDraft(ctx, tx, card.org_id, owner, card.id, missing, { actor: agentActor(agent.id) })`.
     This needs a small change: `completeDraft` gets an optional `opts.actor`, passed to `queueSpecCardTask`; the
     default stays `userActor(owner.id)`. If `queued` is true, the route is `ba` or `architect` (scoping).
   - `previous > 0`, or `completeDraft` returned `queued:false` (no BA or architect, or a key only a person can set):
     create the `spec_needed` alert, **unpinned**, with the reason (`"already sent to the BA once and still lacks ..."`
     or `completeDraft`'s text). The route is `ceo`. Reuse `needsSpecifyingItem` (5.3). It takes a task row today: give
     it the card and the org and project ids instead, or a minimal `{ org_id, project_id }`.
7. Return the message for the agent: `"Recorded. <REF> lacks <missing>, so it went back to the <BA|architect> to be specified instead of being planned. Your note is kept on the card thread; planning runs again once the fields are written. Finish now."`
   For `ceo`: `"... it is parked as a draft and the CEO was told (it already went to the BA once). Finish now."`

### 5.2 Path A: the plan report (`apps/server/src/commands/shifts.ts`, at the missing-fields check, about line 343)

Before the existing refusal:

```ts
if (outcome.kind === 'success' && stage.claimRole === 'planner') {
  const missing = await cardMissing(tx, card);           // full missingForSpecify set, not only the next stage
  if (missing.length) {
    const r = await returnToSpecIn(ctx, tx, card, agent, { missing, note: report.note });
    return { accepted: true, message: r.message };
  }
}
// existing next-stage refusal stays as it is for every other stage
```

Why the full `missingForSpecify` set and not only the next stage's `requiredFields`: `planning → investigate` needs only
title, type, context, requirements and repository. A card without a test plan would pass planning and then loop at
design → build. The specify step writes the whole set at once, and the test plan's E2E case ("an empty test plan goes
through the BA") needs it. Check that no existing planning test plans a card with incomplete downstream fields. Cards
built through the test helpers are specified, so they have every field.

The report is accepted with no `StageCompleted`, no handoff and no planning note on the card (the needs-split precedent).
The runner treats an accepted outcome as terminal and ends the shift. Write the return before any other planning
side-effects, at the same point as the refusal, so nothing else of the report is applied.

### 5.3 Path B: the planner's question (`apps/server/src/commands/questions.ts`, `raiseQuestion`)

Right after the `report.converts` branch, **before** the ledger duplicate check (GWP-343's own ledger entries would
otherwise refuse it as "similar"):

```ts
const stageDef = /* workflow stage of card.stage */;
if (stageDef?.claimRole === 'planner' && card.claimed_by_agent_id === agent.id) {
  const missing = await cardMissing(tx, card);
  if (missing.length) {
    if (!report.blocking)   // non-blocking or --wait: not terminal for the runner, so do not move the card under it
      return { accepted: false, error: `${card.ref} lacks ${missingText(missing)}: do not ask. Hand in your planning note with \`aom plan --note "..."\`; the server sends the card to the BA to write the fields.` };
    const r = await returnToSpecIn(ctx, tx, card, agent, { missing, question: report.text });
    return { accepted: true, message: r.message };
  }
}
```

A blocking question is terminal (`isTerminalReport`), so the shift ends as it does for any blocking question. No
`QuestionRaised` is written, so no question shift starts. A refused non-blocking question leaves the agent running, and
its next `aom plan` goes through A. Questions in other stages, and planner questions on complete cards, are unchanged
(AC5).

### 5.4 The BA's specify step and its failure

- `applySpecCardReport` `done`: unchanged. `specifyCardIn` → `CardSpecified` → `planning`, and the planner is
  dispatched and plans (AC2).
- `applySpecCardReport` `fail` and `runSpecCardFallback`: the alert is **unpinned** when
  `await specReturnCount(tx, card.id) > 0`, as well as for scoping as today. So it is held for the CEO's triage with the
  BA's note in the title and body (AC3). Mention the return in the body: "It came back from planning because it lacked
  ...". Other failed `spec_card` tasks keep their pinned owner alert. Change: `needsSpecifyingItem(..., scoping, { pinned })`,
  or compute `pinned = !scoping && !returned` inside it.
- The card stays a draft in Spec. It cannot reach planning again without its fields, because specify checks them all.
  If a person moves it there anyway, A finds `previous > 0` and goes to the CEO alert, with no second BA task (AC4).

### 5.5 Planner role text (recommended, small)

Add one line to `PLANNER_INSTRUCTIONS` (`packages/shared/src/roles/builtin.ts`): "If the card lacks requirements,
acceptance criteria, affected areas, constraints, a test plan or a repository, do not ask about it: hand in `aom plan`
with your note, and the server sends the card to the BA to complete it." Follow how other built-in role text edits were
shipped (check `lean-role-bump.test.ts` and the role `version`). If that needs a role version bump with test churn,
leave it out: A and B work without it.

### 5.6 Docs

- `docs/ARCHITECTURE.md`, at the `spec_card` and repository-scoping paragraphs (about line 1403): describe the planner
  return (`CardReturnedForSpec`, once per card, the unpinned alert for the CEO's triage).
- `docs/design/ceo-front-door.md` section 2.4, if it lists who queues `spec_card`.

### 5.7 Files

| File | Change |
|---|---|
| `packages/shared/src/events/card.ts` | New `CardReturnedForSpec` event |
| `apps/server/src/commands/spec-return.ts` (new) | `returnToSpecIn`, `specReturnCount` |
| `apps/server/src/commands/shifts.ts` | Path A at the missing-fields check |
| `apps/server/src/commands/questions.ts` | Path B in `raiseQuestion` |
| `apps/server/src/commands/ba-intake.ts` | `completeDraft` optional `actor` |
| `apps/server/src/commands/spec-card.ts` | `needsSpecifyingItem` unpinned for returned cards; usable without a task row |
| `packages/shared/src/roles/builtin.ts` | Optional planner line (5.5) |
| `apps/server/test/planner-missing-fields.test.ts` (new) | Server tests (section 7) |
| docs | 5.6 |

No migration. No runner change: `missingPlanRefusal` in `apps/runner/src/forge/app-actor.ts` is about app identity and
has nothing to do with this. `escalation.ts`, `question-brief.ts` and `loop-breaker.ts` are unchanged; the loop breaker
stays as the backstop.

## 6. Acceptance criteria → design

| AC | How |
|---|---|
| 1. A missing-fields planner question starts the specify step, not a question shift | B (5.3) diverts a blocking question before routing. A (5.2) means the planner does not need to ask at all. No `QuestionRaised`, so no question shift. |
| 2. BA writes the fields → planning again without the owner, plan accepted | `applySpecCardReport` done → `specifyCardIn` → `planning`. The next `aom plan` finds `cardMissing` empty and is accepted. |
| 3. BA cannot specify → reaches Ada with the BA's note, no question shift | Unpinned `spec_needed` alert with the note → CEO triage hold (`ceo/routing.ts`). No chain routing. |
| 4. GWP-343 replay: at most one specify step, no repeated question rounds | The `CardReturnedForSpec` count limits the return to once. `queueSpecCardTask` keeps one open task. The card is a draft, so no planner shift and no question. A later return goes to the CEO alert. |
| 5. Other planner questions keep the question shift | B fires only in the planner stage on a card with `cardMissing` not empty. Otherwise `raiseQuestion` is unchanged. |

## 7. Tests (server, `apps/server/test/planner-missing-fields.test.ts`, lean helpers in `test/helpers/lean.ts`)

Setup: a lean team with a planner and a BA. Specify a card normally, then remove fields with SQL
(`UPDATE cards SET fields = fields - 'testPlan' - 'constraints'`) while it is queued in `planning`. This copies the
webhook bypass.

- (a) The planner reports `planned`: accepted. The card is `draft` in `spec`. There is one open `spec_card` task, one
  `CardReturnedForSpec`, and zero `shifts.kind='question'` rows for the card. The same holds for a blocking
  `aom question` in planning (B).
- (a') A non-blocking question in planning on the incomplete card is refused with the `aom plan` hint. No desk item.
- (b) The BA's `done` report with the fields → `CardSpecified` → planning. The planner reports `planned` → accepted,
  and the card is in `investigate`.
- (c) The BA's `fail` with a note: a `spec_needed` alert, `pinned=false`, whose body has the note. With an active,
  reachable CEO, its `triage` hold is set. No question shift.
- (d) GWP-343 regression: after (a) and a `done`, blank the fields again, move the card to planning (`moveCardIn` allows
  it while planning's own required fields are set), and the planner reports again. There is no second `spec_card`
  task, one unpinned alert, the card is a draft, and there are no question shifts. Also, a repeated blocking question
  while the card is a draft is impossible (no claim). Assert that the count stays at 1 spec task.
- (e) A complete card in planning: a blocking question goes through the chain as today (`QuestionRaised` with a
  route). An incomplete card in `investigate` (the architect's stage): the existing refusal text is unchanged.

Run the existing suites the change touches: `code-v6*.test.ts`, `needs-split*.test.ts`, `repo-scoping*.test.ts`,
`spec-card-dropped.test.ts`, `question-loop-*.test.ts`, `ceo-intake.test.ts`.

E2E (tester, on development): a card with an empty test plan reaches planning, goes through the BA and is planned
without owner action.

## 8. Risks

- **Planning tests with incomplete cards.** Path A uses the full specify set. A test that plans a card missing a
  downstream field would now see a return. Search the tests for cards that are queued directly with partial fields.
- **Order inside the group.** GWP-347 also routes drafts to `spec_card` and may touch `completeDraft`,
  `needsSpecifyingItem` and `spec-card.ts`. There is no hard code dependency: this card stands alone. When the same
  builder takes both, merge the `completeDraft` signature change once.
- **Ada cannot see drafts in her snapshot** (GWP-350). The alert carries the ref, and her verbs take refs, so triage
  works. Seeing the draft itself comes with GWP-350.
- **`moveCardIn` inside an agent's report** releases the claim with a `userActor` (`releaseEvents`). Needs split does
  the same and it works, so keep it.
