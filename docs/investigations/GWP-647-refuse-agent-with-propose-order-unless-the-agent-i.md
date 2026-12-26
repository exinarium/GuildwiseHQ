# GWP-647: Refuse `--agent` with `--propose-order` unless the agent is one the router accepts for the other card

Part of GWP-645 (backlog item 33e4408c). Follows GWP-615 design 4.7. Repository GuildwiseHQ, target branch `development`.

## 1. The question

`aom consult ask --propose-order FIRST THEN` opens a file-order consultation (kind `order`). When the two agents agree, the server makes one card wait for the other (`applyAgreedOrder` → `changeCardOrderIn`). GWP-615 design 4.7 says the second participant is "the agent routed for the other card". Today the server takes any active agent named with `--agent`, so the asker and a friendly colleague can make another card wait.

To answer:

1. What exactly is "an agent the router accepts for the other card", without adding a second rule?
2. Are there other flag combinations that let an unrelated agent agree an order (AC5)?
3. Where is the refusal recorded, given that a card-shift asker has no consultation?

## 2. Findings

### 2.1 Where an order consultation can be opened

- `openConsultation(..., {kind: 'order'})` has exactly one caller: `consultAskRpc` in `apps/server/src/runner-gateway/consult-rpc.ts` (checked with grep: `kind: 'order'` appears only there; Ada's `ceo act consult` opens `advice`/`group`; `ceo/gateway.ts` `kind: 'order'` is the unrelated owner-order turn).
- `openConsultation` refuses `proposal.order` on any other kind (`order_kind`). `recordGroupTurn` refuses `--order` outside an `order` consultation, and `applyAgreedOrder` only runs for `kind === 'order'` (`consultations/chain.ts:39`).
- The participants are fixed when the consultation opens (`consultation_answerers`). A turn cannot add an agent.

So **checking the participant in `consultAskRpc`, before `openConsultation`, closes every path** by which an order can be agreed.

### 2.2 `consultAskRpc` today (lines 107–157)

```
if (to)  → agentOf(): any active agent of the org, routing = {code:'named'}          ← no check (the bug)
else     → routeConsultation({subject: {cardId?, branch?, file?}, topic: topic ?? 'order'})
orderCardId = subjectCardRow?.id ?? routing?.subjectCardId
proposeOrder: needs a card shift; orderCardId must exist and differ from the asker card; orderCardsOf() binds FIRST/THEN to the two cards
```

There are two holes, not one:

| # | Flags | What happens today | Unrelated agent? |
|---|---|---|---|
| H1 | `--propose-order --about-card Y --agent Kim` | Kim (any active agent) becomes the participant for card Y. | **Yes** (the reported bug) |
| H2 | `--propose-order --about-card Y`, no `--agent`, and nobody who worked on Y is reachable | `routeConsultation` falls through to step 4, **the previous holder of the asker's own card**, or step 5, a senior architect. `orderCardId` is still Y (from `--about-card`). | **Yes**: the asker's own previous holder agrees on Y's behalf. |
| — | `--propose-order --agent Kim` without `--about-card` | `orderCardId` is undefined → "name the other card … --about-card". | No (already refused) |
| — | `--propose-order --about-file f` without `--agent` | Routed by file; `orderCardId = routing.subjectCardId`, which is only set by the holder step (3). A fallback route has no `subjectCardId` → refused. | No |
| — | From a consult shift (nested) | `shift.card_id` is null → refused. | No |

AC5 ("through any combination of these flags") needs H2 closed too.

### 2.3 The routing rule (`apps/server/src/consultations/routing.ts`)

`routeConsultation` steps, first match wins:

1. (`--agent`) is handled by the caller, not the router.
2. `subjectCards()`: the subject resolves to open cards of projects the asker may see.
3. **Knowledge holders** of the subject card in `holderOrder(topic)` (for `order`: architect → builder → reviewer), from `knowledgeHolders()` (recorded builder, handoffs, card shifts). A holder must not be the asker, not excluded, and must be in `onlineAgents()` (connected workstation, runtime available, may see the project, not DevOps, not CEO). Skipped holders are kept in `reason.skipped`.
4. The previous holder of the **asker's** card.
5. A senior (else any) agent of the fitting role (`order` → architect).

Steps 4 and 5 are about the asker or about the role, not about the other card. Only step 3 picks "the agent routed for the other card".

### 2.4 Refusal records

- `recordRefusal` (consult-rpc.ts:351) is a no-op without `shift.consultation_id`. A file order is always asked from a **card** shift (2.2), so it would never record anything.
- `consultation_refusals.consultation_id` is `NOT NULL` (migration 3070), and its rule check is `rpc|tool|guard|nesting|limit`. A refusal before any consultation exists cannot go there without a migration.
- `ConsultationRefusalRecorded` is not shown in a card thread today. It only fills `consultation_refusals`.
- What does show in the card thread is a `ThreadMessagePosted` built with `cardMessage(card, {kind:'system'}, 'system', text, data)` (used by `question-clock.ts`, `workflow-stage.ts`, `regression-loop.ts`).

## 3. Options

### 3.1 Which agents are accepted for the other card

| Option | Accepted set | Pros | Cons |
|---|---|---|---|
| A. Only the agent `routeConsultation` returns | exactly one agent | trivial | Refuses the builder of Y when Y's architect happens to be online, although the builder knows Y best for a file clash. It still accepts the step 4/5 fallbacks (H2). |
| **B. The reachable knowledge holders of the other card (step 3)** | every agent step 3 could return for Y with topic `order`: architect, builder, reviewer of Y who are reachable and not the asker | The same rule as the router (the step is shared, not copied). Every accepted agent has worked on Y. Closes H1 and H2. | When nobody who worked on Y is reachable, no order consultation can be opened now (the asker retries later or uses `aom question --topic order`). |
| C. B plus the step-5 fallback (any architect) when Y has no reachable holder | B, else every reachable architect | Matches the "else a senior" wording of design 4.7 | An architect who never touched Y can still make Y wait. That is the "unrelated agent" this card is about. |

**Choice: B.** "Accepted by the router" means: the router would route to this agent for the other card if the agents ahead of it were excluded. That is the same idea the escalation chain uses when it excludes agents already tried. Steps 4 and 5 are left out for orders because they do not choose by the other card. In practice step 3 almost always finds someone: an overlap needs a `card_diffs` row on Y, so Y has been built and has a builder.

Online is part of "accepted", because `onlineAgents` is part of step 3. When a named holder is offline, the refusal says so (the router's own `skipped` reason), so the agent knows to retry.

### 3.2 Where the refusal is recorded

| Option | Pros | Cons |
|---|---|---|
| a. `recordRefusal` only (consultation row) | no new code | Always a no-op for this case (2.4). |
| b. Migration: make `consultation_refusals.consultation_id` nullable, add `card_id`, a new rule | one table for all refusals | A schema change. It still does not show in the card thread, and the parent card GWP-646 is changing project deletion over these tables at the same time. |
| **c. `recordRefusal` gains a card branch: no consultation, but a card shift → a system note on the asking card's thread** | Shows in the card thread (requirement 3's goal), with no migration and an existing helper | The note is a thread message, not a `consultation_refusals` row. |

**Choice: c.** The rule "record it where the shift lives" stays in one function: a consult shift records on its consultation, as today, and a card shift records on its card thread.

## 4. Design

### 4.1 `apps/server/src/consultations/routing.ts`: share step 3, do not copy it

Extract the holder loop of `routeConsultation` into an exported function. `routeConsultation` calls it, so there is still one rule.

```ts
export interface HolderRoutes {
  subject: Row | undefined;        // cards[0] of subjectCards()
  routes: ConsultRoute[];          // reachable holders in holderOrder(topic), deduplicated by agent; each reason carries
                                   // the skipped list as it was when that holder was reached
  skipped: RoutingSkipped[];       // every holder skipped (asker / already asked / offline or may not see the project)
  online: Row[];                   // onlineAgents() of the subject's project (reused by steps 4-5)
}

/** Step 3 of routing (GWP-615 4.3): the reachable knowledge holders of the subject card, in order. `first` stops at the first. */
export async function subjectHolderRoutes(ctx: Ctx, db: Queryable, i: ConsultRouteInput, opts?: { first?: boolean }): Promise<HolderRoutes>;

/** The agents that may take the other side of a file order about `otherCardId`: its reachable holders (topic `order`). */
export async function orderParticipants(
  ctx: Ctx, db: Queryable,
  i: { orgId: string; askerAgentId: string; askerCardId: string; otherCardId: string },
): Promise<HolderRoutes> {
  return subjectHolderRoutes(ctx, db, {
    orgId: i.orgId, askerAgentId: i.askerAgentId, askerRole: null, askerCardId: i.askerCardId,
    subject: { cardId: i.otherCardId }, topic: 'order', exclude: [],
  });
}
```

`routeConsultation` becomes:

```ts
const h = await subjectHolderRoutes(ctx, db, i, { first: true });
if (h.routes[0]) return h.routes[0];
// steps 4 and 5 unchanged, using h.online and h.skipped (the same list the inline loop built before)
```

Keep the behaviour identical. Today `skipped` is one list that the steps 4/5 picks also report. Keep it that way: steps 4/5 use `h.skipped`, and each step-3 route snapshots `capSkipped(skipped)` when it is pushed. With `first: true` the query count does not change. When an agent holds the card in two roles (for example architect and reviewer), list it once, under the first role in `holderOrder`.

`topic` is always `'order'` for the participant set, whatever `--topic` says. One set for orders, so `--topic tests` cannot widen it to a tester.

### 4.2 `apps/server/src/runner-gateway/consult-rpc.ts`: `consultAskRpc`

Split the answerer choice into the order path and the non-order path. **The non-order path stays byte-for-byte as it is** (AC4).

```ts
if (proposeOrder) {
  if (!shift.card_id) return [false, undefined, 'a file order is proposed from the shift of one of the two cards'];
  // the other card: --about-card, else what the router's own subject step finds for --about-branch/--about-file
  const other = subjectCardRow
    ? await one(ctx.pool, 'SELECT id, ref, status FROM cards WHERE id=$1', [subjectCardRow.id])
    : (await subjectCards(ctx.pool, shift.org_id, shift.agent_id, shift.card_id,
         { ...(aboutBranch ? { branch: aboutBranch } : {}), ...(aboutFile ? { file: aboutFile } : {}) }))[0];
  if (!other || other.id === shift.card_id)
    return [false, undefined, 'name the other card of the file order with --about-card <REF>'];
  const bound = await orderCardsOf(ctx.pool, { project_id: projectId, asker_card_id: shift.card_id, card_id: other.id }, proposeOrder);
  if (bound.refused) return [false, undefined, `refused: ${bound.refused}`];          // unchanged text (E2E relies on it)
  const holders = await orderParticipants(ctx, ctx.pool, {
    orgId: shift.org_id, askerAgentId: shift.agent_id, askerCardId: shift.card_id, otherCardId: other.id });
  let pick: ConsultRoute | undefined;
  if (to) {
    const target = await agentOf(ctx, shift.org_id, to);
    if (!target) return [false, undefined, `no active agent "${to}" in this organization`];   // unchanged
    pick = holders.routes.find((r) => r.agentId === target.id);
    if (!pick) return refuseOrder(ctx, shift, orderParticipantRefusal(other.ref, target.name, holders));
    routing = { ...pick.reason, code: 'named', text: `${target.name} was named by the asker; ${pick.reason.text}` };
  } else {
    pick = holders.routes[0];
    if (!pick) return refuseOrder(ctx, shift, orderParticipantRefusal(other.ref, null, holders));
    routing = pick.reason;                       // same reason as today's step-3 route (subject_architect|builder|reviewer)
  }
  answererId = pick.agentId; answererName = pick.agentName; orderCardId = other.id;
} else {
  // today's code: `to` → agentOf + {code:'named'}; else routeConsultation(...)
}
```

Notes for the builder:

- Order of checks for an order ask: card shift → other card → `orderCardsOf` (card binding, unchanged texts) → participant. No event is appended before the participant check passes, except the refusal note.
- `orderCardId` now always comes from `other.id`, so the `routing?.subjectCardId` fallback is no longer needed on the order path. The `openConsultation` call (`cardId: orderCardId`, `kind: 'order'`, …) does not change.
- `subjectCards` keeps only open cards. When `--about-card` names a closed card, `other.status` is `done`/`cancelled`, and `orderParticipants` returns no `subject` and no routes. Refuse it with its own text: `` `${ref} is closed; a file order is only agreed between open cards` `` (and record it). Do not use the "nobody who worked on it" text, which would mislead here.
- The stored routing for a named participant keeps `code: 'named'`, as today, but now also carries `subjectCardId`, `subjectRef` and `role` from the holder route. Test (2) then shows that the consultation was opened for Y.
- `--agent` naming the asker itself: the asker is never in `routes`, because the router skips it as "is the asker". So it is refused with the participant text before `openConsultation`'s `ask_yourself`.

### 4.3 The refusal text (plain, actionable)

```ts
/** Why `name` may not take the other side of a file order about `ref` (or why nobody can now). */
function orderParticipantRefusal(ref: string, name: string | null, h: HolderRoutes): string
```

- Named and not accepted, with holders reachable:
  `Kim may not agree a file order for GWP-12: only an agent who designed, built or reviewed GWP-12 can (now: Ivan). Name one of them with --agent, or leave --agent out and the server picks one.`
- Named and not accepted, nobody reachable:
  `Kim may not agree a file order for GWP-12: only an agent who designed, built or reviewed GWP-12 can, and none of them can take it now (Ivan: offline or may not see the project). Try again later, or ask with aom question --topic order.`
- Not named, nobody reachable: the same text, starting with `Nobody who designed, built or reviewed GWP-12 can take a file order now (…)`.

Build the `(…)` list from `h.skipped` (names and the router's `why`, at most 5, as `capSkipped`). Drop "is the asker" entries from that list, since the asker knows they are the asker. The returned error is `refused: <text>`, like the other refusals of this function. Use `target.name` (the resolved agent), never the raw `--agent` input, in the text and in the note. The raw input is untrusted.

### 4.4 Recording the refusal (requirement 3)

Extend `recordRefusal` in consult-rpc.ts and keep its one call shape:

```ts
async function recordRefusal(ctx, shift, rule: 'rpc'|'tool'|'guard', detail: string, extra?: Record<string, unknown>) {
  if (shift.consultation_id) { /* today's recordConsultationRefusal, unchanged */ return; }
  if (!shift.card_id) return;
  await withAppendTx(ctx.pool, async (tx) => {
    const card = await one(tx, 'SELECT id, ref, org_id, project_id FROM cards WHERE id=$1', [shift.card_id]);
    if (!card) return;
    await ctx.store.append([cardMessage(card, { kind: 'system' }, 'system',
      `A file-order consultation was refused: ${detail}`.slice(0, 2000),
      { consultRefusal: { rule, ...extra } })], { tx });
  });
}
const refuseOrder = async (ctx, shift, text, extra) => { await recordRefusal(ctx, shift, 'rpc', text, extra); return [false, undefined, `refused: ${text}`] as RpcResult; };
```

- `extra` = `{ kind: 'order_participant', otherCardRef, namedAgentId? }` (ids and refs, not free text).
- Pass the detail through `redactSecretShapes`, as `recordConsultationRefusal` does.
- `consultRpc`'s existing calls (consult shifts) still take the first branch. Nothing changes for them.
- Only the new participant refusals (and the closed-card one) call `refuseOrder`. The existing card-binding refusals keep returning plainly, so the existing texts and tests do not change.

### 4.5 What does not change

- `--agent` without `--propose-order`: same `agentOf`, same `{code:'named'}` routing, same `openConsultation` input (AC4).
- `routeConsultation`'s results for every caller (`escalation.ts` `nextRoute`, `chain.ts`, consult-rpc non-order). Only the loop moves.
- `openConsultation`, `recordGroupTurn`, `orderCardsOf`, `applyAgreedOrder`, migrations, shared events, runner CLI (the check is server-side; the CLI is not trusted).
- E2E `e2e/tests/consultation-chain.spec.ts` AC4: asks without `--agent`, routed to Ivan (`subject_builder`), and the foreign-card refusal text stays `may only name the two cards`. No E2E change is needed.

### 4.6 Docs

`docs/ARCHITECTURE.md` (the GWP-615 paragraph near line 2042), after "`--propose-order FIRST THEN` opens a file-order consultation …", add: "Its other participant is a reachable agent who designed, built or reviewed the other card (`orderParticipants`, routing step 3 with topic `order`). `--agent` must name one of them, and the previous-holder and role fallbacks are not used for orders. A refusal is noted on the asking card's thread."

## 5. Acceptance criteria → design → tests

All tests go in `apps/server/test/consultations-routing-chain.test.ts`, in `describe('a file order agreed through aom consult (the real path)')`, reusing `twoCards()`, `cardShift()`, `consultTurn()`, `dependsOn()` and `ownerItems()` (X built by Ann, Y built by Ivan, Kim a senior architect who never touched X or Y).

| AC | Design | Test |
|---|---|---|
| 1. `--propose-order … --agent X`, X not accepted → refused, clear text, no consultation, no order change | 4.2 named branch, 4.3, 4.4 | Ann on X: `{aboutCard: yRef, agent: 'Kim', proposeOrder: {first: yRef, after: xRef}}` → `ok` false, the error contains `yRef`, `Ivan` and `--agent`. Count of `consultations` with `asker_card_id = x.id` unchanged. `dependsOn(x)` and `dependsOn(y)` unchanged. One `ThreadMessagePosted` on X's thread with `data.consultRefusal.kind = 'order_participant'`. Same for `agent: 'Ann'` (the asker). |
| 2. With an accepted agent → opens as before | 4.2 named branch | `agent: 'Ivan'` → `ok`. Answerers `[builderB, builderA]`, routing `{code:'named', subjectCardId: y.id}`, kind `order`. |
| 3. Without `--agent` → the agent of the other card | 4.1, 4.2 unnamed branch | The existing test "the asker proposes, the colleague agrees" (routing `subject_builder`) stays green. **New (H2):** fresh card Y2 with no holder, plus a `card_handoffs` row on X by Kim → `{aboutCard: y2Ref, proposeOrder}` is refused ("Nobody who designed, built or reviewed …") and no consultation is opened. (Today it routes to Kim as `previous_holder`.) |
| 4. `--agent` without `--propose-order` unchanged | 4.2 else branch untouched | Ann on X: `{agent: 'Kim', aboutCard: yRef, question}` → `ok`, kind `advice`, answerer Kim, routing `{code:'named'}`, no `subjectCardId` (exactly today's shape). |
| 5. No combination lets an unrelated agent through | 2.1 (single opener), 4.1 (holders only, topic forced to `order`), 4.2 | Table test of Kim with `--propose-order` and: `aboutCard`; `aboutCard + aboutFile`; `aboutCard + topic: 'tests'`; `aboutCard + topic: 'code'`; `aboutFile` only (Y's diff path seeded in `card_diffs`); `aboutBranch` only → every one refused, no consultation. A closed Y (`status='done'`) → refused with the closed-card text. |

Routing regression (`routing.ts` refactor):

- The two existing `routeConsultation` tests at the top of the file stay green.
- New: a card with both an architect handoff and a builder → `subjectHolderRoutes(..., topic 'order')` returns `[architect, builder]` in that order, with no duplicates when one agent holds two roles. `routeConsultation` returns the architect with the same reason as before.
- Keep green: `consultations-core`, `consultations-dispatch`, `consultations-ada`, `consultations-chain-timers`, `consultations-group-chain`, `consultations-owner-count`, `consultations-routing-chain`, `escalation*`, `question*` (all use `routeConsultation` directly or through `nextRoute`).

These are DB tests (the server test database). The E2E spec `consultation-chain.spec.ts` is left to the tester and needs no change.

## 6. Risks

- **Behaviour change for H2** (no reachable holder → refused, where today it went to a fallback). This is intended (AC5), and the refusal says how to go on. Overlaps need a diff on Y, so Y almost always has a builder holder.
- **Refactor of `routeConsultation`.** The `skipped` list must stay the same object across steps 3–5, or the reasons stored by `nextRoute` change. The regression tests above cover it. Keep `first: true` for the normal route, so there are no extra queries.
- **Overlap with GWP-649** (same group, next card). It touches `chain.ts` `applyAgreedOrder` / `commands/consultations.ts`. This card touches neither, so there is no conflict. GWP-648 touches `card-facts.ts` and prompts, so there is no overlap either.
- **A future opener of kind `order`** would bypass the check. Add a one-line comment on `OpenConsultationInput.kind` ("an `order` consultation is opened only by `consultAskRpc`, which checks the participant with `orderParticipants`").

## 7. Files

| File | Change |
|---|---|
| `apps/server/src/consultations/routing.ts` | `subjectHolderRoutes` (extracted step 3), `orderParticipants`, `routeConsultation` uses it |
| `apps/server/src/runner-gateway/consult-rpc.ts` | order path of `consultAskRpc`, `orderParticipantRefusal`, `refuseOrder`, `recordRefusal` card branch |
| `apps/server/src/commands/consultations.ts` | comment on `kind` only |
| `apps/server/test/consultations-routing-chain.test.ts` | tests of section 5 |
| `docs/ARCHITECTURE.md` | one paragraph addition (4.6) |

About 150–200 changed lines in total. No migration, no shared or runner change.
