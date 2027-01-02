# GWP-669: hr-m7 "question answered up the chain" times out waiting for Sam's question shift

## 1. The question

Since the consultations work (GWP-615, merge `21dbeb57e`) merged, `apps/server/test/hr-m7.test.ts`, case *"a question answered up the chain still counts as blocked, but only the desk costs the manager time"*, fails with `timed out waiting for question shift for Sam`. The failure is deterministic (core CI run 51670545075, and devbox at `e89dc7e18`).

The card asks four things:
- Why does the senior builder never get the question shift?
- Does the product follow the approved GWP-615 design?
- Should the test or the product change?
- Do the statistics count a question a colleague answered in a consultation the same way as one answered in a question shift?

## 2. Findings

### 2.1 The cause: the second question is owner-only, so it goes to the Desk when it is raised

The case raises two blocking questions from Bea (junior builder), one on each card:

| item | text | options |
|---|---|---|
| i1 | `Which timezone do the reports use?` | `Yes, go on` / `No, stop` (`twoOptions()`) |
| i2 | `Should invoices round totals?` | same |

GWP-615 added an owner-only check to `raiseQuestion` (`apps/server/src/commands/questions.ts`). It calls `ownerOnlyOfQuestion({topic, text, options})` from `packages/shared/src/ceo/owner-only.ts`, which looks for keywords by category:

```ts
['spending', /\b(budgets?|spend(?:ing)? (?:money|more)|pay for|payments?|invoices?|plan upgrade|upgrade (?:the|our) plan)\b/i],
```

I ran the classifier read-only on the test's texts (`node --experimental-transform-types`):

```
"Which timezone do the reports use?"         null
"Should invoices round totals?"              spending
"Which port does the dev server use?"        null
"Should report totals be rounded to cents?"  null
```

So for i2 `raiseQuestion` calls `nextRoute({... ownerOnly: true})`. The guard `if (i.ownerOnly) return desk;` in `apps/server/src/commands/escalation.ts` then sends the item **straight to the owner's Desk** (`routedTo: 'manager'`, `data.ownerOnly = {category: 'spending'}`). It is never routed to Sam. `questionShift('Sam', i2.id)` dispatches over and over, but `questionPass` only takes items with `routed_to = 'agent'`, so after 15 s it times out with the message in CI.

i1 is not affected: it is still routed to Sam and his first question shift starts as before. The failing wait is the **second** one, `s2`. Both waits have the same timeout message, which is why this was not obvious from the CI log.

Before GWP-615, `nextRoute` had no owner-only guard. i2 then went to the previous holder or to a senior of the asker's role, which is Sam, and the test passed.

### 2.2 The three candidates on the card, checked

| candidate | verdict | why |
|---|---|---|
| (a) the consultation step carries the question instead of a question shift | **Not the cause** | `startColleagueStep` opens a consultation only when `canConsult()` is true. That needs the colleague's workstation to announce `consult-chain:1` (`CONSULT_CHAIN_CAPABILITY`). hr-m7's `w.connectRunner()` announces no capabilities except the local vault one, so `canConsult` is false. No consultation is opened, `questionPass` / `blockedQuestionPass` do not skip the item, and the question shift carries the step (design 3.1 B fallback). |
| (b) the chain's time limits (`questionClockStep`, `consultChainPass`, `blockedQuestionPass`, `escalateStalled`) | **Not the cause** | The question clock runs only for orgs with an active CEO (`activeCeoOrgs`), and hr-m7 hires no CEO. `consultChainPass` only ends `kind='question'` consultations, and there are none. hr-m7 mocks `blockedQuestionPass` to 0. `questionPass` escalates a stalled item only when the agent is unreachable; `advance()` sends a heartbeat first, so Sam is reachable. |
| (c) the question had already gone on to Ada or the Desk before the senior's step | **The cause, through the owner-only rule** | i2 is on the Desk from the moment it is raised. Neither the chain nor a timer moves it there: the owner-only rule of design 4.6 puts it there at raise, because of the word "invoices". |

### 2.3 Checked against the approved GWP-615 design

- **Section 2.1, "The question chain (M7, Lean Team v3)":** before GWP-615, the raise step tried, in order, the topic route, the previous holder, then a senior of the asker's role, which is why i2 used to reach Sam. Section 2.6 notes that a free-text `aom question` had no owner-only marker.
- **Section 4.6, "Owner-only decisions", rule 2:**
  - It specifies `ownerOnlyOfQuestion` with the keyword list, and names `spending (budget, spend, pay, invoice, plan upgrade)` explicitly.
  - It says: "`raiseQuestion`: an owner-only question goes **straight to the desk**".
- **Section 4.1 (overview diagram):** "owner-only (4.6) ──► the Desk directly, never answered by an agent".
- **Section 6, Risks, "Keyword classifier":** "A false hit only sends the question to the owner". The design accepts that a question such as "Should invoices round totals?", which is really a business rule, goes to the owner.
- **Section 4.4 A (the chain) and 3.1 B (the fallback):** the product follows both. Without the chain capability, the question shift carries the colleague step, and nothing is lost or skipped.

