# GWP-644: An agent asks for a group conversation, and Ada approves it

Status: design. Repository GuildwiseHQ, branch development. This is the part of the approved GWP-615 design (section 4.5) that moved to its own card (CEO decision d7072cd9, ledger 35b190ef). GWP-615 builds the group engine and the groups that Ada opens. This card adds only the approval gate in front of that engine for groups that an agent asks for.

Source note: GWP-615 has not merged, and this shift had no readable checkout of the repository. The design below rests on the approved GWP-615 design text and on the project code graph. The graph already indexes the GWP-615 branch: `consultations/chain.ts`, `shared/consultations/group.ts`, `recordGroupTurn` and `consultReplyRpc`. Function names and files come from the graph. Column names and exact signatures are assumptions, and section 8 lists them. The builder checks each one against the merged GWP-615 code before writing code.

## 1. The question

GWP-615 lets Ada open a group: `aom ceo consult --with A --with B ...`. The group has shared turns, a turn cap of rounds × participants and one outcome. An agent cannot open a group yet. This card adds:

1. `aom consult ask --with A --with B ...` from a work shift. Two or more colleagues make a group request. A single `--with` stays today's two-party consultation.
2. A group request waits in approval status `pending`. No turn runs and no colleague is woken while it is pending.
3. Ada is woken once (`consult_group_approval`). She runs `aom ceo act consult-approve --id` or `consult-refuse --id --reason`, both in action class `consult.agent`.
4. Approved → the GWP-615 group engine runs. Refused → the consultation ends and the asker gets the reason.
5. Ada does not decide within 15 minutes, or no Ada is active → **fallback** to a normal two-party consultation with the first colleague named. The reason is `group_not_approved`. The design wins over the backlog wording "no answer → refused".
6. Only the first decision counts. A later decision is logged and has no effect.
7. Nothing in this flow involves the owner. No Desk item is created, and approval grants no right, budget or permission.

## 2. Findings: what exists (development + GWP-615 branch, from the code graph)

