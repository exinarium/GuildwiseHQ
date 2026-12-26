# GWP-649: Tell Ada with a non-blocking question when an agreed card order cannot be applied

Part of GWP-645. Builds the missing part of GWP-615 design 4.7 ("A cycle, a closed card or an already-present order leaves the outcome a `decision` with `applied:false` and the reason, reported to Ada as a non-blocking question. No owner question in any case.").

## 1. Question

When two agents agree on a file order in an `order` consultation (`aom consult ask --propose-order`), and the server cannot apply it, what must happen?

- It cannot be applied because it would make a dependency cycle, or because one of the cards is closed (done, cancelled) or has already landed.
- No card order may change.
- Ada gets a non-blocking question with the reason.
- The owner gets nothing.
- The consultation records "not applied" and why, so the agents involved can see it.

## 2. Findings (code as of the design checkout, branch development)

### 2.1 Where an agreed order is applied

It is **`applyAgreedOrder` in `apps/server/src/consultations/chain.ts` (L317-382)**. It is not in `commands/consultations.ts`, `dispatcher/consultations.ts` or `consult-rpc.ts`.

The call chain:

```
recordAnswererReport / applyConsultReport (agree, or the last agreeing turn)
  -> endConsultation(ctx, tx, id, 'decision', 'answered')        commands/consultations.ts
     -> afterConsultationEnded(ctx, tx, id, end)                  consultations/chain.ts L30
        -> c.kind === 'order' && end.outcome === 'decision' -> applyAgreedOrder(ctx, tx, c)
```

`applyAgreedOrder` already does this today: it re-checks that the order names only the two cards of the consultation (else `record(false, refused)`), picks the author (the last answerer turn's agent), locks the `then` card, records "already waits" when the order holds, and otherwise calls `changeCardOrderIn(...)`, which runs `assertOrder` before appending anything. An `HttpError` becomes `record(false, err.message)`. `record(applied, reason)` appends `ConsultationOrderApplied`; the projection writes it to `consultations.order_applied` (jsonb).

All of this runs inside the transaction of `endConsultation`. The constraint "apply the order and record the failure in one transaction" is already met. The new Ada question must be appended in the same `tx`.

### 2.2 What is missing

| Requirement | State today |
|---|---|
| R1: cycle leaves no order change | Met. |
| R1: closed, cancelled or landed card leaves no order change | Partly met: `assertOrder` refuses only a done or cancelled waiting card. |
| R2: Ada receives a non-blocking question | Missing. |
| R3: the owner gets nothing | Met today; once Ada gets a question there is a path to the owner (2.4). |
| R4: the consultation shows "not applied" and why | Half: the row has the data, no reader shows it. |
| R5: a valid order applies as today | Met. |

### 2.3 Cycle detection to reuse

`assertOrder` already calls `findOrderCycle` and builds the ref path. `badRequest(code, message, details?)` takes a `details` argument, so the structured cycle can come out of the one existing check, with no second cycle walk.

### 2.4 How a question reaches Ada, and the routes to the owner

The pattern is `askAdaAfterNoAnswer` (chain.ts): a `QuestionRaised` with `blocking: false`, `routedTo: 'agent'`, `routedAgentId: <Ada>`, `chainLevel: 'ceo'`, plus `ConsultationEscalated{toStep:'ada'}`. Nothing is raised when no Ada is active or reachable.

Items routed to an agent are not on the owner's Desk, not pushed, do not block cards. Two leaks exist, both through `escalateEvents`: the system stall pass (`escalateStalled`) and Ada's own `aom escalate` (`applyQuestionReport`).

### 2.5 "Landed"

`landedSql` in `dispatcher/dependencies.ts`: `status IN ('done','cancelled') OR merged_into_working_at IS NOT NULL`.

## 3. Options (decisions)

- A2: check closed or landed in `applyAgreedOrder` before `changeCardOrderIn`, not in `assertOrder`.
- B3: `assertOrder` attaches `details: { reason: 'cycle', cycle: path }` to its existing error.
- C2: mark the item as Ada's only (`isAdaOnlyItem`) and close it in `escalateEvents` instead of sending it to the Desk.
- D1: extend `ConsultationOrderApplied` additively with `code` and `cycle`; no migration.

## 4. Design

1. `card-order.ts` `assertOrder`: only add the cycle details.
2. `applyAgreedOrder`: codes `cycle`, `closed`, `landed`, `already`, `refused`; Ada is asked only for `cycle`, `closed`, `landed`, in the same tx, after `record`.
3. `askAdaOrderNotApplied` next to `askAdaAfterNoAnswer`: needs an active, reachable Ada; non-blocking `QuestionRaised` with `data.routeReason = 'order_not_applied'`, plus `ConsultationEscalated{toStep:'ada'}`.
4. `escalation.ts`: `isAdaOnlyItem`; `escalateEvents` returns `DeskItemResolved` dismissed with `closed: true` for such items; `applyQuestionReport` replies that it is closed.
5. Show it: `ConsultationOrderApplied` code/cycle, projection, `consultShowRpc`, `cardConsultations`, ShiftBrief `consultations[].order`, `renderCardConsultations`, runner `renderConsultShow`.
6. Not changed: `consultAskRpc`, `orderCardsOf`, `changeCardOrderIn`, `lockCard`, `findOrderCycle`, `projectOrderEdges`. No migration, no web change.

## 5. Tests

New block in `consultations-ada.test.ts`: cycle, cancelled first card, landed then card, valid order (no Ada item), `escalateStalled` on Ada's item (dismissed), owner desk count unchanged throughout. Re-run `card-order`, `ceo-card-order`, `consultations-routing-chain`, `consultations-chain-timers`, `desk-order`, shared consultations tests and `aom-cli-consult`.