**Conclusion: the product does what the approved design says.** No question is lost and none skips the colleague against the design: i2 skips the colleague *because* the design makes it owner-only. The test's question text now hits the owner-only list by chance. So the test is adapted, not the product (card constraint: "do not change product behaviour that matches it just to make the old test pass").

### 2.4 Statistics: a consultation answer counts the same as a question-shift answer

Two statistics are involved.

**1. Blocked rate** (`/api/agents/:id/stats` → `blockedRate`, `hr/track-record.ts`).
- It is `count(cards WHERE agent_card_stats.questions > 0) / touched`.
- `questions` is counted on `QuestionRaised` for the asker (`projections/track-record.ts`, `touch(..., {questions: 1})`).
- It does not depend on who answers, or how.

**2. Time blocked on the manager** (`/api/metrics` → `timeBlockedOnManager`, `hr/metrics.ts`).
- A blocked interval counts when a desk item that blocks the card in that interval has `answered_by_agent_id IS NULL` and is not open with an agent (`on_desk`), or when no chain item explains it.
- `answered_by_agent_id` is set by the intake projection on `QuestionAnswered` when `answeredBy.agentId` is set (`projections/intake.ts`).

Both answer paths build that event with the same function, `answerQuestionEvents(tx, item, agent, …)` in `commands/escalation.ts`, which sets `answeredBy: {kind:'agent', agentId, role}`:
- `aom answer` in a question shift: `applyQuestionReport` → `answerQuestionEvents`;
- a consultation answer: `afterConsultationEnded` → `carryQuestion` → `answerQuestionEvents(tx, item, answerer, {text})`.

A consultation that ends with no answer goes through `escalateEvents`, exactly like `aom escalate` from a question shift.

**So the statistics already count both the same way. No statistics fix is needed.** No test proves it yet, though: the hr-m7 cases only cover answers from a question shift, and the consultation tests do not read the metrics. Section 4 adds one case as evidence, since the acceptance criterion and the standing order on tests ask for proof.

## 3. Options

| | A. Adapt the test text (recommended) | B. Narrow the `spending` keyword list | C. Give the case `--topic` or other routing hints |
|---|---|---|---|
| What changes | i2's question text in hr-m7 avoids the owner-only words. Everything the case proves stays. | `invoices?` would no longer count as owner-only. | Nothing helps: owner-only is checked before routing, and the topic `owner` only forces it. |
| Matches the GWP-615 design | Yes | No: 4.6 names "invoice". It needs an owner decision. | n/a |
| Risk | None to the product | A real billing question would go to an agent | n/a |

**Recommendation: A.** Option B is a product-policy question, not a CI fix. I file it as a low-priority backlog suggestion for the owner (section 7).

## 4. Design (for the builder)

Everything is in `apps/server/test/hr-m7.test.ts`. No product code changes.

### 4.1 Fix the failing case (AC2, AC3, AC5, AC6)

1. **i2's text:** in the case *"a question answered up the chain still counts as blocked, but only the desk costs the manager time"*, change:
   ```ts
   await ask('Bea', 'Should invoices round totals?');
   ```
   to a question with no owner-only keyword that does not look like i1 (the duplicate merge needs 3 shared words and an 80 % word overlap), for example:
   ```ts
   await ask('Bea', 'Should report totals be rounded to cents?');
   ```
   I checked this text: `ownerOnlyOfQuestion` returns `null`, and it shares no word with `Which timezone do the reports use?` (`report` ≠ `reports`). The manager's later answer `'Round to cents.'` still fits.
2. **Routing guard:** after the two items are read, assert where they were routed at raise. A future routing change then fails with a clear message instead of a 15 s timeout:
   ```ts
   const sam = await agentId('Sam');
   expect((await q('SELECT routed_to, routed_agent_id FROM desk_items WHERE id = ANY($1::uuid[]) ORDER BY created_at, id',
     [[i1!.id, i2!.id]])).map((d) => [d.routed_to, d.routed_agent_id])).toEqual([['agent', sam], ['agent', sam]]);
   ```