| Piece | Where | Use in this card |
|---|---|---|
| `openConsultation(ctx, tx, input)` | `apps/server/src/commands/consultations.ts:174` | Opens every consultation. Runs `consultAllowanceProblem`, `consultationLimits`, `consultationBudget`/`isBudgetRefusal`, `safeParts` (→ `splitUntrustedParts`). It already serves Ada's groups (`actions14.ts`) and agent asks (`consultAskRpc`). **Reused unchanged for the group row and for the fallback row.** |
| `isOpenRefused`, `recordConsultationRefusal` | same file | The existing refusal shape (allowance, budget, open limit). |
| `lockRow(tx, id)` | same file, :63 | Row lock (`FOR UPDATE`) that end/turn paths already use. **The decide-once guard uses it.** |
| `ev(...)` | same file, :77 | Appends consultation events. |
| `endConsultation(ctx, tx, id, …)` | same file, :363 | Ends a consultation and calls `afterConsultationEnded` (chain.ts:30) in the same transaction. |
| `recordGroupTurn` → `stepGroupConsultation`, `groupTurnCap`, `consensusOf` | consultations.ts:519, `packages/shared/src/consultations/group.ts` | **The GWP-615 group engine.** Not changed. |
| `consultationPass` → `markConsultationDispatched`, `sweepConsultationDeadlines` | `apps/server/src/dispatcher/consultations.ts:71`, consultations.ts:761 | Dispatcher tick that starts consultation shifts (turns) and enforces `maxMinutes`. |
| `consultChainPass` | `apps/server/src/consultations/chain.ts:123`, called from `Dispatcher.pass` | The GWP-615 chain timers ("colleague not started in 10 min"). GWP-615 design 4.4 puts the approval deadline here. **This is the "existing scheduler" for the 15-minute fallback.** |
| `afterConsultationEnded`, `askAdaAfterNoAnswer` | chain.ts:30, :55 | No-answer advice goes on to Ada. **This must not fire for a refused or fallen-back group** (section 4.6). |
| `consultAskRpc`, `consultShowRpc`, `consultRpc` | `apps/server/src/runner-gateway/consult-rpc.ts` | GWP-615 version: owner-only check (`ownerOnlyOfQuestion` → `raiseOwnerOnlyQuestion`), `routeConsultation`, `openConsultation`, `routingLine`. |
| `groupOf` | `runner-gateway/consult-brief.ts:53` | Reads group participants and the turn cap for the turn brief. Not changed. |
| `ceoActive`, `ceoReachable` | `apps/server/src/ceo/state.ts:75, :96` | "Is there an active Ada". `ceoRoute` uses both. |
| `registerCeoWakes`, `enqueueWake`, `consultationText`, `partsText` | `apps/server/src/ceo/wakes.ts` | Event-driven CEO wakes, counted by `countWake`. A once-per-subject rule exists (`ceo-once-per-subject.test.ts`). |
| `ConsultP`, `ConsultReplyP` | `apps/server/src/ceo/actions14.ts` | Ada's consult actions, registered in `ceo/registry.ts`. |
| `classOfAction` | `apps/server/src/ceo/actions.ts:1152` | A one-line class lookup. The new actions are added to its map. |
| `ActionClass` | `packages/shared/src/ceo/policy.ts` | `consult.agent` is assumed to exist already (Ada's consult action). Otherwise this card adds it. |
| `renderConsultShow`, `consultWait`, `renderConsultTurn`, `ConsultShowWire` | `apps/runner/src/aom/aom-cli.ts:529–585` | CLI output. |
| `cardConsultations` (+ `partsOf`) | `apps/server/src/queries/consultations.ts:17` | DTO for the web view and the brief (`consultationsOf`). |
| Runner policy `Approvals` / `held-groups` | `apps/runner/src/policy/*` | Owner passkey approvals. **Not used.** They only share the name. |

## 3. Options

### 3.1 How the fallback becomes "a normal two-party consultation"

| | A. Change the group row in place (drop the extra participants, flip kind) | B. End the group row and open a new two-party consultation linked to it (recommended) |
|---|---|---|
| Reuse | Needs a participant "dropped" state that every reader (`groupOf`, dispatch, the brief, `cardConsultations`) must filter on | The fallback is opened by `openConsultation`, the same call as `--with` once, so it is literally today's path |
| Requirement 9 (allowance/budget for every participant) | Would need a hand-written re-check | `openConsultation` runs the checks again |
| Audit | Participant rows change after the fact | The group row keeps what was asked. The new row points back (`fallback_of`) |
| Asker's `--wait` / `consult show` on the group id | Works on the same id | `consult show` reports the fallback id, and `consultWait` follows it once |
| Risk to existing groups | High: a new filter on every participant read | None: Ada-group and two-party code paths are untouched |

**Choose B.**

### 3.2 Where the 15-minute deadline runs

- (i) Inside `sweepConsultationDeadlines` (GWP-614's `maxMinutes` sweep).
- (ii) **Inside `consultChainPass` (recommended).** GWP-615's chain timers already live there, GWP-615 design 4.4 assigns approval deadlines to it, and it runs on the same `Dispatcher.pass` tick. No new timer or scheduler is added.

### 3.3 How Ada is woken exactly once

- (i) Wake from the rpc handler directly. A retried rpc would wake her again.
- (ii) **Wake from one event that is appended once per consultation, in `registerCeoWakes`, with subject key `consultation:<id>` (recommended).** The event is written in the same transaction as the pending row. A retried ask is caught by the dedupe in 4.2 step 6. Reads (`consult show`, Ada's own reads) never append that event.

## 4. Design

### 4.1 Data model (one migration after GWP-615's)

GWP-615 design 4.9 planned `consultations.approval jsonb`. If the merged GWP-615 migration already has it, reuse it and add only what is missing.

```sql
ALTER TABLE consultations
  ADD COLUMN IF NOT EXISTS approval jsonb,                 -- see ApprovalState below; null = no approval needed
  ADD COLUMN approval_status text
      CHECK (approval_status IN ('pending','approved','refused','fallback')),   -- null = not a gated group
  ADD COLUMN approval_deadline_at timestamptz,
  ADD COLUMN fallback_of uuid REFERENCES consultations(id);            -- on the two-party fallback row
CREATE INDEX consultations_approval_pending
  ON consultations (approval_deadline_at) WHERE approval_status = 'pending';
CREATE UNIQUE INDEX consultations_fallback_once
  ON consultations (fallback_of) WHERE fallback_of IS NOT NULL;   -- a second fallback row is impossible
```

`approval_status` is a column rather than a jsonb field because the dispatch and sweep queries filter on it, and the decide-once check reads it under the row lock.

Shared (`packages/shared/src/consultations/index.ts`, or `group.ts`):

```ts
export const GROUP_APPROVAL_MINUTES = 15;   // or CONSULT_CHAIN.groupApprovalMinutes if GWP-615 landed it
export type GroupApprovalStatus = 'pending' | 'approved' | 'refused' | 'fallback';
export type GroupFallbackWhy = 'timeout' | 'no_ada';
export interface ApprovalState {
  status: GroupApprovalStatus;
  requestedAt: string; deadlineAt: string;
  decidedAt?: string; by?: string;                 // Ada's agent id, or 'system' for the fallback
  reason?: string;                                 // Ada's refusal text (org text)
  fallback?: { reason: 'group_not_approved'; why: GroupFallbackWhy;
               consultationId: string | null;      // null when the fallback open was refused
               refused?: string };                 // the refusal text of that open
  ignored?: { by: string; at: string; attempted: 'approve' | 'refuse' }[];   // late decisions, max 10
}
```

Add `'group_refused'` and `'group_not_approved'` to `ConsultationEndReason`.

Events (shared `events/consultation.ts`, all additive):

| Event | Payload | Timeline line |
|---|---|---|
| `ConsultationOpened` (existing) | + `approval?: {status:'pending', deadlineAt}`, + `fallbackOf?` | "asked for a group with A, B (waiting for Ada until 14:15)" |
| `ConsultationGroupApprovalRequested` | `{consultationId, askerAgentId, participantIds, deadlineAt}` (only when Ada is active) | (wake trigger, not shown separately) |
| `ConsultationGroupApproved` | `{consultationId, by}` | "Ada approved the group" |
| `ConsultationGroupRefused` | `{consultationId, by, reason}` | "Ada refused: …" |
| `ConsultationGroupFellBack` | `{consultationId, reason:'group_not_approved', why, firstColleagueId, fallbackConsultationId \| null, refused?}` | "no approval (15 min / no active Ada): asked A alone in <id>" |
| `ConsultationGroupDecisionIgnored` | `{consultationId, by, attempted, decidedAs}` | "late approve by Ada ignored (already fell back)" |

These events are on the consultation stream, so GWP-617's audit search finds them.

### 4.2 Asking (`consult.ask` rpc)

`consultAskRpc` (`runner-gateway/consult-rpc.ts`) gets one branch. The other branches stay as they are.

1. Parse `with` as `string | string[]` and normalize it to a list. Deduplicate it, keep the order and drop the asker. One name → **today's path, unchanged** (requirement 1, AC12).
2. Two or more names → group request. Refuse with a clear text if:
   - the shift is not a work shift. Allowed: GWP-615's consult-ask shift kinds minus the consultation shift itself and `chat`, so no group can be asked for from inside a consultation;
   - there are more answerers than Ada's group maximum (use GWP-615's constant; do not invent a second one);
   - a name is unknown or cannot see the project. Use the same check as `--to` / `--with` today.
3. **The owner-only check runs first, as today** (`ownerOnlyOfQuestion` → `raiseOwnerOnlyQuestion`). An owner-only question goes to the owner, and no group or approval is created (requirement 9).
4. In one `withAppendTx`:
   - `openConsultation(ctx, tx, {...sameInputAsAdaGroup, askerAgentId, participants: [asker, ...named in order], kind:'group', approval:'pending'})`. `openConsultation` gets one optional field `approval?: 'pending'`. With it set, the row is written with `approval_status='pending'`, `approval_deadline_at = now + 15 min` and `approval` jsonb. **All of today's allowance, budget and open-limit checks run for every participant here**, so a refusal is returned at once, as today.
   - If `!(await ceoActive(ctx, tx, orgId) && await ceoReachable(...))` (the same rule as `ceoRoute`): call `fallBackGroup(ctx, tx, id, 'no_ada')` (4.5) in the same transaction. **No approval event and no wake.**
   - Otherwise append `ConsultationGroupApprovalRequested`.
5. Reply: `{id, status:'pending', text:"Asked Ada to approve a group with A, B. If she has not decided by 14:15, A alone is asked."}`, or for the no-Ada fallback: `{id, fallbackId, text:"No active Ada: asked A alone (consultation <fallbackId>)."}`.
6. **Retry dedupe.** Before opening, look for a consultation of the same asker shift with `approval_status='pending'`, the same question text and the same participant list. If one exists, return it with `reused:true` and append nothing. A retried rpc then neither creates a second consultation nor wakes Ada again.

### 4.3 No turn while pending

- `consultationPass` (dispatcher/consultations.ts) selects the consultations to dispatch. Add `AND c.approval_status IS DISTINCT FROM 'pending'` to that selection. Without dispatch there is no consultation shift and no colleague is woken (AC1).
- `sweepConsultationDeadlines` skips `approval_status='pending'` rows. The wait for Ada must not use up the group's `maxMinutes`.
- Every other turn path (`recordAnswererReport` → `recordGroupTurn`, `recordAskerReply`) only reacts to a report from a dispatched shift, so it cannot run on a pending row. As a guard, `recordGroupTurn` refuses with `conflict` when `approval_status='pending'`.
- On approval, the time window starts again: set the column that GWP-614 uses for the `maxMinutes` deadline (or its start) to the approval time.

### 4.4 Ada's wake (`consult_group_approval`)

- `registerCeoWakes` (`ceo/wakes.ts`) handles `ConsultationGroupApprovalRequested`:
  - `enqueueWake({kind:'consult_group_approval', subject:'consultation:<id>', urgency: high, detail})`;
  - it uses the once-per-subject rule. If `enqueueWake` has no dedupe of its own, check for an existing wake with the same subject first. A replayed event then cannot wake her twice (AC2).
  - The handler re-reads the row and enqueues nothing unless the row is still `pending`.
- Add `'consult_group_approval'` to the wake kind / `CeoOriginKind` union in `packages/shared/src/ceo/turns.ts` if wake kinds are typed there.
- New `groupApprovalText(row)` next to `consultationText`, built from the same helpers. It shows:
  - asker, colleagues (in order), subject card or project;
  - the question rendered with `partsText` over the stored `splitUntrustedParts` parts, so outside text stays inside the untrusted markers;
  - limits: rounds, minutes and turn cap (`groupTurnCap`);
  - the deadline, and that without a decision A alone is asked;
  - the two commands;
  - one line: "Approving lets the group talk. It grants no right, budget or permission."

### 4.5 Decisions: approve, refuse, fallback, decided once

New module `apps/server/src/consultations/group-approval.ts`. All three entry points share one function:

```ts
type Decision =
  | { kind: 'approve'; by: string }
  | { kind: 'refuse';  by: string; reason: string }
  | { kind: 'fallback'; why: GroupFallbackWhy };
export async function decideGroup(ctx: Ctx, tx: Tx, id: string, d: Decision):
  Promise<{ applied: true; status: GroupApprovalStatus; fallbackId?: string }
        | { applied: false; decidedAs: GroupApprovalStatus | 'not_a_group' }>;
```

1. `const row = await lockRow(tx, id)`. This is the same `FOR UPDATE` lock as every end/turn path, so two decisions are serialized.
2. If `row.approval_status !== 'pending'`:
   - for approve/refuse, append `ConsultationGroupDecisionIgnored`, add the entry to `approval.ignored` and return `{applied:false, decidedAs}`;
   - for the sweep's fallback, return without writing anything.

   This covers late and concurrent decisions (AC7).
3. **approve:**
   - re-run `consultAllowanceProblem` / `consultationBudget` for every participant. Fifteen minutes may have passed, and approval lifts no limit;
   - on a problem, return a refusal text ("Bob is over the consultation allowance") and leave the row pending. Ada can refuse, or the fallback runs;
   - otherwise set `approval_status='approved'`, set `approval` decided fields, restart the time window (4.3) and append `ConsultationGroupApproved`;
   - the next `consultationPass` dispatches the first turn exactly as for an Ada-opened group. Turns, cap and the single outcome are entirely GWP-615 code (AC3).
4. **refuse:**
   - set `approval_status='refused'` and `approval.reason`, and append `ConsultationGroupRefused`;
   - then `endConsultation(ctx, tx, id, {outcome:'no-answer', reason:'group_refused', text:"Ada refused the group: <reason>"})`. No turn has run (AC4);
   - the asker is told by the existing end notification (card thread or `consult show`). Ada's reason is rendered with `renderOrgText`.
5. **fallback** (`fallBackGroup`):
   - set `approval_status='fallback'`;
   - open a two-party consultation with `openConsultation(ctx, tx, {asker, participants:[asker, firstNamed], same question parts / subject / askerCardId, default two-party limits, fallbackOf: id})`. That is the same input as `--with firstNamed`;
   - if that open is refused (`isOpenRefused`: allowance, budget, open limit, colleague unknown), no other colleague is tried, and the refusal text goes into `approval.fallback.refused`;
   - append `ConsultationGroupFellBack`;
   - end the group row with `endConsultation(..., {outcome:'no-answer', reason:'group_not_approved', text:"Group not approved (<why>): asked <A> alone in <fallbackId>" | "...: <refusal>"})`;
   - the unique index on `fallback_of` makes a second fallback row impossible, even if a bug skips the status check (AC5, AC7).
6. **`afterConsultationEnded` guard** (chain.ts): return at once when the end reason is `group_refused` or `group_not_approved`. These are not "the colleagues could not answer", so `askAdaAfterNoAnswer` must not raise a question for Ada, and nothing reaches the owner (AC8). The fallback consultation itself, once it ends, takes GWP-615's normal chain like any two-party consultation.

**The sweep.** `groupApprovalSweep(ctx)` is called from `consultChainPass`:

```sql
SELECT id FROM consultations
 WHERE approval_status = 'pending'
   AND (approval_deadline_at <= now() OR <org has no active Ada>)   -- second part: see below
 ORDER BY approval_deadline_at LIMIT 50
 FOR UPDATE SKIP LOCKED
```

- Each id runs in its own `withAppendTx` → `decideGroup(..., {kind:'fallback', why: deadline passed ? 'timeout' : 'no_ada'})`.
- The "no active Ada" part (Ada paused or fired while a request is pending) is checked in code with `ceoActive` per org. The card requires only the ask-time check; this extension keeps the promise that nothing waits.
- Use the same clock source as the GWP-615 chain timers (`consultations-chain-timers.test.ts` pattern), so a test can move time 15 minutes forward.

### 4.6 Ada's actions (`aom ceo act consult-approve | consult-refuse`)

- `apps/server/src/ceo/actions14.ts`: two new actions next to `ConsultP` / `ConsultReplyP`:
  - `ConsultApproveP = z.object({ id: z.string() })`;
  - `ConsultRefuseP = z.object({ id: z.string(), reason: z.string().min(3).max(1000) })`.

  Each loads the consultation within Ada's org (`itemScope`-style scoping, never cross-org), refuses if it is not an agent-asked group, and calls `decideGroup` in the action transaction.
- **Late decision:** return a *success* result with the text "Consultation <id> was already decided (fell back to A at 14:15); nothing changed." Do not use `refuse()`: if the action framework rolls the transaction back on refusal, the `DecisionIgnored` event would be lost.
- Register both in `ceo/registry.ts`. `classOfAction` (`ceo/actions.ts:1152`) maps both to `consult.agent` (AC10).
  - If `consult.agent` is not yet in `ActionClass` (`shared/ceo/policy.ts`), add it, with the same default as Ada's existing consult action.
  - It is not a staffing class (`isStaffingClass`) and not an owner-reserved key.
- Runner side: `aom ceo act` probably passes `--id` / `--reason` through `ceoVerb` generically. If it has a list of known actions, add both, and add both to Ada's command help.
- Neither action touches Desk items, policies, budgets or agent rights. Their only writes are the consultation row, its events and (fallback) one new consultation (AC9).

### 4.7 CLI and `consult show`

- `aom consult ask`: `--with` becomes repeatable (collect into an array). One value is sent as today. Help: "two or more --with ask Ada to approve a group; one --with is a normal consultation".
- `consultShowRpc` returns `approval` (the `ApprovalState`) and `fallbackOf` / `fallbackId`.
- `renderConsultShow` prints a block under the header:
  - `Group approval: pending until 14:15` / `approved by Ada at …` / `refused by Ada: <reason>` / `not approved (timeout|no active Ada): A asked alone in <id>`;
  - one line per ignored late decision.
- `consultWait`: for a pending group, keep waiting and print "waiting for Ada's approval". On refused, print the reason and stop. On fallback, print the line and **follow `fallbackId` once**, so a `--wait` asker still gets the colleague's answer.
- `aom-cli-consult.test.ts` must stay green. Add cases: repeated `--with` parses to an array, and one `--with` sends exactly today's params.

### 4.8 Web view

- `queries/consultations.ts` `cardConsultations` (and the consultation detail DTO, if a separate one exists) adds `approval`, `fallbackOf` and `fallbackId`.
- The web component that renders these consultations gets:
  - a status badge: "Waiting for Ada", "Refused", "Not approved → <link to fallback>";
  - the step lines of the 4.1 timeline, built from `approval` (requested, decided, fallback, ignored).

  Find the component with `aom graph impact apps/server/src/queries/consultations.ts`. It is not named here because the checkout was unreadable this shift.
- Update the web mocks (`apps/web/src/mocks`) if they carry consultation fixtures.

### 4.9 Files to change

| Area | File | Change |
|---|---|---|
| server | `migrations/NNNN_consultation_group_approval.sql` | 4.1 |
| shared | `src/consultations/index.ts` (or `group.ts`) | `GroupApprovalStatus`, `ApprovalState`, `GROUP_APPROVAL_MINUTES`, end reasons `group_refused` / `group_not_approved` |
| shared | `src/events/consultation.ts` | the events of 4.1 |
| shared | `src/protocol/runner.ts` | `consult.ask` `with: string \| string[]`; show reply `approval`, `fallbackId` |
| shared | `src/ceo/policy.ts`, `src/ceo/turns.ts` | `consult.agent` if missing; wake kind `consult_group_approval` |
| server | `src/commands/consultations.ts` | `openConsultation` optional `approval:'pending'`, `fallbackOf`; `recordGroupTurn` pending guard; `sweepConsultationDeadlines` skips pending |
| server | `src/consultations/group-approval.ts` (new) | `decideGroup`, `fallBackGroup`, `groupApprovalSweep` |
| server | `src/consultations/chain.ts` | `consultChainPass` calls the sweep; `afterConsultationEnded` skips the two reasons |
| server | `src/dispatcher/consultations.ts` | dispatch selection excludes pending |
| server | `src/runner-gateway/consult-rpc.ts` | group branch, dedupe, no-Ada fallback; show returns approval |
| server | `src/ceo/actions14.ts`, `src/ceo/registry.ts`, `src/ceo/actions.ts` | two actions, class map |
| server | `src/ceo/wakes.ts` | `consult_group_approval` handler, `groupApprovalText` |
| server | `src/queries/consultations.ts` | DTO fields |
| runner | `src/aom/aom-cli.ts` | repeatable `--with`, show/wait rendering, ceo act help |
| web | consultation view component + mocks | badge and steps |
| docs | `docs/ARCHITECTURE.md` (consultations section) | one paragraph on agent groups and approval |

Estimate: about 450 to 600 product lines plus 500 test lines. Flagged as risk *large*.

## 5. Acceptance criteria → design → tests

| AC | Design | Test (server tests are DB tests in the style of `consultations-group-chain.test.ts` / `consultations-chain-timers.test.ts`) |
|---|---|---|
| 1. `--with A --with B` → one consultation `pending`; no turn, no wake of A or B | 4.2, 4.3 | `consultations-group-approval.test.ts` "ask": one row, `approval_status='pending'`, participants [asker, A, B]; run `consultationPass` → no shift started, no `markConsultationDispatched` |
| 2. Exactly one `consult_group_approval` wake; retries and reads don't re-wake | 4.2 step 6, 4.4 | same file: ask twice with the same params → one row, `reused:true`; one wake row with subject `consultation:<id>`; `consult show` and replaying the event → still one wake |
| 3. Approve → GWP-615 engine, within rounds × participants, exactly one outcome | 4.5 step 3 | approve → dispatch picks it; drive turns with `recordAnswererReport` to the cap → exactly one `ConsultationEnded`, turn count ≤ `groupTurnCap`; second case: consensus before the cap → one outcome |
| 4. Refuse → ended, no turn, asker sees "r" | 4.5 step 4 | status ended, zero turns, end text contains "r", `consult show` returns `approval.reason='r'`; no `QuestionRaised` for Ada (the chain guard) |
| 5. 15 min without a decision → exactly one two-party consultation with the first colleague, `group_not_approved`, asker told | 4.5 step 5, sweep | move the clock forward 15 min and run `consultChainPass` → one row with `fallback_of=id`, participants [asker, A]; group ended `group_not_approved`; at 14 min nothing; run the pass twice → still one fallback row; no extra wake |
| 6. No active Ada → immediate fallback, no approval wake | 4.2 step 4 | Ada inactive (and a second case: active but not reachable) → fallback row in the same rpc; no `ConsultationGroupApprovalRequested`, no wake |
| 7. Late approve/refuse after fallback (or after a decision) changes nothing and reports already decided | 4.5 steps 1–2, unique index | after fallback: approve and refuse → `applied:false`, text "already decided", no new row, no turn, status unchanged, `DecisionIgnored` logged; approve then refuse → the refuse is ignored. **Concurrency:** two connections, approve and sweep in parallel (`Promise.all` on separate transactions) → exactly one of approved / fallback |
| 8. No Desk item, nothing waits for the owner | 4.5 step 6, 4.6 | in every test above: count `desk_items` before/after = equal; no `QuestionRaised` |
| 9. Approval changes no right/budget/permission; over-allowance still refused; owner-only to the owner | 4.2 step 3–4, 4.5 step 3 | B over allowance at ask → refused as today; B goes over between ask and approve → approve refused, stays pending; agent rights / policy / budget rows unchanged after approve; owner-only group question → `raiseOwnerOnlyQuestion`, no consultation |
| 10. `consult.agent` | 4.6 | `classOfAction('consult-approve')` and `('consult-refuse')` → `consult.agent` (extend the existing CEO action class test) |
| 11. Timeline shows each step | 4.1, 4.7, 4.8 | event list per path; runner `aom-cli-consult.test.ts`: `renderConsultShow` for pending, approved, refused, fallback and ignored; web component test for the badge and step lines |
| 12. Ada groups and two-party consultations unchanged | 4.2 step 1, branch only on ≥ 2 names; engine untouched | existing tests pass unchanged: `consultations-core`, `-ada`, `-dispatch`, `-group-chain`, `-chain-timers`, `-routing-chain`, `-owner-count`, `ceo-delegation`, shared `consult-group`, runner `aom-cli-consult`; plus one new assertion: a one-`--with` ask stores `approval_status IS NULL` |

Manual / E2E on a dev org (for the tester): an agent asks for a group of two; check Ada's wake, approve, and see the group finish. Repeat with refuse, with 15 minutes without a decision, and with Ada inactive. The existing E2E helpers `e2e/support/open-consultation.ts` and `consult-chain.ts` can seed it. No existing E2E spec needs changing.

## 6. Risks

- **Dispatch filter missed somewhere.** If GWP-615 has more than one dispatch query for consultations (for example the colleague step in `startColleagueStep`), each one needs the pending filter. The `recordGroupTurn` guard and the AC1 test catch a miss.
- **Wake dedupe.** If `enqueueWake` has no subject dedupe, the handler must check for one. The AC2 test replays the event.
- **Action rollback on refusal.** The late-decision reply must be a success result, or the ignored event is lost (4.6).
- **Allowance double count.** If `consultAllowanceProblem` counts opened consultations, a group that never started plus its fallback would count twice against the asker. Exclude rows with `approval_status IN ('refused','fallback')` from that count, and test it.
- **Old runners.** A runner without repeatable `--with` keeps sending one string, so it gets today's path. The server accepts both shapes.

## 7. How this fits GWP-615

- One group engine: approval only gates *dispatch*. `recordGroupTurn`, `stepGroupConsultation`, `groupTurnCap` and the outcome code are not edited, apart from the one pending guard.
- GWP-615 design 4.5 named the class `consult.group` and the verbs `aom ceo consult approve/refuse`. The card (approved later) says `aom ceo act consult-approve/consult-refuse` and class `consult.agent`. **The card wins.**
- GWP-617 (audit, ledger) picks up the new events from the consultation stream. Nothing here needs it.

## 8. Assumptions about unlanded dependencies (GWP-615)

1. `openConsultation` accepts several answerers (participants with a position, kind `group`), as Ada's group path in `actions14.ts` uses it. If Ada's groups use a separate open function, the agent group calls that one instead. Either way no second open path is written.
2. Dispatch of consultation turns happens only in `consultationPass` (plus any GWP-615 colleague-step dispatch). If there are more places, each gets the pending filter.
3. `lockRow(tx, id)` takes a `FOR UPDATE` row lock. If it does not, `decideGroup` uses `SELECT … FOR UPDATE` itself.
4. `consultChainPass` runs on every dispatcher tick with a clock that tests can control. If it does not, the sweep goes into `consultationPass` next to `sweepConsultationDeadlines`.
5. `consultations.approval jsonb` may already exist from the GWP-615 migration. The migration then uses `IF NOT EXISTS` and only adds `approval_status`, `approval_deadline_at` and `fallback_of`.
6. `consult.agent` is already an `ActionClass` (Ada's consult action). If not, this card adds it with the same default.
7. `afterConsultationEnded` receives the end reason, so it can skip `group_refused` and `group_not_approved`. If not, it reads it from the row.
8. `registerCeoWakes` reacts to consultation events after commit and can dedupe by subject. If not, the dedupe is done in the handler with a lookup.
9. The runner's `consult ask` already has a single `--with`, as the card implies. If the flag is named differently (for example `--to`), the repeatable flag is still `--with`, and one value maps to today's flag.