3. Keep every assertion that exists today. The two hour and three hour jumps, `questionShift('Sam', …)` twice, Sam's `answer` and `escalate`, and the manager's Desk answer all stay as they are. The final checks are unchanged:
   - Bea: `cardsTouched` 2 and `blockedRate` 1 (blocked hours are counted, whoever answered);
   - `timeBlockedOnManager.cards === 1`, with `totalMs` between 5 h and 5 h + 1 min (only the Desk item's card costs the manager time).

   Do not add retries, skips or longer timeouts, and do not touch the `blockedQuestionPass` mock.
4. Optional: the thin-specs case further down the same file (*"builders blocked on the intake-drafted thin specs…"*) also asks `'Should invoices round totals?'`. It still passes, because its assertions count blocked questions and not routing. But its comment "the questions wait with the BA" is no longer true for that question. Changing it to the same non-keyword text keeps the comment true. Only do this if it stays green.

### 4.2 Add one case: a colleague's consultation answer counts like a question-shift answer (AC4)

Add a third case to `describe('stats and metrics with the escalation chain')`, for example *"a question a colleague answered in a consultation counts like one answered in a question shift"*:

1. Set up like `fresh([['Bea','builder','junior'], ['Sam','builder','senior']])`, but the runner must announce the chain capability. Either:
   - extend `fresh` with an optional `capabilities` argument passed to `w.connectRunner({ capabilities: [CONSULT_CHAIN_CAPABILITY] })` (from `@aom/shared`); check that the hello stores it in `workstation_capabilities`; or
   - upsert `workstation_capabilities` as `consultations-routing-chain.test.ts` does in its `beforeAll`.

   Reset it afterwards, because the other cases expect the question-shift path.
2. Run `w.card(...)`, then `ask('Bea', 'Which port does the dev server use?')`. Then assert:
   - a `consultations` row exists with `kind='question'`, `desk_item_id = item.id` and `status='open'`;
   - no question shift was sent for that item.
3. Stay inside the chain limits. `consultChainPass` ends a colleague step that has not started within `CONSULT_CHAIN.colleagueStartMinutes` (10). The consultation deadline is `CONSULT_CHAIN.colleagueMinutes` (20, clamped to the org's `maxMinutes`). So do not jump hours here:
   - run `w.t.app.ctx.services.dispatcher.run()` until the runner receives a `shift.start` with `kind === 'consult'` for Sam with `consultation.id` equal to that consultation (same pattern as `questionShift`, matching on `f.kind === 'consult'`);
   - start the shift with `p.startShift`;
   - `advance(15 * 60_000)` (less than 20 minutes);
   - report `{ kind: 'consult', op: 'answer', text: 'Port 4600.' }` with `p.report(r, shiftId, …)` and `r.ended(shiftId, 'reported')`.
4. Assert the same things as case 2 (*"a question only the chain handled…"*):
   - `desk_items.status = 'answered'` and `answered_by_agent_id = Sam`;
   - `/api/metrics`: `timeBlockedOnManager` equals `{ totalMs: 0, cards: 0, avgMsPerCard: null }`;
   - `/api/agents/<Bea>/stats`: `blockedRate.value === 1`;
   - no `QuestionEscalated` on `desk-<item>`.

If this case shows a difference from the question-shift case, that is a statistics bug the card asks to fix. The fix then goes where the difference comes from (`hr/metrics.ts` or the `QuestionAnswered` projection), and this case is its test. From the code reading in 2.4, I expect it to pass without a product change.

### 4.3 Files

| file | change |
|---|---|
| `apps/server/test/hr-m7.test.ts` | i2 text; routing assertion; new consultation statistics case; optional thin-specs text |

No product files and no E2E specs change. `hr-m7.test.ts` is a server unit/integration test under `apps/server/test`, not an E2E path, so the builder edits it.

## 5. Acceptance criteria → design

| AC | where |
|---|---|
| The cause is written on the card, with the GWP-615 design section it was checked against | 2.1 to 2.3 (design 4.6 rule 2, 4.1, 6 "Keyword classifier"; 2.1 and 2.6 for the old behaviour). Also posted on the card thread. |
| Test adapted or product fixed; the card says which and why | Test adapted (2.3, 3, 4.1): the product matches design 4.6, and no question is lost or skips the colleague against the design. |
| The hr-m7 case still asserts blocked hours and Desk-only owner time | 4.1 step 3: all of today's assertions are kept |
| A consultation answer counts the same in the statistics; a test if a fix was needed | 2.4 (same `answerQuestionEvents` path, no fix needed); 4.2 adds the case as evidence |
| hr-m7 passes ten times in a row, with no retries, skips or longer timeouts | 4.1 step 3. Builder: run `pnpm --filter ./apps/server exec vitest run test/hr-m7.test.ts` ten times, one after another, on the machine with the test database (Postgres on 127.0.0.1:5433). |
| Core CI "Server tests" on development has no failure from hr-m7 | follows from the above; confirm on the CI run after merge |

## 6. Risks

- **Other tests:** none. Only test text and one new case change. The other files that test the chain (`consultations-routing-chain`, `consultation-audit`, `consultation-order-ledger`, `escalation`, `question-flow`, `question-loop-*`, `metrics`) are not touched. The builder should still run them once.
- **The new case's timing:** the consultation must be dispatched and answered within 20 minutes of server time. A jump of hours (as in cases 1 and 2) would end it with `time_limit` and send the question on. That is correct behaviour, but it is not what this case is meant to show.
- **Capability leaking into the other cases:** the new case must reset the capability, or put it on a fresh runner connection per `fresh()`. Otherwise cases 1 and 2 would open consultations instead of question shifts.

## 7. Follow-up (outside this card)

The `spending` keywords catch any question that mentions an invoice, including business rules about invoice computation ("Should invoices round totals?"). The design accepts false hits. The owner may still want the rule narrowed, for example to paying, approving or sending invoices. I filed this as a low-priority backlog suggestion; it is not changed here.
